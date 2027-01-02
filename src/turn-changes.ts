// What each turn changed in its workspace, measured rather than inferred: a
// snapshot when the agent's log marks a turn's start, another at its end,
// compared (workspace-snapshots.ts). Works the same for every agent whose log
// the engine reads. Only turns that start while the engine runs can be
// measured; earlier ones keep the page's tool-call reconstruction. Where the engine was started again during a turn or
// right after it, and the one before had looked at the folder before the turn began, the turn is measured from there
// (`overRestart`): nothing it changed is missing, and what was changed right after it may be listed with it.
//
// How sure a result is:
// - complete: the baseline was taken before the agent's first model call of
//   the turn, and no other session in the same folder was active meanwhile;
// - partial: the baseline came late (the engine reads logs every 2 s; a turn
//   whose first call finished before it may have changed files already), so
//   files may be missing and per-file counts may be short. Where the folder was
//   looked at before the turn began and no other session was at work in it
//   since (`earlier`), the turn is measured from there instead and nothing is
//   missing;
// - shared: another session in the same folder was active during the turn.
//   Files this turn's own tool calls named are attributed to it; the rest
//   are listed as changed during the turn, not attributed.
// Edits a person makes in the folder during a turn can't be told apart from
// the agent's; the page words a complete result as changes "during this turn".
import { headMark } from "./branch-files.ts";
import type { Db } from "./db.ts";
import type { Engine, TurnEvent } from "./engine.ts";
import { conversation } from "./queries.ts";
import { endOutOfOrder, linkTurnChanges, markTurnChanges, type MarkTaken, type TurnMove } from "./turn-records.ts";
import { WorkspaceSnapshots, type FileChange } from "./workspace-snapshots.ts";

export type TurnStatus = "complete" | "partial" | "shared";
export interface StoredFile extends FileChange {
  /** Named by this turn's own tool calls (always true unless the turn is shared). */
  attributed: boolean;
  /** It stood so already when the session's turn right before this one was measured, whose record has it too. */
  before?: true;
}
export interface TurnChangesView {
  turnAt: number;
  endAt: number;
  status: TurnStatus;
  note?: string;
  files: StoredFile[];
}

interface Open {
  cwd: string;
  turnAt: number;
  /** The client's own name for the turn, where its start gave one. */
  name?: string | number;
  baselineAt: number;
  base: Promise<string>;
  /** Where the checkout's HEAD stood right after that snapshot (src/branch-files.ts). */
  head?: string | null;
  /**
   * When the first snapshot had been taken; undefined until it has. `at` is the latest time the computer's clock can
   * have shown until then, also if it was set back meanwhile; `ticks` is by a clock that nobody sets.
   */
  took?: { at: number; ticks: number };
  /** The turn's record, where it has one. */
  record?: number;
  /** The engine was started again since it began. Its first snapshot is from before that, and from before the turn. */
  restarted?: true;
  /** The log's next line was being written when its start was read: it may be its end. */
  cut: boolean;
  /**
   * No record knows of this start. `untimed`: the mark had no time of its own, and `turnAt` is when it was read.
   * `part`: the turn has a record, but this engine first read of it in a later part of its prompt.
   */
  loose?: "untimed" | "part";
}

/** A session's turn that ended: where its measurement began and ended, or null where that wasn't a whole one of its own. */
interface Ended {
  turnAt: number;
  endAt: number;
  cwd: string;
  saw: Promise<{ tree: string; head: string | null; to: string } | null>;
}

/** Marks older than this before the engine started are history being read, not live turns. */
const LIVE_SLACK_MS = 30_000;
/** What is said of a turn that is measured over a restart of the engine. */
export const RESTARTED_NOTE =
  "Agent Connector was started again during this turn or right after it. It is measured from before the turn to its first look after that, so files changed right after the turn may be listed too.";
/** What is said of a turn that is measured together with the one right before it. */
export const TOGETHER_NOTE =
  "This turn was over before its folder could be read at its start. It began right after the session's turn before it, and is measured from before that one, so files that turn changed are listed too.";
/** What is said of a turn that is measured from an older look at its folder. */
export const LONG_BEFORE_NOTE =
  "This turn had started working, or was over, before its folder could be read at its start. It is measured from the last look at the folder before it, so files that changed there in between are listed too.";
/** The state of a folder before a turn. `alone`: it is from longer before, and whether no other session was at work there since. */
export interface Earlier {
  tree: string;
  head: string | null;
  alone?: () => boolean;
}
/** The next turn of a session began right after the last where no more than this lies between them: nobody looked at the folder since. */
const RIGHT_AFTER_MS = 10_000;
/** Where the records don't say which turn a mark is of: a start this soon after another is the same turn's prompt in several parts. */
const SAME_TURN_MS = 2000;

/** Whether a mark names another turn than the one being measured. */
const another = (turn: Open, e: TurnEvent) => e.turn !== undefined && turn.name !== undefined && turn.name !== e.turn;

const slash = (p: string) => p.replaceAll("\\", "/").toLowerCase();
/**
 * Whether two sessions work in one folder, for what each changed there: with both in a turn at once, neither turn's
 * changes can all be told apart. The wake-ups ask it too, so as not to bring that about (src/team-wakes.ts).
 */
export const sameFolder = (a: string, b: string) => slash(a) === slash(b);

/** What a session's own tool calls said from the start of one of its turns to its end: what a file is looked for in (`callsName`). */
export function ownCalls(db: Db, engine: Engine, key: string, turnAt: number, endAt: number): string {
  const items = conversation(db, engine, key, 2000) ?? [];
  return slash(
    items
      .filter((i) => i.tool && (i.at === undefined || (i.at >= turnAt - 1000 && i.at <= endAt + 2000)))
      .map((i) => i.tool!.input ?? "")
      .join("\n"),
  );
}

/** Whether a turn's own tool calls named a file: in a folder others worked in too, only such a file is the turn's. */
export function callsName(calls: string, f: { path: string; old?: string }): boolean {
  const base = f.path.split("/").pop()!.toLowerCase();
  return calls.includes(slash(f.path)) || (base.length > 3 && calls.includes(base)) || (!!f.old && calls.includes(slash(f.old)));
}

export class TurnChanges {
  private db: Db;
  private engine: Engine;
  private shots: WorkspaceSnapshots;
  private since: number;
  private now: () => number;
  private ticks: () => number;
  /**
   * A snapshot of the folder from before a recorded turn began, with no other session at work there since, where
   * something took one (src/team-baselines.ts). It is only the baseline of a turn whose own came late.
   */
  earlier?: (record: number, folder: string) => Earlier | undefined;
  /**
   * For a recorded turn that began before this engine ran: its folder as an earlier engine last saw it before the turn,
   * where one did and nobody else was at work there (src/team-baselines.ts).
   */
  overRestart?: (
    record: number,
    session: string,
    startedAt: number,
    cwd: string | null | undefined,
  ) => { cwd: string; tree: string; head: string | null } | undefined;
  private open = new Map<string, Open>();
  private finishing = new Map<Promise<void>, Open>();
  /** The last turn of each session that was over, for one that begins right after it (`together`). */
  private last = new Map<string, Ended>();

  /** `snapshots`: the data folder's store, or the folder itself for a store of its own. One folder takes one store: it queues its git work. */
  constructor(
    db: Db,
    engine: Engine,
    snapshots: string | WorkspaceSnapshots,
    since = Date.now(),
    now: () => number = Date.now,
    ticks: () => number = () => performance.now(),
  ) {
    this.db = db;
    this.engine = engine;
    this.shots = typeof snapshots === "string" ? new WorkspaceSnapshots(snapshots) : snapshots;
    this.since = since;
    this.now = now;
    this.ticks = ticks;
  }

  /**
   * Called with each turn mark the engine reads, once the read that found it is stored (the engine's "turns"
   * event): what begins here runs on by itself, and can't be undone with a read that failed.
   *
   * `taken` is what the turn records made of the mark when it was read (src/turn-records.ts, which has the rules):
   * the turns it began and ended are the ones measured here, and a mark that did nothing does nothing here. A mark
   * they couldn't decide, having no time of its own and naming no turn they know, is taken by when it was read, as
   * it was before there were records.
   */
  onTurn(e: TurnEvent, taken?: MarkTaken) {
    const key = `${e.agent}:${e.sessionId}`;
    if (taken?.old) return; // a line of long ago, written again
    if (!taken?.moves) return this.undecided(key, e, taken?.at ?? e.at ?? this.now());
    // Its prompt goes on. (An engine that started in the midst of it measures from here.)
    if (taken.part && !this.open.has(key)) return this.undecided(key, e, taken.at, "part");
    const begins = taken.moves.some((m) => m.endedAt === null);
    const ended = taken.moves.find((m) => m.endedAt !== null);
    for (const move of taken.moves) {
      if (move.endedAt === null) this.begin(key, move, e, ended);
      // The turn that the next one's start ends is ended with it, in begin.
      else if (!begins) this.end(key, move.startedAt, taken.at, move.record, move);
    }
    // A start with no time that ended the turn before it: its own turn has no record.
    if (e.phase === "start" && taken.moves.length && !begins) this.undecided(key, e, taken.at);
    // An end that is no recorded turn's still ends one that only a start without a time told of.
    const turn = this.open.get(key);
    if (e.phase === "end" && !taken.moves.length && turn?.loose === "untimed" && !another(turn, e)) this.finishNow(key, turn, taken.at);
  }

  /** The turn began: any before it is over, and `ended` with it when that is the turn it ended. */
  private begin(key: string, move: TurnMove, e: TurnEvent, ended?: TurnMove) {
    const last = this.open.get(key);
    const again = this.again(key, move.record, move.startedAt, e.turn, e.cwd);
    if (!again && move.startedAt < this.since - LIVE_SLACK_MS) {
      // Reading history. Or the clock was set back, and the turn it says began now ended the one before.
      if (last && ended && last.record !== undefined && last.record === ended.record) this.finishNow(key, last, move.startedAt, ended);
      return;
    }
    if (last) {
      // It is being measured already, from a mark of its start that had no time.
      if (last.loose === "untimed" && Math.abs(move.startedAt - last.turnAt) < SAME_TURN_MS) return;
      // One that began in the same instant (only the client's names tell the two apart) lasted no time: whatever
      // changes from here on is the new turn's.
      if (last.turnAt === move.startedAt) this.drop(key, last);
      else this.finishNow(key, last, move.startedAt, ended); // no end mark for the last: it ended here
    }
    if (again) this.open.set(key, again);
    if ((again || this.measure(key, e, move.startedAt, move.record)) && move.record !== undefined)
      this.note(key, () => markTurnChanges(this.db, move.record!, "pending", true));
  }

  /** The measurement of a turn from before this engine, from what an earlier one saw before it, or null. */
  private again(key: string, record: number | undefined, turnAt: number, name?: string | number, cwd?: string | null): Open | null {
    const seen = record === undefined || turnAt >= this.since ? undefined : this.overRestart?.(record, key, turnAt, cwd);
    if (!seen) return null;
    const { tree, head } = seen;
    const took = { at: turnAt, ticks: Number.NEGATIVE_INFINITY };
    return { cwd: seen.cwd, turnAt, name, baselineAt: turnAt, base: Promise.resolve(tree), head, took, record, cut: false, restarted: true };
  }

  /** A mark the records couldn't decide, at `at`. */
  private undecided(key: string, e: TurnEvent, at: number, loose: Open["loose"] = e.at === undefined ? "untimed" : undefined) {
    if (at < this.since - LIVE_SLACK_MS) return; // reading history
    const turn = this.open.get(key);
    if (turn) {
      if (e.phase === "end" && another(turn, e)) return;
      if (e.phase === "start" && at - turn.turnAt < SAME_TURN_MS) return; // the same turn's prompt in several parts
      this.finishNow(key, turn, at); // its end, or a new turn with no end mark for it: it ended here
    }
    if (e.phase === "start") this.measure(key, e, at, undefined, loose);
  }

  /** Begins measuring, in the folder the session was in when the mark was read. False when that folder can't be. */
  private measure(key: string, e: TurnEvent, turnAt: number, record?: number, loose?: Open["loose"]): boolean {
    const cwd = e.cwd === undefined ? (this.db.prepare("SELECT cwd FROM sessions WHERE key = ?").get(key) as { cwd?: string } | undefined)?.cwd : e.cwd;
    if (!cwd || this.shots.skipReason(cwd)) return false;
    // Before the snapshot: a branch that is left while that is taken may be the one whose files it holds.
    const head = headMark(cwd);
    const base = this.shots.snapshot(cwd);
    base.catch((error) => console.log(`[changes] ${key.slice(0, 20)}: no baseline (${(error as Error).message})`));
    const began = { at: this.now(), ticks: this.ticks() };
    const turn: Open = { cwd, turnAt, name: e.turn, baselineAt: began.at, base, head, record, cut: e.cut === true, loose };
    base.then(
      () => {
        const ticks = this.ticks();
        turn.took = { at: Math.max(this.now(), began.at + ticks - began.ticks), ticks };
      },
      () => {},
    );
    this.open.set(key, turn);
    return true;
  }

  /**
   * The session's turn that began at `turnAt` ended at `endAt`: by a mark, or because its process is gone
   * (src/turn-records.ts). The measurement under way for exactly that turn ends here. One of another turn is left
   * alone; one whose start no record knows of is of the turn the session was in, and ends too. `move`: what
   * the records say of that end. A turn that an earlier engine was measuring is taken up here where no pass did so
   * yet: begun only with the next pass, its measurement would count a turn that began in the folder meanwhile.
   */
  end(key: string, turnAt: number, endAt: number, record?: number, move?: TurnMove) {
    const turn = this.open.get(key) ?? (record !== undefined && this.waits(record) ? this.again(key, record, turnAt) : null);
    if (!turn) return;
    const its = record === undefined || turn.record === undefined ? turn.turnAt === turnAt : turn.record === record;
    if (its || turn.loose) this.finishNow(key, turn, endAt, move);
  }

  /** A record that waits for a measurement which isn't under way. */
  private waits(record: number): boolean {
    for (const t of [...this.open.values(), ...this.finishing.values()]) if (t.record === record) return false;
    return this.db.prepare("SELECT 1 FROM turn_records WHERE id = ? AND changes = 'pending'").get(record) !== undefined;
  }

  /**
   * The turn is over: its measurement is finished in the background. `move`: the end of its record, if that is what
   * ended it. The measurement is the record's only then, and only if the turn is known to have been running when its
   * first snapshot had been taken. (And only if the two have one end: with the clock set back, a mark can date it
   * before the turn began.) Two snapshots of what the turn left show no change, whatever it changed.
   */
  private finishNow(key: string, turn: Open, endAt: number, move?: TurnMove) {
    this.open.delete(key);
    const { took } = turn;
    // Asked now: whoever took it may let go of it once the turn is over.
    const earlier = turn.record === undefined ? undefined : this.earlier?.(turn.record, turn.cwd);
    // By the end's own time, where it has one. (One written later was given a later time, unless the clock was set back
    // meanwhile.) Otherwise by when the runtime was last seen in the turn.
    const ran = turn.restarted || (took && move && (move.endTimed ? !turn.cut && endAt > took.at : move.busyAt !== undefined && move.busyAt > took.ticks));
    this.complete(key, turn, endAt, { its: move?.endedAt === endAt, ran: Boolean(ran), earlier });
  }

  /** Finishes a turn's measurement in the background, and keeps what it saw for the session's next turn. */
  private complete(key: string, turn: Open, endAt: number, how: { its: boolean; ran: boolean; earlier?: Earlier }) {
    const last = this.last.get(key);
    const after = last && sameFolder(last.cwd, turn.cwd) && turn.turnAt >= last.endAt && turn.turnAt - last.endAt <= RIGHT_AFTER_MS ? last : undefined;
    const work = this.finish(key, turn, endAt, { ...how, after });
    this.last.set(key, { turnAt: turn.turnAt, endAt, cwd: turn.cwd, saw: work.catch(() => null) });
    this.track(
      key,
      turn,
      work.then(() => {}),
    );
  }

  /** The turn's measurement comes to nothing: there will be no row for it. */
  private drop(key: string, turn: Open) {
    this.open.delete(key);
    this.noted(key, turn);
  }

  /**
   * Looks at every record that waits for its measurement, and at every measurement under way for a record: called
   * on each pass, once every mark read so far was given. A turn that has ended ends its measurement, whatever kept
   * its end from being told here. A record no measurement is under way for is measured from what an earlier engine saw
   * before the turn, where it was that one's (`overRestart`), and otherwise says `none` (a note that couldn't be
   * written when it was due). A measurement whose record is gone goes with it.
   */
  settle() {
    for (const [key, turn] of [...this.open]) {
      if (turn.record === undefined) continue;
      const r = this.db.prepare("SELECT ended_at, end_timed, closed_by FROM turn_records WHERE id = ?").get(turn.record) as
        | { ended_at: number | null; end_timed: number; closed_by: string }
        | undefined;
      if (!r) this.open.delete(key);
      else if (r.ended_at !== null) {
        const turnMark = { session: key, started_at: turn.turnAt, turn_id: turn.name ?? null };
        const endTimed = r.end_timed === 1 && r.closed_by === "log" && !endOutOfOrder(this.db, turnMark, r.ended_at);
        this.finishNow(key, turn, r.ended_at, { session: key, record: turn.record, startedAt: turn.turnAt, endedAt: r.ended_at, endTimed });
      }
    }
    const held = new Set([...this.open.values(), ...this.finishing.values()].map((t) => t.record));
    const waiting = this.db.prepare("SELECT id, session, started_at, turn_id, ended_at FROM turn_records WHERE changes = 'pending'").all() as Array<{
      id: number;
      session: string;
      started_at: number;
      turn_id: string | null;
      ended_at: number | null;
    }>;
    for (const r of waiting) {
      if (held.has(r.id)) continue;
      const turn = this.again(r.session, r.id, Number(r.started_at), r.turn_id ?? undefined);
      // Another turn of its session is measured by now: this one is over, or that one is only a later part of its prompt.
      const now = this.open.get(r.session);
      if (!turn || (r.ended_at === null && now && now.record !== undefined)) this.note(r.session, () => markTurnChanges(this.db, r.id, "none"));
      else if (r.ended_at === null) this.open.set(r.session, turn);
      else this.complete(r.session, turn, Number(r.ended_at), { its: true, ran: true });
    }
  }

  /**
   * Writes on a turn's record where its measurement stands. The measurement never depends on it: a note that can't
   * be written is logged, and the record keeps what it said until the next pass (settle).
   */
  private note(key: string, write: () => void) {
    try {
      write();
    } catch (error) {
      console.log(`[changes] ${key.slice(0, 20)}: couldn't note the measurement on the turn's record (${(error as Error).message})`);
    }
  }

  /** There will be no row for the record of this turn, if it has one. */
  private noted(key: string, turn: Open) {
    if (turn.record !== undefined) this.note(key, () => markTurnChanges(this.db, turn.record!, "none"));
  }

  /** A turn being finished in the background: logged if it fails, and waited for by settled(). */
  private track(key: string, turn: Open, work: Promise<void>) {
    const done = work
      .catch((error) => {
        console.log(`[changes] ${key.slice(0, 20)}: ${(error as Error).message}`);
        // No baseline, or the comparison failed: there will be no row for this measurement.
        this.noted(key, turn);
      })
      .finally(() => this.finishing.delete(done));
    this.finishing.set(done, turn);
  }

  /**
   * Resolves once nothing started so far is still running: turns being
   * finished, and the git work they queued (a tidy included). Open turns
   * aren't waited for; they finish when their end mark comes.
   */
  async settled(): Promise<void> {
    while (this.finishing.size) await Promise.all(this.finishing.keys());
    await this.shots.settled();
  }

  /**
   * `its`: the end is the one its record has, so what comes of it can be the measurement of that record. It is where the
   * turn was still running once its baseline had been taken (`ran`), or is measured from right before it (`earlier`), from
   * before the turn right before it (`after`), or from a look from longer before. What it saw is for the next one: null unless it is a whole measurement of a turn
   * that had the folder to itself.
   */
  private async finish(
    key: string,
    turn: Open,
    endAt: number,
    { its, ran, earlier, after }: { its: boolean; ran: boolean; earlier?: Earlier; after?: Ended },
  ): Promise<Awaited<Ended["saw"]>> {
    let from = { tree: await turn.base, head: turn.head ?? null };
    const to = await this.shots.snapshot(turn.cwd);
    const head = headMark(turn.cwd);

    // Late baseline: a model call of this turn finished before it was taken. Only calls after the turn's start
    // count: the previous turn's last reply often lands milliseconds before the next prompt (a queued or injected
    // message), and it changed nothing in this turn.
    const early = this.db.prepare("SELECT COUNT(*) AS n FROM events WHERE session = ? AND at > ? AND at < ?").get(key, turn.turnAt, turn.baselineAt) as {
      n: number;
    };
    // Its own baseline came too late, or nobody knows that it didn't: then it is measured from right before the turn
    // began, if something was seen there, and nothing of it is missing.
    let before = earlier && !earlier.alone && (early.n > 0 || !ran) ? await this.shots.diff(turn.cwd, earlier.tree, to).catch(() => null) : null;
    if (before) from = earlier!;
    // Otherwise it is measured from longer before. What isn't known to be its own is marked then (`stood`).
    let stood: ReadonlySet<string> | undefined;
    let longer: string | undefined;
    const measure = async (start: { tree: string; head: string | null }, own: string, note: string) => {
      const [both, since] = await Promise.all([this.shots.diff(turn.cwd, start.tree, to), this.shots.diff(turn.cwd, own, to)]).catch(() => [null, null]);
      if (!both || !since) return;
      [before, from, longer] = [together(both, since), start, note];
      const its = new Set(since.map((f) => f.path));
      stood = new Set(before.flatMap((f) => (its.has(f.path) ? [] : [f.path])));
    };
    // Nothing was seen right before it, because the turn before it had only just ended: a message that had waited for
    // that one's end began this. Then the two are measured together. What this one changed before the folder was read
    // at the other's end stands in that one's record.
    const saw = !before && (early.n > 0 || !ran) && after ? await after.saw : null;
    if (saw && !this.beside(key, turn.cwd, after!.turnAt, endAt).length) await measure(saw, saw.to, TOGETHER_NOTE);
    // Nor because nobody had a reason to look: its client began it by itself, such as when a command that it had left
    // running ended. Nobody else was at work in the folder since the last look, so what changed since is at least all
    // that this turn did.
    if (!before && (early.n > 0 || !ran) && earlier?.alone?.()) await measure(earlier, from.tree, LONG_BEFORE_NOTE);
    const changed = before ?? (await this.shots.diff(turn.cwd, from.tree, to));
    const late = early.n > 0 && !before;
    const measured = its && (ran || before !== null);
    // Other sessions in the same folder that did something during the turn.
    const others = this.beside(key, turn.cwd, turn.turnAt, endAt);
    const open = [...this.open.entries()].filter(([k, t]) => k !== key && sameFolder(t.cwd, turn.cwd));
    const othersOpen = open.map(([k]) => k);
    const shared = others.length > 0 || othersOpen.length > 0;

    // What this turn's own tool calls named, for attribution when the folder was shared.
    const named = shared ? ownCalls(this.db, this.engine, key, turn.turnAt, endAt) : "";
    const left = changed.length
      ? await this.shots.leftBehind(turn.cwd, from.tree, { from: from.head, to: head }, changed, to, { since: turn.turnAt }).catch(() => null)
      : null;
    const files: StoredFile[] = changed.map((f) => ({
      ...f,
      ...(left?.went.has(f.path) && { branch: true }),
      ...(stood?.has(f.path) && { before: true }),
      attributed: !shared || callsName(named, f),
    }));

    const status: TurnStatus = late ? "partial" : shared ? "shared" : "complete";
    const note =
      status === "partial"
        ? "The workspace was first read after this turn had already started working; files changed before that may be missing."
        : status === "shared"
          ? `Another session in this folder was active during this turn (${[...new Set([...others, ...othersOpen])].length}); only files this turn's own tool calls named are attributed to it.`
          : (longer ?? (turn.restarted && RESTARTED_NOTE));
    const insert = () =>
      this.db
        .prepare("INSERT INTO turn_changes (session, turn_at, end_at, status, note, files) VALUES (?, ?, ?, ?, ?, ?)")
        .run(key, turn.turnAt, endAt, status, note || null, JSON.stringify(files));
    // The row and the link to it from the record of exactly this turn are one write: a stop between them can't
    // leave the two apart. A savepoint, so it holds whether or not something else has a transaction open.
    let linked = false;
    try {
      this.db.exec("SAVEPOINT turn_changes_row");
      try {
        const { lastInsertRowid } = insert();
        // (The row says what it always said, also of a turn that wasn't measured. Then its record says so.)
        if (turn.record !== undefined && measured) linkTurnChanges(this.db, turn.record, turn.turnAt, endAt, lastInsertRowid);
        else if (turn.record !== undefined) markTurnChanges(this.db, turn.record, "none");
        // Whom it counted, for Team alone (src/team-beside.ts). Its check of the turn is there only while Team is on.
        if (turn.record !== undefined && shared) {
          const counted = [...others.map(() => null), ...open.map(([, t]) => t.record ?? null)];
          this.db.prepare("UPDATE team_turn_checks SET counted = ? WHERE turn = ?").run(JSON.stringify(counted), turn.record);
        }
        this.db.exec("RELEASE turn_changes_row");
        linked = true;
      } catch (error) {
        this.db.exec("ROLLBACK TO turn_changes_row; RELEASE turn_changes_row");
        throw error;
      }
    } catch (error) {
      console.log(`[changes] ${key.slice(0, 20)}: couldn't write the row with its turn's record (${(error as Error).message})`);
    }
    // The row doesn't depend on the record: if the two couldn't be written together, it is written as it always
    // was, and the record says none.
    if (!linked) {
      insert();
      this.noted(key, turn);
    }
    if (files.length) console.log(`[changes] ${key.slice(0, 20)}: ${files.length} file(s) changed (${status})`);
    this.engine.emit("change");
    // Older snapshot data can go once no turn in this folder still needs it.
    if (![...this.open.values()].some((t) => sameFolder(t.cwd, turn.cwd))) this.shots.tidy(turn.cwd);
    return measured && status === "complete" ? { tree: from.tree, head: from.head, to } : null;
  }

  /** The other sessions of a folder that did something between two times, by their logs. */
  private beside(key: string, cwd: string, from: number, to: number): string[] {
    return (
      this.db
        .prepare(
          `SELECT DISTINCT s.key FROM sessions s JOIN events e ON e.session = s.key
           WHERE s.key <> ? AND lower(s.cwd) = lower(?) AND e.at BETWEEN ? AND ?`,
        )
        .all(key, cwd, from, to + 2000) as Array<{ key: string }>
    ).map((r) => r.key);
  }
}

/**
 * What two turns changed, `both`, with what the second alone did, `since`: taken from before the first, a file that the
 * first made and the second deleted or renamed, or one that the second put back, would be nothing at all. And a copy made
 * by the first and the original deleted by the second would be a file that was renamed. So each file the second deleted
 * or renamed is told as just that, and each other file it changed by what became of it over the two.
 */
export function together(both: readonly FileChange[], since: readonly FileChange[]): FileChange[] {
  const shown = new Map(both.map((f) => [f.path, f]));
  const only = since.filter((f) => {
    const told = shown.get(f.path);
    if (f.status === "D") return told?.status !== "D";
    // A file renamed in both, by either name it had before, is one that was renamed.
    return f.status === "R" ? told?.status !== "R" : !told;
  });
  const again = new Set(only.map((f) => f.path));
  return [...both.filter((f) => !again.has(f.path)), ...only];
}

/** A session's measured turns, oldest first, for the page. */
export function turnChangesOf(db: Db, key: string): TurnChangesView[] {
  return (db.prepare("SELECT turn_at, end_at, status, note, files FROM turn_changes WHERE session = ? ORDER BY turn_at").all(key) as any[]).map((r) => ({
    turnAt: r.turn_at,
    endAt: r.end_at,
    status: r.status,
    note: r.note ?? undefined,
    files: JSON.parse(r.files),
  }));
}
