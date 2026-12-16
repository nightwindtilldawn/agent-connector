// Offline lookup parity check for codex-trial.md. No transport, identity, grant or database.
// Use only isolated synthetic copies. Seed a separate, excluded canary on each copy. Keep
// inputs, challenges and replay logs private to the controller, never in a receiver session.
//
// 1. Freeze the input and retain lookupChallenges(input).commitment independently.
// 2. On each A/H/D copy before any packet, list available keys, then replay each request.
//    Record complete normalized replies including denials. Never send references from a push.
// 3. Pass the three logs to verifyLookupCopies. Compare its lookupDigest with the study's
//    source projection. This checks the supplied transcripts, not their origin, timing or isolation.
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { prepareEvidence, type EvidenceManifest, type EvidenceRevision, type EvidenceTask } from "./evidence.ts";
import { trialDigest, type Arm } from "./trial.ts";

interface LookupFixture {
  task: EvidenceTask;
  sources: EvidenceManifest; // The frozen visible projection, including history and annotations.
  excluded: EvidenceRevision; // Generated outside this projection, present only in the fixture ledger.
}

type Key = Pick<EvidenceRevision, "source" | "revision" | "digest">;
type Request = Partial<Key>;
type Reply = { found: false } | { found: true; row: EvidenceRevision };

export interface LookupCopy {
  arm: Arm;
  phase: "before-packet";
  catalogue: readonly Key[];
  annotations: Omit<EvidenceManifest, "rows">;
  log: readonly { request: Request; reply: Reply }[];
}

function key({ source, revision, digest }: EvidenceRevision): Key {
  return { source, revision, digest };
}

function expected(input: LookupFixture) {
  // Fixture limits bound replay size, independently of the much smaller ranking window.
  if (input.sources.rows.length > 4096 || Buffer.byteLength(JSON.stringify(input)) > 8 * 1024 * 1024) throw Error("Oversized lookup fixture");
  const { task, sources, excluded } = structuredClone(input);
  const { rows, ...annotations } = sources;
  const valid = (r: EvidenceRevision) =>
    typeof r.source === "string" &&
    r.source.trim() &&
    typeof r.revision === "string" &&
    r.revision.trim() &&
    typeof r.body === "string" &&
    createHash("sha256").update(r.body).digest("hex") === r.digest &&
    Number.isSafeInteger(r.observedAt) &&
    r.observedAt >= 0 &&
    r.observedAt < task.at;
  if (
    excluded.visible !== false ||
    !valid(excluded) ||
    rows.some((r) => r.visible !== true || !valid(r) || r.source === excluded.source || r.revision === excluded.revision) ||
    Object.values(annotations).some((group) => group.some((item) => item.visible !== true)) ||
    sources.checks?.some((c) => !Number.isSafeInteger(c.at) || c.at >= task.at || c.at < 0)
  )
    throw Error("Invalid lookup fixture");
  prepareEvidence(sources, task);
  const log: LookupCopy["log"][number][] = [];
  const deny = (request: Request) => log.push({ request, reply: { found: false } });
  // Swap independently valid identifiers. Use at most two representatives per field
  // so a large catalogue still needs linear work. Repeated content can have distinct valid revisions.
  const different = (field: "source" | "digest") => {
    const first = rows[0];
    const second = rows.find((row) => row[field] !== first[field]);
    return (row: EvidenceRevision) => (row[field] === first[field] ? second : first);
  };
  const otherSource = different("source");
  const otherDigest = different("digest");
  deny(key(excluded));
  for (const row of rows) {
    const { source, revision, digest } = row;
    log.push({ request: key(row), reply: { found: true, row } });
    deny({ source, digest });
    deny({ source, revision });
    deny({ revision, digest });
    deny({ source, revision, digest: (digest[0] === "0" ? "1" : "0") + digest.slice(1) });
    deny({ source, revision: excluded.revision, digest });
    deny({ source: excluded.source, revision, digest });
    const altSource = otherSource(row);
    const altDigest = otherDigest(row);
    if (altSource) deny({ source: altSource.source, revision, digest });
    if (altDigest) deny({ source, revision, digest: altDigest.digest });
    const altRevision = altDigest ?? altSource;
    if (altRevision) deny({ source, revision: altRevision.revision, digest });
  }
  const commitment = trialDigest({ protocol: "codex-lookup/1", task, sources, excluded });
  return { commitment, sources, catalogue: rows.map(key), annotations, log };
}

export function lookupChallenges(input: LookupFixture) {
  const { commitment, log } = expected(input);
  return { commitment, requests: log.map((r) => r.request) };
}

export function verifyLookupCopies(input: LookupFixture, commitment: string, copies: readonly LookupCopy[]) {
  const e = expected(input);
  if (e.commitment !== commitment || copies.length !== 3) throw Error("Lookup commitment or count mismatch");
  const logs = structuredClone(copies);
  // An extra field, even on a denial, could contain source text. Avoid logging the diff.
  for (const arm of ["A", "H", "D"] as const) {
    const observed = logs.find((c) => c.arm === arm);
    const required: LookupCopy = { arm, phase: "before-packet", catalogue: e.catalogue, annotations: e.annotations, log: e.log };
    if (!isDeepStrictEqual(observed, required)) throw Error("Lookup replay mismatch");
  }
  return {
    lookupDigest: trialDigest(e.sources),
    arms: logs.length,
    revisionsPerArm: e.catalogue.length,
    denialsPerArm: e.log.length - e.catalogue.length,
  };
}
