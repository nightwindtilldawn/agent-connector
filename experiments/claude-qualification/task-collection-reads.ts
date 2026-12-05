// Isolated query-boundary experiment. Only the coordinator holds the in-memory DB.
import { openDb } from "../../src/db.ts";
import { KnowledgeEnrollment } from "../../src/knowledge/enrollment.ts";
import { projectEvidence } from "../../src/knowledge/pinned-source.ts";

interface TaskScope {
  unit: string;
  enrollment: string;
  collection: string;
  audience: string;
  expiresAt: number;
  operations: readonly ("search" | "read")[];
}

// Supplied by the synthetic coordinator. This fixture does not authenticate a relay.
interface Observation {
  unit: string;
  audience: string;
  workspace?: string;
}

export function createTaskCollectionFixture(scope: TaskScope) {
  const expiresAt = Number.isFinite(scope.expiresAt) ? Math.min(scope.expiresAt, Date.now() + 8 * 60 * 60 * 1000) : 0;
  const grant = { ...scope, expiresAt, operations: new Set(scope.operations) };
  const db = openDb(":memory:");
  const enrollment = new KnowledgeEnrollment(db);
  db.exec(`CREATE TABLE fixture_record_scope (
    enrollment TEXT NOT NULL, item TEXT NOT NULL, collection TEXT NOT NULL, audience TEXT NOT NULL,
    PRIMARY KEY (enrollment, item)
  )`);
  let revoked = false;
  function permits(caller: Observation | null, operation: "search" | "read") {
    if (Date.now() >= grant.expiresAt) revoked = true;
    return !!caller && !!grant.unit && caller.unit === grant.unit && !!grant.audience && caller.audience === grant.audience &&
      !revoked && !!grant.collection && grant.operations.has(operation) && enrollment.permits(grant.enrollment);
  }

  const visible = `FROM knowledge_revisions r JOIN fixture_record_scope s ON s.enrollment=r.enrollment AND s.item=r.item
    WHERE r.enrollment=? AND s.collection=? AND s.audience=? AND r.body IS NOT NULL AND r.digest IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM knowledge_revisions next WHERE next.enrollment=r.enrollment AND next.predecessor=r.id)`;
  const scopeArgs = [grant.enrollment, grant.collection, grant.audience];
  const matches = db.prepare(`SELECT r.id AS revision, r.digest ${visible}
    AND instr(lower(r.body), lower(?)) > 0 ORDER BY r.rowid DESC LIMIT 10`);
  const exact = db.prepare(`SELECT r.item AS source, r.id AS revision, r.digest, r.observed_at AS observedAt, r.body AS quote
    ${visible} AND r.id=? AND r.digest=?`);
  return {
    db,
    revoke() { revoked = true; },
    search(caller: Observation | null, query: string) {
      if (typeof query !== "string" || !query.trim() || query.length > 200 || query.includes("\0") || !permits(caller, "search")) return null;
      const rows = matches.all(...scopeArgs, query.trim());
      return permits(caller, "search") ? rows.map(row => ({ revision: String(row.revision), digest: String(row.digest) })) : null;
    },
    read(caller: Observation | null, revision: string, digest: string) {
      if (typeof revision !== "string" || typeof digest !== "string" || !permits(caller, "read")) return null;
      const row = exact.get(...scopeArgs, revision, digest) as Parameters<typeof projectEvidence>[0] | undefined;
      return row && permits(caller, "read") ? projectEvidence(row) : null;
    },
  };
}
