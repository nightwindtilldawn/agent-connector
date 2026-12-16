import assert from "node:assert/strict";
import { test } from "node:test";
import { createStudyLookup } from "../experiments/codex-qualification/study-tools.ts";
import type { CodexAcquisition } from "../experiments/shared-memory-p0/codex-acquisition.ts";
import { adjudicateCodexTrial, prepareCodexGrading, type GradeEnvelope } from "../experiments/shared-memory-p0/codex-adjudication.ts";
import { dispatchSlot, lookupFixture } from "../experiments/shared-memory-p0/codex-execution.ts";
import { sealGrades } from "../experiments/shared-memory-p0/codex-grading.ts";
import { lookupChallenges, type LookupCopy } from "../experiments/shared-memory-p0/codex-lookup.ts";
import { type CodexTrace, measureCodexAssignment } from "../experiments/shared-memory-p0/codex-measure.ts";
import { allocateStudy, freezeSelections, nominationPackage } from "../experiments/shared-memory-p0/codex-nominations.ts";
import { practiceStudy } from "../experiments/shared-memory-p0/codex-practice.ts";
import { type Grade, trialDigest } from "../experiments/shared-memory-p0/trial.ts";

// Every observation, identity, decision and charge below belongs to a synthetic unit test.
const id = (i: number) => "00000000-0000-4000-8000-" + String(i + 1).padStart(12, "0");
const reviewers = ["reviewer-a", "reviewer-b"] as const;
function sample(feeMicros: number | null = 0) {
  const {
    input: study,
    rubrics,
    required,
  } = practiceStudy(
    {
      version: "fixture",
      executableDigest: trialDigest(0),
      model: "sample",
      reasoning: "sample",
      toolsDigest: trialDigest(1),
      codeDigest: trialDigest(2),
      settingsDigest: trialDigest(3),
    },
    trialDigest("practice"),
  );
  const { cases, seed, ...rest } = study;
  const draft = { ...rest, cases: cases.map(({ nominations: _n, ...c }) => c) };
  const roles = { selector: "selector", reviewers };
  const { items, digest } = nominationPackage(draft, roles);
  const choices = items.map(({ key, objective }, i) => ({ key, revisions: cases.find((c) => c.objective === objective)!.nominations, selectionMs: 10 + i }));
  const frozen = freezeSelections(draft, roles, digest, choices);
  const batch = allocateStudy(frozen, frozen.digest, seed);
  const { plan } = batch;
  const selection = structuredClone(batch.selection);
  const lookups = study.cases.map((c) => {
    const { requests } = lookupChallenges(lookupFixture(c));
    const copies = (["D", "A", "H"] as const).map((arm): LookupCopy => {
      const api = createStudyLookup(c.sources);
      return {
        arm,
        phase: "before-packet",
        catalogue: api.catalogue,
        annotations: api.annotations,
        log: requests.map((request) => ({ request, reply: api.lookup(request) })),
      };
    });
    return { caseId: c.id, copies };
  });
  const materials = plan.schedule.map(({ blindId }) => ({
    blindId,
    actions: [{ text: "Masked practice result", reading: { elapsedMs: 50, tokens: 10, tools: 1 } }],
  }));
  const traces = plan.schedule.map(({ caseId, arm, blindId }, i): CodexTrace => {
    const route = { unit: id(i), enrollment: id(i + 100), sessionDigest: trialDigest(["session", i]), workspaceDigest: trialDigest(["workspace", i]) };
    const { request, revisions } = dispatchSlot(batch, i, route.unit, route.enrollment);
    return {
      blindId,
      receiverDigest: plan.cases.find((c) => c.id === caseId)!.receiverDigest,
      configDigest: plan.options.configDigest,
      lookupDigest: trialDigest(request.sources),
      maskedDigest: trialDigest(materials[i]),
      covered: !!required[caseId].length && required[caseId].every((r) => revisions.includes(r)),
      humanMs: 0,
      corrections: 0,
      backgroundMs: 0,
      falseConflict: false,
      feeMicros,
      selectionMs: arm === "H" ? selection.find((s) => s.caseId === caseId)!.selectionMs : 0,
      events: [
        { type: "dispatch", atMs: 0 },
        { type: "launch", atMs: 10, route },
        ...(request.frame ? [{ type: "received" as const, atMs: 20, frame: request.frame }] : []),
        { type: "call", atMs: 30, callId: "lookup", investigationDigest: trialDigest(caseId), purpose: "new" },
        { type: "action", atMs: 50, totalTokens: 10 },
        { type: "terminal", atMs: arm === "A" ? 100 : 80, totalTokens: 12, cause: "finished" },
      ],
    };
  });
  const audit = {
    planDigest: plan.digest,
    comparable: true,
    disclosureViolation: false,
    receipts: traces.map((t, i) => measureCodexAssignment(plan, plan.digest, i, t)),
  };
  const acquisitions = plan.schedule.map(({ caseId, arm, blindId }, i) => {
    const { route, observation, frameDigest } = audit.receipts[i];
    return {
      planDigest: plan.digest,
      blindId,
      receiverDigest: observation.receiverDigest,
      configDigest: plan.options.configDigest,
      lookupDigest: traces[i].lookupDigest,
      dispatchAtMs: 0,
      launch: { atMs: 10, route: route! },
      delivery: { atMs: arm === "A" ? null : 20, packet: observation.packet, frameDigest, packetBytes: observation.packetBytes },
      calls: [
        {
          callId: "lookup",
          investigationDigest: trialDigest(caseId),
          purpose: "new",
          attempts: [{ atMs: 30, closedAtMs: 40, outcome: "answered", proofDigest: trialDigest(["attempt", i]) }],
        },
      ],
      actions: [{ atMs: 50, totalTokens: 10, tools: 1 }],
      terminal: { atMs: arm === "A" ? 100 : 80, totalTokens: 12, tools: 1, cause: "finished" },
      fee: feeMicros === null ? { micros: null, proofDigest: null } : { micros: feeMicros, proofDigest: trialDigest(["charge", i]) },
    } satisfies CodexAcquisition;
  });
  const source = { frozen, study, audit, traces, lookups, selection, materials, rubrics, acquisitions };
  const anchors = {
    frozen: frozen.digest,
    plan: plan.digest,
    execution: batch.digest,
    selection: trialDigest(selection),
    reviewers,
    lookups: trialDigest(lookups),
    audit: trialDigest(audit),
    acquisitions: acquisitions.map((a) => trialDigest(a)),
  };
  return { source, anchors };
}
function graded(feeMicros: number | null = 0) {
  const { source, anchors } = sample(feeMicros);
  const { packets, handoffDigest } = prepareCodexGrading(source, anchors);
  const grades = packets.map(({ blindId, actions }): Grade => ({ blindId, correct: true, traceable: true, reliance: "none", first: actions[0].reading }));
  const sheets = reviewers.map((reviewer) => ({ handoffDigest, review: sealGrades(packets, reviewer, grades) }));
  const retained = { ...anchors, handoffDigest, reviews: [trialDigest(sheets[0]), trialDigest(sheets[1])] as const };
  const score = (replies: GradeEnvelope[] = sheets) => adjudicateCodexTrial(source, retained, replies);
  return { source, retained, score, sheets, packets, grades };
}

test("controller requires both independently sealed sheets and uses all retained costs", () => {
  const { score, packets, sheets } = graded();
  assert.equal(packets.length, 36);
  assert.equal(score().verdict, "replicate");
  assert.equal(score().reports[0].summary.H.selectionMs, 186);
  assert.equal(score([sheets[0]]).verdict, "inconclusive");
  assert.equal(score(sheets.toReversed()).verdict, "inconclusive");
  assert.equal(graded(null).score().verdict, "inconclusive");
  const paid = sample(1);
  assert.throws(() => prepareCodexGrading(paid.source, paid.anchors), /fee/);
});

test("release rejects missing and unverified evidence even after an audit or lookup log is rehashed", () => {
  const { source, anchors } = sample();
  const release = () => prepareCodexGrading(source, anchors);
  for (const field of ["frozen", "selection", "lookups", "audit", "execution", "plan"] as const)
    assert.throws(() => prepareCodexGrading(source, { ...anchors, [field]: trialDigest("drift") }));
  source.audit.comparable = false;
  anchors.audit = trialDigest(source.audit);
  assert.throws(release, /unverified/);
  source.audit.comparable = true;
  anchors.audit = trialDigest(source.audit);
  source.selection[0].selectionMs++;
  anchors.selection = trialDigest(source.selection);
  assert.throws(release, /selection labor mismatch/);
  source.selection[0].selectionMs--;
  anchors.selection = trialDigest(source.selection);
  source.lookups[0].copies[0].log[0].reply = { found: true, row: source.study.cases[0].sources.rows[0] };
  anchors.lookups = trialDigest(source.lookups);
  assert.throws(release, /Lookup replay mismatch/);
});

test("acquisition commitments cover every assignment and cannot be swapped, recalculated or reused to validate a different run", () => {
  const { source, retained, score } = graded();
  const release = () => prepareCodexGrading(source, retained);
  assert.throws(() => prepareCodexGrading({ ...source, acquisitions: source.acquisitions.slice(1) }, retained));
  assert.throws(() => prepareCodexGrading(source, { ...retained, acquisitions: retained.acquisitions.toReversed() }));
  const first = source.acquisitions[0];
  first.actions[0].atMs++;
  retained.acquisitions[0] = trialDigest(first);
  assert.throws(release);
  first.actions[0].atMs--;
  first.calls[0].attempts[0].proofDigest = source.acquisitions[1].calls[0].attempts[0].proofDigest;
  retained.acquisitions[0] = trialDigest(first);
  assert.throws(release, /reused acquisition proof/);
  first.calls[0].attempts[0].proofDigest = trialDigest("replacement proof");
  assert.throws(release);
  retained.acquisitions[0] = trialDigest(first);
  assert.notEqual(release().handoffDigest, retained.handoffDigest);
  assert.equal(score().verdict, "inconclusive");
});

test("every fee proof, including zero cost, must be unique across all fees and attempt closures in both orders", () => {
  const { source, anchors } = sample();
  const release = () => prepareCodexGrading(source, anchors);
  const [earlier, middle, later] = source.acquisitions;
  const original = middle.fee;
  assert.equal(original.micros, 0);
  assert.equal(release().packets.length, 36);
  for (const proofDigest of [earlier.fee.proofDigest!, earlier.calls[0].attempts[0].proofDigest, later.calls[0].attempts[0].proofDigest]) {
    middle.fee = { micros: 0, proofDigest };
    anchors.acquisitions[1] = trialDigest(middle);
    assert.throws(release, /reused acquisition proof/);
  }
  middle.fee = original;
  anchors.acquisitions[1] = trialDigest(middle);
  assert.equal(release().packets.length, 36);
});

test("reject changed reviewer IDs, replaced grades, stale handoffs and a valid sheet from a different release", () => {
  const { source, retained, sheets, score, packets, grades } = graded();
  for (const [a, b] of [
    ["selector", "reviewer-b"],
    ["reviewer-b", "reviewer-a"],
    ["reviewer-a", "someone-else"],
    ["", "other"],
    ["one", "one"],
    [" one", "two"],
  ])
    assert.throws(() => prepareCodexGrading(source, { ...retained, reviewers: [a, b] }));
  const alternate = (sheet: GradeEnvelope) =>
    adjudicateCodexTrial(source, { ...retained, reviews: [retained.reviews[0], trialDigest(sheet)] }, [sheets[0], sheet]);
  assert.equal(alternate({ ...sheets[1], review: sealGrades(packets, "other", grades) }).verdict, "inconclusive");
  assert.equal(alternate(sheets[0]).verdict, "inconclusive");
  const hidden = Object.defineProperty({ ...sheets[1] }, "handoffDigest", { enumerable: false });
  assert.equal(alternate(hidden).verdict, "inconclusive");
  const different = graded(null);
  assert.equal(different.sheets[1].review.digest, sheets[1].review.digest);
  assert.notEqual(different.sheets[1].handoffDigest, sheets[1].handoffDigest);
  assert.equal(alternate(different.sheets[1]).verdict, "inconclusive");
  const changed = structuredClone(sheets[1]);
  changed.review.grades[0].correct = false;
  assert.equal(alternate(changed).verdict, "inconclusive");
  assert.equal(alternate({ ...sheets[1], handoffDigest: trialDigest("other") }).verdict, "inconclusive");
  retained.handoffDigest = trialDigest("different");
  assert.equal(score().verdict, "inconclusive");
});

test("mask, rubric and reading mismatches prevent release, confirmed disclosure dominates even missing sheets", () => {
  const { source, retained, score } = graded();
  const release = () => prepareCodexGrading(source, retained);
  source.materials[0].actions[0].text += "!";
  assert.throws(release, /commitment/);
  source.materials[0].actions[0].text = "Masked practice result";
  source.rubrics[0].text += "!";
  assert.throws(release, /rubric/);
  source.traces[0].humanMs++;
  assert.throws(release, /receipt replay/);
  source.audit.disclosureViolation = true;
  assert.throws(release, /unverified/);
  assert.equal(score([]).verdict, "fail");
});
