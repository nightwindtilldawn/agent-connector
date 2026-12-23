// Team: what a turn changed that its own measurement can't show (docs/adr/0007-team-coordination-loop.md, "The change
// assessment"; docs/team.md). src/turn-changes.ts measures a turn from the moment the engine notices it, up to two
// seconds after it began, and a snapshot leaves files out: secrets, and whatever the project ignores. A file deleted
// in those two seconds, or a changed .env.local, would be in no measurement, and the measurement would still say
// that it is complete.
//
// So in a project with Team on, each folder is looked at in a chain of its own: before anything is handed over to a
// session there (a wake-up, an agent's message, the owner's: beforeHandoff), when a turn is noticed, and when it ends. A look is a snapshot, and beside it the size and the time of
// every file it leaves out whose path always needs the owner. A turn is compared with the latest look at its folder
// that was finished before the turn's own start mark, then from its start to its end. What differs is the turn's,
// whoever changed it: nobody can tell afterwards, and the owner decides. With no look from before the turn there is
// nothing to compare with, and the turn is never said to have changed nothing.
//
// The looks are kept in memory: after a restart a folder has none until the next. The ledger holds what each
// comparison found (team_turn_checks), and only the files that need the owner. No file's content is read or stored
// here, and no hash of one. With Team off in a folder's project nothing is looked at and nothing is stored.
import { lstat, readdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { TeamFinding } from "./api-types.ts";
import type { Db } from "./db.ts";
import type { TurnEvent } from "./engine.ts";
import { sensitiveConcern } from "./team-sensitive.ts";
import type { MarkTaken, TurnMeasurer } from "./turn-records.ts";
import { SKIPPED_FOLDERS, type WorkspaceSnapshots } from "./workspace-snapshots.ts";

type File = TeamFinding["files"][number];

/** One finished look at a folder. `left`: the watched files its snapshot may have left out, each with its size and time. */
interface Look {
  tree: string;
  left: ReadonlyMap<string, string>;
  finished: number;
}

interface Open {
  session: string;
  folder: string;
  /** The looks it is compared from: the one before it, and the one at its start. */
  from: Look[];
  /** The look at the turn's start and what differs from the one before the turn. Null: there was none before it. */
  start: Promise<{ look: Look; files: File[] } | null> | null;
}

export interface TeamBaselinesOptions {
  snapshots: WorkspaceSnapshots;
  /** Whether Team is on in the project this folder belongs to. */
  teamOn: (folder: string) => boolean;
  /** A turn's check ended: what waited for it can go on. */
  onChange?: () => void;
  now?: () => number;
  /** Milliseconds on a clock nobody sets, to notice when the computer's was set back. */
  steady?: () => number;
  /** How much of a folder is looked through for watched files before that is given up. */
  limits?: ScanLimits;
  /** How long a message waits for the look before it. */
  waitMs?: number;
}

export interface ScanLimits {
  entries: number;
  ms: number;
}
export const SCAN_LIMITS: ScanLimits = { entries: 100_000, ms: 10_000 };

/**
 * How long a message waits for the look at its recipient's folder. Then it goes without one. Half of the time a paid
 * route's meter reading stays valid (src/billing-meter.ts), so the wait never makes a message refused.
 */
export const HANDOFF_WAIT_MS = 5_000;

/** Looks kept for each folder: a turn is often noticed after a later one was finished, and needs the one before it. */
const LOOKS_KEPT = 8;
/** Files named for one turn. One is enough to need the owner. */
const FILES_KEPT = 50;
/** The clock is kept right in small steps all the time. One back by more than this is a clock that was set back. */
const SET_BACK_MS = 50;

const folderKey = (folder: string) => resolve(folder).toLowerCase();

const skipped = new Set([".git", ...SKIPPED_FOLDERS.filter((f) => f.indexOf("/") === f.length - 1).map((f) => f.slice(0, -1))]);
const skippedPaths = SKIPPED_FOLDERS.filter((f) => f.indexOf("/") !== f.length - 1).map((f) => f.slice(0, -1));
const skips = (path: string, name: string) => skipped.has(name) || skippedPaths.some((s) => path === s || path.endsWith(`/${s}`));

/**
 * Every file under a folder whose path always needs the owner (src/team-sensitive.ts), with its size and the time it
 * was modified. Dependency folders, build output, caches and .git are passed by, and links aren't followed. Null when
 * it couldn't look through all the rest: too much of it, too slow, or a folder that can't be read.
 */
export async function watchedFiles(root: string, limits: ScanLimits = SCAN_LIMITS): Promise<Map<string, string> | null> {
  const found = new Map<string, string>();
  const until = performance.now() + limits.ms;
  let left = limits.entries;
  const gone = (error: unknown) => (error as NodeJS.ErrnoException).code === "ENOENT";
  const folders = [""];
  for (let at = folders.pop(); at !== undefined; at = folders.pop()) {
    try {
      const entries = await readdir(join(root, at), { withFileTypes: true });
      left -= entries.length;
      if (left < 0 || performance.now() > until) return null;
      for (const entry of entries) {
        const path = at ? `${at}/${entry.name}` : entry.name;
        if (entry.isDirectory()) {
          if (!skips(path.toLowerCase(), entry.name.toLowerCase())) folders.push(path);
        } else if (sensitiveConcern(path)) {
          const file = await lstat(join(root, path)).catch((error) => {
            if (gone(error)) return null;
            throw error;
          });
          if (file) found.set(path, `${file.size}:${file.mtimeMs}`);
        }
      }
    } catch (error) {
      // Removed while it was being looked through: what was in it is gone. Anything else can't be known.
      if (!at || !gone(error)) return null;
    }
  }
  return found;
}

export class TeamBaselines implements TurnMeasurer {
  private readonly db: Db;
  private readonly deps: TeamBaselinesOptions;
  private readonly now: () => number;
  private readonly steady: () => number;
  /** Turns from before this are history being read: nothing looked at their folder. */
  private readonly since: number;
  /** When the clock was last read, on both. */
  private read: { at: number; steady: number };
  /** The clock was set back from here: a time up to this one may be from before that or from after it. */
  private unclear = Number.NEGATIVE_INFINITY;
  /** Per folder, oldest first. */
  private readonly looks = new Map<string, Look[]>();
  /** Trees of looks still being taken. */
  private readonly taking = new Map<object, { key: string; tree: string }>();
  /** Turns that haven't ended, by their record. */
  private readonly open = new Map<number, Open>();
  /** Turns that ended and are still being compared. */
  private readonly closing = new Set<Open>();
  /** Turns being checked in the background, by their record. */
  private readonly checking = new Map<number, Promise<void>>();

  constructor(db: Db, deps: TeamBaselinesOptions) {
    this.db = db;
    this.deps = deps;
    this.now = deps.now ?? Date.now;
    this.steady = deps.steady ?? (() => performance.now());
    this.since = this.now();
    this.read = { at: this.since, steady: this.steady() };
  }

  /**
   * Looks at a session's folder now, so that the turn which begins next has something to be compared with. Awaited
   * right before anything is handed over to the session (beforeHandoff). True when a look was begun and finished in
   * this call. False when none was: Team is off there, the folder can't be tracked, it couldn't be looked through, or
   * that took longer than a message can wait. That stops no message. The turn is then `unassessed`, unless an earlier
   * look serves. It never throws.
   */
  async baselineFor(session: string, folder: string): Promise<boolean> {
    let late: NodeJS.Timeout | undefined;
    try {
      if (!this.deps.teamOn(folder)) return false;
      const look = this.look(folder);
      // Left to itself if it takes too long: finished only then, it is later than the turn and serves the next one.
      look.catch(() => {});
      const waited = new Promise<never>((_, reject) => {
        late = setTimeout(() => reject(new Error("it took too long")), this.deps.waitMs ?? HANDOFF_WAIT_MS);
      });
      await Promise.race([look, waited]);
      return true;
    } catch (error) {
      this.say(session, "no look at the folder before a message", error);
      return false;
    } finally {
      clearTimeout(late);
    }
  }

  /**
   * What a message to a session waits for right before it is handed over: a look at its folder. Undefined, at once and
   * with nothing to wait for, where Team is off or the folder isn't known.
   */
  beforeHandoff(session: string, folder: string | null | undefined): Promise<unknown> | undefined {
    try {
      return folder && this.deps.teamOn(folder) ? this.baselineFor(session, folder) : undefined;
    } catch {
      return undefined;
    }
  }

  // ---- the turns, as src/turn-records.ts tells them (TurnMeasurer) ----

  onTurn(e: TurnEvent, taken?: MarkTaken) {
    const session = `${e.agent}:${e.sessionId}`;
    for (const move of taken?.moves ?? []) {
      if (move.record === undefined) continue; // no record yet, so no check of it either: it will be unassessed
      if (move.endedAt !== null) this.finish(move.record);
      else this.begin(session, move.record, move.startedAt, e.cwd);
    }
  }

  end(_session: string, _turnAt: number, _endAt: number, record?: number) {
    if (record !== undefined) this.finish(record);
  }

  /**
   * On each pass, once every mark read so far was given: a turn whose end wasn't told here ends, and a check that an
   * earlier engine left under way is given up, since what it compared with is gone.
   */
  settle() {
    try {
      for (const record of [...this.open.keys()]) {
        const r = this.db.prepare("SELECT ended_at FROM turn_records WHERE id = ?").get(record) as { ended_at: number | null } | undefined;
        if (!r || r.ended_at !== null) this.finish(record);
      }
      // Only those a run that hasn't ended still asks about: with Team off there is none, and nothing is written.
      const left = this.db
        .prepare(
          `SELECT k.turn FROM team_turn_checks k WHERE k.state = 'under-way' AND EXISTS (
             SELECT 1 FROM team_hold_turns v JOIN team_run_tasks rt ON rt.task = v.task JOIN team_runs r ON r.id = rt.run AND r.state <> 'ended'
             WHERE v.turn = k.turn)`,
        )
        .all() as Array<{ turn: number }>;
      const lost = left.map((k) => Number(k.turn)).filter((turn) => !this.open.has(turn) && !this.checking.has(turn));
      for (const turn of lost) this.store(turn, null);
      if (lost.length) this.deps.onChange?.();
    } catch (error) {
      this.say("", "couldn't settle the turns' checks", error);
    }
  }

  /** Resolves once nothing begun so far is still running. */
  async settled(): Promise<void> {
    while (this.checking.size) await Promise.all(this.checking.values());
    await Promise.all([...this.open.values()].map((t) => t.start));
    await this.deps.snapshots.settled();
  }

  // ---- one turn ----

  private begin(session: string, record: number, startedAt: number, cwd: string | null | undefined) {
    if (this.open.has(record) || startedAt < this.since) return;
    try {
      const folder =
        cwd === undefined ? (this.db.prepare("SELECT cwd FROM sessions WHERE key = ?").get(session) as { cwd: string | null } | undefined)?.cwd : cwd;
      if (!folder || !this.deps.teamOn(folder)) return;
      const before = this.before(folder, startedAt);
      // With nothing to compare it with, no row says so. Its end is still looked at: that is the next turn's baseline.
      const turn: Open = { session, folder, from: before ? [before] : [], start: null };
      this.open.set(record, turn);
      if (!before) return;
      this.db.prepare("DELETE FROM team_turn_checks WHERE turn NOT IN (SELECT id FROM turn_records)").run();
      this.db.prepare("INSERT INTO team_turn_checks(turn, state) VALUES (?, 'under-way') ON CONFLICT DO NOTHING").run(record);
      turn.start = this.look(folder)
        .then(async (look) => {
          turn.from.push(look);
          return { look, files: await this.between(folder, before, look) };
        })
        .catch((error) => {
          this.say(session, "couldn't look at the folder at a turn's start", error);
          return null;
        });
    } catch (error) {
      this.say(session, "couldn't begin a turn's check", error);
    }
  }

  private finish(record: number) {
    const turn = this.open.get(record);
    if (!turn) return;
    this.open.delete(record);
    this.closing.add(turn);
    const check = async () => {
      const start = await turn.start;
      let files: File[] | null = null;
      try {
        if (!this.deps.teamOn(turn.folder)) return;
        const end = await this.look(turn.folder);
        if (start) files = [...start.files, ...(await this.between(turn.folder, start.look, end))];
      } catch (error) {
        this.say(turn.session, "couldn't look at the folder at a turn's end", error);
      }
      if (turn.start === null || !this.deps.teamOn(turn.folder)) return;
      this.store(record, files);
    };
    this.checking.set(
      record,
      check()
        .catch((error) => this.say(turn.session, "couldn't note a turn's check", error))
        .finally(() => {
          this.closing.delete(turn);
          this.checking.delete(record);
          this.deps.onChange?.();
        }),
    );
  }

  /** What a turn's check came to, once. Null: it couldn't be made. */
  private store(record: number, files: File[] | null) {
    const once = files && [...new Map(files.map((f) => [`${f.path}\0${f.status}`, f])).values()].slice(0, FILES_KEPT);
    this.db
      .prepare("UPDATE team_turn_checks SET state = ?, files = ? WHERE turn = ? AND state = 'under-way'")
      .run(once ? "complete" : "failed", once && JSON.stringify(once), record);
  }

  // ---- the looks ----

  /** The time now, noting whether the clock was set back since it was last read here. */
  private clock(): number {
    const [at, steady] = [this.now(), this.steady()];
    const expected = this.read.at + steady - this.read.steady;
    if (at < expected - SET_BACK_MS) this.unclear = Math.max(this.unclear, expected);
    this.read = { at, steady };
    return at;
  }

  /**
   * The latest look at a folder that was finished before a turn's start mark. None when the clock was set back and the
   * mark's time could be from either side of that: a look made after the turn began could then seem earlier than it.
   */
  private before(folder: string, startedAt: number): Look | undefined {
    if (startedAt > this.clock() || startedAt <= this.unclear) return undefined;
    return this.looks.get(folderKey(folder))?.findLast((l) => l.finished < startedAt);
  }

  /** Looks at a folder now. It fails rather than leave anything out unsaid. */
  private async look(folder: string): Promise<Look> {
    const key = folderKey(folder);
    const tree = await this.deps.snapshots.snapshot(folder, { whole: true });
    // Held from here on: the store may be tidied while the rest of the folder is looked through.
    const taking = {};
    this.taking.set(taking, { key, tree });
    try {
      this.keep(folder);
      const left = await watchedFiles(folder, this.deps.limits);
      if (!left) throw new Error("the folder couldn't be looked through for the files its snapshots leave out");
      const look = { tree, left, finished: this.clock() };
      this.looks.set(key, [...(this.looks.get(key) ?? []), look].slice(-LOOKS_KEPT));
      return look;
    } finally {
      this.taking.delete(taking);
      this.keep(folder);
    }
  }

  /** Has the store hold every state of a folder that something may still be compared with. */
  private keep(folder: string) {
    const key = folderKey(folder);
    const looks = [
      ...(this.looks.get(key) ?? []),
      ...[...this.open.values(), ...this.closing].filter((t) => folderKey(t.folder) === key).flatMap((t) => t.from),
    ];
    const taking = [...this.taking.values()].filter((t) => t.key === key).map((t) => t.tree);
    this.deps.snapshots.keep(folder, [...looks.map((l) => l.tree), ...taking]);
  }

  /** What differs between two looks at a folder that always needs the owner: any file that is gone, and any with a sensitive path. */
  private async between(folder: string, from: Look, to: Look): Promise<File[]> {
    const files: File[] = [];
    for (const f of await this.deps.snapshots.changed(folder, from.tree, to.tree)) {
      const concern = f.status === "D" ? "deleted" : (sensitiveConcern(f.path) ?? (f.old ? sensitiveConcern(f.old) : null));
      if (concern) files.push({ path: f.path, status: f.status, concern });
    }
    const differ = [...new Set([...from.left.keys(), ...to.left.keys()])].filter((path) => from.left.get(path) !== to.left.get(path));
    if (!differ.length) return files;
    // A file the snapshots hold is compared by what it says, above: one written again with the same text didn't change.
    const held = new Set([...(await this.deps.snapshots.paths(folder, from.tree)), ...(await this.deps.snapshots.paths(folder, to.tree))]);
    for (const path of differ) {
      if (held.has(path)) continue;
      const status = !from.left.has(path) ? "A" : !to.left.has(path) ? "D" : "M";
      files.push({ path, status, concern: status === "D" ? "deleted" : sensitiveConcern(path) });
    }
    return files;
  }

  private say(session: string, what: string, error: unknown) {
    console.log(`[team] ${session ? `${session.slice(0, 20)}: ` : ""}${what} (${(error as Error).message})`);
  }
}
