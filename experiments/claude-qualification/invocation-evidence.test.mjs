import assert from "node:assert/strict";
import { test } from "node:test";
import { correlate } from "./invocation-evidence.mjs";
import { nativeUseForReceipt } from "./invocation-grader.mjs";

test("the response receipt independently identifies a native use even if another valid metadata ID would agree with a different caller", () => {
  const stream = ["main", "child"].flatMap((id, i) => {
    const parentToolUseId = i ? "delegate" : null;
    const fields = { id, sessionId: "session", parentToolUseId };
    return [
      { ...fields, kind: "use", name: "mcp__observation__sample" },
      { ...fields, kind: "result", receipt: "return-" + id },
    ];
  });
  const native = nativeUseForReceipt("return-child", stream, "session");
  assert.equal(native.parentToolUseId, "delegate");
  const meta = { "claudecode/toolUseId": "main" };
  assert.notEqual(native.id, meta["claudecode/toolUseId"]);
  assert.throws(() => nativeUseForReceipt("return-child", [...stream, stream.at(-1)], "session"));
});

test("diagnostic placement requires a unique exact match to evidence available for the session", () => {
  const session = "fixture-session";
  const main = { session, use: "fixture-A", placement: "main", sidechain: false };
  const child = { session, use: "fixture-AA", placement: "subagent", agent: "fixture-child" };
  const snapshot = { transcripts: [child, main], hooks: [], incomplete: false };
  const classify = (id, data = snapshot) => correlate({ "claudecode/toolUseId": id }, data, session).placement;
  assert.equal(classify("fixture-A"), "main");
  assert.equal(classify("fixture-AA"), "subagent");
  for (const id of [null, "fixture", "unknown"]) assert.equal(classify(id), "unavailable");
  assert.equal(classify(main.use, { ...snapshot, incomplete: true }), "unavailable");
  assert.equal(classify(main.use, { ...snapshot, transcripts: [] }), "unavailable");
  assert.equal(classify(main.use, { ...snapshot, transcripts: [], hooks: [{ session, use: main.use, agent: null }] }), "unavailable");
  assert.equal(classify(main.use, { ...snapshot, transcripts: [main, { ...child, use: main.use }] }), "unavailable");
  assert.equal(classify(main.use, { ...snapshot, transcripts: [{ ...main, session: "another-session" }] }), "unavailable");
  assert.equal(classify(main.use, { ...snapshot, hooks: [{ session, use: main.use, agent: "fixture-child" }] }), "unavailable");
});
