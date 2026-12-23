// The ledger: which files were read how far, the sessions they belong to and
// every metered model call. Node's built-in SQLite, so nothing to compile.
import { DatabaseSync } from "node:sqlite";
import { migrate, type Migration } from "./migrations.ts";
import { existsSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";

export type Db = DatabaseSync;

/** The write-ahead log's size: checkpointed once it holds this much, then cut back to it. */
const JOURNAL_LIMIT = 1024 * 1024;
/** SQLite's page size (its default); the automatic checkpoint counts pages. */
const PAGE_SIZE = 4096;
/** What each turn changed is kept this long; its conversation and tokens stay. */
export const TURN_CHANGES_KEEP_MS = 30 * 24 * 60 * 60 * 1000;

/** Called under the engine directory lock, before openDb can migrate a working ledger. */
export function needsBillingUpgrade(file: string): boolean {
  if (!existsSync(file)) return false;
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    const version = Number(db.prepare("PRAGMA user_version").get()?.user_version);
    if (version >= 23) return false;
    if (db.prepare("SELECT 1 FROM sqlite_schema WHERE name IN ('billing_policy','billing_tasks')").get()) {
      throw new Error("Incompatible experimental billing ledger. Keep it separate and restore the working ledger before upgrading.");
    }
    return version > 0 || !!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table'").get();
  } finally {
    db.close();
  }
}

/** Opens the ledger and applies the migrations it hasn't had. `migrations` is for a test that needs an earlier ledger. */
export function openDb(file: string, migrations?: Migration[]): Db {
  if (file !== ":memory:") mkdirSync(dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec(`
    PRAGMA journal_mode = WAL;
    -- Checkpoint at about 1 MB instead of SQLite's 1,000 pages (about 4 MB), and cut the log back to
    -- 1 MB when it restarts. Both are needed: the size limit alone leaves the log at 2-4 MB.
    PRAGMA wal_autocheckpoint = ${JOURNAL_LIMIT / PAGE_SIZE};
    PRAGMA journal_size_limit = ${JOURNAL_LIMIT};
    -- A replacing write's implicit deletes fire delete triggers, so storage guards (migration 18) can't be bypassed
    -- with INSERT OR REPLACE. No trigger here modifies its own table, so nothing recurses.
    PRAGMA recursive_triggers = ON;
    CREATE TABLE IF NOT EXISTS files (
      path    TEXT PRIMARY KEY,
      agent   TEXT NOT NULL,
      offset  INTEGER NOT NULL DEFAULT 0,
      size    INTEGER NOT NULL DEFAULT 0,
      mtime   REAL NOT NULL DEFAULT 0,
      state   TEXT NOT NULL DEFAULT '{}'
    );
    CREATE TABLE IF NOT EXISTS sessions (
      key         TEXT PRIMARY KEY,          -- agent:sessionId
      agent       TEXT NOT NULL,
      session_id  TEXT NOT NULL,
      file        TEXT,                      -- the main transcript
      cwd         TEXT,
      title       TEXT,
      title_rank  INTEGER NOT NULL DEFAULT 99, -- lower wins: 0 named, 1 generated, 2 first prompt
      client      TEXT,
      started_at  INTEGER,
      updated_at  INTEGER
    );
    CREATE TABLE IF NOT EXISTS events (
      key          TEXT PRIMARY KEY,         -- one per model call, so a re-read counts it once
      session      TEXT NOT NULL,
      agent        TEXT NOT NULL,
      model        TEXT NOT NULL,
      at           INTEGER NOT NULL,         -- ms since epoch
      input        INTEGER NOT NULL,         -- uncached input
      output       INTEGER NOT NULL,         -- includes reasoning
      reasoning    INTEGER NOT NULL,
      cache_read   INTEGER NOT NULL,
      cache_write  INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS events_session ON events(session);
    CREATE INDEX IF NOT EXISTS events_at ON events(at);
    -- What each tracked turn changed in its workspace: snapshots before and after, compared.
    CREATE TABLE IF NOT EXISTS turn_changes (
      id        INTEGER PRIMARY KEY AUTOINCREMENT,
      session   TEXT NOT NULL,              -- agent:sessionId
      turn_at   INTEGER NOT NULL,           -- the turn's start, from the log
      end_at    INTEGER NOT NULL,
      status    TEXT NOT NULL,              -- complete | partial | shared
      note      TEXT,
      files     TEXT NOT NULL               -- JSON: [{ path, old, status, added, removed, binary, attributed, patch }]
    );
    CREATE INDEX IF NOT EXISTS turn_changes_session ON turn_changes(session);
  `);
  migrate(db, migrations); // later schema changes, in order (src/migrations.ts)
  return db;
}

/**
 * Claims on the tasks of runs that haven't ended (docs/team.md), as `c`, with their task as `t`. Turning Team off ends
 * a project's runs, so where it is off there are none.
 */
const RUN_CLAIMS = `work_claims c JOIN team_run_tasks rt ON rt.task = c.task JOIN team_runs r ON r.id = rt.run AND r.state <> 'ended'
  JOIN work_tasks t ON t.id = rt.task`;
/** Whether a session's record of the time from `from` to `to` overlaps a claim on a run's task that isn't finished. */
const heldForRun = (table: string, from: string, to: string) => `EXISTS (SELECT 1 FROM ${RUN_CLAIMS}
  WHERE c.session = ${table}.session AND json_extract(t.body, '$.status') NOT IN ('done', 'cancelled')
    AND c.acquired_at <= ${table}.${to} AND (c.ended_at IS NULL OR c.ended_at >= ${table}.${from}))`;

/**
 * The ledger's upkeep, at start and once a day: drops what turns changed
 * longer ago than TURN_CHANGES_KEEP_MS, and the turn records of that age (only
 * Agent Connector's own records: the conversation is the agent's, and the
 * tokens are kept), then writes the
 * write-ahead log into the database and empties it. Freed pages are reused by
 * new rows; the file itself doesn't shrink.
 *
 * What a session changed while it held a task of a run is kept until that task
 * is finished, however old: the task is completed by what those records say.
 */
export function tidyLedger(db: Db, now = Date.now()): { removed: number; turns: number; logPages: number } {
  const removed = Number(
    db.prepare(`DELETE FROM turn_changes WHERE end_at < ? AND NOT ${heldForRun("turn_changes", "turn_at", "end_at")}`).run(now - TURN_CHANGES_KEEP_MS).changes,
  );
  // Turn records go with them, by their end. One still open is left to src/turn-records.ts, which drops it only
  // once its log is read to its end: at startup this runs before the logs are read, and an end may be waiting there.
  const turns = Number(
    db.prepare(`DELETE FROM turn_records WHERE ended_at < ? AND NOT ${heldForRun("turn_records", "started_at", "ended_at")}`).run(now - TURN_CHANGES_KEEP_MS)
      .changes,
  );
  // Marks kept because their record couldn't be written go too, a session's together and only once its newest is
  // that old: an older one may begin a turn that a newer one ends inside the time records are kept. Those of a session
  // that held a task of a run that hasn't ended stay: they are turns nobody has read yet, and dropping them would leave
  // its log looking read to its end.
  db.prepare(
    `DELETE FROM turn_marks_kept WHERE session IN (SELECT session FROM turn_marks_kept GROUP BY session HAVING MAX(at) < ?)
       AND session NOT IN (SELECT c.session FROM ${RUN_CLAIMS})`,
  ).run(now - TURN_CHANGES_KEEP_MS);
  const r = db.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get() as { busy: number; log: number } | undefined;
  return { removed, turns, logPages: r?.busy ? -1 : (r?.log ?? 0) };
}
