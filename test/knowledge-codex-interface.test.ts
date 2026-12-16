import assert from "node:assert/strict";
import { test } from "node:test";
import { inventory, refuseHostRequest, script } from "../experiments/codex-qualification/message-fixture.ts";
import { checkModelTools } from "../experiments/codex-qualification/model-tools.ts";

test("an unsolicited host question receives only a method refusal and fails the diagnostic", () => {
  const replies: unknown[] = [];
  assert.equal(
    refuseHostRequest(7, (reply) => replies.push(reply)),
    "server-request",
  );
  assert.deepEqual(replies, [{ id: 7, error: { code: -32601, message: "Unavailable." } }]);
});

const hidden = "do not retain this text";
const fn = (name: string) => ({
  type: "function",
  name,
  description: hidden,
  parameters: { type: "object", properties: { questions: { type: "array", items: { type: "object", description: hidden } } }, required: ["questions"] },
});
type FunctionTool = ReturnType<typeof fn>;
const tools: [FunctionTool, FunctionTool, { type: "namespace"; name: string; tools: FunctionTool[] }] = [
  fn("memory_get_source"),
  fn("memory_search"),
  { type: "namespace", name: "message_user", tools: [fn("request_user_input")] },
];

test("diagnostic distinguishes nested operations and schema changes, without relaxing the qualification inventory", () => {
  const summary = inventory(tools);
  assert.ok(!JSON.stringify(summary).includes(hidden));
  assert.match(JSON.stringify(summary.tools), /"questions"/);
  const changed = structuredClone(tools);
  changed[2].tools.push(fn("request_user_input_async"));
  assert.notDeepEqual(inventory(changed).tools, summary.tools);
  assert.notEqual(inventory(changed).sha256, summary.sha256);
  const renamed = structuredClone(tools);
  renamed[2].tools[0].parameters.required = [];
  assert.notDeepEqual(inventory(renamed).tools, summary.tools);
  for (const offered of [tools, changed, renamed]) assert.throws(() => checkModelTools([offered.map((t) => t.name)], "read"), /model-tools/);
});

const fixture = (arm: string) => ({ arm, modelRequests: 0, expected: inventory(tools).sha256 });
const call = (state: ReturnType<typeof fixture>) => script(state, { input: [], tools });
const follow = (output: string, call_id = "call_probe") => ({ tools, input: [{ type: "function_call_output", output, call_id }] });

test("inventory-only mode never generates a tool call and refuses retries", () => {
  const state = fixture("inventory");
  assert.equal(call(state)?.type, "message");
  assert.throws(() => call(state));
});

test("the offered namespace and the legacy spelling get identical generated arguments on separate turns", () => {
  const a = call(fixture("namespaced"));
  const b = call(fixture("legacy"));
  assert.ok(a && b && a.type === "function_call" && b.type === "function_call");
  const wrong = call(fixture("wrong-namespace"));
  assert.ok(wrong?.type === "function_call");
  assert.equal(wrong.namespace, "absent_fixture");
  assert.equal(wrong.name, a.name);
  assert.equal(a.namespace, "message_user");
  assert.equal(b.namespace, undefined);
  assert.equal(a.name, "request_user_input");
  assert.equal(b.name, a.name);
  assert.equal(a.arguments, b.arguments);
  assert.throws(() => call(fixture("unrecognized")));
});

test("a continued turn requires exactly one correlated result, stable schemas, and a single follow-up", () => {
  const state = fixture("namespaced");
  call(state);
  assert.equal(script(state, follow("request_user_input is unavailable in Default mode"))?.type, "message");
  assert.match(JSON.stringify(state), /default-mode-unavailable/);
  assert.throws(() => script(state, follow(hidden)));
  const repeated = follow(hidden);
  repeated.input.push(repeated.input[0]);
  for (const bad of [repeated, follow(hidden, "other"), { tools, input: [] }, { ...follow(hidden), tools: [...tools, fn("extra")] }]) {
    const invalid = fixture("namespaced");
    call(invalid);
    assert.throws(() => script(invalid, bad));
  }
});

test("an unrecognized result is never evidence of refusal, and a stop withholds the second response", () => {
  const state = fixture("stop");
  call(state);
  assert.equal(script(state, follow(hidden)), null);
  assert.match(JSON.stringify(state), /unclassified/);
  assert.ok(!JSON.stringify(state).includes(hidden));
  const wrong = fixture("wrong-namespace");
  call(wrong);
  script(wrong, follow("other item not found"));
  assert.match(JSON.stringify(wrong), /unclassified/);
});

test("a changed nested definition prevents the first interaction even when its top-level name stays the same", () => {
  const changed = structuredClone(tools);
  changed[2].tools[0].parameters.required = [];
  assert.throws(() => script(fixture("namespaced"), { input: [], tools: changed }), /Unexpected model surface/);
  assert.throws(() => script(fixture("namespaced"), follow(hidden)), /prior output/);
  const state = fixture("namespaced");
  call(state);
  const next = structuredClone(follow(hidden));
  next.tools[2].tools[0].description = "changed";
  assert.deepEqual(inventory(next.tools).tools, inventory(tools).tools);
  assert.throws(() => script(state, next), /Unexpected model surface/);
});
