// The qualification fixture retains its original in-memory budget lifetime and separate debit table.
import { randomBytes } from "node:crypto";
import type { Db } from "../../src/db.ts";
import { createReadMeter, DEFAULT_READ_LIMITS, type ReadLimits } from "../../src/knowledge/read-budget.ts";

export function createTaskReadAccounting(db: Db, limits: ReadLimits = DEFAULT_READ_LIMITS, clock = Date.now) {
  if (!db.prepare("PRAGMA database_list").all().some(row => row.name === "main" && row.file === "")) throw Error("Expected in-memory fixture.");
  db.exec(`CREATE TABLE fixture_task_debits (
    unit TEXT NOT NULL, request TEXT NOT NULL, project TEXT NOT NULL, fingerprint TEXT NOT NULL,
    at INTEGER NOT NULL, items INTEGER NOT NULL, bytes INTEGER NOT NULL, PRIMARY KEY(unit, request)
  );
  CREATE INDEX fixture_task_debits_project ON fixture_task_debits(project)`);
  return createReadMeter(db, "fixture_task_debits", randomBytes(32), limits, clock, Number.MAX_SAFE_INTEGER);
}
