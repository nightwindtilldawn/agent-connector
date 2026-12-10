// What the Plan panel says (web/src/plan-view.ts): responses from older engines, and a carried-over plan from an
// earlier run that its harness never marked as ended.
import assert from "node:assert/strict";
import { test } from "node:test";
import { codex } from "../src/agents/codex.ts";
import { headingLine, planViewFromEngine, reportedBy, runOver, updatedAt } from "../web/src/plan-view.ts";

const iso = (ms: number) => new Date(ms).toISOString();

test("a plan from an engine before running summaries is shown with its run state and reporting tool unknown", () => {
  // The previous engine's object response: a plan with revisions only.
  const legacy = {
    items: [],
    supported: true,
    plan: {
      id: "t1",
      objective: "Old task",
      revisions: [{ source: "e1:0", steps: [{ id: "1", text: "Read", status: "completed", source: "e1:0" }] }],
    },
  };
  const view = planViewFromEngine(legacy as never);
  const plan = view.plan!;
  assert.deepEqual(plan.headings, [], "no headings, rather than a crash on a missing list");
  assert.equal(plan.state, undefined, "the run's state stays unknown");
  assert.equal(runOver(plan), false, "an unknown state isn't reported as ended");
  assert.equal(plan.revisions[0].via, "");
  assert.equal(reportedBy(plan.revisions[0].via), "Reported by the agent", "no tool is named that the engine didn't name");
  assert.equal(updatedAt(plan), undefined);
  assert.deepEqual([view.previous, view.run], [null, null]);
  assert.deepEqual(planViewFromEngine([]), { plan: null, previous: null, run: null }, "a pre-Plan engine's bare array");
  assert.equal(reportedBy("publish_plan"), "Reported by the agent with Agent Connector's publish_plan");
});

test("a carried-over plan is never shown as current, even when its run was never marked as ended", () => {
  const reader = codex.planReader!("s");
  let offset = 0;
  const at = (ms: number, type: string, payload: object) => {
    offset += 10;
    reader.read({ timestamp: iso(ms), type, payload }, offset);
  };
  at(0, "session_meta", { id: "s", timestamp: iso(0) });
  at(1000, "event_msg", { type: "task_started", turn_id: "t1" });
  at(1100, "event_msg", {
    type: "item_completed",
    turn_id: "t1",
    item: {
      type: "McpToolCall",
      server: "codex_app",
      tool: "update_running_summary",
      arguments: { labels: ["Checking", "Checked", "the parser"] },
      status: "completed",
      result: { isError: false },
    },
  });
  let view = reader.plan.view();
  assert.deepEqual(headingLine(view.plan!, 0, false), { text: "Checking the parser", current: true, note: "Current objective" });
  // The next task starts with no task_complete or turn_aborted for the first.
  at(2000, "event_msg", { type: "task_started", turn_id: "t2" });
  view = reader.plan.view();
  assert.equal(view.plan, null);
  assert.equal(view.previous?.state, "running", "the record says nothing more about the earlier run");
  assert.deepEqual(headingLine(view.previous!, 0, true), { text: "Checked the parser", current: false }, "no live wording once carried over");
  // An interrupted run's last objective says so, wherever it's shown.
  assert.deepEqual(headingLine({ ...view.previous!, state: "interrupted" }, 0, true), {
    text: "Checking the parser",
    current: false,
    note: "Interrupted",
  });
});
