// What a session's turns could do to its folder, where its own log says (docs/team-headless-runs.md): read-only, or
// write for anything more. Kept as the most the session was ever given, so it only ever goes from read-only to write.
// A record for the owner's page. It is never a permission, and nothing decides by it.
import type { Db } from "./db.ts";

export type SessionAccess = "read-only" | "write";

/**
 * Migration 51. A table of its own: the sessions table is as it was.
 *
 * `unknown` is for a session the ledger had before this record began. Its earlier turns were read already and are not
 * read again, so what they could do isn't known: it may have written. Such a session is never read as one that could
 * only read, whatever its later turns say, and becomes `write` the first time a turn of it can write.
 */
export function sessionAccessSchema(db: Db) {
  db.exec(`
    CREATE TABLE session_access (
      session TEXT PRIMARY KEY, access TEXT NOT NULL CHECK (access IN ('read-only', 'write', 'unknown'))
    ) WITHOUT ROWID;
    CREATE TRIGGER session_access_widens BEFORE UPDATE ON session_access
      WHEN NEW.session IS NOT OLD.session OR (OLD.access = 'write' AND NEW.access <> 'write') OR (OLD.access = 'unknown' AND NEW.access = 'read-only')
      BEGIN SELECT RAISE(ABORT, 'What a session could do is kept as the most it was given.'); END;
    -- No other way round it: a record is never taken away, and none is written over one that says more. The second
    -- also stops INSERT OR REPLACE, which removes the row it replaces without asking the first.
    CREATE TRIGGER session_access_stays BEFORE DELETE ON session_access
      BEGIN SELECT RAISE(ABORT, 'What a session could do is kept as the most it was given.'); END;
    CREATE TRIGGER session_access_once BEFORE INSERT ON session_access
      WHEN EXISTS (SELECT 1 FROM session_access WHERE session = NEW.session)
      BEGIN SELECT RAISE(ABORT, 'What a session could do is kept as the most it was given.'); END;
    INSERT INTO session_access(session, access) SELECT key, 'unknown' FROM sessions;
  `);
}

const kept = new WeakSet<Db>();
/** Whether this ledger keeps it: one opened at an earlier version than it came with records none. */
function keeps(db: Db): boolean {
  if (kept.has(db)) return true;
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'session_access'").get()) return false;
  kept.add(db);
  return true;
}

/** Records what a turn of the session could do. Once it could write, it stays so. */
export function noteAccess(db: Db, session: string, access: SessionAccess): void {
  if (!keeps(db)) return;
  // A first record is inserted, and one that says less is widened. Nothing else is written: the table refuses an
  // insert over a record, a delete, and any update that would say less.
  const now = db.prepare("SELECT access FROM session_access WHERE session = ?").get(session) as { access: SessionAccess | "unknown" } | undefined;
  if (!now) db.prepare("INSERT INTO session_access(session, access) VALUES (?, ?)").run(session, access);
  // One whose earlier turns aren't known stays so while its turns can only read: it is never taken for a review.
  else if (now.access !== "write" && access === "write") db.prepare("UPDATE session_access SET access = 'write' WHERE session = ?").run(session);
}
