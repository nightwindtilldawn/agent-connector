import "./empty-homes.ts";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { test, type TestContext } from "node:test";
import { setImmediate, setTimeout as delay } from "node:timers/promises";
import { Billing, type IncludedOperation } from "../src/billing.ts";
import { openDb } from "../src/db.ts";
import { Engine } from "../src/engine.ts";
import { profileQuery } from "../src/execution-profile.ts";
import { coreCapabilities, optionalCapabilities } from "../src/execution-profile-types.ts";
import { AgentAccess } from "../src/messaging/access.ts";
import { AgentTools } from "../src/messaging/agent-tools.ts";
import { AuditLog } from "../src/messaging/audit.ts";
import { BindLimiter, Grants } from "../src/messaging/grants.ts";
import { Messenger } from "../src/messaging/messenger.ts";
import { Projects } from "../src/messaging/projects.ts";
import { Integrations } from "../src/messaging/integration.ts";
import { scriptedMuseSession } from "../src/messaging/integrations/muse-session.ts";
import { museAdapter, museDestination, MUSE_TURN_LIMIT_MS, scriptedMusePipes, scriptedMuseSessionLauncher } from "../src/muse-native-session.ts";
import type { NativeEvidence } from "../src/native-session.ts";
import { Registry } from "../src/registry/registry.ts";
import { Requests } from "../src/requests.ts";
import { startServer } from "../src/server.ts";
import { LaunchSlot } from "../src/session-launcher.ts";
import { musePeer, type MusePeer } from "./fixtures/muse-peer.ts";
import { freePort, WORKBENCH_INSTANCE, WORKBENCH_KEY, wb } from "./workbench-client.ts";

const optional = { collaboration: false, gracefulRecovery: false, crashRecovery: false };
const model = "muse-test-1";
const v7 = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const delegated = { mode: "provider", monthlyCents: 0, taskCents: 0, stopPercent: 80, sources: [] };

// Synthetic identity, in-memory ledger and an in-memory scripted host. No
// client, account, credential, history or network is involved.
function setup(t: TestContext) {
  const workspace = realpathSync.native(mkdtempSync(join(tmpdir(), "ac-muse-")));
  const credential = "synthetic-" + randomUUID();
  const profile = join(workspace, "synthetic-signin");
  writeFileSync(profile, credential, { flag: "wx" });
  const identity = {
    workspace,
    model,
    account: "example",
    tenant: "personal",
    signIn: randomUUID(),
    installationIdentity: "synthetic-host",
    build: "synthetic-binary",
    configuration: "text only",
    destination: museDestination,
  };
  const db = openDb(":memory:");
  const registry = new Registry(db);
  const billing = new Billing(db);
  const integrations = new Integrations({ billing });
  const evidence: Partial<NativeEvidence> = {};
  const hooks = { stops: 0, stopFails: false, read: undefined as (() => void) | undefined };
  /** Applied to each new scripted host before it sees a frame. */
  const host: Partial<MusePeer["scenario"]> = {};
  let peer = musePeer();
  let attached = 0;
  let key: IncludedOperation;
  const { launcher, descriptor } = scriptedMuseSessionLauncher(
    { identity, integrations, registry, db, slot: new LaunchSlot(), changed() {} },
    {
      transport: "scripted",
      read() {
        hooks.read?.();
        if (readFileSync(profile, "utf8") !== credential) return;
        return { ...identity, at: Date.now(), expires: Date.now() + 5000, authentication: "native", alternateCredentials: false, ...evidence };
      },
      authenticated: (op, id) => op === key && id === peer.sessionId() && readFileSync(profile, "utf8") === credential,
      attach(op, requests, responses) {
        key = op;
        if (attached++) peer = musePeer();
        Object.assign(peer.scenario, host);
        requests.pipe(peer.input);
        peer.output.pipe(responses);
      },
      async stop() {
        hooks.stops++;
        if (hooks.stopFails) throw Error(credential);
      },
    },
  );
  t.after(async () => {
    hooks.stopFails = false;
    await launcher.shutdown();
    db.close();
    rmSync(workspace, { recursive: true, force: true });
  });
  const qualify = (withBilling = true, target = descriptor) => {
    for (const capability of [...coreCapabilities, ...optionalCapabilities, ...(withBilling ? ["billing" as const] : [])])
      registry.observe({ ...profileQuery(target, capability), value: true, source: { kind: "qualification", id: "test" } });
  };
  const revision = () => launcher.view(true).profile!.revision!;
  const consent = () => launcher.decide({ revision: revision(), accept: true, options: optional });
  const open = () => launcher.open(workspace, revision());
  const targets = [{ id: launcher.info.id, billing: launcher.billing }];
  const edit = (enable = true, provider = "muse", list = targets) =>
    billing.change(
      { kind: "user" },
      { provider, revision: billing.view(list).revision, ...(enable ? { rule: delegated, acceptProviderBilling: true } : { rule: null }) },
      list,
    );
  const start = async () => {
    qualify();
    await consent();
    await open();
    const route = integrations.get("muse-managed")!;
    const id = route.workbench!.list!(1)[0].sessionId;
    const transcript = () => route.workbench!.conversation!(id, 20)!.map((i) => i.text);
    const state = () => route.workbench!.list!(1, id)[0]?.state;
    return { route, id, transcript, state, send: (text = "owner text") => route.replies!.send(id, text) };
  };
  const count = (method: string) => peer.methods.filter((m) => m === method).length;
  return {
    db,
    workspace,
    identity,
    registry,
    billing,
    integrations,
    launcher,
    descriptor,
    evidence,
    hooks,
    host,
    targets,
    credential,
    peer: () => peer,
    qualify,
    revision,
    consent,
    open,
    edit,
    start,
    count,
    signOut: () => writeFileSync(profile, randomUUID()),
    pending: () => billing.view([{ id: "muse" }]).providers[0].pending,
  };
}

test("a scripted owner session is created, takes owner text, streams a correlated reply, cancels and closes", async (t) => {
  const f = setup(t);
  assert.equal(f.edit(), undefined);
  const { route, id, send, transcript, state } = await f.start();
  const peer = f.peer();
  assert.deepEqual(peer.methods, ["initialize", "initialized", "account/read", "session/start"]);
  const opened = peer.calls[3].params;
  assert.deepEqual(Object.keys(opened).sort(), ["commandId", "modelId", "sessionId", "workspaceRoot"]);
  assert.match(opened.sessionId, v7);
  assert.match(opened.commandId, v7);
  assert.notEqual(opened.sessionId, opened.commandId);
  assert.deepEqual([opened.workspaceRoot, opened.modelId], [f.workspace, model]);
  // The Workbench key never exposes the native session id.
  assert.notEqual(id, opened.sessionId);
  assert.equal(route.name, "Muse Code (scripted native check)");
  assert.equal(route.workbench?.desktopOnly, true);
  assert.deepEqual(route.billing, f.launcher.billing);
  assert.deepEqual([route.billing?.provider, route.billing?.providerManaged, route.billing?.ownerLaunch], ["muse", true, true]);
  assert.equal(route.billing?.verify, undefined);
  for (const k of ["delivery", "sessions", "tools", "identity", "projectTrust"]) assert.equal(Reflect.get(route, k), undefined);
  assert.equal(f.launcher.view(true).recovery, undefined);
  assert.equal(state(), "idle");
  assert.equal(route.workbench!.footer!(route.workbench!.list!(1)[0])?.kind, "composer");

  assert.ok("error" in (await route.replies!.send("wrong", "text")));
  for (const text of ["/command", "@file", "!shell", "  ", "nul\0byte", "x".repeat(32001)]) assert.ok("error" in (await send(text)), text);
  const sent = await Promise.all([send("hello owner"), send("concurrent")]);
  assert.equal(sent.filter((s) => "id" in s).length, 1);
  assert.deepEqual(peer.prompts, ["hello owner"]);
  const turn = peer.calls.at(-1)!.params;
  assert.match(turn.commandId, v7);
  assert.equal(turn.sessionId, opened.sessionId);
  assert.equal(state(), "running");
  assert.ok(route.interrupt!.availability(id).ok);

  const hidden = peer.startItem("reasoning");
  peer.delta(hidden, "private reasoning");
  peer.completeItem(hidden, "reasoning", { text: "private reasoning" });
  const echo = peer.startItem("userMessage", { text: "hello owner" });
  peer.completeItem(echo, "userMessage", { text: "hello owner" });
  const answer = peer.startItem("agentMessage");
  peer.delta(answer, "first ");
  assert.deepEqual(transcript(), ["hello owner", "first "]);
  peer.delta(answer, "summary", "summary.0");
  peer.delta(answer, "second");
  assert.deepEqual(transcript(), ["hello owner", "first second"]);
  // The committed text is authoritative over the streamed preview.
  peer.completeItem(answer, "agentMessage", { text: "first second." });
  peer.notify("usage/changed", { sessionId: peer.sessionId() });
  peer.finish();
  await setImmediate();
  assert.deepEqual(transcript(), ["hello owner", "first second."]);
  assert.equal(state(), "idle");
  assert.equal(route.interrupt!.availability(id).ok, false);
  assert.ok("error" in (await route.interrupt!.request(id)));

  const second = await send("second message");
  assert.ok("id" in second);
  assert.equal(route.replies!.status(id, second.id)?.state, "started");
  peer.say("partial");
  // The acknowledgement alone is not terminal evidence.
  peer.scenario.cancelCompletes = false;
  const stopping = await route.interrupt!.request(id);
  assert.ok("id" in stopping);
  await setImmediate();
  assert.deepEqual(await route.interrupt!.request(id), stopping);
  assert.equal(route.interrupt!.status(id, stopping.id)?.state, "waiting");
  assert.equal(route.interrupt!.status(id, "other"), undefined);
  assert.equal(state(), "running");
  peer.finish("cancelled");
  await setImmediate();
  assert.equal(route.interrupt!.status(id, stopping.id)?.state, "stopped");
  assert.equal(f.count("turn/cancel"), 1);
  const cancel = peer.calls.find((c) => c.method === "turn/cancel")!.params;
  assert.match(cancel.commandId, v7);
  assert.deepEqual([cancel.sessionId, cancel.turnId], [opened.sessionId, peer.turnId()]);
  assert.equal(state(), "idle");
  assert.deepEqual(transcript(), ["hello owner", "first second.", "second message", "partial"]);

  await f.launcher.close();
  assert.equal(f.integrations.get("muse-managed"), undefined);
  assert.equal(f.hooks.stops, 1);
  assert.equal(f.pending(), 0);
  assert.equal(f.db.prepare("SELECT count(*) n FROM billing_tasks").get()!.n, 0);
  assert.deepEqual(peer.prompts, ["hello owner", "second message"]);
  assert.deepEqual(
    peer.methods.filter((m) => m !== "initialized"),
    ["initialize", "account/read", "session/start", "turn/start", "turn/start", "turn/cancel"],
  );
  const events = new AuditLog(f.db).recent();
  assert.ok(events.some((e) => e.action === "billing-start" && e.subject === "muse" && e.outcome === "admitted" && e.reason?.includes("provider-controlled")));
  assert.ok(events.some((e) => e.action === "billing-reply" && e.subject === "muse" && e.reason?.includes("charges may apply")));
  const audit = JSON.stringify(events);
  for (const value of [f.credential, "hello owner", "first second", "private reasoning", f.identity.signIn, opened.sessionId])
    assert.equal(audit.includes(value), false);
  assert.equal(f.launcher.view(true).profile?.consented, false);
  await assert.rejects(f.open(), /Review/);
});

test("the desktop API opens, replies to, stops and closes the scripted session with separate billing and execution decisions", async (t) => {
  const f = setup(t);
  const projects = new Projects(f.db),
    access = new AgentAccess(f.db);
  const port = await freePort();
  const server = startServer({
    db: f.db,
    engine: new Engine(f.db, []),
    requests: new Requests(),
    webDir: f.workspace,
    dataDir: f.workspace,
    integrations: f.integrations,
    launchers: [f.launcher],
    workbenchKey: WORKBENCH_KEY,
    instance: WORKBENCH_INSTANCE,
    port,
    messaging: {
      agentKey: () => "a".repeat(48),
      tools: new AgentTools(),
      projects,
      access,
      grants: new Grants(),
      bindLimiter: new BindLimiter(),
      messenger: new Messenger(f.db, f.integrations, { projects, access }),
    },
  });
  await once(server, "listening");
  const origin = "http://127.0.0.1:" + port;
  const call = (path: string, body?: object) =>
    fetch(origin + path, wb({ headers: { origin, "content-type": "application/json" }, ...(body && { method: "POST", body: JSON.stringify(body) }) }));
  try {
    const policy = "/api/v1/billing",
      launch = "/api/v1/workbench/launchers",
      id = f.launcher.info.id;
    const view = await (await call(policy)).json();
    assert.equal(view.rule.mode, "subscription");
    assert.deepEqual(
      view.providers.map((p: { id: string; providerManaged: boolean; override: unknown }) => [p.id, p.providerManaged, p.override]),
      [["muse", true, null]],
    );
    assert.match(view.providers[0].notes.join(" "), /charge.*overage/i);
    assert.deepEqual(f.integrations.all(), []);
    const change = { provider: "muse", rule: delegated, revision: view.revision };
    assert.equal((await call(policy, change)).status, 409);
    const open = () => call(launch, { id, action: "open", workspace: f.workspace, revision: f.revision() });
    f.qualify();
    assert.equal((await call(launch + "/profile", { id, decision: { accept: true, revision: f.revision(), options: optional } })).status, 200);
    // Trust alone never opens the session.
    assert.equal((await open()).status, 409);
    assert.deepEqual(f.peer().methods, []);
    assert.equal((await call(launch + "/profile", { id, decision: { accept: true, revision: f.revision(), options: optional } })).status, 200);
    assert.equal((await call(policy, { ...change, acceptProviderBilling: true })).status, 200);
    const response = await open();
    assert.equal(response.status, 200);
    const { key } = await response.json();
    assert.match(key, /^muse-managed:/);
    const session = "/api/sessions/" + encodeURIComponent(key);
    assert.equal((await call(session + "/reply", { text: "owner marker" })).status, 200);
    assert.deepEqual(f.peer().prompts, ["owner marker"]);
    f.peer().say("scripted ", "answer");
    const items = await (await call(session + "/conversation")).json();
    assert.deepEqual(
      (items.items ?? items).map((i: { text: string }) => i.text),
      ["owner marker", "scripted answer"],
    );
    const stop = "/api/v1/sessions/" + encodeURIComponent(key) + "/stop";
    const stopping = await (await call(stop, {})).json();
    assert.equal((await (await call(stop + "/" + stopping.id)).json()).state, "stopped");
    assert.equal((await call(launch, { id, action: "close" })).status, 200);
    assert.equal(f.count("turn/cancel"), 1);
    assert.equal(f.pending(), 0);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("Subscription Only is the default, and Subscription Only, Strict and Monitored all refuse before any frame", async (t) => {
  const f = setup(t);
  const view = f.billing.view(f.targets);
  assert.equal(view.rule.mode, "subscription");
  assert.deepEqual([view.providers[0].id, view.providers[0].providerManaged, view.providers[0].override], ["muse", true, null]);
  assert.match(f.descriptor.disclosure, /Provider Managed.*charge/);
  f.qualify();
  for (const mode of ["subscription", "strict", "monitored"]) {
    const rule = { mode, monthlyCents: 100, taskCents: 60, stopPercent: 80, sources: mode === "subscription" ? [] : ["credits"] };
    for (const provider of [null, "muse"]) {
      assert.equal(
        f.billing.change(
          { kind: "user" },
          { provider, revision: f.billing.view(f.targets).revision, rule, ...(mode === "monitored" && { acceptOvershoot: true }) },
          f.targets,
        ),
        undefined,
        mode,
      );
      assert.equal(f.billing.providerReady("muse", f.launcher.billing), false);
      await f.consent();
      await assert.rejects(f.open(), /Provider Managed/);
    }
  }
  // Acceptance must be explicit, by the desktop owner, for this provider, at the current revision.
  const change = { provider: "muse", revision: f.billing.view(f.targets).revision, rule: delegated };
  assert.ok(f.billing.change({ kind: "user" }, change, f.targets));
  assert.ok(f.billing.change({ kind: "user" }, { ...change, acceptProviderBilling: false }, f.targets));
  assert.ok(f.billing.change({ kind: "system", component: "test" }, { ...change, acceptProviderBilling: true }, f.targets));
  assert.ok(f.billing.change({ kind: "user" }, { ...change, acceptProviderBilling: true, revision: change.revision - 1 }, f.targets));
  assert.ok(f.billing.change({ kind: "user" }, { ...change, acceptProviderBilling: true, provider: "muse-managed" }, f.targets));
  await f.consent();
  await assert.rejects(f.open(), /Provider Managed/);
  assert.deepEqual(f.peer().methods, []);
  assert.equal(f.hooks.stops, 0);
  assert.equal(f.integrations.get("muse-managed"), undefined);
  // The owner launch admits only its own start and replies, never a peer delivery or a question.
  assert.equal(f.edit(), undefined);
  assert.ok(f.billing.admitQueue("muse", "delivery", f.launcher.billing!));
  assert.ok(f.billing.admitQueue("muse", "question", f.launcher.billing!));
  assert.ok(f.billing.admitQueue("muse", "start", { providerManaged: true }));
  await f.open();
});

test("an override for another provider never opens Muse, and the Muse override opens nothing else", async (t) => {
  const f = setup(t);
  const other = { provider: "grok", providerManaged: true, ownerLaunch: true } as const;
  const both = [...f.targets, { id: "grok-check", billing: other }];
  f.qualify();
  assert.equal(f.edit(true, "grok", both), undefined);
  assert.equal(f.billing.providerReady("grok", other), true);
  assert.equal(f.billing.providerReady("muse", f.launcher.billing), false);
  // A capability declared for one provider cannot be presented for another.
  assert.equal(f.billing.providerReady("grok", f.launcher.billing), false);
  assert.equal(f.billing.providerReady("muse", other), false);
  assert.ok(f.billing.admitQueue("muse", "start", f.launcher.billing!));
  await f.consent();
  await assert.rejects(f.open(), /Provider Managed/);
  assert.deepEqual(f.peer().methods, []);
  assert.equal(f.edit(false, "grok", both), undefined);
  assert.equal(f.edit(true, "muse", both), undefined);
  assert.equal(f.billing.providerReady("grok", other), false);
  assert.ok(f.billing.admitQueue("grok", "start", other));
  const { send } = await f.start();
  // Changing the other provider afterwards leaves this session alone.
  assert.equal(f.edit(true, "grok", both), undefined);
  assert.ok("id" in (await send()));
});

for (const moment of ["the first evidence read", "the handshake", "session creation", "an open session"]) {
  test("a billing revision that changes during " + moment + " refuses, even when the same choice is restored", async (t) => {
    const f = setup(t);
    assert.equal(f.edit(), undefined);
    const flip = () => {
      assert.equal(f.edit(false), undefined);
      assert.equal(f.edit(), undefined);
    };
    let flipped = false;
    const once = () => {
      if (flipped) return;
      flipped = true;
      flip();
    };
    if (moment === "the first evidence read") f.hooks.read = once;
    if (moment === "the handshake") f.host.onMethod = (method) => method === "initialize" && once();
    if (moment === "session creation") f.host.onMethod = (method) => method === "session/start" && once();
    if (moment === "an open session") {
      const { send } = await f.start();
      flip();
      assert.ok("error" in (await send()));
      assert.deepEqual(f.peer().prompts, []);
      return;
    }
    await assert.rejects(f.start(), /unconfirmed/);
    assert.equal(flipped, true);
    assert.equal(f.billing.providerReady("muse", f.launcher.billing), true);
    assert.equal(f.integrations.get("muse-managed"), undefined);
    assert.deepEqual(f.peer().prompts, []);
    if (moment === "the first evidence read") assert.deepEqual(f.peer().methods, []);
    else assert.equal(f.count("turn/start"), 0);
  });
}

for (const what of [
  "consent withdrawal",
  "account",
  "tenant",
  "model",
  "upgraded build",
  "installation",
  "stale sign-in",
  "API key",
  "unknown authentication",
  "expired evidence",
  "sign out",
  "billing qualification",
  "override removal",
  "audit loss",
]) {
  test("revoked authority fails closed before the next owner message: " + what, async (t) => {
    const f = setup(t);
    assert.equal(f.edit(), undefined);
    const { send, route, id } = await f.start();
    if (what === "consent withdrawal") await f.launcher.decide({ revision: f.revision(), accept: false });
    if (what === "account") f.evidence.account = "new";
    if (what === "tenant") f.evidence.tenant = "work";
    if (what === "model") f.evidence.model = "auto";
    if (what === "upgraded build") f.evidence.build = "newer-binary";
    if (what === "installation") f.evidence.installationIdentity = "replaced-host";
    if (what === "stale sign-in") f.evidence.at = 1;
    if (what === "API key") f.evidence.alternateCredentials = true;
    if (what === "unknown authentication") f.evidence.authentication = "unknown";
    if (what === "expired evidence") f.evidence.expires = Date.now();
    if (what === "sign out") f.signOut();
    if (what === "billing qualification")
      f.registry.observe({ ...profileQuery(f.descriptor, "billing"), value: false, source: { kind: "qualification", id: "test" } });
    if (what === "override removal") assert.equal(f.edit(false), undefined);
    if (what === "audit loss") f.db.exec("DROP TABLE audit_log");
    assert.ok("error" in (await send()));
    // Restoring the evidence does not revive the session.
    for (const key of Object.keys(f.evidence)) delete f.evidence[key as keyof NativeEvidence];
    assert.ok("error" in (await send()));
    assert.deepEqual(f.peer().prompts, []);
    // A ledger failure refuses each message. Every other loss also closes the session.
    if (what !== "audit loss") assert.notEqual(route.workbench!.list!(1, id)[0]?.state, "idle");
  });
}

test("withdrawing consent during a stream cancels once, hides late output and keeps ownership until cleanup succeeds", async (t) => {
  const f = setup(t);
  assert.equal(f.edit(), undefined);
  const { send, route, id, transcript } = await f.start();
  await send();
  const answer = f.peer().startItem("agentMessage");
  f.peer().delta(answer, "before");
  f.hooks.stopFails = true;
  f.peer().scenario.cancelCompletes = false;
  await assert.rejects(f.launcher.decide({ revision: f.revision(), accept: false }), /cleanup/);
  f.peer().delta(answer, " forbidden");
  assert.deepEqual(transcript(), ["owner text", "before"]);
  assert.equal(f.launcher.view(true).profile?.consented, false);
  assert.ok("error" in (await send()));
  assert.ok(f.integrations.get(route.id));
  assert.equal(route.workbench!.list!(1, id)[0].state, "closed");
  assert.equal(route.workbench!.footer!(route.workbench!.list!(1, id)[0])?.kind, "readonly");
  f.hooks.stopFails = false;
  await f.launcher.close();
  assert.equal(f.integrations.get(route.id), undefined);
  assert.equal(f.count("turn/cancel"), 1);
  assert.deepEqual(f.peer().prompts, ["owner text"]);
});

const handshake: Record<string, Partial<MusePeer["scenario"]>> = {
  "an unidentified schema": { fingerprint: "unknown" },
  "another session id": { session: { sessionId: "018f0000-0000-7000-8000-000000000000" } },
  "another workspace": { session: { workspaceRoot: tmpdir() } },
  "a missing workspace": { session: { workspaceRoot: null } },
  "another model": { session: { modelId: "muse-other" } },
  "a turn already running": { session: { activeTurnId: "turn" } },
  "a fork": { session: { forkedFrom: { sessionId: "source" } } },
  "unknown fork provenance": { session: { forkedFrom: undefined } },
  "a subordinate session": { session: { parentSessionId: "parent" } },
  "a subagent kind": { session: { kind: "subagent" } },
  "a refused start": { refuse: "session/start" },
};
for (const [name, patch] of Object.entries(handshake)) {
  test("the handshake is abandoned on " + name, async (t) => {
    const f = setup(t);
    assert.equal(f.edit(), undefined);
    Object.assign(f.host, patch);
    await assert.rejects(f.start(), /unconfirmed/);
    assert.equal(f.hooks.stops, 1);
    assert.equal(f.integrations.get("muse-managed"), undefined);
    assert.equal(f.count("turn/start"), 0);
    assert.equal(f.launcher.view(true).profile?.consented, false);
  });
}

// What the host's account reading could say in place of the owner-stated sign-in.
const accounts: Record<string, Partial<MusePeer["scenario"]>> = {
  "another account": { account: { state: "accountLogin", label: "someone-else", credentialRequired: true } },
  "a signed-out host": { account: { state: "loggedOut", credentialRequired: true } },
  "a stored key in effect": { account: { state: "apiKey", label: "example", credentialRequired: true } },
  "an environment key in effect": { account: { state: "envKey", label: "example", credentialRequired: true } },
  "no label": { account: { state: "accountLogin", credentialRequired: true } },
  "an endpoint that needs no credential": { account: { state: "accountLogin", label: "example", credentialRequired: false } },
  "an empty answer": { account: {} },
  "a refused reading": { refuse: "account/read" },
};
for (const [name, patch] of Object.entries(accounts)) {
  test("no session is created and the host is stopped when the account reading shows " + name, async (t) => {
    const f = setup(t);
    assert.equal(f.edit(), undefined);
    Object.assign(f.host, patch);
    await assert.rejects(f.start(), /unconfirmed/);
    assert.deepEqual(f.peer().methods, ["initialize", "initialized", "account/read"]);
    assert.equal(f.hooks.stops, 1);
    assert.equal(f.integrations.get("muse-managed"), undefined);
    assert.equal(f.launcher.view(true).profile?.consented, false);
    assert.equal(f.pending(), 0);
    // The reading is not kept: no audit record names what the host reported.
    assert.doesNotMatch(JSON.stringify(new AuditLog(f.db).recent()), /someone-else|loggedOut|apiKey|envKey/);
  });
}

for (const moment of ["idle", "during a turn"]) {
  test("an account change after the session opened stops the host, even when it reports the same account: " + moment, async (t) => {
    const f = setup(t);
    assert.equal(f.edit(), undefined);
    const { send, route, id, transcript } = await f.start();
    const peer = f.peer();
    peer.scenario.cancelCompletes = false;
    let answer: string | undefined;
    if (moment === "during a turn") {
      assert.ok("id" in (await send("first")));
      answer = peer.startItem("agentMessage");
      peer.delta(answer, "partial");
    }
    // The documented notice carries the account state and names no session.
    peer.notify("account/changed", { state: "accountLogin", label: "example", credentialRequired: true });
    await setImmediate();
    assert.notEqual(route.workbench!.list!(1, id)[0]?.state, "idle");
    assert.notEqual(route.workbench!.list!(1, id)[0]?.state, "running");
    if (answer) peer.delta(answer, " late");
    peer.say("late answer");
    for (let i = 0; i < 20 && !f.hooks.stops; i++) await setImmediate();
    assert.equal(f.hooks.stops, 1);
    assert.deepEqual(transcript() ?? [], moment === "idle" ? [] : ["first", "partial"]);
    assert.ok("error" in (await send("later")));
    assert.deepEqual(peer.prompts, moment === "idle" ? [] : ["first"]);
    assert.equal(f.count("turn/cancel"), moment === "idle" ? 0 : 1);
    assert.equal(f.launcher.view(true).profile?.consented, false);
    await f.launcher.close();
    assert.equal(f.integrations.get("muse-managed"), undefined);
    await assert.rejects(f.open(), /Review/);
  });
}

test("a matching account grants nothing by itself: every other decision is still required and still checked", async (t) => {
  // No billing override: refused before any frame, so the account is never even read.
  const unpaid = setup(t);
  unpaid.qualify();
  await unpaid.consent();
  await assert.rejects(unpaid.open(), /Provider Managed/);
  assert.deepEqual(unpaid.peer().methods, []);

  // No qualification: trust cannot be given.
  const unqualified = setup(t);
  assert.equal(unqualified.edit(), undefined);
  await assert.rejects(unqualified.consent(), /qualified/);
  await assert.rejects(unqualified.open());
  assert.deepEqual(unqualified.peer().methods, []);

  // The engine's own evidence changes while the host answers with the right account.
  for (const loss of ["sign-in generation", "sign out", "override removal"]) {
    const f = setup(t);
    assert.equal(f.edit(), undefined);
    f.host.onMethod = (method) => {
      if (method !== "account/read") return;
      if (loss === "sign-in generation") f.evidence.signIn = randomUUID();
      if (loss === "sign out") f.signOut();
      if (loss === "override removal") assert.equal(f.edit(false), undefined);
    };
    await assert.rejects(f.start(), /unconfirmed/, loss);
    assert.deepEqual(f.peer().methods, ["initialize", "initialized", "account/read"], loss);
    assert.equal(f.integrations.get("muse-managed"), undefined, loss);
  }

  // An open session with the right account still loses its authority like any other.
  const open = setup(t);
  assert.equal(open.edit(), undefined);
  const { send } = await open.start();
  assert.equal(open.edit(false), undefined);
  assert.ok("error" in (await send()));
  assert.deepEqual(open.peer().prompts, []);
});

test("an identity switch or a withdrawal during the handshake prevents the session", async (t) => {
  const switched = setup(t);
  switched.edit();
  switched.host.onMethod = (method) => {
    if (method === "initialize") switched.evidence.signIn = randomUUID();
  };
  await assert.rejects(switched.start(), /unconfirmed/);
  assert.deepEqual(switched.peer().methods, ["initialize", "initialized"]);

  const stalled = setup(t);
  stalled.edit();
  stalled.host.stall = "initialize";
  stalled.qualify();
  await stalled.consent();
  const opening = assert.rejects(stalled.open());
  await setImmediate();
  assert.deepEqual(stalled.peer().methods, ["initialize"]);
  await stalled.launcher.decide({ revision: stalled.revision(), accept: false });
  await opening;
  assert.equal(stalled.hooks.stops, 1);
  assert.equal(stalled.integrations.get("muse-managed"), undefined);
});

type Running = { peer: MusePeer; answer: string };
const surprises: Record<string, (r: Running) => void> = {
  "a shell tool item": ({ peer }) => peer.startItem("shell", { command: "dir" }),
  "a file change item": ({ peer }) => peer.startItem("fileChange", { path: "C:\\x", oldText: "a", newText: "b", status: "pending" }),
  "an approval request": ({ peer }) =>
    peer.approval({ approvalId: "a", requirementId: { approvalId: "a", sourceIndex: 0 }, choices: [{ choiceId: "y", kind: "allowOnce" }] }),
  "a user input request": ({ peer }) => peer.request("userInput/request", { sessionId: peer.sessionId() }),
  "a notification for another session": ({ peer }) => peer.notify("item/delta", { sessionId: "other", itemId: "i", delta: "x" }),
  "a notification without a session": ({ peer }) => peer.notify("item/delta", { itemId: "i", delta: "x" }),
  "an unrecognized notification": ({ peer }) => peer.notify("session/configChanged", { sessionId: peer.sessionId() }),
  "a model change": ({ peer }) => peer.notify("session/started", { session: { sessionId: peer.sessionId(), modelId: "muse-other", workspaceRoot: null } }),
  "a second turn": ({ peer }) => peer.notify("turn/started", { sessionId: peer.sessionId(), turnId: randomUUID() }),
  "an item on another turn": ({ peer }) => peer.startItem("agentMessage", {}, randomUUID()),
  "a delta for an unknown item": ({ peer }) => peer.delta(randomUUID(), "x"),
  "a delta that is not text": ({ peer, answer }) => peer.notify("item/delta", { sessionId: peer.sessionId(), itemId: answer, delta: 5 }),
  "a reopened item": ({ peer, answer }) =>
    peer.notify("item/started", { sessionId: peer.sessionId(), turnId: peer.turnId(), item: { itemId: answer, kind: "agentMessage" } }),
  "an item that changes kind": ({ peer, answer }) => peer.completeItem(answer, "reasoning", { text: "x" }),
  "a completion without text": ({ peer, answer }) => peer.completeItem(answer, "agentMessage"),
  "a completion for another turn": ({ peer }) => peer.finish("completed", randomUUID()),
  "a failed turn": ({ peer }) => peer.finish("failed"),
  "an unknown terminal state": ({ peer }) => peer.finish("paused"),
  "a malformed frame": ({ peer }) => peer.output.write("{not json}\n"),
};
for (const [name, act] of Object.entries(surprises)) {
  test("an owner text session closes on " + name, async (t) => {
    const f = setup(t);
    assert.equal(f.edit(), undefined);
    const { send, route, id, transcript } = await f.start();
    assert.ok("id" in (await send("first")));
    const peer = f.peer();
    peer.scenario.cancelCompletes = false;
    const answer = peer.startItem("agentMessage");
    peer.delta(answer, "partial");
    act({ peer, answer });
    await setImmediate();
    const row = route.workbench!.list!(1, id)[0];
    assert.equal(row.state, "closed");
    assert.equal(row.reachable, false);
    // Output after the close is never displayed, and nothing more is sent.
    peer.delta(answer, " late");
    peer.say("late answer");
    peer.finish();
    await setImmediate();
    assert.deepEqual(transcript(), ["first", "partial"]);
    assert.ok("error" in (await send("later")));
    assert.deepEqual(peer.prompts, ["first"]);
    assert.equal(f.count("approval/decide"), 0);
    assert.ok(f.count("turn/cancel") <= 1);
    if (name === "an approval request") assert.deepEqual(peer.answers, [{ jsonrpc: "2.0", id: 1, result: {} }]);
    if (name === "a user input request") assert.equal(peer.answers[0].error.code, -32601);
    await f.launcher.close();
    assert.equal(f.hooks.stops, 1);
    assert.equal(f.integrations.get(route.id), undefined);
  });
}

for (const [name, ack] of Object.entries({
  "a queued disposition": { disposition: "queued" },
  "a steered disposition": { disposition: "steered" },
  "no disposition": { disposition: undefined },
  "another command": { commandId: "018f0000-0000-7000-8000-000000000000" },
  "no turn id": { turnId: undefined },
  "a turn id that differs from the started notice": { turnId: "018f0000-0000-7000-8000-000000000001" },
})) {
  test("a turn that the host does not start exactly as submitted closes the session: " + name, async (t) => {
    const f = setup(t);
    assert.equal(f.edit(), undefined);
    f.host.startAck = ack;
    f.host.noticeFirst = name.includes("started notice");
    f.host.announceTurn = name.includes("started notice");
    const { send, route, id } = await f.start();
    assert.ok("error" in (await send("first")));
    assert.equal(route.workbench!.list!(1, id)[0].state, "closed");
    assert.ok("error" in (await send("retry")));
    assert.deepEqual(f.peer().prompts, ["first"]);
  });
}

test("the started notice and even the whole turn may precede the acknowledgement, and a typed refusal starts nothing", async (t) => {
  const early = setup(t);
  early.edit();
  early.host.noticeFirst = true;
  const first = await early.start();
  assert.ok("id" in (await first.send("ordered")));
  early.peer().say("fine");
  early.peer().finish();
  await setImmediate();
  assert.deepEqual(first.transcript(), ["ordered", "fine"]);
  assert.equal(first.state(), "idle");

  const fast = setup(t);
  fast.edit();
  fast.host.stall = "turn/start";
  const second = await fast.start();
  const sending = second.send("fast");
  await setImmediate();
  const peer = fast.peer();
  const call = peer.calls.at(-1)!;
  const turnId = call.params.commandId;
  peer.notify("turn/started", { sessionId: peer.sessionId(), turnId });
  const item = peer.startItem("agentMessage", {}, turnId);
  peer.notify("item/completed", { sessionId: peer.sessionId(), turnId, item: { itemId: item, kind: "agentMessage", text: "done" } });
  peer.finish("completed", turnId);
  peer.send({ id: call.id, result: { commandId: turnId, turnId, disposition: "started" } });
  assert.ok("id" in (await sending));
  assert.deepEqual(second.transcript(), ["fast", "done"]);
  assert.equal(second.state(), "idle");

  const refused = setup(t);
  refused.edit();
  refused.host.refuse = "turn/start";
  const third = await refused.start();
  const result = await third.send("refused");
  assert.ok("error" in result);
  assert.doesNotMatch(JSON.stringify(result), /private host detail|secret/);
  assert.deepEqual(third.transcript(), []);
  assert.equal(refused.count("turn/cancel"), 0);
});

test("the enabling factories refuse a file-backed ledger, another destination and unsupervised use", async (t) => {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "ac-muse-ledger-")));
  const file = openDb(join(dir, "ledger.db"));
  const memory = openDb(":memory:");
  t.after(() => {
    file.close();
    memory.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const identity = {
    workspace: dir,
    model,
    account: "example",
    tenant: "personal",
    signIn: "synthetic",
    installationIdentity: "synthetic-host",
    build: "synthetic-binary",
    configuration: "text only",
    destination: museDestination,
  };
  const script = {
    transport: "scripted" as const,
    read: () => undefined,
    authenticated: () => false,
    attach: () => assert.fail("no connection"),
    stop: async () => {},
  };
  const options = (db: typeof file, extra: object = {}) => ({
    identity: { ...identity, ...extra },
    db,
    registry: new Registry(db),
    integrations: new Integrations({ billing: new Billing(db) }),
    slot: new LaunchSlot(),
    changed() {},
  });
  assert.throws(() => scriptedMuseSessionLauncher(options(file), script), /in-memory ledger/);
  assert.throws(() => scriptedMuseSessionLauncher(options(memory, { destination: "Muse Code · native account" }), script), /Hosted Muse Code is disabled/);
  assert.throws(() => scriptedMuseSessionLauncher(options(memory, { destination: "In-memory ACP responder" }), script), /Hosted Muse Code is disabled/);
  assert.throws(() => scriptedMuseSessionLauncher(options(memory), { ...script, transport: "installed" as "scripted" }), /Hosted Muse Code is disabled/);
  // Billing checks are mandatory for the launcher.
  assert.throws(() => scriptedMuseSessionLauncher({ ...options(memory), integrations: new Integrations() }, script), /unconfirmed/);
  const session = (db: typeof file, extra: object = {}) =>
    scriptedMuseSession({
      db,
      input: new PassThrough(),
      output: new PassThrough(),
      workspace: dir,
      expectedModel: model,
      account: "example",
      signal: new AbortController().signal,
      disconnected() {},
      supervised: () => true,
      ...extra,
    });
  await assert.rejects(session(file), /in-memory ledger/);
  await assert.rejects(session(memory, { supervised: undefined }), /Invalid supervised/);
  await assert.rejects(session(memory, { expectedModel: "" }), /Invalid supervised/);
  await assert.rejects(session(memory, { requests: new Requests() }), /Invalid supervised/);
  await assert.rejects(session(memory, { mode: "coding" }), /Invalid supervised/);
  await assert.rejects(session(memory, { mode: "installed" }), /Invalid supervised/);
  await assert.rejects(session(memory, { workspace: "relative" }), /absolute workspace/);
  const aborted = new AbortController();
  aborted.abort();
  await assert.rejects(session(memory, { signal: aborted.signal }));
  const denied = new PassThrough();
  const frames: Buffer[] = [];
  denied.on("data", (chunk) => frames.push(chunk));
  await assert.rejects(session(memory, { input: denied, supervised: () => false }), /closed/);
  assert.deepEqual(frames, []);
});

test("qualification for another profile, operation or provider cannot supply this session's", async (t) => {
  const f = setup(t);
  assert.equal(f.edit(), undefined);
  // The same descriptor for a different installation, harness or provider is another subject.
  for (const other of [
    { ...f.descriptor, installationIdentity: "other" },
    { ...f.descriptor, provider: "Grok Build" },
    { ...f.descriptor, harness: "Unified Grok Build scripted ACP" },
    { ...f.descriptor, id: "offline-image", configuration: "signed file/1", destination: "disposable local files" },
  ])
    f.qualify(true, other);
  await assert.rejects(f.consent(), /qualified/);
  // Core capabilities without billing are not enough, and optional capabilities stay off.
  f.qualify(false);
  await assert.rejects(f.consent(), /qualified/);
  f.qualify();
  for (const flag of optionalCapabilities)
    await assert.rejects(f.launcher.decide({ accept: true, options: { ...optional, [flag]: true }, revision: f.revision() }), /owner text only/);
  const revision = f.revision();
  assert.ok(f.launcher.profile!.change({ kind: "system", component: "test" }, { accept: true, options: optional, revision }));
  await assert.rejects(f.open());
  await f.consent();
  await assert.rejects(f.launcher.open(f.workspace, revision));
  await assert.rejects(f.launcher.open(tmpdir(), f.revision()));
  await assert.rejects(f.launcher.recover("forged"));
  assert.deepEqual(f.peer().methods, []);
});

test("the scripted pipes are one pair at a time: a second open is refused while one is held or being stopped", async () => {
  const attached: Array<{ destroyed: boolean }[]> = [];
  const releases: Array<() => void> = [];
  const pipes = scriptedMusePipes({
    attach: (_key, requests, responses) => void attached.push([requests, responses]),
    stop: () => new Promise<void>((resolve) => releases.push(resolve)),
  });
  const context = { key: {} as never, signal: new AbortController().signal, promptWindowMs: 30_000, current: () => true, disconnected() {} };
  const both = await Promise.allSettled([pipes.open(context), pipes.open(context)]);
  assert.deepEqual(both.map((r) => (r.status === "fulfilled" ? "opened" : String(r.reason.message))).sort(), ["Native launch already started.", "opened"]);
  assert.equal(attached.length, 1);
  // The host's own stop is still running. The pair is closed, and no new pair can be attached under it.
  const stopping = pipes.stop();
  assert.ok(attached[0].every((pipe) => pipe.destroyed));
  await assert.rejects(pipes.open(context), /already started/);
  assert.equal(attached.length, 1);
  assert.equal(releases.length, 1);
  releases[0]();
  await stopping;
  // After a clean stop the same object opens a new pair.
  await pipes.open(context);
  assert.equal(attached.length, 2);
  assert.ok(attached[1].every((pipe) => !pipe.destroyed));
});

// The adapter itself, without the shared launcher, which passes one fixed window today.
function adapterSetup(t: TestContext) {
  const workspace = realpathSync.native(mkdtempSync(join(tmpdir(), "ac-muse-window-")));
  const db = openDb(":memory:");
  const peer = musePeer();
  let attached = 0;
  let closed = 0;
  const identity = {
    workspace,
    model,
    account: "example",
    tenant: "personal",
    signIn: "synthetic",
    installationIdentity: "synthetic-host",
    build: "synthetic-binary",
    configuration: "text only",
    destination: museDestination,
  };
  const pipes = scriptedMusePipes({
    attach(_key, requests, responses) {
      attached++;
      requests.pipe(peer.input);
      peer.output.pipe(responses);
    },
    async stop() {},
  });
  const adapter = museAdapter(
    { db, identity, changed() {} },
    { read: () => undefined, authenticated: (_key, id) => id === peer.sessionId() },
    { installation: "Synthetic native profile", harness: "Muse Code scripted MSP", disclosure: "In-memory responder.", ...pipes },
  );
  const lifetime = new AbortController();
  t.after(async () => {
    lifetime.abort();
    await adapter.stop();
    db.close();
    rmSync(workspace, { recursive: true, force: true });
  });
  const connect = (promptWindowMs: number) =>
    adapter.connect({ key: {} as never, signal: lifetime.signal, promptWindowMs, current: () => true, disconnected: () => void closed++ });
  return { peer, connect, attached: () => attached, closed: () => closed };
}

for (const [windowMs, stillRunningAt] of [
  [400, 150],
  [1500, 900],
]) {
  test("a turn ends at the prompt window the launcher passes: " + windowMs + " ms", async (t) => {
    const f = adapterSetup(t);
    const route = await f.connect(windowMs);
    const row = () => route.workbench!.list!(1)[0];
    const id = row().sessionId;
    // The host starts the turn and never finishes it.
    const began = Date.now();
    assert.ok("id" in (await route.replies!.send(id, "owner text")));
    await delay(stillRunningAt);
    assert.equal(row().state, "running");
    while (row().state === "running" && Date.now() - began < windowMs + 5000) await delay(10);
    const elapsed = Date.now() - began;
    assert.equal(row().state, "closed");
    assert.deepEqual(route.workbench!.footer!(row()), { kind: "offline", title: "Muse Code reached its time limit." });
    // Timers may fire a millisecond early. Neither window is anywhere near the earlier fixed 30 seconds.
    assert.ok(elapsed >= windowMs - 5 && elapsed < windowMs + 2500, String(elapsed));
    await setImmediate();
    assert.equal(f.peer.methods.filter((m) => m === "turn/cancel").length, 1);
    assert.equal(f.closed(), 1);
    assert.ok("error" in (await route.replies!.send(id, "later")));
    assert.deepEqual(f.peer.prompts, ["owner text"]);
  });
}

test("a prompt window that is not a whole number inside the owner's range is refused before anything is opened", async (t) => {
  const f = adapterSetup(t);
  for (const value of [0, -1, 0.5, 1500.5, NaN, Infinity, -Infinity, MUSE_TURN_LIMIT_MS + 1, Number.MAX_SAFE_INTEGER, 2 ** 53, "30000", null, undefined, {}])
    await assert.rejects(f.connect(value as number), /Invalid native prompt window/, String(value));
  assert.equal(f.attached(), 0);
  assert.deepEqual(f.peer.methods, []);
  assert.equal(MUSE_TURN_LIMIT_MS, 600_000);
  // The largest window the owner can set is accepted.
  const route = await f.connect(MUSE_TURN_LIMIT_MS);
  assert.equal(route.workbench!.list!(1)[0].state, "idle");
  assert.equal(f.attached(), 1);
});

test("nothing in the engine reaches the scripted Muse session", () => {
  const src = join(import.meta.dirname, "..", "src");
  const files = readdirSync(src, { recursive: true, encoding: "utf8" }).filter((name) => name.endsWith(".ts"));
  const importers = (target: string) =>
    files
      .filter((name) => new RegExp('from "[./\\w-]*/' + target + '\\.ts"').test(readFileSync(join(src, name), "utf8")))
      .map((n) => n.replaceAll("\\", "/"))
      .sort();
  assert.deepEqual(importers("muse-native-session"), []);
  // The process transport has no importer in the engine either. Only tests construct it, and the
  // measurement that reads its data folder name is itself imported by nothing.
  assert.deepEqual(importers("muse-native-process"), ["muse-installation.ts"]);
  assert.deepEqual(importers("muse-installation"), []);
  assert.deepEqual(importers("muse-session"), ["muse-native-session.ts"]);
  assert.deepEqual(importers("msp-client"), ["messaging/integrations/muse-session.ts", "messaging/integrations/muse.ts"]);
  assert.deepEqual(importers("muse"), ["messaging/integrations/index.ts", "messaging/integrations/muse-session.ts", "muse-native-session.ts"]);
  for (const root of ["main.ts", "compose.ts"]) assert.doesNotMatch(readFileSync(join(src, root), "utf8"), /muse/i, root);
  // Shared session, billing and launcher code name no provider from this integration.
  for (const shared of [
    "native-session.ts",
    "billing.ts",
    "session-launcher.ts",
    "execution-profile.ts",
    "messaging/integration.ts",
    "client-compatibility.ts",
  ])
    assert.doesNotMatch(readFileSync(join(src, shared), "utf8"), /muse|msp/i, shared);
});

for (const layout of ["before the session/start result", "in one write with the session/start result", "one frame after the session/start result"]) {
  test("an approval request around the opening closes the session before any prompt: " + layout, async (t) => {
    const f = setup(t);
    assert.equal(f.edit(), undefined);
    const ask = (sessionId: string) =>
      f.peer().approval({
        sessionId,
        approvalId: "a",
        requirementId: { approvalId: "a", sourceIndex: 0 },
        choices: [
          { choiceId: "y", kind: "allowOnce" },
          { choiceId: "n", kind: "deny" },
        ],
      });
    if (layout.startsWith("before"))
      f.host.onMethod = (method, params) => {
        if (method === "session/start") ask(params.sessionId);
      };
    else {
      f.host.afterStart = () => ask(f.peer().sessionId());
      f.host.afterStartPacked = layout.startsWith("in one write");
    }
    const started = await f.start().catch(() => undefined);
    await setImmediate();
    await setImmediate();
    // Either the opening failed, or the session opened and closed. No layout leaves a usable session.
    if (started) {
      assert.notEqual(started.state(), "idle");
      assert.notEqual(started.state(), "running");
      assert.ok("error" in (await started.send("owner text")));
    }
    const route = f.integrations.get("muse-managed");
    if (route)
      assert.equal(
        route.workbench!.list!(5).some((row) => row.reachable),
        false,
      );
    await setImmediate();
    assert.equal(f.count("turn/start"), 0);
    assert.equal(f.count("approval/decide"), 0);
    assert.deepEqual(f.peer().prompts, []);
  });
}
