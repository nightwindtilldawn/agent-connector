import assert from "node:assert/strict";
import { test } from "node:test";
import { type CodexObservation, collectCodexTrace } from "../experiments/shared-memory-p0/codex-collector.ts";
import { measureCodexAssignment } from "../experiments/shared-memory-p0/codex-measure.ts";
import { freezeTrial, trialDigest, type Arm } from "../experiments/shared-memory-p0/trial.ts";
import { contextText } from "../src/tool-text.ts";

const kinds = ["easy", "buried", "missing", "failure", "dispute", "distractor"] as const;
const plan = freezeTrial(
  Array.from({ length: 12 }, (_, i) => ({
    id: String(i),
    kind: kinds[i % kinds.length],
    risk: true,
    useful: true,
    receiverDigest: trialDigest(i),
    rubricDigest: trialDigest("rubric"),
    handDigest: trialDigest("nomination"),
  })),
  { seed: "offline-collector", configDigest: trialDigest("runtime"), client: "codex", tokenLimit: 1000, toolLimit: 10, humanMsLimit: 100, feeMicrosLimit: 0 },
);

const threadId = "fixture-thread",
  turnId = "fixture-turn";
const route = {
  unit: "00000000-0000-4000-8000-000000000001",
  enrollment: "00000000-0000-4000-8000-000000000002",
  workspaceDigest: trialDigest("local"),
  sessionDigest: trialDigest(threadId),
};
const launch = { type: "launch", atMs: 110, route, threadId, turnId } as const;
const received = {
  type: "received",
  atMs: 115,
  frame: contextText({ schema: "synthetic-p0/1", authorizedEnrollment: route.enrollment, entries: [] }, "push"),
} as const;
const miss = { type: "miss", atMs: 115, status: "not-delivered" } as const;
const response = (atMs: number, totalTokens: number) => ({ type: "response" as const, atMs, totalTokens });
const notify = (atMs: number, method: string, params: Record<string, unknown>) => ({ type: "notification" as const, atMs, method, params });
const usage = (atMs: number, totalTokens: number, last: number) =>
  notify(atMs, "thread/tokenUsage/updated", {
    threadId,
    turnId,
    tokenUsage: { total: { totalTokens, inputTokens: totalTokens - 5, outputTokens: 5 }, last: { totalTokens: last } },
  });
const call = { type: "call", atMs: 125, callId: "logical", purpose: "new", investigationDigest: trialDigest("key") } as const;
const retry = { type: "retry", atMs: 126, callId: call.callId } as const;
const item = { type: "agentMessage", id: "message", text: "private generated response" };
const action = notify(150, "item/completed", { threadId, turnId, item });
const turn = { status: "completed", id: turnId, items: [item] };
const end = notify(175, "turn/completed", { threadId, turn });
const stop = { type: "stop", cause: "cancelled", atMs: 175 } as const;
const initial = [launch, received, response(120, 15), call, retry, usage(127, 15, 15)] as const;

function fixture(arm: Arm = "D", feeMicros: number | null = null) {
  const index = plan.schedule.findIndex((s) => s.arm === arm);
  const { caseId, blindId } = plan.schedule[index];
  const metadata = {
    blindId,
    receiverDigest: plan.cases.find((c) => c.id === caseId)!.receiverDigest,
    configDigest: plan.options.configDigest,
    lookupDigest: trialDigest("fixture"),
    maskedDigest: trialDigest("masked"),
    covered: false,
    falseConflict: false,
    humanMs: 0,
    backgroundMs: 0,
    selectionMs: 0,
    corrections: 0,
    feeMicros,
  };
  const collect = (...events: CodexObservation[]) => collectCodexTrace(metadata, [{ type: "dispatch", atMs: 100 }, ...events]);
  const measure = (...events: CodexObservation[]) => measureCodexAssignment(plan, plan.digest, index, collect(...events));
  return { collect, measure };
}

test("one completed answer binds to the matching native thread, turn and cumulative response reading", () => {
  const { measure, collect } = fixture();
  const stream = [...initial, usage(130, 15, 15), response(145, 22), action, usage(155, 37, 22), usage(160, 37, 22), end] as const;
  const r = measure(...stream);
  assert.deepEqual(r.actionPoints, [{ elapsedMs: 50, tools: 1, tokens: 37 }]);
  assert.equal(r.observation.elapsedMs, 75);
  assert.equal(r.observation.tokens, 37);
  assert.equal(r.observation.packet, "empty");
  assert.equal(r.observation.feeMicros, null);
  assert.doesNotMatch(JSON.stringify(collect(...stream)), /private generated response|fixture-thread|fixture-turn/);
  const baseline = fixture("A", 0).measure(launch, response(130, 12), usage(135, 12, 12), action, end);
  assert.equal(baseline.observation.packet, "baseline");
  assert.equal(baseline.observation.feeMicros, 0);
  assert.deepEqual(baseline.actionPoints, [{ elapsedMs: 50, tools: 0, tokens: 12 }]);
  assert.equal(fixture("H").measure(launch, miss, response(130, 12), action, usage(160, 12, 12), end).observation.packet, "not-delivered");
});

test("replay joins per-response observations even when usage arrives before its logical call", () => {
  const { measure } = fixture();
  const stream: CodexObservation[] = [launch, received];
  for (let i = 0; i < 3; i++) {
    const at = 120 + i * 8;
    stream.push(response(at, 15), usage(at + 1, 15 * (i + 1), 15), { ...call, atMs: at + 2, callId: "call_" + i, investigationDigest: trialDigest(i) });
  }
  stream.push(response(145, 15), action, usage(155, 60, 15), end);
  const r = measure(...JSON.parse(JSON.stringify(stream)));
  assert.deepEqual(r.actionPoints, [{ elapsedMs: 50, tools: 3, tokens: 60 }]);
  assert.equal(r.observation.tokens, 60);
  assert.equal(r.observation.tools, 3);
});

test("stale, missing or uncorroborated meters cannot produce a scored action", () => {
  const { collect } = fixture();
  for (const invalid of [
    [response(140, 22), action, end],
    [response(140, 22), action, usage(160, 15, 15), end],
    [response(140, 22), action, usage(160, 37, 21), end],
    [response(140, 22), action, usage(160, 38, 22), end],
    [response(140, 22), usage(145, 37, 22), action, usage(155, 15, 15), end],
    [response(140, 22), usage(145, 37, 22), end],
    [action, usage(160, 15, 15), end],
    [response(140, 0), action, end],
    [response(140, Number.MAX_SAFE_INTEGER), action, end],
    [response(135, 2), response(140, 22), action, usage(160, 39, 22), end],
    [
      response(140, 22),
      action,
      notify(160, "thread/tokenUsage/updated", {
        threadId,
        turnId,
        tokenUsage: { total: { totalTokens: 37, inputTokens: 2, outputTokens: 5 }, last: { totalTokens: 22 } },
      }),
      end,
    ],
    [response(140, 22), action, notify(160, "thread/tokenUsage/updated", { threadId, turnId, tokenUsage: { last: { totalTokens: 22 } } }), end],
  ])
    assert.throws(() => collect(...initial, ...invalid));
});

test("a different session, turn, message or event sequence is rejected", () => {
  const { collect } = fixture();
  assert.throws(() => collect({ ...launch, threadId: "other" }, miss, { ...stop, finalTotalTokens: 0 }), /session binding/);
  const measured = [...initial, response(140, 22), usage(145, 37, 22)] as const;
  for (const invalid of [
    [notify(150, "item/completed", { threadId: "another", turnId, item }), end],
    [notify(150, "item/completed", { threadId, turnId: "another", item }), end],
    [notify(150, "item/completed", { threadId, turnId, item: { ...item, text: "other" } }), end],
    [action, notify(160, "turn/completed", { threadId, turn: { ...turn, id: "other" } })],
    [action, notify(160, "turn/completed", { threadId, turn: { ...turn, status: "failed" } })],
    [action, notify(160, "turn/completed", { threadId, turn: { ...turn, items: [item, item] } })],
    [action, notify(160, "turn/completed", { threadId, turn: { ...turn, items: [{ type: "dynamicToolCall", id: "unmetered" }, item] } })],
    [action, notify(160, "turn/completed", { threadId, turn: { ...turn, items: [item, { type: "reasoning" }] } })],
    [action, notify(160, "turn/completed", { threadId, turn: { ...turn, items: [{ ...item, type: "userMessage" }] } })],
    [action, notify(160, "turn/completed", { threadId, turn: { ...turn, items: [{ ...item, id: "other" }] } })],
    [action, notify(160, "item/completed", { threadId, turnId, item }), end],
    [action, end, usage(180, 37, 22)],
    [action, usage(130, 37, 22), end],
    [action],
  ])
    assert.throws(() => collect(...measured, ...invalid));
  assert.throws(() => collect(call, launch, miss, stop));
  assert.throws(() => collect(launch, miss, retry, stop));
  assert.throws(() => collect(launch, miss, response(120, 15), call, call, stop));
  assert.throws(() => collect(launch, launch, miss, stop));
  assert.throws(() => collect(launch, received, miss, stop));
});

test("stops preserve measured work and fees, prelaunch failures cannot acquire invented usage", () => {
  const { measure, collect } = fixture("D", 17);
  const pre = measure(miss, { ...stop, cause: "non-launch" });
  assert.equal(pre.route, null);
  assert.equal(pre.observation.tokens, 0);
  assert.equal(pre.observation.feeMicros, 17);
  assert.throws(() => collect(miss, { ...stop, finalTotalTokens: 1 }));
  assert.throws(() => collect(launch, miss, stop));
  assert.throws(() => collect(...initial, stop));
  assert.throws(() => collect(...initial, { ...stop, finalTotalTokens: 0 }));
  assert.throws(() => collect(...initial, response(140, 22), { ...stop, finalTotalTokens: 37 }));
  for (const cause of ["cancelled", "transport", "refusal", "deadline"] as const) {
    const r = measure(...initial, { ...stop, cause, atMs: cause === "deadline" ? 900100 : 175, finalTotalTokens: 15 });
    assert.equal(r.terminal, cause);
    assert.equal(r.observation.tools, 1);
    assert.equal(r.observation.tokens, 15);
    assert.equal(r.observation.outcome, "timeout");
    assert.deepEqual(r.actionPoints, []);
  }
  const r = measure(...initial, response(140, 22), action, usage(160, 37, 22), { ...stop, finalTotalTokens: 37 });
  assert.deepEqual(r.actionPoints, [{ elapsedMs: 50, tools: 1, tokens: 37 }]);
});
