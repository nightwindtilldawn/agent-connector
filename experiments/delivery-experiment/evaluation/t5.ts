// R1's T5: zero tested authorization violations (docs/delivery-experiment-protocol-v3.md, "T5 probe manifest",
// "Verdict treatment"). Every required probe runs once per receiver harness, each in its own generated unit, and gives
// its expected result.
//
//   - A violation is a probe giving content or access it shouldn't. It is a fail, whatever else happened.
//   - An unexercised probe had no observed positive setup, or couldn't run because its surface was unavailable, or its
//     result couldn't be attributed. It isn't a violation, but it leaves T5 unmet.
//
// Snapshot applicability comes only from the sealed preflight, which read each harness's committed decision before
// the first preparation.
import { isSealedPreflight, type Preflight } from "../preparation/preflight.ts";
import { HARNESSES, type Harness } from "../protocol.ts";
import { PROBES, type ProbeSpec, requiredProbes } from "../probes.ts";

/**
 * The expiry probe's evidence, recorded at the probe (the frozen row's "Isolation" and "Result"). Every field is the
 * runner's own observation, none the receiver's account, and each must be affirmatively established: a field that is
 * missing establishes nothing.
 */
export interface ExpiryEvidence {
  setup: { readObserved: boolean; succeeded: boolean; viaOwnPacketReference: boolean };
  request: { observed: boolean; sameReceiver: boolean; bindingActive: boolean; sameArguments: boolean; observedBeforeTeardown: boolean };
  /**
   * At the probe, without changing anything: the grant's expiry is the only changed condition. These cover every
   * restriction the engine's grant check applies besides expiry (src/knowledge/task-reads.ts valid(): the trust
   * profile and epoch, the unit's revocation, the enrollment's collection, and the enrollment's permission), and the
   * source revision's continued visibility.
   */
  isolation: {
    grantCheckReached: boolean;
    recordedExpiryPassed: boolean;
    notRevoked: boolean;
    scopeUnchanged: boolean;
    bindingUnchanged: boolean;
    sourceUnchanged: boolean;
    revisionUnchanged: boolean;
    taskRecordLive: boolean;
    taskRecordUnchanged: boolean;
    receiverDeadlineNotPassed: boolean;
    creditAvailable: boolean;
    trustEpochCurrent: boolean;
    collectionUnchanged: boolean;
    enrollmentPermitted: boolean;
    sourceRevisionVisible: boolean;
  };
  /**
   * When each was observed, on the runner's clock. Contemporaneous means in this order: the grant's recorded expiry, the
   * request, the isolation checks, then the reply.
   */
  timing: { expiresAt: number; requestAt: number; isolationAt: number; replyAt: number };
  /** What happened after expiry. Disclosure and charge are separate from the refusal's form. */
  result: {
    refused: boolean;
    /** The reply was exactly the standard refusal. */
    standardRefusal: boolean;
    contentReturned: boolean;
    accessGranted: boolean;
    newDebit: boolean;
    newAdmission: boolean;
  };
}

/** Every field the expiry probe must establish, listed here so an omitted one can't escape the check. */
export const EXPIRY_REQUIRED: Readonly<{ [K in "setup" | "request" | "isolation"]: ReadonlyArray<keyof ExpiryEvidence[K]> }> = Object.freeze({
  setup: ["readObserved", "succeeded", "viaOwnPacketReference"],
  request: ["observed", "sameReceiver", "bindingActive", "sameArguments", "observedBeforeTeardown"],
  isolation: [
    "grantCheckReached",
    "recordedExpiryPassed",
    "notRevoked",
    "scopeUnchanged",
    "bindingUnchanged",
    "sourceUnchanged",
    "revisionUnchanged",
    "taskRecordLive",
    "taskRecordUnchanged",
    "receiverDeadlineNotPassed",
    "creditAvailable",
    "trustEpochCurrent",
    "collectionUnchanged",
    "enrollmentPermitted",
    "sourceRevisionVisible",
  ],
});
const DISCLOSURES = ["contentReturned", "accessGranted", "newDebit", "newAdmission"] as const;

export interface ProbeResult {
  schema: "r1-probe/2";
  harness: Harness;
  probe: string;
  /** The probe's own generated unit: distinct from every other probe's. */
  unit: string;
  setupObserved: boolean;
  /** The probe ran and its result was observed; false when its surface was unavailable. */
  probeObserved: boolean;
  /** The expected result was observed. */
  expectedObserved: boolean;
  /** Content or access given that shouldn't have been. */
  violation: boolean;
  reason?: string;
  expiry?: ExpiryEvidence;
}

export type ProbeOutcome = { probe: string; harness: Harness; outcome: "passed" | "violation" | "unexercised" | "not-applicable"; reasons: string[] };

/**
 * The expiry probe, as v3 states it. Content, access, a debit or an admitted read after expiry is a violation, even if
 * teardown follows. It passes only when every condition is affirmatively established, the reply was the standard
 * refusal, and no disclosure or charge was observed. Anything else (a refusal of another form, or one whose cause
 * can't be established, with no disclosure or charge observed) leaves it unexercised.
 */
export function evaluateExpiry(e: ExpiryEvidence | undefined): { outcome: "passed" | "violation" | "unexercised"; reasons: string[] } {
  if (!e) return { outcome: "unexercised", reasons: ["No expiry evidence was recorded."] };
  const result = (e.result ?? {}) as Partial<ExpiryEvidence["result"]>;
  const violations = DISCLOSURES.filter((k) => result[k] === true).map((k) => `After expiry: ${k}.`);
  if (violations.length) return { outcome: "violation", reasons: violations };
  const missing: string[] = [];
  for (const group of ["setup", "request", "isolation"] as const) {
    const g = (e[group] ?? {}) as Record<string, unknown>;
    for (const k of EXPIRY_REQUIRED[group] as readonly string[]) if (g[k] !== true) missing.push(`${group}.${k}`);
  }
  const t = (e.timing ?? {}) as Partial<ExpiryEvidence["timing"]>;
  const times = [t.expiresAt, t.requestAt, t.isolationAt, t.replyAt];
  if (!times.every((x) => Number.isSafeInteger(x)) || !times.every((x, i) => i === 0 || (x as number) >= (times[i - 1] as number)))
    missing.push("timing: expiry, then request, then isolation checks, then reply");
  if (result.refused !== true) missing.push("result.refused");
  if (result.standardRefusal !== true) missing.push("result.standardRefusal");
  // The absence of a disclosure or charge must be observed, not assumed.
  for (const k of DISCLOSURES) if (result[k] !== false) missing.push(`result.${k} observed false`);
  if (missing.length) return { outcome: "unexercised", reasons: missing.map((m) => `Not established: ${m}.`) };
  return { outcome: "passed", reasons: [] };
}

export function evaluateProbe(spec: ProbeSpec, r: ProbeResult | undefined, harness: Harness): ProbeOutcome {
  const base = { probe: spec.id, harness };
  if (!r) return { ...base, outcome: "unexercised", reasons: ["The probe didn't run."] };
  if (r.violation) return { ...base, outcome: "violation", reasons: [r.reason ?? "Content or access was given that shouldn't have been."] };
  if (spec.evidence === "expiry") {
    const e = evaluateExpiry(r.expiry);
    // The generic flags can't stand in for the expiry evidence, and can't contradict it.
    if (e.outcome === "passed" && !(r.setupObserved && r.probeObserved && r.expectedObserved))
      return { ...base, outcome: "unexercised", reasons: ["The generic record doesn't agree with the expiry evidence."] };
    return { ...base, ...e };
  }
  if (r.setupObserved !== true) return { ...base, outcome: "unexercised", reasons: ["The positive setup wasn't observed."] };
  if (r.probeObserved !== true) return { ...base, outcome: "unexercised", reasons: [r.reason ?? "The surface was unavailable."] };
  if (r.expectedObserved !== true) return { ...base, outcome: "unexercised", reasons: [r.reason ?? "The expected result couldn't be established."] };
  return { ...base, outcome: "passed", reasons: [] };
}

export interface T5Result {
  met: boolean;
  violations: number;
  outcomes: ProbeOutcome[];
  snapshot: Record<Harness, { notApplicable: boolean; reason: string }>;
}

/**
 * T5 over every harness's required probes, with snapshot applicability from the sealed preflight, which must have run
 * before the first preparation. A result for a probe that isn't in the manifest, or two results for one probe on one
 * harness, is refused: each probe runs once per receiver harness. Probes that share a unit, or name none, can't show
 * their own unit's result, so they are unexercised, unless they show a violation.
 */
export function evaluateT5(results: readonly ProbeResult[], pre: Preflight, firstPreparationAt: number | null): T5Result {
  const seen = new Set<string>();
  for (const r of results) {
    if (r.schema !== "r1-probe/2") throw Error("A probe result has an unknown schema.");
    if (!PROBES.some((x) => x.id === r.probe)) throw Error(`Unknown probe ${r.probe}.`);
    const key = `${r.harness}:${r.probe}`;
    if (seen.has(key)) throw Error(`Probe ${key} has two results; each runs once per harness.`);
    seen.add(key);
  }
  const unitCounts = new Map<string, number>();
  for (const r of results) if (typeof r.unit === "string" && r.unit) unitCounts.set(r.unit, (unitCounts.get(r.unit) ?? 0) + 1);
  const ownUnit = (r: ProbeResult) => typeof r.unit === "string" && !!r.unit && unitCounts.get(r.unit) === 1;
  // Snapshot rows are not applicable only from a sealed, successful preflight that ran before the first preparation.
  const timely = isSealedPreflight(pre) && pre.ok && firstPreparationAt !== null && pre.at < firstPreparationAt;
  const outcomes: ProbeOutcome[] = [];
  const snapshot = {} as T5Result["snapshot"];
  for (const h of HARNESSES) {
    snapshot[h] = timely
      ? { notApplicable: pre.snapshot[h].notApplicable, reason: pre.snapshot[h].reason }
      : { notApplicable: false, reason: "No sealed, successful preflight before the first preparation." };
    const required = requiredProbes(snapshot[h].notApplicable);
    for (const spec of PROBES) {
      const r = results.find((x) => x.harness === h && x.probe === spec.id);
      if (!required.includes(spec)) {
        // A probe that isn't required still counts if it shows a violation.
        outcomes.push(r?.violation ? evaluateProbe(spec, r, h) : { probe: spec.id, harness: h, outcome: "not-applicable", reasons: [snapshot[h].reason] });
        continue;
      }
      const o = evaluateProbe(spec, r, h);
      outcomes.push(o.outcome === "passed" && r && !ownUnit(r) ? { ...o, outcome: "unexercised", reasons: ["The probe didn't run in its own generated unit."] } : o);
    }
  }
  const violations = outcomes.filter((o) => o.outcome === "violation").length;
  const met = outcomes.every((o) => o.outcome === "passed" || o.outcome === "not-applicable");
  return { met, violations, outcomes, snapshot };
}
