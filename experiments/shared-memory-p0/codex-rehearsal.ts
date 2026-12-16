// Acceptance for PUBLIC, generated loopback fixtures only. Every answer is a scripted
// transport receipt. No outcome from this module measures model effectiveness.
import { CODEX_LOOPBACK_MODEL } from "../../src/knowledge/codex-task-launcher.ts";
import { studyDeadlineMs, studyExpectedAnswer, studySettingsDigest, studyToolsDigest } from "../codex-qualification/study-tools.ts";
import { studyWire } from "../codex-qualification/study-wire.ts";
import { collectCodexTrace, type CodexObservation } from "./codex-collector.ts";
import { assertDistinctRoutes, dispatchSlot, prepareExecution } from "./codex-execution.ts";
import { blindPackets, sealGrades } from "./codex-grading.ts";
import { measureCodexAssignment, verifyCodexMeasurements } from "./codex-measure.ts";
import { practiceStudy } from "./codex-practice.ts";
import { type CodexAudit, type CodexReceipt, scoreCodexTrial } from "./codex-trial.ts";
import { trialDigest } from "./trial.ts";

function check(ok: unknown, message: string): asserts ok {
  if (!ok) throw Error(message);
}
export interface NativeResult {
  observations: readonly CodexObservation[];
  version: string;
  sha256: string;
  toolsDigest: string;
  settingsDigest: string;
  lookupDigest: string;
  answer: string;
  modelRequests: number;
}
interface Issued {
  unit: string;
  enrollment: string;
  startedAt: number;
}

export function preparePractice(version: string, executableDigest: string, codeDigest: string, seed: string) {
  const practice = practiceStudy(
    {
      version,
      executableDigest,
      codeDigest,
      model: CODEX_LOOPBACK_MODEL,
      reasoning: "scripted",
      toolsDigest: studyToolsDigest,
      settingsDigest: studySettingsDigest,
    },
    seed,
  );
  const batch = prepareExecution(practice.input);
  return { ...batch, required: practice.required, rubrics: practice.rubrics };
}
type Batch = ReturnType<typeof preparePractice>;

// Validate at acquisition and again from the sealed journal. A valid action must be
// the exact generated receipt confirmed by both native completion notifications.
export function practiceReader(batch: Batch) {
  const routes: NonNullable<CodexReceipt["route"]>[] = [];
  const { plan, input, required, parity } = batch;
  const { runtime } = input;
  return function read(i: number, issued: Issued, result: NativeResult) {
    const slot = plan.schedule[i];
    check(i === routes.length && slot, "unexpected assignment");
    const { request, revisions, bytes } = dispatchSlot(batch, i, issued.unit, issued.enrollment);
    const { observations, modelRequests, answer, version, sha256, settingsDigest, toolsDigest, lookupDigest } = result;
    check(
      version === runtime.version &&
        sha256 === runtime.executableDigest &&
        settingsDigest === runtime.settingsDigest &&
        toolsDigest === runtime.toolsDigest &&
        lookupDigest === parity.find((row) => row.id === slot.caseId)?.lookupDigest,
      "receiver drift",
    );
    const dispatch = observations[0];
    const expected = studyWire(request).calls;
    const calls = expected.length;
    const actual = observations.filter((e) => e.type === "call");
    check(
      actual.length === calls &&
        actual.every((e, j) => e.callId === expected[j].callId && e.investigationDigest === expected[j].investigationDigest && e.purpose === "new") &&
        !observations.some((e) => e.type === "retry" || (e.type === "response" && e.totalTokens !== 15)),
      "script drift",
    );
    check(
      dispatch?.type === "dispatch" &&
        dispatch.atMs === issued.startedAt &&
        modelRequests === calls + 1 &&
        observations.filter((e) => e.type === "response").length === modelRequests,
      "dispatch mismatch",
    );
    const completion = observations.find((e) => e.type === "notification" && e.method === "item/completed");
    check(
      answer === studyExpectedAnswer(request.sources) &&
        completion?.type === "notification" &&
        (completion.params as { item?: { text?: unknown } })?.item?.text === answer,
      "unconfirmed answer",
    );
    const frames = observations.filter((e) => e.type === "received");
    check(request.frame === null ? frames.length === 0 : frames.length === 1 && frames[0].frame === request.frame, "delivery mismatch");
    const needs = required[slot.caseId];
    const covered = needs.length > 0 && needs.every((id) => revisions.includes(id));
    // The offline script uses no people, billed services, retries or background jobs.
    // Real measurements must independently supply all these fields.
    const trace = collectCodexTrace(
      {
        blindId: slot.blindId,
        receiverDigest: plan.cases.find((c) => c.id === slot.caseId)!.receiverDigest,
        configDigest: plan.options.configDigest,
        lookupDigest,
        maskedDigest: trialDigest(null),
        covered,
        falseConflict: false,
        humanMs: 0,
        selectionMs: 0,
        corrections: 0,
        backgroundMs: 0,
        feeMicros: 0,
      },
      observations,
    );
    const measure = () => measureCodexAssignment(plan, plan.digest, i, trace);
    const points = measure().actionPoints;
    check(points.length === 1, "missing final action");
    const material = { blindId: slot.blindId, actions: [{ text: answer, reading: points[0] }] };
    trace.maskedDigest = trialDigest(material);
    const receipt = measure();
    const { route, observation: o } = receipt;
    check(route && route.unit === issued.unit && route.enrollment === issued.enrollment && receipt.terminal === "finished", "route mismatch");
    check(
      o.packetBytes === bytes &&
        o.tools === calls &&
        o.tokens === 15 * modelRequests &&
        o.tools <= input.toolLimit &&
        o.tokens <= input.tokenLimit &&
        o.elapsedMs <= plan.capMs &&
        o.elapsedMs < studyDeadlineMs &&
        points[0].tools === calls &&
        points[0].tokens === o.tokens,
      "resource mismatch",
    );
    routes.push(route);
    assertDistinctRoutes(plan, routes);
    return { receipt, material, trace };
  };
}

export function replayPractice(batch: Batch, records: readonly unknown[]) {
  const { plan, input, rubrics } = batch;
  check(records.length === plan.schedule.length, "incomplete rehearsal");
  const read = practiceReader(batch);
  const rows = records.map((raw, i) => {
    const { issued, result } = raw as { issued: Issued; result: NativeResult };
    return read(i, issued, result);
  });
  const traces = rows.map((r) => r.trace);
  const receipts = rows.map((r) => r.receipt);
  // The script exercises the blind exchange with invented grades only. These
  // commitments are self-checks, never an independent audit or human approval.
  const audit: CodexAudit = { planDigest: plan.digest, comparable: true, disclosureViolation: false, receipts };
  verifyCodexMeasurements(plan, plan.digest, audit, traces);
  const retainedAudit = trialDigest(audit);
  const packets = blindPackets(
    plan,
    plan.digest,
    audit,
    retainedAudit,
    rows.map((r) => r.material),
    rubrics,
  );
  const grades = packets.map((p) => ({ blindId: p.blindId, correct: true, traceable: true, reliance: "none" as const, first: p.actions[0].reading }));
  const reviews = [sealGrades(packets, "simulated-1", grades), sealGrades(packets, "simulated-2", grades.toReversed())] as const;
  const retained = { plan: plan.digest, audit: retainedAudit, reviews: [reviews[0].digest, reviews[1].digest] as const };
  const result = scoreCodexTrial(input, audit, reviews, retained, traces);
  check(result.reports.length === 2 && result.reports.every((r) => r.rows.length === receipts.length) && result.counts.length === 3, "scoring replay failed");
  const coverage = result.counts.map(({ arm }) => receipts.filter((r, i) => plan.schedule[i].arm === arm && r.observation.covered).length);
  const useful = plan.cases.filter((c) => c.useful).length;
  check(coverage[0] === 0 && coverage[1] === useful && coverage[2] === useful, "practice coverage changed");
  return {
    generated: true,
    scripted: true,
    formal: false,
    plan: plan.digest,
    execution: batch.digest,
    assignments: records.length,
    distinctSessions: receipts.length,
    counts: result.counts,
    coverage,
    tools: receipts.reduce((n, r) => n + r.observation.tools, 0),
    fixtureTokens: receipts.reduce((n, r) => n + r.observation.tokens, 0),
    packets: packets.length,
    simulatedReviews: reviews.length,
    lookupProbes: batch.parity.reduce((n, p) => n + (p.revisionsPerArm + p.denialsPerArm) * p.arms, 0),
    lookupDenials: batch.parity.reduce((n, p) => n + p.denialsPerArm * p.arms, 0),
    audit: retainedAudit,
    packetDigest: trialDigest(packets),
  };
}
