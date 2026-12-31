import "./empty-homes.ts";
import assert from "node:assert/strict";
import { AuditLog } from "../src/messaging/audit.ts";
import { once } from "node:events";
import { copyFileSync, existsSync, linkSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { Billing } from "../src/billing.ts";
import { grokBuildProjectKey, grokBuildProjects, grokBuildSessions } from "../src/agents/grok-build.ts";
import { config } from "../src/config.ts";
import { Engine } from "../src/engine.ts";
import { grokLaunchers } from "../src/grok-profiles.ts";
import { operations, trialPrompt, trialConfig, releaseProfile, releaseQualified } from "../src/grok-native-policy.ts";
import { installedGrokLauncher } from "../src/grok-installed.ts";
import { profileQuery } from "../src/execution-profile.ts";
import type { NativeConversation } from "../src/native-session.ts";
import { LaunchSlot, type SessionLauncher } from "../src/session-launcher.ts";
import { LimitStore } from "../src/session-limits.ts";
import { DEFAULT_POLICY } from "../src/messaging/policy.ts";
import { sendMessageTool } from "../src/messaging/messaging-tools.ts";
import { SessionView } from "../src/messaging/session-view.ts";
import { AgentAccess } from "../src/messaging/access.ts";
import { AgentTools } from "../src/messaging/agent-tools.ts";
import { BindLimiter, Grants } from "../src/messaging/grants.ts";
import { Integrations } from "../src/messaging/integration.ts";
import { grokIntegration } from "../src/messaging/integrations/grok.ts";
import { Messenger } from "../src/messaging/messenger.ts";
import { workingStateTools } from "../src/working-claims-tools.ts";
import { WorkingState } from "../src/working-state.ts";
import { WorkClaims } from "../src/working-claims.ts";
import { Projects } from "../src/messaging/projects.ts";
import { externalQuery } from "../src/native-policy.ts";
import { prepareRelease, recordRelease } from "../src/native-qualification.ts";
import { selectionId } from "../src/native-releases.ts";
import { Registry } from "../src/registry/registry.ts";
import { Requests } from "../src/requests.ts";
import { startServer } from "../src/server.ts";
import { prepareNativeGrokFixture } from "./fixtures/native-grok.ts";
import { freshLedger } from "./ledger.ts";
import { freePort, wb, WORKBENCH_INSTANCE, WORKBENCH_KEY } from "./workbench-client.ts";

const launch = "/api/v1/workbench/launchers",
  policy = "/api/v1/billing";
const windows = { skip: process.platform !== "win32" || process.arch !== "x64" };
// Exercise the installed path end to end with the existing test executable.
// No provider binary, user configuration, authentication service or model.
async function setup(t: TestContext, mode: string, previewOwner = false) {
  const f = await prepareNativeGrokFixture();
  const root = dirname(f.executable),
    profile = dirname(f.login),
    workspace = f.identity.workspace;
  const dataDir = join(root, "ledger"),
    installation = join(root, "grok.exe");
  const previous = { dataDir: config.dataDir, grokHome: config.grokHome };
  config.dataDir = dataDir;
  config.grokHome = join(root, "empty-monitor");
  mkdirSync(dataDir);
  const db = freshLedger(join(dataDir, "ledger.db"));
  let shutdown: (() => Promise<void>) | undefined;
  t.after(async () => {
    try {
      await shutdown?.();
    } finally {
      Object.assign(config, previous);
      db.close();
      await f.dispose();
    }
  });
  copyFileSync(f.executable, installation);
  writeFileSync(join(profile, "config.toml"), trialConfig);
  writeFileSync(f.login + ".mode", mode);
  const account = "offline-example",
    tenant = "personal";
  writeFileSync(
    join(profile, "auth.json"),
    JSON.stringify({
      ["https://auth.x.ai::" + account]: {
        key: "synthetic",
        refresh_token: "fixture",
        user_id: account,
        tenant_id: tenant,
        expires_at: Date.now() + 180000,
      },
    }),
  );
  const candidate = await prepareRelease({
    installation,
    home: dirname(profile),
    workspace,
    build: f.identity.build,
    version: "1.2.3",
    model: f.identity.model,
    account,
    tenant,
    expires: Date.now() + 120000,
  });
  await recordRelease(db, dataDir, {
    ...candidate,
    reviewedAt: Date.now(),
    reviewer: "fixture",
    results: Object.fromEntries(operations.map((op) => [op, { passed: true, evidence: "fixture-" + op }])),
  });
  const integrations = new Integrations({ billing: new Billing(db), ownerOf: () => undefined }).register(grokIntegration(() => undefined, config.grokHome)),
    requests = new Requests(),
    engine = new Engine(db, []);
  const projects = new Projects(db),
    access = new AgentAccess(db);
  const registry = new Registry(db);
  const messagingPolicy = () => ({ ...DEFAULT_POLICY, enabled: true, firstContactApproval: true });
  const messenger = new Messenger(db, integrations, { projects, access, policy: messagingPolicy });
  const tools = new AgentTools().register(
    sendMessageTool({ messenger, integrations, view: new SessionView(integrations, projects, access), policy: messagingPolicy }),
  );
  const board = new WorkingState(db);
  const claims = new WorkClaims(db, board, {
    access,
    projectOf: () => workspace,
    sessionNow: async () => ({ workspace }),
    contact: { check: () => "allow", hierarchy: () => "ok" },
  });
  const listed: string[] = [];
  const list = workingStateTools(claims).find((t) => t.name === "list_tasks")!;
  tools.register({
    ...list,
    async run(call) {
      const answer = await list.run(call);
      listed.push(call.principal.sessionId);
      return answer;
    },
  });
  let extra: SessionLauncher | undefined;
  let settingsPreview: SessionLauncher | undefined;
  const store = new LimitStore(join(dataDir, "session-limits.json"));
  const {
    isolated,
    local,
    releases: shipping,
  } = await grokLaunchers({ db, access, executable: installation, integrations, requests, dataDir, changed: () => engine.emit("change") }, registry);
  // Owner conversations go through the selector the product ships.
  const releases = shipping;
  if (previewOwner) {
    const id = selectionId(candidate.release, "owner");
    await recordRelease(
      db,
      dataDir,
      {
        ...candidate,
        mode: "owner",
        id,
        ...(mode === "external" && { external: { passed: true, evidence: "fixture load" } }),
        firstExchange: "synthetic earlier exchange",
        reviewedAt: Date.now(),
        reviewer: "fixture",
        results: Object.fromEntries(operations.map((op) => [op, { passed: true, evidence: "owner-" + op }])),
      },
      ["owner"],
    );
    assert.equal(shipping.view().choices.find((c) => c.id === id)?.qualified, true);
  }
  const port = await freePort();
  if (mode === "collaboration") {
    writeFileSync(join(dataDir, "server.json"), JSON.stringify({ pid: process.pid, port }));
    writeFileSync(join(dataDir, "agent-key"), "a".repeat(48));
  }
  const server = startServer({
    db,
    engine,
    requests,
    integrations,
    port,
    dataDir,
    webDir: join(root, "empty-web"),
    nativeReleases: [{ ...releases, active: () => settingsPreview ?? releases.active() }],
    launchers: [isolated, local],
    instance: WORKBENCH_INSTANCE,
    workbenchKey: WORKBENCH_KEY,
    messaging: {
      agentKey: () => "a".repeat(48),
      tools,
      projects,
      access,
      grants: new Grants(),
      bindLimiter: new BindLimiter(),
      messenger,
    },
  });
  shutdown = async () => {
    await extra?.shutdown();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await releases.active()?.shutdown();
  };
  await once(server, "listening");
  const origin = "http://127.0.0.1:" + port;
  async function request(path: string, body?: object, status = 200) {
    const res = await fetch(
      origin + path,
      wb({ headers: { origin, "content-type": "application/json" }, ...(body && { method: "POST", body: JSON.stringify(body) }) }),
    );
    const value = await res.json();
    assert.equal(res.status, status, path + " " + (value.error ?? ""));
    return value;
  }
  const events = () =>
    existsSync(f.login + ".events")
      ? readFileSync(f.login + ".events", "utf8")
          .trim()
          .split("\n")
      : [];
  const initial = await request(launch);
  assert.deepEqual(initial.releases, initial.releaseLists[0]);
  assert.equal(initial.releaseLists[0].selected, null);
  await request(launch + "/release", { revision: initial.releaseLists[0].revision, id: candidate.id });
  const id = releases.active()!.info.id;
  const view = async () => (await request(launch)).launchers.find((l: { id: string }) => l.id === id);
  const start = async (status = 200) =>
    request(launch, { id, action: "open", workspace, confirmHostedStart: true, revision: (await view()).profile.revision }, status);
  assert.equal((await view()).native.billingReady, false);
  await start(409);
  const billing = await request(policy);
  assert.equal(billing.rule.mode, "subscription");
  await request(policy, {
    provider: "grok",
    revision: billing.revision,
    acceptProviderBilling: true,
    rule: { mode: "provider", monthlyCents: 0, taskCents: 0, stopPercent: 80, sources: [] },
  });
  await start(409);
  await request(launch + "/profile", {
    id,
    decision: { revision: (await view()).profile.revision, accept: true, options: { collaboration: false, gracefulRecovery: false, crashRecovery: false } },
  });
  await request(launch, { id, action: "open", workspace, revision: (await view()).profile.revision }, 409);
  assert.deepEqual(events(), []);
  async function close() {
    await request(launch, { id, action: "close" });
    assert.equal((await view()).profile.consented, false);
    assert.equal(integrations.get("grok-acp"), undefined);
    await start(409);
    const [releases] = (await request(launch)).releaseLists;
    await request(launch + "/release", { id: null, revision: releases.revision });
    assert.equal((await request(launch)).releaseLists[0].choices[0].qualified, false);
  }
  // Only this fixture supplies a follow-up binding. The production release
  // catalog, startup parameters and desktop selector stay trial-only.
  async function next(kind: NativeConversation, duration = { sessionMs: 90_000, windowMs: 45_000 }, beforeOpen?: () => void, external?: string) {
    await request(launch + "/release", { revision: (await request(launch)).releaseLists[0].revision, id: null });
    await request(launch + "/release", { revision: (await request(launch)).releaseLists[0].revision, id: candidate.id, conversation: kind }, 409);
    const release = candidate.release;
    const context = { mode: kind, requests, dataDir };
    const prepare = () =>
      installedGrokLauncher({ db, registry, integrations, slot: new LaunchSlot(), changed: () => engine.emit("change") }, release, () => true, context);
    await assert.rejects(prepare(), /not qualified/);
    const { descriptor } = releaseProfile(release, kind);
    const stamp = Date.now();
    const qualify = (op: (typeof operations)[number] | "collaboration", value = true) =>
      registry.observe({
        ...profileQuery(descriptor, op),
        value,
        source: { kind: "qualification", id: "native-review/1", locator: "offline" },
        fetchedAt: value ? stamp : Date.now(),
        validUntil: release.expires,
        evidence: "fixture-" + op,
      });
    for (const op of operations) qualify(op);
    const collaboration = kind === "collaboration" || kind === "team";
    if (collaboration) {
      await assert.rejects(prepare(), /not qualified/);
      qualify("collaboration");
    }
    assert.equal(releaseQualified(registry, release, kind === "owner" ? "coding" : "owner"), false);
    const { launcher } = await prepare();
    extra = launcher;
    await request(launch, { id: launcher.info.id, action: "open", workspace, confirmHostedStart: true }, 404);
    // Temporarily expose only the synthetic launcher to the desktop settings route.
    settingsPreview = launcher;
    const settings = { id: launcher.info.id, limits: duration };
    const path = launch + "/limits";
    assert.equal(launcher.view(false).duration, undefined);
    assert.deepEqual(launcher.view(true).duration?.values, { sessionMs: 60_000, windowMs: 30_000 });
    await request(path, settings);
    assert.deepEqual(launcher.view(true).duration?.values, duration);
    settingsPreview = undefined;
    const revision = () => launcher.view(true).profile!.revision!;
    const consent = (peers: boolean, recovery = false) =>
      launcher.decide({ revision: revision(), accept: true, options: { collaboration: peers, gracefulRecovery: recovery, crashRecovery: false } });
    await assert.rejects(launcher.open(workspace, revision()));
    await assert.rejects(consent(!collaboration));
    await assert.rejects(consent(collaboration, true));
    await consent(collaboration);
    beforeOpen?.();
    if (external) {
      assert.equal(launcher.externalToken(external), undefined);
      registry.observe({
        ...externalQuery(descriptor),
        value: true,
        source: { kind: "qualification", id: "native-review/1", locator: "offline" },
        fetchedAt: stamp,
        validUntil: release.expires,
        evidence: "load",
      });
    }
    const key = external
      ? await launcher.connect(workspace, revision(), external, launcher.externalToken(external)!)
      : await launcher.open(workspace, revision());
    assert.equal(launcher.view(true).duration?.editable, false);
    assert.ok(launcher.setLimits(duration));
    const id = key.slice(key.indexOf(":") + 1);
    const session = "/api/sessions/" + encodeURIComponent(key);
    const send = (text: string, status = 200) => request(session + "/reply", { text }, status);
    const history = async () => (await request(session + "/conversation")).map((m: { text: string }) => m.text);
    const route = integrations.get("grok-acp")!;
    assert.equal(!!route.delivery, collaboration);
    assert.equal(!!route.identity, collaboration);
    assert.equal(!!route.sessions, collaboration);
    return { launcher, revision, route, send, history, session, id, key, qualify };
  }
  async function pairedBrowser() {
    const { code } = await request("/api/v1/workbench/pair-codes", {});
    const bind = "b".repeat(64);
    const headers = { origin, "content-type": "application/json" };
    const pair = await fetch(origin + "/api/v1/workbench/pair", { method: "POST", headers, body: JSON.stringify({ code, bind }) });
    assert.equal(pair.status, 200);
    const cookie = pair.headers.get("set-cookie")!.split(";")[0];
    return (path: string, body?: object) =>
      fetch(origin + path, { headers: { ...headers, cookie, "x-workbench-bind": bind }, ...(body && { method: "POST", body: JSON.stringify(body) }) });
  }
  return {
    request,
    holdListing: f.login + ".hold",
    start,
    events,
    close,
    next,
    db,
    integrations,
    workspace,
    messenger,
    projects,
    pairedBrowser,
    store,
    trial: releases.active()!,
    candidate,
    dataDir,
    registry,
    access,
    requests,
    releases,
    listed,
    claims,
    board,
    installation,
    origin,
  };
}

async function eventually(ready: () => boolean | Promise<boolean>) {
  const until = Date.now() + 15000;
  while (!(await ready())) {
    assert.ok(Date.now() < until, "Timed out waiting for the synthetic native client");
    await delay(30);
  }
}

const longest = { sessionMs: 3_600_000, windowMs: 600_000 };
for (const scope of ["session", "prompt"]) {
  test("installed trial ignores follow-up settings and retains its exact " + scope + " deadline", windows, async (t) => {
    const f = await setup(t, "pause");
    const id = f.trial.info.id;
    assert.equal(f.trial.view(true).duration, undefined);
    assert.equal(f.store.setDuration(id, longest), undefined);
    await f.request(launch + "/limits", { id, limits: longest }, 400);
    for (const key of ["AGENT_CONNECTOR_SESSION_MS", "AGENT_CONNECTOR_PROMPT_WINDOW_MS"]) {
      const old = process.env[key];
      process.env[key] = "3600000";
      t.after(() => {
        if (old === undefined) delete process.env[key];
        else process.env[key] = old;
      });
    }
    t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });
    try {
      const revision = f.trial.view(true).profile!.revision;
      assert.ok(revision);
      const key = await f.trial.open(f.workspace, revision);
      if (scope === "prompt") {
        const send = () => f.integrations.get("grok-acp")!.replies!.send(key.slice(key.indexOf(":") + 1), trialPrompt);
        assert.ok("id" in (await send()));
        assert.ok("error" in (await send()));
      }
      t.mock.timers.tick((scope === "prompt" ? 30_000 : 60_000) - 1);
      assert.equal(f.trial.view(true).session?.state, "open");
      t.mock.timers.tick(1);
      assert.equal(f.trial.view(true).session?.state, "closed");
    } finally {
      t.mock.timers.reset();
    }
    await f.close();
  });
}

for (const scope of ["session", "prompt", "expiry", "upgrade"]) {
  test("follow-up captures both clocks at launch and respects " + scope, windows, async (t) => {
    const f = await setup(t, "owner");
    try {
      const duration = scope === "expiry" || scope === "upgrade" ? longest : { sessionMs: 90_000, windowMs: 45_000 };
      const { launcher, route, id } = await f.next("owner", duration, () => t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() }));
      assert.equal(f.store.setDuration(launcher.info.id, { sessionMs: 60_000, windowMs: 30_000 }), undefined);
      assert.deepEqual(launcher.view(true).duration?.values, duration);
      if (scope === "prompt") assert.ok("id" in (await route.replies!.send(id, "pause")));
      const ms = scope === "prompt" ? 45_000 : scope === "session" ? 90_000 : 65_000;
      t.mock.timers.tick(ms - 1);
      assert.equal(launcher.view(true).session?.state, "open");
      if (scope === "upgrade") writeFileSync(f.installation, "synthetic upgrade");
      t.mock.timers.tick(scope === "expiry" ? 60_000 : 1);
      assert.equal(launcher.view(true).session?.state, "closed");
    } finally {
      t.mock.timers.reset();
    }
  });
}

for (const check of ["next view", "idle poll"]) {
  test("withdrawn Provider Managed closes an idle one-hour session on " + check, windows, async (t) => {
    const f = await setup(t, "owner");
    const { launcher, route, id } = await f.next("owner", longest, () => t.mock.timers.enable({ apis: ["setInterval"] }));
    try {
      const before = launcher.view(true);
      assert.equal(before.session?.state, "open");
      assert.equal(before.profile?.consented, true);
      assert.equal(route.workbench!.list!(1)[0].state, "idle");
      await f.request(policy, { provider: "grok", rule: null, revision: (await f.request(policy)).revision });
      if (check === "idle poll") {
        // Inspect consent directly. Reading the launcher would itself check authorization.
        t.mock.timers.tick(1_000);
        assert.equal(launcher.profile!.view(true).consented, false);
      }
      const view = launcher.view(true);
      assert.equal(view.session?.state, "closed");
      assert.equal(view.session?.key, null);
      assert.equal(view.profile?.consented, false);
      assert.notEqual(view.profile?.revision, before.profile?.revision);
      assert.equal(view.profile?.capabilities.message.enabled, false);
      assert.ok("error" in (await route.replies!.send(id, "ping")));
      assert.deepEqual(f.events(), ["initialize", "authenticate", "session/new"]);
    } finally {
      t.mock.timers.reset();
    }
    await launcher.close();
    assert.equal(f.integrations.get("grok-acp"), undefined);
  });
}

test("model discovery is desktop-only and rejects stale and selected releases", windows, async (t) => {
  const f = await setup(t, "owner");
  const browser = await f.pairedBrowser();
  const route = launch + "/models";
  const [view] = (await f.request(launch)).releaseLists;
  const body = { revision: view.revision, id: view.selected };
  assert.equal((await browser(route, body)).status, 403);
  await f.request(route, { ...body, revision: "stale" }, 409);
  await f.request(route, body, 409);
  assert.equal((await f.request(launch)).releaseLists[0].selected, view.selected);
});

test("duration changes require a desktop owner", windows, async (t) => {
  const f = await setup(t, "owner");
  const path = launch + "/limits";
  const body = { id: "grok-native-owner", limits: longest };
  const browser = await f.pairedBrowser();
  assert.equal((await browser(path, body)).status, 403);
  const agent = await fetch(f.origin + path, {
    method: "POST",
    headers: { origin: f.origin, "content-type": "application/json", "x-agent-key": "a".repeat(48) },
    body: JSON.stringify(body),
  });
  assert.equal(agent.status, 401);
  assert.deepEqual(f.store.duration(body.id), { sessionMs: 60_000, windowMs: 30_000 });
});

test("desktop switches from trial to independently reviewed owner messaging without inheriting consent", windows, async (t) => {
  const f = await setup(t, "owner", true);
  const view = async () => (await f.request(launch)).releaseLists[0];
  const select = async (id: string | null) => f.request(launch + "/release", { id, revision: (await view()).revision });
  const browser = await f.pairedBrowser();
  assert.equal((await (await browser(launch)).json()).releases, undefined);
  await select(null);
  const { revision, choices } = await view();
  const choice = choices.find((c: { mode?: string }) => c.mode === "owner");
  assert.equal((await browser(launch + "/release", { revision, id: choice.id })).status, 403);
  await select(choice.id);
  const id = "grok-native-owner";
  const active = async () => (await f.request(launch)).launchers.find((l: { id: string }) => l.id === id);
  const current = await active();
  assert.equal(current.native.mode, "owner");
  assert.equal(current.native.trialPrompt, undefined);
  assert.equal(current.profile.consented, false);
  const start = async (status: number) =>
    f.request(launch, { id, action: "open", workspace: f.workspace, revision: (await active()).profile.revision, confirmHostedStart: true }, status);
  await start(409);
  assert.deepEqual(f.events(), []);
  await f.request(launch + "/profile", {
    id,
    decision: { revision: (await active()).profile.revision, accept: true, options: { collaboration: false, gracefulRecovery: false, crashRecovery: false } },
  });
  const { key } = await start(200);
  const session = "/api/sessions/" + encodeURIComponent(key);
  for (let i = 1; i <= 2; i++) {
    await f.request(session + "/reply", { text: "ping" });
    await eventually(async () => (await f.request(session + "/conversation")).length === 2 * i && (await f.request(session)).state === "idle");
  }
  await f.request(launch, { id, action: "close" });
  assert.equal((await active()).profile.consented, false);
  await select(null);
  assert.equal((await view()).selected, null);
  assert.deepEqual(f.events(), ["initialize", "authenticate", "session/new", "session/prompt", "session/prompt"]);
});

test("offline follow-up uses one authenticated process across serial owner turns, cancellation and revocation", windows, async (t) => {
  const f = await setup(t, "owner");
  const { send, session, history, launcher, qualify, route, id } = await f.next("owner");
  await send("ping");
  await eventually(async () => (await history()).at(-1) === "first second" && (await f.request(session)).state === "idle");
  await send("pause");
  await eventually(async () => (await history()).at(-1) === "waiting");
  await send("ping", 409);
  await route.interrupt!.request(id);
  await eventually(async () => (await f.request(session)).state === "idle");
  await send("ping");
  await eventually(async () => (await history()).length === 6);
  assert.deepEqual(await history(), ["ping", "first second", "pause", "waiting", "ping", "first second"]);
  qualify("message", false);
  assert.ok("error" in (await route.replies!.send(id, "ping")));
  await launcher.close();
  assert.equal(f.integrations.get("grok-acp"), undefined);
  assert.deepEqual(f.events(), ["initialize", "authenticate", "session/new", "session/prompt", "session/prompt", "session/cancel", "session/prompt"]);
});

test("coding accepts a single reviewed workspace edit and publishes a Run Plan without enabling peers", windows, async (t) => {
  const f = await setup(t, "coding");
  const file = join(f.workspace, "sum.js");
  const before = "export const sum = (a,b) => a-b;";
  writeFileSync(file, before, { flag: "wx" });
  const { send, session, history, launcher } = await f.next("coding");
  const browser = await f.pairedBrowser();
  for (const decision of ["deny", "allow"]) {
    await send("edit");
    await eventually(async () => (await f.request("/api/requests")).length === 1);
    const [card] = await f.request("/api/requests");
    assert.equal(card.toolName, "Edit");
    assert.equal(card.summary, "Edit `" + file + "`");
    assert.equal(JSON.parse(card.detail).file_path, file);
    assert.equal(readFileSync(file, "utf8"), before);
    const url = "/api/requests/" + card.id + "/decision";
    assert.deepEqual(await (await browser("/api/requests")).json(), []);
    assert.equal((await browser(url, { kind: "allow" })).status, 403);
    await f.request(url, { kind: "always" }, 409);
    await f.request(url, { kind: decision });
    await f.request(url, { kind: "allow" }, 409);
    await eventually(async () => (await f.request(session)).state === "idle");
    // The client ends a declined turn itself. The session stays usable.
    assert.equal((await history()).at(-1), decision === "allow" ? "applied" : "edit");
  }
  assert.equal(readFileSync(file, "utf8"), before.replace("a-b", "a+b"));
  assert.match(JSON.stringify(await f.request(session + "/conversation?plan=1")), /Fix addition/);
  await send("edit");
  await eventually(async () => (await f.request("/api/requests")).length === 1);
  const [changed] = await f.request("/api/requests");
  writeFileSync(file, before + " // other change");
  await f.request("/api/requests/" + changed.id + "/decision", { kind: "allow" }, 409);
  await launcher.close();
  assert.equal(readFileSync(file, "utf8"), before + " // other change");
  assert.deepEqual(await f.request("/api/requests"), []);
});

for (const scenario of [
  "completed",
  "in_progress",
  "missing-status",
  "silent",
  "replaced",
  "after-denial",
  "pending",
  "other-preview",
  "replace-all",
  "unlabelled",
]) {
  test("unapproved edit closes the coding session and discards claimed success: " + scenario, windows, async (t) => {
    const reasons: Record<string, RegExp> = {
      "replace-all": /Unqualified native tool/,
      "other-preview": /changed native tool/,
      unlabelled: /Unexpected native tool/,
    };
    const f = await setup(t, "coding");
    const file = join(f.workspace, "sum.js");
    writeFileSync(file, "synthetic before", { flag: "wx" });
    const { send, route, launcher, id } = await f.next("coding");
    await send(scenario);
    if (scenario === "after-denial") {
      await eventually(async () => (await f.request("/api/requests")).length === 1);
      const [card] = await f.request("/api/requests");
      await f.request("/api/requests/" + card.id + "/decision", { kind: "deny" });
    }
    const row = () => route.workbench!.list!(1)[0];
    await eventually(() => row().state === "closed" || row().state === "idle");
    assert.equal(row().state, "closed");
    const footer = route.workbench!.footer!(row());
    assert.ok(footer?.kind === "offline");
    assert.match(footer.title, reasons[scenario] ?? /without approval/);
    assert.ok(!route.workbench!.conversation!(id, 10)?.some((item) => item.text === "claimed success"));
    assert.deepEqual(await f.request("/api/requests"), []);
    assert.ok("error" in (await route.replies!.send(id, "ping")));
    assert.equal(readFileSync(file, "utf8"), scenario === "silent" ? "after" : scenario === "replaced" ? "synthetic change" : "synthetic before");
    await launcher.close();
  });
}

test("coding reads ordinary workspace files without a card and declines every other path before it is read", windows, async (t) => {
  const f = await setup(t, "coding");
  const outside = join(f.workspace, "..", "other.txt");
  writeFileSync(outside, "synthetic outside", { flag: "wx" });
  mkdirSync(join(f.workspace, "src"));
  writeFileSync(join(f.workspace, "src", "a.txt"), "synthetic inside");
  writeFileSync(join(f.workspace, ".env"), "synthetic hidden");
  writeFileSync(join(f.workspace, "secrets.txt"), "synthetic secret");
  writeFileSync(join(f.workspace, "large.txt"), Buffer.alloc(1024 * 1024 + 1, 97));
  linkSync(outside, join(f.workspace, "hard.txt"));
  symlinkSync(join(f.workspace, ".."), join(f.workspace, "up"), "junction");
  const { send, session, launcher, route, id } = await f.next("coding");
  const items = () => route.workbench!.conversation!(id, 100)!;
  const cases: [string, boolean][] = [
    ["src\\a.txt", true],
    ["src/a.txt", true],
    ["SRC\\A.TXT", true],
    [join(f.workspace, "src", "a.txt"), true],
    [outside, false],
    ["..\\other.txt", false],
    ["up\\other.txt", false],
    ["hard.txt", false],
    [".env", false],
    ["secrets.txt", false],
    ["large.txt", false],
    ["src", false],
    ["~\\a.txt", false],
    ["\\\\localhost\\c$\\a.txt", false],
    ["src\\a.txt:stream", false],
  ];
  for (const [path, allowed] of cases) {
    const before = items().length;
    await send("read|ask|" + path);
    await eventually(async () => (await f.request(session)).state === "idle");
    const added = items().slice(before);
    assert.deepEqual(
      added.map((i) => i.tool?.name ?? i.text?.split(".")[0]),
      ["read|ask|" + path.split(".")[0], "looking", "Read", allowed ? "read done" : "Declined"],
      path,
    );
    assert.equal(new Set(items().map((i) => i.id)).size, items().length);
    assert.deepEqual(await f.request("/api/requests"), []);
  }
  // File text never enters Connector's own records.
  assert.doesNotMatch(JSON.stringify(items()), /synthetic/);
  // A path that does not exist is left to the client to report. Nothing was read.
  await send("read|ask|missing.txt");
  await eventually(async () => (await f.request(session)).state === "idle");
  assert.equal(items().at(-1)?.text, "read done");
  // An edit still needs its own decision after a read.
  const file = join(f.workspace, "sum.js");
  const before = "export const sum = (a,b) => a-b;";
  writeFileSync(file, before);
  await send("read|ask|sum.js");
  await eventually(async () => (await f.request(session)).state === "idle");
  await send("edit");
  await eventually(async () => (await f.request("/api/requests")).length === 1);
  assert.equal(readFileSync(file, "utf8"), before);
  await launcher.close();
});

for (const mode of ["unasked", "ignore-refusal", "other-path", "foreign", "twice"]) {
  test("a read that does not follow from a permission closes the coding session: " + mode, windows, async (t) => {
    const f = await setup(t, "coding");
    const path = mode === "ignore-refusal" ? ".env" : "a.txt";
    writeFileSync(join(f.workspace, path), "synthetic");
    const { send, route, launcher, id } = await f.next("coding");
    await send("read|" + mode + "|" + path);
    const row = () => route.workbench!.list!(1)[0];
    if (mode === "other-path" || mode === "foreign") {
      // The mismatched request is refused, so nothing is read and the session stays usable.
      await eventually(() => row().state === "idle" || row().state === "closed");
      assert.equal(row().state, "idle");
      assert.ok(!route.workbench!.conversation!(id, 10)?.some((i) => i.text === "read done"));
      return launcher.close();
    }
    await eventually(() => row().state === "closed" || row().state === "idle");
    assert.equal(row().state, "closed");
    const footer = route.workbench!.footer!(row());
    assert.ok(footer?.kind === "offline");
    assert.match(footer.title, /read a file without permission/);
    assert.deepEqual(await f.request("/api/requests"), []);
    await launcher.close();
  });
}

test("a to-do update shows a plan, and one that turns into another tool closes the session", windows, async (t) => {
  const f = await setup(t, "coding");
  const { send, session, launcher, route } = await f.next("coding");
  await send("todo");
  await eventually(async () => (await f.request(session)).state === "idle");
  assert.match(JSON.stringify(await f.request(session + "/conversation?plan=1")), /Read the file/);
  await send("todo-changed");
  await eventually(() => route.workbench!.list!(1)[0].state === "closed");
  await launcher.close();
});

for (const scenario of [
  "altered-after-approval",
  "unlabelled-after-approval",
  "not-run-after-approval",
  "other-output",
  "again-after-done",
  "changed-after-denial",
  "unexplained-after-denial",
  "progress-elsewhere",
  "completed-elsewhere",
  "elsewhere-after-denial",
].flatMap((name) => [name, "early:" + name])) {
  test("a report that contradicts the reviewed edit or its decision closes the coding session: " + scenario, windows, async (t) => {
    const f = await setup(t, "coding");
    const file = join(f.workspace, "sum.js");
    writeFileSync(file, "synthetic before", { flag: "wx" });
    const { send, route, launcher, id } = await f.next("coding");
    await send(scenario);
    await eventually(async () => (await f.request("/api/requests")).length === 1);
    const [card] = await f.request("/api/requests");
    await f.request("/api/requests/" + card.id + "/decision", { kind: scenario.endsWith("denial") ? "deny" : "allow" });
    const row = () => route.workbench!.list!(1)[0];
    await eventually(() => row().state === "closed" || row().state === "idle");
    assert.equal(row().state, "closed");
    const footer = route.workbench!.footer!(row());
    assert.ok(footer?.kind === "offline");
    assert.match(footer.title, /native tool/i);
    assert.deepEqual(
      route.workbench!.conversation!(id, 10)?.map((item) => item.text),
      [scenario],
    );
    assert.equal(readFileSync(file, "utf8"), "synthetic before");
    await launcher.close();
  });
}

test("an edit outside the coding workspace closes the session before it can offer a permission", windows, async (t) => {
  const f = await setup(t, "coding");
  const { send, launcher } = await f.next("coding");
  await send("outside");
  await eventually(async () => {
    assert.deepEqual(await f.request("/api/requests"), []);
    return launcher.view(true).session?.state !== "open";
  });
  await launcher.close();
  assert.equal(f.integrations.get("grok-acp"), undefined);
});

test("revoking Provider Managed while an edit waits withdraws the request and prevents a late approval", windows, async (t) => {
  const f = await setup(t, "coding");
  const file = join(f.workspace, "sum.js");
  const before = "export const sum = (a,b) => a-b;";
  writeFileSync(file, before, { flag: "wx" });
  const { send, launcher } = await f.next("coding");
  await send("edit");
  await eventually(async () => (await f.request("/api/requests")).length === 1);
  const [card] = await f.request("/api/requests");
  await f.request(policy, { provider: "grok", rule: null, revision: (await f.request(policy)).revision });
  await f.request("/api/requests/" + card.id + "/decision", { kind: "allow" }, 409);
  await eventually(async () => (await f.request("/api/requests")).length === 0);
  await launcher.close();
  assert.equal(readFileSync(file, "utf8"), before);
});

test("Stop during a running coding turn cancels it, and Stop while an edit waits settles the card", windows, async (t) => {
  const f = await setup(t, "coding");
  const file = join(f.workspace, "sum.js");
  const before = "export const sum = (a,b) => a-b;";
  writeFileSync(file, before, { flag: "wx" });
  const { send, session, history, launcher, route, id } = await f.next("coding");
  // A turn that is still running.
  await send("pause");
  await eventually(async () => (await history()).at(-1) === "waiting");
  assert.equal(route.interrupt!.availability(id).ok, true);
  assert.ok("id" in (await route.interrupt!.request(id)));
  await eventually(async () => (await f.request(session)).state === "idle");
  assert.equal(route.interrupt!.availability(id).ok, false);
  assert.equal(f.events().filter((method) => method === "session/cancel").length, 1);
  // A turn that waits for the owner's decision on an edit.
  await send("edit");
  await eventually(async () => (await f.request("/api/requests")).length === 1);
  const [card] = await f.request("/api/requests");
  assert.ok("id" in (await route.interrupt!.request(id)));
  await eventually(async () => (await f.request("/api/requests")).length === 0);
  // The card is settled: a late approval is refused and nothing was written.
  await f.request("/api/requests/" + card.id + "/decision", { kind: "allow" }, 409);
  const state = () => route.workbench!.list!(1)[0].state;
  await eventually(() => state() === "idle" || state() === "closed");
  assert.equal(readFileSync(file, "utf8"), before);
  assert.notEqual((await history()).at(-1), "applied");
  await launcher.close();
  assert.equal(f.integrations.get("grok-acp"), undefined);
  assert.deepEqual(await f.request("/api/requests"), []);
});

function seedExternal(f: Pick<Awaited<ReturnType<typeof setup>>, "workspace" | "db">) {
  const uuid = "12345678-1234-4234-8234-123456789abc",
    external = "grok-build:" + uuid;
  const meta = join(grokBuildSessions(), uuid, "meta.json");
  const transcript = join(grokBuildProjects(), grokBuildProjectKey(f.workspace), "agent-transcripts", uuid, uuid + ".jsonl");
  for (const file of [meta, transcript]) mkdirSync(dirname(file), { recursive: true });
  const record = { schemaVersion: 1, sessionId: uuid, createdAtMs: Date.now() - 300000, workspacePaths: [f.workspace] };
  writeFileSync(meta, JSON.stringify(record));
  const history = (answer: string) =>
    writeFileSync(
      transcript,
      [
        { role: "user", message: { content: "previous" } },
        { role: "assistant", message: { content: answer } },
      ]
        .map((r) => JSON.stringify(r))
        .join("\n"),
    );
  history("answer");
  f.db.prepare("INSERT INTO sessions(key,agent,session_id,cwd) VALUES (?,'grok-build',?,?)").run(external, uuid, f.workspace);

  return { external, meta, record, history, uuid, transcript };
}
async function peerSession(t: TestContext, text: string, kind: "team" | "collaboration" = "collaboration", saved = false) {
  const f = await setup(t, "collaboration");
  assert.ok(f.projects.register(f.workspace).ok);
  const peer = { agent: "fixture", sessionId: "sender", workspace: f.workspace, title: "Fixture" };
  const received: string[] = [];
  f.integrations.register({
    id: peer.agent,
    tools: ["send_message"],
    billing: { providerManaged: true },
    sessions: { eligibility: () => ({ ok: true, session: peer }), list: () => [peer] },
    delivery: {
      availability: () => ({ ok: true, needsWake: false }),
      async dispatch(_, msg) {
        received.push(msg.text);
        return { state: "queued", receipt: msg.id };
      },
      observe: () => "observed",
    },
  });
  const opened = await f.next(kind, undefined, undefined, saved ? seedExternal(f).external : undefined);
  const { route, id } = opened;
  const send = (idempotencyKey = "ask") =>
    f.messenger.send({
      from: { ...peer, kind: "agent-session", trust: "corroborated", evidence: [] },
      to: { agent: route.id, sessionId: id },
      text,
      requireReply: true,
      presenter: "fixture:sender",
      idempotencyKey,
    });
  return { ...f, ...opened, peer, received, send };
}

test("Team: a live approved task call uses the corroborated Grok relay, with no implicit role", windows, async (t) => {
  const f = await peerSession(t, "Check project tasks. fixture:list-tasks", "team");
  const shows = f.route.teamOverview;
  assert.ok(typeof shows === "function");
  assert.ok(shows(f.id));
  assert.equal(shows("older-session"), false);
  assert.equal(f.route.workbench?.desktopOnly, true);
  assert.ok(f.route.tools?.includes("propose_plan"));
  assert.ok(f.route.tools?.includes("review_task"));
  assert.ok(f.route.tools?.includes("claim_task"));
  assert.ok(!f.route.tools?.includes("project_memory_get"));
  f.claims.setSettings(f.workspace, { mode: "allow" });
  await f.request(policy, {
    provider: f.peer.agent,
    revision: (await f.request(policy)).revision,
    acceptProviderBilling: true,
    rule: { mode: "provider", monthlyCents: 0, taskCents: 0, stopPercent: 80, sources: [] },
  });
  const held = await f.send();
  assert.equal(held.state, "held", held.reason);
  assert.equal((await f.messenger.approve(held.id!)).state, "queued");
  await eventually(async () => (await f.request("/api/requests")).length === 1);
  const [card] = await f.request("/api/requests");
  assert.equal(card.toolName, "agent_connector__list_tasks");
  assert.deepEqual(f.listed, []);
  await f.request("/api/requests/" + card.id + "/decision", { kind: "allow" });
  await eventually(async () => (await f.history()).at(-1) === "replied");
  assert.deepEqual(f.listed, [f.id]);
  assert.equal(f.db.prepare("select count(*) n from work_designations").get()!.n, 0);
  f.qualify("collaboration", false);
  assert.equal(shows(f.id), false);
  assert.equal(f.route.delivery!.availability(f.id).ok, false);
  await f.launcher.close();
});

async function startupFixture(t: TestContext) {
  const f = await setup(t, "collaboration");
  const { release } = f.candidate;
  const id = selectionId(release, "team");
  const { descriptor } = releaseProfile(release, "team");
  for (const op of [...operations, "collaboration" as const])
    f.registry.observe({
      ...profileQuery(descriptor, op),
      value: true,
      source: { kind: "qualification", id: "native-review/1", locator: "offline" },
      validUntil: release.expires,
      evidence: "synthetic Team startup",
    });
  const controller = f.releases;
  const select = async (id: string | null) => f.request(launch + "/release", { revision: controller.view().revision, id });
  await select(null);
  await select(id);
  assert.equal(controller.view().startup?.enabled, false);
  assert.equal(controller.view().choices.find((c) => c.mode === "collaboration")?.qualified, false);
  const launcher = controller.active()!;
  const revision = () => launcher.view(true).profile!.revision!;
  const body = () => ({
    enable: true,
    acceptCharges: true,
    revision: controller.view().revision,
    consent: revision(),
    binding: controller.view().startup?.binding,
  });
  const path = launch + "/startup";
  await f.request(path, body(), 409);
  await f.request(launch + "/profile", {
    id: launcher.info.id,
    decision: { revision: revision(), accept: true, options: { collaboration: true, gracefulRecovery: false, crashRecovery: false } },
  });
  const stale = body();
  const browser = await f.pairedBrowser();
  assert.equal((await browser(path, body())).status, 403);
  await f.request(path, { ...body(), acceptCharges: false }, 409);
  await f.request(path, { ...body(), binding: "wrong" }, 409);
  await f.request(path, body());
  await f.request(path, stale, 409);
  assert.equal(controller.view().startup?.enabled, true);
  const restart = async (desktop = true) => {
    const { releases } = await grokLaunchers(
      { db: f.db, access: f.access, executable: f.installation, integrations: f.integrations, requests: f.requests, dataDir: f.dataDir, changed: () => {} },
      f.registry,
    );
    try {
      if (desktop) await Promise.all([releases.startOnDesktop!(), releases.startOnDesktop!()]);
      return releases;
    } catch (e) {
      await releases.active()?.shutdown();
      throw e;
    }
  };
  return { ...f, launcher, controller, revision, restart, path, select };
}
test("Team: a saved target cannot be confused with a different manual selection on an attached engine", windows, async (t) => {
  const f = await startupFixture(t);
  const engine = await f.restart(false);
  const view = engine.view();
  assert.equal(view.selected, null);
  assert.equal(view.startup?.target, selectionId(f.candidate.release, "team"));
  await assert.rejects(engine.change({ revision: view.revision, id: selectionId(f.candidate.release, "collaboration") }), /Turn off automatic startup/);
  assert.equal(engine.active(), undefined);
  assert.equal(f.events().length, 0);
  await engine.change({ revision: engine.view().revision, id: view.startup?.target });
  assert.equal(new AuditLog(f.db).recent().find((r) => r.action === "native-release")?.actor.kind, "user");
  engine.startupDecision!({ revision: engine.view().revision, enable: false });
  assert.equal(engine.view().startup?.target, undefined);
});

for (const fault of ["audit", "delete"])
  test("Team: release removal stops the live session despite a startup " + fault + " failure", windows, async (t) => {
    const f = await startupFixture(t);
    const engine = await f.restart();
    const launcher = engine.active()!;
    try {
      assert.ok(launcher.view(true).session?.key);
      assert.equal(new AuditLog(f.db).recent().find((r) => r.action === "native-release")?.actor.kind, "system");
      f.db.exec(
        fault === "delete"
          ? "CREATE TRIGGER fail_clear BEFORE DELETE ON native_startup BEGIN SELECT RAISE(ABORT,'fixture'); END"
          : "CREATE TRIGGER fail_clear BEFORE INSERT ON audit_log WHEN NEW.action='native-startup' BEGIN SELECT RAISE(ABORT,'fixture'); END",
      );
      const remove = () => engine.change({ revision: engine.view().revision, id: null });
      await assert.rejects(remove, /automatic startup/i);
      assert.equal(engine.status()?.current, false);
      assert.equal(f.integrations.get("grok-acp"), undefined);
      assert.equal(launcher.view(true).profile?.consented, false);
      assert.equal(engine.view().startup?.enabled, fault === "delete");
      assert.match(engine.view().startup?.warning ?? "", fault === "delete" ? /before restarting/ : /audit entry/);
      f.db.exec("DROP TRIGGER fail_clear");
      await remove();
      assert.equal(engine.active(), undefined);
      assert.equal(engine.view().startup?.enabled, false);
    } finally {
      await launcher.shutdown();
    }
  });
test("Team: HTTP removal revokes an open session even when the startup table cannot be read", windows, async (t) => {
  const f = await startupFixture(t);
  const revision = f.controller.view().revision;
  await f.launcher.open(f.candidate.release.workspace, f.revision());
  assert.ok(f.integrations.get("grok-acp"));
  f.db.exec("CREATE TEMP VIEW native_startup AS SELECT * FROM missing_startup");
  try {
    await f.request(launch + "/release", { revision, id: null }, 409);
    assert.equal(f.integrations.get("grok-acp"), undefined);
    assert.equal(f.controller.status()?.current, false);
    const listing = await f.request(launch);
    assert.equal(listing.releases.startup.enabled, null);
    assert.match(listing.releases.startup.warning, /could not be verified/);
  } finally {
    f.db.exec("DROP VIEW temp.native_startup");
    await f.launcher.shutdown();
  }
  await f.select(null);
  assert.equal(f.controller.view().startup?.enabled, false);
});

test("Team: explicit desktop opt-in opens one fresh session on restart, with no message, task or role replay", windows, async (t) => {
  const f = await startupFixture(t);
  assert.equal(f.events().length, 0);
  const a = await f.restart();
  let key: string | null | undefined;
  try {
    key = a.active()?.view(true).session?.key;
    assert.ok(key, a.view().startup?.warning);
    assert.equal(a.status()?.mode, "team");
    assert.equal(f.events().filter((x) => x === "session/new").length, 1);
    assert.equal(f.events().includes("session/prompt"), false);
  } finally {
    await a.active()?.shutdown();
  }
  const b = await f.restart();
  try {
    const fresh = b.active()?.view(true).session?.key;
    assert.ok(fresh);
    assert.notEqual(fresh, key);
    assert.equal(f.db.prepare("select count(*) n from work_designations").get()!.n, 0);
    b.startupDecision!({ revision: b.view().revision, enable: false });
  } finally {
    await b.active()?.shutdown();
  }
  assert.equal((await f.restart()).active(), undefined);
});
for (const change of ["billing", "trust", "limits", "review", "release", "client"]) {
  test("Team: a change to " + change + " prevents automatic startup", windows, async (t) => {
    const f = await startupFixture(t);
    if (change === "billing") {
      await f.request(policy, { provider: "grok", rule: null, revision: (await f.request(policy)).revision });
      await f.request(policy, {
        provider: "grok",
        revision: (await f.request(policy)).revision,
        acceptProviderBilling: true,
        rule: { mode: "provider", monthlyCents: 0, taskCents: 0, stopPercent: 80, sources: [] },
      });
    }
    if (change === "trust") await f.request(launch + "/profile", { id: f.launcher.info.id, decision: { revision: f.revision(), accept: false } });
    if (change === "limits") await f.request(launch + "/limits", { id: f.launcher.info.id, limits: longest });
    if (change === "release") await f.select(null);
    if (change === "client") writeFileSync(f.installation, "changed");
    if (change === "review")
      f.registry.observe({
        ...profileQuery(releaseProfile(f.candidate.release, "team").descriptor, "collaboration"),
        value: false,
        source: { kind: "qualification", id: "native-review/1", locator: "offline" },
        validUntil: f.candidate.release.expires,
        evidence: "withdrawn",
      });
    const after = await f.restart();
    try {
      assert.equal(after.view().startup?.enabled, false);
      assert.equal(f.integrations.get("grok-acp"), undefined);
      assert.equal(f.events().length, 0);
    } finally {
      await after.active()?.shutdown();
    }
  });
}

test("a qualified peer round trip uses Messenger, owner approval, the real MCP relay and a synthetic recipient", windows, (t) => peerRoundTrip(t, false));
test("a saved chat exchanges a peer message and a correlated reply through the real MCP relay", windows, (t) => peerRoundTrip(t, true));
async function peerRoundTrip(t: TestContext, saved: boolean) {
  const f = await peerSession(t, "Return a fixture reply", "collaboration", saved);
  assert.ok(f.events().includes(saved ? "session/load" : "session/new"));
  const { route, id, launcher, history, qualify, peer, received, send } = f;
  assert.equal(route.tools?.includes("claim_task"), false);
  assert.equal((await route.sessions!.list!())[0].sessionId, id);
  assert.equal((await send("before-peer-consent")).state, "denied");
  await f.request(policy, {
    provider: peer.agent,
    revision: (await f.request(policy)).revision,
    acceptProviderBilling: true,
    rule: { mode: "provider", monthlyCents: 0, taskCents: 0, stopPercent: 80, sources: [] },
  });
  const held = await send();
  assert.equal(held.state, "held", held.reason);
  assert.equal((await f.messenger.approve(held.id!)).state, "queued");
  await eventually(async () => (await f.request("/api/requests")).length === 1);
  const [card] = await f.request("/api/requests");
  assert.equal(card.toolName, "agent_connector__send_message");
  assert.equal(JSON.parse(card.detail).tool_input.reply_to, held.id);
  f.messenger.follow();
  assert.equal(f.messenger.journal.get(held.id!)?.state, "observed");
  await f.request("/api/requests/" + card.id + "/decision", { kind: "allow" });
  await eventually(async () => {
    assert.ok(launcher.view(true).session?.state === "open", "Peer disconnected before reply");
    return (await history()).at(-1) === "replied";
  });
  assert.equal(received.length, 1);
  f.messenger.follow();
  const reply = f.db.prepare("SELECT from_session,reply_to,state FROM agent_messages WHERE from_agent='grok-acp'").get();
  assert.deepEqual({ ...reply }, { from_session: id, reply_to: held.id, state: "observed" });
  assert.match(received[0], /synthetic reply/);
  assert.equal((await send()).id, held.id);
  assert.equal(f.events().filter((method) => method === "session/prompt").length, 1);
  qualify("collaboration", false);
  assert.equal(route.delivery!.availability(id).ok, false);
  await launcher.close();
  assert.equal(f.integrations.get(route.id), undefined);
}

for (const scenario of ["declined", "unasked", "other-tool", "changed-report", "list-resources", "read-resource"]) {
  test("a peer call that was not approved exactly as shown sends nothing: " + scenario, windows, async (t) => {
    const f = await peerSession(t, "Return a reply. fixture:" + scenario);
    const { peer, received, route, launcher, history } = f;
    await f.request(policy, {
      provider: peer.agent,
      revision: (await f.request(policy)).revision,
      acceptProviderBilling: true,
      rule: { mode: "provider", monthlyCents: 0, taskCents: 0, stopPercent: 80, sources: [] },
    });
    const held = await f.send();
    assert.equal((await f.messenger.approve(held.id!)).state, "queued");
    if (scenario === "declined" || scenario === "changed-report") {
      await eventually(async () => (await f.request("/api/requests")).length === 1);
      const [card] = await f.request("/api/requests");
      await f.request("/api/requests/" + card.id + "/decision", { kind: scenario === "declined" ? "deny" : "allow" });
    }
    const state = () => route.workbench!.list!(1)[0].state;
    await eventually(() => state() === "idle" || state() === "closed");
    assert.equal(state(), scenario === "declined" ? "idle" : "closed");
    if (scenario === "declined") assert.notEqual((await history()).at(-1), "replied");
    assert.deepEqual(await f.request("/api/requests"), []);
    assert.deepEqual(received, []);
    await launcher.close();
  });
}

test("Stop while a peer's message waits for approval settles the card and sends nothing", windows, async (t) => stopPeer(t, "collaboration"));
test("Team: Stop cancels an approved peer turn before its task call runs", windows, async (t) => stopPeer(t, "team"));
async function stopPeer(t: TestContext, mode: "team" | "collaboration") {
  const f = await peerSession(t, mode === "team" ? "Check project tasks. fixture:list-tasks" : "Return a fixture reply", mode);
  const { peer, received, route, id, launcher, history } = f;
  await f.request(policy, {
    provider: peer.agent,
    revision: (await f.request(policy)).revision,
    acceptProviderBilling: true,
    rule: { mode: "provider", monthlyCents: 0, taskCents: 0, stopPercent: 80, sources: [] },
  });
  const held = await f.send();
  assert.equal((await f.messenger.approve(held.id!)).state, "queued");
  // The peer started a turn. Its tool call is waiting for the owner.
  await eventually(async () => (await f.request("/api/requests")).length === 1);
  const [card] = await f.request("/api/requests");
  assert.equal(card.toolName, mode === "team" ? "agent_connector__list_tasks" : "agent_connector__send_message");
  assert.equal(route.interrupt!.availability(id).ok, true);
  assert.ok("id" in (await route.interrupt!.request(id)));
  await eventually(async () => (await f.request("/api/requests")).length === 0);
  await f.request("/api/requests/" + card.id + "/decision", { kind: "allow" }, 409);
  const state = () => route.workbench!.list!(1)[0].state;
  await eventually(() => state() === "idle" || state() === "closed");
  assert.notEqual((await history()).at(-1), "replied");
  assert.deepEqual(received, []);
  assert.equal(f.db.prepare("SELECT count(*) n FROM agent_messages WHERE from_agent='grok-acp'").get()!.n, 0);
  assert.equal(f.events().filter((method) => method === "session/prompt").length, 1);
  await launcher.close();
  assert.equal(f.integrations.get(route.id), undefined);
  assert.deepEqual(f.listed, []);
}

const refused = ["no-cache", "reject", "fields", "conflict"];
for (const mode of [...refused, "text", "pause", "empty", "ambiguous", "foreign", "newline", "suffix", "clipped"]) {
  test("installed Workbench trial with synthetic cached login — " + mode, windows, async (t) => {
    const { request, start, events, close } = await setup(t, mode);
    if (refused.includes(mode)) {
      await start(409);
      await close();
      assert.deepEqual(events(), mode === "no-cache" ? ["initialize"] : ["initialize", "authenticate", ...(mode === "conflict" ? ["session/new"] : [])]);
      return;
    }
    const { key } = await start();
    const session = "/api/sessions/" + encodeURIComponent(key);
    assert.equal((await request(session)).reply.kind, "composer");
    await request(session + "/reply", { text: "other" }, 409);
    await request(session + "/reply", { text: trialPrompt });
    await request(session + "/reply", { text: trialPrompt }, 409);
    const deadline = Date.now() + 8000;
    async function until(ready: () => Promise<boolean>) {
      while (!(await ready())) {
        assert.ok(Date.now() < deadline, "Timed out waiting for the Workbench");
        await delay(25);
      }
    }
    if (mode === "pause") {
      await until(async () => (await request(session + "/conversation")).at(-1)?.text === "AC_GROK_");
      const path = "/api/v1/sessions/" + encodeURIComponent(key) + "/stop";
      const { id } = await request(path, {});
      await until(async () => (await request(path + "/" + id)).state === "stopped");
    }
    await until(async () => (await request(session)).state === "idle");
    const footer = (await request(session)).reply;
    assert.equal(footer.kind, "readonly");
    assert.match(footer.title, mode === "text" || mode === "newline" ? /expected text and ended/ : mode === "pause" ? /cancelled/ : /incomplete/);
    const items = await request(session + "/conversation");
    const answer = "AC_GROK_OK_01";
    const replies: Record<string, string[]> = {
      empty: [],
      pause: ["AC_GROK_"],
      newline: [answer + " \t\r\n"],
      suffix: [answer + "\u00a0"],
      clipped: [answer.padEnd(32000)],
    };
    assert.deepEqual(
      items.map((item: { text: string }) => item.text),
      [trialPrompt, ...(replies[mode] ?? [answer])],
    );
    await close();
    assert.deepEqual(events(), ["initialize", "authenticate", "session/new", "session/prompt", ...(mode === "pause" ? ["session/cancel"] : [])]);
  });
}

async function desktopOffer(t: TestContext) {
  const f = await setup(t, "external", true);
  const id = "grok-native-owner";
  const { external, meta, record, history, uuid, transcript } = seedExternal(f);
  const path = launch + "?external=" + encodeURIComponent(external);
  const view = async () => (await f.request(path)).launchers.find((l: { id: string }) => l.id === id);
  const select = async (value: string | null) => f.request(launch + "/release", { id: value, revision: (await f.request(launch)).releaseLists[0].revision });
  await select(null);
  await select(selectionId(f.candidate.release, "owner"));
  assert.equal((await view()).externalToken, undefined);
  await f.request(launch + "/profile", {
    id,
    decision: { revision: (await view()).profile.revision, accept: true, options: { collaboration: false, gracefulRecovery: false, crashRecovery: false } },
  });
  const active = await view();
  assert.ok(active.externalToken);
  const body = {
    action: "connect",
    id,
    workspace: f.workspace,
    revision: active.profile.revision,
    confirmHostedStart: true,
    external,
    token: active.externalToken,
  };

  return { f, id, external, meta, record, history, uuid, transcript, path, view, body };
}
for (const change of ["timestamp", "text"])
  test("changing the saved " + change + " during session/list blocks session/load", windows, async (t) => {
    const { f, meta, record, body, history } = await desktopOffer(t);
    writeFileSync(f.holdListing, "wait");
    const pending = f.request(launch, body, 409);
    await eventually(() => f.events().includes("session/list"));
    if (change === "timestamp") writeFileSync(meta, JSON.stringify({ ...record, updatedAtMs: Date.now() }));
    else history("second");
    writeFileSync(f.holdListing + ".done", "done");
    await pending;
    assert.deepEqual(f.events(), ["initialize", "authenticate", "session/list"]);
  });
test("desktop connects the exact indexed Grok conversation, exchanges turns and ends on revocation", windows, async (t) => {
  const { f, id, external, meta, record, history, uuid, transcript, path, view, body } = await desktopOffer(t);
  const source = readFileSync(transcript, "utf8");
  for (const bad of [
    "{",
    JSON.stringify({ role: "assistant", message: { content: [{ type: "text", text: "one" }, { type: "image" }] } }),
    JSON.stringify({ role: "system", message: { content: "other" } }),
  ]) {
    writeFileSync(transcript, source + "\n" + bad);
    assert.equal((await view()).externalToken, undefined);
  }
  history("answer");
  const browser = await f.pairedBrowser();
  assert.ok(!(await (await browser(path)).json()).launchers.some((l: { externalToken?: string }) => l.externalToken));
  assert.equal((await browser(launch, body)).status, 403);
  for (const wrong of [{ workspace: dirname(f.workspace) }, { confirmHostedStart: false }, { token: "stale" }, { external: uuid }, { revision: "changed" }])
    await f.request(launch, { ...body, ...wrong }, 409);
  for (const change of [{ updatedAtMs: Date.now() }, { isArchived: true }, { workspacePaths: [dirname(f.workspace)] }]) {
    writeFileSync(meta, JSON.stringify({ ...record, ...change }));
    assert.equal((await view()).externalToken, undefined);
  }
  writeFileSync(meta, JSON.stringify(record));
  history("changed");
  await f.request(launch, body, 409);
  history("answer");
  assert.deepEqual(f.events(), []);
  const { key } = await f.request(launch, body);
  assert.match(key, /^grok-acp:/);
  assert.notEqual(key, external);
  await f.request(launch, body, 409);
  assert.deepEqual(f.events(), ["initialize", "authenticate", "session/list", "session/load"]);
  const session = "/api/sessions/" + encodeURIComponent(key);
  assert.deepEqual(
    (await f.request(session + "/conversation")).map((r: { text: string }) => r.text),
    ["previous", "answer"],
  );
  for (let n = 1; n <= 2; n++) {
    await f.request(session + "/reply", { text: "ping" });
    await eventually(async () => (await f.request(session + "/conversation")).length === 2 + 2 * n && (await f.request(session)).state === "idle");
  }
  f.access.revoke({ kind: "session", agent: "grok-build", sessionId: uuid });
  await eventually(async () => (await view()).session?.state === "closed");
  assert.equal(f.events().filter((m) => m === "session/prompt").length, 2);
  await f.request(launch, { id, action: "close" });
});
