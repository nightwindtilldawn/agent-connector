import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb } from "../src/db.ts";
import { Engine } from "../src/engine.ts";
import { conversationView } from "../src/queries.ts";
import { claude } from "../src/agents/claude.ts";
import { codex } from "../src/agents/codex.ts";
import { viewTool } from "../web/src/toolView.ts";
import { peerPlan } from "./fixtures/peer-plan.ts";

test("older source navigation returns a bounded window and the next ordinary refresh reads the tail", () => {
  const dir = mkdtempSync(join(tmpdir(), "ac-plan-"));
  const db = openDb(":memory:");
  try {
    const file = join(dir, "s.jsonl");
    writeFileSync(
      file,
      Array.from({ length: 720 }, (_, i) =>
        JSON.stringify({ type: "assistant", uuid: "e" + i, sessionId: "s", message: { role: "assistant", content: "row " + i } }),
      ).join("\n"),
    );
    db.prepare("INSERT INTO sessions(key,agent,session_id,file) VALUES(?,?,?,?)").run("claude:s", "claude", "s", file);
    const engine = new Engine(db, [claude]);
    const old = conversationView(db, engine, "claude:s", 300, true, "e33");
    assert.equal(old?.supported, true);
    assert.equal(old?.items.length, 300);
    assert.ok(old?.items.some((s) => s.id === "e33"));
    const tail = conversationView(db, engine, "claude:s", 300, true);
    assert.equal(tail?.items.at(-1)?.id, "e719");
    assert.ok(!tail?.items.some((s) => s.id === "e33"));
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a relayed Claude objective keeps each parallel task linked to its own tool call beyond the transcript tail", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "ac-peer-plan-"));
  const db = openDb(":memory:");
  t.after(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const file = join(dir, "s.jsonl");
  const records = peerPlan();
  writeFileSync(file, records.join("\n") + "\n");
  db.prepare("INSERT INTO sessions(key,agent,session_id,file) VALUES(?,?,?,?)").run("claude:s", "claude", "s", file);
  const engine = new Engine(db, [claude]);
  const view = (source?: string) => conversationView(db, engine, "claude:s", 300, true, source)!;
  const { plan, items } = view();
  assert.equal(plan?.id, "peer");
  assert.equal(plan.peerObjective, true);
  assert.equal(plan.objective, "Check the sample");
  const steps = plan.revisions.at(-1)!.steps;
  assert.deepEqual(
    steps.map((s) => [s.id, s.text, s.source]),
    [
      ["3", "Check totals", "calls:2"],
      ["4", "Read sample", "calls:0"],
    ],
  );
  for (const step of steps) {
    assert.ok(!items.some((item) => item.id === step.source));
    const excerpt = view(step.source);
    const call = excerpt.items.find((item) => item.id === step.source);
    assert.equal(call?.tool?.name, "TaskCreate");
    assert.ok(call.tool.input);
    assert.equal(JSON.parse(call.tool.input).subject, step.text);
    assert.equal(viewTool(call.tool.name, call.tool.input).target, step.text);
    assert.equal(excerpt.items.find((item) => item.id === "peer")?.text, plan.objective);
    assert.equal(view().items.at(-1)?.id, "tail739");
  }
});

test("task sources show the subject or task number without claiming that the call succeeded", () => {
  assert.equal(viewTool("TaskCreate", '{"subject":"Check totals","description":"cut off').target, "Check totals");
  assert.equal(viewTool("TaskCreate", '{"subject":"cut off').target, undefined);
  assert.equal(viewTool("TaskUpdate", '{"taskId":"3","status":"completed"}').target, "#3");
  assert.equal(viewTool("TaskUpdate", '{"taskId":"3","subject":"Verify totals"}').target, "#3 Verify totals");
  assert.equal(viewTool("mcp__example__TaskCreate", '{"subject":"Unrelated"}').category, "mcp");
});

test("Codex requires a matched native result and keeps revisions against the current run", () => {
  const { read, plan } = codex.planReader!("s");
  let offset = 0;
  const record = (type: string, payload: object) => read({ type, payload }, ++offset);
  const start = (id: string) => record("event_msg", { type: "task_started", turn_id: id });
  const call = (id: string, text: string, status: string) =>
    record("response_item", { type: "function_call", name: "update_plan", call_id: id, arguments: JSON.stringify({ plan: [{ step: text, status }] }) });
  const ack = (id: string, output = "Plan updated") => record("response_item", { type: "function_call_output", call_id: id, output });
  record("session_meta", { id: "s" });
  start("first");
  record("event_msg", { type: "user_message", message: "Verify the projection" });
  const long = "a".repeat(2200);
  call("a", long, "in_progress");
  ack("wrong");
  assert.equal(plan.steps.length, 0);
  ack("a");
  const first = plan.steps[0];
  assert.equal(first.text, long);
  assert.equal(first.status, "in_progress");
  call("b", long, "completed");
  ack("b", "error");
  assert.equal(plan.steps[0], first);
  call("c", long, "completed");
  ack("c");
  assert.equal(plan.steps[0].id, first.id);
  assert.equal(plan.steps[0].status, "completed");
  assert.equal(plan.run?.revisions.length, 2);
  assert.equal(plan.run?.objective, "Verify the projection");
  call("late", long, "completed");
  record("event_msg", { type: "task_complete", turn_id: "first" });
  start("next");
  ack("late");
  assert.equal(plan.steps.length, 0);
  assert.equal(plan.run?.objective, undefined);
});
test("native Codex notifications are source-only and never double-count an acknowledged plan", () => {
  const args = { plan: [{ step: "Read evidence", status: "in_progress" }] };
  const notice = { type: "event_msg", payload: { type: "plan_update", ...args } };
  for (const order of [
    ["call", "notice", "output"],
    ["notice", "call", "output"],
    ["call", "output", "notice"],
  ]) {
    const reader = codex.planReader!("s");
    reader.read({ type: "session_meta", payload: { id: "s" } }, 0);
    reader.read({ type: "event_msg", payload: { type: "task_started", turn_id: "t" } }, 1);
    const raw = {
      call: { type: "response_item", payload: { type: "function_call", call_id: "r", name: "update_plan", arguments: JSON.stringify(args) } },
      notice,
      output: { type: "response_item", payload: { type: "function_call_output", call_id: "r", output: "Plan updated" } },
    };
    for (const kind of order) reader.read(raw[kind as keyof typeof raw], kind === "notice" ? 32 : 16);
    assert.equal(reader.plan.run?.revisions.length, 1);
    assert.deepEqual(codex.items!(notice, 32), []);
    const source = reader.plan.steps[0].source;
    if (source === "native-plan:32") assert.equal(codex.items!(notice, 32, source)[0]?.planEvent, true);
    else assert.equal(source, "o16");
  }
});

test("Claude applies only successful, local planning events, preserving history and source", () => {
  const { read, plan } = claude.planReader!("s");
  let offset = 0;
  const record = (type: string, content: unknown, extra: object = {}) =>
    read({ type, uuid: "e" + ++offset, sessionId: "s", message: { role: type, content }, ...extra }, offset);
  const use = (name: string, id: string, input: object, extra: object = {}) => record("assistant", [{ type: "tool_use", name, id, input }], extra);
  const done = (id: string, result: object, failed = false) =>
    record("user", [{ type: "tool_result", tool_use_id: id, is_error: failed }], { toolUseResult: result });
  record("user", "Sort findings");
  use("TodoWrite", "t", { todos: [{ content: "Check", status: "pending" }] });
  done("t", {});
  assert.equal(plan.steps[0].source, "e2:0");
  assert.equal(plan.run?.objective, "Sort findings");
  use("TodoWrite", "bad", { todos: [] });
  done("bad", {}, true);
  assert.equal(plan.steps.length, 1);
  use("TodoWrite", "peer", { todos: [] }, { sessionId: "other" });
  done("peer", {});
  assert.equal(plan.steps.length, 1);
  use("TodoWrite", "side", { todos: [] }, { isSidechain: true });
  done("side", {});
  assert.equal(plan.steps.length, 1);
  record("user", "New run");
  assert.equal(plan.steps.length, 0);
  use("TaskCreate", "c", { subject: "Find" });
  done("c", { task: { id: "1", subject: "Find", description: "A long description" } });
  use("TaskUpdate", "u", { taskId: "1", status: "completed" });
  done("u", { success: true, taskId: "1", updatedFields: ["status"], statusChange: { from: "pending", to: "completed" } });
  assert.equal(plan.steps[0].description, "A long description");
  assert.equal(plan.steps[0].status, "completed");
  assert.equal(plan.run?.revisions[0].steps[0].status, "pending");
  use("TaskUpdate", "foreign", { taskId: "2", status: "completed" });
  done("foreign", { success: true, taskId: "2", updatedFields: ["status"] });
  assert.equal(plan.run?.revisions.length, 2);
});
