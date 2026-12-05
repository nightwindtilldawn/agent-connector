import { createHmac, randomBytes } from "node:crypto";
import type { Db } from "../../src/db.ts";
import { AuditLog } from "../../src/messaging/audit.ts";

interface Capacity { callsPerMinute: number; items: number; bytes: number }
interface Limits { unit: Capacity; project: Capacity }
interface ReadScope { unit: string; enrollment: string; collection: string; audience: string; project: string }
const uuid = (s: string) => /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(s);

// Synthetic fixture values. Item and byte allowances last for the ledger lifetime; call rate rolls every minute.
const defaults: Limits = {
  unit: { callsPerMinute: 60, items: 200, bytes: 1_000_000 },
  project: { callsPerMinute: 180, items: 600, bytes: 3_000_000 },
};

/** Construct once per disposable ledger. All sessions, workers, enrollments and handles on it share accounting. */
export function createTaskReadAccounting(db: Db, limits: Limits = defaults, clock = Date.now) {
  const policy = structuredClone(limits);
  for (const cap of [policy.unit, policy.project]) {
    if (![cap.callsPerMinute, cap.items, cap.bytes].every(n => Number.isSafeInteger(n) && n >= 0)) throw Error("Invalid fixture read capacity.");
  }
  if (!db.prepare("PRAGMA database_list").all().some(row => row.name === "main" && row.file === "")) throw Error("Expected in-memory fixture.");
  db.exec(`CREATE TABLE fixture_task_debits (
    unit TEXT NOT NULL, request TEXT NOT NULL, project TEXT NOT NULL, fingerprint TEXT NOT NULL,
    at INTEGER NOT NULL, items INTEGER NOT NULL, bytes INTEGER NOT NULL, PRIMARY KEY(unit, request)
  );
  CREATE INDEX fixture_task_debits_project ON fixture_task_debits(project)`);
  const key = randomBytes(32);
  const opaque = (value: string) => createHmac("sha256", key).update(value).digest("hex");
  const audit = new AuditLog(db);
  const usage = (field: "unit" | "project") => db.prepare(`SELECT count(*) FILTER (WHERE at > ?) AS calls,
    coalesce(sum(items),0) AS items, coalesce(sum(bytes),0) AS bytes FROM fixture_task_debits WHERE ${field}=?`);
  const unitUsage = usage("unit");
  const projectUsage = usage("project");
  return {
    // The caller already resolved the live scope and recomputed the authorized result. Never replay cached data.
    admit(scope: ReadScope, operation: "read" | "search", requestId: string, args: readonly string[], result: object | null, stillAuthorized?: () => boolean): boolean {
      if (![scope.unit, scope.enrollment, scope.collection, scope.audience, requestId].every(uuid) || !scope.project ||
          (operation !== "read" && operation !== "search") || (operation === "search") !== Array.isArray(result)) return false;
      const payload = JSON.stringify(result);
      const bytes = Buffer.byteLength(payload, "utf8");
      const items = Array.isArray(result) ? result.length : result === null ? 0 : 1;
      const project = opaque(JSON.stringify(["project", scope.project]));
      const fingerprint = opaque(JSON.stringify(["request", project, scope.enrollment, scope.collection, scope.audience, operation, args, payload]));
      db.exec("BEGIN IMMEDIATE");
      try {
        const now = clock();
        const prior = db.prepare("SELECT fingerprint FROM fixture_task_debits WHERE unit=? AND request=?").get(scope.unit, requestId);
        let outcome: "admitted" | "replayed" | "conflict" | "limited";
        if (prior) {
          outcome = prior.fingerprint === fingerprint ? "replayed" : "conflict";
        } else {
          const fits = (used: Record<string, unknown>, cap: Capacity) =>
            Number(used.calls) < cap.callsPerMinute && items <= cap.items - Number(used.items) && bytes <= cap.bytes - Number(used.bytes);
          const since = now - 60_000;
          if (fits(unitUsage.get(since, scope.unit)!, policy.unit) && fits(projectUsage.get(since, project)!, policy.project)) {
            db.prepare("INSERT INTO fixture_task_debits(unit,request,project,fingerprint,at,items,bytes) VALUES(?,?,?,?,?,?,?)")
              .run(scope.unit, requestId, project, fingerprint, now, items, bytes);
            outcome = "admitted";
          } else outcome = "limited";
        }
        const actor = { kind: "system", component: "synthetic-task-read" } as const;
        audit.record(actor, operation, scope.unit, outcome, null, now);
        if ((outcome === "admitted" || outcome === "replayed") && stillAuthorized && !stillAuthorized()) {
          db.exec("ROLLBACK");
          audit.record(actor, operation, scope.unit, "unavailable", null, now);
          return false;
        }
        db.exec("COMMIT");
        return outcome === "admitted" || outcome === "replayed";
      } finally {
        if (db.isTransaction) db.exec("ROLLBACK");
      }
    },
  };
}
