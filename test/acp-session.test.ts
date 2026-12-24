import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { openDb } from "../src/db.ts";
import { AgentAccess } from "../src/messaging/access.ts";
import { type AcpDialect, acpSession, listAcpModels } from "../src/messaging/integrations/acp-session.ts";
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

async function setup(t: TestContext, conversation: Exclude<NativeConversation, "collaboration">, script?: AgentScript, windowMs = 60_000) {
  const workspace = realpathSync.native(mkdtempSync(join(tmpdir(), "ac-acp-")));
  writeFileSync(join(workspace, "notes.txt"), "one\n");
  writeFileSync(join(workspace, ".env"), "KEY=1\n");
  const db = openDb(":memory:");
  const agent = new AcpAgent(script);
  const requests = new Requests();
  const access = new AgentAccess(db);
  const lifetime = new AbortController();
  const state = { current: true, disconnected: 0 };
  t.after(() => {
    lifetime.abort();
    db.close();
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
  return { workspace, access, agent, requests, integration, state, row, id, send, status, texts, card, footer };
}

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
  const { agent, send, texts, row } = await setup(t, "owner", {}, 80);
  await send("slow");
  await agent.until(() => agent.cancels === 1, "the cancellation");
  await settle();
  assert.equal(row().state, "idle");
  assert.match(String(texts().at(-1)![1]), /time limit/);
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
  const { agent, send, state, footer } = await setup(t, "owner");
  await send("hello");
  await agent.prompt(1);
  agent.fail(-32000);
  await settle();
  assert.equal(state.disconnected, 1);
  assert.match(footer() ?? "", /asks for a sign-in/);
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
  agent.update({ sessionUpdate: "tool_call_update", toolCallId: "edit-1", status: "completed", content: edit(file, "one", "two").content });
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
  assert.equal(await agent.ask(command("dir")), "no");
  assert.equal(await agent.ask(edit(join(workspace, "notes.txt"), "one\n", "two\n")), "no");
  agent.update({ sessionUpdate: "tool_call_update", toolCallId: "r1", status: "completed" });
  await settle();
  assert.equal(state.disconnected, 0);
  assert.equal(texts().filter(([, text]) => text === "Read").length, 1);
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
  const { access, agent, id, send, status, state, integration } = await setup(t, "owner");
  await send("running");
  const second = await send("waiting");
  await agent.prompt(1);
  access.revoke({ kind: "session", agent: dialect.agent, sessionId: id }, "test");
  await settle();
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
});

test("client commands and attachments are not accepted as text", async (t) => {
  const { integration, id, agent } = await setup(t, "owner");
  for (const text of ["/model other", " @file", "!dir", "", "a\0b", "x".repeat(32_001)]) assert("error" in (await integration.replies!.send(id, text)));
  await settle();
  assert.equal(agent.prompts.length, 0);
});
