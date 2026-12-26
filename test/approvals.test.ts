// Approvals beyond Claude Code: Codex's permission hook (the reviewer gate,
// its hook file, an answer given in Codex) and DeepSeek Harness's approvals
// and questions through the plugin's asks/ folder, first answer wins.
// Temporary folders only; the real ~/.codex and ~/.dsh are never touched.
import { APP_BEARER, serveWorkbench, wb } from "./workbench-client.ts";
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type { RequestView } from "../src/api-types.ts";

const root = mkdtempSync(join(tmpdir(), "agent-connector-appr-"));
after(() => rmSync(root, { recursive: true, force: true }));
const dataDir = join(root, "data");
process.env.CLAUDE_CONFIG_DIR = join(root, "claude");
process.env.CODEX_HOME = join(root, "codex");
process.env.AGENT_CONNECTOR_DATA = dataDir;
process.env.AGENT_CONNECTOR_NO_CODEX_TRUST = "1"; // never start the real Codex
process.env.GROK_BOT_DIR = join(root, "grok-bot-none");
process.env.GROK_HOME = join(root, "grok");
process.env.DSH_HOME = join(root, "dsh");
mkdirSync(join(root, "codex"), { recursive: true });

const { parseCodexRequest, codexReviewerIsUser } = await import("../src/agents/codex-requests.ts");
const { installHook, removeHook, hookStatus, hookCommand, settingsPath } = await import("../src/hooks-install.ts");
const { openDb } = await import("../src/db.ts");
const { Requests } = await import("../src/requests.ts");
const { workbenchIntegrations } = await import("../src/messaging/integrations/index.ts");
const { DeepSeekAsks, parseAsk, deepseekResponse } = await import("../src/deepseek-asks.ts");
const { DSH_PLUGIN_SOURCE } = await import("../src/dsh-plugin-install.ts");
const plugin = await import(pathToFileURL(DSH_PLUGIN_SOURCE).href);

const sleep = (ms: number) => new Promise((ok) => setTimeout(ok, ms));
const T0 = Date.now();
const iso = (ms: number) => new Date(ms).toISOString();

/** A Codex session log with one turn whose approvals go to `reviewer`. */
function rollout(name: string, reviewer: string, extra: string[] = []) {
  const path = join(root, `${name}.jsonl`);
  writeFileSync(
    path,
    [
      JSON.stringify({ timestamp: iso(T0 - 5000), type: "session_meta", payload: { id: "thread-1" } }),
      JSON.stringify({
        timestamp: iso(T0 - 4000),
        type: "turn_context",
        payload: { turn_id: "turn-1", approval_policy: "on-request", approvals_reviewer: reviewer },
      }),
      ...extra,
    ].join("\n") + "\n",
  );
  return path;
}
const codexPayload = (transcript: string) => ({
  session_id: "thread-1",
  turn_id: "turn-1",
  tool_use_id: "call-7",
  hook_event_name: "PermissionRequest",
  cwd: "C:\\work",
  transcript_path: transcript,
  tool_name: "Bash",
  tool_input: { command: ["npm", "test"], description: "Run the tests" },
});

test("Codex: requests read as permission cards with Allow and Deny only", () => {
  const r = parseCodexRequest(codexPayload("x"))!;
  assert.equal(r.kind, "permission");
  assert.equal(r.summary, "Run the tests");
  assert.equal(r.detail, "npm test"); // an argument list reads as one command
  assert.equal(r.alwaysRule, undefined);
  assert.equal(r.turnId, "turn-1");
  assert.equal(r.callId, "call-7");
  const patch = parseCodexRequest({ session_id: "t", tool_name: "apply_patch", tool_input: { command: "*** Begin Patch\n*** Update File: a.ts" } })!;
  assert.equal(patch.summary, "Apply file changes");
  assert.match(patch.detail!, /Update File: a.ts/);
  const perms = parseCodexRequest({
    session_id: "t",
    tool_name: "request_permissions",
    tool_input: { reason: "Needs the network", permissions: { network: { enabled: true }, file_system: { write: ["C:\\out"] } } },
  })!;
  assert.equal(perms.summary, "Needs the network");
  assert.equal(perms.detail, "network: on\nwrite: C:\\out");
});

test("Codex: a card is held only when the turn's reviewer is the user", () => {
  assert.equal(codexReviewerIsUser(codexPayload(rollout("user", "user"))), true);
  assert.equal(codexReviewerIsUser(codexPayload(rollout("auto", "auto_review"))), false);
  assert.equal(codexReviewerIsUser({ ...codexPayload(rollout("other", "user")), turn_id: "turn-2" }), false); // another turn
  assert.equal(codexReviewerIsUser({ ...codexPayload("C:\\nowhere.jsonl") }), false);
});

test("Codex: the hook goes into ~/.codex/hooks.json and comes out, leaving a valid file", () => {
  writeFileSync(settingsPath("codex"), JSON.stringify({ hooks: {} }));
  installHook("codex");
  const saved = JSON.parse(readFileSync(settingsPath("codex"), "utf8"));
  assert.equal(saved.hooks.PermissionRequest[0].hooks[0].command, hookCommand("codex"));
  assert.match(hookCommand("codex"), /--permission-hook codex$/);
  assert.equal(hookStatus("codex").installed, true);
  assert.equal(hookStatus("claude").installed, false); // each agent's own
  removeHook("codex");
  assert.deepEqual(JSON.parse(readFileSync(settingsPath("codex"), "utf8")), { hooks: {} });
});

test("Codex: hook → card → decision, and a turn reviewed by someone else is not held", async () => {
  const db = openDb(":memory:");
  const requests = new Requests();
  const { server, base } = await serveWorkbench({ db, integrations: workbenchIntegrations(db), requests, webDir: join(root, "web"), dataDir });
  const runHook = (payload: object) => {
    const hook = spawn(process.execPath, [resolve("hooks/claude-hook.mjs"), "--permission-hook", "codex"], {
      env: { ...process.env, AGENT_CONNECTOR_DATA: dataDir },
    });
    let stdout = "";
    hook.stdout.on("data", (c) => (stdout += c));
    const exited = new Promise<number>((ok) => hook.on("exit", (code) => ok(code ?? -1)));
    hook.stdin.end(JSON.stringify(payload));
    return { exited, out: () => stdout };
  };
  try {
    // Another reviewer decides: no card, and the hook ends at once with nothing to say.
    const auto = runHook(codexPayload(rollout("auto2", "auto_review")));
    assert.equal(await auto.exited, 0);
    assert.equal(auto.out(), "");
    assert.equal((await (await fetch(`${base}/api/requests`, wb())).json()).length, 0);

    const hook = runHook(codexPayload(rollout("user2", "user")));
    let cards: RequestView[] = [];
    for (let i = 0; i < 50 && !cards.length; i++) {
      await sleep(50);
      cards = await (await fetch(`${base}/api/requests`, wb())).json();
    }
    assert.equal(cards.length, 1);
    assert.equal(cards[0].agent, "codex");
    assert.equal(cards[0].turnId, "turn-1");
    assert.equal(cards[0].callId, "call-7");
    assert.equal(cards[0].summary, "Run the tests");
    const always = await fetch(`${base}/api/requests/${cards[0].id}/decision`, {
      method: "POST",
      headers: { authorization: APP_BEARER },
      body: JSON.stringify({ kind: "always" }),
    });
    assert.equal(always.status, 409); // Codex has no rules to add
    await fetch(`${base}/api/requests/${cards[0].id}/decision`, {
      method: "POST",
      headers: { authorization: APP_BEARER },
      body: JSON.stringify({ kind: "deny", message: "not now" }),
    });
    assert.equal(await hook.exited, 0);
    const out = JSON.parse(hook.out());
    assert.equal(out.hookSpecificOutput.decision.behavior, "deny");
    assert.match(out.hookSpecificOutput.decision.message, /not now/);
    const both = await (await fetch(`${base}/api/hooks`, wb())).json();
    assert.deepEqual(Object.keys(both).sort(), ["claude", "codex"]);
  } finally {
    server.close();
    server.closeAllConnections();
  }
});

// ---- DeepSeek Harness ----

/** A Harness host: one session, and an approval card the user answers (or not) after `harnessMs`. */
function fakeHarness(harness: { answer?: unknown; ms?: number }) {
  const handlers = new Map<string, (...args: any[]) => any>();
  const ctx = {
    agents: { list: () => [{ id: "session-1" }] },
    get: () => undefined,
    on: (name: string, fn: (...args: any[]) => any) => handlers.set(name, fn),
  };
  let harnessCardClosed = false;
  /** The Harness's own card: answers after `ms` unless its signal aborts first. */
  const own = (request: any) => () =>
    new Promise((ok) => {
      const t = harness.ms === undefined ? undefined : setTimeout(() => ok(harness.answer), harness.ms);
      request.signal?.addEventListener("abort", () => {
        harnessCardClosed = true;
        clearTimeout(t);
      });
    });
  return { ctx, handlers, own, closed: () => harnessCardClosed };
}

test("DeepSeek: an approval shows here, the page answers first, the Harness's card closes", async () => {
  const dir = join(root, "dsh-a");
  const h = fakeHarness({});
  const p = plugin.start(h.ctx, dir, { checkInMs: 60_000, promptPollMs: 60_000 });
  const requests = new Requests();
  const asks = new DeepSeekAsks(dir, requests);
  asks.tick(); // app.json: the engine watches
  assert.ok(existsSync(join(dir, "app.json")));

  // The model wants to run a command: the plugin remembers the call, then the approval comes.
  h.handlers.get("tools/pre-execute")!(
    { callId: "c1", name: "pwsh", arguments: { command: "Get-ChildItem", description: "List folder contents" } },
    () => undefined,
  );
  const request: any = { agent: { id: "session-1" }, toolName: "pwsh", callId: "c1", displayReason: { en: "Run a shell command", zh: "运行命令" } };
  const result = h.handlers.get("approval/request")!(request, h.own(request));
  await sleep(20);
  asks.tick();
  const [card] = requests.waiting();
  assert.equal(card.agent, "deepseek");
  assert.equal(card.summary, "Run a shell command");
  assert.equal(card.detail, "Get-ChildItem");
  assert.equal(requests.decide(card.id, { kind: "always" }), "That answer does not fit this request.");
  assert.equal(requests.decide(card.id, { kind: "allow" }), undefined);
  p.tick(); // the plugin reads the answer
  assert.equal(await result, "allowed-once");
  assert.ok(h.closed()); // the Harness's own card went away
  asks.tick();
  assert.equal(requests.waiting().length, 0);
  p.stop();
});

test("DeepSeek: answered in the Harness first, the card here goes away", async () => {
  const dir = join(root, "dsh-b");
  const h = fakeHarness({ answer: "rejected", ms: 80 });
  const p = plugin.start(h.ctx, dir, { checkInMs: 60_000, promptPollMs: 60_000 });
  const requests = new Requests();
  const asks = new DeepSeekAsks(dir, requests);
  const request: any = { agent: { id: "session-1" }, toolName: "write", reason: "Write a.txt" };
  const result = h.handlers.get("approval/request")!(request, h.own(request));
  await sleep(10);
  asks.tick();
  assert.equal(requests.waiting().length, 1);
  assert.equal(await result, "rejected");
  assert.match(requests.decide(requests.list()[0].id, { kind: "allow" })!, /could not submit/i);
  asks.tick();
  assert.equal(requests.waiting().length, 0);
  p.stop();
});

test("DeepSeek: questions are answered by id, every question at once", async () => {
  const dir = join(root, "dsh-c");
  const h = fakeHarness({});
  const p = plugin.start(h.ctx, dir, { checkInMs: 60_000, promptPollMs: 60_000 });
  const requests = new Requests();
  const asks = new DeepSeekAsks(dir, requests);
  const request: any = {
    agent: { id: "session-1" },
    questions: [
      { id: "q1", question: "Which stack?", options: [{ label: "Go" }, { label: "TypeScript" }] },
      { id: "q2", question: "Tests?", options: [{ label: "Yes" }, { label: "No" }], multiSelect: true },
    ],
  };
  const result = h.handlers.get("user-questions/request")!(request, h.own(request));
  await sleep(10);
  asks.tick();
  const [card] = requests.waiting();
  assert.equal(card.kind, "question");
  assert.deepEqual(
    card.questions.map((q) => q.question),
    ["Which stack?", "Tests?"],
  );
  requests.decide(card.id, { kind: "answer", answers: { "Which stack?": { selected: ["TypeScript"] }, "Tests?": { selected: ["Yes"], custom: "unit only" } } });
  asks.tick();
  assert.equal(requests.list().length, 0);
  p.tick();
  assert.deepEqual(await result, {
    answers: [
      { id: "q1", selected: ["TypeScript"] },
      { id: "q2", selected: ["Yes"], custom: "unit only" },
    ],
  });
  p.stop();
});

test("DeepSeek: an ask that isn't one is ignored", () => {
  assert.equal(parseAsk({ id: "../x", kind: "approval", sessionId: "s" } as any), undefined);
  assert.equal(parseAsk({ id: "a", kind: "question", sessionId: "s", questions: [] } as any), undefined);
  const r = parseAsk({ id: "a", kind: "approval", sessionId: "s", toolName: "read", arguments: '{"file_path":"a.txt"}' } as any)!;
  assert.equal(r.summary, "read");
  assert.equal(r.detail, "file_path: a.txt");
  assert.deepEqual(deepseekResponse(r, { kind: "deny" }), { value: "rejected" });
});

// ---- Words for Codex, through its own queue ----

test("Codex: a reply is queued with thread/queue/add, the thread woken, and seen in its log", async () => {
  const { CodexOutbox, codexEnqueue } = await import("../src/agents/codex-send.ts");
  const record = join(root, "queue-calls.json");
  const fake = join(root, "fake-codex.mjs");
  writeFileSync(
    fake,
    `import { appendFileSync } from "node:fs";
let buf = "";
process.stdin.on("data", (d) => {
  buf += d;
  let i;
  while ((i = buf.indexOf("\\n")) >= 0) {
    const m = JSON.parse(buf.slice(0, i)); buf = buf.slice(i + 1);
    if (m.method === "initialize") globalThis.experimental = m.params?.capabilities?.experimentalApi === true;
    if (m.method === "thread/queue/add" && !globalThis.experimental) {
      process.stdout.write(JSON.stringify({ id: m.id, error: { message: "thread/queue/add requires experimentalApi capability" } }) + "\\n");
      continue;
    }
    if (m.method === "initialize") process.stdout.write(JSON.stringify({ id: m.id, result: { userAgent: "fake" } }) + "\\n");
    if (m.method === "thread/queue/add") {
      appendFileSync(${JSON.stringify(record)}, JSON.stringify(m.params) + "\\n");
      const ok = m.params.input[0].text !== "refuse me";
      process.stdout.write(JSON.stringify(ok ? { id: m.id, result: { queuedSubmission: { id: "q1" } } } : { id: m.id, error: { message: "thread not found" } }) + "\\n");
    }
  }
});`,
  );
  const thread = "01a225f8-4741-7b73-8ac1-9409658f1793";
  const log = join(root, "thread.jsonl");
  writeFileSync(log, "");
  const woken: string[] = [];
  const outbox = new CodexOutbox();
  const blocked = await codexEnqueue(thread, "stale", [process.execPath, fake], () => assert.fail("No wake"), { beforeQueue: () => "No longer current" });
  assert.deepEqual(blocked, { error: "No longer current" });
  assert.equal(existsSync(record), false);
  const sent = (await outbox.send(thread, "  say hi  ", log, [process.execPath, fake], (u) => woken.push(u))) as { id: string };
  assert.ok(sent.id, JSON.stringify(sent));
  const call = JSON.parse(readFileSync(record, "utf8").trim());
  assert.equal(call.threadId, thread);
  assert.deepEqual(call.input, [{ type: "text", text: "say hi", text_elements: [] }]);
  assert.match(call.clientUserMessageId, /^agent-connector:/);
  assert.deepEqual(woken, [`codex://threads/wake/${thread}`]); // nobody had it open
  assert.equal(outbox.status(thread, sent.id)!.state, "taken");
  const unclear = await codexEnqueue(thread, "missing client id", [process.execPath, fake], () => assert.fail("No wake"), { beforeQueue: () => undefined });
  assert.ok("error" in unclear && unclear.uncertain);
  // Another message of the user's is not this one: neither one with these words in it, nor one with the same words,
  // nor this submission's id in another thread or quoted in a tool's output.
  const line = (o: object) => `${JSON.stringify({ timestamp: new Date().toISOString(), ...o })}\n`;
  const user = (message: string, client_id: string, thread_id = thread) => [
    line({ type: "event_msg", payload: { type: "user_message", message } }),
    line({ type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: message }] } }),
    line({ type: "event_msg", payload: { type: "item_completed", thread_id, item: { type: "UserMessage", client_id } } }),
  ];
  const others = [
    ...user("Now say hi to them, please.", "agent-connector:another"),
    ...user("say hi", "agent-connector:another"),
    ...user("say hi", call.clientUserMessageId, "01a225f8-4741-7b73-8ac1-000000000000"),
    line({ type: "response_item", payload: { type: "function_call_output", output: `{"client_id":"${call.clientUserMessageId}"}` } }),
  ];
  writeFileSync(log, others.join(""));
  assert.equal(outbox.status(thread, sent.id)!.state, "taken");
  // Codex runs it: the log shows this submission as the user's message.
  writeFileSync(log, [...others, ...user("say hi", call.clientUserMessageId)].join(""));
  assert.equal(outbox.status(thread, sent.id)!.state, "started");
  assert.match(((await outbox.send(thread, "refuse me", log, [process.execPath, fake], () => {})) as any).error, /thread not found/);
  assert.match(((await outbox.send("not-a-uuid", "hi", log, [process.execPath, fake], () => {})) as any).error, /Not a Codex thread/);
});

test("Codex: approval reviewer threads are recognised from their header", async () => {
  const { codexIsReviewer } = await import("../src/agents/codex.ts");
  const meta = (extra: object) =>
    JSON.stringify({ timestamp: iso(T0), type: "session_meta", payload: { id: "t", cwd: "C:\\work", originator: "Codex Desktop", ...extra } }) + "\n";
  const reviewer = join(root, "guardian.jsonl");
  writeFileSync(reviewer, meta({ thread_source: "guardian_review", source: { subagent: { other: "guardian" } }, parent_thread_id: "p" }));
  const normal = join(root, "normal.jsonl");
  writeFileSync(normal, meta({ source: "vscode" }));
  assert.equal(codexIsReviewer(reviewer), true);
  assert.equal(codexIsReviewer(normal), false);
  assert.equal(codexIsReviewer(join(root, "missing.jsonl")), false);
});
