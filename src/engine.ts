// The engine: finds every agent's transcripts, reads what is new in each and
// stores it. Files are read from where the last read stopped, whole lines
// only, so a line being written is picked up on the next pass. A document
// agent (`document: true`) is one JSON file, rewritten whole. Turn marks are
// taken from the same reading, and listened for beyond it (turn-marks.ts).
import { EventEmitter } from "node:events";
import { closeSync, openSync, readSync } from "node:fs";
import { basename } from "node:path";
import type { Db } from "./db.ts";
import { anothersFile, isArchive, readText, statOrNull } from "./files.ts";
import type { Agent, DocumentBinding, Line, SessionUpdate, Sink, TurnMark, UsageEvent } from "./agents/types.ts";
import { validIntegrationId } from "./agents/types.ts";
import { ownerKey, roleText } from "./session-hierarchy.ts";
import { noteAccess } from "./session-access.ts";
import { CHUNK, Listener } from "./turn-marks.ts";

/** A turn's start or end as the engine gives it ("turn" and "turns" events). */
export interface TurnEvent extends TurnMark {
  agent: string;
  /**
   * The folder the session was in when this mark was read, by the log up to the mark; null when none is known. A
   * session's folder changes, also within one read, so it goes with the mark: by the time the mark is used, the
   * session may be somewhere else. The engine always gives it.
   */
  cwd?: string | null;
  /** The file it stands in. The engine always gives it. */
  path?: string;
  /** The start of the session's last turn stands after it in this file, and was read before, in another: it is older. */
  past?: true;
  /**
   * The turn that was open in this file when the mark was written: its start there, and before it any that may be an
   * earlier part of the same prompt. An end has it only if it can be that turn's. The file's own order says it, kept
   * from read to read: however the reads of a file are split, it is the same.
   */
  after?: Array<Pick<TurnMark, "at" | "turn"> & { missed?: true }>;
  /** Of a start: the end of its turn in this file, where that was read with it. */
  ends?: { at: number; ended: NonNullable<TurnMark["ended"]> | null };
  /** This file had the same mark before: it is written again there. */
  again?: true;
  /** It stands after that start, in a file that wasn't known to be read as far as that before now, or was gone for a time. */
  late?: true;
  /** A line between the mark before and this one was passed over unread (passedOver): it may have been a mark. */
  missed?: true;
  /** The log went on with the beginning of a line when this was read: what it says was already being written. */
  cut?: true;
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
  /** Whether this engine reads the logs of an agent by that name. */
  reads(agent: string): boolean {
    return this.agents.has(agent);
  }

  private agents: Map<string, Agent>;
  private db: Db;
  private chunk: number;
  private readonly documentKeys = new Map<string, string[]>();
  /** The files whose last read failed. */
  private readonly failed = new Set<string>();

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
    // A complete document is the current record. Re-read it after a restart so a
    // later parser can clear a field the stored row still holds.
    const documents = [...this.agents.values()].filter((agent) => agent.document).map((agent) => agent.id);
    if (documents.length) {
      const filter = `agent IN (${documents.map(() => "?").join(",")})`;
      this.db.prepare(`UPDATE files SET mtime = 0 WHERE ${filter}`).run(...documents);
      // Collect earlier spellings once so a first import doesn't scan every session for each document.
      const keys = this.db.prepare(`SELECT key FROM sessions WHERE ${filter} ORDER BY rowid`).all(...documents);
      for (const row of keys) {
        const key = String(row.key);
        const group = key.toLowerCase();
        const spellings = this.documentKeys.get(group) ?? [];
        spellings.push(key);
        this.documentKeys.set(group, spellings);
      }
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
   * Of these sessions, by key, the ones with no log that is yet to be found, as their clients' folders are at this very
   * instant: the folders are listed now, and every file there that can hold a line of such a session was read, and said
   * whose lines it holds. Whether it grew since isn't asked here (TurnRecords.readNow does). A file that was never tried
   * can be of any session of its client, whatever its name. One that can't be read, or says nothing of whose it is, holds
   * back every session but where its name says that it is another's: it may stay like that. And a session isn't in the
   * answer when a folder of its client's can't be listed. Synchronous. Nothing is registered or read here: that is for
   * the next `discover` and `poll`.
   */
  allFound(sessions: readonly string[]): string[] {
    const ids = Map.groupBy(sessions, (session) => session.slice(0, session.indexOf(":")));
    return [...ids].flatMap(([id, keys]) => {
      const agent = this.agents.get(id);
      if (!agent) return keys;
      const own = new Set(keys.map((key) => key.slice(id.length + 1)));
      try {
        const rows = this.db.prepare("SELECT path, mtime, path IN (SELECT path FROM session_files WHERE session <> '') AS said FROM files WHERE agent = ?");
        const files = new Map(rows.all(id).map((row) => [String(row.path), row]));
        const unknown = (path: string) => {
          const file = files.get(path);
          if (!file || (file.mtime === 0 && !this.failed.has(path))) return true;
          return !file.said && !anothersFile(basename(path), own);
        };
        return agent.discover(own).some(unknown) ? [] : keys;
      } catch {
        return [];
      }
    });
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
   * it. The files whose reads were stored are named at the end ("files" event).
   */
  poll(): number {
    const rows = this.db.prepare("SELECT * FROM files").all() as unknown as FileRow[];
    let changed = 0;
    const sessions = new Set<string>();
    const files: string[] = [];
    for (const row of rows) {
      const agent = this.agents.get(row.agent);
      const st = statOrNull(row.path);
      if (!agent) continue;
      if (agent.watchOnly?.(row.path)) {
        // A separate reader owns the contents. A disappearing transcript clears the open view too.
        const size = st?.size ?? 0;
        const mtime = st?.mtimeMs ?? 0;
        if (size !== row.size || mtime !== row.mtime) {
          this.db.prepare("UPDATE files SET size = ?, mtime = ? WHERE path = ?").run(size, mtime, row.path);
          changed++;
        }
        continue;
      }
      if (!st) continue;
      if (st.size === row.size && st.mtimeMs === row.mtime) continue;
      try {
        const marks: TurnEvent[] = [];
        if (this.read(agent, row, st.size, st.mtimeMs, sessions, marks)) changed++;
        this.failed.delete(row.path);
        files.push(row.path);
        if (marks.length) this.emit("turns", marks);
      } catch (error) {
        this.failed.add(row.path);
        console.error(`[engine] could not read ${row.path}:`, error);
      }
    }
    if (changed) this.emit("change");
    if (sessions.size) this.emit("sessions", [...sessions]);
    if (files.length) this.emit("files", files);
    return changed;
  }

  /**
   * Reads what is new in one file. The keys of the sessions it stored records for are added to `sessions` once
   * committed, and so are its turn marks to `marks`.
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
    if (size < offset && !agent.document) {
      offset = 0;
      state = {};
    }
    // Re-read the whole document, retaining the parser's identity evidence even on truncation.
    if (agent.document) offset = 0;
    const seen = new Set<string>();
    const fd = text ? -1 : openSync(row.path, "r");
    let any = false;
    try {
      this.db.exec("BEGIN");
      const readAt = (into: Buffer, at: number) => (text ? text.copy(into, 0, at, at + into.length) : readSync(fd, into, 0, into.length, at));
      const listener = new Listener({ db: this.db, agent, path: row.path, state, offset, size, mtime, readAt, chunk: this.chunk });
      const sink = listener.beside(this.sink(agent.id, seen));
      if (agent.document) {
        any = this.readDocument(agent, row.path, size, state, sink, readAt);
        // A write still in progress is left unread, so the next pass tries again.
        if (!any) {
          this.db.exec("ROLLBACK");
          return false;
        }
        offset = size;
      } else
        while (offset < size) {
          const length = Math.min(this.chunk, size - offset);
          const buffer = Buffer.alloc(length);
          const got = text ? text.copy(buffer, 0, offset, offset + length) : readSync(fd, buffer, 0, length, offset);
          const end = got > 0 ? buffer.lastIndexOf(0x0a, got - 1) : -1;
          if (end < 0) {
            // No whole line in this chunk. A line longer than a chunk is skipped.
            if (length === this.chunk) {
              listener.leave(offset);
              offset += got;
            }
            break;
          }
          let start = 0;
          while (start <= end) {
            const nl = buffer.indexOf(0x0a, start);
            let text = buffer.toString("utf8", start, nl).trim();
            if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
            if (text) {
              let value: any;
              try {
                value = JSON.parse(text);
              } catch {
                value = undefined; // a broken line: skip it
              }
              if (value && typeof value === "object") {
                const line: Line = { path: row.path, offset: offset + start, state };
                agent.parseLine(value, line, sink);
                any = true;
              }
            }
            start = nl + 1;
          }
          offset += end + 1;
        }
      listener.finish(offset);
      for (const mark of listener.marks) this.emit("turn", mark);
      this.db
        .prepare("UPDATE files SET offset = ?, size = ?, mtime = ?, state = ? WHERE path = ?")
        .run(offset, fileSize, mtime, JSON.stringify(state), row.path);
      this.db.exec("COMMIT");
      for (const key of seen) sessions.add(key);
      marks.push(...listener.marks);
    } catch (error) {
      // After some failures, such as a full disk, SQLite has rolled back already.
      if (this.db.isTransaction) this.db.exec("ROLLBACK");
      throw error;
    } finally {
      if (fd >= 0) closeSync(fd);
    }
    return any;
  }

  /** One JSON document, with or without a trailing newline. A write still in progress is left for the next pass. */
  private readDocument(
    agent: Agent,
    path: string,
    size: number,
    state: Record<string, any>,
    sink: Sink,
    readAt: (into: Buffer, at: number) => number,
  ): boolean {
    if (size <= 0 || size > this.chunk) return false;
    const buffer = Buffer.alloc(size);
    if (readAt(buffer, 0) !== size) return false;
    let text = buffer.toString("utf8");
    if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
    let value: any;
    try {
      value = JSON.parse(text);
    } catch {
      return false;
    }
    if (!value || typeof value !== "object") return false;
    const priorDocuments = (id: string) => {
      const key = agent.id + ":" + id;
      const lookup = this.db.prepare(`SELECT s.session_id, s.cwd, f.state FROM sessions s
        LEFT JOIN files f ON f.path = s.file AND f.agent = s.agent WHERE s.agent = ? AND s.key = ?`);
      return (this.documentKeys.get(key.toLowerCase()) ?? [key]).flatMap((k) => lookup.all(agent.id, k)) as unknown as DocumentBinding[];
    };
    agent.parseLine(value, { path, offset: 0, state, priorDocuments }, sink);
    return true;
  }

  /** What a parser stores through. `seen` collects the key of each session it stores a record for. */
  private sink(agent: string, seen: Set<string>): Sink {
    const db = this.db;
    const ensure = db.prepare("INSERT OR IGNORE INTO sessions (key, agent, session_id) VALUES (?, ?, ?)");
    const fields = db.prepare(`
      UPDATE sessions SET
        file = COALESCE($file, file),
        cwd = CASE WHEN $clearCwd = 1 THEN NULL ELSE COALESCE($cwd, cwd) END,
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
      fields.run({
        file: u?.file ?? null,
        cwd: typeof u?.cwd === "string" ? u.cwd : null,
        clearCwd: u?.cwd === null ? 1 : 0,
        client: u?.client ?? null,
        at,
        key,
      });
    return {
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
        // The most a turn of the session was ever given (src/session-access.ts): once it could write, it stays so.
        if (u.access === "read-only" || u.access === "write") noteAccess(db, key, u.access);
      },
      event(e: UsageEvent, merge) {
        const key = keyOf(e.sessionId);
        touch(key, e.at);
        (merge === "max" ? maxEvent : replaceEvent).run(e.key, key, agent, e.model, e.at, e.input, e.output, e.reasoning, e.cacheRead, e.cacheWrite);
      },
    };
  }
}
