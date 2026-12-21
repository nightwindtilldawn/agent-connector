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
import { scriptedGrokSubscription } from "../src/grok-subscription.ts";
import { AuditLog } from "../src/messaging/audit.ts";
import { Integrations } from "../src/messaging/integration.ts";
import type { SubscriptionEvidence } from "../src/native-subscription.ts";
import { Registry } from "../src/registry/registry.ts";
import { LaunchSlot } from "../src/session-launcher.ts";

const optional = { collaboration: false, gracefulRecovery: false, crashRecovery: false };
const model = "grok-4.7";
const approved = { source: "subscription", paidFallback: false } as const;
function receipt(key: Settlement): IncludedReceipt {
  return { ...key, at: Date.now(), final: true, allRequestsIncluded: true, grantUsed: false, prepaidUsed: false, additionalCents: 0, autoPurchase: false };
}

function setup(t: TestContext) {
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
  const { launcher, descriptor } = scriptedGrokSubscription(
    { identity, integrations, registry, db, slot, changed() {} },
    {
      transport: "scripted",
      read(op) {
        if (readFileSync(profile, "utf8") !== credential) return;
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
      receipt(op) {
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
  return {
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
    update: (sessionUpdate: string) => respond({ method: "session/update", params: { sessionId: scenario.session, update: { sessionUpdate } } }),
    signOut: () => writeFileSync(profile, randomUUID()),
    credential,
  };
}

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
  await assert.rejects(f.open(), /unavailable/);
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
