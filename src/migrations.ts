// The ledger's schema versions (docs/stage-7-design.md §7.9). The tables that
// existed before versioning (files, sessions, events, turn_changes) are made
// by openDb itself and count as version 1; every later change is one entry
// here, applied once, in order, inside a transaction, and recorded in
// `PRAGMA user_version`. A database from a newer Agent Connector (a higher
// version than this list knows) is refused rather than written to.
import type { Db } from "./db.ts";

export interface Migration {
  version: number;
  description: string;
  up(db: Db): void;
}

export const MIGRATIONS: Migration[] = [
  {
    version: 2,
    description: "Agent messages journal (Stage 7)",
    up(db) {
      db.exec(`
        CREATE TABLE agent_messages (
          id TEXT PRIMARY KEY,
          schema TEXT NOT NULL,
          exchange_id TEXT NOT NULL,
          idempotency_key TEXT NOT NULL,
          grant_session TEXT NOT NULL,
          from_principal TEXT NOT NULL,
          from_agent TEXT,
          from_session TEXT,
          to_agent TEXT NOT NULL,
          to_session TEXT NOT NULL,
          text TEXT,
          reply_to TEXT,
          resend_of TEXT,
          require_reply INTEGER NOT NULL DEFAULT 0,
          state TEXT NOT NULL,
          reason TEXT,
          receipt TEXT,
          expires_at INTEGER,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL,
          UNIQUE (grant_session, idempotency_key)
        );
        CREATE INDEX agent_messages_state ON agent_messages(state);
        CREATE INDEX agent_messages_to ON agent_messages(to_agent, to_session);
      `);
    },
  },
  {
    version: 3,
    description: "Agent access, projects, directions and pair approvals (Stage 7, milestone 2)",
    up(db) {
      db.exec(`
        -- The user's revocations of a session's or an integration's access: kept until the user restores it,
        -- across grant expiry, engine restarts and rebinding.
        CREATE TABLE agent_access_revocations (
          subject TEXT PRIMARY KEY,              -- "session:<agent>:<id>" or "integration:<id>"
          revoked_at INTEGER NOT NULL,
          reason TEXT
        );
        -- Folders the user registered as projects; root is the canonical path (§7.3), display as entered.
        CREATE TABLE agent_project_folders (
          root TEXT PRIMARY KEY,
          display TEXT NOT NULL,
          created_at INTEGER NOT NULL
        );
        -- A direction lets sessions in from_project start messages to sessions in to_project.
        CREATE TABLE agent_project_directions (
          from_project TEXT NOT NULL,
          to_project TEXT NOT NULL,
          replies INTEGER NOT NULL DEFAULT 1,
          created_at INTEGER NOT NULL,
          PRIMARY KEY (from_project, to_project)
        );
        -- An unordered pair of sessions ("<agent>:<id>"), stored with session_a < session_b.
        CREATE TABLE agent_pair_approvals (
          session_a TEXT NOT NULL,
          session_b TEXT NOT NULL,
          created_at INTEGER NOT NULL,
          PRIMARY KEY (session_a, session_b),
          CHECK (session_a < session_b)
        );
      `);
    },
  },
];

/** The version this Agent Connector writes. */
export const SCHEMA_VERSION = Math.max(1, ...MIGRATIONS.map((m) => m.version));

/** Applies the migrations a database hasn't had yet; returns the versions applied. */
export function migrate(db: Db, migrations: Migration[] = MIGRATIONS): number[] {
  const current = Number((db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version) || 1;
  const latest = Math.max(1, ...migrations.map((m) => m.version));
  if (current > latest) throw new Error(`The ledger is schema version ${current}, newer than this Agent Connector (${latest}). Update Agent Connector.`);
  const applied: number[] = [];
  for (const m of [...migrations].sort((a, b) => a.version - b.version)) {
    if (m.version <= current) continue;
    db.exec("BEGIN IMMEDIATE");
    try {
      m.up(db);
      db.exec(`PRAGMA user_version = ${m.version}`);
      db.exec("COMMIT");
      applied.push(m.version);
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }
  return applied;
}
