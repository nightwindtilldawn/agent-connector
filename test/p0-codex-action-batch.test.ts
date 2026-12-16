import assert from "node:assert/strict";
import { test } from "node:test";
import {
  actionPanel,
  auditAction,
  freezeActionPractice,
  openActionSlot,
  replayActions,
  type ActionRecord,
} from "../experiments/shared-memory-p0/codex-action-controller.ts";
import type { CodexAction } from "../experiments/shared-memory-p0/codex-wire.ts";
import { trialDigest } from "../experiments/shared-memory-p0/trial.ts";

const code = trialDigest("offline test code");
const panel = actionPanel(code).digest;
const seed = trialDigest("published exercise");
type Batch = ReturnType<typeof freezeActionPractice>;
const id = (n: number) => "00000000-0000-4000-8000-" + String(n).padStart(12, "0");

// Construct native-shaped transcripts without a client, transport or model.
// Tool replies come from the real per-slot catalogue and read closures.
function observe(batch: Batch, i: number) {
  const issued = { unit: id(i), enrollment: id(100 + i), dispatchAtMs: 1000 * i };
  const threadId = id(200 + i);
  const turnId = id(300 + i);
  let now = issued.dispatchAtMs;
  const slot = openActionSlot(batch, i, issued, new AbortController().signal, () => now);
  const { frame, prompt, script, read, catalogue } = slot.request;
  const events: { atMs: number; method: string; params: any }[] = [];
  function emit(method: string, params: object) {
    events.push({ atMs: ++now, method, params: structuredClone({ threadId, turnId, ...params }) });
  }
  const usage: { total_tokens: number }[] = [];
  function meter() {
    usage.push({ total_tokens: 15 });
    emit("thread/tokenUsage/updated", { tokenUsage: { total: { totalTokens: usage.length * 15 }, last: { totalTokens: 15 } } });
  }
  function call<T>(tool: string, args: object, invoke: () => T) {
    const callId = "call_" + (usage.length + 1);
    const fields = { namespace: null, tool, arguments: args };
    emit("item/tool/call", { callId, ...fields });
    const reply = invoke();
    const contentItems = [{ type: "inputText", text: JSON.stringify(reply) }];
    emit("item/completed", { item: { type: "dynamicToolCall", id: callId, ...fields, status: "completed", success: true, contentItems } });
    meter();
    return reply;
  }
  const boundAtMs = ++now;
  const content = (frame === null ? [prompt] : [frame, prompt]).map((text) => ({ type: "text", text, text_elements: [] }));
  emit("item/completed", { item: { type: "userMessage", content } });
  const requestAtMs = ++now;
  let action: CodexAction = { decision: "abstain", citations: [] };
  try {
    if (script !== "early") {
      const keys = call("study_catalogue", {}, catalogue).catalogue;
      assert.ok(keys.length);
      if (script === "multiple") {
        assert.ok(keys.length > 1);
        assert.equal(call("study_lookup", keys[0], () => read(keys[0])).found, true);
      }
      const key = { ...keys.at(-1)! };
      if (script === "denial") key.digest = (key.digest[0] === "0" ? "1" : "0") + key.digest.slice(1);
      const result = call("study_lookup", key, () => read(key));
      if (script === "denial") assert.deepEqual(result, { found: false });
      else {
        assert.ok(result.found);
        const { source, revision } = result.row;
        action = {
          decision: "recheck",
          citations: [...(script === "multiple" ? [{ source: keys[0].source, revision: keys[0].revision }] : []), { source, revision }],
        };
      }
    }
  } finally {
    slot.close();
  }
  assert.throws(catalogue);
  const answer = { type: "agentMessage", id: "msg_" + (usage.length + 1), text: JSON.stringify(action) };
  emit("item/completed", { item: answer });
  meter();
  emit("turn/completed", { turn: { id: turnId, status: "completed", error: null, itemsView: "summary", items: [answer] } });
  return {
    issued,
    receiver: {
      frame,
      prompt,
      threadId,
      turnId,
      toolsDigest: batch.input.runtime.toolsDigest,
      workspaceDigest: trialDigest(["workspace", i]),
      workspaceSnapshotDigest: trialDigest([]),
      boundAtMs,
      requestAtMs,
      terminalAtMs: now,
      events,
      usage,
    },
    backgroundMs: 1,
  } satisfies ActionRecord;
}

function fixture() {
  const batch = freezeActionPractice(code, panel, seed);
  const records = batch.plan.schedule.map((_, i) => observe(batch, i));
  const verified = records.map((record, i) => auditAction(batch, i, record));
  const retained = verified.map((v) => v.evidenceDigest);
  return { batch, records, verified, retained };
}

test("36 generated assignments reach private replay, masked grades and paired reports without launching a receiver", () => {
  const { batch, records, verified, retained } = fixture();
  const result = replayActions(batch, records, retained);
  assert.equal(result.rows, 36);
  assert.equal(result.calls, 84);
  assert.equal(result.scriptedTokens, 1800);
  assert.equal(result.practiceSheets, 2);
  assert.equal(result.groundedWithCitations, 6);
  assert.equal(result.commitments.plan, batch.plan.digest);
  assert.notEqual(result.commitments.reviews[0], result.commitments.reviews[1]);
  assert.equal(result.counts.length, 3);
  for (const arm of result.counts) {
    assert.equal(arm.assigned, 12);
    assert.deepEqual(arm.terminals, { finished: 12 });
    if (arm.arm === "A") assert.deepEqual(arm.packets, { baseline: 12 });
    else assert.equal((arm.packets.empty ?? 0) + arm.packets.received, 12);
  }
  assert.equal(new Set(retained).size, 36);
  assert.ok(result.covered > 0 && result.covered <= 20);
  for (const [i, { masked, receipt }] of verified.entries()) {
    assert.equal(masked.blindId, batch.plan.schedule[i].blindId);
    assert.equal(masked.actions.length, 1);
    assert.deepEqual(masked.actions[0].reading, receipt.actionPoints[0]);
    assert.equal(masked.actions[0].reading.tokens, (receipt.observation.tools + 1) * 15);
    assert.equal(receipt.observation.feeMicros, 0);
  }
  assert.deepEqual(replayActions(batch, JSON.parse(JSON.stringify(records)), retained), result);
  assert.doesNotMatch(JSON.stringify(result), /prompt|decision|citations|propos(al|ed)|workspaceDigest|enrollment|blindId|verdict/);
});

test("the controller rejects changed bindings, unreported delivery, forged tool evidence and substituted answers before sealing", () => {
  const { batch, records } = fixture();
  const i = records.findIndex((r) => r.receiver.frame !== null && r.receiver.usage.length === 4);
  assert.ok(i >= 0);
  function reject(change: (record: (typeof records)[number]) => void) {
    const row = structuredClone(records[i]);
    change(row);
    assert.throws(() => auditAction(batch, i, row));
  }
  reject((r) => {
    r.receiver.terminalAtMs = r.receiver.events.at(-1)!.atMs = r.issued.dispatchAtMs + 60_000;
  });
  reject((r) => {
    r.receiver.frame = null;
  });
  reject((r) => {
    r.receiver.prompt += " edited";
  });
  reject((r) => {
    r.receiver.toolsDigest = trialDigest("changed tools");
  });
  reject((r) => {
    r.receiver.workspaceSnapshotDigest = trialDigest(["unexpected"]);
  });
  reject((r) => {
    r.issued.enrollment = id(999);
  });
  reject((r) => {
    r.receiver.events[0].params.item.content.shift();
  });
  reject((r) => {
    r.receiver.events.find((e) => e.method === "item/tool/call")!.params.callId = "changed";
  });
  reject((r) => {
    const first = r.receiver.events.find((e) => e.params.item?.tool === "study_lookup")!;
    first.params.item.contentItems[0].text = JSON.stringify({ found: false });
  });
  reject((r) => {
    const events = r.receiver.events;
    const text = JSON.stringify({ decision: "accept", citations: [] });
    events.find((e) => e.params.item?.type === "agentMessage")!.params.item.text = text;
    events.at(-1)!.params.turn.items[0].text = text;
  });
  reject((r) => {
    r.receiver.usage[0].total_tokens++;
  });
});

test("the controller preserves the freeze, assignment order, original evidence and distinct routes across the batch", () => {
  assert.throws(() => freezeActionPractice(trialDigest("different code"), panel, seed));
  assert.throws(() => freezeActionPractice(code, panel, "invalid"));
  const { batch, records, retained } = fixture();
  assert.throws(() => replayActions(batch, records.slice(1), retained.slice(1)));
  assert.throws(() => replayActions(batch, records, retained.toReversed()));
  assert.throws(() => replayActions(batch, records.toReversed(), retained.toReversed()));
  const overlap = structuredClone(records);
  overlap[1].issued.dispatchAtMs = 0;
  const fresh = retained.with(1, auditAction(batch, 1, overlap[1]).evidenceDigest);
  assert.throws(() => replayActions(batch, overlap, fresh));
  const altered = structuredClone(records);
  altered[0].backgroundMs++;
  assert.throws(() => replayActions(batch, altered, retained));
  const [a, b] = records.flatMap((r, i) => (r.receiver.frame === null ? [i] : []));
  // Even newly hashed baseline rows with no embedded packet must be distinct.
  for (const field of ["enrollment", "unit", "workspaceDigest"] as const) {
    const duplicate = structuredClone(records);
    if (field === "workspaceDigest") duplicate[b].receiver[field] = duplicate[a].receiver[field];
    else duplicate[b].issued[field] = duplicate[a].issued[field];
    const updated = retained.with(b, auditAction(batch, b, duplicate[b]).evidenceDigest);
    assert.throws(() => replayActions(batch, duplicate, updated));
  }
});
