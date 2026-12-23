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
   */
  poll(): number {
    const rows = this.db.prepare("SELECT * FROM files").all() as unknown as FileRow[];
    let changed = 0;
    const sessions = new Set<string>();
    for (const row of rows) {
      const agent = this.agents.get(row.agent);
      const st = statOrNull(row.path);
      if (!agent || !st) continue;
      if (st.size === row.size && st.mtimeMs === row.mtime) continue;
      try {
        if (this.read(agent, row, st.size, st.mtimeMs, sessions)) changed++;
      } catch (error) {
        console.error(`[engine] could not read ${row.path}:`, error);
      }
    }
    if (changed) this.emit("change");
    if (sessions.size) this.emit("sessions", [...sessions]);
    return changed;
  }

  /** Reads what is new in one file. The keys of the sessions it stored records for are added to `sessions` once committed. */
  private read(agent: Agent, row: FileRow, fileSize: number, mtime: number, sessions: Set<string>): boolean {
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
    const sink = this.sink(agent.id, seen);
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

  /** What a parser stores through. `seen` collects the key of each session it stores a record for. */
  private sink(agent: string, seen: Set<string>): Sink {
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
    const emitTurn = (mark: TurnMark) => this.emit("turn", { agent, ...mark } satisfies TurnEvent);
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
