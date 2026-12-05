// Synthetic coordinator fixture. The entire ledger lives in memory. No production route imports this module.
import { randomUUID } from "node:crypto";
import { openDb } from "../../src/db.ts";
import { type PinnedReadGrant, PinnedSourceReads } from "../../src/knowledge/pinned-source.ts";
import { AuditLog } from "../../src/messaging/audit.ts";

interface Finding {
  kind: "observation";
  requestId: string;
  revision: string;
  digest: string;
  start: number;
  end: number;
}

const uuid = (v: unknown): v is string => typeof v === "string" && /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(v);
function isFinding(input: unknown): input is Finding {
  if (!input || typeof input !== "object" || Array.isArray(input)) return false;
  const f = input as Record<string, unknown>;
  return Object.keys(f).sort().join(",") === "digest,end,kind,requestId,revision,start" && f.kind === "observation" &&
    uuid(f.requestId) && uuid(f.revision) && typeof f.digest === "string" && /^[a-f0-9]{64}$/.test(f.digest) &&
    typeof f.start === "number" && Number.isSafeInteger(f.start) && f.start >= 0 &&
    typeof f.end === "number" && Number.isSafeInteger(f.end) && f.end > f.start && f.end - f.start <= 256;
}

/** Fixture capacities count committed proposals per unit and per registered project for the lifetime of this experiment. */
export function createProposalFixture() {
  const db = openDb(":memory:");
  db.exec(`CREATE TABLE fixture_candidates (
    id TEXT PRIMARY KEY, unit TEXT NOT NULL, request TEXT NOT NULL, project TEXT NOT NULL, enrollment TEXT NOT NULL,
    audience TEXT NOT NULL, revision TEXT NOT NULL, digest TEXT NOT NULL, start INTEGER NOT NULL, end INTEGER NOT NULL,
    UNIQUE(unit, request)
  )`);
  const pins = new PinnedSourceReads(db);
  const audit = new AuditLog(db);
  const grants = new Map<string, PinnedReadGrant & { operation: "read" | "propose" }>();
  type Context = Parameters<typeof pins.read>[1];
  return {
    db,
    grants, // trusted fixture setup only; operation arguments cannot supply a grant, subject or project
    propose(context: Context, input: unknown): { id: string; status: "candidate" } | null {
      if (!context || !uuid(context.unit) || !uuid(context.audience) || !isFinding(input)) return null;
      db.exec("BEGIN IMMEDIATE");
      try {
        const grant = grants.get(context.unit);
        if (grant?.operation !== "propose" || grant.digest !== input.digest) return null;
        const source = pins.read(grant, context, input.revision);
        if (!source) return null;
        // Half-open Unicode code point offsets into this exact approved revision; no caller-provided text.
        const chars = Array.from(source.quote);
        if (input.end > chars.length || !chars.slice(input.start, input.end).join("").trim()) return null;
        const old = db.prepare("SELECT * FROM fixture_candidates WHERE unit=? AND request=?").get(context.unit, input.requestId);
        let id: string;
        if (old) {
          if (old.enrollment !== grant.enrollment || old.audience !== grant.audience || old.revision !== input.revision ||
              old.digest !== input.digest || old.start !== input.start || old.end !== input.end) return null;
          id = String(old.id);
        } else {
          // The read just checked the canonical registration and enrollment inside the same SQLite transaction.
          const project = db.prepare("SELECT root FROM knowledge_enrollments WHERE id=?").get(grant.enrollment)?.root;
          if (typeof project !== "string") return null;
          const unitUsage = db.prepare("SELECT count(*) AS n FROM fixture_candidates WHERE unit=?").get(context.unit);
          const projectUsage = db.prepare("SELECT count(*) AS n FROM fixture_candidates WHERE project=?").get(project);
          if (Number(unitUsage?.n) >= 2 || Number(projectUsage?.n) >= 3) return null;
          id = randomUUID();
          db.prepare(`INSERT INTO fixture_candidates(id,unit,request,project,enrollment,audience,revision,digest,start,end)
            VALUES(?,?,?,?,?,?,?,?,?,?)`).run(id, context.unit, input.requestId, project, grant.enrollment, grant.audience,
              input.revision, input.digest, input.start, input.end);
          audit.record({ kind: "system", component: "synthetic-proposal-fixture" }, "propose", id, "candidate", context.unit);
        }
        if (Date.now() >= grant.expiresAt) return null;
        db.exec("COMMIT");
        return { id, status: "candidate" };
      } finally {
        if (db.isTransaction) db.exec("ROLLBACK");
      }
    },
  };
}
