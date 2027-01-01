import assert from "node:assert/strict";
import { linkSync, renameSync, unlinkSync, realpathSync, mkdtempSync, mkdirSync, rmSync, rmdirSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { GrokRecovery, sameGrokConversation } from "../src/grok-recovery.ts";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { test, type TestContext } from "node:test";
import { setImmediate } from "node:timers/promises";
import { managedGrokSession, scriptedGrokSession, supervisedGrokSession } from "../src/messaging/integrations/grok-acp.ts";
import { claimPrepaidConfirmation, PREPAID_REASON, type PremiumCheck } from "../src/grok-prepaid.ts";
import { Requests } from "../src/requests.ts";
import { once } from "node:events";
import { spawn } from "node:child_process";
import { drainEngineTasks } from "../src/engine-shutdown.ts";
import { HOSTED_BLOCK } from "../src/messaging/integrations/grok-acp.ts";
import { stopManagedGrokChild } from "../src/grok-process.ts";
import { openDb } from "../src/db.ts";
import { AgentAccess } from "../src/messaging/access.ts";
import { Integrations, toolAllowed } from "../src/messaging/integration.ts";
import { Messenger, PULL_UNKNOWN_FALLBACK_MS } from "../src/messaging/messenger.ts";
import { DEFAULT_POLICY } from "../src/messaging/policy.ts";
import { Projects } from "../src/messaging/projects.ts";
import { planReports } from "../src/plan-reports.ts";

const REMOTE = "vendor-session";

test("withdrawing authority during cached authentication prevents session creation even on a successful response", async (t) => {
  const db = openDb(":memory:");
  t.after(() => db.close());
  const input = new PassThrough(),
    output = new PassThrough();
  const sent: string[] = [];
  let authorized = true;
  input.on("data", (chunk) => {
    const { method, id } = JSON.parse(chunk.toString());
    sent.push(method);
    const reply = (result: object) => output.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\n");
    if (method === "initialize") reply({ protocolVersion: 1, authMethods: [{ id: "cached_token" }] });
    else if (method === "authenticate") {
      queueMicrotask(() => {
        authorized = false;
        reply({});
      });
    } else reply({});
  });
  await assert.rejects(
    supervisedGrokSession({
      db,
      input,
      output,
      workspace: process.cwd(),
      expectedModel: "grok-4.7",
      installedTrial: { expectedReply: "AC_GROK_OK_01" },
      signal: new AbortController().signal,
      disconnected: () => {},
      supervised: () => authorized,
    }),
    /authentication unconfirmed/,
  );
  assert.deepEqual(sent, ["initialize", "authenticate"]);
});

test("a cached sign-in needs the answer its own service gives: empty for xAI, a confirmed personal account for Cursor", async (t) => {
  const db = openDb(":memory:");
  t.after(() => db.close());
  // Recorded from build 2.0.15 with an invented login.
  const personal = {
    email: null,
    auth_mode: "Oidc",
    team_id: null,
    is_team_principal: false,
    is_organization_principal: false,
    team_name: null,
    is_zdr: false,
    team_role: null,
    coding_data_retention_opt_out: true,
    can_administer_team: null,
    coding_data_team: null,
    show_resolved_model: null,
    gate: null,
    subscription_tier: null,
    feedback_trace_offer: false,
    backend_billed: true,
  };
  async function started(signIn: "cursor" | "xai" | undefined, result: unknown) {
    const input = new PassThrough(),
      output = new PassThrough();
    const sent: string[] = [];
    input.on("data", (chunk) => {
      const { method, id } = JSON.parse(chunk.toString());
      sent.push(method);
      const value = method === "initialize" ? { protocolVersion: 1, authMethods: [{ id: "cached_token" }] } : method === "authenticate" ? result : {};
      output.write(JSON.stringify({ jsonrpc: "2.0", id, result: value }) + "\n");
    });
    // The stand-in never opens a session, so every start fails somewhere.
    await assert.rejects(
      supervisedGrokSession({
        db,
        input,
        output,
        workspace: process.cwd(),
        expectedModel: "grok-4.7",
        installedTrial: { expectedReply: "AC_GROK_OK_01" },
        signIn,
        signal: new AbortController().signal,
        disconnected: () => {},
        supervised: () => true,
      }),
    );
    return sent.includes("session/new");
  }
  for (const route of ["xai", undefined] as const) {
    for (const accepted of [null, {}]) assert.equal(await started(route, accepted), true, JSON.stringify(accepted));
    for (const refused of [{ _meta: personal }, { _meta: {} }, { unexpected: true }, [], "ok"])
      assert.equal(await started(route, refused), false, JSON.stringify(refused));
  }
  for (const accepted of [{ _meta: personal }, { _meta: { ...personal, email: "person@example.test", subscription_tier: "fixture" } }])
    assert.equal(await started("cursor", accepted), true, JSON.stringify(accepted));
  for (const refused of [
    null,
    {},
    { unexpected: true },
    { _meta: personal, unexpected: true },
    { _meta: null },
    { _meta: {} },
    { _meta: { ...personal, auth_mode: "ApiKey" } },
    { _meta: { ...personal, team_id: 7 } },
    { _meta: { ...personal, is_team_principal: true } },
    { _meta: { ...personal, is_organization_principal: undefined } },
    { _meta: { ...personal, gate: "fixture" } },
    [],
    "ok",
  ])
    assert.equal(await started("cursor", refused), false, JSON.stringify(refused));
});

test("Workbench sends only initialize, even without the billing wrapper and with a permissive preflight", async (t) => {
  const db = openDb(":memory:");
  t.after(() => db.close());
  const input = new PassThrough(),
    output = new PassThrough();
  const sent: string[] = [];
  input.on("data", (chunk) => {
    const { method, id } = JSON.parse(chunk.toString());
    sent.push(method);
    if (method === "initialize") output.write(JSON.stringify({ jsonrpc: "2.0", id, result: { protocolVersion: 1 } }) + "\n");
  });
  let checks = 0;
  const options = {
    input,
    output,
    workspace: process.cwd(),
    db,
    beforeTurn: async () => {
      checks++;
      return undefined;
    },
  };
  await assert.rejects(managedGrokSession({ ...options, checkpoint() {} }), { message: HOSTED_BLOCK });
  assert.deepEqual(sent, []);
  const { integration, close } = await managedGrokSession(options);
  t.after(close);
  const session = integration.workbench!.list!(1)[0];
  assert.equal(integration.identity, undefined);
  assert.equal(integration.tools, undefined);
  assert.equal(integration.delivery!.nativeBlocked, HOSTED_BLOCK);
  assert.deepEqual(integration.delivery!.availability(session.sessionId), { ok: false, reason: HOSTED_BLOCK });
  assert.deepEqual(await integration.delivery!.dispatch(session.sessionId, { id: "test", text: "fixture" }, { mayWake: false }), {
    state: "refused",
    reason: HOSTED_BLOCK,
  });
  assert.deepEqual(await integration.replies!.send(session.sessionId, "fixture"), { error: HOSTED_BLOCK });
  assert.equal(checks, 0);
  assert.deepEqual(sent, ["initialize"]);
});

async function setup(
  t: TestContext,
  timeout?: number,
  beforeTurn?: () => Promise<PremiumCheck>,
  ownerDecisionMs?: number,
  windowMs?: number,
  modelTurns?: number,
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
    } else if (msg.method === "session/prompt") {
      prompts.push(msg);
    } else {
      hostAnswers.push(msg);
    }
  });
  const requests = new Requests();
  const { integration, close } = await scriptedGrokSession({
    input,
    output,
    workspace,
    db,
    requests,
    beforeTurn,
    turnTimeoutMs: timeout,
    ownerDecisionMs,
    windowMs,
    modelTurns,
  });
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

for (const mode of ["native", "pull", "revoked", "fallback race", "recovered", "still blocked", "usage blocked"] as const) {
  test("Grok initiates a reply-required exchange from an active Workbench turn: " + mode, async (t) => {
    t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
    let refusal: string | undefined;
    let checking: Promise<void> | undefined;
    const f = await setup(t, 600_000, async () => {
      await checking;
      return refusal;
    });
    const workspace = f.session.workspace!;
    const grok = { ...f.session, kind: "agent-session" as const, trust: "corroborated" as const, evidence: [] };
    const peer = { ...grok, agent: "peer", sessionId: "peer" };
    let duringGather: (() => void) | undefined;
    const registry = new Integrations().register({ ...f.integration, tools: ["send_message", "get_replies"] }).register({
      id: peer.agent,
      tools: ["send_message"],
      sessions: {
        eligibility: () => {
          duringGather?.();
          return { ok: true, session: peer };
        },
      },
      delivery: { availability: () => ({ ok: true, needsWake: false }), dispatch: async () => ({ state: "queued" }), observe: () => "observed" },
    });
    const projects = new Projects(f.db);
    assert.ok(projects.register(workspace).ok);
    let enabled = true;
    const messenger = new Messenger(f.db, registry, { projects, access: new AgentAccess(f.db), policy: () => ({ ...DEFAULT_POLICY, enabled }) });
    const ownerTurn = await f.integration.replies!.send(grok.sessionId, "Ask the peer.");
    assert.ok("id" in ownerTurn);
    t.mock.timers.tick(61_000);
    assert.equal(f.integration.delivery!.deferReply!(grok.sessionId), true);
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
    t.mock.timers.tick(61_000);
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
    const previousRefusal = mode === "recovered" || mode === "still blocked";
    if (previousRefusal) {
      refusal = PREPAID_REASON;
      assert.deepEqual(await f.integration.replies!.send(grok.sessionId, "Offline preflight"), { error: PREPAID_REASON });
      t.mock.timers.tick(61_000);
      if (mode === "recovered") refusal = undefined;
    }
    if (mode === "fallback race" || previousRefusal) {
      // A new prompt starts during Messenger.gather, after turnOf saw idle.
      // Its usage check is still pending when fallBack tries to claim the reply.
      const gate = Promise.withResolvers<void>();
      checking = gate.promise;
      let next: ReturnType<NonNullable<typeof f.integration.replies>["send"]> | undefined;
      duringGather = () => {
        duringGather = undefined;
        next = f.integration.replies!.send(grok.sessionId, "Intervening prompt");
      };
      await messenger.followPulls();
      assert.ok(next);
      const waiting = messenger.journal.get(answer.id!);
      assert.equal(waiting?.state, "retrievable");
      assert.equal(waiting?.text, "correlated answer");
      gate.resolve();
      if (mode === "still blocked") {
        assert.deepEqual(await next, { error: PREPAID_REASON });
        assert.equal(f.integration.delivery!.deferReply!(grok.sessionId), false);
      } else {
        assert.ok("id" in (await next));
        f.send({ id: f.prompts[1].id, result: { stopReason: "end_turn" } });
      }
      await setImmediate();
    }
    if (mode === "usage blocked") refusal = PREPAID_REASON;
    await messenger.followPulls();
    await messenger.followPulls();
    const intervened = mode === "fallback race" || mode === "recovered";
    const native = mode === "native" || intervened;
    assert.equal(f.prompts.length, intervened ? 3 : native ? 2 : 1);
    if (native) {
      const last = f.prompts.at(-1)!;
      assert.match(last.params.prompt[0].text, /correlated answer/);
      f.send({ id: last.id, result: { stopReason: "end_turn" } });
      await setImmediate();
      messenger.follow();
    }
    const outcome = messenger.journal.get(answer.id!)!;
    if (mode === "usage blocked" || mode === "still blocked") {
      assert.ok(["denied", "failed"].includes(outcome.state), outcome.state);
      assert.match(outcome.reason ?? "", /additional spending/);
    } else assert.equal(outcome.state, native ? "observed" : mode === "pull" ? "retrieved" : "denied");
  });
}

for (const ending of ["closed", "closed and removed", "replaced"] as const) {
  test("a reply waiting for a managed turn is refused, and its text cleared, once the session is " + ending, async (t) => {
    const f = await setup(t);
    const grok = { ...f.session, kind: "agent-session" as const, trust: "corroborated" as const, evidence: [] };
    const peer = { ...grok, agent: "peer", sessionId: "peer" };
    const registry = new Integrations().register({
      id: peer.agent,
      tools: ["send_message"],
      sessions: { eligibility: () => ({ ok: true, session: peer }) },
      delivery: { availability: () => ({ ok: true, needsWake: false }), dispatch: async () => ({ state: "queued" }), observe: () => "observed" },
    });
    const remove = registry.enroll({ ...f.integration, tools: ["send_message", "get_replies"] });
    const projects = new Projects(f.db);
    assert.ok(projects.register(f.session.workspace!).ok);
    const messenger = new Messenger(f.db, registry, { projects, access: new AgentAccess(f.db), policy: () => ({ ...DEFAULT_POLICY, enabled: true }) });
    assert.ok("id" in (await f.integration.replies!.send(grok.sessionId, "Ask the peer.")));
    const ask = await messenger.send({
      from: grok,
      to: peer,
      presenter: grok.agent + ":" + grok.sessionId,
      idempotencyKey: "ask",
      text: "Request",
      requireReply: true,
    });
    assert.equal((await messenger.approve(ask.id!)).state, "queued");
    const answer = await messenger.send({
      from: peer,
      to: grok,
      presenter: "peer:peer",
      idempotencyKey: "answer",
      text: "correlated answer",
      replyTo: ask.id!,
    });
    assert.equal(answer.state, "retrievable", answer.reason);

    // The session ends with the answer still waiting: the launcher's close, then (for a confirmed stop) its release.
    await f.close();
    if (ending !== "closed") remove();
    if (ending === "replaced") {
      const fresh = await setup(t);
      registry.enroll({ ...fresh.integration, tools: ["send_message", "get_replies"] });
      t.after(() => assert.equal(fresh.prompts.length, 0));
    }
    await messenger.followPulls();
    if (ending === "closed") {
      // Still registered (its stop isn't confirmed yet): its turn can't be told, so the answer waits out the
      // pull design's ten minutes before the same refusal.
      assert.equal(messenger.journal.get(answer.id!)?.state, "retrievable");
      await messenger.followPulls(Date.now() + PULL_UNKNOWN_FALLBACK_MS + 1);
    }
    const settled = messenger.journal.get(answer.id!)!;
    assert.equal(settled.state, "denied", settled.reason ?? "");
    assert.equal(settled.text, null, "nothing of the answer is kept for a session that can't take it");
    assert.equal(f.prompts.length, 1, "nothing was sent to the closed session");
    // A later answer to the same request is refused at once, and never waits.
    const late = await messenger.send({ from: peer, to: grok, presenter: "peer:peer", idempotencyKey: "late", text: "late answer", replyTo: ask.id! });
    assert.equal(late.state, "denied", late.reason);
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

test("the turn's time limit stops while an approval card waits for the owner, and an unanswered card is declined", async (t) => {
  const permit = (f: Awaited<ReturnType<typeof setup>>, n: number) =>
    f.send({
      id: n,
      method: "session/request_permission",
      params: { sessionId: REMOTE, toolCall: { title: "generated", rawInput: { sample: true } }, options: [{ kind: "allow_once", optionId: "once" }] },
    });
  const pause = (ms: number) => new Promise((done) => setTimeout(done, ms));

  // The owner takes longer than the whole turn limit: the session is still there, and the answer reaches the agent.
  const f = await setup(t, 80, undefined, 60_000);
  const id = f.session.sessionId;
  await f.integration.delivery!.dispatch(id, { id: "one", text: "hello" }, { mayWake: false });
  permit(f, 501);
  await pause(250);
  assert.equal((await f.integration.sessions!.eligibility(id)).ok, true, "the session outlives the turn limit while the owner decides");
  assert.equal(f.integration.workbench!.list!(1, id)[0].state, "waiting");
  assert.equal(f.requests.decide(f.requests.list()[0].id, { kind: "allow" }), undefined);
  assert.deepEqual(f.hostAnswers.at(-1), { jsonrpc: "2.0", id: 501, result: { outcome: { outcome: "selected", optionId: "once" } } });
  // The rest of the limit runs again once the answer is in: an agent that never finishes still ends the session.
  await t.waitFor(async () => assert.equal((await f.integration.sessions!.eligibility(id)).ok, false));

  // Nobody answers: the card is withdrawn, the agent is told it was declined, and the turn goes on to its end.
  const g = await setup(t, 5000, undefined, 60);
  const other = g.session.sessionId;
  await g.integration.delivery!.dispatch(other, { id: "two", text: "hello" }, { mayWake: false });
  permit(g, 502);
  assert.equal(g.requests.list().length, 1);
  await t.waitFor(() => assert.equal(g.requests.list().length, 0));
  assert.deepEqual(g.hostAnswers.at(-1), { jsonrpc: "2.0", id: 502, result: { outcome: { outcome: "cancelled" } } });
  assert.equal(g.integration.workbench!.list!(1, other)[0].state, "running");
  g.send({ id: g.prompts[0].id, result: { stopReason: "end_turn" } });
  await setImmediate();
  assert.equal(g.integration.delivery!.observe(other, { id: "two", receipt: "two", sentAt: Date.now() }), "observed");
  assert.equal(g.integration.delivery!.availability(other).ok, true);
});

test("unqualified hosted delivery and replies stop before inference", async (t) => {
  const f = await setup(t, undefined, async () => HOSTED_BLOCK);
  assert.equal((await f.integration.delivery!.dispatch(f.session.sessionId, { id: "fixture", text: "deny" }, { mayWake: false })).state, "refused");
  assert.deepEqual(await f.integration.replies!.send(f.session.sessionId, "decline before inference"), { error: HOSTED_BLOCK });
  assert.equal(f.prompts.length, 0);
});

test("a pause during the usage check stops the message before the prompt, and the owner's one-time confirmation isn't spent", async (t) => {
  const paused = "The owner paused all team activity.";
  // An ordinary turn: the engine's last look is asked after the check, and its answer is a definite refusal.
  // Once the session is open, each usage check waits until the test lets it answer; `checking` waits until one has
  // been asked for. (Opening the session makes a check of its own, which answers at once.)
  const heldCheck = (answer: PremiumCheck) => {
    const waiting: Array<() => void> = [];
    let holding = false;
    return {
      beforeTurn: () => (holding ? new Promise<PremiumCheck>((resolve) => waiting.push(() => resolve(answer))) : Promise.resolve(answer)),
      hold: () => (holding = true),
      async checking() {
        for (let i = 0; i < 500 && !waiting.length; i++) await setImmediate();
        assert.equal(waiting.length, 1, "one usage check is waiting");
        return waiting.shift()!;
      },
    };
  };
  const usage = heldCheck(undefined);
  const f = await setup(t, undefined, usage.beforeTurn);
  usage.hold();
  const id = f.session.sessionId;
  let reason: string | undefined;
  let looks = 0;
  // Right before the look comes what it goes by and has to be waited for. The session is taken for this very message
  // by then, which is no turn: only another message finds it busy.
  const read: string[] = [];
  const dispatch = () => {
    const message = "m-" + looks;
    const request = { from: { kind: "system" as const, component: "team-wakes" as const }, text: "hello" };
    const asks = (message?: string) => [
      f.integration.delivery!.turnActive!(id, message),
      f.integration.delivery!.availability(id, { ...request, ...(message && { message }) }).ok,
    ];
    return f.integration.delivery!.dispatch(
      id,
      { id: message, text: "hello" },
      {
        mayWake: false,
        beforeLook: async () => {
          await setImmediate();
          read.push(message);
          assert.deepEqual(
            [asks(message), asks("m-other"), asks()],
            [
              [false, true],
              [true, false],
              [true, false],
            ],
          );
        },
        lastLook: () => (looks++, assert.equal(read.at(-1), message), assert.equal(f.prompts.length, 0), reason),
      },
    );
  };
  const stopped = dispatch();
  const release = await usage.checking();
  assert.deepEqual([looks, f.prompts.length], [0, 0], "still checking usage");
  reason = paused;
  release();
  assert.deepEqual(await stopped, { state: "refused", reason: paused });
  assert.deepEqual([looks, f.prompts.length], [1, 0]);
  // Nothing of the refused turn is left behind: the session takes the next message once the pause is lifted.
  reason = undefined;
  const next = dispatch();
  (await usage.checking())();
  assert.equal((await next).state, "queued");
  assert.deepEqual([looks, f.prompts.length], [2, 1]);
  assert.equal(f.integration.delivery!.turnActive!(id), true);

  // A supervised, confirmed turn, through Messenger: refused by the look, the same confirmation still releases one.
  const confirmation = { codexSession: "codex-test", text: "reply once", expiresAt: Date.now() + 60_000 };
  const premium = heldCheck(confirmation);
  const g = await setup(t, 5000, premium.beforeTurn);
  premium.hold();
  const projects = new Projects(g.db);
  assert.ok(projects.register(g.session.workspace!).ok);
  const from = {
    kind: "agent-session" as const,
    agent: "codex",
    sessionId: confirmation.codexSession,
    workspace: g.session.workspace,
    evidence: [],
    trust: "routing" as const,
  };
  const registry = new Integrations()
    .register({ ...g.integration, delivery: { ...g.integration.delivery!, availability: () => ({ ok: true, needsWake: false }) } })
    .register({
      id: "codex",
      sessions: { eligibility: (sessionId) => ({ ok: true, session: { agent: "codex", sessionId, workspace: from.workspace, title: "Codex" } }) },
      delivery: { availability: () => ({ ok: true, needsWake: false }), dispatch: async () => ({ state: "queued" }), observe: () => "pending" },
    });
  let pause = false;
  let look = () => {};
  const messenger = new Messenger(g.db, registry, {
    projects,
    access: new AgentAccess(g.db),
    policy: () => ({ ...DEFAULT_POLICY, enabled: true, firstContactApproval: false }),
    limiters: () => [{ id: "pause", reserve: () => ({ ok: true }), recheck: () => (look(), pause ? { ok: false, reason: paused } : { ok: true }) }],
  });
  const send = async (key: string, during: () => void) => {
    const sending = messenger.send({
      from,
      to: { agent: g.integration.id, sessionId: g.session.sessionId },
      text: confirmation.text,
      presenter: "codex:" + from.sessionId,
      idempotencyKey: key,
      requireReply: true,
    });
    const answer = await premium.checking();
    during();
    answer();
    return sending;
  };
  const held = await send("first", () => (pause = true));
  assert.deepEqual([held.state, held.reason, g.prompts.length], ["failed", paused, 0]);
  pause = false;
  // A look that outlasts the confirmation releases nothing, and doesn't spend it.
  const late = await send("late", () => (look = () => t.mock.timers.enable({ apis: ["Date"], now: confirmation.expiresAt })));
  t.mock.timers.reset();
  look = () => {};
  assert.deepEqual([late.state, late.reason, g.prompts.length], ["failed", PREPAID_REASON, 0]);
  const sent = await send("second", () => {});
  assert.deepEqual([sent.state, sent.reason, g.prompts.length], ["queued", undefined, 1]);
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

test("an untracked child exit cannot prove job shutdown or cut short another native integration's shutdown", async () => {
  const child = spawn(process.execPath, ["-e", ""], { windowsHide: true });
  await once(child, "close");
  const grokStop = stopManagedGrokChild(child);
  await assert.rejects(grokStop, /outside the managed Grok job/);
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

test("a supervised prepaid confirmation releases only one matching governed Codex request", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });
  const confirmation = { codexSession: "codex-test", text: "reply once", expiresAt: Date.now() + 60_000 };
  const f = await setup(t, 5000, async () => confirmation);
  const id = f.session.sessionId;
  const to = { agent: f.integration.id, sessionId: id };
  const from = {
    kind: "agent-session" as const,
    agent: "codex",
    sessionId: confirmation.codexSession,
    workspace: f.session.workspace,
    evidence: [],
    trust: "routing" as const,
  };
  const projects = new Projects(f.db);
  assert.ok(projects.register(f.session.workspace!).ok);
  const registry = new Integrations().register(f.integration).register({
    id: "codex",
    sessions: { eligibility: (sessionId) => ({ ok: true, session: { agent: "codex", sessionId, workspace: from.workspace, title: "Codex" } }) },
    delivery: { availability: () => ({ ok: true, needsWake: false }), dispatch: async () => ({ state: "queued" }), observe: () => "pending" },
  });
  const messenger = new Messenger(f.db, registry, {
    projects,
    access: new AgentAccess(f.db),
    policy: () => ({ ...DEFAULT_POLICY, enabled: true, firstContactApproval: true }),
  });
  const send = (key: string, text = confirmation.text, sender = from) =>
    messenger.send({ from: sender, to, text, presenter: "codex:" + sender.sessionId, idempotencyKey: key, requireReply: true });
  assert.equal(f.integration.delivery!.availability(id).ok, false);
  assert.equal(((await f.integration.replies!.send(id, confirmation.text)) as { error: string }).error, PREPAID_REASON);
  assert.equal((await send("other", "different")).state, "denied");
  assert.equal((await send("foreign", confirmation.text, { ...from, sessionId: "other" })).state, "denied");
  const held = await send("match");
  assert.equal(held.state, "held", held.reason);
  assert.equal(f.prompts.length, 0);
  const queued = await messenger.approve(held.id!);
  assert.equal(queued.state, "queued", queued.reason);
  assert.equal(f.integration.delivery!.deferReply!(id), false);
  assert.equal(f.prompts.length, 1);
  f.send({
    id: 71,
    method: "session/request_permission",
    params: {
      sessionId: REMOTE,
      toolCall: { title: "agent_connector__send_message", rawInput: { text: "ack" } },
      options: [{ kind: "allow_once", optionId: "once" }],
    },
  });
  const card = f.requests.list()[0];
  assert.ok(card);
  t.mock.timers.tick(12_000);
  assert.equal(f.requests.list()[0].id, card.id);
  assert.equal(f.requests.decide(card.id, { kind: "allow" }), undefined);
  assert.equal((f.hostAnswers.at(-1) as { result: { outcome: { optionId: string } } }).result.outcome.optionId, "once");
  f.send({ id: f.prompts[0].id, result: { stopReason: "end_turn" } });
  await setImmediate();
  assert.equal((await send("again")).state, "denied");
});

test("owner prepaid launch confirmation is time-limited and claimed once across concurrent starts", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "ac-prepaid-"));
  t.after(() => rmdirSync(dir));
  const file = join(dir, "grok-premium-once.json");
  const confirmation = {
    schema: "grok-supervised-prepaid/1",
    autoTopUp: false,
    prepaidBalanceCents: 0,
    codexSession: "00000000-0000-0000-0000-000000000001",
    text: "reply once",
    expiresAt: Date.now() + 60_000,
  };
  for (const delta of [{ autoTopUp: true }, { prepaidBalanceCents: 5 }, { expiresAt: Date.now() - 1 }, { expiresAt: Date.now() + 30 * 60_000 }]) {
    writeFileSync(file, JSON.stringify({ ...confirmation, ...delta }));
    assert.equal(await claimPrepaidConfirmation(dir, true), undefined);
  }
  writeFileSync(file, JSON.stringify(confirmation));
  assert.equal(await claimPrepaidConfirmation(dir, false), undefined);
  const claims = await Promise.all([claimPrepaidConfirmation(dir, true), claimPrepaidConfirmation(dir, true)]);
  assert.deepEqual(claims.filter(Boolean), [{ codexSession: confirmation.codexSession, text: confirmation.text, expiresAt: confirmation.expiresAt }]);
});

function permissionFor(f: Pick<Awaited<ReturnType<typeof setup>>, "send" | "prompts">, n: number, file: string, remote = REMOTE) {
  const tool = { version: 1, name: "read_file", namespace: "grok_build", kind: "read", read_only: true };
  const toolCallId = "call_" + n;
  f.send({
    method: "session/update",
    params: {
      sessionId: remote,
      _meta: f.prompts.at(-1)!.params._meta,
      update: { sessionUpdate: "tool_call", toolCallId, title: "read_file", rawInput: { target_file: file }, _meta: { "x.ai/tool": tool } },
    },
  });
  f.send({
    id: n,
    method: "session/request_permission",
    params: {
      sessionId: remote,
      toolCall: {
        toolCallId,
        title: "Read `" + file + "`",
        kind: "read",
        rawInput: { variant: "ReadFile", target_file: file },
        _meta: { "x.ai/tool": { ...tool, input: { path: file } }, "x.ai/requestingSessionId": remote },
      },
      options: [
        { kind: "allow_always", optionId: "unsafe" },
        { kind: "allow_once", optionId: "one" },
      ],
    },
  });
}
test("scripted ACP restart rotates routes, drops read grants and persists revocation of the old route", async (t) => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "acp-restart-")));
  const workspace = join(root, "workspace");
  mkdirSync(workspace);
  const file = join(workspace, "guide.txt");
  writeFileSync(file, "generated");
  const nativeId = randomUUID();
  const reopen = () => {
    const db = openDb(join(root, "ledger.sqlite"));
    const access = new AgentAccess(db);
    const store = new GrokRecovery(root, "fixture", access);
    return { db, access, store };
  };
  let state = reopen();
  let close = () => {};
  t.after(() => {
    close();
    state.db.close();
    rmSync(root, { recursive: true, force: true });
  });
  const restart = () => {
    close();
    state.db.close();
    state = reopen();
  };
  async function connect(recovering: boolean) {
    const { db, access, store } = state;
    const recover = recovering ? store.load(workspace, store.candidate()!.token) : undefined;
    const input = new PassThrough(),
      output = new PassThrough(),
      requests = new Requests();
    const prompts: Awaited<ReturnType<typeof setup>>["prompts"] = [];
    const answers: unknown[] = [];
    const send = (fields: object) => output.write(JSON.stringify({ jsonrpc: "2.0", ...fields }) + "\n");
    input.on("data", (chunk) => {
      const msg = JSON.parse(chunk.toString());
      const { id, method, params } = msg;
      if (method === "initialize") return send({ id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
      if (method === "session/new" || method === "session/load") {
        assert.equal(method, recovering ? "session/load" : "session/new");
        assert.deepEqual(params, { cwd: workspace, mcpServers: [], ...(recovering ? { sessionId: nativeId } : {}) });
        return send({
          id,
          result: {
            sessionId: nativeId,
            models: { currentModelId: "fixture" },
            _meta: {
              sessionId: nativeId,
              "x.ai/sessionDetail": { sessionId: nativeId, cwd: workspace, currentModelId: "fixture" },
              "x.ai/resumeQuality": { replay_disposition: "full" },
            },
          },
        });
      }
      if (method === "session/prompt") {
        assert.equal(params.sessionId, nativeId);
        prompts.push(msg);
      } else answers.push(msg);
    });
    const client = await scriptedGrokSession({
      input,
      output,
      requests,
      db,
      access,
      workspace,
      recover,
      expectedModel: "fixture",
      checkpoint: (v) => store.save(v),
    });
    close = client.close;
    const agent = client.integration;
    const [session] = await agent.sessions!.list!();
    const id = session.sessionId;
    return {
      agent,
      id,
      send,
      prompts,
      answers,
      requests,
      ask: async (text: string) => {
        assert.ok("id" in (await agent.replies!.send(id, text)));
        assert.equal(prompts.at(-1)!.params.prompt[0].text, text);
      },
    };
  }
  const first = await connect(false);
  await first.ask("read");
  permissionFor(first, 41, file, nativeId);
  const card = first.requests.list()[0];
  assert.ok(card.sessionRead);
  assert.equal(first.requests.decide(card.id, { kind: "always" }), undefined);
  assert.deepEqual(first.answers.at(-1), { id: 41, jsonrpc: "2.0", result: { outcome: { outcome: "selected", optionId: "one" } } });
  first.send({ id: first.prompts[0].id, result: { stopReason: "end_turn" } });
  await setImmediate();
  const oldToken = state.store.candidate()!.token;
  restart();
  const next = await connect(true);
  assert.notEqual(next.id, first.id);
  assert.ok(sameGrokConversation("grok-acp:" + first.id, "grok-acp:" + next.id));
  assert.equal((await next.agent.sessions!.eligibility(first.id)).ok, false);
  assert.throws(() => state.store.load(workspace, oldToken));
  await next.ask("ping");
  next.send({
    method: "session/update",
    params: {
      sessionId: nativeId,
      _meta: next.prompts[0].params._meta,
      update: {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "pong" },
      },
    },
  });
  assert.equal(next.agent.workbench!.conversation!(next.id, 10)?.at(-1)?.text, "pong");
  permissionFor(next, 42, file, nativeId);
  const waiting = next.requests.list()[0];
  assert.ok(waiting.sessionRead);
  assert.equal(next.answers.length, 0);
  const stop = await next.agent.interrupt!.request(next.id);
  assert.ok("id" in stop);
  assert.deepEqual(next.answers.at(-1), { jsonrpc: "2.0", method: "session/cancel", params: { sessionId: nativeId } });
  next.send({ id: next.prompts[0].id, result: { stopReason: "cancelled" } });
  await setImmediate();
  assert.equal(next.agent.interrupt!.status(next.id, stop.id)?.state, "stopped");
  assert.equal(next.requests.list().length, 0);
  await next.ask("read again");
  permissionFor(next, 43, file, nativeId);
  assert.equal(next.requests.list().length, 1);
  state.access.revoke({ kind: "session", agent: "grok-acp", sessionId: first.id });
  await setImmediate();
  assert.equal(next.requests.list().length, 0);
  assert.ok("error" in (await next.agent.replies!.send(next.id, "blocked")));
  assert.equal(next.prompts.length, 2);
  restart();
  assert.throws(() => state.store.load(workspace, state.store.candidate()!.token), /revoked/);
  state.store.forget();
  restart();
  assert.equal(state.store.candidate(), undefined);
});

test("an exact native read grant lasts for this session only, rechecks file identity and never installs a provider rule", async (t) => {
  const f = await setup(t);
  const root = realpathSync.native(f.session.workspace!);
  const file = join(root, "guide.txt"),
    other = join(root, "fixture.txt");
  writeFileSync(file, "generated only");
  try {
    await f.integration.replies!.send(f.session.sessionId, "review");
    permissionFor(f, 21, file);
    const [card] = f.requests.list();
    assert.ok(card.sessionRead);
    // Replacing the file while the card is open cannot grant the replacement.
    renameSync(file, other);
    writeFileSync(file, "replacement");
    assert.ok(f.requests.decide(card.id, { kind: "always" }));
    f.requests.settle(card.id);
    unlinkSync(file);
    renameSync(other, file);
    permissionFor(f, 25, file);
    const fresh = f.requests.list()[0];
    assert.equal(f.requests.decide(fresh.id, { kind: "always" }), undefined);
    assert.ok(f.requests.decide(fresh.id, { kind: "always" }));
    f.send({ id: f.prompts[0].id, result: { stopReason: "end_turn" } });
    await setImmediate();
    await f.integration.replies!.send(f.session.sessionId, "again");
    permissionFor(f, 22, file);
    assert.equal(f.requests.list().length, 0);
    assert.deepEqual(f.hostAnswers.at(-1), { id: 22, jsonrpc: "2.0", result: { outcome: { outcome: "selected", optionId: "one" } } });
    linkSync(file, other);
    permissionFor(f, 23, file);
    const blocked = f.requests.list()[0];
    assert.equal(blocked.alwaysRule, undefined);
    assert.ok(f.requests.decide(blocked.id, { kind: "always" }));
    f.requests.settle(blocked.id);
    unlinkSync(other);
    for (const path of [join(root, "..", "outside"), file + ":hidden", file + "\\..\\guide.txt", join(root, ".env")]) {
      permissionFor(f, 24, path);
      const [manual] = f.requests.list();
      assert.ok(manual && !manual.alwaysRule);
      f.requests.settle(manual.id);
    }
  } finally {
    try {
      unlinkSync(other);
    } catch {}
    unlinkSync(file);
  }
});

test("a second approval pauses only the remaining working time and cannot extend the wall deadline", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });
  for (const clock of ["working", "overall"]) {
    const f = await setup(t, 100, undefined, 200, clock === "working" ? 500 : 210);
    const tick = (ms: number) => t.mock.timers.tick(ms);
    await f.integration.replies!.send(f.session.sessionId, "review");
    for (const id of [51, 52]) {
      tick(40);
      permissionFor(f, id, "manual");
      tick(60);
      assert.equal(f.requests.decide(f.requests.list()[0].id, { kind: "allow" }), undefined);
    }
    tick(clock === "working" ? 19 : 9);
    assert.equal(f.integration.workbench!.list!(1)[0].state, "running");
    tick(1);
    assert.equal(f.integration.workbench!.list!(1)[0].state, "closed");
    assert.equal((f.hostAnswers.at(-1) as { method: string }).method, "session/cancel");
    assert.equal(f.requests.list().length, 0);
    await setImmediate();
  }
});

test("a prompt wall deadline spans owner waits, withdraws cards and cancels the session", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });
  const f = await setup(t, 500, undefined, 1000, 600);
  await f.integration.replies!.send(f.session.sessionId, "review");
  t.mock.timers.tick(300);
  permissionFor(f, 33, "unknown");
  const [card] = f.requests.list();
  t.mock.timers.tick(301);
  assert.ok(f.requests.decide(card.id, { kind: "allow" }));
  assert.equal((f.hostAnswers.at(-1) as any).method, "session/cancel");
  assert.equal(f.integration.delivery!.availability(f.session.sessionId).ok, false);
});
test("a stalled provider check cannot outlive the prompt window or dispatch late", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });
  let checks = 0,
    finish!: () => void;
  const f = await setup(
    t,
    500,
    async () => {
      if (checks++) await new Promise<void>((resolve) => (finish = resolve));
      return undefined;
    },
    1000,
    600,
  );
  const sending = f.integration.replies!.send(f.session.sessionId, "review");
  await setImmediate();
  t.mock.timers.tick(601);
  assert.ok("error" in (await sending));
  finish();
  await setImmediate();
  assert.equal(f.prompts.length, 0);
});
test("a reported intermediate response at the configured threshold cancels only its own session", async (t) => {
  const f = await setup(t, 5000, undefined, 1000, 10000, 2);
  await f.integration.replies!.send(f.session.sessionId, "review");
  const completed = (sessionId: string) =>
    f.send({ method: "_x.ai/session_notification", params: { sessionId, update: { sessionUpdate: "response_completed" } } });
  completed("another");
  completed(REMOTE);
  assert.equal(f.hostAnswers.length, 0);
  completed(REMOTE);
  assert.equal((f.hostAnswers.at(-1) as any).method, "session/cancel");
  assert.equal(f.integration.workbench!.list!(1)[0].state, "closed");
});
test("Grok workbench counts a completed prompt once and keeps cached input separate", async (t) => {
  const f = await setup(t);
  await f.integration.replies!.send(f.session.sessionId, "review");
  const report = (id: string, inputTokens: number) =>
    f.send({
      method: "_x.ai/session_notification",
      params: {
        sessionId: REMOTE,
        update: {
          sessionUpdate: "turn_completed",
          prompt_id: id,
          usage: { modelCalls: 2, inputTokens, outputTokens: 10, cachedReadTokens: 5, cacheCreationTokens: 2, reasoningTokens: 3 },
        },
      },
    });
  const prompt = f.prompts[0].params._meta.promptId;
  report("wrong", 100);
  report(prompt, 1);
  report(prompt, 20);
  report(prompt, 20);
  assert.deepEqual(f.integration.workbench!.list!(1)[0].tokens, { calls: 2, input: 13, output: 10, reasoning: 3, cacheRead: 5, cacheWrite: 2, total: 30 });
});
