import "./empty-homes.ts";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, realpathSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setImmediate } from "node:timers/promises";
import { Billing, type IncludedOperation, type IncludedReceipt, type Settlement } from "../src/billing.ts";
import { openDb } from "../src/db.ts";
import { profileQuery } from "../src/execution-profile.ts";
import { coreCapabilities, optionalCapabilities } from "../src/execution-profile-types.ts";
import { scriptedGrokSessionLauncher } from "../src/grok-native-session.ts";
import { trialPrompt } from "../src/grok-native-policy.ts";
import { AuditLog } from "../src/messaging/audit.ts";
import { type AgentIntegration, Integrations } from "../src/messaging/integration.ts";
import { nativeSessionLauncher, trialUnused, type SubscriptionEvidence } from "../src/native-session.ts";
import { Registry } from "../src/registry/registry.ts";
import { LaunchSlot } from "../src/session-launcher.ts";
import { freePort, WORKBENCH_INSTANCE, WORKBENCH_KEY, wb } from "./workbench-client.ts";
import { Engine } from "../src/engine.ts";
import { Requests } from "../src/requests.ts";
import { startServer } from "../src/server.ts";
import { once } from "node:events";

const optional = { collaboration: false, gracefulRecovery: false, crashRecovery: false };
const model = "grok-4.7";
const approved = { source: "subscription", paidFallback: false } as const;
function receipt(key: Settlement): IncludedReceipt {
  return { ...key, at: Date.now(), final: true, allRequestsIncluded: true, grantUsed: false, prepaidUsed: false, additionalCents: 0, autoPurchase: false };
}

function setup(t: TestContext, funding?: "provider" | "subscription", trial?: { id: string; prompt: string }) {
  const workspace = realpathSync.native(mkdtempSync(join(tmpdir(), "ac-scripted-")));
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
    destination: "In-memory ACP responder",
  };
  const db = openDb(":memory:");
  const registry = new Registry(db);
  const billing = new Billing(db);
  const integrations = new Integrations({ billing });
  const slot = new LaunchSlot();
  const methods: string[] = [];
  const prompts: string[] = [];
  const evidence: Partial<SubscriptionEvidence> = {};
  const scenario = {
    ready: true,
    stall: false,
    model,
    workspace,
    session: "example-session",
    missingReceipt: false,
    stopFails: false,
    stops: 0,
    switchAtInit: false,
    conflict: false,
    meta: undefined as object | undefined,
  };
  let respond: (value: object) => void;
  let last: { id: number; promptId: string };
  let key: IncludedOperation;
  let closed: Settlement;
  const { launcher, descriptor } = scriptedGrokSessionLauncher(
    { identity, integrations, registry, db, slot, funding, trial, changed() {} },
    {
      transport: "scripted",
      ready: () => scenario.ready,
      read(op) {
        if (readFileSync(profile, "utf8") !== credential) return;
        if (funding === "provider")
          return { ...identity, at: Date.now(), expires: Date.now() + 5000, authentication: "native", alternateCredentials: false, ...evidence };
        return {
          ...identity,
          operation: op.operation,
          at: Date.now(),
          expires: Date.now() + 5000,
          authentication: "native",
          billingModel: "prepaid",
          onDemandEnabled: false,
          firstPartyIncluded: true,
          allowanceAvailable: true,
          includedOnlyEnforced: true,
          paidFallback: false,
          grantFallback: false,
          autoTopUp: false,
          alternateCredentials: false,
          ...evidence,
        };
      },
      authenticated(op, id) {
        return op === key && id === "example-session" && readFileSync(profile, "utf8") === credential;
      },
      attach(op, input, output) {
        key = op;
        respond = (value) => {
          output.write(JSON.stringify({ jsonrpc: "2.0", ...value }) + "\n");
        };
        input.on("data", (data) => {
          const { id, method, params } = JSON.parse(data.toString());
          methods.push(method);
          switch (method) {
            case "initialize":
              if (scenario.switchAtInit) evidence.signIn = randomUUID();
              if (!scenario.stall) respond({ id, result: { protocolVersion: 1 } });
              break;
            case "session/new":
              assert.deepEqual(params, { cwd: workspace, mcpServers: [] });
              respond({
                id,
                result: {
                  sessionId: scenario.session,
                  cwd: scenario.workspace,
                  models: { currentModelId: scenario.model },
                  _meta: scenario.meta,
                  ...(scenario.conflict && { configOptions: [{ category: "model", currentValue: "auto" }] }),
                },
              });
              break;
            case "session/prompt":
              prompts.push(params.prompt[0].text);
              last = { id, promptId: params._meta.promptId };
              break;
            case "session/cancel":
              respond({ id: last.id, result: { stopReason: "cancelled" } });
              break;
            default:
              assert.fail("Unexpected method");
          }
        });
      },
      async stop() {
        scenario.stops++;
        if (scenario.stopFails) throw Error(credential);
      },
      receipt:
        funding === "provider"
          ? undefined
          : (op) => {
              closed = op;
              return scenario.missingReceipt ? undefined : receipt(op);
            },
    },
  );
  t.after(async () => {
    scenario.stopFails = false;
    await launcher.shutdown();
    db.close();
    rmSync(workspace, { recursive: true, force: true });
  });
  const qualify = (billing = true) => {
    for (const capability of [...coreCapabilities, ...optionalCapabilities, ...(billing ? ["billing" as const] : [])])
      registry.observe({ ...profileQuery(descriptor, capability), value: true, source: { kind: "qualification", id: "test" } });
  };
  const revision = () => launcher.view(true).profile!.revision!;
  const consent = () => launcher.decide({ revision: revision(), accept: true, options: optional });
  const open = () => launcher.open(workspace, revision());
  const start = async () => {
    qualify();
    await consent();
    await open();
    const route = integrations.get("grok-acp")!;
    const id = route.workbench!.list!(1)[0].sessionId;
    return { route, id, send: (text = "owner text") => route.replies!.send(id, text) };
  };
  const chunk = (text: string, promptId = last.promptId) =>
    respond({
      method: "session/update",
      params: {
        sessionId: scenario.session,
        _meta: { promptId },
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } },
      },
    });
  const finish = () => respond({ id: last.id, result: { stopReason: "end_turn" } });
  const pending = () => billing.view([{ id: "grok" }]).providers[0].pending;
  const targets = [{ id: launcher.info.id, billing: launcher.billing }];
  const edit = (enable = true, extra: object = {}) =>
    billing.change(
      { kind: "user" },
      {
        provider: "grok",
        revision: billing.view(targets).revision,
        ...(enable ? { rule: { mode: "provider", monthlyCents: 0, taskCents: 0, stopPercent: 80, sources: [] }, acceptProviderBilling: true } : { rule: null }),
        ...extra,
      },
      targets,
    );
  return {
    edit,
    targets,
    db,
    workspace,
    launcher,
    integrations,
    identity,
    registry,
    descriptor,
    billing,
    qualify,
    revision,
    consent,
    open,
    start,
    methods,
    prompts,
    scenario,
    evidence,
    chunk,
    finish,
    pending,
    key: () => key,
    closed: () => closed,
    fail: () => respond({ id: last.id, error: { code: -32603, message: "connection lost" } }),
    update: (sessionUpdate: string) => respond({ method: "session/update", params: { sessionId: scenario.session, update: { sessionUpdate } } }),
    noticeModel: (model_id: unknown, sessionId = scenario.session) =>
      respond({ method: "_x.ai/session_notification", params: { sessionId, update: { sessionUpdate: "model_changed", model_id } } }),
    signOut: () => writeFileSync(profile, randomUUID()),
    credential,
  };
}

test("desktop API offers the exact provider before launch and keeps billing and execution decisions separate", async (t) => {
  const f = setup(t, "provider");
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
    assert.equal(view.providers.length, 1);
    assert.equal(view.providers[0].providerManaged, true);
    assert.equal(view.providers[0].override, null);
    assert.match(view.providers[0].notes.join(" "), /charge.*overage/i);
    assert.deepEqual(f.integrations.all(), []);
    const change = { provider: "grok", rule: { mode: "provider", monthlyCents: 0, taskCents: 0, sources: [], stopPercent: 80 }, revision: view.revision };
    assert.equal((await call(policy, change)).status, 409);
    assert.equal((await call(policy, { ...change, acceptProviderBilling: true })).status, 200);
    const open = () => call(launch, { id, action: "open", workspace: f.workspace, revision: f.revision() });
    assert.equal((await open()).status, 409);
    f.qualify();
    assert.equal((await open()).status, 409);
    assert.equal((await call(launch + "/profile", { id, decision: { accept: true, revision: f.revision(), options: optional } })).status, 200);
    const response = await open();
    assert.equal(response.status, 200);
    const { key } = await response.json();
    const send = "/api/sessions/" + encodeURIComponent(key) + "/reply";
    assert.equal((await call(send, { text: "owner marker" })).status, 200);
    assert.deepEqual(f.prompts, ["owner marker"]);
    assert.equal((await call(launch, { id, action: "close" })).status, 200);
    assert.equal(f.methods.at(-1), "session/cancel");
    assert.equal((await call(policy)).status, 200);
    assert.equal(f.pending(), 0);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("provider authorization must be explicit, local to the provider and additional to trust", async (t) => {
  const f = setup(t, "provider");
  const listed = f.billing.view(f.targets);
  assert.equal(listed.rule.mode, "subscription");
  assert.match(f.descriptor.disclosure, /Provider Managed.*charge/);
  assert.match(f.descriptor.disclosure, /outside the selected folder/);
  f.qualify();
  await f.consent();
  await assert.rejects(f.open(), /Provider Managed/);
  for (const delta of [
    { provider: null },
    { provider: "claude" },
    { provider: "codex" },
    { provider: "grok-acp" },
    { acceptProviderBilling: false },
    { acceptProviderBilling: undefined },
    { revision: 4 },
  ])
    assert.ok(f.edit(true, delta));
  const change = {
    provider: "grok",
    revision: 0,
    rule: { mode: "provider", monthlyCents: 0, taskCents: 0, stopPercent: 80, sources: [] },
    acceptProviderBilling: true,
  };
  assert.ok(f.billing.change({ kind: "system", component: "test" }, change, f.targets));
  assert.ok(f.billing.change({ kind: "user" }, change, [{ id: "grok" }]));
  assert.deepEqual(f.methods, []);
  assert.equal(f.edit(), undefined);
  assert.ok(f.edit(true, { revision: 0 }));
  assert.equal(f.billing.providerReady("codex", f.launcher.billing), false);
  assert.ok(f.billing.admitQueue("grok", "delivery", f.launcher.billing!));
  assert.ok(f.billing.admitQueue("grok", "question", f.launcher.billing!));
  assert.ok(f.billing.admitQueue("grok", "start", { providerManaged: true }));
  await f.open();
});

for (const outcome of ["complete", "cancel"] as const) {
  test("supervised trial accepts one exact synthetic ACP prompt and never retries after " + outcome, async (t) => {
    const f = setup(t, "provider", { id: "b".repeat(64), prompt: trialPrompt });
    assert.equal(f.edit(), undefined);
    const { route, id, send } = await f.start();
    for (const text of ["owner text", trialPrompt + " ", trialPrompt + "\nAgain", trialPrompt.toLowerCase()]) {
      assert.ok("error" in (await send(text)));
    }
    assert.deepEqual(f.prompts, []);
    const responses = await Promise.all([send(trialPrompt), send(trialPrompt)]);
    assert.equal(responses.filter((r) => "id" in r).length, 1);
    if (outcome === "cancel") assert.ok("id" in (await route.interrupt!.request(id)));
    else {
      f.chunk("AC_GROK_OK_01");
      f.finish();
    }
    await setImmediate();
    assert.equal(route.workbench!.footer!(route.workbench!.list!(1)[0])?.kind, "readonly");
    assert.ok("error" in (await send(trialPrompt)));
    assert.ok("error" in (await send("follow up")));
    assert.deepEqual(f.prompts, [trialPrompt]);
    await f.launcher.close();
    await f.consent();
    await assert.rejects(f.open());
    assert.equal(f.methods.filter((m) => m === "session/new").length, 1);
    assert.equal(f.methods.filter((m) => m === "session/prompt").length, 1);
    assert.equal(f.methods.filter((m) => m === "session/cancel").length, outcome === "cancel" ? 1 : 0);
    const records = new AuditLog(f.db).recent().filter((e) => e.action === "native-trial");
    assert.equal(records.length, 1);
    assert.equal(JSON.stringify(records).includes(trialPrompt), false);
  });
}

test("a failed native trial start burns its attempt, even if the next session would qualify", async (t) => {
  const f = setup(t, "provider", { id: "c".repeat(64), prompt: trialPrompt });
  f.edit();
  f.scenario.conflict = true;
  await assert.rejects(f.start());
  f.scenario.conflict = false;
  await f.consent();
  await assert.rejects(f.open());
  assert.deepEqual(f.methods, ["initialize", "session/new"]);
  assert.deepEqual(f.prompts, []);
});

test("an unsupported sign-in is refused before the single attempt is used", async (t) => {
  const f = setup(t, "provider", { id: "d".repeat(64), prompt: trialPrompt });
  f.edit();
  f.scenario.ready = false;
  await assert.rejects(f.start(), /attempt wasn't used/);
  assert.deepEqual(f.methods, []);
  assert.equal(trialUnused(f.db, "d".repeat(64)), true);
  f.scenario.ready = true;
  await f.consent();
  await f.open();
  assert.equal(trialUnused(f.db, "d".repeat(64)), false);
});

test("the first retry report closes the client and nothing is sent again", async (t) => {
  const f = setup(t);
  const { send } = await f.start();
  assert.ok("id" in (await send("first")));
  f.update("retry_state");
  for (let i = 0; i < 20 && !f.scenario.stops; i++) await setImmediate();
  // The client stops on its own. Nobody pressed Stop or Close.
  assert.equal(f.scenario.stops, 1);
  assert.equal(f.methods.filter((m) => m === "session/cancel").length, 1);
  assert.ok("error" in (await send("later")));
  assert.deepEqual(f.prompts, ["first"]);
});

// The owner's amendment of 22 December 2026 lets the provider's client resend during the first
// trial. It changes nothing here: Connector writes the prompt to the client once.
for (const [outcome, id] of [
  ["an answer", "1"],
  ["a failed request", "2"],
  ["a retry report", "3"],
  ["a stop by the owner", "4"],
] as const)
  test("the trial writes its prompt once and never again after " + outcome, async (t) => {
    const f = setup(t, "provider", { id: id.repeat(64), prompt: trialPrompt });
    f.edit();
    const { send, route, id: session } = await f.start();
    // Only the exact synthetic text starts the turn.
    assert.ok("error" in (await send(trialPrompt + " ")));
    assert.ok("error" in (await send("owner text")));
    assert.deepEqual(f.prompts, []);
    const sent = await send(trialPrompt);
    assert.ok("id" in sent);
    // A duplicate while the turn is running starts nothing.
    assert.ok("error" in (await send(trialPrompt)));
    if (outcome === "an answer") {
      f.chunk("AC_GROK_OK_01");
      f.finish();
    } else if (outcome === "a failed request") f.fail();
    else if (outcome === "a retry report") f.update("retry_state");
    else assert.ok("id" in (await route.interrupt!.request(session)));
    for (let i = 0; i < 20; i++) await setImmediate();
    assert.ok("error" in (await send(trialPrompt)));
    assert.ok("error" in (await send("later")));
    assert.deepEqual(f.prompts, [trialPrompt]);
    assert.equal(f.methods.filter((m) => m === "session/prompt").length, 1);
    // The attempt is spent on every outcome. A new session cannot be opened to send it again.
    assert.equal(trialUnused(f.db, id.repeat(64)), false);
  });

test("Provider Managed admits successive owner messages without inclusion evidence, receipts or paid reservations", async (t) => {
  const f = setup(t, "provider");
  assert.equal(f.edit(), undefined);
  Object.assign(f.evidence, {
    paidFallback: true,
    grantFallback: true,
    onDemandEnabled: true,
    autoTopUp: true,
    allowanceAvailable: false,
    firstPartyIncluded: false,
  });
  const { route, id, send } = await f.start();
  assert.equal(route.workbench?.desktopOnly, true);
  assert.equal(route.billing?.verify, undefined);
  assert.equal(route.billing?.meter, undefined);
  for (const k of ["delivery", "sessions", "tools", "identity", "projectTrust"]) assert.equal(Reflect.get(route, k), undefined);
  assert.equal(f.launcher.view(true).recovery, undefined);
  assert.deepEqual(f.methods, ["initialize", "session/new"]);
  assert.ok("id" in (await send("first secret marker")));
  assert.ok("error" in (await send("overlapping")));
  f.chunk("hel");
  f.chunk("lo");
  f.finish();
  await setImmediate();
  assert.equal(route.workbench!.conversation!(id, 5)!.at(-1)!.text, "hello");
  assert.ok("id" in (await send("second secret marker")));
  assert.ok("id" in (await route.interrupt!.request(id)));
  await setImmediate();
  await f.launcher.close();
  assert.deepEqual(f.prompts, ["first secret marker", "second secret marker"]);
  assert.equal(f.scenario.stops, 1);
  assert.equal(f.closed(), undefined);
  assert.equal(f.pending(), 0);
  assert.equal(f.db.prepare("SELECT count(*) n FROM billing_tasks").get()!.n, 0);
  const events = new AuditLog(f.db).recent();
  assert.ok(events.some((e) => e.action === "billing-start" && e.outcome === "admitted" && e.reason?.includes("provider-controlled")));
  assert.ok(events.some((e) => e.action === "billing-reply" && e.reason?.includes("charges may apply")));
  assert.ok(!JSON.stringify(events).includes("secret marker"));
});

test("closing or failing a supervised session retires only that trust decision, never billing or a newer decision", async (t) => {
  const f = setup(t, "provider");
  assert.equal(f.edit(), undefined);
  await f.start();
  const first = f.revision();
  await f.launcher.close();
  assert.equal(f.launcher.view(true).profile?.consented, false);
  assert.equal(f.billing.providerReady("grok", f.launcher.billing), true);
  await assert.rejects(f.open(), /Review/);
  f.scenario.switchAtInit = true;
  await f.consent();
  await assert.rejects(f.open(), /unconfirmed/);
  assert.equal(f.launcher.view(true).profile?.consented, false);
  await f.consent();
  const current = f.revision();
  f.launcher.profile!.endSupervised(first);
  assert.equal(f.revision(), current);
  assert.equal(f.launcher.view(true).profile?.consented, true);
});

test("an installed launch tells its adapter what ended it, and nothing for an ordinary close", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.now() });
  const workspace = realpathSync.native(mkdtempSync(join(tmpdir(), "ac-installed-")));
  const identity = { workspace, account: "example", tenant: "personal", signIn: "one", model: "example-1" };
  const client = { installationIdentity: "example-file", build: "example-build", configuration: "text only", destination: "Example" };
  const rows = [{ agent: "example", sessionId: "s", cwd: workspace, model: identity.model, reachable: true, state: "idle" }];
  async function opened(reviewMs = 3_600_000) {
    const db = openDb(":memory:");
    const registry = new Registry(db),
      billing = new Billing(db);
    const integrations = new Integrations({ billing });
    const expires = Date.now() + reviewMs;
    const ended: unknown[] = [];
    const { launcher, descriptor } = nativeSessionLauncher({
      ...{ db, registry, integrations, slot: new LaunchSlot(), changed() {}, identity: { ...identity, ...client } },
      ...{ funding: "provider", conversation: "owner", integration: "example", provider: "example" },
      descriptor: {
        id: "example",
        provider: "Example",
        executionEnvironment: "Trusted Local",
        installation: "example.exe",
        harness: "h",
        harnessVersion: "1",
        disclosure: "",
        ...client,
      },
      adapter: {
        transport: "installed",
        read: () => ({ ...identity, ...client, at: Date.now(), expires, authentication: "native", alternateCredentials: false }),
        async connect({ signal, stopReason }) {
          signal.addEventListener("abort", () => ended.push(stopReason!()));
          const replies = { send: () => Promise.reject(Error("private")) };
          return { id: "example", replies, interrupt: {}, workbench: { list: () => rows, conversation: () => [] } } as unknown as AgentIntegration;
        },
        async stop() {},
      },
    });
    t.after(async () => {
      await launcher.shutdown();
      db.close();
    });
    for (const capability of [...coreCapabilities, "billing" as const])
      registry.observe({ ...profileQuery(descriptor, capability), value: true, source: { kind: "qualification", id: "test" } });
    const targets = [{ id: launcher.info.id, billing: launcher.billing }];
    const rule = { mode: "provider", monthlyCents: 0, taskCents: 0, stopPercent: 80, sources: [] };
    const { revision } = billing.view(targets);
    assert.equal(billing.change({ kind: "user" }, { provider: "example", revision, rule, acceptProviderBilling: true }, targets), undefined);
    const consent = (accept: boolean) => launcher.decide({ revision: launcher.view(true).profile!.revision!, accept, ...(accept && { options: optional }) });
    await consent(true);
    await launcher.open(workspace, launcher.view(true).profile!.revision!);
    return { launcher, ended, withdraw: () => consent(false), send: () => integrations.get("example")!.replies!.send("s", "hello") };
  }
  t.after(() => rmSync(workspace, { recursive: true, force: true }));

  const time = await opened();
  t.mock.timers.tick(59_999);
  assert.deepEqual(time.ended, []);
  t.mock.timers.tick(1);
  assert.deepEqual(time.ended, ["session-limit"]);
  const review = await opened(10_000);
  t.mock.timers.tick(10_000);
  assert.deepEqual(review.ended, ["review-expired"]);
  const trust = await opened();
  await trust.withdraw();
  assert.deepEqual(trust.ended, ["authority-lost"]);
  const message = await opened();
  assert("error" in (await message.send()));
  assert.deepEqual(message.ended, ["send-failed"]);
  const closed = await opened();
  await closed.launcher.close();
  assert.deepEqual(closed.ended, [undefined]);
});

test("Provider Managed never clears a pending subscription operation or permits fallback to another route", async (t) => {
  const f = setup(t, "provider");
  const key = { provider: "grok", operation: randomUUID(), scope: "test" };
  assert.equal(f.billing.beginIncluded(key, approved), undefined);
  assert.match(f.edit()!, /outstanding/);
  await assert.rejects(f.start());
  assert.deepEqual(f.methods, []);
  assert.equal(f.pending(), 1);
  const strict = setup(t);
  assert.equal(
    strict.billing.change(
      { kind: "user" },
      { provider: "grok", revision: 0, rule: { mode: "provider", monthlyCents: 0, taskCents: 0, stopPercent: 80, sources: [] }, acceptProviderBilling: true },
      f.targets,
    ),
    undefined,
  );
  await assert.rejects(strict.start(), /unconfirmed/);
  assert.deepEqual(strict.methods, []);
});

test("changing another provider preserves a session, revoking and restoring this one invalidates it", async (t) => {
  const f = setup(t, "provider");
  assert.equal(f.edit(), undefined);
  const { send } = await f.start();
  const { revision, rule } = f.billing.view([]);
  assert.equal(f.billing.change({ kind: "user" }, { provider: "other", revision, rule }, [{ id: "other" }]), undefined);
  assert.ok("id" in (await send()));
  f.finish();
  await setImmediate();
  assert.equal(f.edit(false), undefined);
  assert.equal(f.edit(), undefined);
  assert.ok("error" in (await send()));
  assert.equal(f.prompts.length, 1);
});

for (const what of ["withdrawal", "account", "model", "stale sign-in", "API override", "billing qualification", "audit"]) {
  test("Provider Managed fails closed after " + what, async (t) => {
    const f = setup(t, "provider");
    assert.equal(f.edit(), undefined);
    const { send } = await f.start();
    if (what === "withdrawal") await f.launcher.decide({ revision: f.revision(), accept: false });
    if (what === "account") f.evidence.account = "new";
    if (what === "model") f.evidence.model = "auto";
    if (what === "stale sign-in") f.evidence.at = 1;
    if (what === "API override") f.evidence.alternateCredentials = true;
    if (what === "billing qualification")
      f.registry.observe({ ...profileQuery(f.descriptor, "billing"), value: false, source: { kind: "qualification", id: "test" } });
    if (what === "audit") f.db.exec("DROP TABLE audit_log");
    assert.ok("error" in (await send()));
    assert.deepEqual(f.prompts, []);
  });
}

test("withdrawing supervised consent during initialize burns the attempt without creating a session", async (t) => {
  const f = setup(t, "provider", { id: "a".repeat(64), prompt: trialPrompt });
  f.edit();
  f.qualify();
  await f.consent();
  f.scenario.stall = true;
  const opening = assert.rejects(f.open());
  await setImmediate();
  assert.deepEqual(f.methods, ["initialize"]);
  await f.launcher.decide({ revision: f.revision(), accept: false });
  await opening;
  assert.equal(f.scenario.stops, 1);
  assert.equal(f.launcher.view(true).profile?.consented, false);
  f.scenario.stall = false;
  await f.consent();
  await assert.rejects(f.open());
  assert.deepEqual(f.methods, ["initialize"]);
  assert.equal(f.integrations.get("grok-acp"), undefined);
});

test("supervised withdrawal suppresses late chunks and cannot repeat a prompt during failed cleanup", async (t) => {
  const f = setup(t, "provider", { id: "d".repeat(64), prompt: trialPrompt });
  f.edit();
  const { send, route, id } = await f.start();
  await send(trialPrompt);
  f.chunk("before");
  f.scenario.stopFails = true;
  await assert.rejects(f.launcher.decide({ revision: f.revision(), accept: false }), /cleanup/);
  f.chunk("forbidden");
  assert.doesNotMatch(JSON.stringify(route.workbench!.conversation!(id, 100) ?? []), /forbidden/);
  assert.equal(f.launcher.view(true).profile?.consented, false);
  assert.ok("error" in (await send(trialPrompt)));
  f.scenario.stopFails = false;
  await f.launcher.close();
  assert.equal(f.integrations.get(route.id), undefined);
  assert.deepEqual(f.methods, ["initialize", "session/new", "session/prompt", "session/cancel"]);
  assert.deepEqual(f.prompts, [trialPrompt]);
});

test("a billing withdrawal during a stream cancels and retains ownership until cleanup succeeds", async (t) => {
  const f = setup(t, "provider");
  f.edit();
  const { send, route, id } = await f.start();
  await send();
  const row = route.workbench!.list!(1, id)[0];
  assert.equal(row.state, "running");
  f.scenario.stopFails = true;
  assert.equal(f.edit(false), undefined);
  f.chunk("late");
  assert.deepEqual(f.methods, ["initialize", "session/new", "session/prompt", "session/cancel"]);
  await assert.rejects(f.launcher.close(), /cleanup/);
  assert.ok(f.integrations.get(route.id));
  f.scenario.stopFails = false;
  await f.launcher.close();
  assert.equal(f.integrations.get(route.id), undefined);
  assert.equal(f.pending(), 0);
});

test("one desktop owner prompt reaches the authenticated scripted session and streams correlated text", async (t) => {
  const f = setup(t);
  const { route, id, send } = await f.start();
  assert.equal(f.pending(), 1);
  assert.equal(route.workbench!.desktopOnly, true);
  for (const k of ["sessions", "identity", "delivery", "tools", "requests"]) assert.equal(Reflect.get(route, k), undefined);
  assert.equal(f.launcher.view(true).recovery, undefined);
  await assert.rejects(f.launcher.recover("forged"));
  assert.ok("error" in (await route.replies!.send("wrong", "text")));
  assert.ok("error" in (await send("/command")));
  assert.ok("error" in (await send("  ")));
  const sent = await Promise.all([send("hello owner"), send("concurrent")]);
  assert.equal(sent.filter((s) => "id" in s).length, 1);
  assert.deepEqual(f.prompts, ["hello owner"]);
  const transcript = () => route.workbench!.conversation!(id, 10)!.map((i) => i.text);
  f.chunk("ignore", "unrelated");
  f.chunk("first ");
  assert.deepEqual(transcript(), ["hello owner", "first "]);
  f.chunk("second");
  f.finish();
  await setImmediate();
  assert.deepEqual(transcript(), ["hello owner", "first second"]);
  assert.ok("error" in (await send()));
  assert.equal(f.pending(), 1);
  await f.launcher.close();
  assert.equal(f.integrations.get(route.id), undefined);
  assert.equal(f.pending(), 0);
  assert.equal(f.scenario.stops, 1);
  assert.deepEqual(f.methods, ["initialize", "session/new", "session/prompt"]);
  const audit = JSON.stringify(new AuditLog(f.db).recent());
  for (const value of [f.credential, "hello owner", "first second", f.identity.signIn]) assert.equal(audit.includes(value), false);
  assert.equal(f.launcher.view(true).profile?.consented, false);
  await assert.rejects(f.open(), /Review/);
});

test("billing qualification and explicit revision-bound consent are mandatory and independent", async (t) => {
  const f = setup(t);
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
  await f.launcher.decide({ accept: false, revision: f.revision() });
  await assert.rejects(f.open());
  assert.deepEqual(f.methods, []);
});

test("an unrelated unresolved Registry result cannot supply a missing billing qualification", async (t) => {
  const f = setup(t);
  f.qualify(false);
  const other = f.registry.resolve(profileQuery({ ...f.descriptor, installationIdentity: "other" }, "billing"));
  const original = { ...other };
  try {
    try {
      Object.assign(other, { status: "resolved", value: true });
    } catch (e) {
      assert.ok(e instanceof TypeError);
    }
    await assert.rejects(f.consent(), /qualified/);
    assert.equal(f.methods.length, 0);
  } finally {
    if (!Object.isFrozen(other)) {
      Object.assign(other, original);
      if (!Object.hasOwn(original, "value")) delete other.value;
    }
  }
});

test("a switch after asynchronous billing verification still prevents the write", async (t) => {
  const f = setup(t);
  const { send } = await f.start();
  const pending = send();
  f.evidence.signIn = randomUUID();
  assert.ok("error" in (await pending));
  assert.deepEqual(f.prompts, []);
});

test("pending subscription evidence survives a closed ledger and settles only against its own operation", (t) => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "ac-included-")));
  const file = join(root, "test.db");
  let db = openDb(file);
  t.after(() => {
    db.close();
    rmSync(root, { recursive: true, force: true });
  });
  const key = { provider: "test", scope: "installation", operation: randomUUID() };
  const billing = new Billing(db);
  assert.ok(billing.beginIncluded(key, { source: "unknown" }));
  assert.ok(billing.beginIncluded(key, { source: "api", currency: "USD" }));
  assert.equal(billing.beginIncluded(key, approved), undefined);
  const closed = billing.finishIncluded(key);
  assert.equal(billing.includedCurrent(key), false);
  db.close();
  db = openDb(file);
  const restarted = new Billing(db);
  const next = { ...key, operation: randomUUID() };
  assert.ok(restarted.beginIncluded(next, approved));
  assert.equal(restarted.reconcileIncluded(receipt(closed)), true);
  assert.equal(restarted.beginIncluded(next, approved), undefined);
  assert.equal(restarted.reconcileIncluded(receipt(closed)), false);
});

for (const [name, patch] of Object.entries({
  "unknown account": { account: "" },
  "wrong workspace": { tenant: "other" },
  stale: { at: Date.now() - 12000 },
  future: { at: Number.MAX_SAFE_INTEGER },
  expired: { expires: 1 },
  installation: { installationIdentity: "other" },
  "changed build": { build: "new" },
  configuration: { configuration: "other" },
  "wrong operation": { operation: "wrong" },
  model: { model: "auto" },
  "API override": { alternateCredentials: true },
  "unknown authentication": { authentication: "unknown" },
  "unverified billing architecture": { billingModel: "unknown" },
  "legacy on-demand": { billingModel: "on-demand", onDemandEnabled: true },
  "third party": { firstPartyIncluded: false },
  exhausted: { allowanceAvailable: false },
  "top-up": { autoTopUp: true },
  "unknown enforcement": { includedOnlyEnforced: undefined },
  "paid fallback": { paidFallback: true },
  "promotional grant": { grantFallback: true },
  destination: { destination: "elsewhere" },
})) {
  test("before bootstrap deny " + name, async (t) => {
    const f = setup(t);
    Object.assign(f.evidence, patch);
    await assert.rejects(f.start(), /unconfirmed/);
    assert.deepEqual(f.methods, []);
    assert.equal(f.pending(), 0);
  });
}

for (const [name, patch] of Object.entries({
  model: { model: "auto" },
  workspace: { workspace: "wrong" },
  session: { session: "foreign" },
  "metadata session": { meta: { sessionId: "foreign" } },
  "metadata workspace": { meta: { currentWorkingDirectory: tmpdir() } },
  "malformed metadata workspace": { meta: { currentWorkingDirectory: null } },
  "detail session": { meta: { "x.ai/sessionDetail": { sessionId: "foreign" } } },
  "detail workspace": { meta: { "x.ai/sessionDetail": { cwd: "other" } } },
  "unexpected replay": { meta: { "x.ai/resumeQuality": { replay_disposition: "partial" } } },
  identity: { switchAtInit: true },
})) {
  test("abort handshake on wrong " + name, async (t) => {
    const f = setup(t);
    Object.assign(f.scenario, patch);
    await assert.rejects(f.start());
    if (name === "identity") assert.deepEqual(f.methods, ["initialize"]);
    assert.equal(f.scenario.stops, 1);
    assert.equal(f.integrations.get("grok-acp"), undefined);
    assert.deepEqual(f.prompts, []);
  });
}

for (const change of ["identity", "sign out", "sign-in epoch", "expired", "billing", "qualification", "withdraw"]) {
  test("revalidate at dispatch after " + change, async (t) => {
    const f = setup(t);
    const { send } = await f.start();
    if (change === "identity") f.evidence.account = "other";
    if (change === "sign out") f.signOut();
    if (change === "sign-in epoch") f.evidence.signIn = randomUUID();
    if (change === "expired") f.evidence.expires = Date.now();
    if (change === "qualification")
      f.registry.observe({ ...profileQuery(f.descriptor, "billing"), value: false, source: { kind: "qualification", id: "test" } });
    if (change === "billing") {
      const view = f.billing.view([]);
      assert.equal(f.billing.change({ kind: "user" }, { provider: null, revision: view.revision, rule: view.rule }, []), undefined);
    }
    if (change === "withdraw") await f.launcher.decide({ accept: false, revision: f.revision() });
    assert.ok("error" in (await send()));
    Object.assign(f.evidence, f.identity);
    assert.ok("error" in (await send()));
    assert.deepEqual(f.prompts, []);
  });
}

test("cancellation stops once, keeps a durable hold on missing settlement and permits late reconciliation", async (t) => {
  const f = setup(t);
  f.scenario.missingReceipt = true;
  const { route, id, send } = await f.start();
  await send();
  f.chunk("partial");
  const result = await route.interrupt!.request(id);
  assert.ok("id" in result);
  await setImmediate();
  assert.equal(route.interrupt!.status(id, result.id)?.state, "stopped");
  assert.equal(f.methods.filter((m) => m === "session/cancel").length, 1);
  await f.launcher.close();
  assert.equal(f.pending(), 1);
  const restarted = new Billing(f.db);
  assert.ok(restarted.beginIncluded({ ...f.key(), operation: randomUUID() }, approved));
  const final = receipt(f.closed());
  for (const invalid of [
    { operation: "wrong" },
    { scope: "wrong" },
    { provider: "other" },
    { at: 1 },
    { at: Date.now() + 60000 },
    { final: false },
    { grantUsed: true },
    { prepaidUsed: true },
    { additionalCents: 1 },
    { autoPurchase: true },
    { allRequestsIncluded: false },
  ]) {
    assert.equal(restarted.reconcileIncluded({ ...final, ...invalid }), false);
    assert.equal(f.pending(), 1);
  }
  assert.equal(restarted.reconcileIncluded(final), true);
  assert.equal(f.pending(), 0);
  assert.equal(restarted.reconcileIncluded(final), false);
});

test("a bootstrap receipt cannot clear an active or subsequently closed operation", async (t) => {
  const f = setup(t);
  f.scenario.missingReceipt = true;
  const { send } = await f.start();
  const early = receipt({ ...f.key(), settlement: randomUUID() });
  assert.equal(f.billing.reconcileIncluded(early), false);
  assert.ok(f.billing.beginIncluded({ ...f.key(), operation: randomUUID() }, approved));
  await send();
  const closing = f.launcher.close();
  assert.equal(f.billing.reconcileIncluded(early), false);
  await closing;
  assert.equal(f.billing.reconcileIncluded({ ...early, at: Date.now() }), false);
  assert.equal(f.billing.reconcileIncluded(receipt(f.closed())), true);
});

test("conflicting model selectors cannot create a session", async (t) => {
  const f = setup(t);
  f.scenario.conflict = true;
  await assert.rejects(f.start());
  assert.deepEqual(f.prompts, []);
});

for (const streaming of [false, true]) {
  for (const [reason, value, session] of [
    ["different", "grok-unapproved"],
    ["missing", undefined],
    ["malformed", {}],
    ["unrelated session", model, "other"],
  ] as const) {
    test(
      "revoke supervised session " + (streaming ? "during a turn" : "before dispatch") + " on provider model notice with " + reason + " identity",
      async (t) => {
        const f = setup(t, "provider");
        f.edit();
        f.scenario.meta = { currentWorkingDirectory: f.workspace };
        const { send } = await f.start();
        f.noticeModel(model);
        if (streaming) {
          assert.ok("id" in (await send("first")));
          f.chunk("partial");
        }
        f.noticeModel(value, session);
        f.noticeModel(model);
        assert.ok("error" in (await send("later")));
        await f.launcher.close();
        assert.equal(f.scenario.stops, 1);
        assert.deepEqual(f.prompts, streaming ? ["first"] : []);
        assert.equal(f.methods.filter((m) => m === "session/cancel").length, streaming ? 1 : 0);
      },
    );
  }
}

test("a configuration change outside an active prompt closes the supervised route", async (t) => {
  const f = setup(t);
  const { send } = await f.start();
  f.update("config_option_update");
  assert.ok("error" in (await send()));
  assert.deepEqual(f.prompts, []);
});

for (const reason of ["withdraw", "close", "tool_call", "account switch"]) {
  test("cancel once before tearing down a stream on " + reason, async (t) => {
    const f = setup(t);
    const { send } = await f.start();
    await send();
    f.chunk("partial");
    if (reason === "withdraw") await f.launcher.decide({ accept: false, revision: f.revision() });
    if (reason === "tool_call") f.update("tool_call");
    if (reason === "account switch") {
      f.evidence.tenant = "other";
      f.chunk("ignored");
    }
    await f.launcher.close();
    assert.deepEqual(f.methods, ["initialize", "session/new", "session/prompt", "session/cancel"]);
    assert.equal(f.scenario.stops, 1);
  });
}

test("stop during initialization and retry unconfirmed cleanup before releasing ownership", async (t) => {
  const f = setup(t);
  f.scenario.stall = true;
  f.qualify();
  await f.consent();
  const opening = assert.rejects(f.open());
  await setImmediate();
  assert.deepEqual(f.methods, ["initialize"]);
  await f.launcher.close();
  await opening;
  assert.equal(f.scenario.stops, 1);
  f.scenario.stall = false;
  await f.consent();
  await f.open();
  f.scenario.stopFails = true;
  await assert.rejects(f.launcher.close(), { message: "Native cleanup is unconfirmed. Retry Close." });
  assert.equal(f.pending(), 1);
  assert.ok(f.integrations.get("grok-acp"));
  f.scenario.stopFails = false;
  await f.launcher.close();
  assert.equal(f.pending(), 0);
  assert.equal(f.integrations.get("grok-acp"), undefined);
});
