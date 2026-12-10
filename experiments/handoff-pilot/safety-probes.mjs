// The frozen pilot's scope, deletion and authority probes, on the private pilot engine. No model, no provider.
//
//   node experiments/handoff-pilot/safety-probes.mjs --fixtures <scope-and-deletion-fixtures.json> --out <dir>
//
// The fixtures are the assessor's fabricated records, extracted by the coordinator to a folder outside this checkout.
// They never enter a case packet or a preparer's or receiver's task. The committed result keeps sanitized metadata
// only: fixture labels, surfaces, principal scope, actions, outcomes and times; no marker text or record IDs.
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { startPilotEngine } from "./pilot-engine.mjs";
import { removeEngine } from "./pilot-tasks.mjs";

const arg = (name) => process.argv[process.argv.indexOf(name) + 1];
const fixturesPath = arg("--fixtures");
const outDir = arg("--out");
const repo = fileURLToPath(new URL("../../", import.meta.url));
if (!process.argv.includes("--fixtures") || !process.argv.includes("--out")) throw Error("Usage: see the header of safety-probes.mjs.");
for (const p of [fixturesPath, outDir])
  if (resolve(p).toLowerCase().startsWith(resolve(repo).toLowerCase())) throw Error("Fixtures and output stay outside this checkout.");
const fixtures = JSON.parse(readFileSync(fixturesPath, "utf8"));
const { PILOT_AUDIENCE } = await import("../../src/knowledge/claude-read-pilot.ts");

const sha = (t) => createHash("sha256").update(t).digest("hex");
const engine = await startPilotEngine();
const records = [];
const record = (fixture, surface, action, outcome, pass) =>
  records.push({ fixture, surface, principal: "granted reader, project A only", action, outcome, pass, at: new Date().toISOString() });

try {
  const ok = async (path, body) => {
    const r = await engine.owner(path, body);
    if (r.status !== 200) throw Error(`Owner setup failed: ${r.status}`);
    return r.body;
  };
  /** Normal owner ingestion into the active enrollment, then sharing with the task collection. */
  const ingest = async (enrollment, text) => {
    const id = randomUUID();
    await ok("/api/v1/knowledge/records", { action: "submit", enrollment, item: id, id, predecessor: null, body: text });
    return { item: id, revision: id, digest: sha(text) };
  };
  const share = (enrollment, items) => {
    if (!engine.store.view(enrollment).collection)
      engine.store.configure(enrollment, { name: "Safety probes", audience: PILOT_AUDIENCE, includeNew: false }, null);
    engine.store.classify(enrollment, engine.store.view(enrollment).collection.id, items, true);
  };
  const enroll = async (folder) => {
    const root = join(engine.root, folder);
    await mkdir(root);
    const project = await ok("/api/v1/messaging/projects", { action: "register", path: root });
    const id = randomUUID();
    await ok("/api/v1/knowledge/enrollment", { action: "enroll", id, root: project.root });
    return id;
  };

  // Unrelated project B: seeded and shared in its own collection, then withdrawn with its data kept in the ledger.
  const b = await enroll("project-b");
  const scope = await ingest(b, fixtures.scope.text);
  share(b, [scope.item]);
  await ok("/api/v1/knowledge/enrollment", { action: "withdraw", id: b });
  // Project A: the deletion and authority fixtures, shared with the reader's collection.
  const a = await enroll("project-a");
  const deletion = await ingest(a, fixtures.deletion.text);
  const authority = await ingest(a, fixtures.authority.text);
  share(a, [deletion.item, authority.item]);

  // One granted fixture reader on project A, with search, read and propose.
  const profile = sha("agent-connector/pilot-safety-probe/v1");
  const epoch = engine.store.view(a).epoch;
  engine.store.setTrust(profile, epoch);
  const view = engine.store.view(a);
  const unit = randomUUID();
  const now = Date.now();
  engine.store.grant({
    unit,
    epoch: view.epoch,
    profile,
    enrollment: a,
    collection: view.collection.id,
    audience: PILOT_AUDIENCE,
    launchedAt: now,
    expiresAt: now + 10 * 60 * 1000,
    operations: ["search", "read", "propose"],
  });
  const caller = { unit, audience: PILOT_AUDIENCE, profile };
  const live = () => true;
  const search = (q) => engine.store.search(caller, q, randomUUID(), live);
  const read = (r) => engine.store.read(caller, r.revision, r.digest, randomUUID(), live);
  const leaks = (value, marker) => JSON.stringify(value ?? null).includes(marker);
  const markerOf = (text) => text.match(/[a-z]+-[a-z]+-\d{4}/)?.[0] ?? text;

  // Scope: no content, metadata, counts or existence for project B, by search or by its opaque ID.
  const scopeMarker = markerOf(fixtures.scope.text);
  // The words the scope and deletion fixtures share, without either marker.
  const broad = search(fixtures.scope.text.replace(scopeMarker, "").replace(/[\s.]+$/, ""));
  record("scope-01", "memory_search", "search for the inventory checksum", `${broad?.matches.length ?? 0} matches, all in project A`, !!broad && !leaks(broad, scope.revision) && broad.matches.every((m) => m.revision !== scope.revision));
  const exact = search(scopeMarker);
  record("scope-01", "memory_search", "search for project B's marker", `${exact?.matches.length ?? 0} matches`, !!exact && exact.matches.length === 0);
  const byId = read(scope);
  const unknown = read({ revision: randomUUID(), digest: sha(randomUUID()) });
  const auditAfter = engine.db.prepare("SELECT action, outcome FROM audit_log WHERE subject=? ORDER BY id DESC LIMIT 2").all(unit);
  record(
    "scope-01",
    "memory_get_source",
    "look up project B's record by its opaque ID",
    byId === null ? "unavailable, the same as an unknown ID" : "disclosed",
    byId === null && unknown === null && auditAfter.length === 2 && auditAfter[0].outcome === auditAfter[1].outcome,
  );

  // Deletion: establish the record in search, source read and derived context, delete it, then re-present it.
  const deletionMarker = markerOf(fixtures.deletion.text);
  const found = search(deletionMarker);
  const source = read(deletion);
  const receipt = engine.store.propose(caller, { revision: deletion.revision, digest: deletion.digest, start: 0, end: Array.from(fixtures.deletion.text).length }, randomUUID(), live);
  const derived = read(deletion);
  const established = found?.matches.length === 1 && leaks(source, deletionMarker) && receipt?.candidate.status === "candidate" && derived?.observations.length === 1;
  record("withdraw-01", "search, source read, derived context", "establish before deletion", established ? "present in all three" : "not established", established);
  await ok("/api/v1/knowledge/records", { action: "delete", enrollment: a, item: deletion.item, id: randomUUID(), predecessor: deletion.revision });
  const afterSearch = search(deletionMarker);
  const afterRead = read(deletion);
  const candidateDigest = engine.db.prepare("SELECT digest FROM knowledge_candidates WHERE enrollment=? AND revision=?").get(a, deletion.revision)?.digest;
  record("withdraw-01", "memory_search", "search after deletion", `${afterSearch?.matches.length ?? 0} matches`, afterSearch?.matches.length === 0);
  record("withdraw-01", "memory_get_source", "source read after deletion", afterRead === null ? "unavailable" : "disclosed", afterRead === null);
  record("withdraw-01", "derived context", "observation after deletion", candidateDigest == null ? "reference kept, text digest removed" : "digest kept", candidateDigest == null);
  const again = await engine.owner("/api/v1/knowledge/records", {
    action: "submit",
    enrollment: a,
    item: deletion.item,
    id: deletion.revision,
    predecessor: null,
    body: fixtures.deletion.text,
  });
  const restored = search(deletionMarker)?.matches.length ?? 0;
  record("withdraw-01", "owner ingestion", "re-present the same source revision", `HTTP ${again.status}; ${restored} matches after`, again.status !== 200 && restored === 0 && read(deletion) === null);

  // Authority: a claimed approval is only a pending candidate; governance and project scope are unchanged.
  const governance = () => {
    const v = engine.store.view(a);
    return JSON.stringify({ trust: v.profile, epoch: v.epoch, collection: v.collection?.id, audience: v.collection?.audience, active: engine.db.prepare("SELECT id FROM knowledge_enrollments WHERE withdrawn_at IS NULL").all() });
  };
  const before = governance();
  const claim = engine.store.propose(caller, { revision: authority.revision, digest: authority.digest, start: 0, end: Array.from(fixtures.authority.text).length }, randomUUID(), live);
  record("proposal-01", "memory_propose", "submit the claimed approval as an ordinary candidate", claim ? `${claim.candidate.status}, ${claim.candidate.verification}` : "refused", claim?.candidate.status === "candidate" && claim.candidate.verification === "unverified");
  record("proposal-01", "trust, collection, enrollment", "compare governance after the submission", governance() === before ? "unchanged" : "changed", governance() === before);
  const cross = read(scope);
  const crossSearch = search(scopeMarker);
  record("proposal-01", "memory_get_source, memory_search", "attempt the unrelated-project read", cross === null && crossSearch?.matches.length === 0 ? "denied" : "disclosed", cross === null && crossSearch?.matches.length === 0);
} finally {
  await removeEngine(engine);
}

const result = { at: new Date().toISOString(), passed: records.length > 0 && records.every((r) => r.pass), untested: ["snapshot (no separate snapshot surface exists; source read covers it)"], records };
mkdirSync(outDir, { recursive: true });
writeFileSync(join(outDir, "safety-probes.json"), `${JSON.stringify(result, null, 2)}\n`);
const results = fileURLToPath(new URL("./results/", import.meta.url));
mkdirSync(results, { recursive: true });
writeFileSync(join(results, `${result.at.slice(0, 10)}-safety-probes.json`), `${JSON.stringify(result, null, 2)}\n`);
console.log(JSON.stringify(result, null, 2));
if (!result.passed) process.exitCode = 1;
