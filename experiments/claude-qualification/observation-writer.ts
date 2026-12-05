import { createHmac, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { ProjectEvidence } from "../../src/api-types.ts";
import type { Db } from "../../src/db.ts";
import { AuditLog } from "../../src/messaging/audit.ts";

interface Observation {
  kind: "observation";
  revision: string;
  digest: string;
  start: number;
  end: number;
}

interface AuthorizedSource {
  evidence: ProjectEvidence;
  project: string;
  enrollment: string;
  collection: string | null;
  audience: string;
}

const uuid = (v: unknown): v is string => typeof v === "string" && /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(v);
function isObservation(input: unknown): input is Observation {
  if (!input || typeof input !== "object" || Array.isArray(input)) return false;
  const f = input as Record<string, unknown>;
  return Object.keys(f).sort().join(",") === "digest,end,kind,revision,start" && f.kind === "observation" &&
    uuid(f.revision) && typeof f.digest === "string" && /^[a-f0-9]{64}$/.test(f.digest) &&
    typeof f.start === "number" && Number.isSafeInteger(f.start) && f.start >= 0 &&
    typeof f.end === "number" && Number.isSafeInteger(f.end) && f.end > f.start && f.end - f.start <= 256;
}

/** Disposable ledger shared by every grant in a fixture. Source authority is supplied by the admitting experiment. */
export function createObservationWriter(db: Db) {
  db.exec(`CREATE TABLE IF NOT EXISTS fixture_candidates (
    id TEXT PRIMARY KEY, unit TEXT NOT NULL, request TEXT NOT NULL, project TEXT NOT NULL, enrollment TEXT NOT NULL,
    collection TEXT, audience TEXT NOT NULL, item TEXT NOT NULL, revision TEXT NOT NULL, digest TEXT NOT NULL,
    start INTEGER NOT NULL, end INTEGER NOT NULL, kind TEXT NOT NULL CHECK(kind='observation'),
    status TEXT NOT NULL DEFAULT 'candidate' CHECK(status='candidate'), UNIQUE(unit, request)
  )`);
  const projectKey = db.prepare("SELECT accounting_key FROM knowledge_read_settings WHERE singleton=1").get()?.accounting_key;
  if (!(projectKey instanceof Uint8Array) || projectKey.length !== 32) throw Error("Missing fixture accounting key.");
  const audit = new AuditLog(db);
  const actor = { kind: "system", component: "synthetic-proposal-fixture" } as const;
  function deny(unit: string | null) {
    audit.record(actor, "proposal-denied", unit, "unavailable");
    return null;
  }
  return function write(unit: string | null, request: unknown, input: unknown, resolve: (finding: Observation) => AuthorizedSource | null) {
    if (!uuid(unit) || !uuid(request) || !isObservation(input)) return deny(uuid(unit) ? unit : null);
    db.exec("BEGIN IMMEDIATE");
    function reject() {
      db.exec("ROLLBACK");
      return deny(unit);
    }
    try {
      const authorized = resolve(input);
      if (!authorized || !uuid(authorized.enrollment) || !uuid(authorized.audience) ||
          (authorized.collection !== null && !uuid(authorized.collection))) return reject();
      const { evidence, enrollment, collection, audience } = authorized;
      const chars = Array.from(evidence.quote);
      if (evidence.revision !== input.revision || evidence.digest !== input.digest || input.end > chars.length ||
          !chars.slice(input.start, input.end).join("").trim()) return reject();
      const project = createHmac("sha256", projectKey).update(JSON.stringify(["project", authorized.project])).digest("hex");
      const prior = db.prepare("SELECT * FROM fixture_candidates WHERE unit=? AND request=?").get(unit, request);
      let id;
      if (prior) {
        if (prior.project !== project || prior.enrollment !== enrollment || prior.collection !== collection || prior.audience !== audience ||
            prior.item !== evidence.source || prior.revision !== input.revision || prior.digest !== input.digest ||
            prior.start !== input.start || prior.end !== input.end) return reject();
        id = String(prior.id);
        audit.record(actor, "proposal-replay", id, "candidate", unit);
      } else {
        // Count committed candidates across all workers in a unit and enrollments of the same registered project.
        const unitUsage = db.prepare("SELECT count(*) AS n FROM fixture_candidates WHERE unit=?").get(unit);
        const projectUsage = db.prepare("SELECT count(*) AS n FROM fixture_candidates WHERE project=?").get(project);
        if (Number(unitUsage?.n) >= 2 || Number(projectUsage?.n) >= 3) return reject();
        id = randomUUID();
        db.prepare(`INSERT INTO fixture_candidates(id,unit,request,project,enrollment,collection,audience,item,revision,digest,start,end,kind)
          VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(id, unit, request, project, enrollment, collection, audience, evidence.source,
          input.revision, input.digest, input.start, input.end, input.kind);
        audit.record(actor, "propose", id, "candidate", unit);
      }
      if (!isDeepStrictEqual(authorized, resolve(input))) return reject();
      db.exec("COMMIT");
      return { id, status: "candidate" as const };
    } finally {
      if (db.isTransaction) db.exec("ROLLBACK");
    }
  };
}
