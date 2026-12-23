// The engine: finds every agent's transcripts, reads what is new in each and
// stores it. Files are read from where the last read stopped, whole lines
// only, so a line being written is picked up on the next pass. A last line
// that is whole but has no newline yet is read as it stands.
import { EventEmitter } from "node:events";
import { closeSync, openSync, readSync } from "node:fs";
import type { Db } from "./db.ts";
import { isArchive, readText, statOrNull } from "./files.ts";
import type { Agent, Line, SessionUpdate, Sink, TurnMark, UsageEvent } from "./agents/types.ts";
import { validIntegrationId } from "./agents/types.ts";
import { ownerKey, roleText } from "./session-hierarchy.ts";

/** A turn's start or end, with the agent it belongs to ("turn" event). */
export interface TurnEvent extends TurnMark {
  agent: string;
}

/** The most of a file taken in at once. A line longer than this is skipped. */
export const CHUNK = 4 * 1024 * 1024;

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

/** The first chunk of an open file. */
function headOf(fd: number, size: number): Buffer {
  const head = Buffer.alloc(Math.min(CHUNK, size));
  return head.subarray(0, readSync(fd, head, 0, head.length, 0));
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

  constructor(db: Db, agents: Agent[]) {
    super();
    this.db = db;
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
   * Turn marks are given twice. Each is given as it is read ("turn" event), inside the transaction that stores the
   * read: what a listener writes to the ledger there is stored with the file's new offset or not at all, and a
   * listener that throws undoes the read, which is made again on the next pass. So nothing else may be done there:
   * whatever it started would go on, and be started again. The marks of one file's read are given together, in
   * order, once that read is stored ("turns" event): that is where work that outlives the call begins.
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
    if (away.length) this.noteAway(away);
    if (changed) this.emit("change");
    if (sessions.size) this.emit("sessions", [...sessions]);
    return changed;
  }

  /**
   * Files that were there and aren't: moved (Codex archives a thread's rollout), or deleted. Where the reading of
   * each stopped is kept. One that comes back is looked at then, even if nothing in it changed (see read).
   */
  private noteAway(paths: string[]) {
    try {
      this.db.exec("BEGIN");
      try {
        const note = this.db.prepare("UPDATE files SET size = ? WHERE path = ?");
        for (const path of paths) note.run(AWAY, path);
        this.db.exec("COMMIT");
      } catch (error) {
        this.db.exec("ROLLBACK");
        throw error;
      }
    } catch (error) {
      console.error("[engine] could not note the files that are gone:", error);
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
    const sink = this.sink(agent.id, seen, marks);
    const fd = text ? -1 : openSync(row.path, "r");
    let any = false;
    try {
      this.db.exec("BEGIN");
      // One line's text, given to the agent's parser when it is a whole record. A broken line is skipped.
      const take = (text: string, at: number): boolean => {
        const value = wholeRecord(text);
        if (value === undefined) return false;
        const line: Line = { path: row.path, offset: at, state };
        agent.parseLine(value, line, sink);
        any = true;
        return true;
      };
      while (offset < size) {
        const length = Math.min(CHUNK, size - offset);
        const buffer = Buffer.alloc(length);
        const got = text ? text.copy(buffer, 0, offset, offset + length) : readSync(fd, buffer, 0, length, offset);
        if (got <= 0) break;
        const end = buffer.lastIndexOf(0x0a, got - 1);
        if (end < 0) {
          // No newline in this chunk. A full chunk is part of a line longer than a chunk: it is skipped, and
          // reading goes on after it, so what follows that line is read in this same pass.
          if (length === CHUNK) {
            offset += got;
            continue;
          }
          // The file's last line, with no newline yet. If it is a whole record it is read now: its writer may
          // have stopped before the newline, and a file that no longer changes isn't read again. A record's
          // text is whole only at its last character, so a line still being written never passes for one. It
          // must begin where a line begins: the rest of a line skipped above is not a line, whatever it holds.
          // Anything else is a line being written, or one cut short: it waits for the rest.
          const before = Buffer.alloc(1);
          const begins =
            offset === 0 || ((text ? text.copy(before, 0, offset - 1, offset) : readSync(fd, before, 0, 1, offset - 1)) === 1 && before[0] === 0x0a);
          const last = begins ? buffer.toString("utf8", 0, got).trim() : "";
          if (last && take(last, offset)) offset += got;
          break;
        }
        let start = 0;
        while (start <= end) {
          const nl = buffer.indexOf(0x0a, start);
          const text = buffer.toString("utf8", start, nl).trim();
          if (text) take(text, offset + start);
          start = nl + 1;
        }
        offset += end + 1;
      }
      // Back where it was: while it was away its session's log was somewhere else, and that file is likely gone now.
      if (row.size === AWAY && this.nameLog(agent, row.path, text ? text.subarray(0, CHUNK) : headOf(fd, size), sink)) any = true;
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

  /**
   * Says again which session's log a file is, by the file's own first lines. They are given to the agent's parser
   * afresh, and only that is taken from them: everything else in them was stored when they were first read.
   */
  private nameLog(agent: Agent, path: string, head: Buffer, sink: Sink): boolean {
    let named = false;
    const only: Sink = {
      session(u) {
        if (named || !u.file) return;
        sink.session({ sessionId: u.sessionId, file: u.file });
        named = true;
      },
      event() {},
      turn() {},
    };
    const state = {};
    for (let start = 0; !named && start < head.length; ) {
      const nl = head.indexOf(0x0a, start);
      const end = nl < 0 ? head.length : nl;
      const value = wholeRecord(head.toString("utf8", start, end).trim());
      if (value !== undefined) agent.parseLine(value, { path, offset: start, state }, only);
      start = end + 1;
    }
    return named;
  }

  /**
   * What a parser stores through. `seen` collects the key of each session it stores a record for, `marks` each
   * turn mark.
   */
  private sink(agent: string, seen: Set<string>, marks: TurnEvent[]): Sink {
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
      }
      return key;
    };
    const touch = (key: string, at: number | null, u?: SessionUpdate) =>
      fields.run({ file: u?.file ?? null, cwd: u?.cwd ?? null, client: u?.client ?? null, at, key });
    const emitTurn = (mark: TurnMark) => {
      const e: TurnEvent = { agent, ...mark };
      this.emit("turn", e);
      marks.push(e);
    };
    return {
      turn: emitTurn,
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
