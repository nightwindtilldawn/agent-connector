// Private acquisition audit only. No provider transport, scoring decision or launch authority.
import { isDeepStrictEqual } from "node:util";
import { type CodexTrace, measureCodexAssignment } from "./codex-measure.ts";
import type { CodexReceipt } from "./codex-trial.ts";
import { type Observation, type TrialPlan, trialDigest } from "./trial.ts";

type Event = CodexTrace["events"][number];
type Call = Extract<Event, { type: "call" }>;
interface Meter {
  atMs: number; // absolute reading on the assignment's monotonic clock, including dispatch
  totalTokens: number;
  tools: number; // logical calls issued through this reading, excluding transport retries
}
interface Attempt {
  atMs: number;
  closedAtMs: number;
  outcome: "answered" | "denied" | "cancelled" | "failed" | "retry";
  proofDigest: string; // independent closure record naming this assignment, call and attempt
}

export interface CodexAcquisition {
  planDigest: string;
  blindId: string;
  receiverDigest: string;
  configDigest: string;
  lookupDigest: string;
  dispatchAtMs: number;
  launch: { atMs: number; route: NonNullable<CodexReceipt["route"]> } | null;
  delivery: {
    atMs: number | null; // null only for the baseline
    packet: Observation["packet"];
    frameDigest: string | null; // raw UTF-8 SHA-256
    packetBytes: number;
  };
  calls: readonly (Pick<Call, "callId" | "investigationDigest" | "purpose"> & { attempts: readonly Attempt[] })[];
  actions: readonly Meter[];
  terminal: Meter & { cause: CodexReceipt["terminal"] };
  fee: { micros: number; proofDigest: string } | { micros: null; proofDigest: null };
}

function check(ok: unknown, reason: string): asserts ok {
  if (!ok) throw Error(reason);
}
const digest = (value: unknown) => typeof value === "string" && /^[0-9a-f]{64}$/.test(value);

function exact(value: object, keys: string[]) {
  check(value && Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key)), "unexpected acquisition fields");
}

function closures(events: readonly Event[], calls: CodexAcquisition["calls"], terminalAt: number, feeProof: string | null) {
  // Distinct calls may overlap and close in arbitrary order. Attempts within a
  // logical call are serialized. A retry must close its predecessor first.
  const issued = new Map<string, { call: Call; times: number[] }>();
  for (const e of events) {
    if (e.type === "call") issued.set(e.callId, { call: e, times: [e.atMs] });
    if (e.type === "retry") issued.get(e.callId)!.times.push(e.atMs);
  }
  check(Array.isArray(calls) && calls.length === issued.size, "incomplete call ledger");
  const proofs = new Set<string>(feeProof === null ? [] : [feeProof]);
  for (const row of calls) {
    exact(row, ["callId", "purpose", "investigationDigest", "attempts"]);
    const entry = issued.get(row.callId);
    check(entry && row.investigationDigest === entry.call.investigationDigest && row.purpose === entry.call.purpose, "unmatched call");
    issued.delete(row.callId);
    const { times } = entry;
    check(Array.isArray(row.attempts) && row.attempts.length === times.length, "incomplete attempt ledger");
    for (const [i, attempt] of row.attempts.entries()) {
      exact(attempt, ["atMs", "closedAtMs", "outcome", "proofDigest"]);
      const next = times[i + 1];
      check(
        attempt.atMs === times[i] &&
          Number.isSafeInteger(attempt.closedAtMs) &&
          attempt.atMs <= attempt.closedAtMs &&
          attempt.closedAtMs <= (next ?? terminalAt),
        "invalid closure time",
      );
      check(next === undefined ? ["answered", "denied", "cancelled", "failed"].includes(attempt.outcome) : attempt.outcome === "retry", "unclosed attempt");
      check(digest(attempt.proofDigest) && !proofs.has(attempt.proofDigest), "missing or reused closure proof");
      proofs.add(attempt.proofDigest);
    }
  }
}

/**
 * Retain trialDigest(evidence) outside the controller before reconciliation.
 * Compare an independently supplied acquisition ledger against one normalized trace.
 * A digest does not authenticate the meter, prove independence or enforce a spend cap.
 * Missing evidence invalidates reconciliation. Never discard a failed slot or assume zero cost.
 */
export function verifyCodexAcquisition(
  plan: TrialPlan,
  retainedPlan: string,
  index: number,
  trace: CodexTrace,
  evidence: CodexAcquisition,
  retainedEvidence: string,
): CodexReceipt {
  const snapshot = structuredClone(evidence);
  check(digest(retainedEvidence) && trialDigest(snapshot) === retainedEvidence, "unretained acquisition ledger");
  const input = structuredClone(trace);
  const receipt = measureCodexAssignment(plan, retainedPlan, index, input);
  const { observation, route, frameDigest, terminal, configDigest, lookupDigest } = receipt;
  const { blindId, receiverDigest, feeMicros, packet, packetBytes, tokens, tools } = observation;
  const dispatchAtMs = input.events[0].atMs;
  const launched = input.events.find((e) => e.type === "launch");
  const delivered = input.events.find((e) => e.type === "received" || e.type === "miss");
  const terminalAt = input.events.at(-1)!.atMs;
  const feeProof = snapshot.fee?.proofDigest;
  check(feeMicros === null ? feeProof === null : digest(feeProof), "missing fee evidence");
  closures(input.events, snapshot.calls, terminalAt, feeProof);
  const expected: CodexAcquisition = {
    planDigest: retainedPlan,
    blindId,
    receiverDigest,
    configDigest,
    lookupDigest,
    dispatchAtMs,
    launch: route && launched ? { atMs: launched.atMs, route } : null,
    delivery: { atMs: delivered?.atMs ?? null, packet, frameDigest, packetBytes },
    calls: snapshot.calls,
    actions: receipt.actionPoints.map((p) => ({ atMs: dispatchAtMs + p.elapsedMs, totalTokens: p.tokens, tools: p.tools })),
    terminal: { atMs: terminalAt, totalTokens: tokens, tools, cause: terminal },
    fee: feeMicros === null ? { micros: null, proofDigest: null } : { micros: feeMicros, proofDigest: feeProof! },
  };
  check(isDeepStrictEqual(snapshot, expected), "acquisition ledger mismatch");
  return receipt;
}
