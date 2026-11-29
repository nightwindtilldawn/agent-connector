// The ledger: which files were read how far, the sessions they belong to and
// every metered model call. Node's built-in SQLite, so nothing to compile.
import { DatabaseSync } from "node:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";

export type Db = DatabaseSync;

export function openDb(file: string): Db {
  if (file !== ":memory:") mkdirSync(dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec(`
    PRAGMA journal_mode = WAL;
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
  return db;
}
