// Synthetic-only, for one already bound project. Visibility flags are fixture inputs from
// the simulated grant, never statements by a model. No client, provider or live DB.
import { createHash } from "node:crypto";
import type { Span, VisibleRevision } from "../../src/knowledge/context-selectors.ts";

type Range = "*" | readonly [number, number]; // Half-open. Integer versions and UTC milliseconds.
export interface Scope {
  environment?: string; // "*" explicitly unbounded. Omitted dimensions are unknown.
  versions?: Range;
  time?: Range;
  dependency?: string; // Optional pinned dependency fingerprint, if this claim needs one.
}
export interface EvidenceTask {
  environment?: string;
  version?: number;
  at: number;
  dependency?: string;
}
export interface Claim {
  id: string; // Unique within the projected current collection.
  key: string; // Predeclared single-valued object/property key. Never inferred from prose.
  value: string;
  scope: Scope;
  required: readonly Span[]; // Every qualifier, exception and polarity, not just the search hit.
}
export interface EvidenceRevision extends VisibleRevision {
  visible: boolean;
  predecessor?: string;
  claims?: readonly Claim[];
}
interface Annotation {
  id: string;
  visible: boolean;
  basis: readonly string[]; // Exact supporting revision IDs. All must still be visible and current.
}
export interface Endpoint {
  revision: string;
  claim: string;
}
export interface Link extends Annotation {
  left: Endpoint;
  right: Endpoint;
}
export interface Resolution extends Link {
  winner: string; // Claim ID. Applies only to this exact pair, within the decision scope.
  scope: Scope;
}
export interface Check extends Annotation {
  target: Endpoint;
  scope: Scope;
  at: number;
  reviewer: string;
  method: string;
  result: "supported" | "refuted";
}
export interface EvidenceManifest {
  rows: readonly EvidenceRevision[]; // Synthetic ledger order, newest first.
  links?: readonly Link[];
  resolutions?: readonly Resolution[];
  checks?: readonly Check[];
}
export type Verification = "supported" | "refuted" | "unverified" | "recheck";
export interface EvidenceMember {
  row: EvidenceRevision;
  required: Span[]; // Empty denotes unannotated text. Pack that row whole or omit it.
  claims: { id: string; verification: Verification }[];
}
export interface EvidenceGroup {
  state: "ready" | "unknown" | "inapplicable" | "incomplete";
  members: EvidenceMember[];
  conflicts: [string, string][]; // Only direct disputes. Component membership implies no transitive claim.
}
export interface PreparedEvidence {
  visible: EvidenceRevision[];
  proof: string;
  group: (revision: string) => EvidenceGroup;
}

type Match = "yes" | "no" | "unknown";
function rangeMatch(range: Range | undefined, point: number | undefined): Match {
  if (range === "*") return "yes";
  if (!range || !Number.isSafeInteger(range[0]) || !Number.isSafeInteger(range[1]) || range[0] >= range[1] || point === undefined) return "unknown";
  return point >= range[0] && point < range[1] ? "yes" : "no";
}
function applies(scope: Scope, task: EvidenceTask): Match {
  const env = scope.environment;
  const time = rangeMatch(scope.time, task.at);
  const version = rangeMatch(scope.versions, task.version);
  if (time === "no" || version === "no" || (env && env !== "*" && task.environment && task.environment !== env)) return "no";
  // A changed fingerprint is a reason to recheck, not evidence proving the opposite.
  if (!env || (env !== "*" && !task.environment) || time === "unknown" || version === "unknown" || (scope.dependency && scope.dependency !== task.dependency))
    return "unknown";
  return "yes";
}
function verification(checks: Check[], task: EvidenceTask): Verification {
  if (!checks.length) return "unverified";
  // An unknown narrower assessment may contradict a broad one. Ignore only proved disjoint scopes.
  const active = checks.filter((check) => check.at <= task.at && applies(check.scope, task) !== "no");
  if (active.some((check) => applies(check.scope, task) === "unknown")) return "recheck";
  const first = active[0]?.result;
  return first && active.every((check) => check.result === first) ? first : "recheck";
}

function orderedPair(a: string, b: string): [string, string] {
  return a < b ? [a, b] : [b, a];
}
function byId(a: { id: string }, b: { id: string }) {
  return a.id === b.id ? 0 : a.id < b.id ? -1 : 1;
}
function index<T>(map: Map<string, T[]>, key: string, value: T) {
  const values = map.get(key);
  if (values) values.push(value);
  else map.set(key, [value]);
}
function blocked(state: Exclude<EvidenceGroup["state"], "ready">): EvidenceGroup {
  return { state, members: [], conflicts: [] };
}
function validSpans(row: EvidenceRevision): boolean {
  const length = [...row.body].length;
  return (
    !!length &&
    (row.claims ?? []).every(
      (claim) =>
        claim.required.length > 0 &&
        claim.required.every(([start, end]) => Number.isSafeInteger(start) && Number.isSafeInteger(end) && start >= 0 && start < end && end <= length),
    )
  );
}

// Canonical object keys. Array order is significant (ledger order and its ranking ties in particular).
function fingerprint(value: unknown) {
  const text = JSON.stringify(value, (_, item) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) return item;
    return Object.fromEntries(
      Object.keys(item)
        .sort()
        .map((key) => [key, item[key]]),
    );
  });
  return createHash("sha256").update(text).digest("hex");
}

// A synthetic view of the latest revisions, not a way to authorize data. Only visible history can affect the
// view. In the real ledger a correction inherits its item's audience. Forks and ambiguous rows are invalid.
function current(rows: readonly EvidenceRevision[]): EvidenceRevision[] {
  const allowed = rows.filter((r) => r.visible);
  const sources = new Map(allowed.map((r) => [r.revision, r.source]));
  if (sources.size !== allowed.length) throw new Error("Ambiguous visible revision");
  const replaced = new Set<string>();
  for (const r of allowed) {
    if (r.predecessor && sources.has(r.predecessor)) {
      if (sources.get(r.predecessor) !== r.source || replaced.has(r.predecessor)) throw new Error("Invalid visible successor");
      replaced.add(r.predecessor);
    }
  }
  const visible = structuredClone(allowed.filter((r) => !replaced.has(r.revision)));
  if (new Set(visible.map((r) => r.source)).size !== visible.length || visible.length !== new Set(sources.values()).size)
    throw new Error("Missing or ambiguous current revision");
  for (const row of visible) {
    if (row.predecessor && !sources.has(row.predecessor)) delete row.predecessor;
    if (!row.source || !row.revision || createHash("sha256").update(row.body).digest("hex") !== row.digest) throw new Error("Invalid visible evidence");
  }
  return visible;
}

/**
 * Build the indexes once on the entire synthetic visible view. A selector may take its own bounded slice of
 * visible for seeds. Proof deliberately covers this whole view, including metadata outside that slice.
 * Throwing denotes a failure to construct a safe view, whereas an incomplete group is locally skippable.
 */
export function prepareEvidence(manifest: EvidenceManifest, task: EvidenceTask, limit = 256): PreparedEvidence {
  if (!Number.isSafeInteger(limit) || limit <= 0 || !Number.isSafeInteger(task.at) || (task.version !== undefined && !Number.isSafeInteger(task.version)))
    throw new Error("Invalid synthetic applicability inputs");
  const visible = current(manifest.rows);
  const rows = new Map(visible.map((r) => [r.revision, r]));
  const claims = new Map<string, { claim: Claim; row: EvidenceRevision; match: Match }>();
  const keys = new Map<string, string[]>();
  for (const row of visible) {
    for (const claim of row.claims ?? []) {
      if (!claim.id || !claim.key || !claim.value || claims.has(claim.id)) throw new Error("Invalid visible claim");
      const match = applies(claim.scope, task);
      claims.set(claim.id, { claim, row, match });
      if (match !== "no") index(keys, claim.key, claim.id);
    }
  }
  const endpoint = (ref: Endpoint) => claims.get(ref.claim)?.row.revision === ref.revision;
  const supported = (a: Annotation) => a.visible && a.basis.length > 0 && a.basis.every((id) => rows.has(id));
  const linked = (a: Link) => supported(a) && endpoint(a.left) && endpoint(a.right) && a.left.claim !== a.right.claim;
  const links = (manifest.links ?? []).filter(linked).sort(byId);
  const resolutions = (manifest.resolutions ?? []).filter(linked).sort(byId);
  const checks = (manifest.checks ?? []).filter((c) => supported(c) && endpoint(c.target)).sort(byId);
  const proof = fingerprint({ task, limit, visible, links, resolutions, checks });
  const explicit = new Map<string, string[]>();
  for (const { left, right } of links) {
    index(explicit, left.claim, right.claim);
    index(explicit, right.claim, left.claim);
  }
  const checksByClaim = new Map<string, Check[]>();
  for (const check of checks) index(checksByClaim, check.target.claim, check);
  const verified = new Map<string, Verification>();
  for (const [id] of claims) verified.set(id, verification(checksByClaim.get(id) ?? [], task));

  function member(row: EvidenceRevision): EvidenceMember {
    const ids = [...(row.claims ?? [])].sort(byId);
    const required = ids.flatMap((claim) => claim.required).sort((a, b) => a[0] - b[0] || a[1] - b[1]);
    return { row, required, claims: ids.map(({ id }) => ({ id, verification: verified.get(id)! })) };
  }

  function group(revision: string): EvidenceGroup {
    const seed = rows.get(revision);
    if (!seed || (seed.claims?.length && seed.claims.every((c) => claims.get(c.id)!.match === "no"))) return blocked("inapplicable");
    // All claims sharing one revision are atomic. This also protects against adjacent claims entering through
    // minQuote padding or optional expansion. Avoid making a partial assertion on mixed-scope revisions.
    const pending = new Set([seed]);
    const direct = new Map<string, [string, string]>();
    let visits = 0;
    for (const row of pending) {
      if (!validSpans(row)) return blocked("incomplete");
      for (const claim of row.claims ?? []) {
        if (claims.get(claim.id)!.match !== "yes") return blocked("unknown");
        for (const [kind, candidates] of [
          ["key", keys.get(claim.key)!],
          ["link", explicit.get(claim.id) ?? []],
        ] as const) {
          for (const id of candidates) {
            if (++visits > limit) return blocked("incomplete");
            const target = claims.get(id)!;
            if (target.match === "no" || (kind === "key" && target.claim.value === claim.value)) continue;
            const pair = orderedPair(id, claim.id);
            direct.set(JSON.stringify(pair), pair);
            pending.add(target.row);
          }
        }
      }
    }
    const members = [...pending].sort((a, b) => (a.revision < b.revision ? -1 : a.revision === b.revision ? 0 : 1)).map(member);
    const conflicts = [...direct.keys()].sort().map((k) => direct.get(k)!);
    // Only a precise, unambiguous decision on an isolated pair can suppress one party. A larger group's
    // unresolved edges must not lose an endpoint when a single dispute in it has been adjudicated.
    if (conflicts.length === 1 && members.length === 2 && members.every((m) => m.claims.length === 1)) {
      const [left, right] = conflicts[0];
      const decisions = resolutions.filter((r) => {
        const [a, b] = orderedPair(r.left.claim, r.right.claim);
        return a === left && b === right && applies(r.scope, task) !== "no";
      });
      const winner = decisions[0]?.winner;
      if ((winner === left || winner === right) && decisions.every((r) => applies(r.scope, task) === "yes" && r.winner === winner))
        return { state: "ready", members: [members.find((m) => m.claims[0].id === winner)!], conflicts: [] };
    }
    return { state: "ready", members, conflicts };
  }
  return { visible, proof, group };
}
