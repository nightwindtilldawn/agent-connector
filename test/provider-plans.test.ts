import assert from "node:assert/strict";
import { test } from "node:test";
import { previewPlan } from "../experiments/provider-plans.ts";

function acp(entries: unknown[], sessionId = "root") {
  return { jsonrpc: "2.0", method: "session/update", params: { sessionId, update: { sessionUpdate: "plan", entries } } };
}

// Only fields consumed by the projection are included.
function muse(viewCursor: string, revision: number, items: unknown[], sessionId = "root") {
  return { jsonrpc: "2.0", method: "session/todoListChanged", params: { sessionId, viewCursor, revision, items } };
}

test("Antigravity ACP shows a plain checklist without Grok metadata and replaces it in full", () => {
  const start = acp([
    { content: " Read ", status: "in_progress" },
    { content: "Write", status: "pending" },
  ]);
  const finish = acp([{ content: "Read", status: "completed" }]);
  const { plan, run } = previewPlan("antigravity-acp", "root", [start, start, finish]);
  assert.equal(run, null);
  assert.equal(plan?.scope, "session");
  assert.equal(plan.revisions.length, 2);
  assert.deepEqual(
    plan.revisions[0].steps.map((s) => s.text),
    ["Read", "Write"],
  );
  const [step] = plan.revisions[1].steps;
  assert.equal(plan.revisions[1].steps.length, 1);
  assert.equal(step.id, plan.revisions[0].steps[0].id);
  assert.equal(step.status, "completed");
  assert.equal(step.source, "antigravity-acp:2");
  assert.deepEqual(previewPlan("antigravity-acp", "root", [finish, acp([])]).plan?.revisions.at(-1)?.steps, []);
});

test("Muse respects stream order across revision resets, clears and replay", () => {
  const first = muse("z", 4, [{ text: "Read", status: "inProgress" }]);
  const same = muse("x", 5, [{ text: "Read", status: "inProgress" }]);
  const clear = muse("a", 1, []);
  const { plan } = previewPlan("muse", "root", [first, same, clear, first, same]);
  assert.equal(plan?.scope, "session");
  assert.deepEqual(
    plan.revisions.map((r) => r.source),
    ["muse:z", "muse:a"],
  );
  assert.equal(plan.revisions[0].steps[0].status, "in_progress");
  assert.deepEqual(plan.revisions[1].steps, []);
  assert.throws(() => previewPlan("muse", "root", [first, muse("z", 6, [])]), /Conflicting/);
});

test("provider, session and notification boundaries exclude unrelated plans", () => {
  const a = acp([]);
  const m = muse("cursor", 1, []);
  const foreign = [acp([], "child"), muse("other", 1, [], "child"), { ...a, id: 1 }, { ...m, id: 2 }];
  assert.equal(previewPlan("antigravity-acp", "root", [...foreign, m, { ...a, method: "other" }]).plan, null);
  assert.equal(previewPlan("muse", "root", [...foreign, a]).plan, null);
});

test("unsupported statuses, partial lists and missing cursors fail visibly", () => {
  const valid = { text: "Read", status: "pending" };
  assert.throws(() => previewPlan("muse", "root", [muse("c", 1, [valid, { ...valid, status: "cancelled" }])]), /Unsupported/);
  assert.throws(() => previewPlan("muse", "root", [muse("", 1, [])]), /cursor/);
  assert.throws(() => previewPlan("antigravity-acp", "root", [acp([{ content: "Read", status: "inProgress" }])]), /Unsupported/);
  assert.throws(() => previewPlan("antigravity-acp", "root", [acp([{ content: "a\nb", status: "pending" }])]), /one line/);
  assert.throws(() => previewPlan("muse", "root", [muse("a", 1, Array(31).fill(valid))]), /Invalid checklist/);
});
