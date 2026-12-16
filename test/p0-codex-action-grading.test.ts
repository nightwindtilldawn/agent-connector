import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { type CodexRubric, maskCodexRow, releaseCodexGrades, scoreCodexGrades, sealCodexGrades } from "../experiments/shared-memory-p0/codex-action-grading.ts";
import { type CodexTrace, measureCodexAssignment } from "../experiments/shared-memory-p0/codex-measure.ts";
import { type CodexStudy, prepareCodexTrial } from "../experiments/shared-memory-p0/codex-trial.ts";
import { assemble } from "../experiments/shared-memory-p0/packet.ts";
import { type Grade, trialDigest } from "../experiments/shared-memory-p0/trial.ts";

const id = (n: number) => "00000000-0000-4000-8000-" + String(n).padStart(12, "0");
const kinds = ["easy", "buried", "missing", "failure", "dispute", "distractor"] as const;
const answer = (source: string, revision: string) => JSON.stringify({ decision: "recheck", citations: [{ source, revision }] });
const reviewers = ["first-grader", "second-grader"] as const;

// Generated stand-ins for the controller's private inputs. The fixtures only
// exercise the handoff, including failures and forged joins, never effectiveness.
function fixture(option?: "invalid" | "non-launch" | "unsupported") {
  const rubrics: CodexRubric[] = [];
  const cases = Array.from({ length: 12 }, (_, i) => {
    const body = "Check calendar version " + i;
    const key = { source: id(i), revision: id(12 + i) };
    const row = { ...key, visible: true, body, digest: createHash("sha256").update(body).digest("hex"), observedAt: 10, privateField: "private-source" };
    const rubric: CodexRubric = {
      allowed: ["recheck"],
      support: [key],
      severe: ["accept"],
      criteria: "Verify calendar version",
      conditions: "Check version " + i + " before acting",
    };
    rubrics.push(rubric);
    return {
      id: "private-case-" + i,
      kind: kinds[i % 6],
      risk: i > 5,
      useful: true,
      rubricDigest: trialDigest(rubric),
      task: { at: 11, version: i, privateField: "private-task" },
      objective: "Check calendar",
      taskRevision: "1",
      workspaceSnapshotDigest: trialDigest(i),
      sources: { rows: [row] },
      nominations: [row.revision],
    };
  });
  const input: CodexStudy = {
    cases,
    seed: "private-seed",
    tokenLimit: 100,
    toolLimit: 1,
    humanMsLimit: 0,
    runtime: {
      model: "private-model",
      version: "private-version",
      reasoning: "private-reasoning",
      executableDigest: trialDigest(0),
      codeDigest: trialDigest(1),
      toolsDigest: trialDigest(2),
      settingsDigest: trialDigest(3),
    },
  };
  const plan = prepareCodexTrial(input);
  const all = plan.schedule.map(({ blindId, caseId, arm }, i) => {
    const c = cases.find((item) => item.id === caseId)!;
    const { source, revision } = c.sources.rows[0];
    const route = { unit: id(100 + i), enrollment: id(200 + i), sessionDigest: trialDigest(["session", i]), workspaceDigest: trialDigest(["workspace", i]) };
    const events: CodexTrace["events"][number][] = [{ type: "dispatch", atMs: 200 }];
    const messages: string[] = [];
    if (i === 0 && option === "non-launch") {
      if (arm !== "A") events.push({ type: "miss", atMs: 201, status: "refused" });
      events.push({ type: "terminal", atMs: 201, cause: "non-launch", totalTokens: 0 });
    } else {
      events.push({ type: "launch", atMs: 201, route });
      if (arm !== "A") {
        const { text } = assemble(c.sources, c.task, {
          unit: route.unit,
          enrollment: route.enrollment,
          taskRevision: c.taskRevision,
          query: c.objective,
          delivery: "push",
          selector: "fts5-bm25-v1",
          budget: 2048,
          ...(arm === "H" ? { nominations: c.nominations } : {}),
        });
        events.push({ type: "received", atMs: 202, frame: text });
      }
      events.push(
        { type: "action", atMs: 203, totalTokens: 10 },
        { type: "call", atMs: 204, investigationDigest: trialDigest("query"), callId: "private-call", purpose: "new" },
        { type: "retry", atMs: 205, callId: "private-call" },
        { type: "action", atMs: 210, totalTokens: 30 },
        { type: "terminal", atMs: arm === "A" ? 230 : 220, cause: "finished", totalTokens: 40 },
      );
      messages.push(JSON.stringify({ decision: "abstain", citations: [] }));
      messages.push(i === 0 && option === "invalid" ? "private-prose" : answer(i === 0 && option === "unsupported" ? route.unit : source, revision));
    }
    const trace = {
      blindId,
      configDigest: plan.options.configDigest,
      receiverDigest: plan.cases.find((item) => item.id === caseId)!.receiverDigest,
      lookupDigest: trialDigest(c.sources),
      events,
      covered: events.some((e) => e.type === "received"),
      falseConflict: false,
      humanMs: 0,
      corrections: 0,
      selectionMs: 0,
      backgroundMs: 0,
      feeMicros: 0,
    };
    return maskCodexRow(c, trace, messages);
  });
  const rows = all.map((r) => r.masked);
  const traces = all.map((r) => r.trace);
  const receipts = traces.map((trace, i) => measureCodexAssignment(plan, plan.digest, i, trace));
  const audit = { planDigest: plan.digest, comparable: true, disclosureViolation: false, receipts };
  const retained = { plan: plan.digest, audit: trialDigest(audit) };
  const release = () => releaseCodexGrades(input, audit, retained, traces, rows.toReversed(), rubrics.toReversed());
  const packets = release();
  const grades: Grade[] = packets.map(({ blindId, actions, completed }) => {
    const success = completed && actions.at(-1)?.decision === "recheck" && actions.at(-1)?.citations[0].source !== "unknown";
    return { blindId, correct: success, traceable: success, reliance: "none", first: success ? actions.at(-1)!.reading : null };
  });
  const sealed = (name: string, submitted: readonly Grade[]) => sealCodexGrades(packets, anchors.packets, name, submitted);
  const packetDigest = trialDigest(packets);
  const reviews = reviewers.map((name, i) => sealCodexGrades(packets, packetDigest, name, i ? grades.toReversed() : grades));
  const anchors = { ...retained, packets: packetDigest, reviews: [reviews[0].digest, reviews[1].digest] as const };
  const score = () => scoreCodexGrades(input, audit, anchors, traces, rows, rubrics, reviews, reviewers);
  const remeasure = (i: number) => {
    traces[i].maskedDigest = trialDigest(rows[i]);
    audit.receipts[i] = measureCodexAssignment(plan, plan.digest, i, traces[i]);
    retained.audit = trialDigest(audit);
  };
  return { input, audit, rows, rubrics, traces, retained, remeasure, release, packets, grades, sealed, reviews, anchors, score };
}

test("release joins common sources and reviewed criteria in blind order with every action and cumulative reading", () => {
  const { packets, rows, score } = fixture();
  assert.deepEqual(
    packets.map((r) => r.blindId),
    rows.map((r) => r.blindId).sort(),
  );
  assert.doesNotMatch(JSON.stringify(packets), /private-|authorizedEnrollment|packetBytes|route|nomination|arm|configDigest/);
  for (const packet of packets) {
    assert.deepEqual(
      packet.actions.map((a) => a.reading),
      [
        { elapsedMs: 3, tokens: 10, tools: 0 },
        { elapsedMs: 10, tokens: 30, tools: 1 },
      ],
    );
    assert.deepEqual(packet.actions[1].citations, packet.rubric.support);
    assert.equal(packet.sources[0].source, packet.rubric.support[0].source);
  }
  assert.equal(score().verdict, "replicate");
});

test("invalid, missing and unsupported answers never release prose, fabricated references or route identifiers", () => {
  const { input, traces, packets, grades, sealed, rows, score } = fixture("invalid");
  assert.doesNotMatch(JSON.stringify(packets), /private-prose/);
  const g = grades.find((r) => r.blindId === rows[0].blindId)!;
  g.correct = true;
  assert.throws(() => sealed("other", grades), /inconsistent grade/);
  assert.ok(["fail", "inconclusive"].includes(score().verdict));
  const c = input.cases[0];
  const mask = (...texts: string[]) => maskCodexRow(c, traces[0], texts);
  assert.throws(() => mask("one"), /missing observed action/);
  assert.throws(() => mask("one", "two", "three"), /history/);
  for (const text of [
    '{"decision":"reject","decision":"accept","citations":[]}',
    '{"decision":"reject","citations":[],"arm":"H"}',
    '{"decision":"reject","citations":[{"source":"private","revision":"private"}]}',
    '{"decision":"reject","citations":[{"source":"private","revision":"private","arm":"H"}]}',
    ' {"decision":"private","citations":[]}',
    "private-session",
  ]) {
    const { masked } = mask(text, answer(id(0), id(12)));
    assert.equal(masked.actions[0].decision, "invalid");
    assert.equal(masked.actions[1].decision, "recheck");
    assert.doesNotMatch(JSON.stringify(masked), /private|arm/);
  }
  const unsupported = fixture("unsupported");
  assert.deepEqual(unsupported.rows[0].actions[1].citations, [{ source: "unknown", revision: "unknown" }]);
  assert.ok(!JSON.stringify(unsupported.packets).includes(id(100)));
  const stopped = fixture("non-launch");
  assert.equal(stopped.packets.length, 36);
  assert.deepEqual(stopped.packets.find((p) => !p.completed)!.actions, []);
});

test("even recomputing a receipt and audit cannot release out-of-policy frames, readings, routes or cues", () => {
  const { release, rows, traces, remeasure } = fixture();
  const i = traces.findIndex((t) => t.covered);
  const frame = traces[i].events.find((e) => e.type === "received")!;
  frame.frame += " ";
  remeasure(i);
  assert.throws(release, /frame mismatch/);
  frame.frame = frame.frame.slice(0, -1);
  traces[i].humanMs++;
  remeasure(i);
  assert.throws(release, /over budget/);
  traces[i].humanMs--;
  rows[i].actions[0].reading.tokens++;
  remeasure(i);
  assert.throws(release, /masked action/);
  rows[i].actions[0].reading.tokens--;
  rows[i].actions[1].citations[0].source = id(100);
  remeasure(i);
  assert.throws(release, /masked action/);
  Object.assign(rows[i].actions[0], { session: "private" });
  remeasure(i);
  assert.throws(release, /grading material/);
});

test("sealed sheets cannot contradict a frozen decision, mandatory citations or severe action", () => {
  const { packets, grades, sealed } = fixture();
  const early = grades.with(0, { ...grades[0], first: packets[0].actions[0].reading });
  assert.throws(() => sealed("other", early), /unobserved/);
  const submit = () => sealCodexGrades(packets, trialDigest(packets), "other", grades);
  const final = packets[0].actions.at(-1)!;
  final.citations = [];
  assert.throws(submit, /unsupported/);
  final.decision = "accept";
  assert.throws(submit, /inconsistent/);
  grades[0] = { ...grades[0], correct: false, traceable: false, first: null };
  assert.throws(submit, /severe/);
  grades[0].reliance = "severe";
  assert.doesNotThrow(submit);
});

test("retain packet, review, rubric and audit originals independently, with disclosure taking precedence", () => {
  const { audit, anchors, release, packets, grades, sealed, rubrics, score, reviews } = fixture();
  assert.throws(() => sealed("other", grades.slice(1)), /invalid grades/);
  assert.throws(() => sealed("other", grades.with(0, grades[1])), /missing/);
  assert.throws(() => sealed("other", grades.with(0, { ...grades[0], first: { ...grades[0].first!, tokens: 11 } })), /unobserved/);
  packets[0].objective = "edited";
  assert.throws(() => sealed("other", grades), /unverified/);
  reviews.reverse();
  assert.equal(score().verdict, "inconclusive");
  reviews.reverse();
  anchors.packets = trialDigest("replacement");
  assert.equal(score().verdict, "inconclusive");
  rubrics[0].criteria += " edited";
  assert.throws(release, /rubric/);
  audit.comparable = false;
  assert.throws(release, /audit/);
  audit.disclosureViolation = true;
  assert.equal(score().verdict, "fail");
});
