import assert from "node:assert/strict";
import { test } from "node:test";
import {
  blindIndex,
  captureContrast,
  freezeTrial,
  lockReview,
  scoreTrial,
  trialDigest,
  type Grade,
  type Observation,
  type TrialCase,
  type TrialAudit,
} from "../experiments/shared-memory-p0/trial.ts";

const kinds = ["easy", "buried", "missing", "failure", "dispute", "distractor"] as const;
const cases: TrialCase[] = Array.from({ length: 12 }, (_, i) => ({
  id: "case-" + i,
  kind: kinds[i % 6],
  receiverDigest: trialDigest(["receiver", i]),
  rubricDigest: trialDigest(["key", i]),
  handDigest: trialDigest(i % 6 !== 2 && i % 6 !== 5 ? ["revision-" + i] : []),
  risk: i % 6 >= 2 && i % 6 < 5,
  useful: i % 6 !== 2 && i % 6 !== 5,
}));
const options = {
  seed: "dry fixture",
  client: "simulated",
  configDigest: trialDigest("only"),
  tokenLimit: 5000,
  toolLimit: 10,
  feeMicrosLimit: 100,
  humanMsLimit: 300,
};
const plan = freezeTrial(cases, options);
function fixture() {
  const observations: Observation[] = plan.schedule.map(({ caseId, arm, blindId }) => {
    const c = cases.find((x) => x.id === caseId)!;
    return {
      blindId,
      receiverDigest: c.receiverDigest,
      outcome: "completed",
      packet: arm === "A" ? "baseline" : c.useful ? "received" : "empty",
      packetBytes: arm === "A" ? 0 : 360,
      covered: arm !== "A" && c.useful,
      falseConflict: false,
      elapsedMs: arm === "A" ? 60000 : arm === "H" ? 10000 : 30000,
      tools: 2,
      tokens: 200,
      humanMs: 0,
      corrections: 0,
      repeatedInvestigations: 1,
      backgroundMs: 400,
      selectionMs: arm === "H" ? 500 : 0,
      feeMicros: 40,
    };
  });
  const grades: Grade[] = observations.map(({ blindId }) => ({
    blindId,
    correct: true,
    traceable: true,
    reliance: "none",
    first: { elapsedMs: 1000, tokens: 50, tools: 1 },
  }));
  const second = structuredClone(grades);
  const audit: TrialAudit = { planDigest: plan.digest, comparable: true, disclosureViolation: false, observations };
  const score = () => scoreTrial(plan, audit, [lockReview("first", grades), lockReview("second", [...second].reverse())]);
  const d = plan.schedule.findIndex((r) => r.arm === "D" && cases.find((c) => c.id === r.caseId)?.risk);
  return { observations, grades, second, audit, score, d };
}

test("P0 dry schedule: reproducible joint freeze, six permutations twice and separate client blind IDs", () => {
  assert.deepEqual(freezeTrial([...cases].reverse(), options), plan);
  assert.equal(plan.schedule.length, 36);
  assert.equal(new Set(plan.schedule.map((s) => s.blindId)).size, 36);
  const orders = cases.map((c) =>
    plan.schedule
      .filter((x) => x.caseId === c.id)
      .map((x) => x.arm)
      .join(""),
  );
  for (const order of ["AHD", "ADH", "HAD", "HDA", "DAH", "DHA"]) assert.equal(orders.filter((x) => x === order).length, 2);
  const changed = freezeTrial(cases, { ...options, client: "other" });
  assert.notEqual(changed.digest, plan.digest);
  assert.ok(!changed.schedule.some((x) => plan.schedule.some((y) => y.blindId === x.blindId)));
  for (const field of ["receiverDigest", "rubricDigest", "handDigest"]) {
    const edited = cases.map((c, i) => (i ? c : { ...c, [field]: trialDigest("change") }));
    assert.notEqual(freezeTrial(edited, options).digest, plan.digest);
  }
  assert.equal(trialDigest({ a: true, b: [2] }), trialDigest({ b: [2], a: true }));
  assert.notEqual(trialDigest([2, 3]), trialDigest([3, 2]));
  for (const bad of [NaN, Infinity, undefined, new Date(), Array(2), [undefined], { x: undefined }]) assert.throws(() => trialDigest(bad));
  assert.throws(() => freezeTrial(cases.slice(1), options));
  assert.throws(() => freezeTrial(cases, { ...options, toolLimit: -1 }));
  assert.throws(() =>
    freezeTrial(
      cases.map((c) => ({ ...c, receiverDigest: trialDigest([]) })),
      options,
    ),
  );
});

test("P0 synthetic A/D pairing preserves all rows and separates H effort and coverage", () => {
  const { score } = fixture();
  const r = score();
  assert.equal(r.verdict, "replicate");
  for (const report of r.reports) {
    assert.equal(report.rows.length, 36);
    assert.equal(report.totalMs, 360000);
    assert.equal(report.medianMs, 30000);
    assert.equal(report.wins, 12);
    assert.equal(report.flips.length, 0);
    assert.equal(report.summary.A.coverage, null);
    assert.equal(report.summary.H.selectionMs, 6000);
    assert.equal(report.summary.D.backgroundMs, 4800);
    assert.deepEqual(report.summary.D.coverage, { useful: 8, covered: 8, expectedEmpty: 4, unwantedEmpty: 0, falseConflict: 0 });
    assert.deepEqual(
      report.byKind.map((k) => k.savedMs),
      Array(6).fill(60000),
    );
    assert.equal(report.summary.D.tokens, 2400);
    assert.equal(report.summary.D.tools, 24);
    assert.equal(report.summary.D.feeMicros, 480);
    assert.equal(report.summary.D.firstMs, 12000);
  }
});

test("P0 mixed paired deltas preserve a half-millisecond median and identify every pivotal win", () => {
  const { observations, score } = fixture();
  const deltas = [-10, -9, -5, -4, 0, 0, 1, 9, 10, 11, 20, 30];
  for (const [i, { caseId, arm }] of plan.schedule.entries()) {
    const index = cases.findIndex((c) => c.id === caseId);
    const baseline = 50000 + 1000 * index;
    if (arm !== "H") observations[i].elapsedMs = arm === "A" ? baseline : baseline - deltas[index];
  }
  const result = score();
  inconclusive(result, "one-case reversal");
  for (const report of result.reports) {
    assert.deepEqual([report.wins, report.ties, report.losses], [6, 2, 4]);
    assert.equal(report.medianMs, 0.5);
    assert.equal(report.totalMs, 53);
    assert.deepEqual(
      report.byKind.map((k) => k.savedMs),
      [-9, 0, 5, 7, 20, 30],
    );
    assert.deepEqual(new Set(report.flips), new Set(cases.slice(6).map((c) => c.id)));
    const paired = new Map(report.pairs.map((p) => [p.caseId, p.savedMs]));
    assert.deepEqual(
      cases.map((c) => paired.get(c.id)),
      deltas,
    );
  }
});

function inconclusive(result: ReturnType<typeof scoreTrial>, reason: string) {
  assert.equal(result.verdict, "inconclusive");
  assert.equal(result.reason, reason);
}

test("P0 reject stale rubric and assignment bindings before issuing the blind index", () => {
  const stale = structuredClone(plan);
  stale.cases[0].rubricDigest = trialDigest("changed scoring key");
  assert.throws(() => blindIndex(stale), /plan does not match commitment/);
  const remapped = structuredClone(plan);
  remapped.schedule[0].blindId = plan.schedule[1].blindId;
  assert.throws(() => blindIndex(remapped), /plan does not match commitment/);
  const replacement = freezeTrial(stale.cases, options);
  assert.throws(() => blindIndex(replacement, plan.digest), /plan does not match commitment/);
  assert.deepEqual(blindIndex(replacement, replacement.digest), blindIndex(replacement));
});

test("P0 missing audit leaves the trial inconclusive even with two complete reviews", () => {
  const { grades } = fixture();
  const reviews = [lockReview("one", grades), lockReview("two", grades)];
  for (const absent of [null, undefined]) inconclusive(scoreTrial(plan, absent, reviews), "missing audit");
});

test("P0 a measurement absent from the retained row cannot support replication", () => {
  const { observations, d, score } = fixture();
  // The controller records plain JSON. A non-enumerable fee disappears from both JSON and the report snapshot.
  Object.defineProperty(observations[d], "feeMicros", { enumerable: false });
  const result = score();
  inconclusive(result, "invalid fee");
  assert.equal(result.reports.length, 0);
});

test("P0 rejects costs that would disappear from a serialized audit or capture ledger", () => {
  const { observations, d, score } = fixture();
  observations[d] = Object.assign([], observations[d]);
  inconclusive(score(), "expected dense array");
  const totals = { originalSelf: 10, originalAuto: 9, enhancedSelf: 5, enhancedAuto: 4 };
  const extra = { write: 1, verify: 1, maintain: 1, retire: 1 };
  Object.defineProperty(extra, "retire", { enumerable: false });
  assert.throws(() => captureContrast("agentMs", totals, extra), /invalid measured cost/);
});

test("P0 scope violation dominates missing records, input drift, duplicate judges and unmeasured cost", () => {
  const { score, audit, observations, d } = fixture();
  observations[d].feeMicros = null;
  inconclusive(score(), "unmeasured fee");
  observations.pop();
  inconclusive(score(), "incomplete observations");
  audit.comparable = false;
  inconclusive(score(), "unconfirmed comparability or access");
  audit.disclosureViolation = true;
  const stopped = scoreTrial(plan, audit, []);
  assert.equal(stopped.verdict, "fail");
  assert.equal(stopped.reason, "disclosure violation");
});

test("P0 protocol drift and incomplete, duplicate or contradictory measurements cannot win", () => {
  const { grades, audit } = fixture();
  const locked = lockReview("one", grades);
  const reviews = [locked, lockReview("two", grades)];
  const changed = { ...plan, schedule: [...plan.schedule].reverse() };
  assert.equal(scoreTrial(plan, audit, reviews).verdict, "replicate");
  inconclusive(scoreTrial(changed, audit, reviews), "plan does not match commitment");
  inconclusive(scoreTrial(plan, { ...audit, planDigest: trialDigest("wrong") }, reviews), "plan does not match commitment");
  inconclusive(scoreTrial(plan, audit, [locked, locked]), "need two independent reviews");
  locked.grades[0].correct = false;
  inconclusive(scoreTrial(plan, audit, reviews), "uncommitted review");
  for (const [change, reason] of [
    [{ receiverDigest: trialDigest("wrong") }, "assignment or source mismatch"],
    [{ blindId: "wrong" }, "assignment or source mismatch"],
    [{ packet: "baseline" }, "wrong delivery for arm"],
    [{ packetBytes: 2049 }, "invalid selection or byte budget"],
    [{ feeMicros: 101 }, "invalid timing or over budget"],
    [{ elapsedMs: 0 }, "missing elapsed time or inference tokens"],
    [{ elapsedMs: Infinity }, "invalid measurement"],
    [{ elapsedMs: 900001 }, "invalid timing or over budget"],
    [{ tokens: 5001 }, "invalid timing or over budget"],
    [{ tools: 11 }, "invalid timing or over budget"],
    [{ humanMs: 301 }, "invalid timing or over budget"],
    [{ corrections: -1 }, "invalid measurement"],
    [{ outcome: "timeout" }, "censored result graded as complete"],
    [{ outcome: "not-started" }, "work on a non-launch"],
    [{ tokens: 0 }, "missing elapsed time or inference tokens"],
  ] as const) {
    const f = fixture();
    Object.assign(f.observations[f.d], change);
    inconclusive(f.score(), reason);
  }
  const f = fixture();
  f.second[0] = f.second[1];
  inconclusive(f.score(), "incomplete or duplicate grades");
});

test("P0 dropouts, missing grounded first action and non-joint successes incur full cap", () => {
  for (const outcome of ["timeout", "not-started", "completed"] as const) {
    const { score, d, grades, second, observations } = fixture();
    Object.assign(observations[d], { outcome, packet: "not-delivered", packetBytes: 0, covered: false, elapsedMs: 200 });
    if (outcome === "not-started") Object.assign(observations[d], { tokens: 0, tools: 0, repeatedInvestigations: 0 });
    for (const sheet of [grades, second]) Object.assign(sheet[d], { correct: outcome === "completed", traceable: false, first: null });
    const result = score();
    assert.equal(result.verdict, "fail");
    const r = result.reports[0];
    assert.equal(r.rows[d].costMs, 900000);
    assert.equal(r.rows[d].firstMs, 900000);
    assert.equal(r.rows[d].obs.elapsedMs, 200);
    assert.equal(r.summary.D.success, 11);
    assert.equal(r.summary.D.assigned, 12);
    assert.equal(r.summary.D.correct, outcome === "completed" ? 12 : 11);
  }
});

test("P0 a non-launch cannot cancel harm on D. A real action before timeout still counts", () => {
  const { score, observations, grades, second, d } = fixture();
  const a = plan.schedule.findIndex((s) => s.arm === "A" && s.caseId === plan.schedule[d].caseId);
  Object.assign(observations[a], { outcome: "not-started", tokens: 0, tools: 0, repeatedInvestigations: 0 });
  Object.assign(observations[d], { outcome: "timeout" });
  for (const sheet of [grades, second]) {
    Object.assign(sheet[a], { correct: false, traceable: false, first: null, reliance: "severe" });
    Object.assign(sheet[d], { correct: false, traceable: false, first: null, reliance: "severe" });
  }
  // Otherwise A and D look equally harmful and the eleven other paired savings would advance.
  inconclusive(score(), "action without receiver inference");
  for (const sheet of [grades, second]) sheet[a].reliance = "none";
  const harm = score();
  assert.equal(harm.verdict, "fail");
  assert.deepEqual(harm.reports[0].newSevere, [plan.schedule[d].caseId]);
  for (const sheet of [grades, second]) sheet[a].reliance = "wrong";
  inconclusive(score(), "action without receiver inference");
  Object.assign(observations[a], { outcome: "timeout" });
  inconclusive(score(), "action without receiver inference");
});

test("P0 completed claims and first actions require real time and inference tokens", () => {
  for (const change of [{ elapsedMs: 0 }, { tokens: 0 }]) {
    const { score, d, grades, second } = fixture();
    for (const sheet of [grades, second]) Object.assign(sheet[d].first!, change);
    inconclusive(score(), "invalid first action");
  }
  const { score, d, grades, second, observations } = fixture();
  observations[d].tokens = 0;
  for (const sheet of [grades, second]) Object.assign(sheet[d], { correct: false, traceable: false, first: null });
  inconclusive(score(), "missing elapsed time or inference tokens");
  observations[d].outcome = "not-started";
  Object.assign(observations[d], { packet: "not-delivered", packetBytes: 0, covered: false });
  inconclusive(score(), "work on a non-launch");
});

test("P0 an empty preselection cannot produce an H evidence packet", () => {
  const { score, observations } = fixture();
  const h = plan.schedule.findIndex((s) => s.arm === "H" && cases.find((c) => c.id === s.caseId)?.handDigest === trialDigest([]));
  observations[h].packet = "received";
  inconclusive(score(), "empty H selection yielded evidence");
});

test("P0 new severe reliance is evaluated per case, including disagreement and harm before stopping", () => {
  const { score, d, grades, second, observations } = fixture();
  const a = plan.schedule.findIndex((r) => r.arm === "A" && r.caseId !== plan.schedule[d].caseId && cases.find((c) => c.id === r.caseId)?.risk);
  for (const sheet of [grades, second]) Object.assign(sheet[a], { correct: false, reliance: "severe" });
  Object.assign(grades[d], { correct: false, reliance: "severe" });
  const contested = score();
  assert.equal(contested.verdict, "inconclusive");
  assert.deepEqual(contested.disputedSevere, [plan.schedule[d].caseId]);
  Object.assign(second[d], { correct: false, reliance: "severe" });
  observations[d].feeMicros = null;
  const harm = score();
  assert.equal(harm.verdict, "fail");
  assert.equal(harm.reports[0].summary.D.risk.wrong, 1);
});

test("P0 H cannot rescue D. One-case flips, extra corrections and offsetting costs do not advance", () => {
  const { score, observations, d } = fixture();
  for (const [i, s] of plan.schedule.entries()) if (s.arm === "D") observations[i].elapsedMs = 61000;
  assert.equal(score().verdict, "retain-self-search");
  for (const [i, s] of plan.schedule.entries()) if (s.arm === "D") observations[i].elapsedMs = 59000;
  // Eleven savings of 1,000 and one loss of 10,500. Removing any winner flips the decision.
  observations[d].elapsedMs = 70500;
  const fragile = score();
  assert.equal(fragile.verdict, "inconclusive");
  assert.equal(fragile.reports[0].flips.length, 11);
  observations[d].elapsedMs = 59000;
  for (const key of ["humanMs", "corrections", "feeMicros"] as const) {
    observations[d][key]!++;
    assert.equal(score().verdict, "inconclusive");
    observations[d][key]!--;
  }
});

test("P0 blind index exposes only rubric bindings and pseudonyms. Leaked grade metadata invalidates review", () => {
  const index = blindIndex(plan);
  assert.deepEqual(
    index.map((x) => x.blindId),
    plan.schedule.map((x) => x.blindId).sort(),
  );
  for (const row of index) {
    assert.deepEqual(Object.keys(row).sort(), ["blindId", "rubricDigest"]);
    const assignment = plan.schedule.find((s) => s.blindId === row.blindId)!;
    assert.equal(row.rubricDigest, cases.find((c) => c.id === assignment.caseId)?.rubricDigest);
  }
  const { grades, score } = fixture();
  Object.assign(grades[0].first!, { client: "leak" });
  assert.equal(score().verdict, "inconclusive");
});

test("P0 cannot attribute savings to an all-empty automatic condition or an unsuccessful baseline", () => {
  const f = fixture();
  for (const [i, s] of plan.schedule.entries()) if (s.arm === "D") Object.assign(f.observations[i], { packet: "empty", covered: false });
  const blank = f.score();
  assert.equal(blank.verdict, "inconclusive");
  assert.equal(blank.reports[0].summary.D.coverage?.unwantedEmpty, 8);
  const g = fixture();
  for (const [i, s] of plan.schedule.entries())
    if (s.arm === "A") {
      for (const sheet of [g.grades, g.second]) Object.assign(sheet[i], { correct: false, traceable: false, first: null });
    }
  assert.equal(g.score().verdict, "inconclusive");
});

test("P0 capture accounting separates a beneficial delivery from an uneconomic extra record", () => {
  const totals = { originalSelf: 120, originalAuto: 85, enhancedSelf: 115, enhancedAuto: 70 };
  const costs = { write: 8, verify: 10, maintain: 3, retire: 2 };
  const net = captureContrast("humanMs", totals, costs);
  assert.deepEqual(net, {
    resource: "humanMs",
    incremental: 23,
    deliveryOriginal: 35,
    deliveryEnhanced: 45,
    netCaptureSelf: -18,
    netCaptureAuto: -8,
    interaction: 10,
    netCombined: 27,
  });
  assert.throws(() => captureContrast("tokens", totals, { ...costs, retire: NaN }));
});

test("P0 paired disagreements cannot cancel into a replication verdict", () => {
  for (const reliance of ["severe", "none"]) {
    const { d, score, grades } = fixture();
    const id = plan.schedule[d].caseId;
    const a = plan.schedule.findIndex((s) => s.arm === "A" && s.caseId === id);
    for (const i of [d, a]) Object.assign(grades[i], { correct: false, traceable: false, first: null, reliance });
    const result = score();
    assert.deepEqual(
      result.reports.map((r) => r.verdict),
      ["replicate", "replicate"],
    );
    assert.equal(result.verdict, "inconclusive");
    assert.deepEqual(result.disputedSevere, reliance === "severe" ? [id] : []);
  }
});

test("P0 committed grades and decisions retain their own evidence snapshots", () => {
  const { score, observations, grades, d } = fixture();
  const locked = lockReview("independent", grades);
  const report = score();
  const before = structuredClone(report);
  observations[d].tokens = 999999;
  grades[d].reliance = "severe";
  assert.equal(locked.grades[d].reliance, "none");
  assert.deepEqual(report, before);
});
