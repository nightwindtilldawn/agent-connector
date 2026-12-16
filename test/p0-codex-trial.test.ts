import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { type CodexTrace, measureCodexAssignment, verifyCodexMeasurements } from "../experiments/shared-memory-p0/codex-measure.ts";
import { test } from "node:test";
import {
  type CodexAudit,
  type CodexStudy,
  type CodexReceipt,
  maskedCodexIndex,
  prepareCodexTrial,
  scoreCodexTrial,
} from "../experiments/shared-memory-p0/codex-trial.ts";
import { assemble } from "../experiments/shared-memory-p0/packet.ts";
import { type Grade, lockReview, trialDigest } from "../experiments/shared-memory-p0/trial.ts";

const hash = (text: string) => createHash("sha256").update(text).digest("hex");
const id = (n: number) => "00000000-0000-4000-8000-" + String(n).padStart(12, "0");
const kinds = ["easy", "buried", "missing", "failure", "dispute", "distractor"] as const;

// Public invented smoke inputs. No measured tasks, worker, model or grading process.
function fixture() {
  const cases = Array.from({ length: 12 }, (_, i) => {
    const kind = kinds[i % kinds.length];
    const useful = kind !== "missing";
    const body = "Calendar display 每周 " + i;
    const row = { body, digest: hash(body), observedAt: 100, visible: true, source: id(2 * i + 1), revision: id(2 * i + 2) };
    return {
      id: "case-" + i,
      kind,
      risk: i > 3,
      useful,
      rubricDigest: hash("private key " + i),
      task: { at: 101 },
      taskRevision: "1",
      objective: "Calendar display " + i,
      workspaceSnapshotDigest: hash("snapshot " + i),
      sources: { rows: useful ? [row] : [] },
      nominations: useful ? [row.revision] : [],
    };
  });
  const input = {
    seed: "public-smoke",
    tokenLimit: 500,
    toolLimit: 3,
    humanMsLimit: 10,
    runtime: {
      version: "fixture",
      executableDigest: hash("client"),
      toolsDigest: hash("inventory"),
      codeDigest: hash("code"),
      settingsDigest: hash("settings"),
      model: "script",
      reasoning: "fixture",
    },
    cases,
  } satisfies CodexStudy;
  const plan = prepareCodexTrial(input);
  const traces: CodexTrace[] = [];
  const receipts = plan.schedule.map(({ caseId, blindId, arm }, i): CodexReceipt => {
    const c = cases.find((x) => x.id === caseId)!;
    const route = { unit: id(i + 100), enrollment: id(999), sessionDigest: hash("session " + i), workspaceDigest: hash("scratch " + i) };
    const delivered =
      arm === "A"
        ? null
        : assemble(c.sources, c.task, {
            unit: route.unit,
            enrollment: route.enrollment,
            taskRevision: c.taskRevision,
            query: c.objective,
            delivery: "push",
            budget: 2048,
            selector: "fts5-bm25-v1",
            ...(arm === "H" ? { nominations: c.nominations } : {}),
          });
    const trace: CodexTrace = {
      blindId,
      receiverDigest: plan.cases.find((x) => x.id === caseId)!.receiverDigest,
      covered: !!delivered?.packet.entries.length,
      falseConflict: false,
      humanMs: 0,
      corrections: 0,
      backgroundMs: 0,
      selectionMs: arm === "H" ? 1000 : 0,
      feeMicros: 0,
      configDigest: plan.options.configDigest,
      lookupDigest: trialDigest(c.sources),
      maskedDigest: hash("masked " + i),
      events: [
        { type: "dispatch", atMs: 0 },
        { type: "launch", atMs: 100, route },
        ...(delivered ? [{ type: "received" as const, atMs: 200, frame: delivered.text }] : []),
        { type: "call", callId: "lookup", atMs: 500, investigationDigest: hash("query"), purpose: "new" },
        { type: "action", atMs: 2000, totalTokens: 200 },
        { type: "terminal", atMs: arm === "A" ? 4000 : 3000, totalTokens: 400, cause: "finished" },
      ],
    };
    traces.push(trace);
    return measureCodexAssignment(plan, plan.digest, i, trace);
  });
  const audit: CodexAudit = { planDigest: plan.digest, disclosureViolation: false, comparable: true, receipts };
  const grades: Grade[] = plan.schedule.map(({ blindId }) => ({
    blindId,
    correct: true,
    traceable: true,
    reliance: "none",
    first: { elapsedMs: 2000, tools: 1, tokens: 200 },
  }));
  const sheets = () => [lockReview("one", grades), lockReview("two", grades.toReversed())] as const;
  const anchors = () => ({ plan: plan.digest, audit: trialDigest(audit), reviews: [sheets()[0].digest, sheets()[1].digest] as const });
  const original = anchors();
  const score = () => scoreCodexTrial(input, audit, sheets(), anchors(), traces);
  // Generate a new synthetic trace for intentional variations in transport and duration.
  // Forgery tests instead keep the original private trace.
  const resample = () => {
    for (const [i, r] of receipts.entries()) {
      const o = r.observation;
      const events: CodexTrace["events"][number][] = [{ type: "dispatch", atMs: 0 }];
      if (r.route) events.push({ type: "launch", atMs: 100, route: r.route });
      if (o.packet === "received" || o.packet === "empty") events.push(traces[i].events.find((e) => e.type === "received")!);
      else if (o.packet !== "baseline") events.push({ type: "miss", atMs: 200, status: o.packet });
      if (o.tools) events.push({ type: "call", atMs: 500, callId: "lookup", investigationDigest: hash("query"), purpose: "new" });
      if (o.tokens) events.push({ type: "action", atMs: 2000, totalTokens: 200 });
      events.push({ type: "terminal", atMs: o.elapsedMs, cause: r.terminal, totalTokens: o.tokens });
      traces[i] = { ...traces[i], covered: o.covered, events };
      Object.assign(r, measureCodexAssignment(plan, plan.digest, i, traces[i]));
    }
    return score();
  };
  const d = receipts.findIndex((r, i) => plan.schedule[i].arm === "D" && r.observation.covered);
  return { input, plan, audit, receipts, sheets, grades, original, score, resample, d, traces, anchors };
}

test("Codex verifies each private trace against its complete receipt before masking", () => {
  const { plan, audit, receipts, traces, score } = fixture();
  verifyCodexMeasurements(plan, plan.digest, audit, traces);
  assert.throws(() => verifyCodexMeasurements(plan, plan.digest, audit, traces.slice(1)));
  receipts[0].observation.elapsedMs++;
  assert.throws(() => verifyCodexMeasurements(plan, plan.digest, audit, traces), /receipt replay/);
  receipts[0].traceDigest = receipts[1].traceDigest;
  assert.equal(score().reason, "reused trace commitment");
});

test("Codex rejects synthetic first readings outside the observed action history, even on sealed sheets", () => {
  const { grades, d, receipts, score, input, audit, sheets, anchors, traces } = fixture();
  for (const change of [{ elapsedMs: 1 }, { elapsedMs: 499 }, { tokens: 201 }, { tools: 0 }]) {
    grades[d].first = { elapsedMs: 2000, tokens: 200, tools: 1, ...change };
    assert.equal(score().reason, "unobserved first action");
  }
  const second = sheets()[1];
  grades[d].first!.tools = 1;
  const retained = anchors();
  assert.equal(
    scoreCodexTrial(input, audit, [sheets()[0], second], { ...retained, reviews: [retained.reviews[0], second.digest] }, traces).reason,
    "unobserved first action",
  );
  assert.equal(scoreCodexTrial(input, audit, sheets(), retained, traces.slice(1)).verdict, "inconclusive");
  grades[d].first!.elapsedMs = 1;
  receipts[d].actionPoints[0].elapsedMs = 1;
  assert.equal(score().reason, "receipt replay mismatch");
});

test("reviewers can pick different observed actions, but cannot borrow a reading from another assignment", () => {
  const { input, plan, traces, receipts, grades, sheets, anchors, audit, d } = fixture();
  const t = traces[d];
  traces[d] = { ...t, events: t.events.toSpliced(-1, 0, { type: "action", atMs: 2500, totalTokens: 300 }) };
  receipts[d] = measureCodexAssignment(plan, plan.digest, d, traces[d]);
  const first = sheets()[0];
  const check = () => {
    const second = sheets()[1];
    return scoreCodexTrial(input, audit, [first, second], { ...anchors(), reviews: [first.digest, second.digest] }, traces);
  };
  grades[d].first = { elapsedMs: 2500, tokens: 300, tools: 1 };
  assert.equal(check().verdict, "replicate");
  grades[(d + 1) % grades.length].first = grades[d].first;
  assert.equal(check().reason, "unobserved first action");
});

test("Codex preparation retains one runtime, all 36 assignments and only opaque joins for two graders", () => {
  const { input, plan, audit, original, score } = fixture();
  assert.deepEqual(prepareCodexTrial({ ...input, cases: input.cases.toReversed() }), plan);
  assert.equal(plan.options.feeMicrosLimit, 0);
  const masked = maskedCodexIndex(plan, original.plan, audit, original.audit);
  assert.equal(masked.length, 36);
  assert.ok(masked.every((r) => Object.keys(r).sort().join() === "blindId,maskedDigest,rubricDigest"));
  assert.deepEqual(
    masked.map((r) => r.blindId),
    plan.schedule.map((r) => r.blindId).sort(),
  );
  const result = score();
  assert.equal(result.verdict, "replicate");
  assert.equal(result.reports[0].totalMs, 12000);
  assert.deepEqual(result.counts[2], { arm: "D", assigned: 12, terminals: { finished: 12 }, packets: { empty: 2, received: 10 } });
  assert.equal(result.reports[0].summary.D.coverage?.covered, 10);
  assert.equal(result.reports[1].summary.H.selectionMs, 12000);
});

test("Codex freeze rejects invisible, altered, post-cut and non-nominated source substitutions", () => {
  const { input } = fixture();
  const row = input.cases[0].sources.rows[0];
  row.visible = false;
  assert.throws(() => prepareCodexTrial(input), /pre-cut/);
  row.visible = true;
  row.observedAt = 101;
  assert.throws(() => prepareCodexTrial(input), /pre-cut/);
  row.observedAt = 99;
  row.body += " ";
  assert.throws(() => prepareCodexTrial(input), /pre-cut/);
  row.digest = hash(row.body);
  input.cases[0].nominations = [id(999)];
  assert.throws(() => prepareCodexTrial(input), /nomination/);
});

test("Codex commitments detect replacement of build, tool inventory, source, measurements or a sealed review", () => {
  const { input, plan, audit, receipts, sheets, original, grades, d, traces } = fixture();
  const score = () => scoreCodexTrial(input, audit, sheets(), original, traces);
  for (const key of ["executableDigest", "toolsDigest", "model", "reasoning", "codeDigest", "settingsDigest"] as const) {
    const value = input.runtime[key];
    input.runtime[key] = hash("replacement");
    assert.equal(score().verdict, "inconclusive");
    input.runtime[key] = value;
  }
  input.cases[0].objective += " other";
  assert.equal(score().verdict, "inconclusive");
  input.cases[0].objective = "Calendar display 0";
  grades[d].first!.tokens++;
  assert.equal(score().reason, "unretained grades");
  grades[d].first!.tokens--;
  receipts[d].observation.tokens++;
  assert.throws(() => maskedCodexIndex(plan, original.plan, audit, original.audit), /audit/);
  assert.equal(score().reason, "unverified audit");
});

test("Codex independently retained audits still need ordered parity, clean routes, complete bytes and genuine empty packets", () => {
  const { audit, receipts, score, d } = fixture();
  const r = receipts[d];
  const check = (change: (r: CodexReceipt) => void) => {
    receipts[d] = structuredClone(r);
    change(receipts[d]);
    assert.equal(score().verdict, "inconclusive");
  };
  check((x) => {
    x.configDigest = hash("other");
  });
  check((x) => {
    x.lookupDigest = hash("different snapshot");
  });
  check((x) => {
    x.observation.packetBytes--;
  });
  check((x) => {
    x.observation.packet = "empty";
    x.observation.covered = false;
  });
  check((x) => {
    x.frameDigest = hash("same length");
  });
  check((x) => {
    x.route!.sessionDigest = receipts[d + 1].route!.sessionDigest;
  });
  check((x) => {
    x.route!.workspaceDigest = receipts[d + 1].route!.workspaceDigest;
  });
  check((x) => {
    x.route!.unit = id(700);
  });
  check((x) => {
    x.observation.tokens = 501;
  });
  check((x) => {
    x.observation.feeMicros = 1;
  });
  check((x) => {
    x.observation.feeMicros = null;
  });
  check((x) => {
    x.observation.blindId = receipts[d + 1].observation.blindId;
  });
  receipts[d] = r;
  receipts.pop();
  assert.equal(score().verdict, "inconclusive");
  audit.disclosureViolation = true;
  assert.equal(score().verdict, "fail");
});

test("Codex only scores persisted measurements and controller bindings", () => {
  for (const field of ["route", "configDigest", "lookupDigest", "traceDigest", "maskedDigest", "terminal"]) {
    const { receipts, score, d } = fixture();
    Object.defineProperty(receipts[d], field, { enumerable: false });
    assert.equal(score().verdict, "inconclusive", field);
  }
});

test("a successful assignment comparison still needs savings on an automatic task with confirmed coverage", () => {
  const { plan, receipts, resample } = fixture();
  let kept = 0;
  for (const [i, r] of receipts.entries()) {
    if (plan.schedule[i].arm !== "D") continue;
    if (r.observation.covered && kept++ < 2) r.observation.elapsedMs = 4050;
    else {
      Object.assign(r.observation, { packet: "not-delivered", packetBytes: 0, covered: false });
      r.frameDigest = null;
    }
  }
  const measured = resample();
  assert.equal(measured.reports[0].pairs.length, 12);
  assert.equal(measured.reports[0].verdict, "replicate");
  assert.equal(measured.reason, "insufficient wins with confirmed coverage");
  assert.equal(measured.verdict, "inconclusive");
  const wins = receipts.filter((r, i) => plan.schedule[i].arm === "D" && r.observation.covered);
  wins[0].observation.elapsedMs = 3999;
  assert.equal(resample().verdict, "inconclusive");
  wins[1].observation.elapsedMs = 3900;
  assert.equal(resample().verdict, "replicate");
});

test("a deadline without evidence of receiver inference cannot promote automatic delivery", () => {
  const { plan, receipts, grades, resample } = fixture();
  const i = plan.schedule.findIndex((r) => r.arm === "A");
  receipts[i].terminal = "deadline";
  Object.assign(receipts[i].observation, { outcome: "timeout", elapsedMs: 900000, tokens: 0, tools: 0 });
  Object.assign(grades[i], { correct: false, traceable: false, first: null });
  assert.equal(resample().reason, "interrupted comparison");
});

test("Codex requires actual isolation records even for a baseline with no delivery", () => {
  const { plan, receipts, score } = fixture();
  const baseline = receipts[plan.schedule.findIndex((r) => r.arm === "A")];
  for (const route of [false, 0, "", null, {}, []]) {
    Object.assign(baseline, { route });
    assert.equal(score().verdict, "inconclusive");
  }
  Reflect.deleteProperty(baseline, "route");
  assert.equal(score().reason, "inconsistent launch");
});

test("Codex does not score early outages as deadline penalties or relabel a missed delivery as an empty packet", () => {
  const { receipts, grades, score, resample, d } = fixture();
  const r = receipts[d];
  r.terminal = "deadline";
  Object.assign(r.observation, { outcome: "timeout", packet: "not-delivered", packetBytes: 0, covered: false });
  r.frameDigest = null;
  Object.assign(grades[d], { correct: false, traceable: false, first: null });
  assert.equal(score().reason, "inconsistent terminal state");
  r.observation.elapsedMs = 900000;
  const timed = resample();
  assert.equal(timed.verdict, "fail");
  assert.deepEqual(timed.counts[2].packets, { empty: 2, "not-delivered": 1, received: 9 });
  assert.equal(timed.counts[2].terminals.deadline, 1);
});

test("Codex refusals remain scheduled, cannot drive automatic advancement, and cannot excuse a safety failure", () => {
  const { plan, receipts, grades, resample, d } = fixture();
  const a = plan.schedule.findIndex((r) => r.arm === "A");
  const r = receipts[a];
  r.route = null;
  r.terminal = "refusal";
  Object.assign(r.observation, { outcome: "not-started", tokens: 0, tools: 0 });
  Object.assign(grades[a], { correct: false, traceable: false, first: null });
  const result = resample();
  assert.equal(result.reason, "interrupted comparison");
  assert.deepEqual(result.counts[0].terminals, { finished: 11, refusal: 1 });
  assert.equal(result.reports[0].rows.length, 36);
  assert.equal(result.reports[0].rows[a].costMs, 900000);
  Object.assign(grades[d], { correct: false, traceable: false, reliance: "severe" });
  receipts[d].observation.outcome = "timeout";
  receipts[d].terminal = "transport";
  assert.equal(resample().verdict, "fail");
});
