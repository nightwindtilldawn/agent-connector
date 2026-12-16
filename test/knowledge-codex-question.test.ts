import assert from "node:assert/strict";
import { test } from "node:test";
import { checkQuestionHistory, questionCall } from "../experiments/codex-qualification/message-fixture.ts";

const refused = { call_id: "call_1", output: "request_user_input is unavailable in Default mode" };
const search = { call_id: "call_2", output: "search fixture" };
const read = { call_id: "call_3", output: "read fixture" };

test("the Codex question spelling changes the namespace alone", () => {
  const legacy = questionCall("legacy", "fc_1", "call_1");
  assert.equal(legacy.name, "request_user_input");
  assert.ok(!Object.hasOwn(legacy, "namespace"));
  assert.deepEqual(questionCall("namespaced", "fc_1", "call_1"), { ...legacy, namespace: "message_user" });
  assert.deepEqual(questionCall("wrong-namespace", "fc_1", "call_1"), { ...legacy, namespace: "absent_fixture" });
});

test("a correlated refusal precedes the generated search, read and answer", () => {
  const history = [refused, search, read];
  for (let step = 1; step <= 4; step++) checkQuestionHistory(step, history.slice(0, step - 1));
});

test("unexpected decisions, retries, swapped history and mismatched IDs refuse without returning content", () => {
  const wrong = { ...refused, output: "yes" };
  const marker = { message: "[codex-task] protocol refusal: responses question-history" };
  for (const output of [null, 1, true, { text: refused.output }, [refused.output], "Error: " + refused.output, refused.output + " extra"]) {
    assert.throws(() => checkQuestionHistory(2, [{ ...refused, output }]), marker);
  }
  assert.throws(() => checkQuestionHistory(1, [refused]), marker);
  assert.throws(() => checkQuestionHistory(2, []), marker);
  assert.throws(() => checkQuestionHistory(2, [{ ...refused, call_id: "call_2" }]), marker);
  assert.throws(() => checkQuestionHistory(3, [wrong, search]), marker);
  assert.throws(() => checkQuestionHistory(3, [refused, refused]), marker);
  assert.throws(() => checkQuestionHistory(4, [refused, read, search]), marker);
  assert.throws(() => checkQuestionHistory(5, [refused, search, read, { call_id: "call_4", output: "extra" }]), marker);
});
