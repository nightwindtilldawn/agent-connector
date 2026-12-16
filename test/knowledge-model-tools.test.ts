import assert from "node:assert/strict";
import { test } from "node:test";
import { checkModelTools } from "../experiments/codex-qualification/model-tools.ts";
import { classifyQualificationFailure } from "../src/knowledge/qualified-builds.ts";

test("Codex loopback qualification reports a changed model tool inventory as a material refusal", () => {
  const read = ["memory_get_source", "memory_search", "request_user_input"];
  const observe = ["memory_get_source", "memory_propose", "memory_search", "request_user_input"];
  const push = ["case_list", "case_read", "memory_read_reference", "request_user_input"];
  for (const [mode, expected] of [
    ["read", read],
    ["observe", observe],
    ["push", push],
  ] as const) {
    checkModelTools([expected, expected], mode);
    for (const changed of [[], expected.slice(1), [...expected, "extra"], [...expected.slice(0, -1), "message_user"], [...expected, expected[0]]]) {
      assert.throws(
        () => checkModelTools([expected, changed], mode),
        (error: Error) => {
          assert.equal(error.message, "[codex-task] protocol refusal: responses model-tools");
          assert.deepEqual(classifyQualificationFailure(String(error)), { material: true, reason: "responses model-tools" });
          return true;
        },
      );
    }
  }
});
