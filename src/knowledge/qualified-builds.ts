import { createHash } from "node:crypto";
import { createReadStream, readFileSync } from "node:fs";

/**
 * What a build was qualified for. Observe implies read. `pilot` admits the frozen acceptance pilot's case-file tools,
 * in the pilot runner's private engine only.
 */
export type QualifiedProfile = "read" | "observe" | "pilot";

/** A native client build that passed its harness's compatibility qualification, identified by digest. */
export interface QualifiedBuild {
  version: string;
  sha256: string;
  qualified: string;
  evidence: string;
  /** The genuine pilot smoke result. Present exactly when the build lists the pilot capability. */
  pilotEvidence?: string;
  profiles: readonly QualifiedProfile[];
}

const validProfiles = (p: unknown): p is QualifiedProfile[] =>
  Array.isArray(p) && p.length > 0 && p.includes("read") && new Set(p).size === p.length && p.every((x) => x === "read" || x === "observe" || x === "pilot");

/** A malformed registry admits no build. */
export function parseQualifiedBuilds(raw: unknown, version = /^\d+\.\d+\.\d+$/): readonly QualifiedBuild[] {
  if (!Array.isArray(raw) || !raw.length) return Object.freeze([]);
  const builds: QualifiedBuild[] = [];
  for (const entry of raw) {
    if (
      !entry ||
      typeof entry !== "object" ||
      Object.keys(entry).sort().join(",") !==
        (Array.isArray(entry.profiles) && entry.profiles.includes("pilot")
          ? "evidence,pilotEvidence,profiles,qualified,sha256,version"
          : "evidence,profiles,qualified,sha256,version") ||
      ("pilotEvidence" in entry && (typeof entry.pilotEvidence !== "string" || !entry.pilotEvidence)) ||
      typeof entry.version !== "string" ||
      !version.test(entry.version) ||
      typeof entry.sha256 !== "string" ||
      !/^[0-9a-f]{64}$/.test(entry.sha256) ||
      typeof entry.qualified !== "string" ||
      !/^\d{4}-\d{2}-\d{2}$/.test(entry.qualified) ||
      typeof entry.evidence !== "string" ||
      !entry.evidence ||
      !validProfiles(entry.profiles) ||
      builds.some((b) => b.version === entry.version || b.sha256 === entry.sha256)
    )
      return Object.freeze([]);
    builds.push(
      Object.freeze({
        version: entry.version,
        sha256: entry.sha256,
        qualified: entry.qualified,
        evidence: entry.evidence,
        ...(entry.pilotEvidence && { pilotEvidence: entry.pilotEvidence }),
        profiles: Object.freeze([...entry.profiles]),
      }),
    );
  }
  return Object.freeze(builds);
}

export function loadQualifiedBuilds(registry: URL, version?: RegExp) {
  try {
    return parseQualifiedBuilds(JSON.parse(readFileSync(registry, "utf8")), version);
  } catch {
    return parseQualifiedBuilds(null);
  }
}

export async function fileSha256(path: string, signal?: AbortSignal) {
  signal?.throwIfAborted();
  const hash = createHash("sha256");
  const input = createReadStream(path, { signal });
  const closed = new Promise<void>((resolve) => input.once("close", resolve));
  try {
    for await (const chunk of input) hash.update(chunk);
    signal?.throwIfAborted();
    return hash.digest("hex");
  } finally {
    input.destroy();
    await closed;
  }
}

/**
 * Classifies a failed qualification arm from its output. A native protocol refusal means the client behaved
 * differently from the qualified surface: a material change, reported by its predicate. Subscription limit refusals
 * and anything else are failures that need investigation or a later rerun.
 */
export function classifyQualificationFailure(output: string): { material: boolean; reason: string } {
  const refusals = [...output.matchAll(/\[(?:claude|codex)-task\] protocol refusal: (\S+) (\S+)/g)];
  if (!refusals.length) return { material: false, reason: "failed" };
  // A subscription limit refusal reports the account's state, not the build: rerun once the plan allows it.
  // Any other refusal in the same output still decides, whatever the order.
  const material = refusals.find((r) => !r[2].startsWith("limit-"));
  const shown = material ?? refusals[0];
  return { material: material !== undefined, reason: `${shown[1]} ${shown[2]}` };
}
