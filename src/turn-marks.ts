// Listens to the agents' logs for turn marks: for the turn records (src/turn-records.ts) and the file-change tracker
// (src/turn-changes.ts), and for nothing else. The engine (src/engine.ts) reads the logs for sessions and events, as it
// always has, and what messaging and the pages go by comes from there alone. Nothing here writes to those tables.
//
// Where the engine reads, its parser's turn marks are taken as they come, so a line is parsed once. The engine leaves
// some of a log unread, or reads it only once the log grows again: a line longer than a chunk, all that follows one,
// and a whole last line with no newline yet. A turn's end can stand in any of these, so the listener goes on there by
// itself, with a parser state of its own (Heard), until the engine has caught up.
import { isDeepStrictEqual } from "node:util";
import type { Agent, Sink, TurnMark } from "./agents/types.ts";
import type { Db } from "./db.ts";
import type { TurnEvent } from "./engine.ts";
import { LongLine } from "./long-line.ts";

/** The most of a file taken in at once. A line longer than this is read piece by piece (long-line.ts). */
export const CHUNK = 4 * 1024 * 1024;

/** How much of each text in such a line is kept: this part of a chunk. What the parsers look for is far shorter. */
const KEPT_OF_CHUNK = 64;

/** Two starts of one turn this close are parts of one prompt, where no name says otherwise. */
export const SAME_TURN_MS = 2000;

/** The listener's own entry in a file's stored state, beside what the agent's parser keeps there. */
const TURNS = "engine:turns";
interface Noted {
  /** A line was passed over unread: the time the log had reached by then. See passedOver. */
  passed?: { after: number | null };
  /** Until the next turn mark: there is a line before that mark which nobody read. */
  missed?: true;
  /** Where the listener is, while that isn't where the engine is. */
  heard?: Heard;
  /** The newest time in what the engine didn't read and the listener did. */
  at?: number;
}
interface Heard {
  to: number;
  /** The parser's state there, apart from the file's own. */
  state: Record<string, any>;
  /** What the engine hasn't stored of what was heard: each session's folder by then. */
  cwd: Record<string, string>;
}
/** The newest of some times, null if there is none. */
const newest = (times: Array<number | null | undefined>): number | null => {
  const known = times.filter((t) => t != null);
  return known.length ? Math.max(...known) : null;
};
const notedIn = (state: string | null | undefined): Noted => JSON.parse(state || "{}")[TURNS] ?? {};

/**
 * Whether a line of the file was passed over unread, by the state stored with the file: too long to hold, however
 * its texts are cut. What it said isn't known, and never will be. `after`: the time the log had reached with the
 * read that passed it (null if none): a turn that began by then may have ended in that line. Read again from the
 * top, the file says so again.
 */
export const passedOver = (state: string | null | undefined): { after: number | null } | undefined => notedIn(state).passed;

/** How far a file was listened to, by its row. */
export const heardTo = (row: { offset: number; state: string | null }): number => notedIn(row.state).heard?.to ?? row.offset;

/**
 * A line's text as the record it holds, when it holds one whole: what the engine gives an agent's parser. Undefined
 * for anything else (a line cut short, a line that isn't a record).
 */
export function wholeRecord(text: string): any {
  let value: any;
  try {
    value = JSON.parse(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text);
  } catch {
    return undefined;
  }
  return value && typeof value === "object" ? value : undefined;
}

/** Fills `into` from a log's text at `offset`, as far as there is any. Returns how much. */
export type ReadAt = (into: Buffer, offset: number) => number;

/** Whether a line begins at `offset`: at the log's start, or after a newline. */
export function beginsLine(read: ReadAt, offset: number): boolean {
  const byte = Buffer.alloc(1);
  return offset === 0 || (read(byte, offset - 1) === 1 && byte[0] === 0x0a);
}

/**
 * Reads one line of any length from its start at `offset`, a chunk at a time. `end` is where the next line begins,
 * or undefined when the line has no newline by `size`. `whole`: it is a whole record by its brackets. `record`: its
 * text with long texts cut, unless it is too long even so.
 */
export function readLongLine(read: ReadAt, offset: number, size: number, chunk = CHUNK): { end?: number; whole: boolean; record?: string } {
  const line = new LongLine(chunk, Math.ceil(chunk / KEPT_OF_CHUNK));
  const buffer = Buffer.alloc(Math.min(chunk, size - offset));
  for (let at = offset; at < size; ) {
    const got = read(buffer.subarray(0, Math.min(chunk, size - at)), at);
    if (got <= 0) break;
    const end = line.take(buffer.subarray(0, got));
    if (end >= 0) return { end: at + end, whole: line.whole, record: line.record };
    at += got;
  }
  return { whole: line.whole, record: line.record };
}

/** One read of one file, as the engine makes it. */
export interface FileRead {
  db: Db;
  agent: Agent;
  path: string;
  /** The file's stored state, which the engine's parser goes on with. The listener's entry in it is kept up here. */
  state: Record<string, any>;
  /** Where the engine begins, and where the log's text ends now. */
  offset: number;
  size: number;
  readAt: ReadAt;
  chunk: number;
}

export class Listener {
  /** The turn marks of this read, in the log's order. */
  readonly marks: TurnEvent[] = [];
  private read: FileRead;
  private noted: Noted;
  /** Set while the listener is somewhere else than the engine: the engine's marks are then not listened to. */
  private apart: boolean;
  /** The file is read, or listened to, from its beginning. */
  private top: boolean;
  /** Each session named in this read, and whether this file is its own log. */
  private named = new Map<string, boolean>();

  constructor(read: FileRead) {
    this.read = read;
    this.noted = read.state[TURNS] ?? {};
    if (this.noted.heard && this.noted.heard.to > read.size) delete this.noted.heard; // the file was written again, shorter
    this.apart = this.noted.heard !== undefined;
    this.top = (this.noted.heard?.to ?? read.offset) === 0;
    // The engine stands inside a line: before there was a listener it skipped the beginning of one longer than a chunk.
    // Nobody has read what that line said.
    if (!this.apart && !beginsLine(read.readAt, read.offset)) this.pass();
  }

  private key = (sessionId: string) => `${this.read.agent.id}:${sessionId}`;

  /** The engine's sink, with the listener beside it: what is stored is stored by `sink` alone. */
  beside(sink: Sink): Sink {
    return {
      turn: (mark) => {
        if (!this.apart) this.take(mark);
      },
      session: (u) => {
        this.meet(u.sessionId, u.file !== undefined);
        sink.session(u);
      },
      event: (e, merge) => {
        this.meet(e.sessionId);
        sink.event(e, merge);
      },
    };
  }

  /** The file has a line of the session. `own`: the line says that this file is its log. */
  private meet(sessionId: string, own = false) {
    const key = this.key(sessionId);
    this.named.set(key, own || this.named.get(key) === true);
  }

  /** A turn mark. `cwd`: the session's folder by then, where the ledger may not have it yet. */
  private take(mark: TurnMark, cwd?: string) {
    const { db, agent, path } = this.read;
    this.meet(mark.sessionId);
    cwd ??= (db.prepare("SELECT cwd FROM sessions WHERE key = ?").get(this.key(mark.sessionId)) as { cwd: string | null } | undefined)?.cwd ?? undefined;
    const { missed } = this.noted;
    delete this.noted.missed;
    this.marks.push({ agent: agent.id, ...mark, cwd: cwd ?? null, path, ...(missed && { missed }) });
  }

  /**
   * Marks that stand in this file before the start of the session's last turn, which was read in another file already:
   * they are from before that turn, whatever they are and whatever their times say. Those after it can be from before
   * whatever was concluded about that turn in the meantime. And in a file without that start, or before it, an end is of
   * the turn that began last in this file.
   */
  private past() {
    const last = this.read.db.prepare(
      `SELECT m.at, m.turn_id AS turn, (SELECT last_start FROM session_files WHERE session = ?1 AND path = ?2 AND start_read = 1) IS m.id AS here,
         (SELECT last_start FROM session_files WHERE session = ?1 AND path = ?2) IS m.id AS known
       FROM turn_marks m WHERE m.id = (SELECT MAX(last_start) FROM session_files WHERE session = ?1)`,
    );
    for (const sessionId of new Set(this.marks.map((m) => m.sessionId))) {
      const start = last.get(this.key(sessionId), this.read.path) as
        | { at: number | null; turn: string | number | null; here: number; known: number }
        | undefined;
      if (!start || (start.here && !this.top)) continue;
      const until = this.marks.findIndex((m) => m.sessionId === sessionId && m.phase === "start" && m.at === start.at && (m.turn ?? null) === start.turn);
      if (until < 0 && start.known) continue;
      // (Those of its starts that are written again there begin nothing. Only from the top is it known which that are: of
      // a file read further, one that was read before may be the old line itself.)
      const read = this.read.db.prepare("SELECT 1 FROM turn_marks WHERE session = ? AND phase = 'start' AND at IS ? AND turn_id IS ?");
      const starts: TurnEvent[] = [];
      let after: NonNullable<TurnEvent["after"]> = [];
      for (const m of this.marks.slice(0, until < 0 ? undefined : until)) {
        if (m.sessionId !== sessionId) continue;
        if (until >= 0) m.past = true;
        if (after.length) m.after = after;
        if (m.phase === "end") {
          // Whose end it is can't be told after a line that nobody read.
          const its = after.length > 0 && !m.missed ? starts.at(-1) : undefined;
          if (its?.at !== undefined && m.at !== undefined && m.at >= its.at && (m.turn === undefined || m.turn === its.turn))
            its.ends ??= { at: m.at, ended: m.ended ?? "unknown" };
          after = [];
        } else if (!this.top && read.get(this.key(sessionId), m.at ?? null, m.turn ?? null)) after = [];
        else if (!starts.some((x) => x.at === m.at && x.turn === m.turn)) {
          // The turn before it was over by now, unless this is a later part of the same prompt.
          const last = starts.at(-1);
          const part = after.length > 0 && last?.turn === m.turn && Math.abs((m.at ?? 0) - (last?.at ?? 0)) < SAME_TURN_MS;
          if (m.at !== undefined && !part) for (const s of starts) s.until ??= m.at;
          starts.push(m);
          after = [{ at: m.at, turn: m.turn, ...(m.missed && { missed: true as const }) }, ...after];
        }
      }
      if (until >= 0 && start.at !== null) for (const s of starts) s.until ??= start.at;
      if (until < 0) continue;
      delete this.marks[until].missed; // that line, too, is from before it
      if (!start.known) for (const m of this.marks.slice(until + 1)) if (m.sessionId === sessionId) m.late = true;
    }
  }

  /** A line was passed over that nobody has read. */
  private pass() {
    const { db, path } = this.read;
    const before = db.prepare("SELECT session FROM session_files WHERE path = ?").all(path) as Array<{ session: string }>;
    const reached = db.prepare("SELECT updated_at AS at FROM sessions WHERE key = ?");
    const times = [...before.map((f) => f.session), ...this.named.keys()].map((key) => (reached.get(key) as { at: number | null } | undefined)?.at);
    this.noted.passed = { after: newest([...times, this.noted.at]) };
    this.noted.missed = true;
  }

  /** The engine reads no further in order from `offset` on: the listener goes on there by itself. */
  leave(offset: number) {
    if (this.noted.heard) return;
    this.noted.heard = { to: offset, state: structuredClone(this.parser()), cwd: {} };
    this.apart = true;
  }

  /** What the engine's parser keeps in the file's state, without the listener's entry. */
  private parser(): Record<string, any> {
    const { [TURNS]: _, ...parser } = this.read.state;
    return parser;
  }

  /**
   * Called once the engine has read what it reads, up to `offset`: listens to the rest of the log, and notes where the
   * listener is and whose log the file is. In the read's own transaction, like all the engine stores of it.
   */
  finish(offset: number) {
    const { size, state } = this.read;
    if (offset < size) this.leave(offset);
    const { heard } = this.noted;
    if (heard) {
      this.listen(heard);
      if (heard.to < size) for (const mark of this.marks) mark.cut = true;
      // Together again once the engine is here too, and its parser knows no less than the listener's.
      if (heard.to === offset && isDeepStrictEqual(heard.state, this.parser())) delete this.noted.heard;
    }
    if (Object.keys(this.noted).length) state[TURNS] = this.noted;
    else delete state[TURNS];
    this.past();
    this.file();
  }

  /** Goes on from where the listener is to the end of the log, for turn marks alone. */
  private listen(heard: Heard) {
    const { agent, path, size, readAt, chunk } = this.read;
    const only: Sink = {
      session: (u) => {
        this.meet(u.sessionId, u.file !== undefined);
        if (u.cwd) heard.cwd[u.sessionId] = u.cwd;
        if (u.at !== undefined) this.noted.at = Math.max(this.noted.at ?? u.at, u.at);
      },
      event() {},
      turn: (mark) => this.take(mark, heard.cwd[mark.sessionId]),
    };
    // One line's text, given to the agent's parser when it is a whole record. A broken line is skipped.
    const take = (text: string, at: number): boolean => {
      const value = wholeRecord(text);
      if (value === undefined) return false;
      try {
        agent.parseLine(value, { path, offset: at, state: heard.state }, only);
      } catch {
        this.pass(); // the engine doesn't read this line, or will by itself: nothing here may stop its reading
      }
      return true;
    };
    while (heard.to < size) {
      const length = Math.min(chunk, size - heard.to);
      const buffer = Buffer.alloc(length);
      const got = readAt(buffer, heard.to);
      if (got <= 0) return;
      const end = buffer.lastIndexOf(0x0a, got - 1);
      if (end < 0) {
        // No newline in this chunk. A record must begin where a line begins: the rest of a line isn't one, whatever
        // it holds.
        const begins = beginsLine(readAt, heard.to);
        // A full chunk is of a line longer than a chunk. That line is read piece by piece. One its writer hasn't
        // finished is waited for, like any other: nothing of it is taken before it is whole.
        if (length === chunk) {
          const long = readLongLine(readAt, heard.to, size, chunk);
          const record = begins && long.whole;
          const taken = record && long.record !== undefined && take(long.record, heard.to);
          // Too long however its texts are cut, or the rest of a line whose beginning nobody read.
          if (begins ? record && long.record === undefined : long.end !== undefined) this.pass();
          else if (long.end === undefined && !taken) return;
          heard.to = long.end ?? size;
          continue;
        }
        // The file's last line, with no newline yet. If it is a whole record it is taken now: its writer may have
        // stopped before the newline, and a file that no longer changes isn't read again. A record's text is whole
        // only at its last character, so a line still being written never passes for one. Anything else is a line
        // being written, or one cut short: it waits for the rest.
        const last = begins ? buffer.toString("utf8", 0, got).trim() : "";
        if (last && take(last, heard.to)) heard.to += got;
        return;
      }
      for (let start = 0; start <= end; ) {
        const nl = buffer.indexOf(0x0a, start);
        const text = buffer.toString("utf8", start, nl).trim();
        // (The rest of a line that was taken as whole, and went on: nobody has read what it says.)
        if (text && !take(text, heard.to + start) && start === 0 && !beginsLine(readAt, heard.to)) this.pass();
        start = nl + 1;
      }
      heard.to += end + 1;
    }
  }

  /** Notes which sessions the file has lines of, and whose own log it is. What was known of that stays. */
  private file() {
    const { db, path } = this.read;
    const known = db.prepare("SELECT own FROM session_files WHERE session = ? AND path = ?");
    const note = db.prepare(
      "INSERT INTO session_files (session, path, own, before_at) VALUES (?, ?, ?, ?) ON CONFLICT(session, path) DO UPDATE SET own = excluded.own",
    );
    // Before there was this note, lines of it were passed over that may have told of turns.
    const unknown = known.get("", path) !== undefined;
    // It was read before this was noted (migration 39): for most clients only the log's first lines say whose it is.
    const unsaid = db.prepare("SELECT 1 FROM session_files WHERE path = ? AND own IS NULL LIMIT 1").get(path) !== undefined;
    for (const [key, own] of this.named) {
      const row = known.get(key, path) as { own: number | null } | undefined;
      const its = own || (row?.own ?? (unsaid && this.headed(key) ? 1 : 0)) === 1;
      if (!row || row.own !== Number(its)) note.run(key, path, its ? 1 : 0, unknown ? 0 : null);
    }
  }

  /** Whether the file is the session's log by its own first lines. They are given to the agent's parser afresh. */
  private headed(key: string): boolean {
    const { agent, path, size, readAt, chunk } = this.read;
    let whose: string | undefined;
    const only: Sink = {
      session: (u) => {
        if (u.file !== undefined) whose ??= this.key(u.sessionId);
      },
      event() {},
      turn() {},
    };
    const state = {};
    const take = (text: string, offset: number) => {
      const value = wholeRecord(text.trim());
      if (value !== undefined) agent.parseLine(value, { path, offset, state }, only);
    };
    const buffer = Buffer.alloc(Math.min(chunk, size));
    for (let offset = 0; whose === undefined && offset < size; ) {
      const got = readAt(buffer.subarray(0, Math.min(chunk, size - offset)), offset);
      if (got <= 0) break;
      const last = buffer.lastIndexOf(0x0a, got - 1);
      if (last < 0) {
        const line = readLongLine(readAt, offset, size, chunk);
        if (line.record !== undefined) take(line.record, offset);
        offset = line.end ?? size;
        continue;
      }
      for (let start = 0; whose === undefined && start <= last; ) {
        const end = buffer.indexOf(0x0a, start);
        take(buffer.toString("utf8", start, end), offset + start);
        start = end + 1;
      }
      offset += last + 1;
    }
    return whose === key;
  }
}
