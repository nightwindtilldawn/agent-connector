// The engine: finds every agent's transcripts, reads what is new in each and
// stores it. Files are read from where the last read stopped, whole lines
// only, so a line being written is picked up on the next pass. A last line
// that is whole but has no newline yet is read as it stands. A line too long
// to hold is read with its long texts cut short (long-line.ts); one that is
// too long even so is passed over, and the file's row says that it was.
import { EventEmitter } from "node:events";
import { closeSync, openSync, readSync } from "node:fs";
import type { Db } from "./db.ts";
import { isArchive, readText, statOrNull } from "./files.ts";
import { LongLine } from "./long-line.ts";
import type { Agent, Line, SessionUpdate, Sink, TurnMark, UsageEvent } from "./agents/types.ts";
import { validIntegrationId } from "./agents/types.ts";
import { ownerKey, roleText } from "./session-hierarchy.ts";

/** A turn's start or end as the engine gives it ("turn" and "turns" events). */
export interface TurnEvent extends TurnMark {
  agent: string;
  /**
   * The folder the session was in when this mark was read, by the log up to the mark; null when none is known. A
   * session's folder changes, also within one read, so it goes with the mark: by the time the mark is used, the
   * session may be somewhere else. The engine always gives it.
   */
  cwd?: string | null;
  /** The session's log was read past this line before, in the file it was in then: one that was copied, or moved. */
  again?: true;
  /** A line between the mark before and this one was passed over unread (passedOver): it may have been a mark. */
  missed?: true;
  /** The log went on with the beginning of a line when this was read: what it says was already being written. */
  cut?: true;
}

/** The most of a file taken in at once. A line longer than this is read piece by piece (long-line.ts). */
export const CHUNK = 4 * 1024 * 1024;

/** How much of each text in such a line is kept: this part of a chunk. What the parsers look for is far shorter. */
const KEPT_OF_CHUNK = 64;

/** The engine's own entry in a file's stored state, beside what the agent's parser keeps there: see passedOver. */
const PASSED_OVER = "engine:passed-over";
/** Beside it, until the next turn mark: there is a line before that mark which nobody read. */
const MISSED = "engine:missed";

/**
 * Whether a line of the file was passed over unread, by the state stored with the file: too long to hold, however
 * its texts are cut. What it said isn't known, and never will be. `after`: the time the log had reached with the
 * read that passed it (null if none): a turn that began by then may have ended in that line. Read again from the
 * top, the file says so again.
 */
export function passedOver(state: string | null | undefined): { after: number | null } | undefined {
  const at = JSON.parse(state || "{}")[PASSED_OVER];
  return at === undefined ? undefined : { after: at };
}

/** Stored as the size of a file that was read and is no longer where it was, so that it is looked at if it comes back. */
const AWAY = -1;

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
type ReadAt = (into: Buffer, offset: number) => number;
const readerOf = (text: Buffer | undefined, fd: number): ReadAt =>
  text ? (into, offset) => text.copy(into, 0, offset, offset + into.length) : (into, offset) => readSync(fd, into, 0, into.length, offset);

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

interface FileRow {
  path: string;
  agent: string;
  offset: number;
  size: number;
  mtime: number;
  state: string;
}

export class Engine extends EventEmitter {
  private agents: Map<string, Agent>;
  private db: Db;
  private chunk: number;

  constructor(db: Db, agents: Agent[], chunk = CHUNK) {
    super();
    this.db = db;
    this.chunk = chunk;
    this.agents = new Map();
    for (const agent of agents) {
      if (!validIntegrationId(agent.id)) throw new Error("Invalid agent id.");
      if (this.agents.has(agent.id)) throw new Error(`Agent ${agent.id} is registered twice.`);
      this.agents.set(agent.id, agent);
    }
  }

  agent(id: string) {
    return this.agents.get(id);
  }

  /** Registers files that appeared since the last search. */
  discover(): number {
    const insert = this.db.prepare("INSERT OR IGNORE INTO files (path, agent) VALUES (?, ?)");
    let added = 0;
    for (const agent of this.agents.values()) {
      for (const path of agent.discover()) added += Number(insert.run(path, agent.id).changes);
    }
    return added;
  }

  /**
   * Reads every file that grew. Returns how many files changed. The sessions whose records were stored in this pass
   * are then named once, by key ("sessions" event): whatever times the records carry, they were read now.
   *
   * Turn marks are given twice, in the log's order: that is the order they happened in, whatever their times say. (A
   * computer's clock can be set back.) Each mark of a file's read is given by itself ("turn" event) at the end of
   * that read, inside the transaction that stores it: what a listener writes to the ledger there is stored with the
   * file's new offset or not at all, and a listener that throws undoes the read, which is made again on the next
   * pass. So nothing else may be done there: whatever it started would go on, and be started again. The same marks
   * are given together once that read is stored ("turns" event): that is where work that outlives the call begins.
   * By then the whole read has been stored, so what a mark needs of its own moment (the session's folder) goes with
   * it.
   */
  poll(): number {
    const rows = this.db.prepare("SELECT * FROM files").all() as unknown as FileRow[];
    let changed = 0;
    const sessions = new Set<string>();
    const away: string[] = [];
    for (const row of rows) {
      const agent = this.agents.get(row.agent);
      if (!agent) continue;
      const st = statOrNull(row.path);
      if (!st) {
        if (row.size !== AWAY) away.push(row.path);
        continue;
      }
      if (st.size === row.size && st.mtimeMs === row.mtime) continue;
      const marks: TurnEvent[] = [];
      try {
        if (this.read(agent, row, st.size, st.mtimeMs, sessions, marks)) changed++;
        if (marks.length) this.emit("turns", marks);
      } catch (error) {
        console.error(`[engine] could not read ${row.path}:`, error);
      }
    }
    if (away.length)
      for (const session of this.noteAway(away)) {
        sessions.add(session);
        changed++;
      }
    if (changed) this.emit("change");
    if (sessions.size) this.emit("sessions", [...sessions]);
    return changed;
  }

  /**
   * Files that were there and aren't: moved (Codex archives a thread's rollout), or deleted. Where the reading of
   * each stopped is kept. One that comes back is looked at then, even if nothing in it changed (see read).
   *
   * A session whose log is among them, and still is after everything else was read, may have another copy that
   * nothing more is written to: then that copy is its log. Returns the sessions that were given one.
   */
  private noteAway(paths: string[]): string[] {
    try {
      const found: string[] = [];
      this.db.exec("BEGIN");
      try {
        const note = this.db.prepare("UPDATE files SET size = ? WHERE path = ?");
        for (const path of paths) note.run(AWAY, path);
        const of = this.db.prepare("SELECT key, agent, session_id AS id FROM sessions WHERE file = ?");
        const give = this.db.prepare("UPDATE sessions SET file = ? WHERE key = ?");
        for (const path of paths)
          for (const s of of.all(path) as Array<{ key: string; agent: string; id: string }>) {
            const other = this.logOf(s.agent, s.id);
            if (!other) continue;
            give.run(other, s.key);
            found.push(s.key);
          }
        this.db.exec("COMMIT");
        return found;
      } catch (error) {
        this.db.exec("ROLLBACK");
        throw error;
      }
    } catch (error) {
      console.error("[engine] could not note the files that are gone:", error);
      return [];
    }
  }

  /**
   * Reads what is new in one file. The keys of the sessions it stored records for are added to `sessions` once
   * committed; the turn marks it read are added to `marks`, which count only if this returns.
   */
  private read(agent: Agent, row: FileRow, fileSize: number, mtime: number, sessions: Set<string>, marks: TurnEvent[]): boolean {
    let offset = row.offset;
    let state: Record<string, any> = JSON.parse(row.state || "{}");
    // A compressed log (.jsonl.zstd) is read as its text: offsets count
    // decoded bytes, so a log reads the same compressed or not.
    const text = isArchive(row.path) ? readText(row.path) : undefined;
    const size = text ? text.length : fileSize;
    // A file that shrank was rewritten: read it again from the start. Keys are
    // per call, so calls already stored are not counted twice.
    if (size < offset) {
      offset = 0;
      state = {};
    }
    const seen = new Set<string>();
    /** Where the line being read begins, and what was read before of each session it is about, in another file. */
    let here = 0;
    const before = new Map<string, { offset: number; at: number | null } | undefined>();
    const sink = this.sink(agent.id, seen, marks, {
      meet: (key) => before.set(key, this.readElsewhere(key, row.path)),
      again: (key, at) => {
        const was = before.get(key);
        return was !== undefined && here < was.offset && (at === undefined || (was.at !== null && at <= was.at));
      },
      missed: () => {
        const missed = state[MISSED] === true;
        delete state[MISSED];
        return missed;
      },
    });
    /** A line said whose log this is, or could have. */
    let told = false;
    const { session } = sink;
    sink.session = (u) => {
      told = true;
      session(u);
    };
    const fd = text ? -1 : openSync(row.path, "r");
    const readAt = readerOf(text, fd);
    let any = false;
    /** A line was passed over in this read. */
    let passed = false;
    try {
      this.db.exec("BEGIN");
      // One line's text, given to the agent's parser when it is a whole record. A broken line is skipped.
      const take = (text: string, at: number): boolean => {
        const value = wholeRecord(text);
        if (value === undefined) return false;
        here = at;
        const line: Line = { path: row.path, offset: at, state };
        agent.parseLine(value, line, sink);
        any = true;
        return true;
      };
      const beginsLine = (at: number) => {
        const byte = Buffer.alloc(1);
        return at === 0 || (readAt(byte, at - 1) === 1 && byte[0] === 0x0a);
      };
      while (offset < size) {
        const length = Math.min(this.chunk, size - offset);
        const buffer = Buffer.alloc(length);
        const got = readAt(buffer, offset);
        if (got <= 0) break;
        const end = buffer.lastIndexOf(0x0a, got - 1);
        if (end < 0) {
          // No newline in this chunk. A record must begin where a line begins: the rest of a line isn't one,
          // whatever it holds.
          const begins = beginsLine(offset);
          // A full chunk is of a line longer than a chunk. That line is read piece by piece, and reading goes on
          // after it, so what follows is read in this same pass. One its writer hasn't finished is waited for,
          // like any other: nothing of it is taken before it is whole.
          if (length === this.chunk) {
            const long = readLongLine(readAt, offset, size, this.chunk);
            const record = begins && long.whole;
            const taken = record && long.record !== undefined && take(long.record, offset);
            // Too long however its texts are cut, or the rest of a line whose beginning an older engine skipped.
            if (begins ? record && long.record === undefined : long.end !== undefined) passed = state[MISSED] = true;
            else if (long.end === undefined && !taken) break;
            offset = long.end ?? size;
            continue;
          }
          // The file's last line, with no newline yet. If it is a whole record it is read now: its writer may
          // have stopped before the newline, and a file that no longer changes isn't read again. A record's
          // text is whole only at its last character, so a line still being written never passes for one.
          // Anything else is a line being written, or one cut short: it waits for the rest.
          const last = begins ? buffer.toString("utf8", 0, got).trim() : "";
          if (last && take(last, offset)) offset += got;
          break;
        }
        let start = 0;
        while (start <= end) {
          const nl = buffer.indexOf(0x0a, start);
          const text = buffer.toString("utf8", start, nl).trim();
          // (The rest of a line whose beginning an older engine skipped: nobody has read what that line said.)
          if (text && !take(text, offset + start) && start === 0 && !beginsLine(offset)) passed = state[MISSED] = true;
          start = nl + 1;
        }
        offset += end + 1;
      }
      // Back where it was: while it was away its session's log was somewhere else, and that file is likely gone now.
      // Or nothing in what was read named the session (a line passed over, one with no time), which may have another
      // copy of its log: this is the one that grows.
      if (row.size === AWAY || ((any || passed) && !told)) {
        const named = this.named(agent, row.path, readAt, size);
        if (named) {
          sink.session(named);
          any = true;
        }
      }
      if (passed) state[PASSED_OVER] = this.reached(row.path);
      if (offset < size) for (const mark of marks) mark.cut = true;
      for (const mark of marks) this.emit("turn", mark);
      this.db
        .prepare("UPDATE files SET offset = ?, size = ?, mtime = ?, state = ? WHERE path = ?")
        .run(offset, fileSize, mtime, JSON.stringify(state), row.path);
      this.db.exec("COMMIT");
      for (const key of seen) sessions.add(key);
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    } finally {
      if (fd >= 0) closeSync(fd);
    }
    return any;
  }

  /** How far the session's log was read, and the time it had reached, in the file it is known by: when that isn't `path`. */
  private readElsewhere(key: string, path: string) {
    return this.db
      .prepare("SELECT f.offset, s.updated_at AS at FROM sessions s JOIN files f ON f.path = s.file WHERE s.key = ? AND f.path <> ?")
      .get(key, path) as { offset: number; at: number | null } | undefined;
  }

  /** The newest time the log has given, in this read or before it: what its session was last seen at. */
  private reached(path: string): number | null {
    return (this.db.prepare("SELECT MAX(updated_at) AS at FROM sessions WHERE file = ?").get(path) as { at: number | null }).at;
  }

  /**
   * Which session's log a file is, by the file's own first lines. They are given to the agent's parser afresh, and
   * only that is taken from them: everything else in them was stored when they were first read.
   */
  private named(agent: Agent, path: string, readAt: ReadAt, size: number): { sessionId: string; file: string } | undefined {
    let named: { sessionId: string; file: string } | undefined;
    const only: Sink = {
      session(u) {
        if (u.file) named ??= { sessionId: u.sessionId, file: u.file };
      },
      event() {},
      turn() {},
    };
    const state = {};
    const take = (text: string, offset: number) => {
      const value = wholeRecord(text.trim());
      if (value !== undefined) agent.parseLine(value, { path, offset, state }, only);
    };
    const buffer = Buffer.alloc(Math.min(this.chunk, size));
    for (let offset = 0; !named && offset < size; ) {
      const got = readAt(buffer.subarray(0, Math.min(this.chunk, size - offset)), offset);
      if (got <= 0) break;
      const last = buffer.lastIndexOf(0x0a, got - 1);
      if (last < 0) {
        const line = readLongLine(readAt, offset, size, this.chunk);
        if (line.record !== undefined) take(line.record, offset);
        offset = line.end ?? size;
        continue;
      }
      for (let start = 0; !named && start <= last; ) {
        const end = buffer.indexOf(0x0a, start);
        take(buffer.toString("utf8", start, end), offset + start);
        start = end + 1;
      }
      offset += last + 1;
    }
    return named;
  }

  /**
   * Another file that is this session's log, by its own first lines: the one written to last. Every client puts the
   * session's id in its log's path, so only those files are opened.
   */
  private logOf(agentId: string, sessionId: string): string | undefined {
    const agent = this.agents.get(agentId);
    if (!agent) return undefined;
    const paths = this.db
      .prepare("SELECT path FROM files WHERE agent = ? AND size <> ? AND instr(path, ?) > 0 ORDER BY mtime DESC")
      .all(agentId, AWAY, sessionId) as Array<{ path: string }>;
    for (const { path } of paths) {
      try {
        const size = statOrNull(path)?.size;
        if (size === undefined) continue;
        const text = isArchive(path) ? readText(path) : undefined;
        const fd = text ? -1 : openSync(path, "r");
        try {
          if (this.named(agent, path, readerOf(text, fd), text ? text.length : size)?.sessionId === sessionId) return path;
        } finally {
          if (fd >= 0) closeSync(fd);
        }
      } catch {
        // It can't be read now: it isn't known to be the session's.
      }
    }
    return undefined;
  }

  /**
   * What a parser stores through. `seen` collects the key of each session it stores a record for, `marks` each
   * turn mark, with the folder its session is in by then. `meet` is called with each session before anything is
   * stored of it; `again` says whether the line being read had been read before, and `missed`, once, whether one was
   * passed over since the mark before.
   */
  private sink(
    agent: string,
    seen: Set<string>,
    marks: TurnEvent[],
    { meet, again, missed }: { meet(key: string): void; again(key: string, at: number | undefined): boolean; missed(): boolean },
  ): Sink {
    const db = this.db;
    const ensure = db.prepare("INSERT OR IGNORE INTO sessions (key, agent, session_id) VALUES (?, ?, ?)");
    const fields = db.prepare(`
      UPDATE sessions SET
        file = COALESCE($file, file),
        cwd = COALESCE($cwd, cwd),
        client = COALESCE($client, client),
        started_at = CASE WHEN $at IS NULL THEN started_at ELSE MIN(COALESCE(started_at, $at), $at) END,
        updated_at = CASE WHEN $at IS NULL THEN updated_at ELSE MAX(COALESCE(updated_at, $at), $at) END
      WHERE key = $key`);
    // Names and generated titles follow their latest value; a first prompt never replaces a title.
    const title = db.prepare(`
      UPDATE sessions SET title = $text, title_rank = $rank
      WHERE key = $key AND (title_rank > $rank OR (title_rank = $rank AND $rank < 2))`);
    // An owner, once known, stays; an unknown one ('') can still be learned.
    const parent = db.prepare("UPDATE sessions SET parent = $parent WHERE key = $key AND (parent IS NULL OR parent = '')");
    const classified = db.prepare("UPDATE sessions SET classified = 1 WHERE key = $key AND classified = 0");
    const role = db.prepare("UPDATE sessions SET role_task = COALESCE($task, role_task), role_nickname = COALESCE($nickname, role_nickname) WHERE key = $key");
    const maxEvent = db.prepare(`
      INSERT INTO events (key, session, agent, model, at, input, output, reasoning, cache_read, cache_write)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(key) DO UPDATE SET
        model = CASE WHEN excluded.model <> 'Unknown' THEN excluded.model ELSE model END,
        at = MAX(at, excluded.at),
        input = MAX(input, excluded.input),
        output = MAX(output, excluded.output),
        reasoning = MAX(reasoning, excluded.reasoning),
        cache_read = MAX(cache_read, excluded.cache_read),
        cache_write = MAX(cache_write, excluded.cache_write)`);
    const replaceEvent = db.prepare(`
      INSERT OR REPLACE INTO events (key, session, agent, model, at, input, output, reasoning, cache_read, cache_write)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
    const keyOf = (id: string) => {
      const key = `${agent}:${id}`;
      if (!seen.has(key)) {
        ensure.run(key, agent, id);
        seen.add(key);
        meet(key);
      }
      return key;
    };
    const touch = (key: string, at: number | null, u?: SessionUpdate) =>
      fields.run({ file: u?.file ?? null, cwd: u?.cwd ?? null, client: u?.client ?? null, at, key });
    const folder = db.prepare("SELECT cwd FROM sessions WHERE key = ?");
    return {
      turn(mark: TurnMark) {
        const key = keyOf(mark.sessionId); // also for a mark with no time, whose line stores nothing else
        const cwd = (folder.get(key) as { cwd: string | null } | undefined)?.cwd ?? null;
        marks.push({ agent, ...mark, cwd, ...(again(key, mark.at) && { again: true as const }), ...(missed() && { missed: true as const }) });
      },
      session(u: SessionUpdate) {
        const key = keyOf(u.sessionId);
        touch(key, u.at ?? null, u);
        if (u.title) title.run({ text: u.title.text, rank: u.title.rank, key });
        const owner = ownerKey({ agent, sessionId: u.sessionId }, u.parent);
        if (owner !== undefined) parent.run({ parent: owner, key });
        if (u.parent !== undefined) classified.run({ key });
        const task = roleText(u.role?.task);
        const nickname = roleText(u.role?.nickname);
        if (task || nickname) role.run({ task: task ?? null, nickname: nickname ?? null, key });
      },
      event(e: UsageEvent, merge) {
        const key = keyOf(e.sessionId);
        touch(key, e.at);
        (merge === "max" ? maxEvent : replaceEvent).run(e.key, key, agent, e.model, e.at, e.input, e.output, e.reasoning, e.cacheRead, e.cacheWrite);
      },
    };
  }
}
