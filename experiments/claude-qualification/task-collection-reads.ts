// Isolated query-boundary experiment. Only the coordinator opens the generated ledger.
import { randomUUID } from "node:crypto";
import { closeSync, openSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { openDb } from "../../src/db.ts";
import { KnowledgeEnrollment } from "../../src/knowledge/enrollment.ts";
import { projectEvidence } from "../../src/knowledge/pinned-source.ts";
import { createReadMeter, DEFAULT_READ_LIMITS, TASK_LIFETIME_MS } from "../../src/knowledge/read-budget.ts";
import { createTaskReadAccounting } from "./task-read-accounting.ts";
import { createObservationWriter } from "./observation-writer.ts";

interface TaskScope {
  unit: string;
  enrollment: string;
  collection: string;
  audience: string;
  expiresAt: number;
  operations: readonly ("search" | "read" | "propose")[];
}

// Supplied by the synthetic coordinator. This fixture does not authenticate a relay.
interface Observation {
  unit: string;
  audience: string;
  workspace?: string;
}

export function createTaskCollectionFixture(initial: TaskScope, limits = DEFAULT_READ_LIMITS, generatedDirectory?: string) {
  let file = ":memory:";
  if (generatedDirectory !== undefined) {
    const root = realpathSync.native(generatedDirectory);
    if (root !== generatedDirectory || dirname(root) !== realpathSync.native(tmpdir()) || !basename(root).startsWith("ac-engine-read-"))
      throw Error("Expected generated proposal trial directory.");
    file = join(root, "proposal-fixture.sqlite");
    closeSync(openSync(file, "wx", 0o600));
  }
  const db = openDb(file);
  const enrollment = new KnowledgeEnrollment(db);
  const key = db.prepare("SELECT accounting_key FROM knowledge_read_settings WHERE singleton=1").get()?.accounting_key;
  if (!(key instanceof Uint8Array) || key.length !== 32) throw Error("Missing fixture accounting key.");
  const accounting = generatedDirectory === undefined ? createTaskReadAccounting(db, limits)
    : createReadMeter(db, "knowledge_read_debits", key, limits, Date.now, TASK_LIFETIME_MS);
  const write = createObservationWriter(db);
  const issued = new Set<string>();
  db.exec(`CREATE TABLE fixture_record_scope (
    enrollment TEXT NOT NULL, item TEXT NOT NULL, collection TEXT NOT NULL, audience TEXT NOT NULL,
    PRIMARY KEY (enrollment, item)
  )`);
  const root = db.prepare("SELECT root FROM knowledge_enrollments WHERE id=? AND withdrawn_at IS NULL");
  const visible = `FROM knowledge_revisions r JOIN fixture_record_scope s ON s.enrollment=r.enrollment AND s.item=r.item
    WHERE r.enrollment=? AND s.collection=? AND s.audience=? AND r.body IS NOT NULL AND r.digest IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM knowledge_revisions next WHERE next.enrollment=r.enrollment AND next.predecessor=r.id)`;
  const matches = db.prepare(`SELECT r.id AS revision, r.digest ${visible}
    AND instr(lower(r.body), lower(?)) > 0 ORDER BY r.rowid DESC LIMIT 10`);
  const keywordMatches = db.prepare(`SELECT r.id AS revision, r.digest,
    (SELECT count(*) FROM json_each(?) WHERE instr(lower(r.body), value)>0) AS hits
    ${visible} AND hits>0 ORDER BY hits DESC,r.rowid DESC LIMIT 10`);
  const exact = db.prepare(`SELECT r.item AS source, r.id AS revision, r.digest, r.observed_at AS observedAt, r.body AS quote
    ${visible} AND r.id=? AND r.digest=?`);

  // Coordinator-only setup. All live units use this ledger. Ending a task never makes its unit reusable.
  function authorize(scope: TaskScope) {
    if (issued.has(scope.unit)) throw Error("This task unit already received a grant.");
    issued.add(scope.unit);
    const expiresAt = Number.isFinite(scope.expiresAt) ? Math.min(scope.expiresAt, Date.now() + 8 * 60 * 60 * 1000) : 0;
    const grant = { ...scope, expiresAt, operations: new Set(scope.operations) };
    const scopeArgs = [grant.enrollment, grant.collection, grant.audience];
    let revoked = false;
    function permits(caller: Observation | null, operation: TaskScope["operations"][number]) {
      if (Date.now() >= grant.expiresAt) revoked = true;
      return !!caller && !!grant.unit && caller.unit === grant.unit && !!grant.audience && caller.audience === grant.audience &&
        !revoked && !!grant.collection && grant.operations.has(operation) && enrollment.permits(grant.enrollment);
    }
    function source(revision: string, digest: string) {
      const row = exact.get(...scopeArgs, revision, digest) as Parameters<typeof projectEvidence>[0] | undefined;
      return row ? projectEvidence(row) : null;
    }
    function disclose<T extends object | null>(
      caller: Observation | null, operation: "search" | "read", request: string, args: string[], select: () => T,
    ): T | null {
      const project = root.get(grant.enrollment)?.root;
      if (typeof project !== "string" || !permits(caller, operation)) return null;
      const result = select();
      const stillAuthorized = () => isDeepStrictEqual(result, select()) && permits(caller, operation);
      return accounting.admit({ ...grant, project }, operation, request, args, result, stillAuthorized) ? result : null;
    }
    return {
      revoke() { revoked = true; },
      search(caller: Observation | null, query: string, request: string = randomUUID(), useKeywords = false) {
        if (typeof query !== "string" || !query.trim() || query.length > 200 || query.includes("\0")) return null;
        const term = query.trim();
        const words = [...new Set(term.toLowerCase().match(/[\p{L}\p{N}]{3,}/gu))].slice(0, 12);
        return disclose(caller, "search", request, useKeywords ? ["keywords", term] : [term], () => {
          let rows = matches.all(...scopeArgs, term);
          if (useKeywords && !rows.length && words.length) rows = keywordMatches.all(JSON.stringify(words), ...scopeArgs);
          return rows.map(row => ({ revision: String(row.revision), digest: String(row.digest) }));
        });
      },
      read(caller: Observation | null, revision: string, digest: string, request: string = randomUUID()) {
        if (typeof revision !== "string" || typeof digest !== "string") return null;
        return disclose(caller, "read", request, [revision, digest], () => source(revision, digest));
      },
      propose(caller: Observation | null, input: unknown, request: string) {
        const unit = caller?.unit === grant.unit && caller.audience === grant.audience ? grant.unit : null;
        return write(unit, request, input, finding => {
          if (!permits(caller, "propose")) return null;
          const evidence = source(finding.revision, finding.digest);
          const project = root.get(grant.enrollment)?.root;
          return evidence && typeof project === "string" ? { project, evidence, enrollment: grant.enrollment, collection: grant.collection, audience: grant.audience } : null;
        });
      },
    };
  }
  return { db, authorize, ...authorize(initial) };
}
