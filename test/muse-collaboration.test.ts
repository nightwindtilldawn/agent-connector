import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as delay, setImmediate } from "node:timers/promises";
import { Billing } from "../src/billing.ts";
import { openDb } from "../src/db.ts";
import { AgentAccess } from "../src/messaging/access.ts";
import { Integrations, toolAllowed } from "../src/messaging/integration.ts";
import { scriptedMuseSession, type MuseMode } from "../src/messaging/integrations/muse-session.ts";
import { Messenger } from "../src/messaging/messenger.ts";
import { DEFAULT_POLICY } from "../src/messaging/policy.ts";
import { Projects } from "../src/messaging/projects.ts";
import { planReports } from "../src/plan-reports.ts";
import { Requests } from "../src/requests.ts";
import { editApproval, editCall, MENU, musePeer } from "./fixtures/muse-peer.ts";

const model = "muse-test-1";
const v7 = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const delegated = { mode: "provider", monthlyCents: 0, taskCents: 0, stopPercent: 80, sources: [] };

// The session is connected directly to a scripted in-memory host. The native
// launcher does not expose these modes, and nothing here is registered in an engine.
async function setup(t: TestContext, mode: MuseMode, options: { turnTimeoutMs?: number; ownerDecisionMs?: number } = {}) {
  const workspace = realpathSync.native(mkdtempSync(join(tmpdir(), "ac-muse-peer-")));
  const db = openDb(":memory:");
  const peer = musePeer();
  const requests = new Requests();
  const authority = { current: true };
  let disconnected = 0;
  const { integration, close } = await scriptedMuseSession({
    input: peer.input,
    output: peer.output,
    workspace,
    db,
    expectedModel: model,
    account: "example",
    mode,
    requests: mode === "coding" ? requests : undefined,
    signal: new AbortController().signal,
    disconnected: () => disconnected++,
    supervised: () => authority.current,
    ...options,
  });
  t.after(() => {
    close();
    db.close();
    rmSync(workspace, { recursive: true, force: true });
  });
  const [row] = integration.workbench!.list!(1);
  const id = row.sessionId;
  const state = () => integration.workbench!.list!(1, id)[0].state;
  const transcript = () => integration.workbench!.conversation!(id, 50)!;
  const count = (method: string) => peer.methods.filter((m) => m === method).length;
  return { workspace, db, peer, requests, authority, integration, close, id, state, transcript, count, disconnected: () => disconnected };
}

test("a delivery starts its turn in the call itself: nothing is waited for between the engine's last look and the handoff", async (t) => {
  const f = await setup(t, "collaboration");
  const written: string[] = [];
  const write = f.peer.input.write;
  f.peer.input.write = ((chunk: string, ...rest: unknown[]) => {
    written.push(JSON.parse(chunk).method);
    return Reflect.apply(write, f.peer.input, [chunk, ...rest]);
  }) as typeof write;
  const handing = f.integration.delivery!.dispatch(f.id, { id: "m-0123456789ab", text: "hello" }, { mayWake: false });
  assert.deepEqual(written, ["turn/start"], "the frame left before anything was awaited");
  assert.equal((await handing).state, "queued");
});

test("peers reach a collaboration session through Messenger only under the Muse override and the existing guards", async (t) => {
  const f = await setup(t, "collaboration");
  const [session] = await f.integration.sessions!.list!();
  assert.equal(session.sessionId, f.id);
  assert.deepEqual([f.integration.billing?.provider, f.integration.billing?.providerManaged, f.integration.billing?.ownerLaunch], ["muse", true, undefined]);
  // Nothing binds an outbound call to this session, so it declares no identity and no tools.
  assert.equal(f.integration.identity, undefined);
  assert.equal(f.integration.tools, undefined);
  assert.equal(f.integration.projectTrust, undefined);
  const billing = new Billing(f.db);
  let owner: string | undefined;
  const other = {
    id: "grok-check",
    billing: { provider: "grok", providerManaged: true } as const,
    replies: { send: () => ({ error: "unused" }), status: () => undefined },
  };
  const registry = new Integrations({ billing, ownerOf: (agent) => (agent === f.integration.id ? owner : undefined) })
    .register({
      id: "from",
      sessions: { eligibility: (sid) => ({ ok: true, session: { agent: "from", sessionId: sid, workspace: f.workspace, title: "Sender" } }) },
      tools: ["send_message"],
    })
    .register(f.integration)
    .register(other);
  const projects = new Projects(f.db);
  assert.ok(projects.register(f.workspace).ok);
  const messenger = new Messenger(f.db, registry, {
    projects,
    access: new AgentAccess(f.db),
    policy: () => ({ ...DEFAULT_POLICY, enabled: true, firstContactApproval: true }),
  });
  const to = { agent: f.integration.id, sessionId: f.id };
  const send = (from: string, text: string) =>
    messenger.send({
      from: { kind: "agent-session" as const, agent: "from", sessionId: from, workspace: f.workspace, trust: "corroborated" as const, evidence: [] },
      to,
      text,
      presenter: "from:" + from,
      idempotencyKey: text,
    });
  const override = (provider: string, enable = true) =>
    assert.equal(
      billing.change(
        { kind: "user" },
        { provider, revision: billing.view(registry.all()).revision, ...(enable ? { rule: delegated, acceptProviderBilling: true } : { rule: null }) },
        registry.all(),
      ),
      undefined,
    );

  owner = "parent";
  assert.equal((await send("a1", "subordinate")).state, "denied");
  owner = undefined;
  // Subscription Only, and then an override for another provider: nothing is handed to the host.
  const blocked = await send("a1", "blocked");
  if (blocked.state === "held") assert.notEqual((await messenger.approve(blocked.id!)).state, "queued");
  else assert.notEqual(blocked.state, "queued");
  override("grok");
  const cross = await send("a2", "cross provider");
  if (cross.state === "held") assert.notEqual((await messenger.approve(cross.id!)).state, "queued");
  else assert.notEqual(cross.state, "queued");
  assert.equal(registry.get(to.agent)!.delivery!.nativeBlocked !== undefined, true);
  assert.deepEqual(f.peer.prompts, []);
  override("grok", false);
  override("muse");
  assert.equal(registry.get(to.agent)!.delivery!.nativeBlocked, undefined);
  assert.equal(billing.providerReady("grok", other.billing), false);

  const held = await send("a3", "hello");
  const declined = await send("a4", "decline");
  assert.equal(held.state, "held", held.reason);
  assert.equal(declined.state, "held");
  assert.equal(messenger.decline(declined.id!).state, "denied");
  assert.deepEqual(f.peer.prompts, []);
  assert.equal((await messenger.approve(held.id!)).state, "queued");
  assert.equal((await messenger.approve(held.id!)).state, "queued");
  assert.equal(f.peer.prompts.length, 1);
  assert.match(f.peer.prompts[0], /hello/);
  assert.match(f.peer.prompts[0], /don't reply/i);
  assert.equal(toolAllowed(registry.get(to.agent), "send_message"), false);
  assert.equal(toolAllowed(registry.get(to.agent), "memory_get_source"), false);
  assert.equal((await f.integration.delivery!.dispatch(f.id, { id: "collision", text: "busy" }, { mayWake: false })).state, "refused");
  // The host's own started notice for this exact command is the delivery evidence.
  messenger.follow();
  assert.equal(messenger.journal.get(held.id!)!.state, "observed");
  f.peer.say("received");
  f.peer.finish();
  await setImmediate();
  assert.equal(f.integration.delivery!.availability(f.id).ok, true);
  assert.equal(f.state(), "idle");
  // Removing the override closes the route for the next delivery.
  override("muse", false);
  const later = await send("a3", "after removal");
  if (later.state === "held") assert.notEqual((await messenger.approve(later.id!)).state, "queued");
  else assert.notEqual(later.state, "queued");
  assert.equal(f.peer.prompts.length, 1);
});

test("a delivery is observed only once the host reports the start of that command", async (t) => {
  const f = await setup(t, "collaboration");
  f.peer.scenario.announceTurn = false;
  const message = { id: "journal-1", text: "peer text" };
  assert.deepEqual(await f.integration.delivery!.dispatch(f.id, message, { mayWake: false }), { state: "queued", receipt: "journal-1" });
  const observe = (id = f.id, receipt = "journal-1") => f.integration.delivery!.observe(id, { id: "journal-1", receipt, sentAt: Date.now() });
  assert.equal(observe(), "pending");
  assert.equal(observe("other"), "unknown");
  assert.equal(observe(f.id, "other"), "unknown");
  assert.equal(f.integration.delivery!.turnActive!(f.id), true);
  assert.equal(f.integration.delivery!.turnActive!("other"), false);
  assert.equal(f.integration.delivery!.deferReply!(f.id), true);
  f.peer.notify("turn/started", { sessionId: f.peer.sessionId(), turnId: f.peer.turnId() });
  assert.equal(observe(), "observed");
  f.peer.finish();
  await setImmediate();
  assert.equal(f.integration.delivery!.turnActive!(f.id), false);
  assert.equal(f.integration.delivery!.deferReply!(f.id), false);
  for (const text of ["/command", "@mention", "!shell", " ", "a\0b"])
    assert.deepEqual(await f.integration.delivery!.dispatch(f.id, { id: "x", text }, { mayWake: false }), {
      state: "refused",
      reason: "Unsupported native input.",
    });
  // A lost acknowledgement is uncertain, never refused and never repeated.
  f.peer.scenario.stall = "turn/start";
  const lost = f.integration.delivery!.dispatch(f.id, { id: "journal-2", text: "lost" }, { mayWake: false });
  await setImmediate();
  f.close();
  assert.equal((await lost).state, "uncertain");
  assert.equal(f.count("turn/start"), 2);
  assert.equal(f.integration.delivery!.turnActive!(f.id), "unknown");
  assert.equal(f.integration.delivery!.availability(f.id).ok, false);
});

test("a started notice for a turn the acknowledgement does not confirm is never delivery evidence", async (t) => {
  for (const startAck of [
    { turnId: "018f0000-0000-7000-8000-000000000001" },
    { disposition: "queued" },
    { commandId: "018f0000-0000-7000-8000-000000000002" },
  ]) {
    const f = await setup(t, "collaboration");
    f.peer.scenario.noticeFirst = true;
    f.peer.scenario.startAck = startAck;
    const result = await f.integration.delivery!.dispatch(f.id, { id: "journal-1", text: "peer text" }, { mayWake: false });
    assert.equal(result.state, "uncertain");
    assert.equal(f.integration.delivery!.observe(f.id, { id: "journal-1", receipt: "journal-1", sentAt: Date.now() }), "unknown");
    assert.equal(f.integration.replies!.status(f.id, "journal-1")?.state, "waiting");
    assert.equal(f.state(), "closed");
  }
});

for (const mode of ["native", "pull"] as const) {
  test("a turn in the collaboration session asks a peer and receives the correlated reply: " + mode, async (t) => {
    t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
    const f = await setup(t, "collaboration", { turnTimeoutMs: 3_600_000 });
    const [session] = await f.integration.sessions!.list!();
    const muse = { ...session, kind: "agent-session" as const, trust: "corroborated" as const, evidence: [] };
    const peer = { ...muse, agent: "peer", sessionId: "peer" };
    // The relay that would bind an outbound call to this session is not built. The test
    // stands in for it by declaring the tools and presenting the session's principal itself.
    const registry = new Integrations().register({ ...f.integration, tools: ["send_message", "get_replies"] }).register({
      id: peer.agent,
      tools: ["send_message"],
      sessions: { eligibility: () => ({ ok: true, session: peer }) },
      delivery: { availability: () => ({ ok: true, needsWake: false }), dispatch: async () => ({ state: "queued" }), observe: () => "observed" },
    });
    const projects = new Projects(f.db);
    assert.ok(projects.register(f.workspace).ok);
    const messenger = new Messenger(f.db, registry, { projects, access: new AgentAccess(f.db), policy: () => ({ ...DEFAULT_POLICY, enabled: true }) });
    assert.ok("id" in (await f.integration.replies!.send(f.id, "Ask the peer.")));
    t.mock.timers.tick(61_000);
    assert.equal(f.integration.delivery!.deferReply!(f.id), true);
    const ask = await messenger.send({
      from: muse,
      to: peer,
      presenter: muse.agent + ":" + muse.sessionId,
      idempotencyKey: "ask",
      text: "Request",
      requireReply: true,
      replyDelivery: mode === "pull" ? "pull" : undefined,
    });
    assert.equal(ask.state, "held", ask.reason);
    assert.equal((await messenger.approve(ask.id!)).state, "queued");
    const send = (key: string, replyTo?: string) => messenger.send({ from: peer, to: muse, presenter: "peer:peer", idempotencyKey: key, text: key, replyTo });
    assert.equal((await send("unrelated")).state, "denied");
    t.mock.timers.tick(61_000);
    const answer = await send("correlated answer", ask.id!);
    assert.equal(answer.state, "retrievable", answer.reason);
    await messenger.followPulls();
    assert.equal(f.peer.prompts.length, 1);
    const pulled = await messenger.getReplies({ caller: muse, messageId: ask.id });
    if (mode === "pull") assert.match(pulled.replies[0]?.text ?? "", /correlated answer/);
    else assert.equal(pulled.replies[0]?.text, undefined);
    f.peer.finish();
    await setImmediate();
    await messenger.followPulls();
    await messenger.followPulls();
    assert.equal(f.peer.prompts.length, mode === "native" ? 2 : 1);
    if (mode === "native") {
      assert.match(f.peer.prompts[1], /correlated answer/);
      messenger.follow();
      f.peer.finish();
      await setImmediate();
    }
    assert.equal(messenger.journal.get(answer.id!)!.state, mode === "native" ? "observed" : "retrieved");
  });
}

test("collaboration grants no edit, and revoked authority closes the route and cancels the turn once", async (t) => {
  const editing = await setup(t, "collaboration");
  const file = join(editing.workspace, "notes.txt");
  writeFileSync(file, "alpha beta");
  await editing.integration.delivery!.dispatch(editing.id, { id: "m", text: "edit" }, { mayWake: false });
  editing.peer.scenario.cancelCompletes = false;
  editing.peer.startItem("toolCall", editCall({ path: file, oldText: "alpha", newText: "gamma" }));
  await setImmediate();
  assert.equal(editing.state(), "closed");
  assert.equal(editing.requests.list().length, 0);
  assert.equal(editing.count("turn/cancel"), 1);

  const asking = await setup(t, "collaboration");
  await asking.integration.delivery!.dispatch(asking.id, { id: "m", text: "ask" }, { mayWake: false });
  asking.peer.approval(editApproval({}, "notes.txt"));
  await setImmediate();
  assert.equal(asking.state(), "closed");
  assert.equal(asking.count("approval/decide"), 0);

  const f = await setup(t, "collaboration");
  await f.integration.delivery!.dispatch(f.id, { id: "m", text: "work" }, { mayWake: false });
  f.peer.scenario.cancelCompletes = false;
  const answer = f.peer.startItem("agentMessage");
  f.peer.delta(answer, "before");
  f.authority.current = false;
  f.peer.delta(answer, " after");
  assert.deepEqual(
    f.transcript().map((i) => i.text),
    ["work", "before"],
  );
  assert.equal(f.count("turn/cancel"), 1);
  assert.equal(f.disconnected(), 1);
  f.authority.current = true;
  assert.equal(f.integration.delivery!.availability(f.id).ok, false);
  assert.equal((await f.integration.delivery!.dispatch(f.id, { id: "n", text: "again" }, { mayWake: false })).state, "refused");
  assert.deepEqual(await f.integration.sessions!.list!(), []);
  assert.equal((await f.integration.sessions!.eligibility(f.id)).ok, false);
  assert.equal(f.integration.delivery!.turnActive!(f.id), "unknown");
  assert.equal(f.count("turn/start"), 1);

  // The other modes expose no peer route at all, and their billing admits no delivery.
  for (const mode of ["owner", "coding"] as const) {
    const other = await setup(t, mode);
    for (const key of ["sessions", "delivery", "identity", "tools"] as const) assert.equal(other.integration[key], undefined);
    assert.equal(other.integration.billing?.ownerLaunch, true);
    const billing = new Billing(other.db);
    const targets = [{ id: "muse-check", billing: other.integration.billing }];
    assert.equal(
      billing.change({ kind: "user" }, { provider: "muse", revision: billing.view(targets).revision, rule: delegated, acceptProviderBilling: true }, targets),
      undefined,
    );
    assert.ok(billing.admitQueue("muse", "delivery", other.integration.billing!));
    assert.equal(billing.admitQueue("muse", "reply", other.integration.billing!), undefined);
  }
});

test("a whole-list plan from a collaboration or coding turn is reported to the Run Plan, and never from owner text", async (t) => {
  for (const mode of ["collaboration", "coding", "owner"] as const) {
    const f = await setup(t, mode);
    assert.ok("id" in (await f.integration.replies!.send(f.id, "plan the work")));
    const sessionId = f.peer.sessionId();
    const list = (items: unknown) => f.peer.notify("session/todoListChanged", { sessionId, items, revision: 1, viewCursor: "c" });
    list([
      { content: "Read the file", status: "completed" },
      { content: "Edit the file", status: "inProgress" },
      { content: "Report", status: "pending" },
    ]);
    // Unknown statuses, an oversized list and an empty clear publish nothing.
    list([{ content: "Unknown", status: "paused" }]);
    list(Array.from({ length: 31 }, (_, i) => ({ content: "step " + i, status: "pending" })));
    list([]);
    list("not a list");
    list([{ content: "Edit the file", status: "completed" }]);
    const plans = planReports(f.db, "muse-managed:" + f.id);
    if (mode === "owner") assert.deepEqual(plans, []);
    else
      assert.deepEqual(
        plans.map((p) => p.steps),
        [
          [
            { text: "Read the file", status: "completed" },
            { text: "Edit the file", status: "in_progress" },
            { text: "Report", status: "pending" },
          ],
          [{ text: "Edit the file", status: "completed" }],
        ],
      );
    assert.equal(f.state(), "running");
    // A list for another session is foreign output.
    f.peer.notify("session/todoListChanged", { sessionId: "other", items: [{ content: "x", status: "pending" }] });
    assert.equal(f.state(), "closed");
  }
});

async function coding(t: TestContext, options: { ownerDecisionMs?: number } = {}) {
  const f = await setup(t, "coding", options);
  const file = join(f.workspace, "notes.txt");
  writeFileSync(file, "alpha beta\n");
  const edit = { path: file, oldText: "alpha", newText: "gamma" };
  assert.ok("id" in (await f.integration.replies!.send(f.id, "Change alpha to gamma in notes.txt")));
  f.peer.scenario.cancelCompletes = false;
  const announce = (extra: object = {}) => f.peer.startItem("toolCall", editCall(edit, extra));
  const ask = (itemId: string, extra: object = {}, subject: object = {}) => {
    const request = editApproval(edit, "notes.txt");
    return f.peer.approval({ itemId, ...request, subject: { ...request.subject, ...subject }, ...extra });
  };
  const closedFor = async (pattern: RegExp) => {
    await setImmediate();
    const row = f.integration.workbench!.list!(1, f.id)[0];
    assert.equal(row.state, "closed");
    const footer = f.integration.workbench!.footer!(row);
    assert.equal(footer?.kind, "offline");
    assert.match((footer as { title: string }).title, pattern);
    assert.equal(f.requests.list().length, 0);
    assert.ok("error" in (await f.integration.replies!.send(f.id, "later")));
  };
  return { ...f, file, edit, announce, ask, closedFor };
}

test("one supervised edit waits for the owner's card, applies only that request and reports its plan", async (t) => {
  const f = await coding(t);
  f.peer.notify("session/todoListChanged", { sessionId: f.peer.sessionId(), items: [{ content: "Edit notes.txt", status: "inProgress" }] });
  const item = f.announce();
  const host = f.ask(item);
  await setImmediate();
  // The response to the request is a receipt. It decides nothing.
  assert.deepEqual(f.peer.answers, [{ jsonrpc: "2.0", id: host, result: {} }]);
  assert.equal(f.count("approval/decide"), 0);
  assert.equal(f.state(), "waiting");
  const [card] = f.requests.list();
  assert.deepEqual(
    [card.agent, card.kind, card.sessionId, card.cwd, card.toolName, card.summary],
    ["muse-managed", "permission", f.id, f.workspace, "Edit", "Edit notes.txt"],
  );
  // The tool's own arguments, in full. Connector reads no meaning into their names.
  assert.equal(card.detail, f.file + "\n\nedit_file\npath: " + f.file + "\noldText: alpha\nnewText: gamma");
  assert.deepEqual(f.requests.waitingSessions(), new Set(["muse-managed:" + f.id]));
  // No standing grant, plan approval or free-form answer fits an edit card.
  for (const decision of [{ kind: "always" }, { kind: "approve_plan" }, { kind: "answer", answers: {} }] as const)
    assert.ok(f.requests.decide(card.id, decision), decision.kind);
  assert.equal(f.count("approval/decide"), 0);
  assert.equal(f.requests.decide(card.id, { kind: "allow" }), undefined);
  await setImmediate();
  assert.equal(f.peer.decisions.length, 1);
  const decided = f.peer.decisions[0];
  assert.match(decided.commandId, v7);
  assert.deepEqual(
    { ...decided, commandId: undefined },
    {
      sessionId: f.peer.sessionId(),
      commandId: undefined,
      approvalId: "approval-1",
      requirementId: { approvalId: "approval-1", sourceIndex: 0 },
      choiceId: "once",
    },
  );
  assert.equal(f.state(), "running");
  // The scripted host applies exactly the approved replacement and reports it.
  f.peer.updateItem(item, "toolCall", { status: "inProgress" });
  writeFileSync(f.file, readFileSync(f.file, "utf8").replace("alpha", "gamma"));
  f.peer.completeItem(item, "toolCall", editCall(f.edit, { status: "completed" }));
  f.peer.say("Changed alpha to gamma.");
  f.peer.notify("session/todoListChanged", { sessionId: f.peer.sessionId(), items: [{ content: "Edit notes.txt", status: "completed" }] });
  f.peer.finish();
  await setImmediate();
  assert.equal(f.state(), "idle");
  assert.equal(readFileSync(f.file, "utf8"), "gamma beta\n");
  assert.deepEqual(
    f.transcript().map((i) => [i.role, i.text ?? i.tool]),
    [
      ["user", "Change alpha to gamma in notes.txt"],
      ["tool", { name: "Edit", input: "notes.txt" }],
      ["assistant", "Changed alpha to gamma."],
    ],
  );
  assert.deepEqual(
    planReports(f.db, "muse-managed:" + f.id).map((p) => p.steps[0].status),
    ["in_progress", "completed"],
  );
  assert.equal(f.requests.list().length, 0);
  assert.equal(f.count("turn/cancel"), 0);
  // The grant ended with its turn. The next turn needs its own card.
  assert.ok("id" in (await f.integration.replies!.send(f.id, "Change it back")));
  f.peer.startItem("toolCall", editCall({ path: f.file, oldText: "gamma", newText: "alpha" }, { status: "completed" }));
  await f.closedFor(/without approval/);
});

test("a denied edit is declined to the host, leaves the file alone and keeps the session usable", async (t) => {
  const f = await coding(t);
  const item = f.announce();
  f.ask(item);
  await setImmediate();
  assert.equal(f.requests.decide(f.requests.list()[0].id, { kind: "deny" }), undefined);
  await setImmediate();
  assert.deepEqual(
    f.peer.decisions.map((d) => d.choiceId),
    ["no"],
  );
  f.peer.completeItem(item, "toolCall", { status: "rejected" });
  f.peer.say("Left unchanged.");
  f.peer.finish();
  await setImmediate();
  assert.equal(f.state(), "idle");
  assert.equal(readFileSync(f.file, "utf8"), "alpha beta\n");
  assert.ok("id" in (await f.integration.replies!.send(f.id, "again")));
});

test("an unanswered card is declined at its deadline, and Stop settles a waiting card before cancelling", async (t) => {
  const slow = await coding(t, { ownerDecisionMs: 20 });
  slow.ask(slow.announce());
  await setImmediate();
  assert.equal(slow.requests.list().length, 1);
  await delay(60);
  assert.equal(slow.requests.list().length, 0);
  assert.deepEqual(
    slow.peer.decisions.map((d) => d.choiceId),
    ["no"],
  );
  assert.equal(slow.state(), "running");

  const stopped = await coding(t);
  stopped.ask(stopped.announce());
  await setImmediate();
  const card = stopped.requests.list()[0].id;
  const stop = await stopped.integration.interrupt!.request(stopped.id);
  assert.ok("id" in stop);
  await setImmediate();
  assert.equal(stopped.requests.list().length, 0);
  assert.ok(stopped.requests.decide(card, { kind: "allow" }));
  assert.deepEqual(
    stopped.peer.decisions.map((d) => d.choiceId),
    ["no"],
  );
  assert.deepEqual(stopped.peer.methods.slice(-2), ["approval/decide", "turn/cancel"]);
  stopped.peer.finish("cancelled");
  await setImmediate();
  assert.equal(stopped.integration.interrupt!.status(stopped.id, stop.id)?.state, "stopped");
  assert.equal(stopped.state(), "idle");
  assert.equal(readFileSync(stopped.file, "utf8"), "alpha beta\n");
});

type Coding = Awaited<ReturnType<typeof coding>>;
const unapproved: Record<string, (f: Coding) => void | Promise<void>> = {
  "an edit announced as completed": (f) => void f.announce({ status: "completed" }),
  "an edit with a status the reference does not list": (f) => void f.announce({ status: "applied" }),
  "an edit announced without a status": (f) => void f.announce({ status: undefined }),
  "completion before any request": (f) => f.peer.completeItem(f.announce(), "toolCall", { status: "completed" }),
  "completion while the card is waiting": async (f) => {
    const item = f.announce();
    f.ask(item);
    await setImmediate();
    assert.equal(f.requests.list().length, 1);
    f.peer.completeItem(item, "toolCall", { status: "completed" });
  },
  "a completed result after a denial": async (f) => {
    const item = f.announce();
    f.ask(item);
    await setImmediate();
    f.requests.decide(f.requests.list()[0].id, { kind: "deny" });
    await setImmediate();
    f.peer.completeItem(item, "toolCall", { status: "completed" });
  },
  "a silent write that the turn never reported": (f) => {
    f.announce();
    writeFileSync(f.file, "gamma beta\n");
    f.peer.finish();
  },
  "a silent write with identical size and timestamp": (f) => {
    const time = new Date("2026-01-01T00:00:00Z");
    utimesSync(f.file, time, time);
    f.announce();
    writeFileSync(f.file, "gamma beta\n");
    utimesSync(f.file, time, time);
    f.peer.finish();
  },
  "a silent write hidden behind the original size and a cancelled turn": (f) => {
    f.announce();
    writeFileSync(f.file, "omega beta\n");
    utimesSync(f.file, new Date(), new Date(Date.now() + 5000));
    f.peer.finish("cancelled");
  },
  "a target removed during the turn": (f) => {
    f.announce();
    rmSync(f.file);
    f.peer.finish();
  },
};
for (const [name, act] of Object.entries(unapproved)) {
  test("unapproved tool progress closes the coding session and drops the claimed answer: " + name, async (t) => {
    const f = await coding(t);
    f.peer.say("I have changed the file.");
    await act(f);
    await f.closedFor(/without approval/);
    assert.deepEqual(
      f.transcript().map((i) => i.role),
      ["user"],
    );
    assert.ok(f.count("turn/cancel") <= 1);
    assert.equal(
      f.peer.decisions.some((d) => d.choiceId === "once"),
      false,
    );
  });
}

const changed: Record<string, (f: Coding) => void | Promise<void>> = {
  "a request with other arguments": (f) => void f.ask(f.announce(), { rawArgs: JSON.stringify({ ...f.edit, newText: "delta" }) }),
  "a request for another tool": (f) => void f.ask(f.announce(), { toolName: "write_file" }),
  "a request without a subject": (f) => void f.ask(f.announce(), { subject: undefined }),
  "a request for an item that was not announced": (f) => {
    f.announce();
    f.ask("unknown-item");
  },
  "a request on another turn": (f) => void f.ask(f.announce(), { turnId: "018f0000-0000-7000-8000-000000000000" }),
  "a request for another session": (f) => void f.ask(f.announce(), { sessionId: "other" }),
  "a later stage of a multi-stage requirement": (f) => void f.ask(f.announce(), { currentRequirementId: { approvalId: "approval-1", sourceIndex: 1 } }),
  "a requirement for another approval": (f) => void f.ask(f.announce(), { currentRequirementId: { approvalId: "approval-2", sourceIndex: 0 } }),
  "a menu without a decline": (f) => void f.ask(f.announce(), { availableChoices: [MENU[0]] }),
  "a menu with two single-use grants": (f) =>
    void f.ask(f.announce(), {
      availableChoices: [...MENU, { ...MENU[0], choiceId: "twice" }],
    }),
  "a menu whose only grant lasts for the session": (f) => void f.ask(f.announce(), { availableChoices: MENU.slice(1) }),
  "a menu that reuses one choice id": (f) =>
    void f.ask(f.announce(), {
      availableChoices: MENU.map((choice) => ({ ...choice, choiceId: "same" })),
    }),
  "a file edited on disk between the announcement and the request": (f) => {
    const item = f.announce();
    writeFileSync(f.file, "alpha beta gamma\n");
    f.ask(item);
  },
  "a second request for the same edit": async (f) => {
    const item = f.announce();
    f.ask(item);
    await setImmediate();
    f.ask(item);
  },
  "an announced edit whose target is rewritten in a later update": async (f) => {
    const item = f.announce();
    f.ask(item);
    await setImmediate();
    f.requests.decide(f.requests.list()[0].id, { kind: "allow" });
    await setImmediate();
    f.peer.updateItem(item, "toolCall", editCall({ ...f.edit, newText: "delta" }));
  },
  "an approved edit completed against another path": async (f) => {
    const item = f.announce();
    f.ask(item);
    await setImmediate();
    f.requests.decide(f.requests.list()[0].id, { kind: "allow" });
    await setImmediate();
    f.peer.completeItem(item, "toolCall", editCall({ ...f.edit, path: join(f.workspace, "other.txt") }, { status: "completed" }));
  },
  "an update for an item that was never announced": (f) => {
    f.announce();
    f.peer.updateItem("unknown-item", "toolCall", { status: "inProgress" });
  },
};
for (const [name, act] of Object.entries(changed)) {
  test("a changed or unqualified edit target closes the coding session without a usable grant: " + name, async (t) => {
    const f = await coding(t);
    await act(f);
    await f.closedFor(/tool|approval/i);
    assert.equal(f.count("turn/start"), 1);
    assert.ok(f.count("turn/cancel") <= 1);
  });
}

const refusedSubjects: Record<string, (f: Coding) => object> = {
  "a shell command": () => ({ kind: "shell", command: "del notes.txt", stages: [], access: undefined, path: undefined }),
  "a network request": () => ({ kind: "network", host: "example.com" }),
  "a kind the reference does not list": () => ({ kind: "somethingNew" }),
  "a write outside the workspace": () => ({ path: join(tmpdir(), "notes.txt") }),
  "a write to a credential file": (f) => {
    writeFileSync(join(f.workspace, "credentials.txt"), "alpha");
    return { path: "credentials.txt" };
  },
  "a read outside the workspace": () => ({ access: "read", path: "..\\notes.txt" }),
  "an access the reference does not list": () => ({ access: "own" }),
};
for (const [name, subject] of Object.entries(refusedSubjects)) {
  test("a request this session does not support is declined without a card and the turn goes on: " + name, async (t) => {
    const f = await coding(t);
    const item = f.announce();
    f.ask(item, {}, subject(f));
    await setImmediate();
    assert.equal(f.requests.list().length, 0);
    assert.deepEqual(
      f.peer.decisions.map((d) => d.choiceId),
      ["no"],
    );
    f.peer.updateItem(item, "toolCall", { status: "inProgress" });
    f.peer.completeItem(item, "toolCall", { status: "rejected" });
    f.peer.say("That was declined.");
    f.peer.finish();
    await setImmediate();
    assert.equal(f.state(), "idle");
    assert.equal(f.transcript().at(-1)?.text, "That was declined.");
  });
}

test("ordinary workspace reads need no card, with or without a request, and any other tool that did not ask closes the session", async (t) => {
  const f = await coding(t);
  const args = JSON.stringify({ path: "notes.txt" });
  const silent = f.peer.startItem("toolCall", { tool: "read_file", args, status: "inProgress" });
  f.peer.completeItem(silent, "toolCall", { status: "completed" });
  const asked = f.announce({ tool: "search_files", args });
  f.ask(asked, { toolName: "search_files", rawArgs: args }, { access: "read" });
  await setImmediate();
  assert.equal(f.requests.list().length, 0);
  assert.deepEqual(
    f.peer.decisions.map((d) => d.choiceId),
    ["once"],
  );
  f.peer.completeItem(asked, "toolCall", { status: "completed" });
  f.peer.finish();
  await setImmediate();
  assert.equal(f.state(), "idle");
  assert.deepEqual(
    f.transcript().flatMap((i) => (i.tool ? [i.tool] : [])),
    [
      { name: "Read", input: "notes.txt" },
      { name: "Read", input: "notes.txt" },
    ],
  );
  for (const call of [
    { tool: "read_file", args: JSON.stringify({ path: "..\\secret.txt" }) },
    { tool: "read_file", args: "not json" },
    { tool: "powershell", args: JSON.stringify({ command: "dir" }) },
  ]) {
    const g = await coding(t);
    g.peer.completeItem(g.peer.startItem("toolCall", { ...call, status: "inProgress" }), "toolCall", { status: "completed" });
    await g.closedFor(/without approval/);
  }
});

test("two items cannot share an approval identity, even after the first decision", async (t) => {
  for (const answered of [false, true]) {
    const f = await coding(t);
    f.ask(f.announce());
    await setImmediate();
    if (answered) f.requests.decide(f.requests.list()[0].id, { kind: "deny" });
    f.ask(f.announce());
    await f.closedFor(/unqualified tool/);
    assert.equal(
      f.peer.decisions.some((d) => d.choiceId === "once"),
      false,
    );
  }
});

test("a file subject cannot authorize another path or turn an edit into a read", async (t) => {
  for (const [tool, access, path] of [
    ["read_file", "read", "other.txt"],
    ["search_files", "read", "other.txt"],
    ["edit_file", "write", "other.txt"],
    ["edit_file", "read", "notes.txt"],
  ]) {
    const f = await coding(t);
    const args = JSON.stringify({ path: "notes.txt" });
    f.ask(f.announce({ tool, args }), { toolName: tool, rawArgs: args }, { access, path });
    await setImmediate();
    assert.deepEqual(
      f.peer.decisions.map((d) => d.choiceId),
      ["no"],
    );
    assert.equal(f.requests.list().length, 0);
  }
});

test("a hard link made while an edit waits voids the file's eligibility", async (t) => {
  const f = await coding(t);
  f.ask(f.announce());
  await setImmediate();
  const [card] = f.requests.list();
  linkSync(f.file, join(f.workspace, "alias.txt"));
  assert.match(f.requests.decide(card.id, { kind: "allow" })!, /does not fit/);
  assert.equal(f.count("approval/decide"), 0);
  assert.equal(f.requests.decide(card.id, { kind: "deny" }), undefined);
});

test("a refused Stop resumes the remaining approval queue", async (t) => {
  const f = await coding(t);
  f.peer.scenario.refuse = "turn/cancel";
  f.ask(f.announce());
  const edit = { path: "added.txt", content: "text" };
  const second = f.peer.startItem("toolCall", editCall(edit));
  f.peer.approval({ itemId: second, ...editApproval(edit, "added.txt", "approval-2") });
  await setImmediate();
  const stop = await f.integration.interrupt!.request(f.id);
  assert.ok("id" in stop);
  await setImmediate();
  assert.equal(f.integration.interrupt!.status(f.id, stop.id)?.state, "refused");
  assert.deepEqual(
    f.requests.list().map((c) => c.summary),
    ["Edit added.txt"],
  );
  f.requests.decide(f.requests.list()[0].id, { kind: "deny" });
  await setImmediate();
  assert.deepEqual(
    f.peer.decisions.map((d) => d.choiceId),
    ["no", "no"],
  );
});

test("requests made together get one card after another, and a new file is shown as new", async (t) => {
  const f = await coding(t);
  const edit = { path: "added.txt", content: "new text" };
  const first = f.announce();
  const second = f.peer.startItem("toolCall", editCall(edit));
  f.ask(first);
  f.peer.approval({ itemId: second, ...editApproval(edit, "added.txt", "approval-2") });
  await setImmediate();
  assert.deepEqual(
    f.requests.list().map((card) => card.summary),
    ["Edit notes.txt"],
  );
  f.requests.decide(f.requests.list()[0].id, { kind: "allow" });
  await setImmediate();
  const [card] = f.requests.list();
  assert.equal(card.summary, "Edit added.txt");
  assert.match(card.detail!, /added\.txt {2}\(new file\)[\s\S]*content: new text/);
  writeFileSync(f.file, "gamma beta\n");
  f.peer.completeItem(first, "toolCall", { status: "completed" });
  await setImmediate();
  assert.equal(f.requests.decide(card.id, { kind: "allow" }), undefined);
  await setImmediate();
  writeFileSync(join(f.workspace, "added.txt"), "new text");
  f.peer.completeItem(second, "toolCall", { status: "completed" });
  f.peer.finish();
  await setImmediate();
  assert.equal(f.state(), "idle");
  assert.deepEqual(
    f.peer.decisions.map((d) => [d.approvalId, d.choiceId]),
    [
      ["approval-1", "once"],
      ["approval-2", "once"],
    ],
  );
});

for (const status of ["failed", "cancelled", "rejected", "timedOut"]) {
  test("a call the host ended takes its card or its place in the queue with it: " + status, async (t) => {
    const f = await coding(t);
    const names = ["first.txt", "second.txt", "third.txt"];
    const items = names.map((name, i) => {
      const edit = { path: name, content: "new" };
      const item = f.peer.startItem("toolCall", editCall(edit));
      f.peer.approval({ itemId: item, ...editApproval(edit, name, "approval-" + i) });
      return item;
    });
    await setImmediate();
    const [card] = f.requests.list();
    assert.equal(card.summary, "Edit first.txt");
    // The second one ends while it waits behind the card, then the first one while its card is up.
    f.peer.completeItem(items[1], "toolCall", { status });
    f.peer.completeItem(items[0], "toolCall", { status });
    await setImmediate();
    assert.match(f.requests.decide(card.id, { kind: "allow" })!, /no longer waiting/);
    assert.deepEqual(
      f.requests.list().map((c) => c.summary),
      ["Edit third.txt"],
    );
    f.requests.decide(f.requests.list()[0].id, { kind: "deny" });
    await setImmediate();
    f.peer.completeItem(items[2], "toolCall", { status: "rejected" });
    f.peer.finish();
    await setImmediate();
    assert.equal(f.state(), "idle");
    assert.deepEqual(
      f.peer.decisions.map((d) => [d.approvalId, d.choiceId]),
      [["approval-2", "no"]],
    );
  });
}

for (const [name, second] of [
  ["a declined call", "deny"],
  ["a call that never asked", "none"],
  ["nothing at all", "absent"],
] as const) {
  test("an approved edit does not cover a later change to the same file by " + name, async (t) => {
    const f = await coding(t);
    const first = f.announce();
    f.ask(first);
    await setImmediate();
    f.requests.decide(f.requests.list()[0].id, { kind: "allow" });
    await setImmediate();
    writeFileSync(f.file, "gamma beta\n");
    f.peer.completeItem(first, "toolCall", { status: "completed" });
    if (second !== "absent") {
      const edit = { path: f.file, oldText: "beta", newText: "delta" };
      const item = f.peer.startItem("toolCall", editCall(edit));
      if (second === "deny") {
        f.peer.approval({ itemId: item, ...editApproval(edit, "notes.txt", "approval-2") });
        await setImmediate();
        f.requests.decide(f.requests.list()[0].id, { kind: "deny" });
      }
      await setImmediate();
      writeFileSync(f.file, "gamma delta and more\n");
      f.peer.completeItem(item, "toolCall", { status: "rejected" });
    } else {
      await setImmediate();
      writeFileSync(f.file, "gamma delta and more\n");
    }
    f.peer.finish();
    await f.closedFor(/without approval/);
  });
}

test("two approved edits of one file in a row leave the session usable", async (t) => {
  const f = await coding(t);
  for (const [i, text] of ["gamma beta\n", "gamma delta, longer\n"].entries()) {
    const edit = { path: f.file, content: text };
    const item = f.peer.startItem("toolCall", editCall(edit));
    f.peer.approval({ itemId: item, ...editApproval(edit, "notes.txt", "approval-" + i) });
    await setImmediate();
    assert.equal(f.requests.decide(f.requests.list()[0].id, { kind: "allow" }), undefined);
    await setImmediate();
    writeFileSync(f.file, text);
    f.peer.completeItem(item, "toolCall", { status: "completed" });
    await setImmediate();
  }
  f.peer.finish();
  await setImmediate();
  assert.equal(f.state(), "idle");
});

test("a file written in another case is the same file", { skip: process.platform !== "win32" }, async (t) => {
  const approve = async (f: Coding, args: string, path: string, id: string, text: string) => {
    const edit = { path: args, content: text };
    const item = f.peer.startItem("toolCall", editCall(edit));
    f.peer.approval({ itemId: item, ...editApproval(edit, path, id) });
    await setImmediate();
    const [card] = f.requests.list();
    assert.ok(card, f.state());
    assert.equal(f.requests.decide(card.id, { kind: "allow" }), undefined);
    await setImmediate();
    return item;
  };
  const finished = async (f: Coding, item: string, name: string, text: string) => {
    writeFileSync(join(f.workspace, name), text);
    f.peer.completeItem(item, "toolCall", { status: "completed" });
    await setImmediate();
  };
  // Two approved edits, and one whose arguments and subject differ in case.
  const twice = await coding(t);
  await finished(twice, await approve(twice, "notes.txt", "notes.txt", "approval-1", "one"), "notes.txt", "gamma\n");
  await finished(twice, await approve(twice, "Notes.txt", "Notes.txt", "approval-2", "two"), "Notes.txt", "gamma delta\n");
  twice.peer.finish();
  await setImmediate();
  assert.equal(twice.state(), "idle");
  // The same for a file that the edit creates.
  const mixed = await coding(t);
  await finished(mixed, await approve(mixed, "Notes.txt", "notes.txt", "approval-1", "one"), "notes.txt", "gamma\n");
  await finished(mixed, await approve(mixed, "Added.txt", "added.txt", "approval-2", "new"), "added.txt", "new\n");
  mixed.peer.finish();
  await setImmediate();
  assert.equal(mixed.state(), "idle");
  // Another spelling does not hide a later change that was declined.
  const later = await coding(t);
  await finished(later, await approve(later, "notes.txt", "notes.txt", "approval-1", "one"), "notes.txt", "gamma\n");
  const edit = { path: "NOTES.txt", content: "two" };
  const item = later.peer.startItem("toolCall", editCall(edit));
  later.peer.approval({ itemId: item, ...editApproval(edit, "Notes.txt", "approval-2") });
  await setImmediate();
  later.requests.decide(later.requests.list()[0].id, { kind: "deny" });
  await setImmediate();
  writeFileSync(later.file, "changed anyway\n");
  later.peer.completeItem(item, "toolCall", { status: "rejected" });
  later.peer.finish();
  await later.closedFor(/without approval/);
});

test("two files that differ only in case stay apart where the folder tells case apart", { skip: process.platform !== "win32" }, async (t) => {
  const f = await coding(t);
  const folder = join(f.workspace, "exact");
  mkdirSync(folder);
  const set = spawnSync("fsutil.exe", ["file", "setCaseSensitiveInfo", folder, "enable"], { windowsHide: true });
  writeFileSync(join(folder, "a.txt"), "one");
  if (set.status !== 0 || existsSync(join(folder, "A.txt"))) return t.skip("this system does not offer it");
  writeFileSync(join(folder, "A.txt"), "two");
  const edit = { path: "exact/a.txt", content: "new" };
  const other = f.peer.startItem("toolCall", editCall({ path: "exact/A.txt", content: "new" }));
  const item = f.peer.startItem("toolCall", editCall(edit));
  f.peer.approval({ itemId: item, ...editApproval(edit, "exact/a.txt") });
  await setImmediate();
  f.requests.decide(f.requests.list()[0].id, { kind: "allow" });
  await setImmediate();
  // The approval of one file explains no change to the other.
  writeFileSync(join(folder, "A.txt"), "changed anyway");
  f.peer.completeItem(item, "toolCall", { status: "completed" });
  f.peer.completeItem(other, "toolCall", { status: "failed" });
  f.peer.finish();
  await f.closedFor(/without approval/);
});

for (const exact of [true, false])
  test("two new files in an empty folder that " + (exact ? "tells case apart stay apart" : "ignores case are one"), {
    skip: process.platform !== "win32",
  }, async (t) => {
    const outcome = async (between: (folder: string) => void) => {
      const f = await coding(t);
      const folder = join(f.workspace, "fresh");
      mkdirSync(folder);
      if (exact && spawnSync("fsutil.exe", ["file", "setCaseSensitiveInfo", folder, "enable"], { windowsHide: true }).status !== 0) return "unsupported";
      // Both are announced while the folder is empty and says nothing about case.
      const [first, second] = ["fresh/a.txt", "fresh/A.txt"].map((path, i) => {
        const edit = { path, content: "new" };
        const item = f.peer.startItem("toolCall", editCall(edit));
        f.peer.approval({ itemId: item, ...editApproval(edit, path, "approval-" + i) });
        return item;
      });
      await setImmediate();
      f.requests.decide(f.requests.list()[0].id, { kind: "allow" });
      await setImmediate();
      writeFileSync(join(folder, "a.txt"), "new");
      f.peer.completeItem(first, "toolCall", { status: "completed" });
      await setImmediate();
      f.requests.decide(f.requests.list()[0].id, { kind: "deny" });
      await setImmediate();
      between(folder);
      f.peer.completeItem(second, "toolCall", { status: "rejected" });
      f.peer.finish();
      await setImmediate();
      return f.state();
    };
    // The denied file, or the denied change, appears anyway. Then the control: it does not.
    const changed = await outcome((folder) => writeFileSync(join(folder, "A.txt"), "changed anyway"));
    if (changed === "unsupported") return t.skip("this system does not offer it");
    assert.equal(changed, "closed");
    assert.equal(await outcome(() => {}), "idle");
  });

test("a session names an approval mode in which unknown tool use is never allowed by itself", async (t) => {
  for (const [mode, expected] of [
    ["owner", "denyUnmatched"],
    ["collaboration", "denyUnmatched"],
    ["coding", "promptUnmatched"],
  ] as const) {
    const f = await setup(t, mode);
    assert.equal(f.peer.calls.find((call) => call.method === "session/start")!.params.approvalMode, expected);
  }
});

test("a card cannot be allowed once the file it showed has changed, and an unconfirmed decision closes the session", async (t) => {
  const f = await coding(t);
  f.ask(f.announce());
  await setImmediate();
  const card = f.requests.list()[0].id;
  writeFileSync(f.file, "alpha beta and more\n");
  assert.match(f.requests.decide(card, { kind: "allow" })!, /does not fit/);
  assert.equal(f.count("approval/decide"), 0);
  assert.equal(f.requests.decide(card, { kind: "deny" }), undefined);
  await setImmediate();
  assert.deepEqual(
    f.peer.decisions.map((d) => d.choiceId),
    ["no"],
  );

  for (const ack of [{ status: "rejected" }, { approvalId: "other" }, { terminal: false }]) {
    const unconfirmed = await coding(t);
    unconfirmed.peer.scenario.decideAck = ack;
    unconfirmed.ask(unconfirmed.announce());
    await setImmediate();
    unconfirmed.requests.decide(unconfirmed.requests.list()[0].id, { kind: "allow" });
    await unconfirmed.closedFor(/not confirmed/);
  }
  const refused = await coding(t);
  refused.peer.scenario.refuse = "approval/decide";
  refused.ask(refused.announce());
  await setImmediate();
  refused.requests.decide(refused.requests.list()[0].id, { kind: "allow" });
  await refused.closedFor(/not confirmed/);
});

test("authority withdrawn while a card waits removes the card and sends no decision", async (t) => {
  const f = await coding(t);
  f.ask(f.announce());
  await setImmediate();
  const card = f.requests.list()[0].id;
  f.authority.current = false;
  assert.ok(f.requests.decide(card, { kind: "allow" }));
  // The refused decision rechecked authority, which closed the session and withdrew the card.
  assert.equal(f.requests.list().length, 0);
  assert.equal(f.count("approval/decide"), 0);
  assert.equal(f.count("turn/cancel"), 1);
  assert.equal(readFileSync(f.file, "utf8"), "alpha beta\n");
});

// The acknowledgement of turn/start is held back so the host can speak first.
async function stalled<T>(t: TestContext, mode: MuseMode, send: (f: Awaited<ReturnType<typeof setup>>) => T) {
  const f = await setup(t, mode);
  f.peer.scenario.stall = "turn/start";
  f.peer.scenario.cancelCompletes = false;
  const sending = Promise.resolve(send(f));
  await setImmediate();
  const call = f.peer.calls.at(-1)!;
  assert.equal(call.method, "turn/start");
  f.peer.scenario.stall = undefined;
  const turnId: string = call.params.commandId;
  const sessionId = f.peer.sessionId();
  return {
    ...f,
    sending,
    call,
    turnId,
    sessionId,
    started: () => f.peer.notify("turn/started", { sessionId, turnId }),
    acknowledge: (fields: object = {}) => f.peer.send({ id: call.id, result: { commandId: turnId, turnId, disposition: "started", ...fields } }),
  };
}
const contradiction = { turnId: "018f0000-0000-7000-8000-000000000001", disposition: "queued" };
const journal = (f: Awaited<ReturnType<typeof setup>>) => f.integration.delivery!.dispatch(f.id, { id: "journal-1", text: "peer text" }, { mayWake: false });
const observed = (f: Awaited<ReturnType<typeof setup>>) => f.integration.delivery!.observe(f.id, { id: "journal-1", receipt: "journal-1", sentAt: Date.now() });

for (const confirmed of [true, false]) {
  test("no card and no decision exist before the acknowledgement confirms exactly this turn: " + (confirmed ? "confirmed" : "contradicted"), async (t) => {
    const f = await stalled(t, "coding", (s) => s.integration.replies!.send(s.id, "Change alpha to gamma in notes.txt"));
    const file = join(f.workspace, "notes.txt");
    writeFileSync(file, "alpha beta\n");
    const edit = { path: file, oldText: "alpha", newText: "gamma" };
    f.started();
    const itemId = f.peer.startItem("toolCall", editCall(edit), f.turnId);
    f.peer.approval({
      turnId: f.turnId,
      ...editApproval(edit, "notes.txt"),
      itemId,
    });
    await setImmediate();
    // The early notices are kept, but nothing the owner could act on exists yet.
    assert.equal(f.requests.list().length, 0);
    assert.equal(f.state(), "running");
    assert.equal(f.count("approval/decide"), 0);
    f.acknowledge(confirmed ? {} : contradiction);
    const result = await f.sending;
    await setImmediate();
    if (!confirmed) {
      assert.ok("error" in result);
      assert.equal(f.state(), "closed");
      assert.equal(f.requests.list().length, 0);
      assert.equal(f.count("approval/decide"), 0);
      return;
    }
    assert.ok("id" in result);
    assert.equal(f.state(), "waiting");
    assert.equal(f.requests.decide(f.requests.list()[0].id, { kind: "allow" }), undefined);
    await setImmediate();
    assert.deepEqual(
      f.peer.decisions.map((d) => d.choiceId),
      ["once"],
    );
  });

  test(
    "a turn that completes before its acknowledgement keeps the slot and gives no evidence until then: " + (confirmed ? "confirmed" : "contradicted"),
    async (t) => {
      const f = await stalled(t, "collaboration", journal);
      f.started();
      f.peer.finish("completed", f.turnId);
      await setImmediate();
      assert.equal(observed(f), "pending");
      assert.equal(f.integration.delivery!.availability(f.id).ok, false);
      assert.equal(f.integration.delivery!.turnActive!(f.id), true);
      assert.equal((await f.integration.delivery!.dispatch(f.id, { id: "journal-2", text: "second" }, { mayWake: false })).state, "refused");
      assert.equal(f.count("turn/start"), 1);
      // Nothing more may arrive for a turn the host has finished.
      f.acknowledge(confirmed ? {} : contradiction);
      const result = await f.sending;
      if (confirmed) {
        assert.deepEqual(result, { state: "queued", receipt: "journal-1" });
        assert.equal(observed(f), "observed");
        assert.equal(f.integration.delivery!.availability(f.id).ok, true);
        assert.equal(f.state(), "idle");
      } else {
        assert.equal(result.state, "uncertain");
        assert.equal(observed(f), "unknown");
        assert.equal(f.state(), "closed");
      }
    },
  );
}

test("output for a turn the host already finished closes the session while its acknowledgement is outstanding", async (t) => {
  const f = await stalled(t, "collaboration", journal);
  f.started();
  f.peer.finish("completed", f.turnId);
  f.peer.startItem("agentMessage", {}, f.turnId);
  assert.equal((await f.sending).state, "uncertain");
  assert.equal(f.state(), "closed");
  assert.equal(observed(f), "unknown");
});

test("a typed error after the host reported the turn as started is uncertain and closes the route, and a clean refusal does not", async (t) => {
  for (const completed of [false, true]) {
    const f = await stalled(t, "collaboration", journal);
    f.started();
    if (completed) {
      const itemId = f.peer.startItem("agentMessage", {}, f.turnId);
      f.peer.delta(itemId, "streamed");
      f.peer.notify("item/completed", { sessionId: f.sessionId, turnId: f.turnId, item: { itemId, kind: "agentMessage", text: "streamed" } });
      f.peer.finish("completed", f.turnId);
    }
    f.peer.send({ id: f.call.id, error: { code: -32602, message: "private host detail" } });
    assert.equal((await f.sending).state, "uncertain");
    assert.equal(f.state(), "closed");
    assert.equal(f.integration.delivery!.availability(f.id).ok, false);
    assert.equal(observed(f), "unknown");
    assert.equal((await f.integration.delivery!.dispatch(f.id, { id: "journal-2", text: "again" }, { mayWake: false })).state, "refused");
    assert.equal(f.count("turn/start"), 1);
  }
  // Before any started evidence the same error is an ordinary refusal.
  const clean = await stalled(t, "collaboration", journal);
  clean.peer.send({ id: clean.call.id, error: { code: -32602, message: "private host detail" } });
  assert.equal((await clean.sending).state, "refused");
  assert.equal(clean.state(), "idle");
  assert.deepEqual(clean.transcript(), []);
  assert.equal(clean.integration.delivery!.availability(clean.id).ok, true);
  assert.deepEqual(await clean.integration.delivery!.dispatch(clean.id, { id: "journal-2", text: "again" }, { mayWake: false }), {
    state: "queued",
    receipt: "journal-2",
  });
});

const texts = (f: Awaited<ReturnType<typeof setup>>) => f.transcript().map((i) => i.text);

test("an item id from an earlier turn cannot be reopened, so a later turn never rewrites an earlier answer", async (t) => {
  const f = await setup(t, "collaboration");
  await journal(f);
  const first = f.peer.say("first answer");
  f.peer.finish();
  await setImmediate();
  assert.equal((await f.integration.delivery!.dispatch(f.id, { id: "journal-2", text: "second" }, { mayWake: false })).state, "queued");
  f.peer.scenario.cancelCompletes = false;
  const sessionId = f.peer.sessionId();
  f.peer.notify("item/started", { sessionId, turnId: f.peer.turnId(), item: { itemId: first, kind: "agentMessage" } });
  f.peer.notify("item/delta", { sessionId, turnId: "018f0000-0000-7000-8000-000000000001", itemId: first, delta: " appended" });
  f.peer.completeItem(first, "agentMessage", { text: "replaced" });
  await setImmediate();
  assert.deepEqual(texts(f), ["peer text", "first answer", "second"]);
  assert.equal(f.state(), "closed");
});

test("a delta that names another turn, or arrives after its item completed, closes the session and changes nothing", async (t) => {
  const foreign = await setup(t, "collaboration");
  await journal(foreign);
  foreign.peer.scenario.cancelCompletes = false;
  const open = foreign.peer.startItem("agentMessage");
  foreign.peer.delta(open, "kept");
  foreign.peer.notify("item/delta", {
    sessionId: foreign.peer.sessionId(),
    turnId: "018f0000-0000-7000-8000-000000000001",
    itemId: open,
    delta: " foreign",
  });
  await setImmediate();
  assert.deepEqual(texts(foreign), ["peer text", "kept"]);
  assert.equal(foreign.state(), "closed");

  // A delta that names its own turn is ordinary output.
  const own = await setup(t, "collaboration");
  await journal(own);
  const item = own.peer.startItem("agentMessage");
  own.peer.notify("item/delta", { sessionId: own.peer.sessionId(), turnId: own.peer.turnId(), itemId: item, delta: "named" });
  await setImmediate();
  assert.deepEqual(texts(own), ["peer text", "named"]);
  assert.equal(own.state(), "running");

  for (const late of ["delta", "update", "completion"]) {
    const f = await setup(t, "collaboration");
    await journal(f);
    f.peer.scenario.cancelCompletes = false;
    const done = f.peer.say("committed");
    if (late === "delta") f.peer.delta(done, " late");
    else if (late === "update") f.peer.updateItem(done, "agentMessage", { text: "rewritten" });
    else f.peer.completeItem(done, "agentMessage", { text: "rewritten" });
    await setImmediate();
    assert.deepEqual(texts(f), ["peer text", "committed"], late);
    assert.equal(f.state(), "closed", late);
  }
});

test("a nested session object that names another session is foreign even beside the right session id", async (t) => {
  const f = await setup(t, "collaboration");
  await journal(f);
  f.peer.scenario.cancelCompletes = false;
  const sessionId = f.peer.sessionId();
  const session = { sessionId, modelId: model, workspaceRoot: f.workspace };
  f.peer.notify("usage/changed", { sessionId, session });
  await setImmediate();
  assert.equal(f.state(), "running");
  f.peer.notify("usage/changed", { sessionId, session: "not an object" });
  await setImmediate();
  assert.equal(f.state(), "closed");

  const other = await setup(t, "collaboration");
  await journal(other);
  other.peer.scenario.cancelCompletes = false;
  other.peer.notify("usage/changed", {
    sessionId: other.peer.sessionId(),
    session: { sessionId: "018f0000-0000-7000-8000-000000000009", modelId: model, workspaceRoot: other.workspace },
  });
  await setImmediate();
  assert.equal(other.state(), "closed");
});

test("a second Stop after the host refused the cancellation returns that refusal and leaves nothing pending", async (t) => {
  const f = await setup(t, "collaboration");
  await journal(f);
  f.peer.scenario.refuse = "turn/cancel";
  const first = await f.integration.interrupt!.request(f.id);
  assert.ok("id" in first);
  await setImmediate();
  assert.equal(f.integration.interrupt!.status(f.id, first.id)?.state, "refused");
  f.peer.scenario.refuse = undefined;
  const second = await f.integration.interrupt!.request(f.id);
  assert.ok("id" in second);
  await setImmediate();
  // One cancellation per turn. The repeat is settled at once and sends nothing.
  assert.equal(f.count("turn/cancel"), 1);
  assert.deepEqual(f.integration.interrupt!.status(f.id, second.id), { state: "refused", reason: "Muse Code refused the cancellation." });
  assert.equal(f.state(), "running");
  // The turn can still end on its own, and the next turn can be stopped.
  f.peer.finish();
  await setImmediate();
  assert.equal(f.state(), "idle");
  assert.equal((await f.integration.delivery!.dispatch(f.id, { id: "journal-2", text: "second" }, { mayWake: false })).state, "queued");
  const third = await f.integration.interrupt!.request(f.id);
  assert.ok("id" in third);
  await setImmediate();
  assert.equal(f.count("turn/cancel"), 2);
  assert.equal(f.integration.interrupt!.status(f.id, third.id)?.state, "stopped");
});

test("an item id that still has a displayed answer is never forgotten, however many items later turns open", async (t) => {
  const f = await setup(t, "collaboration", { turnTimeoutMs: 600_000 });
  await journal(f);
  const first = f.peer.say("first answer");
  f.peer.finish();
  await setImmediate();
  const next = async (id: string) => assert.equal((await f.integration.delivery!.dispatch(f.id, { id, text: "more" }, { mayWake: false })).state, "queued");
  // Sixteen turns of sixty-four hidden items overflow the recent item ids.
  for (let turn = 0; turn < 16; turn++) {
    await next("fill-" + turn);
    for (let i = 0; i < 64; i++) f.peer.completeItem(f.peer.startItem("reasoning"), "reasoning");
    f.peer.finish();
    await setImmediate();
    assert.equal(f.state(), "idle");
  }
  await next("reuse");
  f.peer.scenario.cancelCompletes = false;
  f.peer.notify("item/started", { sessionId: f.peer.sessionId(), turnId: f.peer.turnId(), item: { itemId: first, kind: "agentMessage" } });
  f.peer.completeItem(first, "agentMessage", { text: "replaced" });
  await setImmediate();
  assert.equal(f.state(), "closed");
  assert.equal(texts(f).includes("first answer"), true);
  assert.equal(texts(f).includes("replaced"), false);
});

test("an item or delta that arrives before the host named the turn is bound to nothing and closes the session", async (t) => {
  for (const turnId of [undefined, "018f0000-0000-7000-8000-000000000001"]) {
    const f = await stalled(t, "collaboration", journal);
    const itemId = "unbound-item";
    f.peer.notify("item/started", { sessionId: f.sessionId, ...(turnId && { turnId }), item: { itemId, kind: "agentMessage" } });
    f.peer.delta(itemId, "unbound text");
    await setImmediate();
    assert.equal(f.state(), "closed");
    assert.deepEqual(texts(f), ["peer text"]);
    f.acknowledge();
    assert.equal((await f.sending).state, "uncertain");
    assert.equal(observed(f), "unknown");
  }
});

const afterEdit: Record<string, (f: Coding, item: string, status: string) => unknown> = {
  "further progress": (f, item) => f.peer.updateItem(item, "toolCall", { status: "inProgress" }),
  "a second completion": (f, item, status) => f.peer.completeItem(item, "toolCall", { status }),
  "the same id reopened as an agent message": (f, item) => {
    f.peer.notify("item/started", { sessionId: f.peer.sessionId(), turnId: f.peer.turnId(), item: { itemId: item, kind: "agentMessage" } });
    f.peer.delta(item, "text under an edit id");
  },
  "the same id continued as an agent message": (f, item) => f.peer.completeItem(item, "agentMessage", { text: "text under an edit id" }),
  "the same id announced again in the next turn": async (f, item) => {
    f.peer.finish();
    await setImmediate();
    assert.ok("id" in (await f.integration.replies!.send(f.id, "Change beta to delta in notes.txt")));
    f.peer.notify("item/started", {
      sessionId: f.peer.sessionId(),
      turnId: f.peer.turnId(),
      item: { itemId: item, kind: "toolCall", ...editCall({ path: f.file, oldText: "beta", newText: "delta" }) },
    });
  },
};
for (const [name, act] of Object.entries(afterEdit)) {
  for (const decision of ["allow", "deny"] as const) {
    test("a committed edit id accepts nothing more: " + name + " after " + decision, async (t) => {
      const f = await coding(t);
      const item = f.announce();
      f.ask(item);
      await setImmediate();
      assert.equal(f.requests.decide(f.requests.list()[0].id, { kind: decision }), undefined);
      await setImmediate();
      const status = decision === "allow" ? "completed" : "rejected";
      if (decision === "allow") writeFileSync(f.file, "gamma beta\n");
      f.peer.completeItem(item, "toolCall", editCall(f.edit, { status }));
      await setImmediate();
      assert.equal(f.state(), "running");
      await act(f, item, status);
      await f.closedFor(/native/i);
      assert.doesNotMatch(JSON.stringify(f.transcript()), /text under an edit id/);
    });
  }
}

for (const mode of ["owner", "collaboration", "coding"] as const) {
  test("an approval request the session cannot support closes it even before the acknowledgement: " + mode, async (t) => {
    const f = await stalled(t, mode, (s) => (mode === "collaboration" ? journal(s) : s.integration.replies!.send(s.id, "peer text")));
    const file = join(f.workspace, "notes.txt");
    writeFileSync(file, "alpha beta\n");
    f.started();
    // The edit was never announced as an item.
    f.peer.approval({
      turnId: f.turnId,
      ...editApproval({ path: file, oldText: "alpha", newText: "gamma" }, "notes.txt"),
      itemId: "never-announced",
    });
    await setImmediate();
    assert.equal(f.state(), "closed");
    f.peer.finish("completed", f.turnId);
    f.acknowledge();
    const result = await f.sending;
    assert.equal("state" in result ? result.state : "error" in result ? "uncertain" : "queued", "uncertain");
    if (mode === "collaboration") assert.equal(observed(f), "unknown");
    assert.equal(f.requests.list().length, 0);
    assert.equal(f.count("approval/decide"), 0);
    assert.equal(f.count("turn/start"), 1);
  });
}

test("a held approval request is checked when it arrives and again at the acknowledgement", async (t) => {
  const open = async () => {
    const f = await stalled(t, "coding", (s) => s.integration.replies!.send(s.id, "Change alpha to gamma in notes.txt"));
    const file = join(f.workspace, "notes.txt");
    writeFileSync(file, "alpha beta\n");
    const edit = { path: file, oldText: "alpha", newText: "gamma" };
    f.started();
    const itemId = f.peer.startItem("toolCall", editCall(edit), f.turnId);
    const ask = (extra: object = {}, subject: object = {}) =>
      f.peer.approval({
        turnId: f.turnId,
        ...editApproval(edit, "notes.txt"),
        itemId,
        subject: { ...editApproval(edit, "notes.txt").subject, ...subject },
        ...extra,
      });
    return { ...f, file, ask };
  };
  // A request whose shape does not fit is refused at once, not at the acknowledgement.
  for (const [extra, subject] of [
    [{ rawArgs: "{}" }, {}],
    [{ availableChoices: [MENU[0]] }, {}],
    [{ currentRequirementId: { approvalId: "approval-1", sourceIndex: 1 } }, {}],
    [{ turnId: "018f0000-0000-7000-8000-000000000001" }, {}],
    [{ sessionId: "other" }, {}],
  ]) {
    const f = await open();
    f.ask(extra, subject);
    await setImmediate();
    assert.equal(f.state(), "closed", JSON.stringify([extra, subject]));
    f.acknowledge();
    assert.ok("error" in (await f.sending));
    assert.equal(f.requests.list().length, 0);
  }
  // A request that fit when it arrived is checked again before the card exists.
  const stale = await open();
  stale.ask();
  await setImmediate();
  assert.equal(stale.state(), "running");
  writeFileSync(stale.file, "alpha beta and more\n");
  stale.acknowledge();
  await stale.sending;
  await setImmediate();
  assert.equal(stale.state(), "closed");
  assert.equal(stale.requests.list().length, 0);
  assert.equal(stale.count("approval/decide"), 0);
});

// The same frames either arrive in one write or one event-loop turn apart. The verdict must not differ.
async function emit(f: Awaited<ReturnType<typeof setup>>, packed: boolean, frames: (() => void)[]) {
  if (packed)
    f.peer.pack(() => {
      for (const frame of frames) frame();
    });
  else
    for (const frame of frames) {
      frame();
      await setImmediate();
    }
  await setImmediate();
}
// A coding turn whose acknowledgement is still outstanding, with the host's own started notice already in.
async function unconfirmed(t: TestContext, notice = true) {
  const f = await stalled(t, "coding", (s) => s.integration.replies!.send(s.id, "Change alpha to gamma in notes.txt"));
  const file = join(f.workspace, "notes.txt");
  writeFileSync(file, "alpha beta\n");
  const edit = { path: file, oldText: "alpha", newText: "gamma" };
  if (notice) f.started();
  await setImmediate();
  const announce = (itemId: string) =>
    f.peer.notify("item/started", { sessionId: f.sessionId, turnId: f.turnId, item: { itemId, kind: "toolCall", ...editCall(edit) } });
  const ask = (itemId: string) =>
    f.peer.approval({
      turnId: f.turnId,
      ...editApproval(edit, "notes.txt"),
      itemId,
    });
  return { ...f, file, announce, ask };
}

for (const packed of [true, false]) {
  const how = packed ? "in one write" : "one frame at a time";

  test("an approval request that precedes its edit's announcement closes the session, " + how, async (t) => {
    const early = await unconfirmed(t);
    await emit(early, packed, [() => early.ask("edit-1"), () => early.announce("edit-1")]);
    assert.equal(early.state(), "closed");
    early.acknowledge();
    assert.ok("error" in (await early.sending));
    await setImmediate();
    assert.equal(early.requests.list().length, 0);
    assert.equal(early.count("approval/decide"), 0);

    const f = await coding(t);
    await emit(f, packed, [
      () => f.ask("edit-1"),
      () =>
        f.peer.notify("item/started", {
          sessionId: f.peer.sessionId(),
          turnId: f.peer.turnId(),
          item: { itemId: "edit-1", kind: "toolCall", ...editCall(f.edit) },
        }),
    ]);
    await f.closedFor(/unqualified tool request/);
    assert.equal(f.count("approval/decide"), 0);
  });

  test("an announced edit, its request and the end of the turn leave the session usable with no card, " + how, async (t) => {
    const f = await coding(t);
    let item = "";
    await emit(f, packed, [
      () => {
        item = f.announce();
      },
      () => f.ask(item),
      () => f.peer.finish(),
    ]);
    assert.equal(f.state(), "idle");
    assert.equal(f.requests.list().length, 0);
    assert.equal(f.count("approval/decide"), 0);
    assert.equal(readFileSync(f.file, "utf8"), "alpha beta\n");
    assert.ok("id" in (await f.integration.replies!.send(f.id, "again")));
  });

  test("a held request is withdrawn when its turn ends before the acknowledgement, and the exact acknowledgement is still required, " + how, async (t) => {
    const f = await unconfirmed(t);
    await emit(f, packed, [() => f.announce("edit-1"), () => f.ask("edit-1"), () => f.peer.finish("completed", f.turnId)]);
    // The turn keeps its slot until the acknowledgement. Nothing was presented or decided.
    assert.equal(f.state(), "running");
    assert.equal(f.requests.list().length, 0);
    f.acknowledge();
    assert.ok("id" in (await f.sending));
    await setImmediate();
    assert.equal(f.state(), "idle");
    assert.equal(f.requests.list().length, 0);
    assert.equal(f.count("approval/decide"), 0);

    const contradicted = await unconfirmed(t);
    await emit(contradicted, packed, [
      () => contradicted.announce("edit-1"),
      () => contradicted.ask("edit-1"),
      () => contradicted.peer.finish("completed", contradicted.turnId),
    ]);
    contradicted.acknowledge(contradiction);
    assert.ok("error" in (await contradicted.sending));
    assert.equal(contradicted.state(), "closed");

    // A target that changed while the request was held is unapproved activity.
    const changedDisk = await unconfirmed(t);
    await emit(changedDisk, packed, [() => changedDisk.announce("edit-1"), () => changedDisk.ask("edit-1")]);
    assert.equal(changedDisk.state(), "running");
    writeFileSync(changedDisk.file, "gamma beta\n");
    changedDisk.peer.finish("completed", changedDisk.turnId);
    await setImmediate();
    assert.equal(changedDisk.state(), "closed");
    changedDisk.acknowledge();
    assert.ok("error" in (await changedDisk.sending));
    assert.equal(changedDisk.requests.list().length, 0);
    assert.equal(changedDisk.count("approval/decide"), 0);
  });

  test("a held request becomes one card at the exact acknowledgement, " + how, async (t) => {
    const f = await unconfirmed(t);
    await emit(f, packed, [() => f.announce("edit-1"), () => f.ask("edit-1")]);
    assert.equal(f.state(), "running");
    assert.equal(f.requests.list().length, 0);
    f.acknowledge();
    assert.ok("id" in (await f.sending));
    assert.equal(f.state(), "waiting");
    assert.equal(f.requests.list().length, 1);
    assert.equal(f.requests.decide(f.requests.list()[0].id, { kind: "allow" }), undefined);
    await setImmediate();
    assert.deepEqual(
      f.peer.decisions.map((d) => d.choiceId),
      ["once"],
    );

    // A second request for the reserved edit closes, whether or not the first was presented.
    const twice = await unconfirmed(t);
    await emit(twice, packed, [() => twice.announce("edit-1"), () => twice.ask("edit-1"), () => twice.ask("edit-1")]);
    assert.equal(twice.state(), "closed");
  });

  test("nothing after a request the session refused is interpreted, " + how, async (t) => {
    const f = await setup(t, "collaboration");
    await journal(f);
    f.peer.scenario.cancelCompletes = false;
    await emit(f, packed, [
      () => f.peer.request("userInput/request", { sessionId: f.peer.sessionId() }),
      () => f.peer.say("late answer"),
      () => f.peer.finish(),
    ]);
    assert.equal(f.state(), "closed");
    assert.deepEqual(texts(f), ["peer text"]);
    assert.equal(f.peer.answers[0].error.code, -32601);
  });
}

// Sixteen turns of sixty-four completed hidden items: more ids than the session once remembered.
async function manyItems(f: Awaited<ReturnType<typeof setup>>, turns = 16) {
  for (let turn = 0; turn < turns; turn++) {
    assert.ok("id" in (await f.integration.replies!.send(f.id, "more")), "turn " + turn);
    for (let i = 0; i < 64; i++) f.peer.completeItem(f.peer.startItem("reasoning"), "reasoning");
    f.peer.finish();
    await setImmediate();
    assert.equal(f.state(), "idle");
  }
  assert.ok("id" in (await f.integration.replies!.send(f.id, "reuse")));
}

for (const reuse of ["as an agent message", "as a new pending edit"]) {
  test("a declined edit id is never forgotten and cannot return " + reuse, async (t) => {
    const f = await coding(t);
    const item = f.announce();
    f.ask(item);
    await setImmediate();
    assert.equal(f.requests.decide(f.requests.list()[0].id, { kind: "deny" }), undefined);
    await setImmediate();
    f.peer.completeItem(item, "toolCall", { status: "rejected" });
    f.peer.finish();
    await setImmediate();
    await manyItems(f);
    const sessionId = f.peer.sessionId();
    if (reuse === "as an agent message") {
      f.peer.notify("item/started", { sessionId, turnId: f.peer.turnId(), item: { itemId: item, kind: "agentMessage" } });
      f.peer.notify("item/delta", { sessionId, itemId: item, delta: "text under a declined edit id" });
    } else {
      f.peer.notify("item/started", { sessionId, turnId: f.peer.turnId(), item: { itemId: item, kind: "toolCall", ...editCall(f.edit) } });
      f.ask(item, { approvalId: "approval-2", currentRequirementId: { approvalId: "approval-2", sourceIndex: 0 } });
    }
    await f.closedFor(/native/i);
    assert.doesNotMatch(JSON.stringify(f.transcript()), /declined edit id/);
    assert.equal(f.count("approval/decide"), 1);
  });
}

test("a hidden item id is never forgotten and cannot return as visible text", async (t) => {
  const f = await setup(t, "collaboration", { turnTimeoutMs: 600_000 });
  await journal(f);
  const hidden = f.peer.startItem("reasoning");
  f.peer.completeItem(hidden, "reasoning");
  f.peer.finish();
  await setImmediate();
  await manyItems(f);
  f.peer.scenario.cancelCompletes = false;
  const sessionId = f.peer.sessionId();
  f.peer.notify("item/started", { sessionId, turnId: f.peer.turnId(), item: { itemId: hidden, kind: "agentMessage" } });
  f.peer.notify("item/delta", { sessionId, itemId: hidden, delta: "text under a hidden id" });
  await setImmediate();
  assert.equal(f.state(), "closed");
  assert.doesNotMatch(JSON.stringify(f.transcript()), /hidden id/);
});

test("the session closes at its item id capacity instead of forgetting an id", async (t) => {
  const f = await setup(t, "collaboration", { turnTimeoutMs: 600_000 });
  // 4,096 ids: sixty-four turns at the per-turn maximum of sixty-four items.
  await manyItems(f, 64);
  f.peer.scenario.cancelCompletes = false;
  assert.equal(f.state(), "running");
  f.peer.startItem("agentMessage");
  await setImmediate();
  const row = f.integration.workbench!.list!(1, f.id)[0];
  assert.equal(row.state, "closed");
  assert.match((f.integration.workbench!.footer!(row) as { title: string }).title, /item limit/);
  assert.ok("error" in (await f.integration.replies!.send(f.id, "later")));
});

// A response takes effect where its frame stands among the others, not when its promise resumes.
for (const packed of [true, false]) {
  const how = packed ? "in one write" : "one frame at a time";

  test("an acknowledgement, the edit and its request need no started notice and give one card, " + how, async (t) => {
    const f = await unconfirmed(t, false);
    await emit(f, packed, [() => f.acknowledge(), () => f.announce("edit-1"), () => f.ask("edit-1")]);
    assert.ok("id" in (await f.sending));
    assert.equal(f.state(), "waiting");
    assert.equal(f.requests.list().length, 1);
    assert.equal(f.requests.decide(f.requests.list()[0].id, { kind: "allow" }), undefined);
    await setImmediate();
    assert.deepEqual(
      f.peer.decisions.map((d) => d.choiceId),
      ["once"],
    );
  });

  test("an item before both the acknowledgement and the started notice still closes the session, " + how, async (t) => {
    const f = await unconfirmed(t, false);
    await emit(f, packed, [() => f.announce("edit-1"), () => f.acknowledge(), () => f.ask("edit-1")]);
    assert.ok("error" in (await f.sending));
    assert.equal(f.state(), "closed");
    assert.equal(f.requests.list().length, 0);
    assert.equal(f.count("approval/decide"), 0);
  });

  test("a refused turn followed by a started notice is a refusal and then a closed session, " + how, async (t) => {
    const f = await stalled(t, "collaboration", journal);
    await emit(f, packed, [() => f.peer.send({ id: f.call.id, error: { code: -32602, message: "private host detail" } }), () => f.started()]);
    assert.equal((await f.sending).state, "refused");
    assert.equal(f.state(), "closed");
    assert.equal(observed(f), "unknown");
    assert.deepEqual(texts(f), []);
  });

  test("nothing after an unconfirmed decision is interpreted, " + how, async (t) => {
    const f = await coding(t);
    const item = f.announce();
    f.ask(item);
    await setImmediate();
    f.peer.scenario.stall = "approval/decide";
    assert.equal(f.requests.decide(f.requests.list()[0].id, { kind: "allow" }), undefined);
    await setImmediate();
    const decide = f.peer.calls.at(-1)!;
    assert.equal(decide.method, "approval/decide");
    await emit(f, packed, [
      () => f.peer.send({ id: decide.id, result: { commandId: decide.params.commandId, status: "rejected", approvalId: "approval-1" } }),
      () => f.peer.completeItem(item, "toolCall", editCall(f.edit, { status: "completed" })),
      () => f.peer.say("Changed alpha to gamma."),
      () => f.peer.finish(),
    ]);
    await f.closedFor(/not confirmed/);
    assert.deepEqual(
      f.transcript().map((i) => i.role),
      ["user"],
    );
  });

  test("a refused cancellation followed by a cancelled turn reports the refusal, " + how, async (t) => {
    const f = await setup(t, "collaboration");
    await journal(f);
    f.peer.scenario.stall = "turn/cancel";
    const stop = await f.integration.interrupt!.request(f.id);
    assert.ok("id" in stop);
    await setImmediate();
    const cancel = f.peer.calls.at(-1)!;
    assert.equal(cancel.method, "turn/cancel");
    await emit(f, packed, [() => f.peer.send({ id: cancel.id, error: { code: -32602, message: "private host detail" } }), () => f.peer.finish("cancelled")]);
    assert.deepEqual(f.integration.interrupt!.status(f.id, stop.id), { state: "refused", reason: "Muse Code refused the cancellation." });
    assert.equal(f.state(), "idle");
  });
}
