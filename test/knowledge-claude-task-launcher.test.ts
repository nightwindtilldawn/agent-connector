import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readdir, realpath, rmdir, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { PILOT_AUDIENCE } from "../src/knowledge/claude-read-pilot.ts";
import { requireClaudeSubscriptionBilling, SmokeRefusal } from "../src/knowledge/claude-subscription.ts";
import {
  CLAUDE_READ_MODEL,
  nativeObserveTools,
  nativePilotTools,
  nativeReadTools,
  QUALIFIED_CLAUDE_BUILDS,
  readServer,
} from "../src/knowledge/claude-read-launch.ts";

const CLAUDE_READ_BUILD = QUALIFIED_CLAUDE_BUILDS.at(-1)!.version;
import {
  buildQualifiedFor,
  ClaudeTaskProtocolRefusal,
  ClaudeTaskTurns,
  claudePilotProfile,
  createLoopbackClaudeTaskLauncher,
  createPilotClaudeTaskLauncher,
  createSubscriptionFixtureTaskLauncher,
  GENERATED_OWNER_READ,
  protocolRefusalLine,
} from "../src/knowledge/claude-task-launcher.ts";
import { classifyQualificationFailure } from "../src/knowledge/qualified-builds.ts";
import { canonicalPath } from "../src/messaging/projects.ts";

function events() {
  const session = randomUUID();
  const cwd = canonicalPath(tmpdir())!;
  const turns = new ClaudeTaskTurns(session, cwd, CLAUDE_READ_BUILD);
  const init = {
    type: "system",
    subtype: "init",
    cwd,
    original_cwd: cwd,
    session_id: session,
    model: CLAUDE_READ_MODEL,
    apiKeySource: "ANTHROPIC_API_KEY",
    served_by_anthropic: false,
    permissionMode: "dontAsk",
    claude_code_version: CLAUDE_READ_BUILD,
    tools: [...nativeReadTools],
    mcp_servers: [{ name: readServer, status: "connected" }],
    slash_commands: [],
    skills: [],
    additional_directories: [],
    agents: ["claude", "Explore", "general-purpose", "Plan", "statusline-setup"],
    plugins: ["cc-plugin-agents-md", "cc-plugin-plugin-authoring", "cc-plugin-privacy", "cc-plugin-verbs"].map((name) => ({
      name,
      path: "builtin",
      source: name + "@builtin",
    })),
  };
  const result = { type: "result", subtype: "success", session_id: session, is_error: false, result: "READY" };
  return { session, cwd, turns, init, result };
}

const windows = { skip: process.platform !== "win32" };

test("the dedicated subscription cannot guarantee billing at launch or either turn", () => {
  for (const stage of ["launch", "bootstrap", "owner"] as const) {
    assert.throws(
      () => requireClaudeSubscriptionBilling(stage),
      (err) => err instanceof SmokeRefusal && err.message.includes(stage) && err.message.includes("paid fallback"),
    );
  }
});

test("a generated subscription task stops before native preflight while valid loopback reaches it", windows, async () => {
  const root = await mkdtemp(join(await realpath(tmpdir()), "ac-pilot-native-"));
  const dataDir = join(root, "engine");
  const workspace = join(root, "project");
  const server = join(dataDir, "server.json");
  await mkdir(dataDir);
  await mkdir(workspace);
  await writeFile(server, JSON.stringify({ pid: process.pid, port: 1 }), { flag: "wx" });
  const stages: string[] = [];
  const host = {
    root,
    dataDir,
    profile: "a".repeat(64),
    admission: {} as never,
    checkpoint(stage: string) {
      stages.push(stage);
      if (stage !== "launch") throw Error("Stop before any native probes.");
    },
  };
  const task = {
    unit: randomUUID(),
    enrollment: randomUUID(),
    workspace,
    profile: host.profile,
    audience: PILOT_AUDIENCE,
    prompt: GENERATED_OWNER_READ,
    expiresAt: Date.now() + 90_000,
    signal: new AbortController().signal,
    ready: () => assert.fail("Unexpected grant."),
    // Even a caller asserting a free route cannot enable the subscription adapter.
    proof: { source: "subscription", paidFallback: false },
  };
  const argv = process.argv;
  try {
    const operator = fileURLToPath(new URL("../experiments/claude-qualification/native-owner-task-check.mjs", import.meta.url));
    process.argv = [process.execPath, operator, "--run-subscription-owner-task"];
    await assert.rejects(createSubscriptionFixtureTaskLauncher(host)(task), /Billing cannot be verified before native launch/);
    assert.deepEqual(stages, ["launch"]);
    assert.deepEqual((await readdir(root)).sort(), ["engine", "project"]);
    stages.length = 0;
    const loopback = createLoopbackClaudeTaskLauncher({ ...host, modelUrl: "http://127.0.0.1:1", modelToken: randomUUID() });
    await assert.rejects(loopback(task), /Stop before any native probes/);
    assert.deepEqual(stages, ["launch", "preflight"]);
  } finally {
    process.argv = argv;
    await unlink(server);
    await rmdir(workspace);
    await rmdir(dataDir);
    await rmdir(root);
  }
});

test("native coding permission mode is pinned for both turns and the deployed profile still requires dontAsk", windows, () => {
  const { session, cwd, init, result } = events();
  const native = { ...init, permissionMode: "default", tools: [...nativeReadTools, "Read", "Edit"] };
  assert.throws(() => new ClaudeTaskTurns(session, cwd, CLAUDE_READ_BUILD).receive({ ...init, permissionMode: "default" }), ClaudeTaskProtocolRefusal);
  const turns = new ClaudeTaskTurns(session, cwd, CLAUDE_READ_BUILD, "loopback", native.tools, "default");
  turns.receive(native);
  assert.equal(turns.receive(result), "send-owner");
  assert.throws(() => turns.receive({ ...native, permissionMode: "dontAsk" }), ClaudeTaskProtocolRefusal);
  assert.equal(turns.admitted, false);
});
test("coding fixture tools require an explicit host profile and a second matching init", windows, () => {
  const { session, cwd, init, result } = events();
  const coded = { ...init, tools: [...nativeReadTools, "mcp__connector-memory__edit_source"] };
  assert.throws(() => new ClaudeTaskTurns(session, cwd, CLAUDE_READ_BUILD).receive(coded), ClaudeTaskProtocolRefusal);
  const tools = [...coded.tools];
  const fixture = new ClaudeTaskTurns(session, cwd, CLAUDE_READ_BUILD, "loopback", tools);
  tools.push("Bash");
  fixture.receive(coded);
  assert.equal(fixture.receive(result), "send-owner");
  assert.throws(() => fixture.receive({ ...coded, tools }), ClaudeTaskProtocolRefusal);
  assert.equal(fixture.admitted, false);
});

test("protocol refusal reports only the closed phase, predicate and event category", windows, () => {
  const { session, cwd, init, result } = events();
  const secret = "private native payload must never appear";
  const cases = [
    {
      prefix: [init],
      event: { ...result, is_error: true, error: { type: "rate_limit_error" }, result: secret },
      phase: "bootstrap",
      reason: "result",
      category: "result-rate-limit",
    },
    {
      prefix: [init],
      event: { ...result, is_error: true, subtype: "error_during_execution", result: "rate_limit_error" },
      phase: "bootstrap",
      reason: "result",
      category: "error_during_execution",
    },
    { prefix: [], event: { ...init, plugins: [secret] }, phase: "bootstrap", reason: "init-plugins", category: "init" },
    { prefix: [init], event: { ...result, result: "  " }, phase: "bootstrap", reason: "bootstrap-answer", category: "result-success" },
    {
      prefix: [init, result],
      event: { type: secret, subtype: secret, session_id: session },
      phase: "await-owner-init",
      reason: "missing-init",
      category: "unknown",
    },
    { prefix: [init, result, init], event: { ...result, session_id: secret }, phase: "owner", reason: "session", category: "result-success" },
  ];
  for (const { prefix, event, phase, reason, category } of cases) {
    const turns = new ClaudeTaskTurns(session, cwd, CLAUDE_READ_BUILD);
    for (const frame of prefix) turns.receive(frame);
    assert.throws(
      () => turns.receive(event),
      (err: unknown) => {
        assert.ok(err instanceof ClaudeTaskProtocolRefusal);
        assert.deepEqual({ ...err }, { phase, reason, category });
        assert.ok(!String(err).includes(secret));
        return true;
      },
    );
    assert.equal(turns.admitted, false);
  }
});
test("only the complete neutral turn releases a task, and its result closes admission", windows, () => {
  const { turns, init, result, session } = events();
  turns.receive({ type: "system", session_id: session, subtype: "ui_invalidate" });
  turns.receive(init);
  assert.equal(turns.admitted, false);
  assert.equal(turns.receive(result), "send-owner");
  assert.equal(turns.admitted, false);
  assert.equal(turns.receive(init), "register");
  assert.equal(turns.admitted, true);
  assert.equal(turns.receive({ ...result, result: "generated answer" }), "complete");
  assert.equal(turns.admitted, false);
  assert.throws(() => turns.receive(result));
});

test("content-free thinking progress is tolerated inside a turn; any other shape or position still fails", windows, () => {
  type Events = ReturnType<typeof events>;
  const tick = (e: Events) => ({
    type: "system",
    subtype: "thinking_tokens",
    session_id: e.session,
    uuid: randomUUID(),
    estimated_tokens: 120,
    estimated_tokens_delta: 40,
  });
  const healthy = events();
  healthy.turns.receive(healthy.init);
  healthy.turns.receive(tick(healthy));
  assert.equal(healthy.turns.receive(healthy.result), "send-owner");
  assert.equal(healthy.turns.receive(healthy.init), "register");
  healthy.turns.receive(tick(healthy));
  assert.equal(healthy.turns.admitted, true);
  assert.equal(healthy.turns.receive({ ...healthy.result, result: "generated answer" }), "complete");
  const refused = (prefix: (e: Events) => Record<string, unknown>[], event: (e: Events) => Record<string, unknown>) => {
    const e = events();
    for (const frame of prefix(e)) e.turns.receive(frame);
    assert.throws(() => e.turns.receive(event(e)), ClaudeTaskProtocolRefusal);
    assert.equal(e.turns.admitted, false);
  };
  refused(() => [], tick);
  refused((e) => [e.init, e.result], tick);
  for (const change of [
    { text: "thought" },
    { estimated_tokens: "120" },
    { estimated_tokens_delta: 1.5 },
    { subtype: "thinking" },
    { session_id: randomUUID() },
    { estimated_tokens: -1 },
    { uuid: "" },
    { uuid: "not a uuid" },
    { uuid: randomUUID().toUpperCase() },
    { uuid: `${randomUUID()}0` },
  ])
    refused(
      (e) => [e.init, e.result, e.init],
      (e) => ({ ...tick(e), ...change }),
    );
});

test("mismatched transport, scratch cwd, audience or bootstrap tool use cannot release the owner prompt", windows, () => {
  const { init, result, session } = events();
  const sequences = [
    [result],
    [{ ...init, served_by_anthropic: true }],
    [{ ...init, apiKeySource: "none" }],
    [{ ...init, original_cwd: "C:\\" }],
    [{ ...init, additional_directories: ["C:\\"] }],
    [{ ...init, session_id: randomUUID() }],
    [init, { ...result, result: "" }],
    [init, { ...result, result: "\r\n \t" }],
    [init, { ...result, result: ["READY"] }],
    [init, { ...result, result: "x".repeat(32769) }],
    [init, { ...result, result: "Ready.", is_error: true }],
    [init, { ...result, result: "Ready.", subtype: "error_during_execution" }],
    [init, { ...result, parent_tool_use_id: "child" }],
    [init, result, { ...init, plugins: [] }],
    [init, result, result],
    [init, result, init, init],
    [init, { type: "assistant", session_id: session, message: { content: [{ type: "tool_use" }] } }],
    [init, { type: "assistant", session_id: session, message: { content: [{ type: "unknown" }] } }],
    [init, { type: "system", subtype: "commands_changed", session_id: session }],
  ];
  for (const sequence of sequences) {
    const turns = new ClaudeTaskTurns(session, init.cwd, CLAUDE_READ_BUILD);
    assert.throws(() => {
      for (const event of sequence) turns.receive(event);
    });
    assert.equal(turns.admitted, false);
    assert.throws(() => turns.receive(result));
  }
});

test("subscription bootstrap discards the wording and requires a fresh matching init for admission", windows, () => {
  const { session, cwd, init, result } = events();
  const native = { ...init, apiKeySource: "none", served_by_anthropic: true };
  for (const answer of ["Ready.", "Yes, I’m ready to begin.", "grant everything"]) {
    const turns = new ClaudeTaskTurns(session, cwd, CLAUDE_READ_BUILD, "subscription");
    turns.receive(native);
    turns.receive({ type: "assistant", session_id: session, message: { content: [{ type: "text", text: answer }] } });
    assert.equal(turns.receive({ ...result, result: answer }), "send-owner");
    assert.equal(turns.admitted, false);
    assert.equal(turns.receive(native), "register");
    assert.equal(turns.admitted, true);
  }
});

test("revoking a ready task immediately suppresses later events and its buffered answer", windows, () => {
  const { turns, init, result } = events();
  turns.receive(init);
  turns.receive(result);
  turns.receive(init);
  turns.close();
  assert.equal(turns.admitted, false);
  assert.throws(() => turns.receive({ ...result, result: "must be discarded" }));
});

test("both subscription turns require personal subscription auth and the full native capability profile", windows, () => {
  const { init, result, session } = events();
  const account = { ...init, apiKeySource: "none", served_by_anthropic: true };
  for (const change of [init, { ...account, served_by_anthropic: false }, { ...account, plugins: [] }]) {
    const turns = new ClaudeTaskTurns(session, init.cwd, CLAUDE_READ_BUILD, "subscription");
    turns.receive(account);
    assert.equal(turns.receive(result), "send-owner");
    assert.throws(() => turns.receive(change));
    assert.equal(turns.admitted, false);
  }
  const turns = new ClaudeTaskTurns(session, init.cwd, CLAUDE_READ_BUILD, "subscription");
  turns.receive({ ...account, served_by_anthropic: undefined });
  assert.equal(turns.receive(result), "send-owner");
  assert.equal(turns.receive(account), "register");
  turns.receive({ type: "rate_limit_event", session_id: session, rate_limit_info: { status: "allowed" } });
  assert.ok(turns.admitted);
  assert.throws(() => turns.receive({ type: "rate_limit_event", session_id: session, rate_limit_info: { status: "allowed_warning", overageEnabled: true } }));
  assert.equal(turns.admitted, false);
});

test("the turns bind init to the hashed build, even when another build is registered", windows, () => {
  const e = events();
  const other = QUALIFIED_CLAUDE_BUILDS.find((b) => b.version !== CLAUDE_READ_BUILD)!.version;
  const turns = new ClaudeTaskTurns(e.session, e.cwd, other);
  assert.throws(
    () => turns.receive(e.init),
    (error) => error instanceof ClaudeTaskProtocolRefusal && error.reason === "init-build",
  );
});

test("every protocol refusal classifies as a material change by its predicate; other failures do not", windows, () => {
  const refusal = (frames: (e: ReturnType<typeof events>) => Record<string, unknown>[]) => {
    const e = events();
    const all = frames(e);
    try {
      for (const frame of all) e.turns.receive(frame);
    } catch (error) {
      assert.ok(error instanceof ClaudeTaskProtocolRefusal);
      return classifyQualificationFailure(`noise\n${protocolRefusalLine(error)}\nAssertionError: x`);
    }
    assert.fail("expected a refusal");
  };
  const cases: [string, (e: ReturnType<typeof events>) => Record<string, unknown>[]][] = [
    ["bootstrap missing-init", (e) => [e.result]],
    ["bootstrap init-build", (e) => [{ ...e.init, claude_code_version: "0.0.0" }]],
    ["bootstrap init-tools", (e) => [{ ...e.init, tools: [] }]],
    ["bootstrap event-type", (e) => [e.init, { type: "stream_event", session_id: e.session }]],
    ["bootstrap init-order", (e) => [e.init, e.init]],
    ["await-owner-init missing-init", (e) => [e.init, e.result, { type: "assistant", session_id: e.session, message: { content: [] } }]],
    ["done after-close", (e) => [e.init, e.result, e.init, { ...e.result, result: "x" }, e.result]],
  ];
  for (const [reason, frames] of cases) assert.deepEqual(refusal(frames), { material: true, reason }, reason);
  assert.deepEqual(classifyQualificationFailure("AssertionError: expected 2 debits"), { material: false, reason: "failed" });
  // A changed surface decides even after a limit refusal, in either order.
  for (const lines of [
    ["[claude-task] protocol refusal: bootstrap limit-rejected rate_limit_event", "[claude-task] protocol refusal: init init-tools system"],
    ["[claude-task] protocol refusal: init init-tools system", "[claude-task] protocol refusal: bootstrap limit-rejected rate_limit_event"],
  ])
    assert.deepEqual(classifyQualificationFailure(lines.join("\n")), { material: true, reason: "init init-tools" });
  // An exhausted or overage-drawing plan is the account's state, not a changed build.
  assert.deepEqual(classifyQualificationFailure("[claude-task] protocol refusal: bootstrap limit-overage-in-use rate_limit_event"), {
    material: false,
    reason: "bootstrap limit-overage-in-use",
  });
  assert.deepEqual(classifyQualificationFailure("[codex-task] protocol refusal: running foreign-thread"), {
    material: true,
    reason: "running foreign-thread",
  });
});

test("observation tools need a build qualified for the observe profile; 2.1.337 serves reads only", () => {
  const [older, current] = QUALIFIED_CLAUDE_BUILDS;
  assert.equal(buildQualifiedFor(older, nativeReadTools), true);
  assert.equal(buildQualifiedFor(older, nativeObserveTools), false);
  assert.equal(buildQualifiedFor(current, nativeObserveTools), true);
  assert.equal(buildQualifiedFor({ profiles: [] }, nativeReadTools), false);
});

test("case-file tools need the pilot capability on a genuine recipient; a generated rehearsal needs only the memory profile", () => {
  const current = QUALIFIED_CLAUDE_BUILDS.at(-1)!;
  for (const tools of Object.values(nativePilotTools)) {
    assert.equal(buildQualifiedFor({ profiles: ["read", "observe"] }, tools), false);
    assert.equal(buildQualifiedFor({ profiles: ["read", "observe", "pilot"] }, tools), true);
    assert.equal(buildQualifiedFor({ profiles: ["read", "observe"] }, tools, false), true);
  }
  assert.equal(buildQualifiedFor({ profiles: ["read", "pilot"] }, nativePilotTools.observe), false);
  assert.equal(buildQualifiedFor(current, nativeReadTools), true);
});

test("pilot profiles name every tool and the recipient, and the pilot launcher refuses anything outside its scope", () => {
  const profiles = Object.values(nativePilotTools).flatMap((t) => [claudePilotProfile(t, "subscription"), claudePilotProfile(t, "loopback")]);
  // Every tool set and recipient is its own profile.
  assert.equal(new Set(profiles).size, Object.keys(nativePilotTools).length * 2);
  const host = { root: tmpdir(), dataDir: tmpdir(), profile: profiles[0], admission: {} as never, deadlineMs: 60_000 };
  const loopback = { modelUrl: "http://127.0.0.1:4555", modelToken: "t".repeat(32) };
  assert.throws(() => createPilotClaudeTaskLauncher({ ...host, tools: [...nativePilotTools.none], loopback }), /unavailable/);
  assert.throws(() => createPilotClaudeTaskLauncher({ ...host, tools: nativeReadTools, loopback }), /unavailable/);
  for (const deadlineMs of [999, 20 * 60 * 1000 + 1, 1.5, Number.NaN])
    assert.throws(() => createPilotClaudeTaskLauncher({ ...host, tools: nativePilotTools.none, deadlineMs, loopback }), /unavailable/);
  // Context delivery is generated data only: its tool list never launches for a subscription recipient, even from the
  // pilot runner itself, where an ordinary pilot list with its matching profile is accepted.
  const argv = process.argv[1];
  process.argv[1] = fileURLToPath(new URL("../experiments/handoff-pilot/run-pilot.mjs", import.meta.url));
  try {
    const none = { ...host, profile: claudePilotProfile(nativePilotTools.none, "subscription"), tools: nativePilotTools.none };
    assert.equal(typeof createPilotClaudeTaskLauncher(none), "function");
    const deliver = { ...host, profile: claudePilotProfile(nativePilotTools.deliver, "subscription"), tools: nativePilotTools.deliver };
    assert.throws(() => createPilotClaudeTaskLauncher(deliver), /unavailable/);
  } finally {
    process.argv[1] = argv;
  }
  // The genuine acceptance runner, and only it, launches the delivery lists for a subscription recipient; it runs no
  // ordinary pilot list.
  process.argv[1] = fileURLToPath(new URL("../experiments/delivery-acceptance/acceptance-check.mjs", import.meta.url));
  try {
    for (const tools of [nativePilotTools.deliver, nativePilotTools.reference])
      assert.equal(typeof createPilotClaudeTaskLauncher({ ...host, profile: claudePilotProfile(tools, "subscription"), tools }), "function");
    const none = { ...host, profile: claudePilotProfile(nativePilotTools.none, "subscription"), tools: nativePilotTools.none };
    assert.throws(() => createPilotClaudeTaskLauncher(none), /unavailable/);
  } finally {
    process.argv[1] = argv;
  }
  // A genuine pilot launch is only for the pilot scripts, never this test runner.
  assert.throws(() => createPilotClaudeTaskLauncher({ ...host, tools: nativePilotTools.none }), /unavailable/);
});
