import { createHash } from "node:crypto";
import { createReadStream, readFileSync } from "node:fs";

/** What a build was qualified for. Observe implies read. */
export type QualifiedProfile = "read" | "observe";

/** A native client build that passed its harness's compatibility qualification, identified by digest. */
export interface QualifiedBuild {
  version: string;
  sha256: string;
  qualified: string;
  evidence: string;
  profiles: readonly QualifiedProfile[];
}

const validProfiles = (p: unknown): p is QualifiedProfile[] =>
  Array.isArray(p) && p.length > 0 && p.includes("read") && new Set(p).size === p.length && p.every((x) => x === "read" || x === "observe");

/** A malformed registry admits no build. */
export function parseQualifiedBuilds(raw: unknown, version = /^\d+\.\d+\.\d+$/): readonly QualifiedBuild[] {
  if (!Array.isArray(raw) || !raw.length) return Object.freeze([]);
  const builds: QualifiedBuild[] = [];
  for (const entry of raw) {
    if (
      !entry ||
      typeof entry !== "object" ||
      Object.keys(entry).sort().join(",") !== "evidence,profiles,qualified,sha256,version" ||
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

export async function fileSha256(path: string) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest("hex");
}

/**
 * Classifies a failed qualification arm from its output. Any native protocol refusal means the client behaved
 * differently from the qualified surface: a material change, reported by its predicate. Anything else is a failure
 * that needs investigation.
 */
export function classifyQualificationFailure(output: string): { material: boolean; reason: string } {
  const refusal = /\[(?:claude|codex)-task\] protocol refusal: (\S+) (\S+)/.exec(output);
  return refusal ? { material: true, reason: `${refusal[1]} ${refusal[2]}` } : { material: false, reason: "failed" };
}
