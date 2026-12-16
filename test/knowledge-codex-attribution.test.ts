import assert from "node:assert/strict";
import { test } from "node:test";
import { checkEphemeralResume, ProbeFailure, ThreadAttribution } from "../experiments/codex-qualification/thread-attribution.ts";
import { CodexTaskProtocolRefusal } from "../src/knowledge/codex-task-launcher.ts";

test("probe retains a same-batch protocol failure even if the final reply settles first", async () => {
  const latch = new ProbeFailure();
  const done = Promise.withResolvers<string>();
  const reply = latch.wait(done.promise);
  done.resolve("response");
  const failure = new CodexTaskProtocolRefusal("request", "request-method");
  latch.fail(failure);
  latch.fail(Error("later"));
  assert.equal(await reply, "response");
  assert.throws(
    () => latch.check(),
    (e) => e === failure,
  );
});

function probe() {
  const threads = new ThreadAttribution();
  const start = (thread: string) => {
    const message = { type: "message", role: "user", content: [{ text: threads.bind(thread) }] };
    const call = threads.respond([message]);
    assert.ok(call.callId && call.query);
    const { callId, query } = call;
    const reply = () => threads.reply(thread, callId, { query });
    const result = () => ({ type: "function_call_output", call_id: callId, output: reply() });
    return { thread, message, callId, query, reply, result };
  };
  return { threads, left: start("left"), right: start("right") };
}

test("two generated histories retain their own query, call, output and answer regardless of reply order", () => {
  const { threads, left, right } = probe();
  const a = left.result();
  const b = right.result();
  assert.notEqual(a.call_id, b.call_id);
  assert.notEqual(a.output, b.output);
  const answerB = threads.respond([right.message, b]).answer;
  const answerA = threads.respond([left.message, a]).answer;
  assert.notEqual(answerA, answerB);
  threads.completed(right.thread, answerB);
  threads.completed(left.thread, answerA);
});

test("thread and turn consistency alone cannot approve swapped calls, arguments, outputs or answers", () => {
  const { threads, left, right } = probe();
  assert.throws(() => threads.reply(left.thread, right.callId, { query: right.query }), CodexTaskProtocolRefusal);
  assert.throws(() => threads.reply(right.thread, left.callId, { query: left.query }), CodexTaskProtocolRefusal);
  assert.throws(() => threads.reply(left.thread, left.callId, { query: right.query }), CodexTaskProtocolRefusal);
  assert.throws(() => threads.reply(left.thread, right.callId, { query: left.query }), CodexTaskProtocolRefusal);
  const a = left.result();
  const b = right.result();
  assert.throws(left.reply, CodexTaskProtocolRefusal);
  for (const invalid of [
    [left.message, right.message, a],
    [left.message, b],
    [left.message, a, b],
    [left.message, { ...a, output: b.output }],
    [left.message, { ...a, call_id: b.call_id }],
    [left.message, { ...a, output: "other" }],
  ]) {
    assert.throws(() => threads.respond(invalid), CodexTaskProtocolRefusal);
  }
  const answerB = threads.respond([right.message, b]).answer;
  const answerA = threads.respond([left.message, a]).answer;
  assert.throws(() => threads.completed(left.thread, answerB), CodexTaskProtocolRefusal);
  assert.throws(() => threads.completed(right.thread, answerA), CodexTaskProtocolRefusal);
  assert.throws(() => threads.respond([left.message, a]), CodexTaskProtocolRefusal);
});

test("ephemeral resume evidence requires the expected missing thread, exact code, and no result", () => {
  const error = { code: -32600, message: "no rollout found for thread id example" };
  checkEphemeralResume({ error }, "example");
  for (const reply of [{}, { error, result: null }, { error: { ...error, code: -32601 } }, { error: { ...error, message: "not found" } }])
    assert.throws(() => checkEphemeralResume(reply, "example"), { phase: "probe", reason: "ephemeral-resume" });
  assert.throws(() => checkEphemeralResume({ error }, "other"), CodexTaskProtocolRefusal);
});
