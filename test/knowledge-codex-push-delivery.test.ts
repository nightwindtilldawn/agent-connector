import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { capturePushDelivery, checkPushHistory, ownerPrompt } from "../experiments/codex-qualification/push-delivery.ts";
import { contextText, toolResultText } from "../src/tool-text.ts";

function fixture() {
  const ref = "ctx-" + randomUUID() + ".1";
  const quote = "Generated 引用 records a forty second limit.";
  const store = {
    source: { authorizedEnrollment: randomUUID(), ref, source: { revision: randomUUID(), quote } },
    context() {
      return { entries: [{ ref, quote }] };
    },
    readReference(requested: string) {
      return requested === this.source.ref ? this.source : null;
    },
  };
  const delivery = capturePushDelivery(store);
  return { store, delivery, ref };
}

const frameRefusal = { message: "[codex-task] protocol refusal: responses push-frame" };
const referenceRefusal = { message: "[codex-task] protocol refusal: responses reference-output" };

test("the transport check rejects an equal-byte quote change in a frame with its original handle", () => {
  const { store, delivery } = fixture();
  const packet = store.context();
  const frame = contextText(packet, "push");
  delivery.checkFrame(frame);
  packet.entries[0].quote = packet.entries[0].quote.replace("forty", "sixty");
  const changed = contextText(packet, "push");
  assert.notEqual(frame, changed);
  assert.equal(Buffer.byteLength(frame), Buffer.byteLength(changed));
  assert.throws(() => delivery.checkFrame(changed), frameRefusal);
});

test("a matching reference debit, handle and quote cannot hide an equal-byte provenance substitution", () => {
  const { store, delivery, ref } = fixture();
  const result = store.readReference(ref);
  assert.ok(result);
  const text = toolResultText(result);
  delivery.checkReference(text);
  result.source.revision = randomUUID();
  const changed = toolResultText(result);
  assert.notEqual(text, changed);
  assert.equal(Buffer.byteLength(text), Buffer.byteLength(changed));
  assert.throws(() => delivery.checkReference(changed), referenceRefusal);
});

test("uncaptured, refused and missing results never compare as equivalent", () => {
  const { store, delivery } = fixture();
  assert.throws(() => delivery.checkFrame(undefined), frameRefusal);
  assert.throws(() => delivery.checkReference(toolResultText(store.source)), referenceRefusal);
  assert.equal(store.readReference("other"), null);
  assert.throws(() => delivery.checkReference("null"), referenceRefusal);
});

test("push history binds both requests to the frame and owner prompt and orders the reference call before its matching output", () => {
  const { store, delivery, ref } = fixture();
  const frame = contextText(store.context(), "push");
  const prompt = { type: "message", role: "user", content: [{ text: frame }, { text: ownerPrompt }] };
  const call = { type: "function_call", call_id: "call_1", name: "memory_read_reference", arguments: JSON.stringify({ ref }) };
  const result = { type: "function_call_output", call_id: "call_1", output: toolResultText(store.readReference(ref)) };
  const valid = [prompt, call, result];
  const note = { type: "reasoning", id: "client-added" };
  assert.deepEqual(checkPushHistory(1, [prompt], delivery), { frame, ref });
  assert.deepEqual(checkPushHistory(2, [prompt, note, call, result], delivery), { frame, ref });
  const refusal = { message: "[codex-task] protocol refusal: responses push-history" };
  const missingPrompt = { ...prompt, content: [{ text: frame }] };
  assert.throws(() => checkPushHistory(1, [missingPrompt], delivery), refusal);
  assert.throws(() => checkPushHistory(1, valid, delivery), refusal);
  assert.throws(() => checkPushHistory(3, valid, delivery), refusal);
  for (const input of [
    [prompt],
    [prompt, result],
    [prompt, call],
    [missingPrompt, call, result],
    [prompt, result, call],
    [call, prompt, result],
    [prompt, call, result, result],
    [prompt, call, call, result],
    [prompt, prompt, call, result],
    [{ ...prompt, content: prompt.content.toReversed() }, call, result],
    [prompt, { ...call, call_id: "other" }, result],
    [prompt, call, { ...result, call_id: "other" }],
    [prompt, { ...call, call_id: "other" }, { ...result, call_id: "other" }],
    [prompt, { ...call, name: "other" }, result],
    [prompt, { ...call, namespace: "message_user" }, result],
    [prompt, { ...call, arguments: "{" }, result],
    [prompt, { ...call, arguments: JSON.stringify({ ref: "other" }) }, result],
    [prompt, { ...call, arguments: JSON.stringify({ ref, extra: 1 }) }, result],
  ])
    assert.throws(() => checkPushHistory(2, input, delivery), refusal);
});
