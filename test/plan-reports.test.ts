// Run plans in ordinary work (docs/run-plan.md): Codex's running summary, an earlier run's plan kept and marked,
// Claude's background-task turns, batched task results, and plans published through Agent Connector.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb } from "../src/db.ts";
import { Engine } from "../src/engine.ts";
import { conversationView } from "../src/queries.ts";
import { claude } from "../src/agents/claude.ts";
import { codex, summaryHeading } from "../src/agents/codex.ts";
import { grok } from "../src/agents/grok.ts";
import { hasTranscriptSource } from "../src/run-plan.ts";
import { addPlanReport, PLAN_LIMITS, planArguments, planReports, prunePlanReports, publishPlanTool } from "../src/plan-reports.ts";
import { AgentTools, whoamiTool } from "../src/messaging/agent-tools.ts";
import { Integrations, type AgentIntegration } from "../src/messaging/integration.ts";
import { Grants, BindLimiter } from "../src/messaging/grants.ts";
import { AgentAccess } from "../src/messaging/access.ts";
import { Projects } from "../src/messaging/projects.ts";
import { Messenger } from "../src/messaging/messenger.ts";
import { handleAgentApi } from "../src/messaging/agent-api.ts";
import { ensureAgentKey } from "../src/messaging/agent-key.ts";
import { RelayClient } from "../src/relay/relay.ts";
import type { AgentSessionPrincipal } from "../src/messaging/principal.ts";

const iso = (ms: number) => new Date(ms).toISOString();

/** A Codex rollout reader fed records in order, as the app writes them. */
function codexRun() {
  const reader = codex.planReader!("s");
  let offset = 0;
  const at = (ms: number, type: string, payload: object) => {
    offset += 10;
    reader.read({ timestamp: iso(ms), type, payload }, offset);
  };
  at(0, "session_meta", { id: "s", timestamp: iso(0) });
  const summary = (ms: number, turn: string, labels: unknown, outcome: { status?: string; isError?: boolean; server?: string } = {}) =>
    at(ms, "event_msg", {
      type: "item_completed",
      turn_id: turn,
      item: {
        type: "McpToolCall",
        server: outcome.server ?? "codex_app",
        tool: "update_running_summary",
        arguments: { labels },
        status: outcome.status ?? "completed",
        result: { content: [{ type: "text", text: "Running summary updated." }], isError: outcome.isError ?? false },
      },
    });
  return { reader, at, summary, offset: () => offset };
}

test("Codex's running summary: accepted headings of the turn, worded as the app names them", () => {
  assert.deepEqual(summaryHeading(["Checking", "Checked", "checkout totals"]), { active: "Checking checkout totals", done: "Checked checkout totals" });
  assert.deepEqual(summaryHeading(["Reviewing the diff", "Reviewed the diff"]), { active: "Reviewing the diff", done: "Reviewed the diff" });
  for (const refused of [["One heading"], ["a", "b", "c", "d"], ["two\nlines", "x"], ["", "x"], "Checking", [1, 2]])
    assert.equal(summaryHeading(refused), undefined);

  const { reader, at, summary } = codexRun();
  at(1000, "event_msg", { type: "task_started", turn_id: "t1" });
  at(1001, "response_item", { type: "message", role: "user", content: [{ type: "input_text", text: "Check the totals" }] });
  summary(1100, "t1", ["Checking", "Checked", "checkout totals"]);
  summary(1150, "t1", ["Checking", "Checked", "checkout totals"]); // the same objective named again
  summary(1200, "t1", ["Identifying", "Identified", "a subject far too long for the app"], { status: "failed", isError: true });
  summary(1250, "t1", ["Checking", "Checked", "another server"], { server: "elsewhere" });
  summary(1300, "other-turn", ["Checking", "Checked", "another turn"]);
  summary(1400, "t1", ["Fixing the rounding", "Fixed the rounding"]);
  let view = reader.plan.view();
  assert.ok(view.plan);
  assert.equal(view.plan.objective, "Check the totals");
  assert.equal(view.plan.state, "running");
  assert.deepEqual(
    view.plan.headings.map((h) => [h.active, h.done, h.via]),
    [
      ["Checking checkout totals", "Checked checkout totals", "update_running_summary"],
      ["Fixing the rounding", "Fixed the rounding", "update_running_summary"],
    ],
  );
  assert.equal(view.plan.revisions.length, 0, "a heading is no checklist step");
  // The heading's source view is made on demand from its own event.
  const source = view.plan.headings[0].source;
  const offset = Number(source.split(":")[1]);
  const event = {
    timestamp: iso(1100),
    type: "event_msg",
    payload: {
      type: "item_completed",
      turn_id: "t1",
      item: {
        type: "McpToolCall",
        server: "codex_app",
        tool: "update_running_summary",
        arguments: { labels: ["Checking", "Checked", "checkout totals"] },
        status: "completed",
        result: { isError: false },
      },
    },
  };
  assert.deepEqual(codex.items!(event, offset), []);
  assert.equal(codex.items!(event, offset, source)[0]?.text, "Running summary: Checking checkout totals");
  at(1500, "event_msg", { type: "task_complete", turn_id: "t1" });
  view = reader.plan.view();
  assert.equal(view.plan?.state, "ended");
});

test("a run without a plan shows the earlier run's plan as earlier, never as current", () => {
  const { reader, at, summary } = codexRun();
  at(1000, "event_msg", { type: "task_started", turn_id: "t1" });
  at(1001, "response_item", { type: "message", role: "user", content: [{ type: "input_text", text: "First task" }] });
  at(1100, "response_item", {
    type: "function_call",
    name: "update_plan",
    call_id: "c",
    id: "fc1",
    arguments: JSON.stringify({
      plan: [
        { step: "Read", status: "completed" },
        { step: "Write", status: "in_progress" },
      ],
    }),
  });
  at(1101, "response_item", { type: "function_call_output", call_id: "c", output: "Plan updated" });
  at(1200, "event_msg", { type: "turn_aborted", turn_id: "t1" });
  assert.equal(reader.plan.view().plan?.state, "interrupted");
  at(2000, "event_msg", { type: "task_started", turn_id: "t2" });
  at(2001, "response_item", { type: "message", role: "user", content: [{ type: "input_text", text: "Second task" }] });
  let view = reader.plan.view();
  assert.equal(view.plan, null);
  assert.equal(view.previous?.id, "t1");
  assert.equal(view.previous?.objective, "First task");
  assert.equal(view.previous?.revisions.at(-1)?.steps[1].status, "in_progress", "statuses as last reported");
  assert.deepEqual([view.run?.id, view.run?.objective, view.run?.state], ["t2", "Second task", "running"]);
  summary(2100, "t2", ["Starting", "Started", "the second task"]);
  view = reader.plan.view();
  assert.equal(view.plan?.id, "t2");
  assert.equal(view.previous, null);
});

/** A Claude transcript reader fed records in order. */
function claudeRun() {
  const reader = claude.planReader!("s");
  let n = 0;
  const record = (ms: number, type: string, content: unknown, extra: object = {}) =>
    reader.read({ type, uuid: "e" + ++n, sessionId: "s", timestamp: iso(ms), message: { role: type, content }, ...extra }, n);
  return { reader, record };
}

test("Claude: a background task's result continues the run; batched TaskCreate results keep their tasks", () => {
  const { reader, record } = claudeRun();
  record(1000, "user", "Build it", { origin: { kind: "human" } });
  record(1100, "assistant", [
    { type: "tool_use", name: "TaskCreate", id: "a", input: { subject: "Write the parser" } },
    { type: "tool_use", name: "TaskCreate", id: "b", input: { subject: "Test it", description: "With fixtures" } },
  ]);
  // Both results in one record: the envelope's structured result can't say which is which.
  record(
    1200,
    "user",
    [
      { type: "tool_result", tool_use_id: "a", content: "Task #1 created successfully: Write the parser" },
      { type: "tool_result", tool_use_id: "b", content: [{ type: "text", text: "Task #2 created successfully: Test it" }] },
    ],
    { toolUseResult: { task: { id: "9", subject: "Wrong" } } },
  );
  assert.deepEqual(
    reader.plan.steps.map((s) => [s.id, s.text, s.description]),
    [
      ["1", "Write the parser", undefined],
      ["2", "Test it", "With fixtures"],
    ],
  );
  assert.equal(reader.plan.run?.revisions[0].via, "TaskCreate");
  record(1300, "system", undefined, { subtype: "turn_duration" });
  assert.equal(reader.plan.view().plan?.state, "ended");
  const run = reader.plan.run?.id;
  record(1400, "user", "<task-notification><status>completed</status></task-notification>", { origin: { kind: "task-notification" } });
  let view = reader.plan.view();
  assert.equal(view.plan?.id, run, "the same run goes on");
  assert.equal(view.plan?.state, "running");
  record(1500, "assistant", [{ type: "tool_use", name: "TaskUpdate", id: "u", input: { taskId: "1", status: "completed" } }]);
  record(1600, "user", [{ type: "tool_result", tool_use_id: "u" }], {
    toolUseResult: { success: true, taskId: "1", updatedFields: ["status"], statusChange: { from: "pending", to: "completed" } },
  });
  assert.equal(reader.plan.steps[0].status, "completed");
  // A notification marked as metadata continues the run too, and the next task update still applies.
  record(1700, "system", undefined, { subtype: "turn_duration" });
  record(1750, "user", "<task-notification><status>completed</status></task-notification>", { origin: { kind: "task-notification" }, isMeta: true });
  assert.deepEqual([reader.plan.view().plan?.id, reader.plan.view().plan?.state], [run, "running"]);
  record(1800, "assistant", [{ type: "tool_use", name: "TaskUpdate", id: "u2", input: { taskId: "2", status: "completed" } }]);
  record(1801, "user", [{ type: "tool_result", tool_use_id: "u2" }], {
    toolUseResult: { success: true, taskId: "2", updatedFields: ["status"], statusChange: { from: "pending", to: "completed" } },
  });
  assert.equal(reader.plan.steps[1].status, "completed");
  // A prompt from the person (or another agent) is a new run.
  record(2000, "user", "Something else", { origin: { kind: "human" } });
  view = reader.plan.view();
  assert.equal(view.plan, null);
  assert.equal(view.previous?.id, run);
});

test("published plans are placed by time in the run that was going, kept for runs that ended, and have no transcript source", () => {
  const { reader, record } = claudeRun();
  reader.plan.publish([
    { id: "3", at: 2500, steps: [{ text: "Second plan", status: "in_progress" }] },
    { id: "1", at: 1500, steps: [{ text: "First plan", status: "in_progress" }] },
    { id: "2", at: 1900, steps: [{ text: "First plan", status: "completed" }] },
  ]);
  record(1000, "user", "One", { origin: { kind: "human" } });
  record(1800, "system", undefined, { subtype: "turn_duration" });
  record(2000, "user", "Two", { origin: { kind: "human" } });
  const view = reader.plan.view();
  assert.equal(view.plan?.objective, "Two");
  assert.deepEqual(
    view.plan?.revisions.map((r) => [r.via, r.at, r.steps[0].text]),
    [["publish_plan", 2500, "Second plan"]],
  );
  assert.equal(hasTranscriptSource(view.plan!.revisions[0].steps[0].source), false);
  // Both were reported before the second run started: the one after the first run's end marker is still the first run's.
  assert.equal(view.previous, null);
  assert.equal(reader.plan.last?.objective, "One");
  assert.deepEqual(
    reader.plan.last?.revisions.map((r) => r.steps[0].status),
    ["in_progress", "completed"],
  );
});

test("publish_plan: checked arguments, one row per request, a rate limit and bounded storage", async () => {
  const db = openDb(":memory:");
  try {
    assert.deepEqual(planArguments({ plan: [{ step: "  Read the logs ", status: "in_progress" }] }), {
      ok: true,
      steps: [{ text: "Read the logs", status: "in_progress" }],
    });
    for (const bad of [
      {},
      { plan: [] },
      { plan: Array.from({ length: PLAN_LIMITS.steps + 1 }, () => ({ step: "x", status: "pending" })) },
      { plan: [{ step: "x", status: "done" }] },
      { plan: [{ step: "two\nlines", status: "pending" }] },
      { plan: [{ step: "x".repeat(PLAN_LIMITS.text + 1), status: "pending" }] },
      { plan: [{ text: "wrong field", status: "pending" }] },
    ])
      assert.equal(planArguments(bad).ok, false, JSON.stringify(bad).slice(0, 60));

    const principal = { agent: "claude", sessionId: "s1" } as AgentSessionPrincipal;
    const announced: string[] = [];
    const tool = publishPlanTool(db, (session) => announced.push(session));
    const call = (args: object, idempotencyKey: string) =>
      tool.run({ principal, args: args as Record<string, unknown>, idempotencyKey, meta: undefined, grantExpiresAt: 0 });
    const plan = {
      plan: [
        { step: "Read", status: "completed" },
        { step: "Write", status: "pending" },
      ],
    };
    assert.deepEqual(await call(plan, "r1"), { published: true, shown: "1 of 2 steps completed" });
    assert.deepEqual(announced, ["claude:s1"], "open panels are told about a new plan");
    assert.deepEqual(await call(plan, "r1"), { published: true, shown: "1 of 2 steps completed" }, "an exact replay is answered as before");
    assert.equal(planReports(db, "claude:s1").length, 1, "a repeated request is kept once");
    assert.equal(announced.length, 1, "a replay changes nothing to announce");
    const conflict = await call({ plan: [{ step: "Something else", status: "pending" }] }, "r1");
    assert.equal((conflict as { published: boolean }).published, false, "the same request id with a different plan is refused, not dropped");
    assert.equal(planReports(db, "claude:s1")[0].steps[0].text, "Read");
    assert.deepEqual(await call({ plan: [] }, "r2"), { published: false, reason: "plan must list 1 to 30 steps." });
    assert.equal(planReports(db, "claude:other").length, 0, "reports belong to the calling session");

    // At most perMinute reports a minute, per session.
    const now = 10 * 60_000;
    for (let i = 0; i < PLAN_LIMITS.perMinute; i++) assert.ok(addPlanReport(db, "codex:t", "m" + i, [{ text: "x", status: "pending" }], now + i).ok);
    assert.equal(addPlanReport(db, "codex:t", "over", [{ text: "x", status: "pending" }], now + 100).ok, false);
    assert.deepEqual(
      addPlanReport(db, "codex:t", "m" + (PLAN_LIMITS.perMinute - 1), [{ text: "x", status: "pending" }], now + 100),
      { ok: true, replay: true },
      "a retry of the last accepted report isn't charged against the allowance",
    );
    assert.ok(addPlanReport(db, "codex:u", "other", [{ text: "x", status: "pending" }], now + 100).ok, "another session has its own allowance");
    // Each session keeps its newest perSession reports; anything older than retainMs goes.
    for (let i = 0; i < PLAN_LIMITS.perSession + 5; i++) addPlanReport(db, "grok:g", "k" + i, [{ text: "step " + i, status: "pending" }], now + i * 61_000);
    const last = now + (PLAN_LIMITS.perSession + 4) * 61_000;
    const kept = planReports(db, "grok:g", last);
    assert.equal(kept.length, PLAN_LIMITS.perSession);
    assert.equal(kept.at(-1)?.steps[0].text, "step " + (PLAN_LIMITS.perSession + 4));
    // Past retention a report isn't shown, even before anything removes it, and upkeep removes it.
    const later = now + PLAN_LIMITS.retainMs + 200 * 61_000;
    const rows = (session: string) => (db.prepare("SELECT COUNT(*) AS n FROM plan_reports WHERE session = ?").get(session) as { n: number }).n;
    assert.equal(planReports(db, "codex:u", later).length, 0, "an expired report isn't shown");
    assert.equal(rows("codex:u"), 1, "nothing has removed it yet");
    assert.ok(prunePlanReports(db, later) > 0);
    assert.equal(rows("codex:u"), 0, "upkeep removes expired reports");
    addPlanReport(db, "grok:h", "late", [{ text: "x", status: "pending" }], later);
    // A row of a schema this version doesn't know is skipped, not misread.
    db.prepare("INSERT INTO plan_reports(session, at, schema, body, request) VALUES ('grok:h', ?, 'plan/9', '{}', 'future')").run(later);
    assert.equal(planReports(db, "grok:h", later).length, 1);
  } finally {
    db.close();
  }
});

test("the conversation view shows published plans for an agent without native run records, as the session's", () => {
  const dir = mkdtempSync(join(tmpdir(), "ac-published-"));
  const db = openDb(":memory:");
  try {
    const file = join(dir, "grok.jsonl");
    writeFileSync(file, JSON.stringify({ type: "user", text: "hello" }) + "\n");
    db.prepare("INSERT INTO sessions(key,agent,session_id,file) VALUES(?,?,?,?)").run("grok:g1", "grok", "g1", file);
    const engine = new Engine(db, [grok]);
    let view = conversationView(db, engine, "grok:g1", 300, true);
    assert.equal(grok.planReader, undefined);
    assert.equal(view?.supported, false, "no native planning records and nothing published");
    addPlanReport(db, "grok:g1", "r", [{ text: "Only step", status: "in_progress" }]);
    view = conversationView(db, engine, "grok:g1", 300, true);
    assert.equal(view?.supported, true);
    assert.equal(view?.plan?.scope, "session");
    assert.equal(view?.run, null, "no run is claimed");
    assert.equal(view?.plan?.revisions[0].steps[0].text, "Only step");
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the relay passes on the engine's instructions for the tools its integration may call, and starts without an engine", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ac-instructions-"));
  const db = openDb(":memory:");
  const integration = (id: string, tools: string[]): AgentIntegration => ({
    id,
    tools,
    identity: { resolve: async () => ({ ok: false, reason: "unused" }), stillMatches: () => false, grantContextKey: () => id },
  });
  const tools = new AgentTools().register(whoamiTool).register(publishPlanTool(db));
  const integrations = new Integrations().register(integration("alpha", ["whoami", "publish_plan"])).register(integration("beta", ["whoami"]));
  const key = ensureAgentKey(dir);
  const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const json = (r: ServerResponse, status: number, body: unknown) => r.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
    const deps = {
      integrations,
      grants: new Grants(),
      access: new AgentAccess(db),
      bindLimiter: new BindLimiter(),
      projects: new Projects(db),
      tools,
      messenger: new Messenger(db, integrations, { projects: new Projects(db), access: new AgentAccess(db) }),
      agentKey: () => key,
      readBody: async () => ({}),
      json,
    };
    if (!(await handleAgentApi(req, res, new URL(req.url ?? "/", "http://x").pathname, req.method ?? "GET", deps))) json(res, 404, {});
  });
  try {
    const none = await new RelayClient({ client: "alpha" }, { AGENT_CONNECTOR_DATA: dir }).instructions();
    assert.equal(none, undefined, "no engine: the relay starts without instructions");
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    writeFileSync(join(dir, "server.json"), JSON.stringify({ port: (server.address() as { port: number }).port, pid: process.pid }));
    const alpha = await new RelayClient({ client: "alpha" }, { AGENT_CONNECTOR_DATA: dir }).instructions();
    assert.match(alpha ?? "", /publish_plan/);
    assert.equal(await new RelayClient({ client: "beta" }, { AGENT_CONNECTOR_DATA: dir }).instructions(), undefined, "only tools the integration lists");
  } finally {
    server.close();
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
