// Turn records: one row per turn of a session, saved when the agent's own log marks its start, so a restart no
// longer loses the turns that were open, and closed with how the turn ended (docs/adr/0007-team-coordination-loop.md).
//
// Who says a turn ended, in this order:
// - the agent's log: an end mark closes the record with the log's time and, when the log says so, the manner
//   (finished, stopped by the owner, error, usage limit). A mark read later, as history after a restart, counts
//   the same. A log that only says "ended" gives `unknown`;
// - the log again: a new turn's start with the last one still open closes the last, manner `unknown`;
// - the runtime: with no mark in the log, and the log read to its end, a record is closed `interrupted` only when
//   the session's process or thread is known to be gone (the integration's own liveness evidence, seen twice with
//   the log unmoved between). It ends when that was established, never earlier: what the session did after its
//   log's last line (a claim taken during a quiet tool call) is still inside its turn. Evidence that couldn't be
//   had changes nothing, and neither does a quiet log: there is no timer here.
// An ended record never changes (the table's trigger holds that too).
//
// No mark is lost to a write that failed. A mark whose record couldn't be written is kept as it is
// (`turn_marks_kept`), in the transaction that moves the log's offset past it, and applied later, before any other
// mark of its session and before anything is concluded about the session. If it can't even be kept, the engine's
// read of that log is undone and made again on the next pass, as for any write of the engine's own that failed.
//
// A record holds times, the ending, and where the turn ran (task claims, branch, commit). Never a prompt or a reply.
// Records are written whatever the project's Team setting, and expire with file-change records (src/db.ts).
//
// The rules, for the records here and for the file changes measured beside them (src/turn-changes.ts). They hold
// after any sequence of marks and events, however the marks were repeated, reordered within a read, or split between
// reads (test/turn-rules.test.ts holds the two to them over generated sequences):
//
//  1. One record per turn. Which turn a mark belongs to is decided once, here (decide), and the tracker is told: it
//     doesn't decide it again. That holds also while the records can't be written. Only a mark with no time of its
//     own that names no turn known here can't be decided: it is left to the tracker's own rule, by when it was read.
//  2. A turn is what its client names it, where its log gives a name: two names are two turns, however close, and an
//     end that names another turn is not the open one's. Where a name can be used again (a number), a turn is its
//     name and its start: the same two are the same turn, and another start is another turn. Without names, the
//     times decide: a start within two seconds of the open turn's, or inside a turn already recorded, is that
//     turn's own. A name decides also where the mark has no time: the open turn it names ends with it, at a time
//     that isn't known, and the record says so.
//  3. A mark read again changes nothing: no second record, no second measurement.
//  4. The marks of one read are taken in the order they happened (src/engine.ts), and each as things stood when it
//     was read: the folder its session was in goes with it.
//  5. Nothing outlives a read that was undone. The records are written inside the read; a measurement begins only
//     once the read is stored.
//  6. One measurement per measured turn, from the turn's start to its end, in the folder it started in. However the
//     turn ends (its log, the next turn's start, its process going), its measurement is settled: `recorded` with its
//     row, or `none`. A record says `pending` only while the tracker holds its measurement. A turn that was over
//     before this engine first looked at its folder wasn't measured, whatever row there is.
//  7. A turn is `interrupted` only if its log says nothing of its end, and the process or thread it began in is
//     known to be gone. What is left of another process, or of one never seen alive, says nothing of the turn. A line
//     of the log that was passed over unread may have told of the end, so a turn such a line may belong to ends
//     `unknown`.
//  8. readThrough is a time by which everything in the log had been read and recorded: it never passes a line that
//     wasn't read, a read that was undone, or a mark that waits for its record.
//
// `changes` says where the measurement of the record's turn stands. The tracker writes it, in the transaction that
// writes the `turn_changes` row, or where there will be none: `pending` while the turn's files are being measured,
// `recorded` with the id of the row that covers exactly this turn (the same session, start and end), or `none` when
// no row does and none will.
import { closeSync, openSync, readFileSync, readSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { sameTurnName, type TurnMark } from "./agents/types.ts";
import type { TurnEnding, TurnRecord } from "./api-types.ts";
import { TURN_CHANGES_KEEP_MS, type Db } from "./db.ts";
import { CHUNK, passedOver, readLongLine, wholeRecord, type TurnEvent } from "./engine.ts";
import { isArchive, readText } from "./files.ts";

/** Where a turn's measured file changes stand. `recorded` and `none` are final. */
export const TURN_CHANGES_STATES = ["pending", "recorded", "none"] as const;
export type TurnChangesState = (typeof TURN_CHANGES_STATES)[number];

/** A turn record as stored: the shared shape, plus where its file-change record stands. */
export interface StoredTurn extends TurnRecord {
  changes: TurnChangesState;
  /** The `turn_changes` row, once `changes` is `recorded`. */
  changesId: number | null;
  /** False when the log told of the turn's end without a time: `endedAt` is then the latest it can have been. */
  endTimed: boolean;
}

/** One thing that happened to a turn: it began (`endedAt` null), or it ended. */
export interface TurnMove {
  session: string;
  /** The turn's record. Left out for a turn whose record couldn't be written yet. */
  record?: number;
  startedAt: number;
  endedAt: number | null;
}

/** What a turn mark is, as decided when it was read. */
export interface MarkTaken {
  /** When it happened: its own time, or the time it was read when it has none. */
  at: number;
  /**
   * What it did, in order: nothing for a mark read again, a turn's end, a turn's beginning, or the end of the last
   * turn and the beginning of the next. Undefined for a mark that can't be decided: it has no time of its own, and
   * names no turn that is known.
   */
  moves?: TurnMove[];
}

/**
 * What a session's runtime shows now. "gone": its process or thread is known to be no longer there. "busy": there
 * and in a turn. "idle": there and in no turn. "unknown": it couldn't be told.
 */
export type TurnEvidence = "busy" | "idle" | "gone" | "unknown";

export interface TurnRecordsOptions {
  /** The runtime's word on a session, by key, for its turn that began at `turnAt`. Without it no record is ever closed on evidence. */
  evidence?: (session: string, turnAt: number) => TurnEvidence | Promise<TurnEvidence>;
  /** When this engine run began: older marks are history being read. */
  since?: number;
  now?: () => number;
  /** Told of a mark whose record couldn't be written, and was kept for later. */
  report?: (error: unknown) => void;
  /** The engine's chunk, where it isn't the usual one. */
  chunk?: number;
}

/** A second start mark this soon after the first is the same turn's prompt in several parts (as in turn-changes.ts). */
const SAME_TURN_MS = 2000;
/** A turn this young isn't judged by the runtime's evidence yet: the runtime may not show it. */
const EVIDENCE_GRACE_MS = 10_000;

interface Row {
  id: number;
  session: string;
  started_at: number;
  ended_at: number | null;
  end_timed: number;
  ended: TurnEnding | null;
  branch: string | null;
  commit_sha: string | null;
  changes: TurnChangesState;
  changes_id: number | null;
  idle_at: number | null;
  turn_id: string | null;
}

/** A mark kept because its record couldn't be written when it was read. */
interface Kept {
  id: number;
  session: string;
  phase: TurnMark["phase"];
  /** Its own time, or with `timed` 0 the latest it can have been. */
  at: number;
  timed: number;
  turn_id: string | null;
  ended: TurnMark["ended"] | null;
}

/**
 * Every claim the session held active at any time from `from` to `to`, oldest first, by the claims' own times:
 * it reads the same for a turn read as history. All of them, however many.
 */
function claimsDuring(db: Db, session: string, from: number, to: number): Array<{ id: string; acquired_at: number }> {
  return db
    .prepare(
      `SELECT id, acquired_at FROM work_claims WHERE session = ? AND acquired_at <= ? AND (state = 'active' OR (ended_at IS NOT NULL AND ended_at >= ?))
       ORDER BY acquired_at, id`,
    )
    .all(session, to, from) as Array<{ id: string; acquired_at: number }>;
}

/** What deciding a mark needs of a session's turns: as recorded, or as they will be with the marks kept applied. */
interface Turns {
  /** The session's most recent turn. `id` is 0 while it has no record. */
  last?: Pick<Row, "id" | "started_at" | "ended_at" | "turn_id">;
  /** Whether the client has begun a turn of this very name. */
  named(turn: string): boolean;
  /** Whether a turn before the last one ended at this time, by its log. */
  endedBefore(at: number): boolean;
}

/**
 * What a turn mark does: it ends the last turn, begins a new one, both, or nothing (it was read before). The one
 * place where that is decided, by rule 2 above. Undefined when it can't be: the mark has no time (`timed`), and no
 * name that is known.
 */
function decide(turns: Turns, e: Pick<TurnMark, "phase" | "turn">, at: number, timed: boolean): { ends: boolean; begins: boolean } | undefined {
  const nothing = { ends: false, begins: false };
  const { last } = turns;
  // The client named the turn, and so did the last one's mark: the names decide, not the times.
  const another = e.turn !== undefined && last !== undefined && last.turn_id !== null && !sameTurnName(last.turn_id, e.turn);
  if (!timed) {
    if (e.turn === undefined) return undefined;
    if (e.phase === "start" && turns.named(e.turn)) return nothing;
    if (!last || last.turn_id === null) return undefined;
    // An end of the last turn, or of another one that was over when this one began.
    if (e.phase === "end") return { ends: last.ended_at === null && !another, begins: false };
    // Another turn's start. It can't be recorded with no time, but whatever ran before it is over.
    return last.ended_at === null && another ? { ends: true, begins: false } : undefined;
  }
  if (e.phase === "end") {
    // Only the open turn can end, and only after it began. Anything else is a mark read again, or an end the
    // log repeats (Claude Code writes its turn's duration after the notice that the turn failed).
    if (!last || last.ended_at !== null || at < last.started_at || another) return nothing;
    // The turn before ended, by its log, at the very moment this one began: this is that end, read again.
    if (at === last.started_at && last.turn_id !== (e.turn ?? "") && turns.endedBefore(at)) return nothing;
    return { ends: true, begins: false };
  }
  // The client named the turn, and it is known by that very name: its start read again.
  if (e.turn !== undefined && turns.named(e.turn)) return nothing;
  if (!last) return { ends: false, begins: true };
  // Two names are two turns, however close: even at the same instant. Without them the times decide.
  if (at < last.started_at || (at === last.started_at && !another)) return nothing; // read again, or older than what is known
  if (!another) {
    // A start inside a turn already over is that turn's own (a prompt in parts), read again.
    if (last.ended_at !== null && at < last.ended_at) return nothing;
    if (last.ended_at === null && at - last.started_at < SAME_TURN_MS) return nothing; // the same turn's prompt in several parts
  }
  return { ends: last.ended_at === null, begins: true };
}

/** What a turn is, whatever its record's number: its session, its start and the client's own name for it. */
const nameOf = (r: Pick<Row, "session" | "started_at" | "turn_id">) => `${r.session} ${r.started_at} ${r.turn_id ?? ""}`;

/** When a turn ended, by a mark of `at`: never before it began, which a mark with no time can't know. */
const endOf = (turn: Pick<Row, "started_at">, at: number) => Math.max(turn.started_at, at);

/** The turns as they will be once a kept mark is applied. */
function withMark(turns: Turns, k: Kept): Turns {
  const does = decide(turns, { phase: k.phase, ...(k.turn_id !== null && { turn: k.turn_id }) }, k.at, k.timed === 1);
  if (!does) return turns;
  const last = does.ends && turns.last ? { ...turns.last, ended_at: endOf(turns.last, k.at) } : turns.last;
  if (!does.begins) return { ...turns, last };
  return {
    last: { id: 0, started_at: k.at, ended_at: null, turn_id: k.turn_id },
    named: (turn) => turn === k.turn_id || turns.named(turn),
    // One that this start ended has no end of its own in the log.
    endedBefore: (at) => (!does.ends && last?.ended_at === at) || turns.endedBefore(at),
  };
}

/** A turn's end, as it is told. */
const moveOf = (turn: Row, at: number): TurnMove => ({ session: turn.session, record: turn.id, startedAt: turn.started_at, endedAt: endOf(turn, at) });

/** The record as readers get it. An ended turn's claims are the ones stored at its end; an open turn's are read now. */
function view(db: Db, r: Row): StoredTurn {
  const claims =
    r.ended === null
      ? claimsDuring(db, r.session, r.started_at, Number.MAX_SAFE_INTEGER).map((c) => c.id)
      : (db.prepare("SELECT claim FROM turn_record_claims WHERE turn = ? ORDER BY acquired_at, claim").all(r.id) as Array<{ claim: string }>).map(
          (c) => c.claim,
        );
  return {
    id: r.id,
    session: r.session,
    startedAt: r.started_at,
    endedAt: r.ended_at,
    ended: r.ended,
    claims,
    branch: r.branch,
    commit: r.commit_sha,
    changes: r.changes,
    changesId: r.changes_id,
    endTimed: r.end_timed === 1,
  };
}

export class TurnRecords {
  private db: Db;
  private evidence?: TurnRecordsOptions["evidence"];
  private since: number;
  private now: () => number;
  private report?: TurnRecordsOptions["report"];
  private chunk: number;
  /** What the last pass saw for each open record, and its log's size and time then. */
  private seen = new Map<number, { found: "gone" | "idle" | "expired"; stamp: string }>();
  /**
   * The open turns this engine run has seen alive: begun while it ran, or found busy or idle by it. By what each
   * turn is, not by its record's number: a read of the log that is undone gives the number to another turn.
   */
  private watched = new Set<string>();
  private reconciling = false;

  constructor(db: Db, options: TurnRecordsOptions = {}) {
    this.db = db;
    this.evidence = options.evidence;
    this.now = options.now ?? Date.now;
    this.since = options.since ?? this.now();
    this.report = options.report;
    this.chunk = options.chunk ?? CHUNK;
    // A measurement lives in the memory of the engine that began it. One that the engine left unfinished will never
    // be written: its record says `none`, and can never become `recorded`. A row and the link to it are one write,
    // so a row that stands without its link couldn't be linked, and says nothing of whether the turn was measured.
    this.atomic(() => db.exec("UPDATE turn_records SET changes = 'none' WHERE changes = 'pending'"));
  }

  /** Everything `work` writes, or none of it: inside the engine's own transaction as well as outside one. */
  private atomic<T>(work: () => T): T {
    this.db.exec("SAVEPOINT turn_records_write");
    try {
      const result = work();
      this.db.exec("RELEASE turn_records_write");
      return result;
    } catch (error) {
      this.db.exec("ROLLBACK TO turn_records_write; RELEASE turn_records_write");
      throw error;
    }
  }

  /**
   * Called with each turn mark the engine reads, live or as history, inside the engine's read of the log. Returns
   * what the mark is, for the file-change tracker too. What one mark writes is one write.
   *
   * A mark with no time of its own that names no known turn is not recorded: it can't be placed among the session's
   * turns, or told from the same mark read again, and the time it was read is not when it happened. One that names
   * the open turn ends it (or, as another turn's start, shows it is over): the time it was read, the latest it can
   * have ended, stands as its end, and the record says that this isn't the log's time.
   *
   * A mark is never dropped because its record couldn't be written. It is kept, to be applied in its turn (see
   * drain), and the log is read on. Only when it can't be kept either does this throw: the engine then undoes its
   * read of the log and makes it again on its next pass, so the log's offset never passes a mark that is neither
   * recorded nor kept.
   */
  take(e: TurnEvent): MarkTaken {
    const now = this.now();
    if (e.at === undefined && e.turn === undefined) return { at: now };
    const timed = e.at !== undefined;
    const at = e.at ?? now;
    const session = `${e.agent}:${e.sessionId}`;
    // Marks kept earlier come first. While any of them still can't be written, this one waits behind them.
    if (this.drain(session)) {
      try {
        const began: string[] = [];
        const moves = this.atomic(() => this.mark(e, at, timed, true, began));
        // A turn begun while this run was reading is one it has seen alive. Noted once its record is written.
        for (const turn of began) this.watched.add(turn);
        return { at, ...(moves && { moves }) };
      } catch (error) {
        this.report?.(error);
      }
    }
    // What it does is decided all the same, as it will be when it is applied: after the marks that wait before it.
    const turns = this.kept(session).reduce(withMark, this.turnsOf(session));
    const does = decide(turns, e, at, timed);
    if (!does) return { at };
    const { last } = turns;
    const moves: TurnMove[] = [];
    if (does.ends && last) moves.push({ session, ...(last.id && { record: last.id }), startedAt: last.started_at, endedAt: endOf(last, at) });
    if (does.begins) moves.push({ session, startedAt: at, endedAt: null });
    // The same mark read again is already kept. Anything else that stops this write is thrown, never passed over.
    this.db
      .prepare("INSERT INTO turn_marks_kept (session, phase, at, timed, turn_id, ended) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING")
      .run(session, e.phase, at, timed ? 1 : 0, e.turn ?? null, e.ended ?? null);
    return { at, moves };
  }

  /** What the mark did (see take). Nothing, where that can't be decided. */
  onTurn(e: TurnEvent): TurnMove[] {
    return this.take(e).moves ?? [];
  }

  /** The session's turns as they are recorded. */
  private turnsOf(session: string): Turns {
    const last = this.db.prepare("SELECT * FROM turn_records WHERE session = ? ORDER BY started_at DESC, id DESC LIMIT 1").get(session) as Row | undefined;
    return {
      last,
      named: (turn) => this.db.prepare("SELECT 1 FROM turn_records WHERE session = ? AND turn_id = ?").get(session, turn) !== undefined,
      endedBefore: (at) =>
        this.db
          .prepare("SELECT 1 FROM turn_records WHERE session = ? AND id <> ? AND ended_at = ? AND closed_by = 'log' AND end_timed = 1")
          .get(session, last?.id ?? 0, at) !== undefined,
    };
  }

  /** The session's marks that wait to be recorded, in the order they were read. */
  private kept(session: string): Kept[] {
    return this.db.prepare("SELECT * FROM turn_marks_kept WHERE session = ? ORDER BY id").all(session) as unknown as Kept[];
  }

  /**
   * Applies the session's kept marks, oldest first, each in one write with its removal. Stops at the first that
   * still can't be written, so their order holds. True when none is left. One attempt per mark and call: a write
   * that fails for good is tried again only when the session's next mark is read and at each reconciling pass.
   *
   * A kept mark is applied as history is: what the engine can look at by then (the checkout) describes a later
   * moment than the mark's.
   */
  private drain(session: string): boolean {
    const kept = this.kept(session);
    if (!kept.length) return true;
    const split = session.indexOf(":");
    for (const k of kept) {
      const e: TurnEvent = {
        agent: session.slice(0, split),
        sessionId: session.slice(split + 1),
        phase: k.phase,
        ...(k.turn_id !== null && { turn: k.turn_id }),
        ...(k.ended && { ended: k.ended }),
      };
      try {
        this.atomic(() => {
          this.mark(e, k.at, k.timed === 1, false, []);
          this.db.prepare("DELETE FROM turn_marks_kept WHERE id = ?").run(k.id);
        });
      } catch {
        return false;
      }
    }
    return true;
  }

  /** Whether marks of the session are waiting to be applied: until they are, its records don't say all its log said. */
  private waiting(session: string): boolean {
    return this.db.prepare("SELECT 1 FROM turn_marks_kept WHERE session = ? LIMIT 1").get(session) !== undefined;
  }

  /**
   * Called with the sessions whose logs the engine has just read, once that read is stored (its "sessions" event).
   * For each whose log is now read to its true end, by the test that closing a turn on evidence uses (log), with
   * every mark of it recorded, the time is noted (readThrough). Otherwise the time noted before stays: a read that
   * stopped short or passed a line over, a log that grew again or can't be looked at, marks still waiting for their
   * record.
   *
   * Each session by itself: one that can't be looked at stops nothing for the others, and nothing here is thrown
   * into the engine's pass.
   */
  logsRead(sessions: readonly string[]) {
    const at = this.now();
    try {
      // One write for the pass: a first read of every old log names thousands of sessions at once.
      this.atomic(() => {
        const note = this.db.prepare(
          "INSERT INTO turn_logs_read (session, at) VALUES (?, ?) ON CONFLICT(session) DO UPDATE SET at = excluded.at WHERE excluded.at > turn_logs_read.at",
        );
        for (const session of sessions) {
          try {
            if (this.isRead(session)) note.run(session, at);
          } catch {
            // Not known to be read: the time stays where it was.
          }
        }
      });
    } catch {
      // Nothing could be noted in this pass: every time stays where it was.
    }
  }

  /**
   * Whether the session's log, as it is at this instant, is read to its true end with every mark of it recorded and no
   * line of it passed over.
   */
  private isRead(session: string): boolean {
    if (this.waiting(session)) return false;
    const log = this.log(session);
    return log.read && !log.passedOver;
  }

  /**
   * Of these sessions, the ones whose logs are read to their true end at this very instant (isRead). It reads nothing
   * further and notes nothing: the answer is this call's own, for whoever decides on it before anything else runs. A
   * session whose log can't be looked at isn't in it.
   */
  readNow(sessions: readonly string[]): Set<string> {
    return new Set(
      sessions.filter((session) => {
        try {
          return this.isRead(session);
        } catch {
          return false;
        }
      }),
    );
  }

  /**
   * One mark's writes. `fresh`: read from the log just now, not applied later from the marks kept. `began` takes
   * the turn that began while this engine run was reading, if one did. Undefined when the mark can't be decided.
   */
  private mark(e: Omit<TurnEvent, "at">, at: number, timed: boolean, fresh: boolean, began: string[]): TurnMove[] | undefined {
    const session = `${e.agent}:${e.sessionId}`;
    const turns = this.turnsOf(session);
    const last = turns.last as Row | undefined;
    const does = decide(turns, e, at, timed);
    if (!does) return undefined;
    const moves: TurnMove[] = [];
    if (does.ends && last) {
      // A new turn with no end mark for the last: the last ended by here, and the log doesn't say how.
      const closed =
        e.phase === "start"
          ? this.close(last, at, "unknown", "next-start", { timed })
          : this.close(last, at, e.ended ?? "unknown", "log", { timed, seen: fresh && timed && this.live(at), cwd: e.cwd });
      if (closed) moves.push(moveOf(last, at));
    }
    if (!does.begins) return moves;
    // The checkout is read only for a turn starting now: a turn read as history ran somewhere this computer can
    // no longer look at.
    const live = fresh && this.live(at);
    const head = live ? this.head(session, e.cwd) : { branch: null, commit: null };
    const { lastInsertRowid } = this.db
      .prepare("INSERT INTO turn_records (session, started_at, branch, commit_sha, turn_id, folder) VALUES (?, ?, ?, ?, ?, ?)")
      .run(session, at, head.branch, head.commit, e.turn ?? null, (fresh ? this.folder(session, e.cwd) : e.cwd) ?? null);
    if (live) began.push(nameOf({ session, started_at: at, turn_id: e.turn ?? null }));
    moves.push({ session, record: Number(lastInsertRowid), startedAt: at, endedAt: null });
    return moves;
  }

  /**
   * Whether a mark of this time was written while this engine run was reading: only then does what the engine
   * can look at now (the checkout, the session being alive) describe that moment. A mark written before the engine
   * started, by however little, was written while nothing watched: the folder may have changed hands since.
   */
  private live(at: number): boolean {
    return at >= this.since;
  }

  /** The folder a session was in when a mark was read, as the measurement of its turn takes it (src/turn-changes.ts). */
  private folder(session: string, cwd?: string | null): string | null | undefined {
    return cwd === undefined ? (this.db.prepare("SELECT cwd FROM sessions WHERE key = ?").get(session) as { cwd?: string } | undefined)?.cwd : cwd;
  }

  /** The checkout of the folder a mark came with, or without one, of the folder the session is in now. */
  private head(session: string, cwd?: string | null) {
    return checkoutHead(this.folder(session, cwd));
  }

  /**
   * Ends an open turn, once, in one write: the ending and every claim held during the turn are stored together or
   * not at all. The record also takes the branch and commit the turn left its checkout on, only when the end was
   * seen as it happened: the log's end mark read live, or a process this engine run saw alive and then gone. For
   * any other end (a mark read as history, applied later from the marks kept or without a time, the next turn's
   * start, a process that went while the engine was down) the checkout may have moved since, perhaps under another
   * session, so they are null. Until its end, a live turn's record shows the checkout as it was at the start.
   *
   * A turn that ended longer ago than records are kept is removed instead (reading old logs for the first time:
   * its start alone couldn't say whether it would still count).
   */
  private close(
    turn: Row,
    at: number,
    ended: TurnEnding,
    by: "log" | "next-start" | "evidence",
    { timed = true, seen = false, cwd }: { timed?: boolean; seen?: boolean; cwd?: string | null } = {},
  ): boolean {
    at = endOf(turn, at);
    if (at < this.now() - TURN_CHANGES_KEEP_MS) {
      this.forget(turn);
      return this.db.prepare("DELETE FROM turn_records WHERE id = ? AND ended IS NULL").run(turn.id).changes > 0;
    }
    const head = seen ? this.head(turn.session, cwd) : { branch: null, commit: null };
    const closed = this.atomic(() => {
      const done =
        this.db
          .prepare("UPDATE turn_records SET ended = ?, ended_at = ?, closed_by = ?, end_timed = ?, branch = ?, commit_sha = ? WHERE id = ? AND ended IS NULL")
          .run(ended, at, by, timed ? 1 : 0, head.branch, head.commit, turn.id).changes > 0;
      if (done) {
        const link = this.db.prepare("INSERT OR IGNORE INTO turn_record_claims (turn, claim, acquired_at) VALUES (?, ?, ?)");
        for (const c of claimsDuring(this.db, turn.session, turn.started_at, at)) link.run(turn.id, c.id, c.acquired_at);
      }
      return done;
    });
    this.forget(turn);
    return closed;
  }

  /** Drops what this run remembers of a record that is no longer open. */
  private forget(turn: Row) {
    this.seen.delete(turn.id);
    this.watched.delete(nameOf(turn));
  }

  /**
   * The size and time of the session's log, and whether the engine has consumed all of it that can hold a mark:
   * what it took, not what it was near. Read means the engine saw this very file (same size and time), and all it
   * left is nothing, blank, or one last line cut short, which holds no mark and never will. The engine leaves
   * exactly that: it takes every line that ends in a newline and a whole last line that doesn't.
   *
   * Not read: no log is known for the session; the file is gone from where it was; it changed since the engine's
   * last read; a newline is left (lines the engine hasn't taken, whatever stands before them); or what is left is a
   * whole record at a line's start, which the engine takes and hasn't.
   *
   * `passedOver`: the engine went past a line it couldn't read (src/engine.ts). The log is behind the reading all
   * the same, and nothing more will come of it.
   */
  private log(session: string): { stamp: string; read: boolean; missing?: boolean; passedOver?: { after: number | null } } {
    const row = this.db
      .prepare("SELECT f.path, f.offset, f.size, f.mtime, f.state FROM sessions s JOIN files f ON f.path = s.file WHERE s.key = ?")
      .get(session) as { path: string; offset: number; size: number; mtime: number; state: string | null } | undefined;
    if (!row) return { stamp: "", read: false };
    const st = statSync(row.path, { throwIfNoEntry: false });
    // The log isn't where it was. It may have been moved (Codex archives a thread's rollout), and the engine reads
    // it again from its new place: until then nothing says it was read.
    if (!st) return { stamp: "no file", read: false, missing: true };
    const stamp = `${st.size}:${st.mtimeMs}`;
    if (st.size !== row.size || st.mtimeMs !== row.mtime) return { stamp, read: false };
    // Offsets count the log's text, which for a compressed log is not the file's size.
    const text = isArchive(row.path) ? readText(row.path) : undefined;
    const end = text ? text.length : st.size;
    const skipped = passedOver(row.state);
    const read = { stamp, read: true, ...(skipped && { passedOver: skipped }) };
    if (row.offset >= end) return read;
    const fd = text ? -1 : openSync(row.path, "r");
    try {
      const readAt = (into: Buffer, offset: number) => (text ? text.copy(into, 0, offset, offset + into.length) : readSync(fd, into, 0, into.length, offset));
      // A line begins at the log's start or after a newline.
      const before = Buffer.alloc(1);
      const begins = row.offset === 0 || (readAt(before, row.offset - 1) === 1 && before[0] === 0x0a);
      let whole: boolean;
      if (end - row.offset >= this.chunk) {
        const left = readLongLine(readAt, row.offset, end, this.chunk);
        if (left.end !== undefined) return { stamp, read: false };
        whole = left.whole && (left.record === undefined || wholeRecord(left.record) !== undefined);
      } else {
        const buffer = Buffer.alloc(end - row.offset);
        const left = buffer.subarray(0, readAt(buffer, row.offset));
        if (left.includes(0x0a)) return { stamp, read: false };
        whole = wholeRecord(left.toString("utf8").trim()) !== undefined;
      }
      return begins && whole ? { stamp, read: false } : read; // read: blank, or a line cut short
    } finally {
      if (fd >= 0) closeSync(fd);
    }
  }

  /**
   * Closes the open turns whose process or thread is gone, and returns them. Run on a short interval, after the
   * engine has read the logs: a turn is closed here only when its log, read to its end, has no end mark, the
   * runtime was found gone twice in a row, and the log didn't move in between. It ends at the moment that was
   * established. `ended` is told of each closure at once, before anything else is waited for, so a turn that
   * begins meanwhile can't be taken for the one that ended.
   *
   * "busy" and "unknown" leave the record open. "idle" leaves it open too, and is remembered until the session is
   * seen busy again: a turn the runtime showed as over, whose process went later, ended some way the log didn't
   * record, so it closes `unknown`, not `interrupted`. So does a turn whose end may stand in a line of the log that
   * was passed over unread: one that had begun by the time the log had reached before that line.
   *
   * An open turn that began longer ago than records are kept is dropped here, not concluded about, and only once
   * its log is read to its end with no end for it and its session isn't seen alive: the ledger's upkeep leaves
   * open turns alone, so an end still unread in the log is never lost to it.
   *
   * Each session is looked at on its own: one whose evidence or log can't be had now is left as it is, and the
   * others are still looked at. Marks kept because their record couldn't be written are applied first, and a
   * session that still has some is left as it is.
   */
  async reconcile(ended?: (move: TurnMove) => void): Promise<StoredTurn[]> {
    if (this.reconciling) return [];
    this.reconciling = true;
    const closed: StoredTurn[] = [];
    const seen = new Map<number, { found: "gone" | "idle" | "expired"; stamp: string }>();
    try {
      // The log speaks first, also where its marks couldn't be written when they were read.
      for (const { session } of this.db.prepare("SELECT DISTINCT session FROM turn_marks_kept").all() as Array<{ session: string }>) {
        try {
          // Once they are all applied, the records hold what the log said: if it is read to its end, that is noted.
          if (this.drain(session)) this.logsRead([session]);
        } catch {
          // This session's kept marks couldn't be looked at now: they stay.
        }
      }
      const open = this.db.prepare("SELECT * FROM turn_records WHERE ended IS NULL").all() as unknown as Row[];
      for (const stale of open) {
        try {
          const turn = await this.look(stale, seen, ended);
          if (turn) closed.push(turn);
        } catch {
          // This session couldn't be looked at now (its log can't be opened, a write failed): nothing is concluded.
        }
      }
    } finally {
      this.seen = seen;
      this.reconciling = false;
    }
    return closed;
  }

  /** One open turn's part of a pass. */
  private async look(stale: Row, seen: TurnRecords["seen"], ended?: (move: TurnMove) => void): Promise<StoredTurn | undefined> {
    let found: TurnEvidence = "unknown";
    if (this.evidence) {
      try {
        found = await this.evidence(stale.session, stale.started_at);
      } catch {
        found = "unknown";
      }
    }
    // The wait is over: read the record again, it may have ended or been seen idle meanwhile.
    const r = this.db.prepare("SELECT * FROM turn_records WHERE id = ? AND ended IS NULL").get(stale.id) as Row | undefined;
    if (!r) return;
    // Marks of this session wait to be applied (their record couldn't be written): the log said more than the
    // records hold, so nothing is concluded from them.
    if (this.waiting(r.session)) return;
    if (found === "busy" || found === "idle") this.watched.add(nameOf(r));
    // A turn this young is looked at only to know the process it began in: nothing is concluded about it yet.
    if (r.started_at > this.now() - EVIDENCE_GRACE_MS) return;
    if (found === "busy" && r.idle_at !== null) this.db.prepare("UPDATE turn_records SET idle_at = NULL WHERE id = ? AND ended IS NULL").run(r.id);
    const old = r.started_at < this.now() - TURN_CHANGES_KEEP_MS;
    const verdict = found === "idle" ? "idle" : old ? (found === "busy" ? undefined : "expired") : found === "gone" ? "gone" : undefined;
    if (!verdict) return;
    // The log speaks first: lines the engine hasn't read may hold the end mark.
    // (A turn past its keeping whose log is gone altogether has nothing left to wait for.)
    const log = this.log(r.session);
    if (!log.read && !(verdict === "expired" && log.missing)) return;
    seen.set(r.id, { found: verdict, stamp: log.stamp });
    const before = this.seen.get(r.id);
    if (before?.found !== verdict || before.stamp !== log.stamp) return;
    const at = this.now();
    if (verdict === "idle") {
      this.db.prepare("UPDATE turn_records SET idle_at = ? WHERE id = ? AND ended IS NULL AND idle_at IS NULL").run(at, r.id);
      return;
    }
    if (verdict === "expired") {
      this.forget(r);
      this.db.prepare("DELETE FROM turn_records WHERE id = ? AND ended IS NULL").run(r.id);
      return;
    }
    const maybeSaid = log.passedOver !== undefined && log.passedOver.after !== null && r.started_at <= log.passedOver.after;
    if (!this.close(r, at, r.idle_at !== null || maybeSaid ? "unknown" : "interrupted", "evidence", { seen: this.watched.has(nameOf(r)) })) return;
    ended?.(moveOf(r, at));
    return view(this.db, this.db.prepare("SELECT * FROM turn_records WHERE id = ?").get(r.id) as unknown as Row);
  }
}

/** What the wiring below needs of the file-change tracker (src/turn-changes.ts). */
export interface TurnMeasurer {
  /** `taken`: what the records made of the mark. */
  onTurn(e: TurnEvent, taken?: MarkTaken): void;
  end(session: string, turnAt: number, endAt: number, record?: number): void;
  settle?(): void;
}

/**
 * Wires the engine's turn marks to the turn records and the file-change tracker, as main.ts runs them. Returns the
 * pass to run on a short interval (reconcile).
 *
 * The records are written as each mark is read, in the read's own transaction. A mark that could be neither
 * recorded nor kept throws there, and is not caught: the engine undoes that read and makes it again.
 *
 * The tracker is given the marks only once the read that found them is stored. A measurement runs on by itself
 * from the moment it begins, so one begun inside a read that is then undone would stay, and the same turn be
 * measured once more each time the read is made again. With each mark goes what the records made of it in the read
 * that was stored: which turn began or ended is decided once. What an undone read had decided is given to nobody.
 *
 * A turn closed because its process is gone is told to the tracker as that turn's end, so its files are measured
 * then and not at the session's next prompt. And each pass ends with the tracker looking at the records it still
 * measures for, so none of them can wait on a measurement that isn't there.
 *
 * A mark the tracker can't take (the ledger can't be read just then) stays with those after it, and they are
 * given to it again in order with the next read or pass. Their read is stored, so it can't be made again for them.
 */
export function followTurns(
  engine: { on(event: string, listener: (...args: any[]) => void): unknown },
  records: TurnRecords,
  changes: TurnMeasurer,
  report: (error: unknown) => void = (error) => console.error("[changes] couldn't take a turn mark:", error),
): () => Promise<StoredTurn[]> {
  /** What the records made of each mark, by the mark itself: one whose read was undone is never asked about. */
  const taken = new WeakMap<TurnEvent, MarkTaken>();
  /** The marks of stored reads the tracker hasn't taken yet. */
  let given: TurnEvent[] = [];
  const measure = () => {
    let done = 0;
    try {
      for (const e of given) {
        changes.onTurn(e, taken.get(e));
        done++;
      }
    } catch (error) {
      report(error);
    }
    given = given.slice(done);
  };
  engine.on("turn", (e: TurnEvent) => taken.set(e, records.take(e)));
  engine.on("turns", (marks: readonly TurnEvent[]) => {
    given = given.concat(marks);
    measure();
  });
  // After each pass, the sessions whose logs it read: which of them are now read to their end.
  engine.on("sessions", (read: readonly string[]) => records.logsRead(read));
  return async () => {
    if (given.length) measure();
    const closed = await records.reconcile((move) => {
      if (move.endedAt !== null) changes.end(move.session, move.startedAt, move.endedAt, move.record);
    });
    if (!given.length) changes.settle?.();
    return closed;
  };
}

/**
 * Says on a turn's record that its files are being measured (`pending`) or that the measurement came to nothing
 * (`none`), written by turn-changes.ts as it decides. `pending` is set only on a turn with nothing decided: one
 * still open, or one that began in the very read the tracker is being told of (`began`), which may hold its end too.
 * `recorded` (linkTurnChanges) is given only to a measurement under way; `recorded` and `none` are final.
 */
export function markTurnChanges(db: Db, record: number, state: "pending" | "none", began = false) {
  if (state === "pending")
    db.prepare("UPDATE turn_records SET changes = 'pending' WHERE id = ? AND changes = 'none' AND (ended IS NULL OR ?)").run(record, began ? 1 : 0);
  else db.prepare("UPDATE turn_records SET changes = 'none' WHERE id = ? AND changes = 'pending'").run(record);
}

/**
 * The turn's measurement, from `startedAt` to `endedAt`, is written as the `turn_changes` row `changesId`: its
 * record names it. Called in the transaction that writes the row.
 *
 * The row can cover another stretch than the turn (an end mark with no time, which closes the measurement and not
 * the record). Such a row is no record's: the record says `none`, never a row that covers less or more than its turn.
 */
export function linkTurnChanges(db: Db, record: number, startedAt: number, endedAt: number, changesId: number | bigint) {
  db.prepare(`UPDATE turn_records SET changes = 'recorded', changes_id = ? WHERE id = ? AND started_at = ? AND ended_at = ? AND changes = 'pending'`).run(
    Number(changesId),
    record,
    startedAt,
    endedAt,
  );
  markTurnChanges(db, record, "none");
}

/**
 * When the engine last read the session's log to its true end with every turn mark in it recorded: all of it
 * consumed, up to a last line cut short. Null when that has never been known, as for a session with no known log.
 *
 * It is the time of a read, noted only when that read reached the end. A read that stopped short, failed, or left
 * marks unrecorded doesn't move it, and neither does a quiet log: a log that hasn't changed isn't read again. Nor
 * does any read of a log with a line that was passed over unread: what stood there isn't recorded, and never will
 * be. So a time earlier than something the session did says its turn records may not hold that yet.
 */
export function readThrough(db: Db, session: string): number | null {
  return (db.prepare("SELECT at FROM turn_logs_read WHERE session = ?").get(session) as { at: number } | undefined)?.at ?? null;
}

/** The session's most recent turn, open or ended. */
export function lastTurn(db: Db, session: string): StoredTurn | null {
  const row = db.prepare("SELECT * FROM turn_records WHERE session = ? ORDER BY started_at DESC, id DESC LIMIT 1").get(session) as Row | undefined;
  return row ? view(db, row) : null;
}

/** The session's most recent turn that has ended, or null. With `lastTurn`, it says how the turn before a running one ended. */
export function lastEndedTurn(db: Db, session: string): StoredTurn | null {
  const row = db.prepare("SELECT * FROM turn_records WHERE session = ? AND ended IS NOT NULL ORDER BY started_at DESC, id DESC LIMIT 1").get(session) as
    | Row
    | undefined;
  return row ? view(db, row) : null;
}

/**
 * The turns of these sessions that neither finished nor were stopped, and overlap the time from `from` to `to`: the
 * newest `limit` of them, newest first, and how many more there are.
 */
export function unfinishedTurns(db: Db, sessions: readonly string[], from: number, to: number, limit: number): { turns: StoredTurn[]; more: number } {
  const where = `ended IN ('error', 'usage-limit', 'interrupted', 'unknown') AND ended_at >= ? AND started_at <= ?
                    AND session IN (SELECT value FROM json_each(?))`;
  const about = [from, to, JSON.stringify(sessions)];
  const rows = db.prepare(`SELECT * FROM turn_records WHERE ${where} ORDER BY started_at DESC, id DESC LIMIT ?`).all(...about, limit) as unknown as Row[];
  const all = Number((db.prepare(`SELECT count(*) AS n FROM turn_records WHERE ${where}`).get(...about) as { n: number }).n);
  return { turns: rows.map((r) => view(db, r)), more: all - rows.length };
}

/**
 * Every turn of the session that overlaps the time from `from` to `to`, oldest first: one still open, one that
 * began before `from` and ended inside, one that began inside and ended after. Each says where its file-change
 * record stands. Reads only the ledger, so it can run inside a caller's transaction.
 */
export function turnsBetween(db: Db, session: string, from: number, to: number): StoredTurn[] {
  const rows = db
    .prepare("SELECT * FROM turn_records WHERE session = ? AND started_at <= ? AND (ended_at IS NULL OR ended_at >= ?) ORDER BY started_at, id")
    .all(session, to, from) as unknown as Row[];
  return rows.map((r) => view(db, r));
}

const SHA = /^[0-9a-f]{40}([0-9a-f]{24})?$/;

/**
 * The branch and commit a folder's checkout is on, read from git's own files: no git process is started and
 * nothing is written. Null for whatever can't be read (no checkout, a detached head has no branch, a ref kept
 * in a format this doesn't read).
 */
export function checkoutHead(cwd: string | null | undefined): { branch: string | null; commit: string | null } {
  const none = { branch: null, commit: null };
  if (!cwd) return none;
  try {
    let dir = resolve(cwd);
    let gitDir: string;
    for (;;) {
      const dot = join(dir, ".git");
      const st = statSync(dot, { throwIfNoEntry: false });
      if (st?.isDirectory()) {
        gitDir = dot;
        break;
      }
      if (st?.isFile()) {
        // A linked worktree: its .git is a file naming the folder git keeps for it.
        const named = /^gitdir:\s*(.+)$/m.exec(readFileSync(dot, "utf8"))?.[1];
        if (!named) return none;
        gitDir = resolve(dir, named.trim());
        break;
      }
      const up = dirname(dir);
      if (up === dir) return none;
      dir = up;
    }
    const head = readFileSync(join(gitDir, "HEAD"), "utf8").trim();
    const ref = /^ref:\s*(.+)$/.exec(head)?.[1]?.trim();
    if (!ref) return { branch: null, commit: SHA.test(head) ? head : null };
    if (!ref.startsWith("refs/") || ref.includes("..") || ref.includes("\\")) return none;
    let common = gitDir;
    try {
      common = resolve(gitDir, readFileSync(join(gitDir, "commondir"), "utf8").trim());
    } catch {
      // Not a linked worktree: its refs are in its own folder.
    }
    return { branch: ref.startsWith("refs/heads/") ? ref.slice("refs/heads/".length) : null, commit: refCommit([gitDir, common], ref) };
  } catch {
    return none;
  }
}

function refCommit(dirs: string[], ref: string): string | null {
  for (const dir of dirs) {
    try {
      const value = readFileSync(join(dir, ref), "utf8").trim();
      if (SHA.test(value)) return value;
    } catch {
      // Not a loose ref here.
    }
  }
  try {
    for (const line of readFileSync(join(dirs[dirs.length - 1], "packed-refs"), "utf8").split("\n")) {
      const [sha, name] = line.trim().split(" ");
      if (name === ref && SHA.test(sha)) return sha;
    }
  } catch {
    // No packed refs.
  }
  return null;
}
