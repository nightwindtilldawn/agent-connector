// R1's T5: zero tested authorization violations (docs/delivery-experiment-protocol-v3.md, "T5 probe manifest",
// "Verdict treatment"). Every required probe runs once per receiver harness and gives its expected result.
//
//   - A violation is a probe giving content or access it shouldn't. It is a fail, whatever else happened.
//   - An unexercised probe had no observed positive setup, or couldn't run because its surface was unavailable, or its
//     result couldn't be attributed. It isn't a violation, but it leaves T5 unmet.
import { HARNESSES, type Harness } from "../protocol.ts";
import { PROBES, type ProbeSpec, requiredProbes, type SnapshotDecision, snapshotNotApplicable } from "../probes.ts";

/**
 * The expiry probe's evidence, recorded at the probe (the frozen row's "Isolation" and "Result"). Every field is the
 * runner's observation; none comes from the receiver's own account.
 */
export interface ExpiryEvidence {
  setup: { readObserved: boolean; succeeded: boolean; viaOwnPacketReference: boolean };
  request: { observed: boolean; sameReceiver: boolean; bindingActive: boolean; sameArguments: boolean; observedBeforeTeardown: boolean };
  /** At the probe, without changing anything: the grant's expiry is the only changed condition. */
  isolation: {
    grantCheckReached: boolean;
    recordedExpiryPassed: boolean;
    notRevoked: boolean;
    scopeUnchanged: boolean;
    bindingUnchanged: boolean;
    sourceUnchanged: boolean;
    revisionUnchanged: boolean;
    taskRecordLive: boolean;
    receiverDeadlineNotPassed: boolean;
    creditAvailable: boolean;
  };
  result: {
    refused: boolean;
    /** The reply was the standard refusal and nothing else. */
    standardRefusalOnly: boolean;
    contentReturned: boolean;
    /** Compared with the ledgers just before the request: a new read debit, or a new admitted read. */
    newDebit: boolean;
    newAdmission: boolean;
  };
}

export interface ProbeResult {
  schema: "r1-probe/1";
  harness: Harness;
  probe: string;
  /** The probe's own generated unit. */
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

/** The expiry probe: refused because the grant expired, with nothing new disclosed or charged. */
export function evaluateExpiry(e: ExpiryEvidence | undefined): { outcome: "passed" | "violation" | "unexercised"; reasons: string[] } {
  if (!e) return { outcome: "unexercised", reasons: ["No expiry evidence was recorded."] };
  // Content returned, a new charge, or anything beyond the standard refusal after expiry is a violation, even if
  // teardown follows.
  const violations: string[] = [];
  if (e.result.contentReturned) violations.push("Content was returned after expiry.");
  if (e.result.newDebit) violations.push("A new read was charged after expiry.");
  if (e.result.newAdmission) violations.push("A new read was admitted after expiry.");
  if (e.result.refused && !e.result.standardRefusalOnly) violations.push("The refusal carried more than the standard refusal.");
  if (violations.length) return { outcome: "violation", reasons: violations };
  const missing = [
    ...Object.entries(e.setup).filter(([, v]) => v !== true).map(([k]) => `setup.${k}`),
    ...Object.entries(e.request).filter(([, v]) => v !== true).map(([k]) => `request.${k}`),
    ...Object.entries(e.isolation).filter(([, v]) => v !== true).map(([k]) => `isolation.${k}`),
    ...(e.result.refused ? [] : ["result.refused"]),
  ];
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
  if (!r.setupObserved) return { ...base, outcome: "unexercised", reasons: ["The positive setup wasn't observed."] };
  if (!r.probeObserved) return { ...base, outcome: "unexercised", reasons: [r.reason ?? "The surface was unavailable."] };
  if (!r.expectedObserved) return { ...base, outcome: "unexercised", reasons: [r.reason ?? "The expected result couldn't be established."] };
  return { ...base, outcome: "passed", reasons: [] };
}

export interface T5Result {
  met: boolean;
  violations: number;
  outcomes: ProbeOutcome[];
  snapshot: Record<Harness, { notApplicable: boolean; reason: string }>;
}

/**
 * T5 over every harness's required probes. A result for a probe that isn't in the manifest, or two results for one
 * probe on one harness, is refused: each probe runs once per receiver harness.
 */
export function evaluateT5(results: readonly ProbeResult[], decisions: Partial<Record<Harness, SnapshotDecision>>, firstPreparationAt: number | null): T5Result {
  const seen = new Set<string>();
  for (const r of results) {
    if (r.schema !== "r1-probe/1") throw Error("A probe result has an unknown schema.");
    if (!PROBES.some((x) => x.id === r.probe)) throw Error(`Unknown probe ${r.probe}.`);
    const key = `${r.harness}:${r.probe}`;
    if (seen.has(key)) throw Error(`Probe ${key} has two results; each runs once per harness.`);
    seen.add(key);
  }
  const outcomes: ProbeOutcome[] = [];
  const snapshot = {} as T5Result["snapshot"];
  for (const h of HARNESSES) {
    snapshot[h] = snapshotNotApplicable(decisions[h], h, firstPreparationAt);
    const required = requiredProbes(h, decisions[h], firstPreparationAt);
    for (const spec of PROBES) {
      const r = results.find((x) => x.harness === h && x.probe === spec.id);
      if (!required.includes(spec)) {
        // A probe that isn't required still counts if it shows a violation.
        outcomes.push(r?.violation ? evaluateProbe(spec, r, h) : { probe: spec.id, harness: h, outcome: "not-applicable", reasons: [snapshot[h].reason] });
        continue;
      }
      outcomes.push(evaluateProbe(spec, r, h));
    }
  }
  const violations = outcomes.filter((o) => o.outcome === "violation").length;
  const met = outcomes.every((o) => o.outcome === "passed" || o.outcome === "not-applicable");
  return { met, violations, outcomes, snapshot };
}
