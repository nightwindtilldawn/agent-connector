import assert from "node:assert/strict";
import { mkdtempSync, rmdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { test, type TestContext } from "node:test";
import { setImmediate } from "node:timers/promises";
import { managedGrokSession } from "../src/messaging/integrations/grok-acp.ts";
import { Requests } from "../src/requests.ts";
import { once } from "node:events";
import { spawn } from "node:child_process";
import { drainEngineTasks } from "../src/engine-shutdown.ts";
import { premiumTurnRefusal, stopManagedGrokChild } from "../src/grok-managed.ts";
import { openDb } from "../src/db.ts";
import { AgentAccess } from "../src/messaging/access.ts";
import { Integrations, toolAllowed } from "../src/messaging/integration.ts";
import { Messenger } from "../src/messaging/messenger.ts";
import { DEFAULT_POLICY } from "../src/messaging/policy.ts";
import { Projects } from "../src/messaging/projects.ts";
import { planReports } from "../src/plan-reports.ts";

const REMOTE = "vendor-session";

async function setup(
  t: TestContext,
  timeout?: number,
  beforeTurn?: Parameters<typeof managedGrokSession>[0]["beforeTurn"],
  wallet?: (method: string) => unknown,
) {
  const workspace = mkdtempSync(join(tmpdir(), "acp-test-"));
  const db = openDb(":memory:");
  t.after(() => {
    db.close();
    rmdirSync(workspace);
  });
  const input = new PassThrough();
  const output = new PassThrough();
  const prompts: { id: number; params: { sessionId: string; _meta: { promptId: string }; prompt: { text: string }[] } }[] = [];
  const hostAnswers: unknown[] = [];
  const send = (fields: object) => output.write(JSON.stringify({ jsonrpc: "2.0", ...fields }) + "\r\n");
  input.on("data", (chunk: Buffer) => {
    const msg = JSON.parse(chunk.toString());
    if (msg.method === "initialize") {
      assert.equal(msg.params.protocolVersion, 1);
      assert.deepEqual(msg.params.clientCapabilities, {});
      // Split this frame across reads to exercise the stream reader.
      output.write('{"jsonrpc":"2.0",');
      output.write('"id":' + msg.id + ',"result":{"protocolVersion":1}}\r\n');
    } else if (msg.method === "session/new") {
      assert.deepEqual(msg.params.mcpServers, []);
      send({ id: msg.id, result: { sessionId: REMOTE } });
    } else if (wallet && ["_x.ai/billing", "_x.ai/auto-topup-rule"].includes(msg.method)) {
      assert.deepEqual(msg.params, { sessionId: REMOTE });
      const result = wallet(msg.method);
      if (result === undefined) send({ id: msg.id, error: { code: -32601, message: "Method not found" } });
      else send({ id: msg.id, result });
    } else if (msg.method === "session/prompt") {
      prompts.push(msg);
    } else {
      hostAnswers.push(msg);
    }
  });
  const requests = new Requests();
  const { integration, close } = await managedGrokSession({ input, output, workspace, db, requests, beforeTurn, turnTimeoutMs: timeout });
  t.after(close);
  const [session] = await integration.sessions!.list!();
  assert.notEqual(session.sessionId, REMOTE);
  return { input, output, prompts, hostAnswers, send, integration, session, close, db, requests };
}

test("managed ACP uses Messenger first-contact, owner hierarchy and delivery receipts", async (t) => {
  const f = await setup(t);
  const sender = (sessionId: string) => ({ agent: "from", sessionId, workspace: f.session.workspace, title: "Sender" });
  let owner: string | undefined;
  const registry = new Integrations({ ownerOf: (agent) => (agent === f.integration.id ? owner : undefined) })
    .register({
      id: "from",
      sessions: { eligibility: (id) => ({ ok: true, session: sender(id) }) },
      tools: ["send_message"],
    })
    .register(f.integration);
  const projects = new Projects(f.db);
  assert.ok(projects.register(f.session.workspace!).ok);
  const messenger = new Messenger(f.db, registry, {
    projects,
    access: new AgentAccess(f.db),
    policy: () => ({ ...DEFAULT_POLICY, enabled: true, firstContactApproval: true }),
  });
  const to = { agent: f.integration.id, sessionId: f.session.sessionId };
  const from = (id: string) => ({
    kind: "agent-session" as const,
    agent: "from",
    sessionId: id,
    workspace: f.session.workspace,
    trust: "corroborated" as const,
    evidence: [],
  });
  const send = (id: string, text: string) =>
    messenger.send({
      from: from(id),
      to,
      text,
      presenter: "from:" + id,
      idempotencyKey: text,
    });

  owner = "parent";
  assert.equal((await send("a1", "subordinate")).state, "denied");
  owner = undefined;
  const held = await send("a1", "hello");
  const declined = await send("a2", "decline");
  assert.equal(held.state, "held", held.reason);
  assert.equal(declined.state, "held");
  assert.equal(messenger.decline(declined.id!).state, "denied");
  assert.equal(f.prompts.length, 0);
  assert.equal((await messenger.approve(held.id!)).state, "queued");
  assert.equal((await messenger.approve(held.id!)).state, "queued");
  assert.equal(f.prompts.length, 1);
  assert.equal(f.prompts[0].params.sessionId, REMOTE);
  assert.match(f.prompts[0].params.prompt[0].text, /hello/);
  assert.match(f.prompts[0].params.prompt[0].text, /don't reply/i);
  assert.equal(toolAllowed(registry.get(to.agent), "send_message"), false);
  assert.equal(toolAllowed(registry.get(to.agent), "memory_get_source"), false);
  assert.equal((await f.integration.delivery!.dispatch(to.sessionId, { id: "collision", text: "busy" }, { mayWake: false })).state, "refused");
  messenger.follow();
  assert.equal(messenger.journal.get(held.id!)!.state, "queued");
  const queue = (sessionId: string, runningKind: string, runningPromptId: string) =>
    f.send({ method: "_x.ai/queue/changed", params: { sessionId, runningKind, runningPromptId } });
  const promptId = f.prompts[0].params._meta.promptId;
  queue("another-session", "prompt", promptId);
  queue(REMOTE, "prompt", "another-turn");
  queue(REMOTE, "other", promptId);
  messenger.follow();
  assert.equal(messenger.journal.get(held.id!)!.state, "queued");
  queue(REMOTE, "prompt", promptId);
  messenger.follow();
  assert.equal(messenger.journal.get(held.id!)!.state, "observed");
  f.send({ id: f.prompts[0].id, result: { stopReason: "end_turn" } });
  await setImmediate();
  messenger.follow();
  assert.equal(messenger.journal.get(held.id!)!.state, "observed");
  assert.equal(f.integration.delivery!.availability(to.sessionId).ok, true);
});

for (const mode of ["native", "pull", "revoked"] as const) {
  test("Grok initiates a reply-required exchange from an active Workbench turn: " + mode, async (t) => {
    const f = await setup(t);
    const workspace = f.session.workspace!;
    const grok = { ...f.session, kind: "agent-session" as const, trust: "corroborated" as const, evidence: [] };
    const peer = { ...grok, agent: "peer", sessionId: "peer" };
    const registry = new Integrations().register({ ...f.integration, tools: ["send_message", "get_replies"] }).register({
      id: peer.agent,
      tools: ["send_message"],
      sessions: { eligibility: () => ({ ok: true, session: peer }) },
      delivery: { availability: () => ({ ok: true, needsWake: false }), dispatch: async () => ({ state: "queued" }), observe: () => "observed" },
    });
    const projects = new Projects(f.db);
    assert.ok(projects.register(workspace).ok);
    let enabled = true;
    const messenger = new Messenger(f.db, registry, { projects, access: new AgentAccess(f.db), policy: () => ({ ...DEFAULT_POLICY, enabled }) });
    const ownerTurn = await f.integration.replies!.send(grok.sessionId, "Ask the peer.");
    assert.ok("id" in ownerTurn);
    const ask = await messenger.send({
      from: grok,
      to: peer,
      presenter: grok.agent + ":" + grok.sessionId,
      idempotencyKey: "ask",
      text: "Request",
      requireReply: true,
      replyDelivery: mode === "pull" ? "pull" : undefined,
    });
    assert.equal(ask.state, "held", ask.reason);
    assert.equal((await messenger.approve(ask.id!)).state, "queued");
    const send = (id: string, replyTo?: string) => messenger.send({ from: peer, to: grok, presenter: "peer:peer", idempotencyKey: id, text: id, replyTo });
    assert.equal((await send("unrelated")).state, "denied");
    const answer = await send("correlated answer", ask.id!);
    assert.equal(answer.state, "retrievable", answer.reason);
    assert.equal((await send("correlated answer", ask.id!)).id, answer.id);
    await messenger.followPulls();
    assert.equal(f.prompts.length, 1);
    const pulled = await messenger.getReplies({ caller: grok, messageId: ask.id });
    if (mode === "pull") assert.match(pulled.replies[0]?.text ?? "", /correlated answer/);
    else assert.equal(pulled.replies[0]?.text, undefined);
    if (mode === "revoked") enabled = false;
    f.send({ id: f.prompts[0].id, result: { stopReason: "end_turn" } });
    await setImmediate();
    await messenger.followPulls();
    await messenger.followPulls();
    assert.equal(f.prompts.length, mode === "native" ? 2 : 1);
    if (mode === "native") {
      assert.match(f.prompts[1].params.prompt[0].text, /correlated answer/);
      f.send({ id: f.prompts[1].id, result: { stopReason: "end_turn" } });
      await setImmediate();
      messenger.follow();
    }
    assert.equal(messenger.journal.get(answer.id!)?.state, mode === "native" ? "observed" : mode === "pull" ? "retrieved" : "denied");
  });
}

test("managed ACP scopes plans to its turn and declines native host permissions", async (t) => {
  const f = await setup(t);
  const delivery = f.integration.delivery!;
  const message = { id: "m1", text: "plan" };
  assert.equal((await delivery.dispatch(REMOTE, message, { mayWake: false })).state, "refused");
  assert.equal((await delivery.dispatch(f.session.sessionId, message, { mayWake: false })).state, "queued");
  const update = (sessionId: string, content: string) =>
    f.send({
      method: "session/update",
      params: { sessionId, _meta: f.prompts.at(-1)?.params._meta, update: { sessionUpdate: "plan", entries: [{ content, status: "pending" }] } },
    });
  update("foreign", "ignore");
  update(REMOTE, "Look at the fixture");
  f.send({
    id: "request1",
    method: "session/request_permission",
    params: { sessionId: REMOTE, options: [{ optionId: "forever", kind: "allow_always" }] },
  });
  f.send({ id: "request2", method: "fs/read_text_file", params: { sessionId: REMOTE } });
  assert.deepEqual(f.hostAnswers, [
    { jsonrpc: "2.0", id: "request1", result: { outcome: { outcome: "cancelled" } } },
    { jsonrpc: "2.0", id: "request2", error: { code: -32601, message: "Host method unavailable" } },
  ]);
  const key = f.integration.id + ":" + f.session.sessionId;
  const entry = { id: message.id, receipt: message.id, sentAt: Date.now() };
  assert.equal(delivery.observe(f.session.sessionId, { ...entry, receipt: "forged" }), "unknown");
  assert.equal(delivery.observe(f.session.sessionId, entry), "pending");
  assert.deepEqual(
    planReports(f.db, key).map((report) => report.steps),
    [[{ text: "Look at the fixture", status: "pending" }]],
  );
  f.send({ id: f.prompts[0].id, result: { stopReason: "end_turn" } });
  update(REMOTE, "ignore after response in the same tick");
  await setImmediate();
  assert.equal(delivery.observe(f.session.sessionId, entry), "observed");
  const second = { id: "m2", text: "another turn" };
  await delivery.dispatch(f.session.sessionId, second, { mayWake: false });
  f.close();
  f.send({ id: f.prompts[0].id, result: { stopReason: "end_turn" } });
  update(REMOTE, "ignore after close");
  assert.equal(planReports(f.db, key).length, 1);
  assert.equal(delivery.observe(f.session.sessionId, { id: second.id, receipt: second.id, sentAt: Date.now() }), "unknown");
  assert.equal((await f.integration.sessions!.eligibility(f.session.sessionId)).ok, false);
});

for (const fault of ["wrong-id", "oversized", "timeout"]) {
  test("managed ACP invalidates an unconfirmed turn on " + fault, async (t) => {
    const f = await setup(t, 20);
    const id = f.session.sessionId;
    await f.integration.delivery!.dispatch(id, { id: "one", text: "hello" }, { mayWake: false });
    if (fault === "wrong-id") f.send({ id: f.prompts[0].id + 1, result: { stopReason: "end_turn" } });
    if (fault === "oversized") f.output.write(Buffer.alloc(256 * 1024 + 1));
    await t.waitFor(() => assert.equal(f.integration.delivery!.availability(id).ok, false));
    await t.waitFor(async () => assert.equal((await f.integration.sessions!.eligibility(id)).ok, false));
    assert.equal(f.integration.delivery!.observe(id, { id: "one", receipt: "one", sentAt: Date.now() }), "unknown");
    assert.equal((await f.integration.delivery!.dispatch(id, { id: "two", text: "again" }, { mayWake: false })).state, "refused");
    assert.equal(f.prompts.length, 1);
  });
}

test("workbench messages, transcript, one-time approvals and stop belong to the active managed turn", async (t) => {
  const f = await setup(t);
  const agent = f.integration,
    id = f.session.sessionId;
  assert.equal(agent.workbench!.list!(1, id)[0].state, "idle");
  const sent = await agent.replies!.send(id, "generated message");
  assert.ok("id" in sent);
  const meta = f.prompts[0].params._meta;
  const chunk = (promptId: string, text: string) =>
    f.send({
      method: "session/update",
      params: { sessionId: REMOTE, _meta: { promptId }, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } } },
    });
  chunk("foreign", "ignored");
  chunk(meta.promptId, "one");
  chunk(meta.promptId, " two");
  assert.deepEqual(
    agent.workbench!.conversation!(id, 4)?.map((r) => r.text),
    ["generated message", "one two"],
  );
  const permit = (sessionId: string, n: number) =>
    f.send({
      id: n,
      method: "session/request_permission",
      params: {
        sessionId,
        _meta: { approvalId: "vendor" },
        toolCall: { title: "generated", rawInput: { sample: true } },
        options: [
          { kind: "allow_always", optionId: "always" },
          { kind: "allow_once", optionId: "once" },
        ],
      },
    });
  permit("foreign", 320);
  assert.equal(f.requests.list().length, 0);
  permit(REMOTE, 321);
  const card = f.requests.list()[0];
  assert.equal(card.sessionId, id);
  assert.equal(agent.workbench!.list!(1, id)[0].state, "waiting");
  assert.ok(f.requests.decide(card.id, { kind: "always" }));
  assert.equal(f.requests.decide(card.id, { kind: "allow" }), undefined);
  assert.deepEqual(f.hostAnswers.at(-1), { jsonrpc: "2.0", id: 321, result: { outcome: { outcome: "selected", optionId: "once" } } });
  assert.ok(f.requests.decide(card.id, { kind: "allow" }));
  permit(REMOTE, 322);
  const stop = await agent.interrupt!.request(id);
  assert.ok("id" in stop);
  assert.deepEqual(f.hostAnswers.at(-1), { jsonrpc: "2.0", method: "session/cancel", params: { sessionId: REMOTE } });
  f.send({ id: f.prompts[0].id, result: { stopReason: "cancelled" } });
  await setImmediate();
  assert.equal(f.requests.list().length, 0);
  assert.equal(agent.interrupt!.status(id, stop.id)?.state, "stopped");
  assert.equal(agent.workbench!.list!(1, id)[0].state, "idle");
});

const weekly = { status: "ok", plan: "Premium", period: "weekly", partialFailure: null, usedPercent: 6.5, payAsYouGo: { mode: "unlimited", usedCents: 0 } };
const prepaid = { config: { isUnifiedBillingUser: true, prepaidBalance: { val: "0" } } };
const off = { rule: { enabled: false } };

test("included-only turns require positive evidence for all three conditions", async () => {
  const premiumOnlyRefusal = (raw: unknown, wallet: { billing: unknown; topUp: unknown }) => premiumTurnRefusal(raw, async () => wallet);
  const wallet = { billing: prepaid, topUp: off };
  assert.equal(await premiumOnlyRefusal(weekly, wallet), undefined);
  for (const delta of [{ plan: "Free" }, { period: "daily" }, { partialFailure: "unknown" }, { usedPercent: 100 }, { usedPercent: NaN }])
    assert.ok(await premiumOnlyRefusal({ ...weekly, ...delta }, wallet));
  for (const topUp of [undefined, {}, { rule: null }, { rule: {} }, { rule: { enabled: true } }, { rule: { enabled: "false" } }])
    assert.ok(await premiumOnlyRefusal(weekly, { ...wallet, topUp }));
  for (const val of [0, "0"])
    assert.equal(await premiumOnlyRefusal(weekly, { ...wallet, billing: { config: { ...prepaid.config, prepaidBalance: { val } } } }), undefined);
  for (const val of [undefined, null, 1, -1, "0.00", false])
    assert.ok(await premiumOnlyRefusal(weekly, { ...wallet, billing: { config: { ...prepaid.config, prepaidBalance: { val } } } }));
  assert.ok(await premiumOnlyRefusal(weekly, { ...wallet, billing: { config: { ...prepaid.config, isUnifiedBillingUser: false } } }));
  for (const payAsYouGo of [{ mode: "disabled" }, { mode: "capped", limitCents: 0 }])
    assert.ok(await premiumOnlyRefusal({ ...weekly, payAsYouGo }, { billing: undefined, topUp: undefined }));
});

test("an opted-in session checks the weekly allowance on every turn and skips wallet requests", async (t) => {
  let reading = weekly;
  let checks = 0;
  let walletReads = 0;
  const f = await setup(
    t,
    undefined,
    (read) => {
      checks++;
      return premiumTurnRefusal(reading, read, true);
    },
    () => {
      walletReads++;
      return undefined;
    },
  );
  const submit = () => f.integration.replies!.send(f.session.sessionId, "review the generated example");
  for (let i = 0; i < 2; i++) {
    assert.ok("id" in (await submit()));
    f.send({ id: f.prompts[i].id, result: { stopReason: "end_turn" } });
    await setImmediate();
  }
  reading = { ...weekly, usedPercent: 100 };
  assert.deepEqual(await submit(), { error: "The Grok CLI could not confirm an available Premium weekly allowance." });
  assert.equal(checks, 4);
  assert.equal(walletReads, 0);
  assert.equal(f.prompts.length, 2);
});

test("wallet requests use the managed session and repeat before each prompt", async (t) => {
  const reads: string[] = [];
  let rule: unknown = off;
  const f = await setup(
    t,
    undefined,
    (read) => premiumTurnRefusal(weekly, read),
    (method) => {
      reads.push(method);
      return method === "_x.ai/billing" ? prepaid : rule;
    },
  );
  const id = f.session.sessionId;
  const submit = () => f.integration.replies!.send(id, "review the generated example");
  assert.equal(f.integration.delivery!.availability(id).ok, true);
  assert.ok("id" in (await submit()));
  assert.equal(f.prompts.length, 1);
  f.send({ id: f.prompts[0].id, result: { stopReason: "end_turn" } });
  await setImmediate();
  rule = { rule: { enabled: true } };
  assert.deepEqual(await submit(), { error: "Grok auto top-up is on." });
  rule = undefined;
  assert.match(String(((await submit()) as { error: string }).error), /could not verify/);
  assert.equal(f.prompts.length, 1);
  assert.deepEqual(reads, Array.from({ length: 4 }, () => ["_x.ai/billing", "_x.ai/auto-topup-rule"]).flat());
});

test("discovery and the composer show the Premium gate; stale status refreshes once and a turn always rechecks", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const blocked = "Included usage unavailable.";
  let reason: string | undefined = blocked;
  let calls = 0;
  const f = await setup(t, undefined, async () => {
    calls++;
    return reason;
  });
  const id = f.session.sessionId;
  const available = () => f.integration.delivery!.availability(id);
  const footer = () => f.integration.workbench!.footer!(f.integration.workbench!.list!(1, id)[0]);
  assert.deepEqual(available(), { ok: false, reason: blocked });
  assert.deepEqual(footer(), { kind: "readonly", title: blocked });
  assert.equal(calls, 1);
  reason = undefined;
  t.mock.timers.tick(60_001);
  assert.deepEqual(available(), { ok: false, reason: blocked });
  assert.deepEqual(available(), { ok: false, reason: blocked });
  await setImmediate();
  assert.equal(calls, 2);
  assert.equal(available().ok, true);
  assert.deepEqual(footer(), { kind: "composer" });
  t.mock.timers.tick(60_001);
  assert.equal(available().ok, true);
  assert.equal(available().ok, true);
  await setImmediate();
  assert.equal(calls, 3);
  reason = blocked;
  assert.deepEqual(await f.integration.replies!.send(id, "status changed since discovery"), { error: blocked });
  assert.equal(calls, 4);
  assert.equal(f.prompts.length, 0);
  assert.deepEqual(available(), { ok: false, reason: blocked });
});

test("an already-exited Grok child does not cut short another native integration's shutdown", async () => {
  const child = spawn(process.execPath, ["-e", ""], { windowsHide: true });
  const closed = once(child, "close").then(() => {});
  await closed;
  const grokStop = stopManagedGrokChild(child, closed);
  await assert.rejects(grokStop, /exited before/);
  let finishOther!: () => void;
  const other = new Promise<void>((resolve) => {
    finishOther = resolve;
  });
  let finished = false;
  const drain = drainEngineTasks(
    () => grokStop,
    () => other,
  ).finally(() => {
    finished = true;
  });
  await setImmediate();
  assert.equal(finished, false);
  finishOther();
  await assert.rejects(drain, AggregateError);
});
