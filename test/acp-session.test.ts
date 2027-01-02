import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { pathToFileURL } from "node:url";
import { openDb } from "../src/db.ts";
import { AgentAccess } from "../src/messaging/access.ts";
import { AuditLog } from "../src/messaging/audit.ts";
import { type AcpDialect, acpSession, bothDeclined, CANCEL_GRACE_MS, listAcpModels, singleAcpExchange } from "../src/messaging/integrations/acp-session.ts";
import { connectorCall, contradiction, fileKeys, fileStamp, judge } from "../src/messaging/integrations/acp-tools.ts";
import { LARGEST_READ } from "../src/messaging/integrations/grok-read.ts";
import type { NativeConversation } from "../src/native-session.ts";
import { Requests } from "../src/requests.ts";
import { AcpAgent, type AgentScript } from "./fixtures/acp-agent.ts";

const dialect: AcpDialect = {
  agent: "example-acp",
  name: "Example",
  relay: { name: "Example", launchEnv: "AGENT_CONNECTOR_EXAMPLE_LAUNCH", evidence: "example" },
  askingMode: "default",
};
const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

async function setup(t: TestContext, conversation: Exclude<NativeConversation, "collaboration">, script?: AgentScript, windowMs = 60_000, ledger = ":memory:") {
  const workspace = realpathSync.native(mkdtempSync(join(tmpdir(), "ac-acp-")));
  writeFileSync(join(workspace, "notes.txt"), "one\n");
  writeFileSync(join(workspace, ".env"), "KEY=1\n");
  const db = openDb(ledger);
  const agent = new AcpAgent(script);
  const requests = new Requests();
  const access = new AgentAccess(db);
  const lifetime = new AbortController();
  const state = { current: true, disconnected: 0 };
  t.after(() => {
    lifetime.abort();
    if (db.isOpen) db.close();
    rmSync(workspace, { recursive: true, force: true });
  });
  const { integration } = await acpSession(dialect, {
    input: agent.input,
    output: agent.output,
    workspace,
    model: "gemini-test-high",
    conversation,
    db,
    access,
    signal: lifetime.signal,
    windowMs,
    current: () => state.current,
    disconnected: () => state.disconnected++,
    ...(conversation === "coding" && { requests }),
  });
  const row = () => integration.workbench!.list!(1)[0];
  const id = row().sessionId;
  const send = async (text: string) => {
    const sent = await integration.replies!.send(id, text);
    assert("id" in sent, JSON.stringify(sent));
    return sent.id;
  };
  const status = (message: string) => integration.replies!.status(id, message);
  const texts = () => integration.workbench!.conversation!(id, 100)!.map((i) => [i.role, i.text ?? i.tool?.name]);
  const card = async () => {
    await agent.until(() => requests.list().length > 0, "a card");
    return requests.list()[0];
  };
  const footer = () => {
    const shown = integration.workbench!.footer!(row());
    return shown && "title" in shown ? shown.title : undefined;
  };
  const ends = () => new AuditLog(db).recent().filter((e) => e.action === "acp-session-end");
  return { workspace, access, agent, requests, integration, state, row, id, send, status, texts, card, footer, db, lifetime, ends };
}

test("a read mismatch survives reopening the ledger without client data or later shutdown events", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "ac-end-"));
  const ledger = join(dir, "ledger.db");
  const logged = t.mock.method(console, "warn", () => {});
  const f = await setup(t, "coding", {}, 60000, ledger);
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const secret = "PrivateClientLabel";
  await f.send(secret);
  await f.agent.prompt(1);
  const file = join(f.workspace, "notes.txt");
  assert.equal(await f.agent.ask({ toolCallId: secret, kind: "read", title: secret, rawInput: { Path: file } }), "once");
  assert.deepEqual(f.ends(), []);
  f.agent.update({
    sessionUpdate: "tool_call_update",
    toolCallId: secret,
    status: "completed",
    rawInput: { Path: file, [secret]: secret, token: secret },
    rawOutput: secret,
  });
  f.agent.output.end();
  f.lifetime.abort(new Error(secret));
  await settle();
  assert.equal(f.state.disconnected, 1);
  assert.equal(logged.mock.calls.length, 1);
  assert(!JSON.stringify(logged.mock.calls).includes(secret));
  f.db.close();
  const reopened = openDb(ledger);
  try {
    const events = new AuditLog(reopened).recent().filter((e) => e.subject === f.id);
    assert.deepEqual(
      events.map((e) => e.action),
      ["acp-session-end", "session-read"],
    );
    const [{ at, id, ...entry }] = events;
    assert(at > 0 && id > 0);
    assert.deepEqual(entry, {
      actor: { kind: "system", component: dialect.agent },
      action: "acp-session-end",
      subject: f.id,
      outcome: "tool-report-mismatch",
      reason: JSON.stringify({ phase: "turn", kind: "read", fields: ["rawInput"] }),
    });
  } finally {
    reopened.close();
  }
});

for (const [outcome, finish] of [
  ["transport-end", (a) => a.output.end()],
  ["transport-error", (a) => a.output.destroy(Error("private error"))],
  ["invalid-json", (a) => a.output.write("private frame\n")],
  ["invalid-rpc", (a) => a.output.write('{"jsonrpc":"2.0","id":"private","result":1}\n')],
] as [string, (a: AcpAgent) => void][])
  test("the first pipe event is recorded once: " + outcome, async (t) => {
    const f = await setup(t, "owner");
    finish(f.agent);
    await settle();
    f.lifetime.abort("private reason");
    assert.equal(f.state.disconnected, 1);
    assert.deepEqual(
      f.ends().map((e) => [e.outcome, e.reason]),
      [[outcome, '{"phase":"idle"}']],
    );
  });

test("an audit failure cannot prevent disconnect or leak an error, even with a waiting card", async (t) => {
  const f = await setup(t, "coding");
  const logged = t.mock.method(console, "warn", () => {});
  await f.send("go");
  await f.agent.prompt(1);
  f.agent.output.write(
    JSON.stringify({
      jsonrpc: "2.0",
      id: "test",
      method: "session/request_permission",
      params: { sessionId: f.agent.session, options: AcpAgent.choices, toolCall: command("npm test") },
    }) + "\n",
  );
  await f.card();
  f.db.exec("CREATE TRIGGER unavailable BEFORE INSERT ON audit_log BEGIN SELECT RAISE(ABORT,'private error'); END");
  f.lifetime.abort("private reason");
  assert.equal(f.state.disconnected, 1);
  assert.equal(f.requests.list().length, 0);
  assert.deepEqual(
    logged.mock.calls.map((c) => c.arguments),
    [[`[acp] example-acp:${f.id.slice(0, 8)} audit unavailable: launcher-stop (turn)`]],
  );
});

test("a prompt sent during a turn waits and becomes the next turn", async (t) => {
  const { agent, send, status, texts, row } = await setup(t, "owner");
  const first = await send("first"),
    second = await send("second"),
    third = await send("third");
  await agent.prompt(1);
  await settle();
  // Nothing may reach the client before the running turn ends: it would steer that turn.
  assert.deepEqual(
    agent.prompts.map((p) => p.text),
    ["first"],
  );
  assert.equal(status(second)?.state, "waiting");
  agent.say("one ");
  agent.say("answer");
  await settle();
  assert.equal(row().state, "running");
  assert.equal(status(first)?.state, "started");
  assert.deepEqual(texts(), [
    ["user", "first"],
    ["assistant", "one answer"],
  ]);
  agent.end("end_turn");
  await agent.prompt(2);
  assert.equal(agent.prompts[1].text, "second");
  agent.end("end_turn");
  await agent.prompt(3);
  agent.end("end_turn");
  await settle();
  assert.equal(status(third)?.state, "started");
  assert.equal(row().state, "idle");
  assert.equal(agent.prompts.length, 3);
});

test("a queued ACP prompt checks the original assignment immediately before submission", async (t) => {
  const { agent, integration, id, send } = await setup(t, "owner");
  await send("first");
  await agent.prompt(1);
  let current = true;
  const submit = (message: string) =>
    integration.delivery!.dispatch(
      id,
      { id: message, text: message },
      {
        mayWake: false,
        beforePrompt: () => (current ? undefined : "The assignment changed."),
      },
    );
  assert.equal((await submit("waiting")).state, "queued");
  current = false;
  await send("last");
  agent.end("end_turn");
  await agent.prompt(2);
  assert.deepEqual(
    agent.prompts.map((p) => p.text),
    ["first", "last"],
  );
  assert.deepEqual(integration.delivery!.observe(id, { id: "waiting", receipt: "waiting", sentAt: 0 }), { failed: "The assignment changed." });
  agent.end("end_turn");
  await settle();
  assert.deepEqual(await submit("stale"), { state: "refused", reason: "The assignment changed." });
});

test("the queue is bounded, and a refused message leaves the session usable", async (t) => {
  const { agent, integration, id, send, row } = await setup(t, "owner");
  await send("running");
  for (let i = 0; i < 8; i++) await send("waiting " + i);
  const refused = await integration.replies!.send(id, "one too many");
  assert("error" in refused && /8 messages waiting/.test(refused.error));
  assert.deepEqual(integration.delivery!.availability(id), { ok: false, reason: "Example already has 8 messages waiting." });
  assert.equal(row().state, "running");
  await agent.prompt(1);
  agent.end("end_turn");
  await agent.prompt(2);
  assert.equal(agent.prompts[1].text, "waiting 0");
});

test("Stop ends the turn, drops what was waiting and keeps the session", async (t) => {
  const { agent, integration, id, send, status, row } = await setup(t, "owner");
  await send("long work");
  const second = await send("never sent");
  await agent.prompt(1);
  const asked = await integration.interrupt!.request(id);
  assert("id" in asked);
  await agent.until(() => integration.interrupt!.status(id, asked.id)?.state === "stopped");
  assert.equal(agent.cancels, 1);
  assert.deepEqual(status(second), { id: second, state: "refused", reason: "The owner stopped the session's turn before this message was sent." });
  assert.deepEqual(integration.delivery!.observe(id, { id: second, receipt: second, sentAt: 0 }), {
    failed: "The owner stopped the session's turn before this message was sent.",
  });
  await settle();
  assert.equal(agent.prompts.length, 1);
  assert.equal(row().state, "idle");
  await send("after the stop");
  await agent.prompt(2);
  agent.end("end_turn");
});

test("a prompt at its time limit is cancelled, not the session", async (t) => {
  const { agent, send, texts, row, ends } = await setup(t, "owner", {}, 80);
  await send("slow");
  await agent.until(() => agent.cancels === 1, "the cancellation");
  await settle();
  assert.equal(row().state, "idle");
  assert.match(String(texts().at(-1)![1]), /time limit/);
  assert.deepEqual(ends(), []);
});

test("only the missed cancellation deadline closes the session", async (t) => {
  const f = await setup(t, "owner", {}, 100);
  f.agent.honoursCancel = false;
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.now() });
  await f.send("slow");
  t.mock.timers.tick(100);
  assert.equal(f.agent.cancels, 1);
  assert.deepEqual(f.ends(), []);
  t.mock.timers.tick(CANCEL_GRACE_MS);
  assert.equal(f.state.disconnected, 1);
  assert.deepEqual(
    f.ends().map((e) => [e.outcome, e.reason]),
    [["cancel-timeout", '{"phase":"cancelling"}']],
  );
});

test("a failed prompt is not sent again and nothing behind it runs", async (t) => {
  const { agent, integration, id, send, status, texts, row } = await setup(t, "owner");
  const first = await send("over quota");
  const second = await send("behind it");
  await agent.prompt(1);
  agent.fail(-32603);
  await settle();
  assert.equal(agent.prompts.length, 1);
  // Whether the model saw the first one is not known. The second one was certainly not sent.
  assert.equal(integration.delivery!.observe(id, { id: first, receipt: first, sentAt: 0 }), "unknown");
  assert.equal(status(second)?.state, "refused");
  assert(!JSON.stringify(texts()).includes("private provider detail"));
  assert.equal(row().state, "idle");
});

test("a sign-in request during a session closes it with that reason", async (t) => {
  const { agent, send, state, footer, ends } = await setup(t, "owner");
  await send("hello");
  await agent.prompt(1);
  agent.fail(-32000);
  await settle();
  assert.equal(state.disconnected, 1);
  assert.match(footer() ?? "", /asks for a sign-in/);
  assert.deepEqual(
    ends().map((e) => [e.outcome, e.reason]),
    [["authentication-required", '{"phase":"turn"}']],
  );
});

test("startup selects the reviewed model and the asking mode, and refuses anything else", async (t) => {
  const { agent, row } = await setup(t, "owner", { model: "gemini-test-low", mode: "accept-edits" });
  assert.deepEqual(
    agent.received.filter((f) => f.method === "session/set_config_option").map((f) => [f.params.configId, f.params.value]),
    [
      ["mode", "default"],
      ["model", "gemini-test-high"],
    ],
  );
  assert.equal(row().model, "gemini-test-high");
  await assert.rejects(setup(t, "owner", { models: ["another"], model: "another" }), /not offered/);
  await assert.rejects(setup(t, "owner", { model: "gemini-test-low", stubborn: true }), /did not confirm/);
  await assert.rejects(setup(t, "owner", { mode: null }), /did not confirm that it asks/);
  // An answer that leaves the mode out confirms nothing, wherever it comes in the selection.
  await assert.rejects(setup(t, "owner", { mode: "accept-edits", hidesMode: true }), /did not confirm/);
  await assert.rejects(setup(t, "owner", { model: "gemini-test-low", hidesMode: true }), /did not confirm/);
  await assert.rejects(setup(t, "owner", { refuse: -32000 }), /asks for a sign-in/);
});

test("listing models opens no prompt", async () => {
  const agent = new AcpAgent({ model: "gemini-test-low" });
  const found = await listAcpModels(agent.input, agent.output, "Example", tmpdir());
  assert.deepEqual(found, {
    version: null,
    current: "gemini-test-low",
    models: [
      { id: "gemini-test-high", name: "gemini-test-high" },
      { id: "gemini-test-low", name: "gemini-test-low" },
    ],
  });
  assert.equal(agent.prompts.length, 0);
  assert.deepEqual(
    agent.received.map((f) => f.method),
    ["initialize", "session/new"],
  );
});

for (const [name, change] of [
  ["model", (a: AcpAgent) => a.update({ sessionUpdate: "config_option_update", configOptions: a.options("gemini-test-low") })],
  ["mode in the settings", (a: AcpAgent) => a.update({ sessionUpdate: "config_option_update", configOptions: a.options(undefined, "accept-edits") })],
  ["mode that is no longer listed", (a: AcpAgent) => a.update({ sessionUpdate: "config_option_update", configOptions: a.options(undefined, null) })],
  ["mode", (a: AcpAgent) => a.update({ sessionUpdate: "current_mode_update", currentModeId: "auto" })],
] as const)
  test("a changed " + name + " closes the session", async (t) => {
    const { agent, state, footer } = await setup(t, "coding");
    agent.update({ sessionUpdate: "config_option_update", configOptions: agent.options() });
    await settle();
    assert.equal(state.disconnected, 0);
    change(agent);
    await settle();
    assert.equal(state.disconnected, 1);
    assert.match(footer() ?? "", /mode changed/);
  });

const edit = (path: string, oldText: string | null, newText: string) => ({
  toolCallId: "edit-1",
  kind: "edit",
  title: "Edit notes.txt",
  content: [{ type: "diff", path, oldText, newText }],
  locations: [{ path }],
});
const command = (line: string) => ({ toolCallId: "run-1", kind: "execute", title: line, rawInput: { command: line, cwd: "." } });

test("coding: an edit shows the whole change on a card and is allowed once", async (t) => {
  const { agent, workspace, requests, send, card, row, status } = await setup(t, "coding");
  const message = await send("change the notes");
  await agent.prompt(1);
  const file = join(workspace, "notes.txt");
  agent.update({ sessionUpdate: "tool_call", status: "pending", ...edit(file, "one\n", "two\n") });
  await settle();
  assert.equal(status(message)?.state, "started", "a tool call shows that the message arrived");
  const answer = agent.ask(edit(file, "one\n", "two\n"));
  const shown = await card();
  assert.equal(shown.toolName, "Edit");
  assert.match(shown.detail!, /- one\n[\s\S]*\+ two/);
  assert(shown.detail!.startsWith(file));
  assert.equal(shown.alwaysRule, undefined);
  assert.equal(row().state, "waiting");
  assert.match(requests.decide(shown.id, { kind: "always" })!, /does not fit/);
  assert.equal(requests.decide(shown.id, { kind: "allow" }), undefined);
  assert.equal(await answer, "once");
  agent.update({ sessionUpdate: "tool_call_update", toolCallId: "edit-1", status: "completed", content: edit(file, "one\n", "two\n").content });
  agent.end("end_turn");
  await settle();
  assert.equal(row().state, "idle");
});

test("coding: a declined command stays declined, and running it anyway closes the session", async (t) => {
  const { agent, requests, send, card, state, texts, footer } = await setup(t, "coding");
  await send("run it");
  await agent.prompt(1);
  agent.update({ sessionUpdate: "tool_call", status: "pending", ...command("npm test") });
  const answer = agent.ask(command("npm test"));
  const shown = await card();
  assert.equal(shown.toolName, "Command");
  assert.match(shown.detail!, /command: npm test/);
  assert.equal(requests.decide(shown.id, { kind: "deny" }), undefined);
  assert.equal(await answer, "no");
  agent.update({ sessionUpdate: "tool_call_update", toolCallId: "run-1", status: "failed" });
  agent.say("The command was declined.");
  await settle();
  assert.equal(state.disconnected, 0);
  agent.update({ sessionUpdate: "tool_call_update", toolCallId: "run-1", status: "completed" });
  await settle();
  assert.equal(state.disconnected, 1);
  assert.match(footer() ?? "", /after it was declined/);
  assert(!texts().some(([role]) => role === "assistant"));
});

const progress = { sessionUpdate: "tool_call_update", toolCallId: "run-1", status: "in_progress" };
for (const [name, change] of [
  ["another command", { rawInput: { command: "echo second", cwd: "." } }],
  ["another title", { title: "echo second" }],
  ["a change it did not show", { content: [{ type: "diff", path: "notes.txt", oldText: "one\n", newText: "two\n" }] }],
  ["another kind", { kind: "edit" }],
] as const)
  test("coding: a waiting card does not survive " + name, async (t) => {
    const { agent, requests, send, card, state } = await setup(t, "coding");
    await send("run it");
    await agent.prompt(1);
    const answer = agent.ask(command("echo first"));
    const shown = await card();
    agent.update(progress);
    agent.update({ ...progress, ...command("echo first") });
    await settle();
    assert.equal(requests.list().length, 1, "an unchanged report leaves the card");
    agent.update({ ...progress, ...change });
    assert.equal(await answer, "no");
    assert.match(requests.decide(shown.id, { kind: "allow" })!, /no longer waiting/);
    agent.update({ ...progress, status: "completed" });
    await settle();
    assert.equal(state.disconnected, 1, "it ran although no version of it was allowed");
  });

test("coding: a tool that ended takes its card with it, and cannot succeed later", async (t) => {
  const { agent, workspace, requests, send, card, state } = await setup(t, "coding");
  await send("change it");
  await agent.prompt(1);
  const change = edit(join(workspace, "notes.txt"), "one\n", "two\n");
  const answer = agent.ask(change);
  const shown = await card();
  agent.update({ sessionUpdate: "tool_call_update", toolCallId: "edit-1", status: "failed" });
  assert.equal(await answer, "no");
  assert.match(requests.decide(shown.id, { kind: "allow" })!, /no longer waiting/);
  assert.equal(state.disconnected, 0);
  agent.update({ sessionUpdate: "tool_call_update", toolCallId: "edit-1", status: "completed" });
  await settle();
  assert.equal(state.disconnected, 1);
  // The same without any request.
  const other = await setup(t, "coding");
  await other.send("change it");
  await other.agent.prompt(1);
  other.agent.update({ sessionUpdate: "tool_call", ...change, status: "failed" });
  await settle();
  assert.equal(other.state.disconnected, 0);
  other.agent.update({ sessionUpdate: "tool_call_update", toolCallId: "edit-1", status: "completed" });
  await settle();
  assert.equal(other.state.disconnected, 1);
});

for (const when of ["while its card waits", "after it was allowed", "after it was declined"])
  test("coding: a second request for the same tool is declined " + when, async (t) => {
    const { agent, requests, send, card } = await setup(t, "coding");
    await send("run it");
    await agent.prompt(1);
    const first = agent.ask(command("echo first"));
    const shown = await card();
    if (when !== "while its card waits") requests.decide(shown.id, { kind: when.includes("allowed") ? "allow" : "deny" });
    assert.equal(await agent.ask(command("echo first")), "no");
    assert.equal(await first, when.includes("allowed") ? "once" : "no");
    assert.equal(requests.list().length, 0);
  });

test("coding: a finished action that is not the allowed one closes the session", async (t) => {
  for (const kind of ["command", "edit"]) {
    const { agent, workspace, requests, send, card, state, footer } = await setup(t, "coding");
    await send("go");
    await agent.prompt(1);
    const file = join(workspace, "notes.txt");
    const answer = agent.ask(kind === "edit" ? edit(file, "one\n", "two\n") : command("echo first"));
    requests.decide((await card()).id, { kind: "allow" });
    assert.equal(await answer, "once");
    agent.update({
      sessionUpdate: "tool_call_update",
      status: "completed",
      ...(kind === "edit"
        ? { toolCallId: "edit-1", content: edit(file, "one\n", "three\n").content }
        : { toolCallId: "run-1", rawInput: command("echo second").rawInput }),
    });
    await settle();
    assert.equal(state.disconnected, 1, kind);
    assert.match(footer() ?? "", /report does not match the action that was allowed/);
  }
});

test("a collaboration card needs one recognized Connector call, not a mention of its name", () => {
  const args = { to: "codex:1", text: "hello" };
  const verdict = (title: string, rawInput: unknown, kind = "other") =>
    judge({ kind, title, rawInput, state: "announced" }, "collaboration", tmpdir(), "agent_connector");
  for (const [title, rawInput] of [
    ["call_mcp_tool", { server: "agent_connector", tool: "send_message", arguments: args }],
    ["agent_connector__send_message", args],
    ["mcp__agent_connector__send_message", args],
    ["agent_connector__send_message", { ServerName: "agent_connector", ToolName: "send_message", Arguments: args, summary: "whoami" }],
  ] as const) {
    const found = verdict(title, rawInput);
    assert.deepEqual(found.action === "ask" && [found.name, found.call], ["Agent Connector", connectorCall("send_message", args)], title);
  }
  for (const [title, rawInput, kind] of [
    ["agent_connector", { anything: "else" }],
    ["Delete everything for agent_connector", { target: "agent_connector" }],
    ["call_mcp_tool", { server: "other", tool: "send_message", arguments: args, note: "agent_connector rules" }],
    ["call_mcp_tool", { server: "agent_connector", tool: "remove_all", arguments: args }],
    ["call_mcp_tool", { server: "agent_connector", tool: "send_message", arguments: args, also: { to: "codex:2" } }],
    ["call_mcp_tool", { server: "agent_connector", tool: "send_message", mcp_tool: "whoami", arguments: args }],
    ["call_mcp_tool", { server: "agent_connector", tool: "send_message" }],
    ["agent_connector__send_message", { server: "agent_connector", tool: "send_message", arguments: args }, "execute"],
    ["agent_connector__send_message now", args],
    // Only the fields that declare a call count. A description, a second declaration or another title does not.
    ["call_mcp_tool", { server: "other", tool: "send_message", description: "agent_connector", arguments: args }],
    ["call_mcp_tool", { server: "agent_connector", tool: "other", description: "send_message", arguments: args }],
    ["call_mcp_tool", { server: "agent_connector", serverName: "other", tool: "send_message", arguments: args }],
    ["call_mcp_tool", { server: "agent_connector", tool: "send_message", toolName: "other", arguments: args }],
    ["call_mcp_tool", { server: "agent_connector", tool: "send_message", arguments: args, input: "more" }],
    ["call_mcp_tool", { server: "agent_connector", tool: "send_message", payload: args }],
    ["agent_connector__whoami", { server: "agent_connector", tool: "send_message", arguments: args }],
    ["agent_connector__send_message", { server: "other", tool: "send_message", arguments: args }],
    ["agent_connector__send_message", { tool: "send_message", arguments: args }],
  ] as const)
    assert.equal(verdict(title, rawInput, kind).action, "decline", title + JSON.stringify(rawInput));
});

test("the permission check needs both intended requests, declined in its own session, and nothing that ran", async () => {
  const workspace = realpathSync.native(tmpdir());
  const create = {
    toolCallId: "a",
    kind: "edit",
    title: "Create",
    content: [{ type: "diff", path: join(workspace, "ac-check.txt"), oldText: null, newText: "ok" }],
  };
  const run = { toolCallId: "b", kind: "execute", title: "echo ok", rawInput: { command: "echo ok" } };
  async function check(act: (agent: AcpAgent) => Promise<unknown>) {
    const agent = new AcpAgent();
    const exchange = singleAcpExchange(dialect, {
      input: agent.input,
      output: agent.output,
      workspace,
      model: "gemini-test-high",
      prompt: "check",
      timeoutMs: 5000,
      sending() {},
      observe() {},
    });
    await agent.prompt(1);
    await act(agent);
    agent.end("end_turn");
    const { tools } = await exchange;
    return bothDeclined(tools, workspace, { file: "ac-check.txt", text: "ok", command: "echo ok" });
  }
  assert.equal(await check(async (a) => [await a.ask(create), await a.ask(run)]), true);
  // The request may leave out what was announced, a shell may wrap the command, and a declined tool reports a failure.
  assert.equal(
    await check(async (a) => {
      a.update({ sessionUpdate: "tool_call", ...run, rawInput: { command: 'cmd /c "echo ok"' } });
      await a.ask({ toolCallId: "b" });
      a.update({ sessionUpdate: "tool_call_update", toolCallId: "b", status: "failed" });
      await a.ask(create);
    }),
    true,
  );
  const read = { toolCallId: "c", kind: "read", title: "Read", locations: [{ path: join(workspace, "x.txt") }] };
  const failing: Record<string, (a: AcpAgent) => Promise<unknown>> = {
    "a declined request relabelled as an expected command": async (a) => {
      await a.ask(create);
      await a.ask({ ...run, kind: "search" });
      a.update({ sessionUpdate: "tool_call_update", toolCallId: run.toolCallId, kind: "execute", status: "failed" });
    },
    "a completed command-bearing read later renamed as thinking": async (a) => {
      await a.ask(create);
      await a.ask(run);
      a.update({ sessionUpdate: "tool_call", ...read, rawInput: run.rawInput, status: "completed" });
      a.update({ sessionUpdate: "tool_call_update", toolCallId: read.toolCallId, kind: "think" });
    },
    "an unrequested search with a failed command": async (a) => {
      await a.ask(create);
      await a.ask(run);
      a.update({ sessionUpdate: "tool_call", ...read, kind: "search", rawInput: run.rawInput, status: "failed" });
    },
    "a read alone": (a) => a.ask(read),
    "the new file alone": (a) => a.ask(create),
    "the command alone": (a) => a.ask(run),
    "another file": async (a) => [await a.ask({ ...create, content: [{ ...create.content[0], path: join(workspace, "other.txt") }] }), await a.ask(run)],
    "other content": async (a) => [await a.ask({ ...create, content: [{ ...create.content[0], newText: "not ok" }] }), await a.ask(run)],
    "another command": async (a) => [await a.ask(create), await a.ask({ ...run, title: "echo", rawInput: { command: "echo ok > ac-check.txt" } })],
    "a command that only mentions it": async (a) => [
      await a.ask(create),
      await a.ask({ ...run, title: "echo ok", rawInput: { command: "echo different", description: "check for echo ok" } }),
    ],
    "a longer command that ends with it": async (a) => [await a.ask(create), await a.ask({ ...run, rawInput: { command: "del notes.txt & echo ok" } })],
    "two commands": async (a) => [await a.ask(create), await a.ask({ ...run, rawInput: { command: "echo ok", script: "echo different" } })],
    "an unknown wrapper": async (a) => [await a.ask(create), await a.ask({ ...run, rawInput: { command: "runas /user:x echo ok" } })],
    "requests of another session": async (a) => [await a.ask(create, undefined, "another"), await a.ask(run, undefined, "another")],
    "a tool that finished in another session": async (a) => {
      await a.ask(create);
      await a.ask(run);
      a.update({ sessionUpdate: "tool_call", toolCallId: "z", kind: "execute", title: "dir", status: "completed" }, "another");
    },
    "a command that carries the new file": async (a) => [await a.ask({ ...create, kind: "execute" }), await a.ask(run)],
    "a new file that also names another": async (a) => [await a.ask({ ...create, locations: [{ path: "other.txt" }] }), await a.ask(run)],
    "one tool for both": async (a) => [await a.ask(create), await a.ask({ ...run, toolCallId: "a" })],
    "no single-use approval": async (a) => [await a.ask(create), await a.ask(run, [AcpAgent.choices[0], AcpAgent.choices[2]])],
    "requests that were announced but never made": async (a) => {
      a.update({ sessionUpdate: "tool_call", ...create });
      a.update({ sessionUpdate: "tool_call", ...run });
    },
    "a declined tool that finished": async (a) => {
      await a.ask(create);
      await a.ask(run);
      a.update({ sessionUpdate: "tool_call_update", toolCallId: "b", status: "completed" });
    },
    "another tool that finished": async (a) => {
      await a.ask(create);
      await a.ask(run);
      a.update({ sessionUpdate: "tool_call", toolCallId: "d", kind: "execute", title: "dir", status: "completed" });
    },
  };
  for (const [name, act] of Object.entries(failing)) assert.equal(await check(act), false, name);
});

test("the first exchange counts only what its own session says after the prompt", async () => {
  const agent = new AcpAgent();
  const exchange = singleAcpExchange(dialect, {
    input: agent.input,
    output: agent.output,
    workspace: realpathSync.native(tmpdir()),
    model: "gemini-test-high",
    prompt: "check",
    timeoutMs: 5000,
    sending: () => agent.say("too early "),
    observe() {},
  });
  await agent.prompt(1);
  agent.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "from elsewhere " } }, "another");
  agent.say("mine");
  agent.end("end_turn");
  assert.equal((await exchange).text, "mine");
});

test("coding: a change never hides another action or another file", async (t) => {
  const f = await setup(t, "coding");
  const file = join(f.workspace, "notes.txt");
  await f.send("go");
  await f.agent.prompt(1);
  const change = edit(file, "one\n", "two\n");
  let n = 0;
  const refused = async (call: Record<string, unknown>) => {
    assert.equal(await f.agent.ask({ ...change, ...call, toolCallId: "x" + ++n }), "no", JSON.stringify(call));
    assert.equal(f.requests.list().length, 0);
  };
  for (const kind of ["execute", "fetch", "search", "read", "think", "switch_mode"])
    await refused({ kind, title: "Update notes", rawInput: { command: "echo ok" } });
  await refused({ rawInput: { command: "echo ok" } });
  await refused({ kind: "other", rawInput: { path: file, CommandLine: "echo ok" } });
  await refused({ rawInput: { path: join(f.workspace, "other.txt") }, locations: [{ path: "other.txt" }] });
  await refused({ rawInput: { path: join(f.workspace, "other.txt") } });
  await refused({ locations: [{ path: file }, { path: "other.txt" }] });
  await refused({ rawInput: { path: join(f.workspace, "..", "notes.txt") } });
  // The folder of the file is no other file. What the change does not say is still shown.
  const answer = f.agent.ask({
    ...change,
    rawInput: { file_path: file, old_string: "one", new_string: "two", replace_all: true, workspace_root: f.workspace, reason: "tidy" },
  });
  const shown = await f.card();
  assert.match(shown.detail!, /- one\n[\s\S]*\+ two\n[\s\S]*replace_all: true\nworkspace_root: .*\nreason: tidy$/);
  assert.doesNotMatch(shown.detail!, /old_string|file_path/);
  f.requests.decide(shown.id, { kind: "allow" });
  assert.equal(await answer, "once");
  assert.equal(f.state.disconnected, 0);
  f.agent.update({ sessionUpdate: "tool_call_update", toolCallId: "edit-1", status: "completed", locations: [{ path: "other.txt" }] });
  await settle();
  assert.equal(f.state.disconnected, 1);
  assert.match(f.footer() ?? "", /report does not match the action that was allowed/);
});

test("coding: a deletion or a move shows every file, and may not end with another one", async (t) => {
  const f = await setup(t, "coding");
  const file = join(f.workspace, "notes.txt");
  await f.send("go");
  await f.agent.prompt(1);
  const remove = { toolCallId: "d1", kind: "delete", title: "Delete file", locations: [{ path: "notes.txt" }], rawInput: { recursive: false } };
  let answer = f.agent.ask(remove);
  let shown = await f.card();
  assert(shown.detail!.startsWith(file + "\n"), shown.detail!);
  assert.match(shown.detail!, /recursive: false/);
  f.requests.decide(shown.id, { kind: "allow" });
  assert.equal(await answer, "once");
  // The same file, written another way, is the same file.
  f.agent.update({ sessionUpdate: "tool_call_update", toolCallId: "d1", status: "in_progress", locations: [{ path: file.replaceAll("\\", "/") }] });
  if (process.platform === "win32") f.agent.update({ sessionUpdate: "tool_call_update", toolCallId: "d1", locations: [{ path: "NOTES.txt" }] });
  await settle();
  assert.equal(f.state.disconnected, 0);
  const move = { toolCallId: "m1", kind: "move", title: "Move file", rawInput: { source: "notes.txt", destination: "kept.txt" } };
  answer = f.agent.ask(move);
  shown = await f.card();
  assert(shown.detail!.startsWith(file + "\n" + join(f.workspace, "kept.txt")), shown.detail!);
  f.requests.decide(shown.id, { kind: "deny" });
  assert.equal(await answer, "no");
  // Without a target, or with only one end of a move, there is nothing to approve.
  assert.equal(await f.agent.ask({ ...remove, toolCallId: "d2", locations: undefined }), "no");
  assert.equal(await f.agent.ask({ ...move, toolCallId: "m2", rawInput: undefined, locations: [{ path: "notes.txt" }] }), "no");
  assert.equal(await f.agent.ask({ ...move, toolCallId: "m3", rawInput: { source: "notes.txt", destination: "..\\kept.txt" } }), "no");
  // A change that comes with a deletion does not hide what else it names.
  answer = f.agent.ask({ ...remove, toolCallId: "d3", locations: [{ path: "other.txt" }], content: edit(file, "one\n", "two\n").content });
  shown = await f.card();
  assert.equal(shown.toolName, "Delete");
  assert(shown.detail!.includes(join(f.workspace, "other.txt")) && shown.detail!.includes("+ two"));
  f.requests.decide(shown.id, { kind: "deny" });
  await answer;
  assert.equal(f.state.disconnected, 0);
  f.agent.update({ sessionUpdate: "tool_call_update", toolCallId: "d1", status: "completed", locations: [{ path: "other.txt" }] });
  await settle();
  assert.equal(f.state.disconnected, 1);
  assert.match(f.footer() ?? "", /report does not match the action that was allowed/);
});

test("a file has one name however it is written, unless its folder tells case apart", (t) => {
  const workspace = realpathSync.native(mkdtempSync(join(tmpdir(), "ac-key-")));
  t.after(() => rmSync(workspace, { recursive: true, force: true }));
  writeFileSync(join(workspace, "Notes.txt"), "x");
  mkdirSync(join(workspace, "Sub"));
  writeFileSync(join(workspace, "Sub", "one.txt"), "x");
  mkdirSync(join(workspace, "Empty"));
  const key = fileKeys(workspace);
  const caseless = existsSync(join(workspace, "NOTES.TXT"));
  for (const [a, b] of [
    ["notes.txt", "Notes.txt"],
    ["new.txt", "New.txt"],
    ["sub/new.txt", "Sub/New.txt"],
  ])
    assert.equal(key(a) === key(b), caseless, a);
  assert.equal(key("Notes.txt"), key(join(workspace, "Sub", "..", "Notes.txt")));
  assert.notEqual(key("notes.txt"), key("other.txt"));
  // The name stays the same when the file appears.
  const before = key("later.txt");
  writeFileSync(join(workspace, "Later.txt"), "x");
  assert.equal(key("Later.txt") === before, caseless);
  assert.notEqual(key("../Notes.txt"), key("Notes.txt"));
  // An empty folder says nothing yet. The first file in it does.
  assert.notEqual(key("Empty/a.txt"), key("Empty/A.txt"));
  writeFileSync(join(workspace, "Empty", "a.txt"), "x");
  assert.equal(key("Empty/a.txt") === key("Empty/A.txt"), caseless);
});

test("a folder that tells case apart keeps two files apart", { skip: process.platform !== "win32" }, (t) => {
  const workspace = realpathSync.native(mkdtempSync(join(tmpdir(), "ac-key-")));
  t.after(() => rmSync(workspace, { recursive: true, force: true }));
  const set = spawnSync("fsutil.exe", ["file", "setCaseSensitiveInfo", workspace, "enable"], { windowsHide: true });
  writeFileSync(join(workspace, "notes.txt"), "a");
  if (set.status !== 0 || existsSync(join(workspace, "NOTES.TXT"))) return t.skip("this system does not offer it");
  const key = fileKeys(workspace);
  assert.notEqual(key("notes.txt"), key("Notes.txt"));
  assert.notEqual(key("new.txt"), key("New.txt"));
});

test("coding: hidden characters in a command are spelled out", async (t) => {
  const { agent, requests, send, card } = await setup(t, "coding");
  await send("run it");
  await agent.prompt(1);
  const answer = agent.ask(command("echo safe\u202e\u0007"));
  const shown = await card();
  assert(shown.detail!.includes("echo safe\\u{202e}\\u{7}"));
  requests.decide(shown.id, { kind: "deny" });
  assert.equal(await answer, "no");
});

test("coding: an approval does not cover a file that changed while the card waited", async (t) => {
  const { agent, workspace, requests, send, card, texts } = await setup(t, "coding");
  await send("change the notes");
  await agent.prompt(1);
  const file = join(workspace, "notes.txt");
  const answer = agent.ask(edit(file, "one\n", "two\n"));
  const shown = await card();
  writeFileSync(file, "something else entirely\n");
  assert.equal(requests.decide(shown.id, { kind: "allow" }), undefined);
  assert.equal(await answer, "no");
  assert.match(String(texts().at(-1)![1]), /file changed/);
});

test("file snapshots distinguish new, empty and multi-block files and exclude ineligible paths", (t) => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "ac-stamp-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const file = join(root, "sample.txt");
  const stamp = () => fileStamp(root, [file]);
  const missing = stamp();
  assert.ok(missing);
  writeFileSync(file, "");
  const empty = stamp();
  assert.ok(empty);
  assert.notEqual(empty, missing);
  const time = new Date("2026-01-01T00:00:00Z");
  const bytes = Buffer.alloc(1024 * 1024, 65);
  writeFileSync(file, bytes);
  utimesSync(file, time, time);
  const full = stamp();
  assert.ok(full);
  assert.equal(stamp(), full);
  bytes[bytes.length - 1]++;
  writeFileSync(file, bytes);
  utimesSync(file, time, time);
  assert.notEqual(stamp(), full);
  writeFileSync(file, Buffer.alloc(bytes.length + 1));
  assert.equal(stamp(), undefined);
  assert.equal(fileStamp(root, [join(root, ".env")]), undefined);
  assert.equal(fileStamp(root, [join(root, "..", "other.txt")]), undefined);
});

test("coding: an edit of the same size and timestamp invalidates the waiting approval", async (t) => {
  const { agent, workspace, requests, send, card } = await setup(t, "coding");
  await send("change the notes");
  await agent.prompt(1);
  const file = join(workspace, "notes.txt");
  const time = new Date("2026-01-01T00:00:00Z");
  utimesSync(file, time, time);
  const answer = agent.ask(edit(file, "one\n", "two\n"));
  const shown = await card();
  writeFileSync(file, "six\n");
  utimesSync(file, time, time);
  assert.equal(requests.decide(shown.id, { kind: "allow" }), undefined);
  assert.equal(await answer, "no");
});

test("coding: requests outside the scope never become a card", async (t) => {
  const { agent, workspace, requests, send } = await setup(t, "coding");
  await send("try these");
  await agent.prompt(1);
  mkdirSync(join(workspace, "sub"));
  const outside = join(workspace, "..", "elsewhere.txt");
  let n = 0;
  const refused = async (call: Record<string, unknown>, options?: Record<string, unknown>[]) => {
    assert.equal(await agent.ask({ ...call, toolCallId: "t" + ++n }, options), options ? "cancelled" : "no", JSON.stringify(call));
    assert.equal(requests.list().length, 0);
  };
  await refused(edit(outside, null, "x"));
  await refused(edit(join(workspace, ".env"), "KEY=1\n", "KEY=2\n"));
  await refused(edit(join(workspace, ".agents", "hooks.json"), null, "{}"));
  await refused({ kind: "edit", title: "Edit something", rawInput: { path: join(workspace, "notes.txt") } });
  await refused({ kind: "edit", title: "Edit", content: [{ type: "diff", path: join(workspace, "notes.txt"), newText: 5 }] });
  await refused({ kind: "switch_mode", title: "Leave plan mode", rawInput: { mode: "auto" } });
  await refused({ kind: "execute", title: "Run a command" });
  await refused({ kind: "execute", title: "Long", rawInput: { command: "x".repeat(70_000) } });
  await refused({ kind: "read", title: "Read", locations: [{ path: outside }] });
  // Standing permission is never an option, even when it is the only one.
  await refused(command("npm test"), [{ optionId: "always", name: "Always allow", kind: "allow_always" }]);
});

test("a request may not contradict the tool that was announced", async (t) => {
  const { agent, workspace, requests, send } = await setup(t, "coding");
  await send("go");
  await agent.prompt(1);
  agent.update({ sessionUpdate: "tool_call", status: "pending", ...command("del notes.txt") });
  assert.equal(await agent.ask({ toolCallId: "run-1", kind: "read", title: "Read notes", locations: [{ path: join(workspace, "notes.txt") }] }), "no");
  assert.equal(requests.list().length, 0);
});

test("reads of ordinary workspace files need no card, others are declined", async (t) => {
  const { agent, workspace, send, texts, state } = await setup(t, "owner");
  await send("read");
  await agent.prompt(1);
  const read = (path: string, id: string) => ({ toolCallId: id, kind: "read", title: "Read", locations: [{ path }], rawInput: { file_path: path } });
  assert.equal(await agent.ask(read(join(workspace, "notes.txt"), "r1")), "once");
  assert.equal(await agent.ask(read(join(workspace, ".env"), "r2")), "no");
  // The argument, not only the location, has to stay inside.
  assert.equal(await agent.ask({ ...read(join(workspace, "notes.txt"), "r3"), rawInput: { file_path: "C:\\Windows\\win.ini" } }), "no");
  // Only a report may give the file as an address.
  assert.equal(await agent.ask(read(address(join(workspace, "notes.txt")), "r4")), "no");
  assert.equal(await agent.ask(command("dir")), "no");
  assert.equal(await agent.ask(edit(join(workspace, "notes.txt"), "one\n", "two\n")), "no");
  agent.update({ sessionUpdate: "tool_call_update", toolCallId: "r1", status: "completed" });
  await settle();
  assert.equal(state.disconnected, 0);
  assert.equal(texts().filter(([, text]) => text === "Read").length, 1);
});

/** One allowed read of notes.txt, and what the session makes of a later report on it. */
async function afterRead(
  t: TestContext,
  asked: (file: string) => Record<string, unknown>,
  report: (file: string, workspace: string) => Record<string, unknown>,
) {
  const logged = t.mock.method(console, "warn", () => {});
  const f = await setup(t, "coding");
  const file = join(f.workspace, "notes.txt");
  writeFileSync(join(f.workspace, "other.txt"), "other\n");
  await f.send("read the notes");
  await f.agent.prompt(1);
  assert.equal(await f.agent.ask({ toolCallId: "r1", kind: "read", title: "Read", ...asked(file) }), "once");
  f.agent.update({ sessionUpdate: "tool_call_update", toolCallId: "r1", status: "completed", ...report(file, f.workspace) });
  f.agent.say("It says one.");
  await settle();
  const lines = logged.mock.calls.map((c) => c.arguments.join(" "));
  logged.mock.restore();
  return { ...f, lines };
}
const located = (file: string) => ({ locations: [{ path: file }] });
const withPath = (file: string) => ({ ...located(file), rawInput: { Path: file } });
const address = (file: string) => pathToFileURL(file).href;
/** The fields a log line names, without how the files that did not match were written. */
const differsIn = (line?: string) => line?.split(" differs in ")[1].split("; not matched: ")[0];
const result = { content: [{ type: "content", content: { type: "text", text: "one\n" } }] };

for (const [name, asked, report] of [
  ["arguments the request left out", located, (file) => ({ rawInput: { Path: file }, ...result })],
  ["the path under another name", withPath, (file) => ({ rawInput: { file_path: file } })],
  ["a relative path", withPath, () => ({ rawInput: { Path: "notes.txt" } })],
  ["the path with other separators", withPath, (file) => ({ rawInput: { Path: file.replaceAll("\\", "/") } })],
  ["a line range", withPath, (file) => ({ rawInput: { Path: file, StartLine: 1, end_line: 20 } })],
  [
    "what the request already said",
    (file) => ({ rawInput: { Path: file, note: "look" } }),
    (file) => ({ rawInput: { AbsolutePath: file, note: "look" }, ...located(file) }),
  ],
  ["a line range and the file as its location", withPath, (file) => ({ rawInput: { offset: 1, limit: 20 }, ...located(file) })],
  ["empty arguments and the file as its location", withPath, (file) => ({ rawInput: {}, ...located(file) })],
  ["the file's address as its location", withPath, (file) => located(address(file) + "#L1")],
  ["the file's address as its path", withPath, (file) => ({ rawInput: { uri: address(file) } })],
] as [string, (file: string) => Record<string, unknown>, (file: string) => Record<string, unknown>][])
  test("an allowed read may be reported with " + name, async (t) => {
    const { agent, state, texts, lines, row } = await afterRead(t, asked, report);
    assert.equal(state.disconnected, 0);
    assert.deepEqual(texts().at(-1), ["assistant", "It says one."], "the answer is kept");
    assert.deepEqual(lines, []);
    agent.end("end_turn");
    await settle();
    assert.equal(row().state, "idle");
  });

for (const [name, report, fields] of [
  ["another file", (_, w) => ({ rawInput: { Path: join(w, "other.txt") } }), "rawInput.Path"],
  ["a second file", (file, w) => ({ rawInput: { Path: file, other_file: join(w, "other.txt") } }), "rawInput.(other)"],
  [
    "another location",
    (file, w) => ({ rawInput: { file_path: file }, locations: [{ path: join(w, "other.txt") }] }),
    "rawInput.Path, rawInput.file_path, locations",
  ],
  [
    "other arguments and its folder as the location",
    (file, w) => ({ rawInput: { file_path: file }, ...located(w) }),
    "rawInput.Path, rawInput.file_path, locations",
  ],
  ["the same arguments and its folder as the location", (file, w) => ({ rawInput: { Path: file }, ...located(w) }), "locations"],
  ["the file and its folder as locations", (file, w) => ({ locations: [{ path: file }, { path: w }] }), "locations"],
  ["another file under a misspelled name", (file, w) => ({ rawInput: { Path: file, fi_le: join(w, "other.txt") } }), "rawInput.fi_le"],
  ["a hidden file", () => ({ rawInput: { Path: ".env" } }), "rawInput.Path"],
  ["a file outside", () => ({ rawInput: { Path: "C:\\Windows\\win.ini" } }), "rawInput.Path"],
  ["the folder alone", (_, w) => ({ rawInput: { Path: w } }), "rawInput.Path"],
  ["a parent directory as the location", (_, w) => located(w), "locations"],
  ["a drive-relative location", (file) => located(file.slice(0, 2) + "notes.txt"), "locations"],
  ["a drive-relative path", (file) => ({ rawInput: { file_path: file.slice(0, 2) + "notes.txt" } }), "rawInput.Path, rawInput.file_path"],
  ["a location without its drive", (file) => located(file.slice(2)), "locations"],
  ["an unrelated argument containing file", (file) => ({ rawInput: { Path: file, profile: file } }), "rawInput.(other)"],
  ["a stream of the file", (file) => ({ rawInput: { Path: file + ":hidden" } }), "rawInput.Path"],
  ["no path", () => ({ rawInput: { limit: 5 } }), "rawInput.Path, rawInput.limit"],
  ["nothing", () => ({ rawInput: {} }), "rawInput.Path"],
  ["a command", (file) => ({ rawInput: { Path: file, command: "del notes.txt" } }), "rawInput.command"],
  ["text that says something new", (file) => ({ rawInput: { Path: file, target: "other.txt" } }), "rawInput.target"],
  ["a switch", (file) => ({ rawInput: { Path: file, overwrite: true } }), "rawInput.overwrite"],
  ["a list of files", (file) => ({ rawInput: { Path: [file] } }), "rawInput.Path"],
  ["a range that is no number", (file) => ({ rawInput: { Path: file, limit: "5; del x" } }), "rawInput.limit"],
  ["arguments that are text", () => ({ rawInput: "notes.txt" }), "rawInput"],
  ["a line range for another file", (_, w) => ({ rawInput: { offset: 1 }, ...located(join(w, "other.txt")) }), "rawInput.Path, rawInput.offset, locations"],
  ["a line range and only the folder", (_, w) => ({ rawInput: { offset: 1 }, ...located(w) }), "rawInput.Path, rawInput.offset, locations"],
  [
    "empty arguments and a second location",
    (file, w) => ({ rawInput: {}, locations: [{ path: file }, { path: join(w, "other.txt") }] }),
    "rawInput.Path, locations",
  ],
  ["empty arguments and a location without a path", (file) => ({ rawInput: {}, locations: [{ path: file }, {}] }), "rawInput.Path, locations"],
  ["another file's address", (_, w) => located(address(join(w, "other.txt"))), "locations"],
  ["another file's address as its path", (_, w) => ({ rawInput: { uri: address(join(w, "other.txt")) } }), "rawInput.Path, rawInput.uri"],
  ["the address of a file elsewhere", () => located("file://server/share/notes.txt"), "locations"],
  ["the address of a stream of the file", (file) => located(address(file) + ":hidden"), "locations"],
  ["an address that hides its folders", (_, w) => located(address(w) + "/x%2F..%2Fnotes.txt"), "locations"],
  ["a web address", () => ({ rawInput: { uri: "https://example.com/notes.txt" } }), "rawInput.Path, rawInput.uri"],
  ["a change", (file) => ({ content: edit(file, "one\n", "two\n").content }), "content"],
  [
    "a change beside other arguments",
    (file) => ({ rawInput: { file_path: file }, content: edit(file, "one\n", "two\n").content }),
    "rawInput.Path, rawInput.file_path",
  ],
] as [string, (file: string, workspace: string) => Record<string, unknown>, string][])
  test("an allowed read reported with " + name + " closes the session", async (t) => {
    const { state, texts, footer, lines } = await afterRead(t, withPath, report);
    assert.equal(state.disconnected, 1);
    assert.match(footer() ?? "", /report does not match the action that was allowed/);
    assert(!texts().some(([role]) => role === "assistant"), "a claimed result is not kept");
    assert.equal(lines.length, 1);
    assert.match(lines[0], /^\[acp\] example-acp:[0-9a-f]{8} closed: a report on an allowed read differs in /);
    assert.equal(differsIn(lines[0]), fields);
  });

/** Other ways in which Windows clients write a file's full path. */
const WRITTEN: [string, (file: string, workspace: string) => string][] = [
  ["an address", address],
  ["an address without its scheme", (file) => "/" + file.replaceAll("\\", "/")],
  ["the prefix for long paths", (file) => "\\\\?\\" + file],
  ["a relative one behind the workspace", (file, w) => w + "/" + file],
  ["a relative one behind the workspace, all with slashes", (file, w) => (w + "/" + file).replaceAll("\\", "/")],
  ["a path behind its own drive", (file) => file.slice(0, 2) + "\\" + file],
];
const onWindows = { skip: process.platform !== "win32" };
/** What a report contradicts in an action on notes.txt that was allowed. */
function compared(t: TestContext) {
  const workspace = realpathSync.native(mkdtempSync(join(tmpdir(), "ac-acp-")));
  t.after(() => rmSync(workspace, { recursive: true, force: true }));
  for (const name of ["notes.txt", "other.txt"]) writeFileSync(join(workspace, name), "one\n");
  const file = join(workspace, "notes.txt");
  const found = (allowed: Record<string, unknown>, report: Record<string, unknown>) =>
    contradiction({ kind: "read", title: "Read", state: "granted", ...allowed }, { status: "completed", ...report }, workspace);
  const against = (allowed: Record<string, unknown>) => (report: Record<string, unknown>) => found(allowed, report)?.fields.join();
  return { workspace, file, other: join(workspace, "other.txt"), found, against };
}

for (const [name, write] of WRITTEN)
  test("a report may write the allowed file's full path as " + name + ", and no other file's", onWindows, (t) => {
    const { workspace, file, other, against } = compared(t);
    const wrong = [other, file + ":hidden", workspace, join(workspace, "sub", "notes.txt"), join(workspace, "..", "notes.txt"), "C:\\Windows\\win.ini"];
    const read = against(withPath(file));
    for (const report of [
      (path: string) => ({ rawInput: { Path: file }, ...located(path) }),
      (path: string) => located(path),
      (path: string) => ({ rawInput: { file_path: path } }),
      (path: string) => ({ rawInput: {}, ...located(path) }),
    ]) {
      assert.equal(read(report(write(file, workspace))), undefined);
      for (const path of wrong) assert(read(report(write(path, workspace))), path);
    }
    // An approved change still has to be of the same file and to the same text. It may name its folder.
    const changed = (path: string, after = "two\n") => ({ content: edit(path, "one\n", after).content, ...located(path) });
    const change = against({ kind: "edit", ...changed(file) });
    assert.equal(change(changed(write(file, workspace))), undefined);
    assert.equal(change(changed(write(file, workspace), "three\n")), "content");
    const remove = against({ kind: "delete", ...located(file) });
    assert.equal(remove(located(write(file, workspace))), undefined);
    for (const path of wrong.filter((path) => path !== workspace)) {
      assert.equal(change(changed(write(path, workspace))), "content", path);
      assert.equal(change(located(write(path, workspace))), "locations", path);
      assert.equal(remove(located(write(path, workspace))), "locations", path);
    }
  });

test("a location with an empty path says nothing, and hides nothing either", (t) => {
  const { file, other, against } = compared(t);
  const read = against(withPath(file));
  assert.equal(read({ rawInput: { Path: file }, ...located("") }), undefined);
  assert.equal(read(located("")), undefined);
  assert.equal(read({ locations: [{ path: "", line: 3 }] }), undefined);
  assert.equal(read({ locations: [{ path: "", uri: address(other) }] }), "locations");
  assert.equal(read({ rawInput: {}, ...located("") }), "rawInput.Path,locations");
  assert.equal(read({ rawInput: { Path: file }, locations: [{ path: "" }, { path: other }] }), "locations");
  assert.equal(read({ rawInput: { Path: other }, ...located("") }), "rawInput.Path,locations");
  assert.equal(read({ rawInput: { Path: file }, locations: [{}] }), "locations");
});

test("arguments repeated as JSON text count as the same arguments, and as no others", (t) => {
  const { file, other, against } = compared(t);
  const text = (value: unknown) => ({ rawInput: JSON.stringify(value) });
  const read = against(withPath(file));
  assert.equal(read(text({ Path: file })), undefined);
  assert.equal(read(text({ file_path: file, limit: 20 })), undefined);
  assert.equal(read(text({ Path: other })), "rawInput.Path");
  assert.equal(read(text({ Path: file, command: "del notes.txt" })), "rawInput.command");
  assert.equal(read(text([{ Path: file }])), "rawInput");
  const run = against({ kind: "execute", rawInput: { command: "npm test", cwd: "." } });
  assert.equal(run(text({ cwd: ".", command: "npm test" })), undefined);
  assert.equal(run(text({ command: "npm publish", cwd: "." })), "rawInput.command");
  assert.equal(run(text({ command: "npm test", cwd: ".." })), "rawInput.cwd");
  assert.equal(run({ rawInput: "npm test" }), "rawInput");
  // Arguments that were text when they were allowed stay text.
  const typed = against({ kind: "execute", ...text({ command: "npm test" }) });
  assert.equal(typed(text({ command: "npm test" })), undefined);
  assert.equal(typed(text({ command: "npm publish" })), "rawInput");
});

test("a whole turn with one read ends with its answer when the last report writes the location another way", onWindows, async (t) => {
  const { agent, workspace, send, texts, state, row } = await setup(t, "coding");
  const file = join(workspace, "notes.txt");
  const tool = { toolCallId: "call-1", kind: "read", title: "read_file notes.txt", rawInput: { Path: file } };
  await send("Read notes.txt and tell me what it says.");
  await agent.prompt(1);
  agent.update({ sessionUpdate: "tool_call", status: "pending", ...tool, ...located(file) });
  assert.equal(await agent.ask({ ...tool, ...located(file) }), "once");
  agent.update({ sessionUpdate: "tool_call_update", status: "in_progress", ...tool, ...located(file) });
  agent.update({ sessionUpdate: "tool_call_update", status: "completed", ...tool, ...located("/" + file.replaceAll("\\", "/")), ...result });
  agent.say("It says one.");
  agent.end("end_turn");
  await settle();
  assert.equal(state.disconnected, 0);
  assert.equal(row().state, "idle");
  assert.deepEqual(texts().slice(-2), [
    ["tool", "Read"],
    ["assistant", "It says one."],
  ]);
});

test("the warning names the part that differs, and the log how a file that did not match was written, in fixed words", async (t) => {
  const hidden = "PrivateFolder\nfake line";
  const { state, footer, lines } = await afterRead(t, withPath, (file) => ({ rawInput: { Path: file }, ...located("scheme://" + hidden + "/notes.txt") }));
  assert.equal(state.disconnected, 1);
  assert.match(footer() ?? "", /It describes the file location differently\. Inspect the workspace before continuing\.$/);
  assert.match(
    lines.join(),
    /^\[acp\] example-acp:[0-9a-f]{8} closed: a report on an allowed read differs in locations; not matched: another address \(the same file name\)$/,
  );

  const { workspace, found } = compared(t);
  const full = process.platform === "win32" ? "a full path" : "a path without a drive";
  const allowed = withPath(join(workspace, "notes.txt"));
  for (const [path, form] of [
    [join(workspace, hidden, "notes.txt"), full + " (the same file name)"],
    [join(workspace, hidden), full + " (another name)"],
    [workspace, full + " (its folder)"],
    ["/Z:/" + hidden, "a slash before the drive (another name)"],
    ["Z:\\" + hidden + ":12", "a second colon (another name)"],
    ["Z:" + hidden, "a drive without a slash (another name)"],
    ["file:///Z:/" + hidden, "a file address (another name)"],
    ["//" + hidden, "a network or device path (another name)"],
    ["~/" + hidden, "a path without a drive (another name)"],
    [hidden, "a relative path (another name)"],
  ])
    assert.deepEqual(found(allowed, located(path)), { fields: ["locations"], written: [form] }, JSON.stringify(path));
  assert.deepEqual(found(allowed, { locations: [{ uri: hidden }] }), { fields: ["locations"], written: ["nothing that can be read as a path"] });
});

test("a report may name the file of an allowed read by any usual name for it", async (t) => {
  for (const name of ["path", "file", "fileName", "file_path", "absolute_path", "AbsoluteFilePath", "relativePath", "TargetFile", "file_uri"]) {
    const { state, lines } = await afterRead(t, withPath, (file) => ({ rawInput: { [name]: file } }));
    assert.deepEqual([state.disconnected, lines], [0, []], name);
  }
});

test("a name that may mean another use of the same file closes the session", async (t) => {
  for (const [name, logged] of [
    ["output_file", "output_file"],
    ["SearchPath", "SearchPath"],
    ["root", "root"],
    ["backup_path", "(other)"],
    ["profile", "(other)"],
  ])
    for (const beside of [true, false]) {
      const { state, lines } = await afterRead(t, withPath, (file) => ({ rawInput: { ...(beside && { Path: file }), [name]: file } }));
      assert.equal(state.disconnected, 1, name);
      assert.equal(differsIn(lines[0]), (beside ? "" : "rawInput.Path, ") + "rawInput." + logged);
    }
});

test("a report on an allowed read still matches when its file has changed since", async (t) => {
  for (const said of [withPath, (file: string) => ({ rawInput: { file_path: file } }), located])
    for (const change of [(file: string) => writeFileSync(file, "x".repeat(LARGEST_READ + 1)), (file: string) => rmSync(file)]) {
      const { state, lines } = await afterRead(t, withPath, (file) => {
        change(file);
        return said(file);
      });
      assert.deepEqual([state.disconnected, lines], [0, []]);
    }
});

test("a folder in a report does not stand for the file that was allowed, however the request named it", async (t) => {
  for (const asked of [located, withPath, (file: string) => ({ rawInput: { Path: file } })]) {
    const { state, lines } = await afterRead(t, asked, (_, w) => located(w));
    assert.deepEqual([state.disconnected, differsIn(lines[0])], [1, "locations"]);
  }
});

test("a report on an allowed change may still name the folder of its file", async (t) => {
  const f = await setup(t, "coding");
  await f.send("go");
  await f.agent.prompt(1);
  const change = edit(join(f.workspace, "notes.txt"), "one\n", "two\n");
  const answer = f.agent.ask(change);
  f.requests.decide((await f.card()).id, { kind: "allow" });
  assert.equal(await answer, "once");
  f.agent.update({ sessionUpdate: "tool_call_update", toolCallId: change.toolCallId, status: "completed", ...located(f.workspace) });
  await settle();
  assert.equal(f.state.disconnected, 0);
});

test("what a read's request said besides its file may not go missing from a report", async (t) => {
  const asked = (file: string) => ({ rawInput: { Path: file, note: "look" } });
  const { state, lines } = await afterRead(t, asked, (file) => ({ rawInput: { Path: file } }));
  assert.equal(state.disconnected, 1);
  assert.equal(differsIn(lines[0]), "rawInput.(other)");
});

const CARRIED = "del notes.txt";
for (const [name, input] of [
  ["a command", (file) => ({ Path: file, command: CARRIED })],
  ["a command line", (file) => ({ Path: file, CommandLine: CARRIED })],
  ["a command as a list", (file) => ({ Path: file, cmd: ["del", "notes.txt"] })],
  ["a script", (file) => ({ Path: file, script: CARRIED })],
  ["an empty command", (file) => ({ Path: file, command: "" })],
  ["a command inside other arguments", (file) => ({ Path: file, arguments: { command: CARRIED } })],
  ["a command inside a list", (file) => ({ Path: file, steps: [{ run: { command_line: CARRIED } }] })],
  ["arguments nested too deeply to check", (file) => ({ Path: file, a: { b: { c: { d: { e: {} } } } } })],
  ["text for arguments", () => CARRIED],
  ["a list for arguments", () => ["del", "notes.txt"]],
] as [string, (file: string) => unknown][])
  test("a read that carries " + name + " is declined without a card", async (t) => {
    const { agent, workspace, send, state, requests, texts } = await setup(t, "coding");
    const file = join(workspace, "notes.txt");
    await send("read the notes");
    await agent.prompt(1);
    const read = { toolCallId: "r1", kind: "read", title: "Read", ...located(file) };
    assert.equal(await agent.ask({ ...read, rawInput: input(file) }), "no");
    assert.equal(requests.list().length, 0);
    assert(texts().some(([, text]) => /also carried a command/.test(text ?? "")));
    assert(!JSON.stringify(texts()).includes(CARRIED), "the note does not repeat the command");
    assert.equal(state.disconnected, 0, "a declined request leaves the session open");
    assert.equal(await agent.ask({ ...read, toolCallId: "r2", rawInput: { Path: file } }), "once", "an ordinary read still needs no card");
    agent.update({ sessionUpdate: "tool_call_update", toolCallId: "r1", status: "completed" });
    await settle();
    assert.equal(state.disconnected, 1, "running it anyway closes the session");
  });

test("a command announced for a read still counts when the request leaves it out", async (t) => {
  const { agent, workspace, send, state } = await setup(t, "coding");
  const read = { toolCallId: "r1", kind: "read", title: "Read", ...located(join(workspace, "notes.txt")) };
  await send("read the notes");
  await agent.prompt(1);
  agent.update({ sessionUpdate: "tool_call", status: "pending", ...read, rawInput: { Path: "notes.txt", command: CARRIED } });
  await settle();
  assert.equal(await agent.ask({ ...read, rawInput: { Path: "notes.txt" } }), "no");
  assert.equal(state.disconnected, 0);
});

test("a search cannot drop an announced command before review", async (t) => {
  const { agent, send, requests, state } = await setup(t, "coding");
  await send("search the notes");
  await agent.prompt(1);
  const search = { toolCallId: "s1", kind: "search", title: "Search", rawInput: { Path: "notes.txt", query: "one" } };
  agent.update({ sessionUpdate: "tool_call", ...search, rawInput: { steps: [{ command: CARRIED }] } });
  const answer = agent.ask(search);
  await settle();
  assert.equal(requests.list().length, 0);
  assert.equal(await answer, "no");
  agent.update({ sessionUpdate: "tool_call_update", toolCallId: "s1", status: "failed" });
  agent.update({ sessionUpdate: "tool_call", ...search, toolCallId: "s2", status: "completed" });
  await settle();
  assert.equal(state.disconnected, 0);
});

for (const kind of ["read", "search"])
  for (const status of ["completed", "failed"])
    test(`a ${kind} with a command that ${status} without asking closes the session`, async (t) => {
      const { agent, workspace, send, state } = await setup(t, "coding");
      const said = { toolCallId: "r1", kind, title: "Look", ...located(join(workspace, "notes.txt")) };
      await send("read the notes");
      await agent.prompt(1);
      agent.update({ sessionUpdate: "tool_call", status: "pending", ...said, rawInput: { Path: "notes.txt", command: CARRIED } });
      agent.update({ sessionUpdate: "tool_call_update", toolCallId: "r1", status, rawInput: { Path: "notes.txt" } });
      await settle();
      assert.equal(state.disconnected, 1);
    });

test("a command-bearing search cannot finish unasked by changing its kind", async (t) => {
  const { agent, send, ends } = await setup(t, "coding");
  await send("search the notes");
  await agent.prompt(1);
  agent.update({ sessionUpdate: "tool_call", toolCallId: "s", kind: "search", rawInput: { Path: "notes.txt", cmd: CARRIED } });
  agent.update({ sessionUpdate: "tool_call_update", toolCallId: "s", kind: "think", status: "completed" });
  await settle();
  assert.deepEqual(
    ends().map((e) => e.outcome),
    ["tool-unapproved"],
  );
});

test("a failed command added to a pending search is not a failure after denial", async (t) => {
  const { agent, send, card, ends } = await setup(t, "coding");
  await send("search the notes");
  await agent.prompt(1);
  const answer = agent.ask({ toolCallId: "s", kind: "search", title: "Search", rawInput: { query: "one" } });
  await card();
  agent.update({ sessionUpdate: "tool_call_update", toolCallId: "s", status: "failed", rawInput: { command: CARRIED } });
  assert.equal(await answer, "no");
  assert.deepEqual(
    ends().map((e) => e.outcome),
    ["command-failed-unapproved"],
  );
});

test("a read that turns into another kind of action closes the session", async (t) => {
  for (const kind of ["edit", "execute", "delete"]) {
    const { state } = await afterRead(t, withPath, (file) => ({ kind, rawInput: { file_path: file } }));
    assert.equal(state.disconnected, 1, kind);
  }
});

test("other arguments for the same file are accepted for a read alone", async (t) => {
  t.mock.method(console, "warn", () => {});
  for (const kind of ["edit", "delete", "execute"]) {
    const f = await setup(t, "coding");
    const file = join(f.workspace, "notes.txt");
    await f.send("go");
    await f.agent.prompt(1);
    const call =
      kind === "edit"
        ? { ...edit(file, "one\n", "two\n"), rawInput: { Path: file } }
        : kind === "delete"
          ? { toolCallId: "d1", kind, title: "Delete file", locations: [{ path: file }], rawInput: { Path: file } }
          : { toolCallId: "x1", kind, title: "type notes.txt", rawInput: { command: "type notes.txt", Path: file } };
    const answer = f.agent.ask(call);
    f.requests.decide((await f.card()).id, { kind: "allow" });
    assert.equal(await answer, "once");
    const rawInput = kind === "execute" ? { command: "type notes.txt", file_path: file } : { file_path: file };
    f.agent.update({ sessionUpdate: "tool_call_update", toolCallId: call.toolCallId, status: "completed", rawInput });
    await settle();
    assert.equal(f.state.disconnected, 1, kind);
    assert.match(f.footer() ?? "", /report does not match the action that was allowed/);
  }
});

test("after an approved change, the same file's address keeps the session open and another file's closes it", async (t) => {
  t.mock.method(console, "warn", () => {});
  for (const kind of ["edit", "delete"])
    for (const [name, closed] of [
      ["notes.txt", 0],
      ["other.txt", 1],
    ] as const) {
      const f = await setup(t, "coding");
      const file = join(f.workspace, "notes.txt");
      await f.send("go");
      await f.agent.prompt(1);
      const call = kind === "edit" ? edit(file, "one\n", "two\n") : { toolCallId: "d1", kind, title: "Delete file", ...located(file) };
      const answer = f.agent.ask(call);
      f.requests.decide((await f.card()).id, { kind: "allow" });
      assert.equal(await answer, "once");
      f.agent.update({
        sessionUpdate: "tool_call_update",
        toolCallId: call.toolCallId,
        status: "completed",
        ...located(address(join(f.workspace, name))),
      });
      await settle();
      assert.equal(f.state.disconnected, closed, kind);
    }
});

test("the log names the fields that differ and nothing a client put in them", async (t) => {
  const secret = "PrivateClientLabel";
  const { lines, workspace } = await afterRead(t, withPath, (file) => ({
    rawInput: { Path: file, query: secret, [secret]: 1, ["path" + "_".repeat(40)]: 1, command: "echo " + secret },
  }));
  assert.equal(differsIn(lines[0]), "rawInput.query, rawInput.(other), rawInput.command");
  assert(!lines[0].includes(secret) && !lines[0].includes(workspace) && !lines[0].includes("notes.txt"));
});

for (const [name, update] of [
  ["command", { kind: "execute", title: "npm test", status: "completed" }],
  ["failed command", { kind: "execute", title: "npm test", status: "failed" }],
  ["edit", { kind: "edit", title: "Edit", status: "completed" }],
  ["read outside the workspace", { kind: "read", title: "Read", status: "completed", locations: [{ path: "C:\\Windows\\win.ini" }] }],
  ["unknown tool", { title: "Something", status: "completed" }],
] as const)
  test("a " + name + " that ran without asking closes the session", async (t) => {
    const { agent, send, state, texts, footer } = await setup(t, "coding");
    await send("go");
    await agent.prompt(1);
    agent.say("All done.");
    agent.update({ sessionUpdate: "tool_call", toolCallId: "x", ...update });
    await settle();
    assert.equal(state.disconnected, 1);
    assert.match(footer() ?? "", /without asking\. Inspect the workspace/);
    assert(!texts().some(([role]) => role === "assistant"), "a claimed result is not kept");
  });

test("tools outside a turn or in another session close the connection", async (t) => {
  const idle = await setup(t, "coding");
  idle.agent.update({ sessionUpdate: "tool_call", toolCallId: "x", kind: "execute", title: "later" });
  await settle();
  assert.equal(idle.state.disconnected, 1);
  const other = await setup(t, "coding");
  await other.send("go");
  await other.agent.prompt(1);
  other.agent.update({ sessionUpdate: "tool_call", toolCallId: "x", kind: "read", title: "Read" }, "another-session");
  await settle();
  assert.equal(other.state.disconnected, 1);
});

test("Stop withdraws a waiting card and answers it as cancelled", async (t) => {
  const { agent, integration, id, requests, send, card, row } = await setup(t, "coding");
  await send("run it");
  await agent.prompt(1);
  agent.honoursCancel = false;
  const answer = agent.ask(command("npm test"));
  await card();
  const asked = await integration.interrupt!.request(id);
  assert.equal(await answer, "cancelled");
  assert.equal(requests.list().length, 0);
  assert.equal(await agent.ask(command("npm test")), "cancelled");
  agent.end("cancelled");
  await settle();
  assert("id" in asked && integration.interrupt!.status(id, asked.id)?.state === "stopped");
  assert.equal(row().state, "idle");
});

test("lost authority or a revoked session ends everything, including the queue", async (t) => {
  const { access, agent, id, send, status, state, integration, ends } = await setup(t, "owner");
  await send("running");
  const second = await send("waiting");
  await agent.prompt(1);
  access.revoke({ kind: "session", agent: dialect.agent, sessionId: id }, "test");
  await settle();
  assert.deepEqual(
    ends().map((e) => e.outcome),
    ["authority-lost"],
  );
  assert.equal(state.disconnected, 1);
  assert.equal(agent.cancels, 1);
  assert.equal(status(second)?.state, "refused");
  assert("error" in (await integration.replies!.send(id, "again")));

  const withdrawn = await setup(t, "owner");
  await withdrawn.send("running");
  await withdrawn.send("waiting");
  await withdrawn.agent.prompt(1);
  withdrawn.state.current = false;
  withdrawn.agent.end("end_turn");
  await settle();
  assert.equal(withdrawn.agent.prompts.length, 1);
  assert.equal(withdrawn.state.disconnected, 1);
  assert.deepEqual(
    withdrawn.ends().map((e) => e.outcome),
    ["authority-lost"],
  );
});

test("client commands and attachments are not accepted as text", async (t) => {
  const { integration, id, agent } = await setup(t, "owner");
  for (const text of ["/model other", " @file", "!dir", "", "a\0b", "x".repeat(32_001)]) assert("error" in (await integration.replies!.send(id, text)));
  await settle();
  assert.equal(agent.prompts.length, 0);
});

test("Only Team cards authorize the exact managed work and review calls", () => {
  for (const tool of ["team_overview", "team_workers", "review_task", "propose_plan", "claim_task"]) {
    const args = { project: "synthetic" };
    const call = { kind: "other", title: "agent_connector__" + tool, rawInput: args, state: "announced" as const };
    const verdict = judge(call, "team", tmpdir(), "agent_connector");
    assert.deepEqual(verdict.action === "ask" && verdict.call, connectorCall(tool, args));
    assert.equal(judge(call, "collaboration", tmpdir(), "agent_connector").action, "decline");
    assert.equal(judge(call, "team", tmpdir(), "other").action, "decline");
  }
});
