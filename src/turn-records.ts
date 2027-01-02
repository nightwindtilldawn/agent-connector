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
// An ended record never changes, but for one of a turn that only a late copy told of (rule 3), and once: a turn that only the next one's start closed, or its process being gone,
// takes the manner its own end gives, when the log has it after all (the table's trigger holds that too). The
// measurers are told of it (MarkTaken.said). When it was found to be over stays, and so does what was measured, but the
// claims it held are worked out again up to its real end, or up to the start of the next turn if that is all there is. And
// `interrupted` becomes `unknown` once a line turns up that may have told of the end and can't be read or placed, or
// the start of the next turn in a file that wasn't read by then.
//
// Every mark is stored (`turn_marks`), so that it is known when it is read again. None is lost to a write that failed:
// a mark whose record couldn't be written waits there, stored in the transaction that moves the log's offset past
// it, and is applied later, before any other mark of its session and before anything is concluded about the session.
// If it can't even be stored, the engine's read of that log is undone and made again on the next pass, as for any
// write of the engine's own that failed.
//
// A record holds times, the ending, and where the turn ran (task claims, branch, commit). Never a prompt or a reply.
// Records are written whatever the project's Team setting, and expire with file-change records (tidyTurns).
//
// What messaging asks of a session (is a turn active in this client now) is another question with its own answer: the
// integrations' turnActive, from the log's last event. Nothing here is read by it, and nothing it reads is written here.
//
// The rules, for the records here and for the file changes measured beside them (src/turn-changes.ts). They hold
// after any sequence of marks and events, however the marks were repeated or split between reads, and however the
// computer's clock was set meanwhile (test/turn-rules.test.ts holds the two to what really happened):
//
//  1. One record per turn. Which turn a mark belongs to is decided once, here (decide), and the tracker is told: it
//     doesn't decide it again. That holds also while the records can't be written.
//  2. What came first is what stands first in the log. A time never says so: the clock may have been set back. Where
//     the client names its turns, two names are two turns, however close, and an end is the end of the turn it names,
//     whatever its time. Where a name is given again (a number), a turn is its name and its start, and an end is of
//     the last turn that has the name. Without names, an end is the open turn's, and a start within two seconds of
//     the open turn's is a part of the same prompt. An end that names a turn nothing is known of ends nothing: whichever
//     turn that was, it isn't the one that runs. A start that comes again after its turn's end begins nothing.
//  3. A mark read again changes nothing: no second record, no second measurement. It is known by its name and time, and
//     by nothing else: not by where it stands, nor by what else was read. A log can stand in several files, each with
//     lines the others haven't. The log the session's last turn began in is its current one: a start added there is a
//     new turn. Any other file is a copy, and so is a log that was written again without that start. What stands in a
//     copy is old, but for what follows that start in it. How a mark stands to another is said by a file that holds
//     both, by its own order and never by the clock: which turn is open in a file is kept with it from read to read
//     (src/turn-marks.ts), so it makes no difference how its reads were split. An end goes with the start that was open
//     in its file. Without one it waits, and ends no turn; it says only that one it may be of can't be called
//     `interrupted` (rule 7). A mark that waits for its record is decided by what was read before it, whatever was read
//     since. And a mark is handled only with a record it belongs to: a turn that only a copy holds gets its record too,
//     placed by its own time (`late`), with the end that file gives it, or that was read before with its id, or else
//     `unknown`. The last turn stays the last. Such a record's end is put right as more is read (amend).
//  4. What can't be told isn't guessed. An end that may be another turn's (it has no time, or one from before the
//     open turn began, with an earlier turn whose end isn't known; or a line stands before it that nobody could read)
//     never says how the open turn ended, and that turn is never called `interrupted`.
//  5. Nothing outlives a read that was undone. The records are written inside the read; a measurement begins only
//     once the read is stored. Each mark is taken as things stood when it was read: its session's folder goes with it.
//  6. One measurement per measured turn, from the turn's start to its end, in the folder it started in. However the turn
//     ends (its log, the next turn's start, its process going), its measurement is settled: `recorded` with its row, or
//     `none`. A record says `pending` only while the tracker holds its measurement, and `recorded` only if the turn is
//     known to have been open when its first snapshot had been taken. A turn that was over by then wasn't measured,
//     whatever row there is. The time of its end doesn't say it if a line stands before that end which nobody could
//     read: another turn may have begun there, and the end have been written late. Nor if the end was read in a file
//     that wasn't read when the turn was measured: it may have stood there by then, and only the clock would say.
//  7. A turn is `interrupted` only if its log says nothing of its end, and the process or thread it began in is known to
//     be gone. It is a conclusion from there being no end. So a turn is `unknown` where an end waits that no file says
//     whose it is, and that may be this one's (it isn't from before the turn began, and gives no other name), or where a
//     copy has the start of another turn from after this one began. A turn that has its own end isn't doubted. What is
//     left of another process, or of one never seen alive, says nothing of the turn. A line of the log that was passed
//     over unread may have told of the end, so a turn such a line may belong to ends `unknown`. Nothing is concluded
//     while any file of the session, or any that nobody knows yet whose it is, isn't read to its end, and that is looked
//     at once more in the very step that closes the turn. How long ago something was goes by a clock that nobody sets,
//     never by the computer's.
//  8. readThrough is the time of the last read of the session's own log by which everything in it had been read and
//     recorded. A line that wasn't read, a read that was undone and a mark that waits for its record leave it where it
//     was. So does a read of another file of the session, and one of those with text that nobody has read holds it back.
//  9. What the log said before there were records, or longer ago than they are kept, isn't known (before_at). A start
//     dated from then is taken for an old line, and an end that may be of a turn from then is taken as in rule 4. A mark
//     that waits for its record is never let go of, however old.
//
// `changes` says where the measurement of the record's turn stands. The tracker writes it, in the transaction that
// writes the `turn_changes` row, or where there will be none: `pending` while the turn's files are being measured,
// `recorded` with the id of the row that covers exactly this turn (the same session, start and end), or `none` when
// no row does and none will.
import { closeSync, existsSync, openSync, readFileSync, readSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { TurnMark } from "./agents/types.ts";
import type { AgentTokens, TurnEnding, TurnRecord } from "./api-types.ts";
import { HELD_TURNS, TURN_CHANGES_KEEP_MS, type Db } from "./db.ts";
import type { TurnEvent } from "./engine.ts";
import { isArchive, readText } from "./files.ts";
import { beginsLine, CHUNK, heardTo, listenedTo, parsedTo, passedOver, readLongLine, rewritten, SAME_TURN_MS, wholeRecord } from "./turn-marks.ts";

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
  /**
   * The end is the turn's own mark in the log, and at its time, so the turn ran until then. Not said where a line stands
   * before it that nobody could read: another turn may have begun there, and the end have been written late. Nor where the
   * end stood in a file that wasn't read by then: only a clock would say whether the turn was over when it was measured.
   */
  endTimed?: boolean;
  /**
   * When this engine run last found the session's runtime in this turn, by the clock nobody sets (performance.now).
   * Not said where another turn may have run by then: nothing says when the one before was over, and a client can take
   * its log's last turn for open as long as it runs.
   */
  busyAt?: number;
}

/** What a turn mark is, as decided when it was read. */
export interface MarkTaken {
  /** When it happened: its own time, or the time it was read when it has none. */
  at: number;
  /**
   * What it did, in order: nothing for a mark read again, a turn's end, a turn's beginning, or the end of the last
   * turn and the beginning of the next. Undefined for a mark that can't be told to be any one turn's, but for one that
   * its file had before: that one does nothing, whosever it is.
   */
  moves?: TurnMove[];
  /** It is a later part of the open turn's prompt, not read before. */
  part?: true;
  /**
   * It is a start that may be an old one: of a time of which the marks aren't known any more, with the clock past it
   * (so no turn of now begins then), or in a file that wasn't read when the last turn began.
   */
  old?: true;
  /** It says how a turn ended that was over already, or tells of such a turn: the record, and its ending from now on. */
  said?: { record: number; ended: TurnEnding };
}

/**
 * What a session's runtime shows now. "gone": its process or thread is known to be no longer there. "busy": there
 * and in a turn. "idle": there and in no turn. "running": there, and only its log says whether in a turn, which the
 * records know themselves (openByLog). "unknown": it couldn't be told.
 */
export type TurnEvidence = "busy" | "idle" | "running" | "gone" | "unknown";

export interface TurnRecordsOptions {
  /**
   * The runtime's word on a session, by key, for its turn that began at `turnAt`, and whose start this engine run read
   * at `readAt`, by the clock nobody sets (`ticks`), if it did. Without it no record is ever closed on evidence.
   */
  evidence?: (session: string, turnAt: number, readAt?: number) => TurnEvidence | Promise<TurnEvidence>;
  /**
   * The final answer that is the last word of a file, by what the agent's parser keeps of it (Agent.lastAnswer). Without
   * it a client that never writes the end of a turn has each one open until the next begins.
   */
  answered?: (agent: string, parser: Record<string, any>) => { sessionId: string; at: number } | undefined;
  /** The records of an earlier engine whose measurement this one goes on with (TeamBaselines.goneOnWith): those stay `pending`. */
  measured?: readonly number[];
  /** When this engine run began: older marks are history being read. */
  since?: number;
  now?: () => number;
  /** A clock that nobody sets, the one the file-change tracker has. */
  ticks?: () => number;
  /** Told of a mark whose record couldn't be written, and was kept for later. */
  report?: (error: unknown) => void;
  /** The engine's chunk, where it isn't the usual one. */
  chunk?: number;
}

/** A turn this young isn't judged by the runtime's evidence yet: the runtime may not show it. */
const EVIDENCE_GRACE_MS = 10_000;

interface Row {
  id: number;
  session: string;
  started_at: number;
  ended_at: number | null;
  end_timed: number;
  end_unsure: number;
  ended: TurnEnding | null;
  closed_by: ClosedBy | null;
  branch: string | null;
  commit_sha: string | null;
  changes: TurnChangesState;
  changes_id: number | null;
  idle_at: number | null;
  turn_id: string | number | null;
  late: number;
}
/** What ended a turn's record: its own log, the start of the next turn, or its process or thread being gone. */
type ClosedBy = "log" | "next-start" | "evidence";

/** A file with lines of a session, as the engine left it. */
interface SessionFile {
  path: string;
  /** It is the session's log, and not a file beside it. Null while that isn't known. */
  own: number | null;
  offset: number;
  size: number;
  mtime: number;
  state: string | null;
}
/** What is found of one, or of all a session's log stands in. See lookAt. */
interface FileSeen {
  stamp: string;
  read: boolean;
  cut?: boolean;
  missing?: boolean;
  passedOver?: { after: number | null };
  /** It isn't the file that was read, though its size and time are the same. */
  rewritten?: true;
}

/** A mark that waits, because its record couldn't be written when it was read. */
interface Waiting {
  id: number;
  session: string;
  phase: TurnMark["phase"];
  at: number | null;
  read_at: number;
  missed: number;
  apart: number;
  turn_id: string | number | null;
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

/** A turn as deciding a mark needs it. `id` is 0 while it has no record. */
type Known = Pick<Row, "id" | "started_at" | "ended_at" | "end_unsure" | "turn_id" | "closed_by">;

/** What deciding a mark needs of a session's turns: as recorded, or as they will be with the waiting marks applied. */
interface Turns {
  /** The turn that began last: by the log's order, not by the times. */
  last?: Known;
  /** Whether a turn before it is over without the log having said so. */
  unsaid(): boolean;
  /**
   * Whether some of what the log said isn't known: it was read before there were records, or longer ago than marks are
   * kept (tidyTurns). A turn of then may still end. With a time: whether a mark of that time may be one of those.
   */
  blind(at?: number): boolean;
  /** Whether a line that nobody could read was passed over, since that turn began or ever. It may have been a mark. */
  lost(since?: Known): boolean;
  /** Every turn the client gave this name, the one that began last first. */
  named(name: string | number): Known[];
  /** Whether this very mark was read before: the same phase, time and name. */
  read(e: Mark): boolean;
  /** Whether an end was read that names this turn, by an id, which is one turn's for good. */
  over(id: string): boolean;
}
/**
 * A mark as it is decided. Without `at` the log gave it no time. `apart`: it was read in a file that hasn't got the start
 * of the last turn, so that file may have held it before that turn began. Which came first can't be told. `its`: an end
 * that is the open turn's by the file they stand in, also where it was read before that turn's start was. `lone`: an end
 * with no start before it in its file. `late`: see TurnEvent.
 */
type Mark = Pick<TurnEvent, "phase" | "turn" | "at" | "ended" | "missed" | "late"> & { apart?: true; its?: true; lone?: true };

/** What a turn mark does. */
type Decision =
  /** Nothing: it was read before, or is of a turn that is over. `part`: a later part of the open turn's prompt. */
  | { does: "nothing"; part?: true }
  /**
   * It ends the open turn. `by`: the turn's own end, or the start of another. `sure` is false where it may be the end
   * of a turn after this one, which the log doesn't tell of: how it says that one ended isn't said of this one.
   */
  | { does: "ends"; turn: Known; by: "log" | "next-start"; sure: boolean }
  /** It begins a turn, and ends the one still open. */
  | { does: "begins"; after?: Known }
  /** It says how a turn ended that is over already, because the next one began, or its process was found gone. */
  | { does: "tells"; turn: Known }
  /** It can't be told which turn it is of. `may`: the open turn, which it may have ended. */
  | { does: "undecided"; may?: Known };

/**
 * What a turn mark does, and to which turn: the one place where that is decided, by rules 1 to 3 above. The log's
 * order says what came first, and the names whose a mark is. A time only tells a mark from the same mark read again,
 * and a prompt's parts from the next prompt: the computer's clock can be set back while a turn runs.
 */
function decide(turns: Turns, e: Mark): Decision {
  const nothing: Decision = { does: "nothing" };
  const { last } = turns;
  const open = last?.ended_at === null ? last : undefined;
  const undecided: Decision = { does: "undecided", ...(open && { may: open }) };
  // A mark is known by its time. An id is one turn's for good, so it is known by that as well.
  if (!e.its && (e.at !== undefined || typeof e.turn === "string") && turns.read(e)) return nothing;
  /** The turns it names, and whether it names another turn than the open one. */
  const named = e.turn === undefined ? [] : turns.named(e.turn);
  const other = e.turn !== undefined && open !== undefined && open.turn_id !== null && open.turn_id !== e.turn;

  if (e.phase === "start") {
    if (named.length && (typeof e.turn === "string" || named.some((t) => t.started_at === e.at))) return nothing;
    // The log told of its end already, and this start is an old one written again.
    if (typeof e.turn === "string" && turns.over(e.turn)) return nothing;
    if (e.apart) return undecided;
    // With no time it can't be recorded. But the start of a turn never heard of says that the open one is over.
    if (e.at === undefined) return other && !named.length && !turns.read(e) ? { does: "ends", turn: open, by: "next-start", sure: true } : undecided;
    // It may be one that was read and isn't known any more, and its turn be over. (Or the clock was set back to by then.)
    if (turns.blind(e.at)) return undecided;
    // The same turn's prompt in several parts. Two names are two turns, however close.
    if (open && !other && Math.abs(e.at - open.started_at) < SAME_TURN_MS) return { does: "nothing", part: true };
    return { does: "begins", ...(open && { after: open }) };
  }

  if (named.length || other) {
    const [turn, ...earlier] = named;
    // It names a turn nothing is known of: one from before there were records, or whose start couldn't be recorded.
    // Whichever it is, it isn't the one that runs, which has another name.
    if (!turn) return nothing;
    if (turn.ended_at !== null && turn.closed_by === "log") return nothing;
    let sure = true;
    if (typeof e.turn === "number") {
      if (e.apart) return sameTurn(turn, open) || turn.closed_by === "evidence" ? undecided : nothing;
      // A number that was given again: the end is of the last turn that has it. But with no time it can be an earlier
      // one's, read again; and with a time from before that turn began, the late end of an earlier one that has none.
      const said =
        e.at === undefined
          ? !turns.read(e) && !turns.blind()
          : e.at >= turn.started_at || !(earlier.some((t) => t.closed_by !== "log") || turns.lost() || turns.blind());
      if (!said) return sameTurn(turn, open) || turn.closed_by === "evidence" ? undecided : nothing;
      // And a turn that nobody could read of may have had it since.
      sure = !e.missed && !turns.lost(turn);
    }
    if (turn.ended_at === null) return { does: "ends", turn, by: "log", sure };
    return sure ? { does: "tells", turn } : turn.closed_by === "evidence" ? undecided : nothing;
  }
  // No names: it is the end of the open turn. But with no time it can be an earlier one read again; and with a time
  // from before that turn began, the late end of an earlier one that has none.
  const doubt = (turn: Known) => e.at === undefined || e.apart || (e.at < turn.started_at && (turns.unsaid() || turns.lost() || turns.blind()));
  if (!open) {
    if (last?.closed_by !== "evidence") return e.at === undefined ? undecided : nothing;
    // The last turn was closed because its process was found gone. The log says after all how it ended. (But not by an end
    // that gives another turn's name: whichever turn that is, it says nothing of this one.)
    if (e.turn !== undefined && last.turn_id !== null && last.turn_id !== e.turn) return nothing;
    return doubt(last) || last.end_unsure || e.missed || turns.lost(last) ? undecided : { does: "tells", turn: last };
  }
  if (doubt(open)) return undecided;
  return { does: "ends", turn: open, by: "log", sure: !open.end_unsure && !e.missed };
}

/** What a turn is, whatever its record's number: its session, its start and the client's own name for it. */
const nameOf = (r: Pick<Row, "session" | "started_at" | "turn_id">) => `${r.session} ${r.started_at} ${r.turn_id ?? ""}`;

/** The open turn, as it is once this mark was read: noted when it may have ended by now, and that can't be told. */
function doubted(turns: Turns, e: Mark, does: Decision): Known | undefined {
  const may = does.does === "undecided" ? does.may : e.missed && turns.last?.ended_at === null ? turns.last : undefined;
  return may && { ...may, end_unsure: 1 };
}

/**
 * When a turn ended, by a mark read at `now`: the mark's own time, but where it has none, or one from before the turn
 * began (the clock was set back), the latest it can have been. That is all it is too where the mark isn't surely its.
 */
function endOf(turn: Known, e: Mark, now: number, sure = true): { at: number; timed: boolean } {
  const timed = e.at !== undefined && e.at >= turn.started_at;
  return { at: timed ? e.at! : Math.max(turn.started_at, now), timed: timed && sure };
}

/** The same turn, whatever is known of it by then. */
const sameTurn = (a: Known | undefined, b: Known | undefined) => a !== undefined && a.id === b?.id && a.started_at === b.started_at && a.turn_id === b.turn_id;

/** The turns as they will be once this mark is applied. */
function withMark(turns: Turns, e: Mark, now: number): Turns {
  const does = decide(turns, e);
  const begun: Known | undefined =
    does.does === "begins" ? { id: 0, started_at: e.at!, ended_at: null, end_unsure: 0, turn_id: e.turn ?? null, closed_by: null } : undefined;
  const over = does.does === "begins" ? does.after : does.does === "ends" || does.does === "tells" ? does.turn : undefined;
  const changed: Known | undefined = over
    ? { ...over, ended_at: over.ended_at ?? endOf(over, e, now).at, closed_by: does.does === "begins" ? "next-start" : does.does === "ends" ? does.by : "log" }
    : doubted(turns, e, does);
  const after = (t: Known) => (changed && sameTurn(t, changed) ? changed : t);
  return {
    last: begun ?? (turns.last && after(turns.last)),
    unsaid: () => (begun !== undefined && over !== undefined) || turns.unsaid(),
    blind: (at) => turns.blind(at),
    lost: (since) => !(begun && sameTurn(since, begun)) && (e.missed === true || turns.lost(since)),
    named: (name) => [...(begun && begun.turn_id === name ? [begun] : []), ...turns.named(name).map(after)],
    read: (m) => (m.phase === e.phase && m.at === e.at && m.turn === e.turn) || turns.read(m),
    over: (id) => (e.phase === "end" && e.turn === id) || turns.over(id),
  };
}

/** A turn's beginning, as it is told. */
const beginning = (session: string, id: number, startedAt: number): TurnMove => ({ session, ...(id && { record: id }), startedAt, endedAt: null });

/** Whether a mark was read as it was added to the session's log. In another file it may have stood for long. */
const inOrder = (e: Mark) => !e.late && !e.apart;

/**
 * Whether the time of a turn's end says nothing of when the turn ran, by the marks that are stored (see
 * TurnMove.endTimed): a line that nobody could read was passed over since it began, or its end wasn't read in order.
 */
export function endOutOfOrder(db: Db, turn: Pick<Row, "session" | "started_at" | "turn_id">, endedAt: number): boolean {
  const marks = `SELECT 1 FROM turn_marks WHERE session = ?1 AND (missed = 1 OR (phase = 'end' AND at = ?4 AND apart <> 0)) AND id > COALESCE(
    (SELECT MIN(id) FROM turn_marks WHERE session = ?1 AND phase = 'start' AND at = ?2 AND turn_id IS ?3), 0) LIMIT 1`;
  return db.prepare(marks).get(turn.session, turn.started_at, turn.turn_id, endedAt) !== undefined;
}

/** A mark that waited, as it was read. */
const markOf = (k: Waiting): Mark => ({
  phase: k.phase,
  ...(k.at !== null && { at: k.at }),
  ...(k.turn_id !== null && { turn: k.turn_id }),
  ...(k.ended && { ended: k.ended }),
  ...(k.missed && { missed: true as const }),
  ...(k.apart === 1 && { apart: true as const }),
  ...(k.apart === 2 && { late: true as const }),
});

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
  private answered?: TurnRecordsOptions["answered"];
  private since: number;
  private now: () => number;
  private ticks: () => number;
  private report?: TurnRecordsOptions["report"];
  private chunk: number;
  /** What the last pass saw for each open record, and its log's size and time then. */
  private seen = new Map<number, { found: "gone" | "idle" | "expired"; stamp: string }>();
  /**
   * The open turns this engine run has seen alive: begun while it ran, or found busy or idle by it, and when it
   * last found the runtime in the turn. By what each
   * turn is, not by its record's number: a read of the log that is undone gives the number to another turn.
   */
  private watched = new Map<string, { busyAt?: number }>();
  /** When this engine run read of each open turn, by the clock nobody sets, and when the run began. */
  private met = new Map<string, number>();
  private began: number;
  private reconciling = false;

  constructor(db: Db, options: TurnRecordsOptions = {}) {
    this.db = db;
    this.evidence = options.evidence;
    this.answered = options.answered;
    this.now = options.now ?? Date.now;
    this.ticks = options.ticks ?? (() => performance.now());
    this.since = options.since ?? this.now();
    this.began = this.ticks();
    this.report = options.report;
    this.chunk = options.chunk ?? CHUNK;
    // A measurement lives in the memory of the engine that began it. One that the engine left unfinished will never
    // be written: its record says `none`, and can never become `recorded`. All but those that can be made from what that
    // engine wrote down of the folder before the turn (`measured`). A row and the link to it are one write,
    // so a row that stands without its link couldn't be linked, and says nothing of whether the turn was measured.
    const over = "UPDATE turn_records SET changes = 'none' WHERE changes = 'pending' AND id NOT IN (SELECT value FROM json_each(?))";
    this.atomic(() => db.prepare(over).run(JSON.stringify(options.measured ?? [])));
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
   * A mark that can't be told to be any one turn's is not recorded. The open turn may have ended with it, and that
   * is noted: such a turn is never called `interrupted`.
   *
   * A mark is never dropped because its record couldn't be written. It waits, to be applied in its turn (see drain),
   * and the log is read on. Only when it can't be stored either does this throw: the engine then undoes its read of
   * the log and makes it again on its next pass, so the log's offset never passes a mark that is neither recorded
   * nor waiting.
   */
  take(e: TurnEvent): MarkTaken {
    const now = this.now();
    const at = e.at ?? now;
    const session = `${e.agent}:${e.sessionId}`;
    // Marks that wait come first: what they say of the session's turns counts for this one.
    const drained = this.drain(session);
    let mark = this.placed(session, e);
    // It is from a copy: a file that has the start of the last turn after it, or not at all.
    const old = e.past === true || mark.apart === true;
    if (e.phase === "start" && this.unheard(session, e)) {
      // By its file it is a later part of the prompt of a turn that is known.
      const prompt = old ? this.before(session, e)?.turn : undefined;
      if (prompt && prompt.turn_id === (e.turn ?? null) && Math.abs(e.at! - prompt.started_at) < SAME_TURN_MS) {
        const { missed: _, apart: __, ...said } = mark;
        this.keep(session, said, now, false);
        return { at, moves: [] };
      }
      const end = typeof e.turn === "string" ? this.startless(session, e.turn) : undefined;
      if (old || end) {
        if (!drained) throw new Error("The session's turns can't be recorded now.");
        return this.takeOver(session, e, mark, now, old, end ?? e.ends);
      }
      const { apart: _, ...after } = mark;
      mark = after;
    }
    // An end with an id is known by that. Another is of the turn that was open in its file. If none was, or that turn isn't
    // known, it waits: it says nothing of any other turn.
    if (e.phase === "end" && typeof e.turn !== "string") {
      const of = this.before(session, e);
      if (old || (of && of.turn.id !== this.turnsOf(session).last?.id)) {
        const { missed: _, ...said } = mark;
        const lone = !e.after;
        const done = this.atomic(() => {
          const done = of ? this.sayOf(of, e) : lone ? this.maybeOf(session, e) : undefined;
          this.keep(session, { ...said, ...(lone && !e.past && { lone }) }, now, false);
          return done;
        });
        return { at, moves: [], ...(done && { said: done }) };
      }
      if (of?.turn.ended_at === null && !e.again && !e.missed && e.at !== undefined && this.turnsOf(session).read(e)) {
        if (!drained) throw new Error("The session's turns can't be recorded now.");
        mark = { ...mark, its: true };
      }
      // (The turn that was open in this file has no record: this says nothing of the one that runs.)
      if (!of && drained && e.after?.[0]?.at !== undefined) {
        this.keep(session, mark, now, false);
        return { at, ...(e.again && { moves: [] }) };
      }
    }
    if (old && !(e.phase === "end" && typeof e.turn === "string")) {
      const { missed: _, ...said } = mark;
      this.keep(session, said, now, false);
      return { at, moves: [] };
    }
    // While any mark before it still can't be written, this one waits behind them.
    if (drained) {
      try {
        const began: string[] = [];
        const { moves, part, said } = this.atomic(() => {
          const done = this.mark(session, mark, now, { fresh: true, cwd: e.cwd, began });
          this.keep(session, mark, now, false);
          this.hold(
            session,
            e,
            done.moves?.some((m) => m.endedAt === null),
          );
          return done;
        });
        // A turn begun while this run was reading is one it has seen alive. Noted once its record is written.
        for (const turn of began) this.watched.set(turn, {});
        return { at, ...(moves ? { moves } : e.again ? { moves: [] } : this.old(session, mark, now)), ...(part && { part }), ...(said && { said }) };
      } catch (error) {
        if (mark.its) throw error; // it is stored already, and can't wait
        this.report?.(error);
      }
    }
    // What it does is decided all the same, as it will be when it is applied: after the marks that wait before it.
    const upTo = { id: 0 };
    const turns = this.waitingOf(session).reduce(
      (known, k) => {
        upTo.id = k.id;
        return withMark(known, markOf(k), k.read_at);
      },
      this.turnsOf(session, upTo),
    );
    upTo.id = Number.MAX_SAFE_INTEGER;
    const does = decide(turns, mark);
    this.keep(session, mark, now, true);
    this.hold(session, e, does.does === "begins");
    if (does.does === "undecided") return { at, ...(e.again ? { moves: [] } : this.old(session, mark, now)) };
    const moves: TurnMove[] = [];
    if (does.does === "ends")
      moves.push(this.ending(session, does.turn, endOf(does.turn, e, now, does.sure), does.by, does.sure && inOrder(mark), e.missed || turns.lost(does.turn)));
    if (does.does === "begins" && does.after) moves.push(this.ending(session, does.after, endOf(does.after, e, now), "next-start"));
    if (does.does === "begins") moves.push(beginning(session, 0, e.at!));
    const said: MarkTaken["said"] = does.does === "tells" && does.turn.id ? { record: does.turn.id, ended: e.ended ?? "unknown" } : undefined;
    return { at, moves, ...(does.does === "nothing" && does.part && { part: true }), ...(said && { said }) };
  }

  /** What the mark did (see take). Nothing, where that can't be decided. */
  onTurn(e: TurnEvent): TurnMove[] {
    return this.take(e).moves ?? [];
  }

  /** Whether a mark that can't be decided is an old start (see MarkTaken). */
  private old(session: string, e: Mark, now: number): Pick<MarkTaken, "old"> {
    if (e.phase !== "start" || e.at === undefined) return {};
    return (e.apart ? !this.live(e.at) : !this.turnsOf(session).blind(now)) ? { old: true } : {};
  }

  /**
   * A mark as it is decided. The start of the session's last turn can stand in another file than the mark, and not in this
   * one: this is a copy (`apart`). A mark that was read before is older than that start, and so is a line before it that
   * nobody could read.
   */
  private placed(session: string, e: TurnEvent): Mark {
    if (e.path === undefined) return e;
    const { last, here } = this.db
      .prepare("SELECT MAX(last_start) AS last, MAX(CASE WHEN path = ? AND start_read > 0 THEN last_start END) AS here FROM session_files WHERE session = ?")
      .get(e.path, session) as { last: number | null; here: number | null };
    if (last === null || last === here) return e;
    const { missed, ...mark } = e;
    if (this.isMark(last, session, e)) return mark;
    return { ...mark, ...(missed && !this.turnsOf(session).read(e) && { missed }), apart: true };
  }

  /** The turn that was open in its file when this mark was written, if it has a record. */
  private before(session: string, e: TurnEvent): { turn: Row; sure: boolean } | undefined {
    const find = this.db.prepare("SELECT * FROM turn_records WHERE session = ? AND started_at IS ? AND turn_id IS ?");
    let sure = !e.missed;
    for (const start of e.after ?? []) {
      const turn = find.get(session, start.at ?? null, start.turn ?? null) as Row | undefined;
      if (turn) return { turn, sure };
      if (start.missed) sure = false;
    }
  }

  /** Whether a start is of a turn that has no record and no start read, by its own name and time alone (see decide). */
  private unheard(session: string, e: TurnEvent): boolean {
    const turns = this.turnsOf(session);
    if (e.at === undefined || turns.read(e) || turns.blind(e.at)) return false;
    // (Its start waits to be recorded: it was read all the same.)
    if (this.waitingOf(session).some((k) => k.phase === "start" && k.turn_id === (e.turn ?? null) && (k.at === e.at || typeof e.turn === "string")))
      return false;
    return typeof e.turn !== "string" || !turns.named(e.turn).length;
  }

  /** The end that names this turn, read before its start was. */
  private startless(session: string, id: string): { at: number | null; ended: TurnEnding | null } | undefined {
    return this.db
      .prepare("SELECT at, ended FROM turn_marks WHERE session = ? AND phase = 'end' AND turn_id = ? AND waiting = 0 ORDER BY id LIMIT 1")
      .get(session, id) as { at: number | null; ended: TurnEnding | null } | undefined;
  }

  /**
   * The start of a turn that is over already: it stands only in a copy of the log, found after a later turn was recorded
   * (`late`), or its end was read before it. It gets its record all the same, placed by its own time, with that end. If
   * none was read, the turn was over by the start of the one after it, and how it ended is `unknown`, until its own end
   * is read. If that can't be written now, the read is undone and made again.
   */
  private takeOver(session: string, e: TurnEvent, mark: Mark, now: number, late: boolean, said?: { at: number | null; ended: TurnEnding | null }): MarkTaken {
    const at = e.at!;
    const id = e.turn ?? null;
    const moves: TurnMove[] = [];
    const done = this.atomic(() => {
      const { missed: _, apart: __, ...old } = mark;
      this.keep(session, old, now, false);
      // A later part of the prompt of a turn that is known.
      const part = `SELECT 1 FROM turn_records WHERE session = ? AND turn_id IS ? AND started_at < ? AND started_at > ?
        AND NOT (closed_by IS 'log' AND ended_at <= ?)`;
      if (this.db.prepare(part).get(session, id, at, at - SAME_TURN_MS, at)) return;
      // The turn before it was over by now.
      const before = this.before(session, e)?.turn ?? this.lastBefore(session, at);
      const open = late ? undefined : this.turnsOf(session).last;
      if (open?.ended_at === null) {
        const turn = this.db.prepare("SELECT * FROM turn_records WHERE id = ?").get(open.id) as unknown as Row;
        const end = endOf(turn, e, now);
        const move = this.ending(session, turn, end, "next-start");
        if (this.close(turn, end.at, "unknown", "next-start", { timed: end.timed })) moves.push(move);
      } else if (before) this.overBy(before, at);
      if (before?.ended === "interrupted" && (late || e.after)) this.amend(before, "unknown", "evidence");
      const next = this.next(session, at);
      const timed = said?.at != null && said.at >= at && said.at <= (next ?? said.at);
      const end = timed ? said!.at! : (next ?? (late ? at : Math.max(at, now)));
      const ended = said?.ended ?? "unknown";
      if (end < now - TURN_CHANGES_KEEP_MS) return;
      const { lastInsertRowid } = this.db
        .prepare("INSERT INTO turn_records (session, started_at, ended, ended_at, closed_by, end_timed, turn_id, late) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
        .run(session, at, ended, end, said ? "log" : "next-start", timed ? 1 : 0, id, late ? 1 : 0);
      this.linkClaims(Number(lastInsertRowid), session, at, end);
      if (!late) this.hold(session, e, true);
      return { record: Number(lastInsertRowid), ended };
    });
    return { at, moves, ...(!late && { old: true as const }), ...(done && { said: done }) };
  }

  /** When the next turn after a time began, by the times. */
  private next(session: string, at: number): number | undefined {
    const next = this.db.prepare("SELECT MIN(started_at) AS at FROM turn_records WHERE session = ? AND started_at > ?").get(session, at) as {
      at: number | null;
    };
    return next.at ?? undefined;
  }

  /** The turn that began last before a time, by the times alone. */
  private lastBefore(session: string, at: number): Row | undefined {
    return this.db.prepare("SELECT * FROM turn_records WHERE session = ? AND started_at < ? ORDER BY started_at DESC LIMIT 1").get(session, at) as
      | Row
      | undefined;
  }

  /** A turn that was over already, its log not having said when, was over by then: a claim taken later wasn't its. */
  private overBy(turn: Row, at: number) {
    if (turn.ended_at === null || turn.closed_by === "log" || turn.started_at > at || at >= turn.ended_at) return;
    if (turn.late === 1) this.amend(turn, "unknown", "next-start", at);
    else this.linkClaims(turn.id, turn.session, turn.started_at, at);
  }

  /** Stores which claims the session held during a turn. Those it was said to have held by another end of it go. */
  private linkClaims(turn: number, session: string, from: number, to: number) {
    // (One that has no row any more is known by the link alone.)
    this.db.prepare("DELETE FROM turn_record_claims WHERE turn = ? AND (acquired_at > ? OR claim IN (SELECT id FROM work_claims))").run(turn, to);
    const link = this.db.prepare("INSERT OR IGNORE INTO turn_record_claims (turn, claim, acquired_at) VALUES (?, ?, ?)");
    for (const c of claimsDuring(this.db, session, from, to)) link.run(turn, c.id, c.acquired_at);
  }

  /**
   * How a turn ended that was over already, as it is known from now on. When it was found to be over stays as it was
   * (with `end_timed` 0): its files were measured then. But the claims it held are those up to `until`, its real end.
   *
   * But a turn that only a late copy told of was never seen or measured: its end becomes what it would be if all that is
   * known now had been read at once. The reads of a file can be split anywhere.
   */
  private amend(turn: Row, ended: TurnEnding, by: ClosedBy, until?: number, timed = false): MarkTaken["said"] {
    this.atomic(() => {
      const end = turn.late === 1 ? (until ?? turn.ended_at!) : turn.ended_at!;
      if (turn.late === 1 && end < this.now() - TURN_CHANGES_KEEP_MS) return this.db.prepare("DELETE FROM turn_records WHERE id = ?").run(turn.id);
      this.db
        .prepare("UPDATE turn_records SET ended = ?, ended_at = ?, closed_by = ?, end_timed = ? WHERE id = ?")
        .run(ended, end, by, turn.late === 1 && timed ? 1 : 0, turn.id);
      if (until !== undefined) this.linkClaims(turn.id, turn.session, turn.started_at, until);
    });
    return { record: turn.id, ended };
  }

  /** Until when a turn ran that was over already, by its own end in the log: never past the start of the next one. */
  private endSaid(turn: Row, e: TurnEvent | Mark): number {
    const said = e.at !== undefined && e.at >= turn.started_at ? e.at : Number.POSITIVE_INFINITY;
    return Math.min(turn.ended_at!, this.next(turn.session, turn.started_at) ?? Number.POSITIVE_INFINITY, said);
  }

  /** Its own end says how a turn ended that was over already. */
  private told(turn: Row, e: TurnEvent | Mark): MarkTaken["said"] {
    const until = this.endSaid(turn, e);
    return this.amend(turn, e.ended ?? "unknown", "log", until, until === e.at);
  }

  /** What a mark in another file says of a turn that is over: how it ended, or that this isn't known after all. */
  private sayOf({ turn, sure }: { turn: Row; sure: boolean }, e: TurnEvent): MarkTaken["said"] {
    // (Read before, it did what it does. But one that only a copy told of may have come after its end: see startless.)
    if (turn.closed_by === "log" || (turn.late === 0 && e.at !== undefined && !e.missed && this.turnsOf(turn.session).read(e))) return;
    // (With no time it can be the end of an earlier turn, written again. So can one from before the turn began.)
    const its = e.phase === "end" && sure && e.at !== undefined && e.at >= turn.started_at && (e.turn === undefined || e.turn === turn.turn_id);
    if (!its && turn.ended !== "interrupted") return;
    return its ? this.told(turn, e) : this.amend(turn, "unknown", "evidence");
  }

  /**
   * An end was read with no start before it in its file. Nothing says whose it is: a turn that it may be of, and that was
   * called `interrupted` because there was no end, may have ended with it.
   */
  private maybeOf(session: string, e: TurnEvent): MarkTaken["said"] {
    const turns = this.turnsOf(session);
    if (e.at !== undefined && turns.read(e)) return;
    const may = this.db
      .prepare(
        `SELECT * FROM turn_records WHERE session = ?1 AND ended = 'interrupted' AND (?2 IS NULL OR started_at <= ?2) AND (?3 IS NULL OR turn_id IS NULL OR turn_id = ?3)
         ORDER BY id`,
      )
      .all(session, e.at ?? null, e.turn ?? null) as unknown as Row[];
    // (It stands before the start of the last turn: it isn't that one's.)
    return may
      .filter((r) => !e.past || r.id !== turns.last?.id)
      .map((r) => this.amend(r, "unknown", "evidence"))
      .at(-1);
  }

  /**
   * Whether something else was read that this open turn may have been over by, and no file says so: an end that may be its
   * (`lone`), or the start of another turn in a copy, both from after it began.
   */
  private maybeOver(r: Row): boolean {
    return (
      this.db
        .prepare(
          `SELECT 1 FROM turn_marks WHERE session = ?1 AND phase = 'end' AND apart = 3 AND (at IS NULL OR at >= ?2) AND (turn_id IS NULL OR ?3 IS NULL OR turn_id = ?3)
           UNION ALL SELECT 1 FROM turn_records WHERE session = ?1 AND late = 1 AND started_at >= ?2 LIMIT 1`,
        )
        .get(r.session, r.started_at, r.turn_id) !== undefined
    );
  }

  /** Whether that stored mark is this very start. */
  private isMark(id: number, session: string, e: Mark): boolean {
    const start = "SELECT 1 FROM turn_marks WHERE id = ? AND session = ? AND phase = 'start' AND at IS ? AND turn_id IS ?";
    return e.phase === "start" && this.db.prepare(start).get(id, session, e.at ?? null, e.turn ?? null) !== undefined;
  }

  /** The start of the session's last turn was read in this file: noted with the mark. `begins`: this is that start. */
  private hold(session: string, e: TurnEvent, begins = false) {
    if (e.path === undefined || e.phase !== "start") return;
    const { last } = this.db.prepare("SELECT MAX(last_start) AS last FROM session_files WHERE session = ?").get(session) as { last: number | null };
    if (!begins && (last === null || !this.isMark(last, session, e))) return;
    const newest = "SELECT MAX(id) AS id FROM turn_marks WHERE session = ? AND phase = 'start' AND at IS ? AND turn_id IS ?";
    const id = begins ? (this.db.prepare(newest).get(session, e.at ?? null, e.turn ?? null) as { id: number }).id : last;
    this.db.prepare("UPDATE session_files SET last_start = ?, start_read = 1 WHERE session = ? AND path = ?").run(id, session, e.path);
  }

  /**
   * The session's turns as they are recorded. `upTo`: of the marks, the ones read before this one alone. One that waited
   * is decided by what was read when it was, however much was read since.
   */
  private turnsOf(session: string, upTo = { id: Number.MAX_SAFE_INTEGER }): Turns {
    const last = this.db.prepare("SELECT * FROM turn_records WHERE session = ? ORDER BY late, id DESC LIMIT 1").get(session) as Row | undefined;
    return {
      last,
      unsaid: () =>
        this.db.prepare("SELECT 1 FROM turn_records WHERE session = ? AND id <> ? AND closed_by <> 'log' LIMIT 1").get(session, last?.id ?? 0) !== undefined,
      blind: (at = 0) => this.db.prepare("SELECT 1 FROM session_files WHERE session = ? AND before_at >= ? LIMIT 1").get(session, at) !== undefined,
      lost: (since) =>
        this.db
          .prepare(
            `SELECT 1 FROM turn_marks WHERE session = ?1 AND missed = 1 AND waiting = 0 AND id > COALESCE(
               (SELECT MIN(id) FROM turn_marks WHERE session = ?1 AND phase = 'start' AND at = ?2 AND turn_id IS ?3), 0) AND id < ?4 LIMIT 1`,
          )
          .get(session, since?.started_at ?? null, since?.turn_id ?? null, upTo.id) !== undefined,
      named: (name) =>
        (this.db.prepare("SELECT * FROM turn_records WHERE session = ? AND turn_id = ? ORDER BY late, id DESC").all(session, name) as unknown as Row[]).map(
          (r) => (r.id === last?.id ? last : r),
        ),
      read: (e) =>
        this.db
          .prepare("SELECT 1 FROM turn_marks WHERE session = ? AND phase = ? AND at IS ? AND turn_id IS ? AND waiting = 0 AND id < ? LIMIT 1")
          .get(session, e.phase, e.at ?? null, e.turn ?? null, upTo.id) !== undefined,
      over: (id) =>
        this.db
          .prepare("SELECT 1 FROM turn_marks WHERE session = ? AND phase = 'end' AND turn_id = ? AND waiting = 0 AND id < ? LIMIT 1")
          .get(session, id, upTo.id) !== undefined,
    };
  }

  /** Stores a mark that was read: applied, or waiting for its record. One known to be read again is stored already. */
  private keep(session: string, e: Mark, now: number, waiting: boolean) {
    // (With no time, the same mark again can be another turn's: each one counts. So does one with a line before it that
    // nobody could read, whatever the mark itself says.)
    const same =
      !e.missed && (e.at !== undefined || typeof e.turn === "string")
        ? "SELECT 1 FROM turn_marks WHERE session = ?1 AND phase = ?2 AND at IS ?3 AND turn_id IS ?4"
        : "SELECT 1 WHERE 0";
    this.db
      .prepare(
        `INSERT INTO turn_marks (session, phase, at, turn_id, ended, read_at, waiting, missed, apart) SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9 WHERE NOT EXISTS (${same})`,
      )
      .run(session, e.phase, e.at ?? null, e.turn ?? null, e.ended ?? null, now, waiting ? 1 : 0, e.missed ? 1 : 0, e.lone ? 3 : e.apart ? 1 : e.late ? 2 : 0);
    // Another file says whose end it is, or that it isn't the last turn's.
    if (e.phase === "end" && e.at !== undefined && !e.lone)
      this.db
        .prepare("UPDATE turn_marks SET apart = 1 WHERE session = ? AND phase = 'end' AND at = ? AND turn_id IS ? AND apart = 3")
        .run(session, e.at, e.turn ?? null);
  }

  /** The session's marks that wait to be recorded, in the order they were read. */
  private waitingOf(session: string): Waiting[] {
    return this.db.prepare("SELECT * FROM turn_marks WHERE session = ? AND waiting = 1 ORDER BY id").all(session) as unknown as Waiting[];
  }

  /**
   * Applies the session's waiting marks, oldest first, each in one write with its being stored as applied. Stops at
   * the first that still can't be written, so their order holds. True when none is left. One attempt per mark and
   * call: a write that fails for good is tried again only when the session's next mark is read and at each
   * reconciling pass.
   *
   * A mark that waited is applied as history is: what the engine can look at by then (the checkout) describes a
   * later moment than the mark's.
   */
  private drain(session: string): boolean {
    for (const k of this.waitingOf(session)) {
      try {
        this.atomic(() => {
          this.mark(session, markOf(k), k.read_at, { upTo: k });
          this.db.prepare("UPDATE turn_marks SET waiting = 0 WHERE id = ?").run(k.id);
        });
      } catch {
        return false;
      }
    }
    return true;
  }

  /** Whether marks of the session are waiting to be applied: until they are, its records don't say all its log said. */
  private waiting(session: string): boolean {
    return this.db.prepare("SELECT 1 FROM turn_marks WHERE session = ? AND waiting = 1 LIMIT 1").get(session) !== undefined;
  }

  /**
   * Called with the files the engine has just read, once those reads are stored (its "files" event).
   *
   * For each session whose own log is among them and is now read to its true end, by the test that closing a turn on
   * evidence uses (log), with every mark of it recorded, the time is noted (readThrough). Otherwise the time noted
   * before stays: a read that stopped short or passed a line over, a log that grew again or can't be looked at, marks
   * still waiting for their record. So it does when only a file beside the log was read, such as a sub-agent's.
   *
   * And of every file of the session it is noted whether it holds text that nobody has read. While any does, the time
   * is what it was when last none did, and unknown if that was never seen.
   *
   * Each file by itself: one that can't be looked at stops nothing for the others, and nothing here is thrown into
   * the engine's pass.
   */
  filesRead(paths: readonly string[]) {
    const at = this.now();
    try {
      // One write for the pass: a first read of every old log names thousands of files at once.
      this.atomic(() => {
        const of = this.db.prepare("SELECT session, own FROM session_files WHERE path = ? AND session <> ''");
        const sessions = new Map<string, boolean>();
        for (const path of paths)
          for (const r of of.all(path) as Array<{ session: string; own: number }>) sessions.set(r.session, sessions.get(r.session) || r.own === 1);
        const behind = this.db.prepare("UPDATE session_files SET behind = ? WHERE session = ? AND path = ? AND behind <> ?");
        const read = this.db.prepare("UPDATE session_files SET read_at = ? WHERE session = ? AND own = 1");
        const through = this.db.prepare(
          `UPDATE session_files SET through_at = (SELECT MAX(read_at) FROM session_files WHERE session = ?1)
           WHERE session = ?1 AND NOT EXISTS (SELECT 1 FROM session_files WHERE session = ?1 AND behind = 1)`,
        );
        const look = (f: SessionFile): FileSeen => {
          try {
            return this.lookAt(f);
          } catch {
            return { stamp: "", read: false }; // it can't be looked at now: not known to be read
          }
        };
        const unsaid = unsaidFiles(this.db);
        for (const [session, own] of sessions) {
          const files = this.files(session).map((f) => ({ ...f, ...look(f) }));
          const logs = files.filter((f) => f.own !== 0 && !f.missing);
          // (One that is gone holds nothing that can still be read.)
          const done = (f: FileSeen) => f.missing || (f.read && !f.passedOver);
          for (const f of files) behind.run(done(f) ? 0 : 1, session, f.path, done(f) ? 0 : 1);
          // A file by its id that says nothing yet may hold more of its log.
          if (!unsaid.some((f) => mayBeOf(session, f))) {
            if (own && logs.length && logs.every(done) && !this.waiting(session)) read.run(at, session);
            through.run(session);
          }
          // A line that nobody could read may have told of the end of a turn that was called interrupted before it was found.
          const passed = logs.map((f) => f.passedOver?.after ?? null).filter((after) => after !== null);
          if (passed.length) this.doubtCut(session, Math.max(...passed));
        }
      });
    } catch {
      // Nothing could be noted in this pass: every time stays where it was.
    }
  }

  /**
   * Of these sessions, the ones of which everything is read and recorded at this very instant, by what readThrough
   * goes by: each of their files to its true end, every mark in them, and no file that may be theirs and says nothing of
   * whose it is. It reads nothing further and notes nothing: the answer is this call's own, for whoever decides on it
   * before anything else runs. A session with no log, or with a file that can't be looked at, isn't in it.
   */
  readNow(sessions: readonly string[]): Set<string> {
    const unsaid = sessions.length ? unsaidFiles(this.db) : [];
    const read = (session: string) => {
      const files = this.files(session).map((f) => ({ own: f.own, ...this.lookAt(f) }));
      return (
        !this.waiting(session) &&
        files.some((f) => f.own !== 0 && !f.missing) &&
        files.every((f) => f.missing || (f.read && !f.passedOver)) &&
        !unsaid.some((f) => mayBeOf(session, f))
      );
    };
    return new Set(
      sessions.filter((session) => {
        try {
          return read(session);
        } catch {
          return false;
        }
      }),
    );
  }

  /**
   * One mark's writes. `now`: when it was read. `fresh`: that is just now, and it isn't one that waited. `began` takes
   * the turn that began while this engine run was reading, if one did. `upTo`: the mark itself, where it waited. No moves
   * when the mark can't be decided.
   */
  private mark(
    session: string,
    e: Mark,
    now: number,
    { fresh = false, cwd, began, upTo }: { fresh?: boolean; cwd?: string | null; began?: string[]; upTo?: { id: number } },
  ): Pick<MarkTaken, "moves" | "part" | "said"> {
    const turns = this.turnsOf(session, upTo);
    const does = decide(turns, e);
    const record = (turn: Known) => this.db.prepare("SELECT * FROM turn_records WHERE id = ?").get(turn.id) as unknown as Row;
    const unsure = doubted(turns, e, does);
    if (unsure) this.db.prepare("UPDATE turn_records SET end_unsure = 1 WHERE id = ? AND ended IS NULL AND end_unsure = 0").run(unsure.id);
    // The last turn was called interrupted. This may be its end, or a line before this one may have been. Or the next turn
    // began here, and may have by then, for this file wasn't read yet.
    const may = does.does === "undecided" ? e.phase === "end" || e.late : does.does === "begins" ? e.late || e.missed : e.missed && does.does !== "tells";
    const doubt = may ? this.doubtCut(session) : undefined;
    if (does.does === "undecided") return doubt ?? {};
    if (does.does === "nothing") return { moves: [], part: does.part, ...doubt };
    if (does.does === "tells") return { moves: [], said: this.told(record(does.turn), e) };
    const moves: TurnMove[] = [];
    const live = fresh && e.at !== undefined && this.live(e.at);
    if (does.does === "ends") {
      const turn = record(does.turn);
      const end = endOf(turn, e, now, does.sure);
      const said = does.by === "log" && does.sure ? (e.ended ?? "unknown") : "unknown";
      const move = this.ending(session, turn, end, does.by, does.sure && inOrder(e), e.missed || turns.lost(does.turn));
      if (this.close(turn, end.at, said, does.by, { timed: end.timed, seen: live && does.by === "log", cwd })) moves.push(move);
    }
    if (does.does !== "begins") return { moves, ...doubt };
    if (does.after) {
      // A new turn with no end mark for the last: the last ended by here, and the log hasn't said how.
      const turn = record(does.after);
      const end = endOf(turn, e, now);
      const move = this.ending(session, turn, end, "next-start");
      if (this.close(turn, end.at, "unknown", "next-start", { timed: end.timed })) moves.push(move);
    }
    const last = this.turnsOf(session).last;
    if (last) this.overBy(record(last), e.at!);
    // The checkout is read only for a turn starting now: a turn read as history ran somewhere this computer can
    // no longer look at.
    const head = live ? this.head(session, cwd) : { branch: null, commit: null };
    const { lastInsertRowid } = this.db
      .prepare("INSERT INTO turn_records (session, started_at, branch, commit_sha, turn_id, folder) VALUES (?, ?, ?, ?, ?, ?)")
      .run(session, e.at!, head.branch, head.commit, e.turn ?? null, (fresh && this.folder(session, cwd)) || null);
    this.met.set(nameOf({ session, started_at: e.at!, turn_id: e.turn ?? null }), this.ticks());
    if (live) began?.push(nameOf({ session, started_at: e.at!, turn_id: e.turn ?? null }));
    moves.push(beginning(session, Number(lastInsertRowid), e.at!));
    return { moves, ...doubt };
  }

  /** The session's last turn, if it was called interrupted, is `unknown` from now on: its log may have told of its end. */
  private doubtCut(session: string, after = Number.MAX_SAFE_INTEGER): Pick<MarkTaken, "said"> | undefined {
    const last = this.db.prepare("SELECT id, started_at, ended FROM turn_records WHERE session = ? ORDER BY late, id DESC LIMIT 1").get(session) as
      | Row
      | undefined;
    if (last?.ended !== "interrupted" || last.started_at > after) return;
    this.db.prepare("UPDATE turn_records SET ended = 'unknown' WHERE id = ?").run(last.id);
    return { said: { record: last.id, ended: "unknown" } };
  }

  /**
   * Whether a mark of this time was written while this engine run was reading: only then does what the engine
   * can look at now (the checkout, the session being alive) describe that moment. A mark written before the engine
   * started, by however little, was written while nothing watched: the folder may have changed hands since. So may
   * one from later than now have been, before the clock was set back.
   */
  private live(at: number): boolean {
    return at >= this.since && at <= this.now();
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
    by: ClosedBy,
    { timed = true, seen = false, cwd }: { timed?: boolean; seen?: boolean; cwd?: string | null } = {},
  ): boolean {
    if (at < this.now() - TURN_CHANGES_KEEP_MS) {
      this.forget(turn);
      if (by !== "log") forgetTurns(this.db, "SELECT session, started_at AS at FROM turn_records WHERE id = ?", turn.id);
      return this.db.prepare("DELETE FROM turn_records WHERE id = ? AND ended IS NULL").run(turn.id).changes > 0;
    }
    const head = seen ? this.head(turn.session, cwd) : { branch: null, commit: null };
    const closed = this.atomic(() => {
      const done =
        this.db
          .prepare("UPDATE turn_records SET ended = ?, ended_at = ?, closed_by = ?, end_timed = ?, branch = ?, commit_sha = ? WHERE id = ? AND ended IS NULL")
          .run(ended, at, by, timed ? 1 : 0, head.branch, head.commit, turn.id).changes > 0;
      if (done) {
        this.linkClaims(turn.id, turn.session, turn.started_at, at);
      }
      return done;
    });
    this.forget(turn);
    return closed;
  }

  /** A turn's end, as it is told. */
  private ending(session: string, turn: Known, end: { at: number; timed: boolean }, by: ClosedBy, sure = true, lost = false): TurnMove {
    const busyAt = by === "next-start" || !sure ? undefined : this.watched.get(nameOf({ ...turn, session }))?.busyAt;
    const endTimed = end.timed && by === "log" && sure && !lost;
    return { ...beginning(session, turn.id, turn.started_at), endedAt: end.at, endTimed, ...(busyAt !== undefined && { busyAt }) };
  }

  /** Drops what this run remembers of a record that is no longer open. */
  private forget(turn: Row) {
    this.seen.delete(turn.id);
    this.watched.delete(nameOf(turn));
    this.met.delete(nameOf(turn));
  }

  /** Files with the last turn's start that are gone now: noted of them, for the session may go on in one meanwhile. */
  private goneNow(session: string) {
    const gone = this.db.prepare("UPDATE session_files SET start_read = 2 WHERE session = ? AND path = ? AND start_read = 1");
    for (const f of this.files(session)) if (!existsSync(f.path)) gone.run(session, f.path);
  }

  /** The files with lines of the session, as the engine left them. */
  private files(session: string): SessionFile[] {
    return this.db
      .prepare(
        "SELECT f.path, s.own, f.offset, f.size, f.mtime, f.state FROM session_files s JOIN files f ON f.path = s.path WHERE s.session = ? ORDER BY f.path",
      )
      .all(session) as unknown as SessionFile[];
  }

  /**
   * The session's own log, in every file it stands in now: a client can keep it in two (a compressed copy beside it),
   * or have moved it, and any of them may be the one it writes to. `stamp`: their sizes and times. `read`: all that
   * they hold was read (lookAt). `missing`: none of them is there. The engine reads one that was moved again from its
   * new place, and until then nothing says it was read.
   */
  private log(session: string): FileSeen {
    const seen = this.files(session)
      .filter((f) => f.own !== 0)
      .map((f) => this.lookAt(f));
    const there = seen.filter((f) => !f.missing);
    if (!there.length) return { stamp: "no file", read: false, ...(seen.length && { missing: true }) };
    const passed = there.flatMap((f) => (f.passedOver ? [f.passedOver.after ?? Number.NEGATIVE_INFINITY] : []));
    const after = Math.max(...passed);
    return {
      stamp: there.map((f) => f.stamp).join(" "),
      read: there.every((f) => f.read),
      cut: there.some((f) => f.cut),
      ...(passed.length && { passedOver: { after: Number.isFinite(after) ? after : null } }),
    };
  }

  /**
   * Whether a file that may hold more of the session wasn't read to its end as it is now: one beside its log, or any
   * file of its agent of which it isn't known yet whose it is. A read that failed left the file as it was before.
   */
  private unread(session: string): boolean {
    const beside = this.files(session).filter((f) => f.own === 0);
    if (beside.map((f) => this.lookAt(f)).some((f) => !f.read && !f.missing)) return true;
    const nobodys = this.db
      .prepare(
        `SELECT path, size, mtime FROM files f WHERE agent = ?
         AND NOT EXISTS (SELECT 1 FROM session_files s WHERE s.path = f.path AND s.session <> '')`,
      )
      .all(session.slice(0, session.indexOf(":"))) as Array<{ path: string; size: number; mtime: number }>;
    return nobodys.some((f) => {
      const st = statSync(f.path, { throwIfNoEntry: false });
      return st !== undefined && (st.size !== f.size || st.mtimeMs !== f.mtime);
    });
  }

  /**
   * The size and time of a file, and whether all of it that can hold a mark was read or listened to
   * (src/turn-marks.ts): what was taken, not what it was near. Read means the engine saw this very file (same size
   * and time), and all it left is nothing, blank, or one last line cut short, which holds no mark and never will. The
   * listener leaves exactly that: it takes every line that ends in a newline and a whole last line that doesn't.
   *
   * Not read: it changed since the engine's last read; a newline is left (lines nobody has taken, whatever stands
   * before them); or what is left is a whole record at a line's start, which the listener takes and hasn't.
   *
   * Nor is one that was written again since, whose text isn't what was read, though its size and time are (rewritten).
   *
   * `cut`: something is left. A line cut short may be one that is just being written.
   *
   * `passedOver`: a line was passed over that couldn't be read. The file is behind the reading all the same, and
   * nothing more will come of it.
   */
  private lookAt(row: SessionFile): FileSeen {
    const st = statSync(row.path, { throwIfNoEntry: false });
    if (!st) return { stamp: "no file", read: false, missing: true };
    const stamp = `${st.size}:${st.mtimeMs}`;
    if (st.size !== row.size || st.mtimeMs !== row.mtime) return { stamp, read: false };
    // Offsets count the log's text, which for a compressed log is not the file's size.
    const text = isArchive(row.path) ? readText(row.path) : undefined;
    const end = text ? text.length : st.size;
    const from = heardTo(row);
    const skipped = passedOver(row.state);
    const read = { stamp, read: true, cut: from < end, ...(skipped && { passedOver: skipped }) };
    const fd = text ? -1 : openSync(row.path, "r");
    try {
      const readAt = (into: Buffer, offset: number) => (text ? text.copy(into, 0, offset, offset + into.length) : readSync(fd, into, 0, into.length, offset));
      if (rewritten(row, { size: end, mtime: st.mtimeMs }, readAt)) return { stamp, read: false, rewritten: true };
      if (!read.cut) return read;
      const begins = beginsLine(readAt, from);
      let whole: boolean;
      if (end - from >= this.chunk) {
        const left = readLongLine(readAt, from, end, this.chunk);
        if (left.end !== undefined) return { stamp, read: false };
        whole = left.whole && (left.record === undefined || wholeRecord(left.record) !== undefined);
      } else {
        const buffer = Buffer.alloc(end - from);
        const left = buffer.subarray(0, readAt(buffer, from));
        if (left.includes(0x0a)) return { stamp, read: false };
        whole = wholeRecord(left.toString("utf8").trim()) !== undefined;
      }
      return begins && whole ? { stamp, read: false } : read; // read: blank, or a line cut short
    } finally {
      if (fd >= 0) closeSync(fd);
    }
  }

  /**
   * Has the engine look into the files of the session that don't show by their size or time that they are to be read:
   * those that were written again, and those that an engine before the turn records left with text it hadn't read.
   */
  private readAgain(session: string): undefined {
    // (No file's time, and not 0 either: that says that it was never read.)
    const looked = this.db.prepare("UPDATE files SET mtime = -1 WHERE path = ?");
    for (const f of this.files(session)) {
      const { stamp, read, rewritten } = this.lookAt(f);
      const left = !read && stamp === `${f.size}:${f.mtime}` && !listenedTo(f.state);
      if (rewritten || left) looked.run(f.path);
    }
  }

  /**
   * Whether the turn of this open record is open, by its log: read to its end, with no end for it, no line that may
   * have been one, and nothing half written. This is the records' own question, of one turn, by its marks as they
   * were decided. What messaging asks of a log (codexTurnOpen and the others) is another, and has its own answer.
   */
  private openByLog(r: Row): boolean {
    const log = this.log(r.session);
    return log.read && !log.cut && !log.passedOver && r.end_unsure === 0;
  }

  /**
   * Closes the open turns whose process or thread is gone, and returns them. Run on a short interval, after the
   * engine has read the logs: a turn is closed here only when its log, read to its end, has no end mark, the
   * runtime was found gone twice in a row, and the log didn't move in between. It ends at the moment that was
   * established. `ended` is told of each closure at once, before anything else is waited for, so a turn that
   * begins meanwhile can't be taken for the one that ended.
   *
   * Nor is any turn closed here while a file that may hold more of its session waits to be read (unread). `discover`
   * finds the files that are new, so that one written since the engine last looked for them counts too.
   *
   * "busy", "running" and "unknown" leave the record open. "idle" leaves it open too, and is remembered until the
   * session is seen busy again: a turn the runtime showed as over, whose process went later, ended some way the log
   * didn't record, so it closes `unknown`, not `interrupted`. So does a turn whose end may stand in a line of the log that
   * was passed over unread: one that had begun by the time the log had reached before that line.
   *
   * A client that is in no turn, or gone, and whose log's last word is the turn's final answer, has ended it there: the
   * answer is then the end the log gives (`answerOf`). Some clients write no other.
   *
   * An open turn that began longer ago than records are kept is dropped here, not concluded about, and only once
   * its log is read to its end with no end for it and its session isn't seen alive: the ledger's upkeep leaves
   * open turns alone, so an end still unread in the log is never lost to it.
   *
   * Each session is looked at on its own: one whose evidence or log can't be had now is left as it is, and the
   * others are still looked at. Marks kept because their record couldn't be written are applied first, and a
   * session that still has some is left as it is.
   */
  async reconcile(ended?: (move: TurnMove) => void, discover?: () => unknown): Promise<StoredTurn[]> {
    if (this.reconciling) return [];
    this.reconciling = true;
    const closed: StoredTurn[] = [];
    const seen = new Map<number, { found: "gone" | "idle" | "expired"; stamp: string }>();
    try {
      // The log speaks first, also where its marks couldn't be written when they were read.
      for (const { session } of this.db.prepare("SELECT DISTINCT session FROM turn_marks WHERE waiting = 1").all() as Array<{ session: string }>) {
        try {
          // Once they are all applied, the records hold what the log said: if it is read to its end, that is noted.
          if (this.drain(session)) this.filesRead(this.files(session).map((f) => f.path));
        } catch {
          // This session's kept marks couldn't be looked at now: they stay.
        }
      }
      const open = this.db.prepare("SELECT * FROM turn_records WHERE ended IS NULL").all() as unknown as Row[];
      for (const stale of open) {
        try {
          const turn = await this.look(stale, seen, ended, discover);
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
  private async look(stale: Row, seen: TurnRecords["seen"], ended?: (move: TurnMove) => void, discover?: () => unknown): Promise<StoredTurn | undefined> {
    let found: TurnEvidence = "unknown";
    const asked = this.ticks();
    if (this.evidence) {
      try {
        found = await this.evidence(stale.session, stale.started_at, this.met.get(nameOf(stale)));
      } catch {
        found = "unknown";
      }
    }
    // The wait is over: read the record again, it may have ended or been seen idle meanwhile.
    const r = this.db.prepare("SELECT * FROM turn_records WHERE id = ? AND ended IS NULL").get(stale.id) as Row | undefined;
    if (!r) return;
    this.goneNow(r.session);
    // Marks of this session wait to be applied (their record couldn't be written): the log said more than the
    // records hold, so nothing is concluded from them.
    if (this.waiting(r.session)) return;
    if ((found === "busy" || found === "idle" || found === "running") && !this.watched.has(nameOf(r))) this.watched.set(nameOf(r), {});
    // Busy in this very turn, that is, and not in one after it: its log, read to its end, tells of no other.
    const busy = found === "busy" ? this.log(r.session) : undefined;
    if ((busy?.read && !busy.cut) || (found === "running" && this.openByLog(r))) this.watched.set(nameOf(r), { busyAt: asked });
    // A turn read this lately is looked at only to know the process it began in: nothing is concluded about it yet. By a
    // clock that nobody sets, as the computer's can be set back or forward meanwhile.
    if (asked - (this.met.get(nameOf(r)) ?? this.began) < EVIDENCE_GRACE_MS) return;
    if (found === "busy" && r.idle_at !== null) this.db.prepare("UPDATE turn_records SET idle_at = NULL WHERE id = ? AND ended IS NULL").run(r.id);
    const old = r.started_at < this.now() - TURN_CHANGES_KEEP_MS;
    const verdict = found === "idle" ? "idle" : old ? (found === "busy" || found === "running" ? undefined : "expired") : found === "gone" ? "gone" : undefined;
    if (!verdict) return;
    // The log speaks first: lines the engine hasn't read may hold the end mark.
    // (A turn past its keeping whose log is gone altogether has nothing left to wait for.)
    const log = this.log(r.session);
    if (!log.read && !(verdict === "expired" && log.missing)) return this.readAgain(r.session);
    if (verdict !== "idle" && this.unread(r.session)) return this.readAgain(r.session);
    seen.set(r.id, { found: verdict, stamp: log.stamp });
    const before = this.seen.get(r.id);
    if (before?.found !== verdict || before.stamp !== log.stamp) return;
    if (verdict !== "expired") {
      const answer = this.answerOf(r);
      if (answer !== undefined) return this.answeredAt(r, answer, ended);
    }
    const at = Math.max(r.started_at, this.now()); // (never before it began: the clock can have been set back)
    if (verdict === "idle") {
      this.db.prepare("UPDATE turn_records SET idle_at = ? WHERE id = ? AND ended IS NULL AND idle_at IS NULL").run(at, r.id);
      return;
    }
    if (verdict === "expired") {
      this.forget(r);
      this.db.prepare("DELETE FROM turn_records WHERE id = ? AND ended IS NULL").run(r.id);
      return;
    }
    // And once more, in the same step as the closing: what was written meanwhile is read first, in any file of its.
    discover?.();
    const still = this.log(r.session);
    if (!still.read || still.stamp !== log.stamp || this.unread(r.session)) return;
    // A line that was passed over may have been its end. So may one in a file by the session's id that says no more.
    const unsaid = unsaidFiles(this.db, r.session.slice(0, r.session.indexOf(":"))).some((f) => mayBeOf(r.session, f));
    const maybeSaid =
      r.end_unsure === 1 ||
      unsaid ||
      this.maybeOver(r) ||
      (log.passedOver !== undefined && log.passedOver.after !== null && r.started_at <= log.passedOver.after);
    const move = this.ending(r.session, r, { at, timed: false }, "evidence", !maybeSaid);
    if (!this.close(r, at, r.idle_at !== null || maybeSaid ? "unknown" : "interrupted", "evidence", { timed: false, seen: this.watched.has(nameOf(r)) }))
      return;
    ended?.(move);
    return view(this.db, this.db.prepare("SELECT * FROM turn_records WHERE id = ?").get(r.id) as unknown as Row);
  }

  /**
   * When the model gave this open turn's final answer, if that is the last word of its log: read to its end, with no
   * line in it that may have said otherwise. Said by the file the turn began in, and not by a copy of it.
   */
  private answerOf(r: Row): number | undefined {
    if (!this.answered || !this.openByLog(r)) return;
    const split = r.session.indexOf(":");
    const sessionId = r.session.slice(split + 1);
    for (const file of this.files(r.session)) {
      if (file.own === 0) continue;
      const { parser, open } = parsedTo(file.state);
      if (!open[sessionId]?.some((start) => start.at === r.started_at)) continue;
      const answer = this.answered(r.session.slice(0, split), parser);
      if (answer?.sessionId === sessionId && answer.at >= r.started_at) return answer.at;
    }
  }

  /** Ends an open turn with the final answer its log gives, as if the client had written that the turn was over there. */
  private answeredAt(r: Row, at: number, ended?: (move: TurnMove) => void): StoredTurn | undefined {
    const move = this.ending(r.session, r, { at, timed: true }, "log");
    if (!this.close(r, at, "finished", "log", { seen: this.watched.has(nameOf(r)) })) return;
    ended?.(move);
    const row = this.db.prepare("SELECT * FROM turn_records WHERE id = ?").get(r.id) as unknown as Row | undefined;
    return row && view(this.db, row);
  }
}

/** What the wiring below needs of the file-change tracker (src/turn-changes.ts). */
export interface TurnMeasurer {
  /** `taken`: what the records made of the mark. */
  onTurn(e: TurnEvent, taken?: MarkTaken): void;
  end(session: string, turnAt: number, endAt: number, record?: number, move?: TurnMove): void;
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
  engine: { on(event: string, listener: (...args: any[]) => void): unknown; discover?(): unknown },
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
  // After each pass, the files it read: which sessions' logs are now read to their end.
  engine.on("files", (read: readonly string[]) => records.filesRead(read));
  return async () => {
    if (given.length) measure();
    const closed = await records.reconcile(
      (move) => {
        if (move.endedAt !== null) changes.end(move.session, move.startedAt, move.endedAt, move.record, move);
      },
      () => engine.discover?.(),
    );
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

/** A file of which nothing that was read says whose it is. */
interface Unsaid {
  agent: string;
  path: string;
}

/**
 * The files that are there, of which nothing that was read says whose lines they hold: one that was never read, one of
 * which all that says so was passed over, or one read before there was this note of it (migration 39).
 */
function unsaidFiles(db: Db, agent?: string): Unsaid[] {
  const files = db
    .prepare(
      `SELECT agent, path FROM files f WHERE agent = COALESCE(?, agent)
       AND (mtime = 0 OR instr(state, '"passed"') > 0 OR EXISTS (SELECT 1 FROM session_files s WHERE s.path = f.path))
       AND NOT EXISTS (SELECT 1 FROM session_files s WHERE s.path = f.path AND s.session <> '')`,
    )
    .all(agent ?? null) as unknown as Unsaid[];
  return files.filter((f) => existsSync(f.path));
}

/** Whether such a file may be the session's: it has the session's id in its path. */
const mayBeOf = (session: string, { agent, path }: Unsaid) => {
  const id = session.slice(agent.length + 1);
  return (
    session.startsWith(`${agent}:`) &&
    path.split(/[\\/]/).some((part) => {
      const [name] = part.split(".");
      return name === id || name.endsWith(`-${id}`);
    })
  );
};

/**
 * When the engine last read the session's own log to its true end with every turn mark in it recorded: all of it
 * consumed, up to a last line cut short. Null when that has never been known, as for a session with no known log, or
 * while there is a file by the session's id of which nothing that was read says whose it is.
 *
 * It is the time of the last read of that log which reached the end. (After the computer's clock was set back it can
 * be earlier than the one before.) A read that stopped short, failed, or left marks unrecorded doesn't move it, and
 * neither does a quiet log, which isn't read again, nor a read of another file of the session, such as a sub-agent's.
 * And while any file of the session holds unread text, it stays what it was when last none did: with a line in one that
 * was passed over, for good, and with one that couldn't be read yet, until it is read. So a time earlier than
 * something the session did says its turn records may not hold that yet.
 */
export function readThrough(db: Db, session: string): number | null {
  if (unsaidFiles(db, session.slice(0, session.indexOf(":"))).some((f) => mayBeOf(session, f))) return null;
  return (db.prepare("SELECT MAX(through_at) AS at FROM session_files WHERE session = ?").get(session) as { at: number | null }).at;
}

/**
 * Notes that up to a time what a session's log said of its turns isn't known any more. `gone`: a query for the sessions
 * and their times, of the marks that go, and of the turns whose own end was never read: it may still come, and isn't
 * the open turn's.
 */
function forgetTurns(db: Db, gone: string, of: number) {
  db.prepare(
    `UPDATE session_files SET before_at = MAX(COALESCE(before_at, 0), gone.at) FROM (${gone}) AS gone
     WHERE gone.session = session_files.session AND gone.at IS NOT NULL`,
  ).run(of);
}

/**
 * The upkeep of the turn records, once the logs were read after a start, and then daily: a record goes 30 days after
 * its turn ended, with the file-change record of it (tidyLedger). One still open is left to TurnRecords.reconcile,
 * which drops it only once its log is read to its end. And one of a session that held an unfinished task of a run
 * then, or was offered it, stays until the task is finished: it is completed by what those records say.
 *
 * The marks they were made of go too, but never one that still waits for its record: the end of the turn it began may
 * be yet to be read, and inside the 30 days. Nor do those go that a turn which is kept may still need, to decide the
 * end of. (One says that a line before it couldn't be read. That line is as old as its reading, whatever the mark's time.) Up to what time marks are gone is noted: a line from by then that is written again isn't taken for new.
 */
export function tidyTurns(db: Db, now = Date.now()): number {
  const before = now - TURN_CHANGES_KEEP_MS;
  const over = `ended_at < ?1 AND id NOT IN (${HELD_TURNS})`;
  const old = `waiting = 0 AND COALESCE(at, read_at) < ?1 AND (missed = 0 OR read_at < ?1)
    AND NOT EXISTS (SELECT 1 FROM turn_records r WHERE r.session = turn_marks.session AND r.started_at < ?1)`;
  db.exec("SAVEPOINT tidy_turns");
  try {
    forgetTurns(db, `SELECT session, MAX(started_at) AS at FROM turn_records WHERE ${over} AND closed_by <> 'log' GROUP BY session`, before);
    const { changes } = db.prepare(`DELETE FROM turn_records WHERE ${over}`).run(before);
    forgetTurns(db, `SELECT session, MAX(at) AS at FROM turn_marks WHERE ${old} GROUP BY session`, before);
    db.prepare(`DELETE FROM turn_marks WHERE ${old}`).run(before);
    db.exec("UPDATE session_files SET last_start = NULL WHERE last_start IS NOT NULL AND last_start NOT IN (SELECT id FROM turn_marks)");
    db.exec("RELEASE tidy_turns");
    return Number(changes);
  } catch (error) {
    db.exec("ROLLBACK TO tidy_turns; RELEASE tidy_turns");
    throw error;
  }
}

/** The session's most recent turn, open or ended. */
export function lastTurn(db: Db, session: string): StoredTurn | null {
  const row = db.prepare("SELECT * FROM turn_records WHERE session = ? ORDER BY late, id DESC LIMIT 1").get(session) as Row | undefined;
  return row ? view(db, row) : null;
}

/** The session's most recent turn that has ended, or null. With `lastTurn`, it says how the turn before a running one ended. */
export function lastEndedTurn(db: Db, session: string): StoredTurn | null {
  const row = db.prepare("SELECT * FROM turn_records WHERE session = ? AND ended IS NOT NULL ORDER BY late, id DESC LIMIT 1").get(session) as Row | undefined;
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

/** How many of those turns there are, by how each ended: every one is counted. */
export function unfinishedCounts(db: Db, sessions: readonly string[], from: number, to: number): Partial<Record<TurnEnding, number>> {
  const rows = db
    .prepare(
      `SELECT ended, count(*) AS n FROM turn_records
        WHERE ended IN ('error', 'usage-limit', 'interrupted', 'unknown') AND ended_at >= ? AND started_at <= ?
          AND session IN (SELECT value FROM json_each(?)) GROUP BY ended`,
    )
    .all(from, to, JSON.stringify(sessions)) as Array<{ ended: TurnEnding; n: number }>;
  return Object.fromEntries(rows.map((r) => [r.ended, Number(r.n)]));
}

/**
 * What these sessions reported to have used between two times, by agent, and how many of each agent's took a turn then
 * and reported nothing: what those used isn't known. A session with neither is in no count.
 */
export function tokensBetween(db: Db, sessions: readonly string[], from: number, to: number): AgentTokens[] {
  const about = JSON.stringify(sessions);
  const used = db
    .prepare(
      `SELECT session, sum(input + cache_write) AS input, sum(cache_read) AS cached, sum(output) AS output FROM events
        WHERE session IN (SELECT value FROM json_each(?)) AND at >= ? AND at <= ? GROUP BY session`,
    )
    .all(about, from, to) as Array<{ session: string; input: number; cached: number; output: number }>;
  const worked = db
    .prepare(
      `SELECT DISTINCT session FROM turn_records
        WHERE session IN (SELECT value FROM json_each(?)) AND started_at <= ? AND (ended_at IS NULL OR ended_at >= ?)`,
    )
    .all(about, to, from) as Array<{ session: string }>;
  const told = new Map(used.map((u) => [u.session, u]));
  const out = new Map<string, AgentTokens>();
  for (const session of [...new Set([...told.keys(), ...worked.map((w) => w.session)])].sort()) {
    const agent = session.slice(0, session.indexOf(":"));
    const of = out.get(agent) ?? { agent, sessions: 0, unmeasured: 0, input: 0, cached: 0, output: 0 };
    const u = told.get(session);
    of.sessions++;
    if (u) for (const k of ["input", "cached", "output"] as const) of[k] += Number(u[k]);
    else of.unmeasured++;
    out.set(agent, of);
  }
  return [...out.values()];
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
