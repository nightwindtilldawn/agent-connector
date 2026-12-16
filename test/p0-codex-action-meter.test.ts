import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import {
  type CodexCollection,
  collectCodexAssignment,
  replayCodexAssignment,
  verifyCollectedLookup,
} from "../experiments/shared-memory-p0/codex-action-meter.ts";
import { type Arm, freezeTrial, trialDigest } from "../experiments/shared-memory-p0/trial.ts";
import { contextText } from "../src/tool-text.ts";

const kinds = ["easy", "buried", "missing", "failure", "dispute", "distractor"] as const;
const plan = freezeTrial(
  Array.from({ length: 12 }, (_, i) => ({
    id: String(i),
    kind: kinds[i % 6],
    risk: true,
    useful: true,
    rubricDigest: trialDigest("rubric"),
    handDigest: trialDigest(["rev"]),
    receiverDigest: trialDigest(i),
  })),
  { seed: "generated", client: "codex", configDigest: trialDigest("runtime"), tokenLimit: 100, toolLimit: 4, humanMsLimit: 10, feeMicrosLimit: 0 },
);
const body = "private generated evidence ⛅";
const key = { source: "src", revision: "rev", digest: createHash("sha256").update(body).digest("hex") };
const row = { ...key, visible: true, observedAt: 42, body };
const sources = { rows: [row], links: [] };
const unit = "00000000-0000-4000-8000-000000000001";
const enrollment = "00000000-0000-4000-8000-000000000002";
const prompt = "Resume review";
const threadId = "00000000-0000-7000-8000-000000000003";
const turnId = "turn";
const answer = JSON.stringify({ decision: "recheck", citations: [{ source: "src", revision: "rev" }] });
const packet = contextText({ schema: "synthetic-p0/1", authorizedEnrollment: enrollment, entries: [{ quote: body }] }, "push");
type Operation = "catalogue" | "read" | "denied" | "answer" | "early";

function fixture(arm: Arm = "D", steps: Operation[] = ["catalogue", "read", "answer"]) {
  const index = plan.schedule.findIndex((s) => s.arm === arm);
  const frame = arm === "A" ? null : packet;
  const events: { atMs: number; method: string; params: any }[] = [];
  const add = (method: string, params: object) => events.push({ atMs: 120 + 10 * events.length, method, params: { threadId, turnId, ...params } });
  const content = (frame ? [frame, prompt] : [prompt]).map((text) => ({ type: "text", text, text_elements: [] }));
  add("item/completed", { item: { type: "userMessage", content } });
  let totalTokens = 0;
  let last: object | null = null;
  const usage = steps.map((step, i) => {
    if (step === "answer" || step === "early") {
      last = { type: "agentMessage", id: "msg_" + i, text: step === "answer" ? answer : "early text" };
      add("item/completed", { item: last });
    } else {
      const callId = "call_" + i;
      const fields = {
        namespace: null,
        tool: step === "catalogue" ? "study_catalogue" : "study_lookup",
        arguments: step === "catalogue" ? {} : step === "denied" ? { ...key, source: "other" } : { ...key },
      };
      add("item/tool/call", { callId, ...structuredClone(fields) });
      const reply = step === "catalogue" ? { catalogue: [key], annotations: { links: [] } } : step === "denied" ? { found: false } : { found: true, row };
      const contentItems = [{ type: "inputText", text: JSON.stringify(reply) }];
      add("item/completed", { item: { type: "dynamicToolCall", id: callId, ...fields, success: true, status: "completed", contentItems } });
    }
    const delta = 10 + i;
    totalTokens += delta;
    add("thread/tokenUsage/updated", { tokenUsage: { total: { totalTokens }, last: { totalTokens: delta } } });
    return { total_tokens: delta };
  });
  add("turn/completed", { turn: { id: turnId, items: [structuredClone(last)], itemsView: "summary", error: null, status: "completed" } });
  events.at(-1)!.atMs = 400;
  const receiver = {
    threadId,
    turnId,
    prompt,
    frame,
    toolsDigest: trialDigest("inventory"),
    workspaceDigest: trialDigest("instance"),
    workspaceSnapshotDigest: trialDigest([]),
    boundAtMs: 110,
    requestAtMs: 125,
    terminalAtMs: 400,
    usage,
    events,
  };
  const record: CodexCollection = {
    unit,
    enrollment,
    receiver,
    frameExpected: frame,
    dispatchAtMs: 100,
    terminalAtMs: receiver.terminalAtMs,
    terminal: "finished",
    receiverDigest: plan.cases.find((c) => c.id === plan.schedule[index].caseId)!.receiverDigest,
    lookupDigest: trialDigest(sources),
    configDigest: plan.options.configDigest,
    covered: !!frame,
    falseConflict: false,
    humanMs: 0,
    corrections: 0,
    selectionMs: arm === "H" ? 30 : 0,
    backgroundMs: 1,
    feeMicros: 0,
  };
  const collect = () => collectCodexAssignment(plan, plan.digest, index, record);
  function replay() {
    const { trace, actions, evidenceDigest } = collect();
    verifyCollectedLookup(record, sources);
    const snapshot = { ...trace, maskedDigest: trialDigest(actions) };
    const receipt = replayCodexAssignment(plan, plan.digest, index, record, evidenceDigest, snapshot);
    return { actions, receipt, snapshot, evidenceDigest };
  }
  return { record, receiver, index, events, collect, replay };
}

test("bind serial actions to response totals before their matching cumulative snapshots, including across calls", () => {
  for (const arm of ["A", "H", "D"] as const) {
    const { events, replay } = fixture(arm, ["early", "catalogue", "denied", "read", "answer"]);
    events.splice(3, 0, structuredClone(events[2])); // repeated cumulative usage
    const { receipt, actions } = replay();
    assert.deepEqual(actions, ["early text", answer]);
    assert.deepEqual(receipt.actionPoints, [
      { elapsedMs: 30, tokens: 10, tools: 0 },
      { elapsedMs: 140, tokens: 60, tools: 3 },
    ]);
    assert.equal(receipt.observation.tokens, 60);
    assert.equal(receipt.observation.elapsedMs, 300);
    assert.equal(receipt.observation.packetBytes, arm === "A" ? 0 : Buffer.byteLength(packet));
    assert.equal(receipt.observation.selectionMs, arm === "H" ? 30 : 0);
    assert.equal(receipt.route?.sessionDigest, trialDigest(threadId));
    assert.doesNotMatch(JSON.stringify(receipt), /private generated|call_|early text|recheck/);
  }
  const { events, replay } = fixture("A", ["answer"]);
  [events[1].method, events[2].method] = [events[2].method, events[1].method];
  [events[1].params, events[2].params] = [events[2].params, events[1].params];
  assert.deepEqual(replay().receipt.actionPoints, [{ elapsedMs: 40, tokens: 10, tools: 0 }]);
});

test("require explicit judgments for repeated keys, preserving actual logical calls and excluding justified rechecks from repeats", () => {
  const { record, collect, replay } = fixture("H", ["read", "read", "read", "answer"]);
  assert.throws(collect, /unverified recheck/);
  record.rechecks = [
    { callId: "call_1", purpose: "verify" },
    { callId: "call_2", purpose: "repeat" },
  ];
  const { receipt } = replay();
  assert.equal(receipt.observation.tools, 3);
  assert.equal(receipt.observation.repeatedInvestigations, 1);
  record.rechecks = [...record.rechecks, { callId: "call_3", purpose: "verify" }];
  assert.throws(collect, /unused recheck/);
});

test("preserve dispatch, misses, unknown fees and all actions measured before interruption", () => {
  const { events, record, receiver, replay, collect } = fixture();
  events.pop();
  record.terminal = "transport";
  record.feeMicros = null;
  const interrupted = replay().receipt;
  assert.equal(interrupted.observation.outcome, "timeout");
  assert.equal(interrupted.actionPoints.length, 1);
  assert.equal(interrupted.observation.feeMicros, null);
  record.terminal = "deadline";
  assert.throws(collect);
  record.terminalAtMs = receiver.terminalAtMs = record.dispatchAtMs + plan.capMs;
  assert.equal(replay().receipt.observation.elapsedMs, plan.capMs);
  record.receiver = null;
  record.terminal = "non-launch";
  record.covered = false;
  const stopped = replay().receipt;
  assert.equal(stopped.route, null);
  assert.equal(stopped.observation.packet, "not-delivered");
  assert.equal(stopped.observation.outcome, "not-started");
  assert.equal(stopped.observation.tokens, 0);
  record.miss = "refused";
  assert.equal(replay().receipt.observation.packet, "refused");
  delete record.miss;
  record.frameExpected = null;
  assert.equal(replay().receipt.observation.packet, "not-requested");
});

test("all interruptions require closure even when every call has a matching cumulative usage reading", () => {
  for (const terminal of ["deadline", "transport", "cancelled", "refusal"] as const) {
    for (const operation of ["catalogue", "read", "denied"] as const) {
      const { record, receiver, events, replay, collect } = fixture("A", [operation]);
      events.pop();
      record.terminal = terminal;
      if (terminal === "deadline") record.terminalAtMs = receiver.terminalAtMs = record.dispatchAtMs + plan.capMs;
      const closed = replay().receipt;
      assert.equal(closed.terminal, terminal);
      assert.equal(closed.observation.tools, 1);
      assert.equal(closed.observation.tokens, 10);
      events.splice(2, 1); // Leave the request and the usage snapshot, remove only the closure.
      const original = structuredClone(record);
      assert.throws(collect, /unclosed tool call/);
      assert.deepEqual(record, original);
    }
  }
});

test("reject foreign effects, missing or reordered measurements, unmatched tool replies and drift in bindings or budget", () => {
  const corruptions: ((input: ReturnType<typeof fixture>) => void)[] = [
    ({ events }) => {
      events[0].params.item.content[0].text += "x";
    },
    ({ events }) => {
      events[1].params.threadId = "other";
    },
    ({ events }) => {
      events[3].params.turnId = "other";
    },
    ({ events }) => {
      events[4].params.tool = "unknown";
    },
    ({ events }) => {
      events[4].params.callId = events[1].params.callId;
    },
    ({ events }) => {
      events[4].params.arguments.secret = 1;
    },
    ({ events }) => {
      events[5].params.item.arguments.source = "other";
    },
    ({ events }) => {
      events[5].params.item.success = false;
    },
    ({ events }) => {
      events[6].params.tokenUsage.total.totalTokens++;
    },
    ({ events }) => {
      events[3].params.tokenUsage.last.totalTokens++;
    },
    ({ events }) => {
      events.splice(3, 1);
    },
    ({ events }) => {
      events.splice(7, 1);
    },
    ({ events }) => {
      events.at(-1)!.params.turn.items[0].text = "changed";
    },
    ({ events }) => {
      events.push(structuredClone(events.at(-1)!));
    },
    ({ events }) => {
      events[4].atMs = events[3].atMs - 1;
    },
    ({ receiver }) => {
      receiver.usage[0].total_tokens = 11;
    },
    ({ receiver }) => {
      receiver.requestAtMs = 100;
    },
    ({ record, receiver }) => {
      record.terminalAtMs = receiver.terminalAtMs = 500;
    },
    ({ record }) => {
      record.terminalAtMs++;
    },
    ({ record }) => {
      record.feeMicros = 1;
    },
    ({ record }) => {
      record.humanMs = 11;
    },
    ({ record }) => {
      record.frameExpected = null;
    },
    ({ record }) => {
      record.configDigest = trialDigest("other");
    },
  ];
  for (const change of corruptions) {
    const f = fixture();
    change(f);
    assert.throws(f.collect, String(change));
  }
  const f = fixture("A");
  f.record.frameExpected = packet;
  assert.throws(f.collect, /baseline/);
  const g = fixture("H", ["read", "answer"]);
  g.events.at(-1)!.atMs = g.receiver.terminalAtMs = g.record.terminalAtMs = 1_000_000;
  assert.throws(g.collect, /budget/);
});

test("replay checks independently retained raw observations, full tool replies and normalized trace integrity", () => {
  const { record, index, replay, events } = fixture("D", ["catalogue", "denied", "read", "answer"]);
  const { snapshot, evidenceDigest } = replay();
  const audit = () => replayCodexAssignment(plan, plan.digest, index, record, evidenceDigest, snapshot);
  snapshot.backgroundMs++;
  assert.throws(audit, /trace drift/);
  snapshot.backgroundMs--;
  events[2].params.item.durationMs = 2;
  assert.throws(audit, /commitment/);
  for (const i of [2, 5, 8]) {
    const part = events[i].params.item.contentItems[0];
    const original = part.text;
    part.text = JSON.stringify({ ...JSON.parse(original), extra: "unexpected" });
    assert.throws(() => verifyCollectedLookup(record, sources), /reply drift/);
    part.text = original;
  }
  assert.throws(() => verifyCollectedLookup(record, { ...sources, checks: [] }), /commitment/);
});
