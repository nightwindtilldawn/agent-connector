// Team: what a turn changed that its own measurement can't show (docs/adr/0007-team-coordination-loop.md, "The change
// assessment"; docs/team.md). src/turn-changes.ts measures a turn from the moment the engine notices it, up to two
// seconds after it began, and a snapshot leaves files out: secrets, and whatever the project ignores. A file deleted
// in those two seconds, or a changed .env.local, would be in no measurement, and the measurement would still say
// that it is complete.
//
// So in a project with Team on, each folder is looked at in a chain of its own: before anything is handed over to a
// session there (a wake-up, an agent's message, the owner's: beforeHandoff), when a turn is noticed, and when it ends.
// The folder is the whole of the project's checkout the session works in, not only the part it stands in: a session
// started in one folder of a repository changes files in the next one too. Every path is judged and named from the
// repository's root, so that `ledger.ts` in the folder `billing` is `billing/ledger.ts`; where there is no
// repository, from the project's folder. A look is a snapshot, and beside it the size and the time of
// every file it leaves out whose path always needs the owner. A turn is compared with the latest look at its folder
// that was finished before the turn's own start mark, then from its start to its end. What differs is the turn's,
// whoever changed it: nobody can tell afterwards, and the owner decides. With no look from before the turn there is
// nothing to compare with, and the turn is never said to have changed nothing.
//
// And a turn is not all there is. A turn whose log tells no time has no record; a script goes on after its turn; a
// person edits a file. So the looks at a folder are a chain, and each is compared with the one before it (follow).
// While a task is offered or held, every sensitive change and every deletion in a folder of its sessions goes to the
// owner, whoever made it, unless it was made in a turn that is assessed for the task itself, or for another task of
// the run. What isn't sensitive asks nothing, as in a turn. The folder is looked at right before an offer too, so
// that what was changed before isn't taken for the task's, and in the step that decides a completion.
//
// The last look at each folder is in the ledger, so a restart loses neither the chain nor what the next turn is
// compared with. An earlier engine's look is before a turn only where the logs show it, not a clock: with the look
// goes the length of each log of the folder's sessions, and where the engine had read past that, all that the next
// engine reads there was written after the look. Where that can't be shown the turn has nothing before it. The ledger
// also holds what each comparison found (team_turn_checks, team_task_strays), and only the files that need the owner.
// No file's content is stored here, and no hash of one: a watched file the snapshots leave out is a size and a time.
// With Team off in a folder's project nothing is looked at and nothing is stored.
import { statSync } from "node:fs";
import { lstat, readdir } from "node:fs/promises";
import { join, relative, resolve, sep } from "node:path";
import type { TeamFinding } from "./api-types.ts";
import type { Db } from "./db.ts";
import type { TurnEvent } from "./engine.ts";
import { isArchive } from "./files.ts";
import { canonicalPath, type FolderPlace } from "./messaging/projects.ts";
import { changedFile, sensitiveConcern } from "./team-sensitive.ts";
import type { FoldersLooked, TeamFolders } from "./team-work.ts";
import type { MarkTaken, TurnMeasurer } from "./turn-records.ts";
import { SKIPPED_FOLDERS, untrackable, type WorkspaceSnapshots } from "./workspace-snapshots.ts";

type File = TeamFinding["files"][number];
/**
 * `early`: from between the look before the turn and its start, so it isn't shown to be the turn's. `soon`: from right
 * before the turn, with no other in the folder: around that turn. `anyone`: somebody else may have been at work there.
 */
type Checked = File & { early?: "soon" | "anyone" };

/** One finished look at a folder. `left`: the watched files its snapshot may have left out, each with its size and time. */
interface Look {
  /** Its place among this engine's looks, and how many had been begun when it was finished. Both 0 for an earlier engine's. */
  n: number;
  end: number;
  tree: string;
  left: ReadonlyMap<string, string>;
  finished: number;
  /** An earlier engine's look: the logs of which all that this engine reads was written after it. */
  readTo?: ReadonlySet<string>;
}

interface Open {
  session: string;
  /** The folder it began in, as the logs name it, and the checkout that is looked at for it. */
  cwd: string;
  folder: string;
  key: string;
  record: number;
  /** How many looks had been begun when the turn was noticed: every later one was begun while it went on. */
  noticed: number;
  /** A look begun after it ended: what changes after that one isn't this turn's. */
  over: boolean;
  /** The looks it is compared from: the one before it, and the one at its start. */
  from: Look[];
  /** The checkouts, by key, of other sessions that had a turn there, or around or inside it, while this one went on. */
  beside: Set<string>;
  /** The look at the turn's start and what differs from the one before the turn. Null: there was none before it. */
  start: Promise<{ look: Look; files: Checked[] } | null> | null;
}

/** A claim or an offer of a run's task whose session worked in a folder, until the folder was looked at after it ended. */
interface HoldIn {
  hold: string;
  /** As the ledger names it. */
  folder: string;
  /** The checkout whose looks show it. */
  key: string;
  seenAt: string;
  task: string;
  run: string;
  ended: number;
}

export interface TeamBaselinesOptions {
  snapshots: WorkspaceSnapshots;
  /** Where a folder is now, with its project; undefined when that can't be told, also because another project may have a say (Projects.onlyPlace). */
  placeNow: (folder: string) => FolderPlace | undefined;
  /** Whether Team is on in a project now, or in any at all with none named: the settings as the ledger has them. */
  teamOn: (project?: string) => boolean;
  /** The folder a session works in now, where it is known. */
  folderOf?: (session: string) => string | null | undefined;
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
/** Folders whose last look is in the ledger, those looked at last. One that isn't is a folder nobody knows the state of. */
const FOLDERS_KEPT = 100;
/** Sessions of a folder whose logs' lengths go with a look at it, those that wrote last. Looked for among 40 times as many. */
const LOGS_KEPT = 50;
/** A turn that began this soon after a look, with no other in the folder, is the one the changes in between are said to be around. */
const SOON_MS = 10_000;
/** Files named for one turn. One is enough to need the owner. */
const FILES_KEPT = 50;
/** The clock is kept right in small steps all the time. One back by more than this is a clock that was set back. */
const SET_BACK_MS = 50;

const folderKey = (folder: string) => resolve(folder).toLowerCase();
/** A folder's path from the root its files' paths are judged from: '' there. */
const fromRoot = (at: FolderPlace, folder = at.folder) => relative(at.repository ?? at.root ?? at.folder, folder).replaceAll("\\", "/");
/** Whether a path is a folder or in it. Both by key. */
const inside = (path: string, folder: string) => path === folder || path.startsWith(folder.endsWith(sep) ? folder : folder + sep);

const skipped = new Set([".git", ...SKIPPED_FOLDERS.filter((f) => f.indexOf("/") === f.length - 1).map((f) => f.slice(0, -1))]);
const skippedPaths = SKIPPED_FOLDERS.filter((f) => f.indexOf("/") !== f.length - 1).map((f) => f.slice(0, -1));
const skips = (path: string, name: string) => skipped.has(name) || skippedPaths.some((s) => path === s || path.endsWith(`/${s}`));

/**
 * Every file under a folder whose path always needs the owner (src/team-sensitive.ts), with its size and the time it
 * was modified. Dependency folders, build output, caches and .git are passed by, and links aren't followed. Null when
 * it couldn't look through all the rest: too much of it, too slow, or a folder that can't be read. `place`: the
 * folder's own path from the repository's root, which its files' paths are judged from.
 */
export async function watchedFiles(root: string, limits: ScanLimits = SCAN_LIMITS, place = ""): Promise<Map<string, string> | null> {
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
        } else if (sensitiveConcern(place ? `${place}/${path}` : path)) {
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

export class TeamBaselines implements TurnMeasurer, TeamFolders {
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
  /** Per folder, oldest first: the last one by the engine before this one, and this one's. */
  private readonly looks = new Map<string, Look[]>();
  /** Per folder: where it was when that could last be read. */
  private readonly places = new Map<string, FolderPlace>();
  /** Per folder a session's log names: its canonical path, by key, for which logs go with a look. Null: it can't be placed. */
  private readonly real = new Map<string, string | null>();
  /** Looks begun so far. */
  private begun = 0;
  /** Per folder: how many had been begun when a turn there last ended. */
  private readonly lastEnded = new Map<string, number>();
  /** Per folder: one look at a time, so each is of a later state than the one before it. `next` hasn't begun yet. */
  private readonly lines = new Map<string, { tail: Promise<unknown>; next: Promise<Look> | null }>();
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
    this.takeUp();
  }

  /**
   * The looks the engine before this one left, taken up before this one reads any log: how far each log had been read
   * is what the order rests on (Look.readTo). Their states stay in the snapshot store from here on.
   */
  private takeUp() {
    try {
      const rows = this.db.prepare("SELECT folder, tree, left_out, logs, at FROM team_folder_looks").all() as Array<{
        folder: string;
        tree: string;
        left_out: string;
        logs: string;
        at: number;
      }>;
      const read = this.db.prepare("SELECT offset FROM files WHERE path = ?");
      for (const row of rows) {
        const lengths = Object.entries(JSON.parse(row.logs) as Record<string, number>);
        const past = lengths.filter(([path, length]) => Number((read.get(path) as { offset: number } | undefined)?.offset ?? -1) >= length);
        const left = new Map(Object.entries(JSON.parse(row.left_out) as Record<string, string>));
        const look = { n: 0, end: 0, tree: row.tree, left, finished: Number(row.at), readTo: new Set(past.map(([path]) => path)) };
        this.looks.set(row.folder, [look]);
        this.deps.snapshots.keep(row.folder, [row.tree]);
      }
    } catch (error) {
      this.say("", "couldn't take up the last looks", error);
    }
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
      if (!this.teamOn(folder)) return false;
      const look = this.look(this.rootOf(folder));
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
   * Whether Team is on in a folder's project now. Where the folder can't be placed at this moment, it is in the project
   * it was in before: the setting is still the one that project has now. Undefined for a folder never placed.
   */
  private teamIn(folder: string): boolean | undefined {
    // With Team off everywhere, no folder is even placed.
    if (!this.deps.teamOn()) return false;
    const at = this.placeOf(folder);
    return at && at.project !== null && this.deps.teamOn(at.project);
  }

  /** Where a folder is now, or where it was when that could last be read. Undefined for one never placed. */
  private placeOf(folder: string): FolderPlace | undefined {
    const now = this.deps.placeNow(folder);
    if (now) {
      this.places.set(folderKey(folder), now);
      // Its checkout is in the same project, and is asked for by its own name from here on.
      if (now.root) this.places.set(folderKey(now.root), { ...now, folder: now.root });
    }
    return now ?? this.places.get(folderKey(folder));
  }

  /** The path of a folder that is looked at from the repository's root, and the key of a file in it that is named from there. */
  private placeIn(key: string): string {
    const at = this.places.get(key);
    return at ? fromRoot(at) : "";
  }
  private fileKey(key: string, path: string): string {
    const at = this.places.get(key);
    return folderKey(join(at?.repository ?? at?.root ?? key, path));
  }

  /** The folder that is looked at for one a session works in: the project's checkout around it. Its own, while that isn't known. */
  private rootOf(folder: string): string {
    return this.places.get(folderKey(folder))?.root ?? folder;
  }

  private teamOn(folder: string): boolean {
    return this.teamIn(folder) === true;
  }

  /**
   * Everything written here about a folder, in one transaction that reads first whether Team is on there: it can be
   * turned off while the folder is looked at. False, and nothing is written, where it isn't on.
   */
  private write(folder: string, what: () => void): boolean {
    this.db.exec("SAVEPOINT team_look");
    try {
      const on = this.teamOn(folder);
      if (on) what();
      this.db.exec("RELEASE team_look");
      return on;
    } catch (error) {
      this.db.exec("ROLLBACK TO team_look; RELEASE team_look");
      throw error;
    }
  }

  /**
   * What a message to a session waits for right before it is handed over: a look at its folder. Undefined, at once and
   * with nothing to wait for, where Team is off or the folder isn't known.
   */
  beforeHandoff(session: string): Promise<unknown> | undefined {
    try {
      const folder = this.deps.folderOf?.(session);
      return folder && this.teamOn(folder) ? this.baselineFor(session, folder) : undefined;
    } catch {
      return undefined;
    }
  }

  // ---- what a completion and an offer ask of the folders (TeamFolders) ----

  /** Looks now at every folder the sessions of a task worked in, for the step that decides whether it is completed. */
  async lookAt(task: string): Promise<FoldersLooked> {
    const holds = this.holds(task);
    const came = new Map<string, "seen" | "never" | "failed">();
    await Promise.all(
      [...new Map(holds.map((h) => [h.key, h.seenAt]))].map(async ([key, folder]) => {
        try {
          if (this.deps.placeNow(folder) === undefined) throw new Error("which project it is in couldn't be read");
          const never = !this.teamOn(folder) || untrackable(folder) !== undefined;
          if (!never) await this.look(folder);
          came.set(key, never ? "never" : "seen");
        } catch (error) {
          came.set(key, "failed");
          this.say("", "couldn't look at a folder before a decision", error);
        }
      }),
    );
    // By the names the ledger has for them, which can be the same for two claims and be shown by different looks.
    const all = (what: "seen" | "never", some: boolean) => {
      const is = (folder: string) => {
        const each = holds.filter((h) => h.folder === folder).map((h) => came.get(h.key) === what);
        return some ? each.some(Boolean) : each.every(Boolean);
      };
      return new Set(holds.map((h) => h.folder).filter(is));
    };
    return { seen: all("seen", false), never: all("never", true), places: this.placesOf(task) };
  }

  /** The path from the repository's root to each folder the sessions of a task worked in, closed ones too, where it is known. */
  private placesOf(task: string): Map<string, string> {
    const rows = this.db.prepare("SELECT DISTINCT f.folder FROM team_hold_folders f JOIN team_holds h ON h.hold = f.hold WHERE h.task = ?").all(task);
    return new Map(
      (rows as Array<{ folder: string }>).flatMap(({ folder }) => {
        const at = this.placeOf(folder);
        return at ? [[folder, fromRoot(at)] as const] : [];
      }),
    );
  }

  /** Looks at the folders of sessions a task may be offered to next: what changed there before that isn't about the task. */
  async beforeOffer(sessions: readonly string[]): Promise<void> {
    await Promise.all(sessions.map(async (session) => this.beforeHandoff(session)));
  }

  // ---- the turns, as src/turn-records.ts tells them (TurnMeasurer) ----

  onTurn(e: TurnEvent, taken?: MarkTaken) {
    if (taken?.old) return; // a line of long ago, written again: no turn of now
    const session = `${e.agent}:${e.sessionId}`;
    const begins = taken?.moves?.some((m) => m.endedAt === null);
    // A mark the records couldn't decide, or a start that only ended the turn before it: a turn with no record.
    if (!taken?.moves || (e.phase === "start" && taken.moves.length && !begins)) this.untold(session);
    for (const move of taken?.moves ?? []) {
      if (move.record === undefined) continue; // no record yet, so no check of it either: it will be unassessed
      if (move.endedAt !== null) this.finish(move.record);
      else this.begin(session, move.record, move.startedAt, e.cwd);
    }
  }

  end(...[, , , record]: Parameters<TurnMeasurer["end"]>) {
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
             SELECT 1 FROM team_hold_turns v JOIN team_ruled_tasks rt ON rt.task = v.task WHERE v.turn = k.turn)`,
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

  /** A session's log told of a turn that has no record: noted for each task it is offered or holds. */
  private untold(session: string) {
    try {
      this.db
        .prepare(
          `INSERT INTO team_task_strays(task, kind, session, at) SELECT DISTINCT h.task, 'mark', h.session, ? FROM team_holds h
             JOIN team_ruled_tasks rt ON rt.task = h.task WHERE h.session = ? AND h.ended IS NULL`,
        )
        .run(this.now(), session);
    } catch (error) {
      this.say(session, "couldn't note a turn that has no record", error);
    }
  }

  /** The folder a turn runs in is one its session worked in for every task the turn is about, wherever the ledger puts it. */
  private worksIn(record: number, folder: string) {
    this.db
      .prepare(
        `INSERT OR IGNORE INTO team_hold_folders(hold, folder) SELECT v.hold, ? FROM team_hold_turns v
           JOIN team_ruled_tasks rt ON rt.task = v.task WHERE v.turn = ?`,
      )
      .run(folder, record);
  }

  private begin(session: string, record: number, startedAt: number, cwd: string | null | undefined) {
    if (this.open.has(record) || startedAt < this.since) return;
    try {
      const at = cwd === undefined ? (this.db.prepare("SELECT cwd FROM sessions WHERE key = ?").get(session) as { cwd: string | null } | undefined)?.cwd : cwd;
      const place = at && this.teamOn(at) ? this.places.get(folderKey(at)) : undefined;
      if (!at || !place) return;
      const folder = this.rootOf(at);
      const before = this.before(session, folder, startedAt);
      const key = folderKey(folder);
      const around = [...this.open.values(), ...this.closing].filter((t) => inside(t.key, key) || inside(key, t.key));
      const others = around.filter((t) => t.session !== session);
      const on = this.write(at, () => {
        this.worksIn(record, at);
        this.db.prepare("DELETE FROM team_turn_checks WHERE turn NOT IN (SELECT id FROM turn_records)").run();
        // With nothing to compare it with, that is all it says. Its end is still looked at: that is the next turn's baseline.
        this.db
          .prepare("INSERT INTO team_turn_checks(turn, state, place) VALUES (?, ?, ?) ON CONFLICT DO NOTHING")
          .run(record, before ? "under-way" : "none", fromRoot(place));
      });
      if (!on) return;
      const beside = new Set(others.map((t) => t.key));
      const turn: Open = { session, cwd: at, folder, key, record, noticed: this.begun, over: false, from: before ? [before] : [], beside, start: null };
      for (const t of others) t.beside.add(key);
      this.open.set(record, turn);
      if (!before) return;
      turn.start = this.look(folder)
        .then(async (look) => {
          turn.from.push(look);
          const files = await this.between(folder, before, look);
          const early = !around.length && startedAt - before.finished <= SOON_MS ? ("soon" as const) : ("anyone" as const);
          return { look, files: files.map((f) => ({ ...f, early })) };
        })
        .catch((error) => {
          this.say(session, "couldn't look at the folder at a turn's start", error);
          return null;
        });
    } catch (error) {
      this.say(session, "couldn't begin a turn's check", error);
    }
  }

  /**
   * Notes whether another session was at work in the turn's own checkout during it, by the turns seen here and by the
   * logs: then nobody can say which of them changed a file. One in a checkout inside this one, or around it, may only
   * have changed what is in both.
   */
  private besides(turn: Open) {
    const others = this.db
      .prepare(
        `SELECT DISTINCT s.cwd FROM turn_records t JOIN events e ON e.at BETWEEN t.started_at AND t.ended_at
           JOIN sessions s ON s.key = e.session AND s.key <> t.session AND s.cwd IS NOT NULL WHERE t.id = ?`,
      )
      .all(turn.record) as Array<{ cwd: string }>;
    for (const { cwd } of others) {
      const key = folderKey(this.placeOf(cwd)?.root ?? cwd);
      if (inside(key, turn.key) || inside(turn.key, key)) turn.beside.add(key);
    }
    if (turn.beside.has(turn.key)) this.db.prepare("UPDATE team_turn_checks SET alone = 0 WHERE turn = ?").run(turn.record);
  }

  private finish(record: number) {
    const turn = this.open.get(record);
    if (!turn) return;
    this.open.delete(record);
    this.closing.add(turn);
    this.lastEnded.set(turn.key, this.begun);
    const check = async () => {
      let files: Checked[] | null = null;
      try {
        const noted = () => {
          this.worksIn(record, turn.cwd);
          this.besides(turn);
        };
        if (!this.write(turn.folder, noted)) return;
        const start = await turn.start;
        const end = await this.look(turn.folder);
        if (start) files = [...start.files, ...(await this.between(turn.folder, start.look, end))];
      } catch (error) {
        this.say(turn.session, "couldn't look at the folder at a turn's end", error);
      }
      if (turn.start === null) return;
      this.write(turn.folder, () => {
        this.besides(turn);
        this.store(record, files && files.map((f) => this.whose(turn, f)));
      });
    };
    this.checking.set(
      record,
      check()
        .catch((error) => this.say(turn.session, "couldn't note a turn's check", error))
        .finally(() => {
          this.closing.delete(turn);
          this.checking.delete(record);
          this.tidy(turn);
          this.deps.onChange?.();
        }),
    );
  }

  /** A file that changed around a turn, or during it, also in another checkout where another session was at work: anyone's. */
  private whose(turn: Open, file: Checked): Checked {
    const at = this.fileKey(turn.key, file.path);
    return [...turn.beside].some((k) => k !== turn.key && inside(at, k)) ? { ...file, early: "anyone" } : file;
  }

  /** What a turn's check came to, once. Null: it couldn't be made. */
  private store(record: number, files: Checked[] | null) {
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
  private before(session: string, folder: string, startedAt: number): Look | undefined {
    if (startedAt > this.clock() || startedAt <= this.unclear) return undefined;
    const log = (this.db.prepare("SELECT file FROM sessions WHERE key = ?").get(session) as { file: string | null } | undefined)?.file;
    // The engine before this one read the clock for itself: of its look, the session's own log has to show the order.
    const known = (l: Look) => !l.readTo || (!!log && l.readTo.has(log));
    return this.looks.get(folderKey(folder))?.findLast((l) => l.finished < startedAt && known(l));
  }

  /** Whether a folder that a log names is in a checkout. There can be hundreds of folders, so each is resolved once and only those inside are placed. */
  private isIn(cwd: string, key: string): boolean {
    const name = folderKey(cwd);
    const known = this.places.get(name);
    if (known) return folderKey(known.root ?? known.folder) === key;
    if (!this.real.has(name)) {
      const real = canonicalPath(cwd);
      this.real.set(name, real && folderKey(real));
    }
    const real = this.real.get(name);
    if (!real || !inside(real, key)) return false;
    const at = this.placeOf(cwd);
    if (!at) this.real.set(name, null);
    return !!at && folderKey(at.root ?? at.folder) === key;
  }

  /** How long each log of the sessions in a checkout is now. One that can't be told is left out. */
  private logsOf(key: string): Record<string, number> {
    const rows = this.db
      .prepare("SELECT cwd, file FROM sessions WHERE cwd IS NOT NULL AND file IS NOT NULL ORDER BY updated_at DESC LIMIT ?")
      .all(LOGS_KEPT * 40) as Array<{ cwd: string; file: string }>;
    const logs: Record<string, number> = {};
    let n = 0;
    for (const { cwd, file } of rows) {
      if (!this.isIn(cwd, key)) continue;
      try {
        // A compressed log is read as its text, so its size says nothing of how far that goes.
        if (!isArchive(file)) logs[file] = statSync(file).size;
      } catch {
        // Gone, or not to be read just now.
      }
      if (++n === LOGS_KEPT) break;
    }
    return logs;
  }

  /**
   * Looks at a folder, from now or later but never from before: one look at a time, and whoever asks while one is
   * under way shares the one after it. It fails rather than leave anything out unsaid.
   */
  private look(folder: string): Promise<Look> {
    const key = folderKey(folder);
    const line = this.lines.get(key) ?? { tail: Promise.resolve(), next: null };
    this.lines.set(key, line);
    if (line.next) return line.next;
    const mine = line.tail.then(() => {
      line.next = null;
      return this.take(folder, key);
    });
    line.next = mine;
    line.tail = mine.then(
      () => {},
      () => {},
    );
    return mine;
  }

  private async take(folder: string, key: string): Promise<Look> {
    const n = ++this.begun;
    // What had ended by now changed nothing after this look.
    const ended = this.holds().filter((h) => h.key === key && h.ended);
    const finished = [...this.closing].filter((t) => t.key === key);
    const tree = await this.deps.snapshots.snapshot(folder, { whole: true });
    // Held from here on: the store may be tidied while the rest of the folder is looked through.
    const taking = {};
    this.taking.set(taking, { key, tree });
    try {
      this.keep(folder);
      const left = await watchedFiles(folder, this.deps.limits, this.placeIn(key));
      if (!left) throw new Error("the folder couldn't be looked through for the files its snapshots leave out");
      // The logs after the clock: what is beyond these lengths was written after both.
      const look = { n, end: this.begun, tree, left, finished: this.clock() };
      const logs = this.logsOf(key);
      await this.follow(folder, key, look, ended, logs);
      for (const turn of finished) turn.over = true;
      this.looks.set(key, [...(this.looks.get(key) ?? []), look].slice(-LOOKS_KEPT));
      return look;
    } finally {
      this.taking.delete(taking);
      this.keep(folder);
    }
  }

  /**
   * The folders of runs' tasks that weren't looked at since the claim or the offer ended (also when the task's
   * completion was the run's end, team_watched_tasks), each with the checkout whose looks show it: its own, or the
   * outermost one of the same claim or offer it is inside, as a registered folder in a project's own is.
   */
  private holds(task: string | null = null): HoldIn[] {
    const rows = this.db
      .prepare(
        `SELECT f.hold, f.folder, f.closed, h.task, rt.run, h.ended IS NOT NULL AS ended FROM team_hold_folders f JOIN team_holds h ON h.hold = f.hold
           JOIN team_watched_tasks rt ON rt.task = h.task
          WHERE f.hold IN (SELECT hold FROM team_hold_folders WHERE closed = 0) AND (?1 IS NULL OR h.task = ?1)`,
      )
      .all(task) as unknown as Array<Omit<HoldIn, "key" | "seenAt"> & { closed: number }>;
    const places = new Map(rows.map((r) => [r.folder, this.placeOf(r.folder)]));
    return rows.flatMap((r) => {
      if (r.closed) return [];
      const own = places.get(r.folder);
      // One that can't be placed, and wasn't before, is shown by nothing else: it may have been a checkout of its own.
      const outer = rows
        .flatMap((o) => (o.hold === r.hold && places.get(o.folder)?.root) || [])
        .sort((x, y) => x.length - y.length)
        .find((root) => own?.root && inside(folderKey(own.root), folderKey(root)) && this.places.get(folderKey(root))?.repository === own.repository);
      const seenAt = outer ?? own?.root ?? r.folder;
      return [{ ...r, key: folderKey(seenAt), seenAt }];
    });
  }

  /**
   * What changed in a folder since the last look at it, for each task that was offered or held there meanwhile: noted,
   * unless a turn accounts for it. That is a turn assessed for the task itself, compared from no later than the last
   * look; or one that went on all the while and is assessed for another task of the run. A turn accounts for what is
   * in its own folder. With no look before this one nobody can tell what changed, and that is noted too. This look
   * then takes the last one's place, in one write with the notes.
   */
  private async follow(folder: string, key: string, look: Look, ended: readonly HoldIn[], logs: Record<string, number>) {
    const last = this.looks.get(key)?.at(-1);
    const around = [...this.open.values(), ...this.closing].filter((t) => !t.over && (inside(t.key, key) || inside(key, t.key)));
    const throughout = around.filter((t) => last !== undefined && t.noticed < last.n);
    // Its own check begins no later than the last look and goes on at least to this one.
    const compared = (t: Open) => {
      const from = t.from.at(0);
      if (!from) return false;
      return last !== undefined && (from === last || from.end < last.n) && (t.key === key || this.open.has(t.record));
    };
    const its = this.db.prepare("SELECT 1 FROM team_hold_turns WHERE turn = ? AND task = ?");
    const anothers = this.db.prepare(
      "SELECT 1 FROM team_hold_turns v JOIN team_run_tasks rt ON rt.task = v.task WHERE v.turn = ? AND v.task <> ? AND rt.run = ? LIMIT 1",
    );
    const left = [...new Map(this.holds().flatMap((h) => (h.key === key ? [[h.task, h.run] as const] : [])))].flatMap(([task, run]) => {
      const own = around.filter((t) => its.get(t.record, task) !== undefined);
      // No look before this one, and none before its own turn: that turn's finding says so already.
      if (!last && own.some((t) => !t.from.length)) return [];
      const covered = [...own, ...throughout.filter((t) => anothers.get(t.record, task, run) !== undefined)].filter(compared).map((t) => t.key);
      return covered.some((k) => inside(key, k)) ? [] : [{ task, covered }];
    });
    let files: File[] | null = [];
    if (left.length)
      files = last
        ? await this.between(folder, last, look).catch((error) => {
            this.say("", "couldn't compare two looks at a folder", error);
            return null;
          })
        : null;
    // Whose it was can be said only of a turn that went on all the while, with no other beside it.
    const beside = [...this.lastEnded].some(([k, n]) => k !== key && n >= (last?.n ?? 0) && (inside(k, key) || inside(key, k)));
    const whose = files && around.length === 1 && throughout.length === 1 && !beside ? around[0].session : null;
    const on = this.write(folder, () => {
      for (const { task, covered } of left) {
        const strayed = files?.filter((f) => !covered.some((k) => inside(this.fileKey(key, f.path), k))) ?? null;
        if (strayed?.length === 0) continue;
        this.db
          .prepare("INSERT INTO team_task_strays(task, kind, session, files, at) VALUES (?, 'folder', ?, ?, ?)")
          .run(task, whose, strayed && JSON.stringify(strayed.slice(0, FILES_KEPT)), look.finished);
      }
      for (const h of ended) this.db.prepare("UPDATE team_hold_folders SET closed = 1 WHERE hold = ? AND folder = ?").run(h.hold, h.folder);
      this.db
        .prepare(
          `INSERT INTO team_folder_looks(folder, tree, left_out, logs, at) VALUES (?, ?, ?, ?, ?)
           ON CONFLICT(folder) DO UPDATE SET tree = excluded.tree, left_out = excluded.left_out, logs = excluded.logs, at = excluded.at`,
        )
        .run(key, look.tree, JSON.stringify(Object.fromEntries(look.left)), JSON.stringify(logs), look.finished);
      this.db
        .prepare("DELETE FROM team_folder_looks WHERE folder NOT IN (SELECT folder FROM team_folder_looks ORDER BY at DESC, folder = ? DESC LIMIT ?)")
        .run(key, FOLDERS_KEPT);
    });
    if (!on) throw new Error("Team isn't on there any more");
  }

  /**
   * Lets the store drop what is no longer needed of a checkout. A turn's own measurement does that for the folder the
   * turn ran in (src/turn-changes.ts), so this is for a checkout looked at only for sessions further in, and never while
   * a turn is measured there: the store doesn't know what that one still compares with.
   */
  private tidy(turn: Open) {
    if (folderKey(turn.cwd) === turn.key) return;
    try {
      const measured = this.db
        .prepare("SELECT s.cwd FROM turn_records t JOIN sessions s ON s.key = t.session WHERE s.cwd IS NOT NULL AND (t.ended IS NULL OR t.changes = 'pending')")
        .all() as Array<{ cwd: string }>;
      const there = [...measured, ...this.open.values(), ...this.closing].some(({ cwd }) => folderKey(cwd) === turn.key);
      if (!there) this.deps.snapshots.tidy(turn.folder);
    } catch (error) {
      this.say(turn.session, "couldn't tidy the looks at a folder", error);
    }
  }

  /** Has the store hold every state of a folder that something may still be compared with. */
  private keep(folder: string) {
    const key = folderKey(folder);
    const looks = [...(this.looks.get(key) ?? []), ...[...this.open.values(), ...this.closing].filter((t) => t.key === key).flatMap((t) => t.from)];
    const taking = [...this.taking.values()].filter((t) => t.key === key).map((t) => t.tree);
    this.deps.snapshots.keep(folder, [...looks.map((l) => l.tree), ...taking]);
  }

  /**
   * What differs between two looks at a folder that always needs the owner: any file that is gone, and any with a
   * sensitive path. Named, as it is judged, by its path from the repository's root.
   */
  private async between(folder: string, from: Look, to: Look): Promise<File[]> {
    const place = this.placeIn(folderKey(folder));
    const files: File[] = [];
    for (const f of await this.deps.snapshots.changed(folder, from.tree, to.tree)) {
      const file = changedFile(f, place);
      if (file.concern) files.push(file);
    }
    const differ = [...new Set([...from.left.keys(), ...to.left.keys()])].filter((path) => from.left.get(path) !== to.left.get(path));
    if (!differ.length) return files;
    // A file the snapshots hold is compared by what it says, above: one written again with the same text didn't change.
    const held = new Set([...(await this.deps.snapshots.paths(folder, from.tree)), ...(await this.deps.snapshots.paths(folder, to.tree))]);
    for (const path of differ) {
      if (held.has(path)) continue;
      const status = !from.left.has(path) ? "A" : !to.left.has(path) ? "D" : "M";
      files.push(changedFile({ path, status }, place));
    }
    return files;
  }

  private say(session: string, what: string, error: unknown) {
    console.log(`[team] ${session ? `${session.slice(0, 20)}: ` : ""}${what} (${(error as Error).message})`);
  }
}
