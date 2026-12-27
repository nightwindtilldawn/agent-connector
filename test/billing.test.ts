import { operationOf } from "../src/operation-registry.ts";
import { threshold } from "../src/billing-types.ts";
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { setImmediate } from "node:timers/promises";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Billing, type BillingProof } from "../src/billing.ts";
import type { Meter, Reading } from "../src/billing-meter.ts";
import type { Rule } from "../src/billing-types.ts";
import { DatabaseSync } from "node:sqlite";
import { migrate, MIGRATIONS } from "../src/migrations.ts";
import { openDb } from "../src/db.ts";
import { AuditLog } from "../src/messaging/audit.ts";
import { workbenchIntegrations } from "../src/messaging/integrations/index.ts";
import { codexIntegration } from "../src/messaging/integrations/codex.ts";
import { claudeIntegration } from "../src/messaging/integrations/claude.ts";
import { ClaudeChannel } from "../src/claude-channel.ts";
import { Integrations, type AgentIntegration } from "../src/messaging/integration.ts";

const owner = { kind: "user" } as const;
const strict: Rule = { mode: "strict", monthlyCents: 100, taskCents: 60, stopPercent: 80, sources: ["credits"] };
const monitored: Rule = { ...strict, mode: "monitored" };
const included = { source: "subscription", paidFallback: false } as const;
const local = { source: "local", remoteFallback: false } as const;
const max: BillingProof = { source: "credits", currency: "USD", enforcedMaximumCents: 60 };
function fixture(t: TestContext, db = openDb(":memory:")) {
  t.after(() => {
    if (db.isOpen) db.close();
  });
  const policy = new Billing(db);
  const runs: string[] = [],
    cancelled: string[] = [];
  let proof: BillingProof = max;
  const samples = new Map<string, Partial<Reading>>();
  const meter: Meter = {
    sources: ["credits", "api"],
    guaranteed: ["credits"],
    async read(id) {
      return { id, source: "credits", currency: "USD", kind: "estimate", cents: 0, at: Date.now(), ...samples.get(id) };
    },
    async cancel(id) {
      cancelled.push(id);
    },
  };
  const adapter: AgentIntegration = {
    id: "future",
    billing: { meter, verify: () => proof },
    delivery: {
      availability: () => ({ ok: true, needsWake: false }),
      observe: () => "unknown",
      async dispatch(_, __, options) {
        runs.push(options.billingId!);
        return { state: "queued" };
      },
    },
    replies: {
      status: () => undefined,
      send(_, __, id) {
        runs.push(id!);
        return { id: "sent" };
      },
    },
  };
  const registry = new Integrations({ billing: policy }).register(adapter).register({ id: "other" });
  const target = registry.get("future")!;
  const view = () => policy.view(registry.all());
  const state = () => view().providers[0];
  const edit = (body: object) => policy.change(owner, { revision: view().revision, ...body }, registry.all());
  const save = (rule: Rule | null, provider: string | null = null) =>
    assert.equal(edit({ rule, provider, ...(rule?.mode === "monitored" ? { acceptOvershoot: true } : {}) }), undefined);
  return {
    db,
    policy,
    registry,
    runs,
    cancelled,
    meter,
    adapter,
    samples,
    view,
    state,
    edit,
    save,
    proof: (p: BillingProof) => {
      proof = p;
    },
    reply: () => target.replies!.send("s", "concealed"),
    deliver: () => target.delivery!.dispatch("s", { text: "concealed", id: "message" }, { mayWake: false }),
  };
}
function clock(t: TestContext) {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.UTC(2026, 0, 1) });
  return async (ms = 1000) => {
    t.mock.timers.tick(ms);
    await setImmediate();
  };
}
test("a policy write aborted by SQLite reports the cause and rolls back the edit", (t) => {
  const f = fixture(t);
  const before = f.view();
  f.db.exec("CREATE TRIGGER abort_edit BEFORE INSERT ON audit_log BEGIN SELECT RAISE(ROLLBACK, 'audit unavailable'); END");
  assert.throws(() => f.save(strict), /audit unavailable/);
  assert.equal(f.db.isTransaction, false);
  assert.deepEqual(f.view(), before);
});

test("default, opt-in, explicit overrides and owner-only control", async (t) => {
  const f = fixture(t);
  assert.equal(f.view().rule.mode, "subscription");
  assert.equal(f.policy.refuse("future", "task", included), undefined);
  assert.ok(f.policy.refuse("future", "task", local));
  assert.ok("error" in (await f.reply()));
  assert.ok(f.edit({ provider: null, rule: monitored }));
  assert.ok(f.edit({ provider: "future", rule: monitored, acceptOvershoot: false }));
  assert.ok(
    f.policy.change(
      { kind: "agent-session", sessionId: "s", workspace: null, trust: "verified", agent: "future", evidence: [] },
      { revision: 0, rule: monitored, provider: null, acceptOvershoot: true },
      f.registry.all(),
    ),
  );
  for (const delta of [
    { mode: "open" },
    { monthlyCents: -1 },
    { monthlyCents: 1.5 },
    { taskCents: 101 },
    { taskCents: NaN },
    { stopPercent: 100 },
    { stopPercent: 0 },
    { sources: ["other"] },
    { sources: ["api", "api"] },
    { max: 20 },
  ]) {
    assert.ok(f.edit({ provider: null, rule: { ...strict, ...delta } }));
  }
  assert.equal(f.view().revision, 0);
  f.save(strict, "future");
  assert.equal(f.policy.refuse("future", "task", local), undefined);
  assert.ok(f.policy.refuse("other", "task", local));
  f.save(null, "future");
  assert.ok(f.policy.refuse("future", "task", local));
  assert.ok(f.edit({ provider: "bogus", rule: strict }));
  f.save(monitored);
  assert.equal(f.view().rule.mode, "monitored");
  assert.ok(f.edit({ provider: null, rule: strict, revision: 0 }));
});
test("owner dispatch requires a durable handoff and retains uncertain or thrown delivery outcomes", async (t) => {
  const f = fixture(t);
  f.proof(included);
  const send = f.registry.get("future")!.replies!.send;
  const failed = Object.assign(() => undefined, {
    record: () => {
      throw Error("synthetic storage failure");
    },
  });
  assert.ok("error" in (await send("s", "concealed", undefined, undefined, failed)));
  assert.equal(f.runs.length, 0);
  const outcomes: boolean[] = [];
  for (const throws of [false, true]) {
    const adapter = {
      ...f.adapter,
      replies: {
        status: () => undefined,
        send: () => {
          if (throws) throw Error("after dispatch");
          return { error: "no answer", uncertain: true };
        },
      },
    };
    const target = f.policy.guard(adapter, undefined, () => (_id, uncertain) => {
      outcomes.push(!!uncertain);
    });
    const reply = async () => target.replies!.send("s", "concealed");
    if (throws) await assert.rejects(reply, /after dispatch/);
    else assert.ok("error" in (await reply()));
  }
  assert.deepEqual(outcomes, [true, true]);
});

test("a leader changes during the billing read: neither a reservation nor an owner prompt leaves", async (t) => {
  const f = fixture(t);
  f.save(strict);
  let current = true;
  const queued = f.registry.get("future")!.replies!.send("s", "concealed", undefined, undefined, () => (current ? undefined : "Leader changed"));
  current = false;
  assert.deepEqual(await queued, { error: "Leader changed" });
  assert.deepEqual(f.runs, []);
  assert.equal(f.db.prepare("SELECT count(*) n FROM billing_tasks").get()!.n, 0);
});

test("strict requires a complete guaranteed ceiling and the specific source", async (t) => {
  const tick = clock(t),
    f = fixture(t);
  f.save(strict);
  f.proof({ source: "credits", currency: "USD" });
  assert.ok("error" in (await f.reply()));
  f.proof({ ...max, enforcedMaximumCents: 61 });
  assert.ok("error" in (await f.reply()));
  f.proof({ ...max, source: "api" });
  assert.ok("error" in (await f.reply()));
  f.proof(max);
  const results = await Promise.all(Array.from({ length: 8 }, (_, i) => (i % 2 ? f.reply() : f.deliver())));
  assert.equal(results.length, 8);
  assert.equal(f.runs.length, 1);
  assert.equal(f.state().reserved, 60);
  f.samples.set(f.runs[0], { kind: "actual", cents: 23 });
  await tick();
  assert.equal(f.state().charged, 23);
  assert.equal(f.state().reserved, 0);
  assert.equal((await f.deliver()).state, "queued");
  f.samples.set(f.runs[1], { kind: "actual", cents: 64 });
  await tick();
  assert.equal(f.state().blocked, true);
  assert.ok(!JSON.stringify(new AuditLog(f.db).recent()).includes("concealed"));
});
test("monitored reservations stop at the safety margin and settle the full overshoot exactly once", async (t) => {
  const tick = clock(t),
    f = fixture(t);
  f.save(monitored);
  f.proof({ source: "credits", currency: "USD" });
  await Promise.all([f.deliver(), f.reply(), f.reply()]);
  assert.equal(f.runs.length, 2);
  assert.equal(f.state().reserved, 100);
  const [first, second] = f.runs;
  f.samples.set(first, { cents: 47 });
  f.samples.set(second, { cents: 31 });
  await tick();
  assert.equal(f.cancelled.length, 0);
  f.samples.set(first, { cents: 48 });
  f.samples.set(second, { cents: 32 });
  await tick();
  assert.deepEqual(new Set(f.cancelled), new Set(f.runs));
  assert.ok(f.state().blocked);
  f.samples.set(first, { kind: "actual", cents: 92 });
  f.samples.set(second, { kind: "actual", cents: 17 });
  await tick(5000);
  await tick(5000);
  assert.equal(f.state().charged, 109);
  assert.equal(f.state().reserved, 0);
  assert.ok("error" in (await f.reply()));
  assert.equal(f.cancelled.length, 2);
  assert.ok(new AuditLog(f.db).recent().some((r) => r.outcome === "overspent"));
});
test("stale, inconsistent or unavailable usage cannot admit or keep paid work", async (t) => {
  const tick = clock(t),
    f = fixture(t);
  f.save(monitored);
  const read = f.meter.read;
  for (const bad of [
    { at: Date.now() - 10000 },
    { at: Date.now() + 1 },
    { id: "wrong" },
    { currency: "EUR" },
    { source: "api" },
    { kind: "actual" },
    { cents: 0.5 },
    { cents: 1 },
    { cents: NaN },
  ]) {
    f.meter.read = async (id, signal) => ({ ...(await read(id, signal)), ...bad }) as Reading;
    assert.ok("error" in (await f.reply()));
  }
  f.meter.read = read;
  await f.reply();
  f.meter.read = async () => {
    throw Error("unavailable");
  };
  await tick();
  assert.deepEqual(f.cancelled, f.runs);
  f.meter.read = read;
  assert.ok("error" in (await f.reply()));
  assert.equal(f.state().reserved, 60);
});
test("a hung read triggers targeted cancellation and keeps the reservation", async (t) => {
  const tick = clock(t),
    f = fixture(t);
  f.save(monitored);
  await f.reply();
  f.meter.read = async () => new Promise(() => {});
  await tick();
  await tick(3000);
  assert.deepEqual(f.cancelled, f.runs);
  assert.ok(f.state().blocked);
});
test("policy withdrawal cancels active work even if quickly restored", async (t) => {
  const tick = clock(t),
    f = fixture(t);
  f.save(monitored);
  await f.reply();
  f.save({ ...strict, mode: "subscription" });
  f.save(monitored);
  await tick();
  assert.deepEqual(f.cancelled, f.runs);
  assert.equal(f.state().reserved, 60);
});
test("a restart retains pending exposure and cancels the specific task before reconciliation", async (t) => {
  const tick = clock(t),
    dir = mkdtempSync(join(tmpdir(), "ac-billing-"));

  const path = join(dir, "ledger.db");
  const f = fixture(t, openDb(path));
  f.save(monitored);
  await f.reply();
  f.db.close();
  t.mock.timers.reset();
  clock(t);
  const restart = fixture(t, openDb(path));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  await setImmediate();
  assert.deepEqual(restart.cancelled, f.runs);
  assert.ok("error" in (await restart.reply()));
  restart.samples.set(f.runs[0], { kind: "actual", cents: 22 });
  await tick();
  assert.equal(restart.state().charged, 22);
  assert.equal(restart.state().reserved, 0);
});
test("month rollover waits for pending receipts and attributes them to admission month", async (t) => {
  const tick = clock(t),
    f = fixture(t);
  f.save(monitored);
  await f.reply();
  t.mock.timers.setTime(Date.UTC(2026, 1, 1));
  assert.ok("error" in (await f.reply()));
  await tick();
  f.samples.set(f.runs[0], { kind: "actual", cents: 12 });
  await tick(5000);
  assert.equal(f.state().charged, 0);
  assert.ok("id" in (await f.reply()));
});
test("audit failure rolls back policy and reservations", async (t) => {
  const f = fixture(t);
  f.save(strict);
  f.db.exec("CREATE TRIGGER stop_audit BEFORE INSERT ON audit_log BEGIN SELECT RAISE(ABORT,'audit failure'); END");
  assert.throws(() => f.save(monitored), /audit failure/);
  assert.equal(f.view().rule.mode, "strict");
  assert.deepEqual(await f.reply(), { error: "Billing ledger unavailable. No turn was dispatched." });
  f.proof(included);
  assert.deepEqual(await f.deliver(), { state: "refused", reason: "Billing ledger unavailable. No turn was dispatched." });
  assert.equal(f.state().reserved, 0);
  assert.equal(f.runs.length, 0);
});
test("real queues cannot prove a spending ceiling, even with an owner limit", async () => {
  const db = openDb(":memory:"),
    policy = new Billing(db);
  const channel = new ClaudeChannel("unused");
  const registry = workbenchIntegrations(db, { claude: channel, deepseek: channel, antigravity: channel });
  const all = registry.all();
  assert.equal(policy.view(all).providers.filter((p) => p.id === "grok").length, 1);
  for (const rule of [{ ...strict, mode: "subscription" }, strict, monitored]) {
    assert.equal(
      policy.change(owner, { revision: policy.view(all).revision, provider: null, rule, ...(rule.mode === "monitored" ? { acceptOvershoot: true } : {}) }, all),
      undefined,
    );
    for (const id of ["codex", "claude", "deepseek", "antigravity"]) {
      const i = registry.get(id)!;
      const result = await i.replies!.send("s", "hidden");
      assert.ok("error" in result && /Billing/.test(result.error));
      if (id === "antigravity") assert.equal(i.delivery, undefined);
      else assert.equal((await i.delivery!.dispatch("s", { id: "1", text: "hidden" }, { mayWake: false })).state, "refused");
    }
  }
  db.close();
});

test("DeepSeek plugin presence never offers replies or a Provider Managed override", async (t) => {
  const { db, policy } = fixture(t);
  const registry = workbenchIntegrations(db, { deepseek: new ClaudeChannel("unused") });
  const all = registry.all();
  const dsh = registry.get("deepseek")!;
  for (const reachable of [false, true]) {
    for (const state of ["idle", "running", "closed"]) {
      const footer = dsh.workbench!.footer!({ reachable, state } as any);
      if (reachable) {
        assert.equal(footer?.kind, "readonly");
        assert.match(footer.title, /Continue in DeepSeek Harness/);
      } else {
        assert.equal(footer?.kind, "offline");
        assert.match(footer.title, /Replies stay disabled/);
        assert.doesNotMatch(footer.title, /open it there to reply/i);
      }
    }
  }
  const before = policy.view(all);
  assert.equal(before.providers.find((p) => p.id === "deepseek")?.providerManaged, false);
  assert.ok(policy.change(owner, { provider: "deepseek", revision: before.revision, rule: delegatedRule, acceptProviderBilling: true }, all));
  assert.equal(policy.view(all).revision, before.revision);
  assert.ok("error" in (await dsh.replies!.send("s", "hidden")));
  assert.equal((await dsh.delivery!.dispatch("s", { id: "1", text: "hidden" }, { mayWake: false })).state, "refused");
});

test("account signals inform the owner but never grant native execution or leak wallet and identity data", async (t) => {
  const f = fixture(t);
  const all = workbenchIntegrations(f.db, { claude: new ClaudeChannel("unused") }).all();
  const at = Date.now();
  const signal = { agent: "claude", account: { id: "private-id" }, source: "private-source", observedAt: at, windows: [], accountSignal: "extraOff" as const };
  const view = policyView([signal]);
  function policyView(readings: import("../src/quotas.ts").QuotaReading[]) {
    return new Billing(f.db).view(all, readings).providers.find((p) => p.id === "claude")!;
  }
  assert.deepEqual(view.snapshot, { signal: "extraOff", observedAt: at });
  assert(!JSON.stringify(view).includes("private-"));
  assert.equal(view.monitored.length + view.strict.length, 0);
  assert(!policyView([{ ...signal, error: "bad read" }]).snapshot);
  assert(!policyView([{ ...signal, observedAt: at + 100000 }]).snapshot);
  for (const i of all.filter((i) => i.id === "claude" || i.id === "codex")) {
    assert.match(i.delivery!.nativeBlocked!, /Billing/);
    assert.equal(i.workbench!.footer!({ reachable: true, state: "idle" } as any)?.kind, "readonly");
    assert("error" in (await i.replies!.send("s", "hidden")));
  }
});

test("a failed cancellation keeps contributing to the monthly stopping decision", async (t) => {
  const tick = clock(t),
    f = fixture(t);
  f.save({ ...monitored, taskCents: 50 });
  f.meter.cancel = async (id) => {
    f.cancelled.push(id);
    throw Error("lost");
  };
  await f.reply();
  await f.reply();
  const [one, two] = f.runs;
  f.samples.set(one, { cents: 40 });
  f.samples.set(two, { cents: 20 });
  await tick();
  assert.deepEqual(f.cancelled, [one]);
  f.samples.set(one, { cents: 86 });
  for (let n = 0; n < 6; n++) await tick();
  assert.deepEqual(f.cancelled, [one, two]);
  assert.equal(f.state().reserved, 136);
  assert.ok(f.state().blocked);
  assert.equal(threshold(1, 80), 1);
  assert.equal(threshold(0, 80), 0);
});

test("an adapter missing cancellation is neither offered nor admitted", async (t) => {
  const f = fixture(t);
  f.save(monitored);
  Reflect.deleteProperty(f.meter, "cancel");
  assert.deepEqual(f.state().monitored, []);
  assert.deepEqual(f.state().strict, []);
  assert.ok("error" in (await f.reply()));
  f.save(strict);
  assert.equal((await f.deliver()).state, "refused");
  assert.equal(f.runs.length, 0);
  assert.equal(f.state().pending, 0);
});

test("a historical final charge can settle after an outage, but only for its own task", async (t) => {
  const tick = clock(t),
    f = fixture(t);
  f.save(monitored);
  await f.reply();
  const id = f.runs[0],
    at = Date.now();
  f.samples.set(id, { at: at - 1, kind: "actual", cents: 1 });
  await tick();
  assert.ok(f.state().blocked);
  f.samples.set(id, { at, kind: "actual", id: "different", cents: 25 });
  await tick(15000);
  assert.equal(f.state().pending, 1);
  f.samples.set(id, { at, kind: "actual", cents: 25 });
  await tick(5000);
  assert.equal(f.state().pending, 0);
  assert.equal(f.state().charged, 25);
});

test("billing changes never authorize, fund or alter either R1 operation", (t) => {
  const f = fixture(t);
  const check = () => {
    for (const kind of ["r1-execution", "r1-rehearsal"])
      assert.match(operationOf(kind)!.billing, /Included subscription usage only. Paid usage and purchased credits are refused/);
    assert.equal(f.db.prepare("SELECT count(*) n FROM operation_requests").get()!.n, 0);
    assert.equal(f.db.prepare("SELECT count(*) n FROM operation_steps").get()!.n, 0);
  };
  check();
  f.save(strict);
  check();
  f.save(monitored);
  check();
  f.db.exec("DROP TABLE billing_policy");
  check();
  assert.throws(() => f.policy.refuse("future", "task", included));
});

const delegatedRule: Rule = { mode: "provider", monthlyCents: 0, taskCents: 0, stopPercent: 80, sources: [] };

test("Provider Managed requires a supported provider, exact desktop consent and a fresh revision", async (t) => {
  const f = fixture(t),
    policy = f.policy;
  const all = workbenchIntegrations(f.db, { claude: new ClaudeChannel("offline") }).all();
  const view = () => policy.view(all);
  assert.deepEqual(
    view()
      .providers.filter((p) => p.providerManaged)
      .map((p) => p.id)
      .sort(),
    ["claude", "codex"],
  );
  const change = { provider: "codex", revision: 0, rule: delegatedRule, acceptProviderBilling: true };
  for (const delta of [
    { provider: null },
    { provider: "grok" },
    { provider: "claude", acceptProviderBilling: false },
    { acceptProviderBilling: undefined },
    { acceptOvershoot: true },
    { rule: { ...delegatedRule, monthlyCents: 10 } },
    { rule: { ...delegatedRule, sources: ["credits"] } },
  ]) {
    assert.ok(policy.change(owner, { ...change, ...delta }, all));
  }
  assert.ok(policy.change({ kind: "system", component: "test" }, change, all));
  assert.equal(view().revision, 0);
  assert.equal(policy.change(owner, change, all), undefined);
  assert.ok(policy.change(owner, change, all));
  assert.equal(view().rule.mode, "subscription");
  const codex = all.find((i) => i.id === "codex")!;
  assert.equal(codex.delivery!.nativeBlocked, undefined);
  assert.ok(all.find((i) => i.id === "claude")!.delivery!.nativeBlocked);
  assert.ok(policy.refuse("codex", "task"));
  assert.equal(new Billing(f.db).providerReady("codex", codex.billing), true);
  assert.ok(new AuditLog(f.db).recent().some((e) => e.action === "billing-policy" && e.outcome === "changed" && e.reason?.includes("acceptProviderBilling")));
  for (const kind of ["r1-execution", "r1-rehearsal"]) assert.match(operationOf(kind)!.billing, /Included subscription usage only/);
  assert.equal(f.db.prepare("SELECT count(*) n FROM operation_requests").get()!.n, 0);
});

test("Provider Managed applies only to declared queues, audits admission without charge attribution and revokes live", async (t) => {
  const f = fixture(t);
  let calls = 0;
  const adapter: AgentIntegration = {
    id: "queue",
    billing: { providerManaged: true },
    delivery: {
      availability: () => ({ ok: true, needsWake: false }),
      observe: () => "unknown",
      async dispatch() {
        calls++;
        return { state: "queued" };
      },
    },
    replies: {
      send() {
        calls++;
        return { id: "ok" };
      },
      status: () => undefined,
    },
  };
  const registry = new Integrations({ billing: f.policy }).register(adapter).register({ ...adapter, id: "other-route", billing: { provider: "queue" } });
  const target = registry.get("queue")!,
    send = () => target.delivery!.dispatch("fixture", { id: "message", text: "private" }, { mayWake: false });
  assert.equal((await send()).state, "refused");
  for (const rule of [strict, monitored]) {
    f.save(rule);
    assert.ok(target.delivery!.nativeBlocked);
    assert.equal((await send()).state, "refused");
  }
  const change = { provider: "queue", revision: f.view().revision, rule: delegatedRule, acceptProviderBilling: true };
  assert.equal(f.policy.change(owner, change, registry.all()), undefined);
  assert.equal(target.delivery!.nativeBlocked, undefined);
  assert.equal((await send()).state, "queued");
  assert.deepEqual(await target.replies!.send("fixture", "private"), { id: "ok" });
  assert.ok("error" in (await registry.get("other-route")!.replies!.send("fixture", "private")));
  assert.equal(f.db.prepare("SELECT COUNT(*) n FROM billing_tasks").get()!.n, 0);
  const audit = new AuditLog(f.db).recent();
  assert.equal(audit.filter((e) => e.outcome === "admitted" && e.reason?.includes("provider-controlled")).length, 2);
  assert.ok(!JSON.stringify(audit).includes("private"));
  const revoke = { provider: "queue", revision: f.view().revision, rule: null, acceptOvershoot: true };
  assert.equal(f.policy.change(owner, revoke, registry.all()), undefined);
  assert.ok(target.delivery!.nativeBlocked);
  assert.equal((await send()).state, "refused");
  assert.ok("error" in (await target.replies!.send("fixture", "private")));
  assert.equal(calls, 2);
});

test("a policy change cannot hide an unsettled budgeted task, and a missing audit prevents queue handoff", async (t) => {
  const f = fixture(t);
  f.adapter.billing!.providerManaged = true;
  f.save(strict);
  assert.equal((await f.deliver()).state, "queued");
  assert.match(f.edit({ provider: "future", rule: delegatedRule, acceptProviderBilling: true })!, /outstanding/);
  const other = fixture(t);
  other.adapter.billing!.providerManaged = true;
  assert.equal(other.edit({ provider: "future", rule: delegatedRule, acceptProviderBilling: true }), undefined);
  other.db.exec("DROP TABLE audit_log");
  assert.equal((await other.deliver()).state, "refused");
  assert.equal(other.runs.length, 0);
});

test("live policy changes reach existing Codex and Claude wrappers while Grok stays unavailable", async (t) => {
  const f = fixture(t),
    channel = new ClaudeChannel("offline");
  const calls: string[] = [];
  t.mock.method(channel, "leave", () => {
    calls.push("claude");
    return { id: "fixture" };
  });
  const registry = new Integrations({ billing: f.policy }).register(claudeIntegration(channel)).register(
    codexIntegration(f.db, {
      enqueue: async () => {
        calls.push("codex");
        return { messageId: "fixture", woke: false };
      },
    }),
  );
  const release = registry.enroll({ id: "grok-acp", billing: { provider: "grok" }, delivery: f.adapter.delivery });
  const all = registry.all();
  const change = (provider: string, enable: boolean) =>
    f.policy.change(
      owner,
      { provider, revision: f.policy.view(all).revision, rule: enable ? delegatedRule : null, ...(enable ? { acceptProviderBilling: true } : {}) },
      all,
    );
  assert.ok(change("grok", true));
  for (const id of ["claude", "codex"]) {
    const i = registry.get(id)!;
    assert.equal(change(id, true), undefined);
    assert.equal(i.delivery!.nativeBlocked, undefined);
    assert.equal((await i.delivery!.dispatch("s", { id: "msg", text: "fixture" }, { mayWake: false })).state, "queued");
    assert.ok("id" in (await i.replies!.send("s", "fixture")));
    assert.equal(change(id, false), undefined);
    assert.ok("error" in (await i.replies!.send("s", "fixture")));
    assert.equal((await i.delivery!.dispatch("s", { id: "msg", text: "fixture" }, { mayWake: false })).state, "refused");
    assert.ok(registry.get("grok-acp")!.delivery!.nativeBlocked);
  }
  assert.deepEqual(calls, ["claude", "claude", "codex", "codex"]);
  release();
  const remove = registry.enroll({ id: "grok-acp", billing: { provider: "grok" }, delivery: f.adapter.delivery });
  release();
  assert.ok(registry.get("grok-acp")!.delivery!.nativeBlocked);
  remove();
  assert.equal(registry.get("grok-acp"), undefined);
});

test("billing follows working-state migrations and preserves existing records and restrictions", (t) => {
  for (const prior of [19, 20, 21, 22]) {
    const db = new DatabaseSync(":memory:");
    t.after(() => db.close());
    db.exec("CREATE TABLE sessions(key TEXT PRIMARY KEY); CREATE TABLE files(agent TEXT,offset INTEGER,size INTEGER,mtime INTEGER,state TEXT)");
    migrate(
      db,
      MIGRATIONS.filter((m) => m.version <= prior),
    );
    db.exec("INSERT INTO agent_access_revocations(subject,revoked_at) VALUES('integration:claude',1)");
    if (prior >= 21) db.exec("INSERT INTO work_guidelines(project,version,schema,text,chars,created_at) VALUES('synthetic',1,'guidelines/1','provider',8,1)");
    assert.deepEqual(
      migrate(db).filter((v) => v <= 23),
      [20, 21, 22, 23].filter((v) => v > prior),
    );
    assert.equal(db.prepare("SELECT revoked_at FROM agent_access_revocations WHERE subject='integration:claude'").get()!.revoked_at, 1);
    if (prior >= 21) assert.equal(db.prepare("SELECT text FROM work_guidelines WHERE project='synthetic'").get()!.text, "provider");
    assert.equal(new Billing(db).view([]).rule.mode, "subscription");
    assert.equal(db.prepare("SELECT count(*) n FROM billing_tasks").get()!.n, 0);
    assert.deepEqual(migrate(db), []);
  }
});

test("what a handoff waits for comes once, after the billing check and before the caller's last look, on every route; with nothing to wait for the path is what it was", async (t) => {
  const f = fixture(t);
  const said: string[] = [];
  let stop: string | undefined;
  let waits: (() => Promise<unknown>) | undefined;
  /**
   * Turns of the microtask queue from the call to its answer: one more `await` anywhere between them is one more. Not
   * counted past a limit, so a route that waits for a timer (a paid one's meter) is still given its turn.
   */
  let ticks = 0;
  const adapter = (id: string, billing: AgentIntegration["billing"]): AgentIntegration => ({
    id,
    billing: billing?.verify ? { ...billing, verify: (...a) => (said.push("billing"), billing.verify!(...a)) } : billing,
    delivery: {
      availability: () => ({ ok: true, needsWake: false }),
      observe: () => "unknown",
      async dispatch() {
        said.push(`handed over`);
        return { state: "queued" };
      },
    },
    replies: { status: () => undefined, send: () => (said.push("handed over"), { id: "sent" }) },
  });
  const registry = new Integrations({ billing: f.policy })
    .register(adapter("included", { verify: () => included }))
    .register(adapter("credits", { meter: f.meter, verify: () => max }))
    .register(adapter("queue", { providerManaged: true }));
  const change = (provider: string, rule: Rule, more: object) =>
    assert.equal(f.policy.change(owner, { provider, revision: f.policy.view(registry.all()).revision, rule, ...more }, registry.all()), undefined);
  change("credits", { ...strict, monthlyCents: 100_000 }, {});
  change("queue", delegatedRule, { acceptProviderBilling: true });
  const counted = async <T>(act: () => Promise<T> | T): Promise<T> => {
    let running = true;
    ticks = 0;
    const count = () => {
      if (!running || ticks === 500) return;
      ticks++;
      queueMicrotask(count);
    };
    queueMicrotask(count);
    try {
      return await act();
    } finally {
      running = false;
    }
  };
  const deliver = (id: string) =>
    counted(() =>
      registry
        .get(id)!
        .delivery!.dispatch(
          "s",
          { id: "m", text: "x" },
          { mayWake: false, lastLook: (looked) => (said.push(looked ? "last look, all of it" : "last look"), stop) },
        ),
    );
  const paths: Record<string, unknown> = {};
  for (const hook of ["none", "nothing to wait for"]) {
    registry.beforeHandoff = hook === "none" ? undefined : () => undefined;
    for (const id of ["included", "credits", "queue"]) {
      said.length = 0;
      assert.equal((await deliver(id)).state, "queued", id);
      const delivery = [ticks, [...said]];
      said.length = 0;
      await counted(() => registry.get(id)!.replies!.send("s", "x"));
      if (id !== "credits") assert.ok(ticks < 500 && Number(delivery[0]) < 500, `${id}: every step of it was counted`);
      const path = [delivery, [ticks, [...said]]];
      if (hook === "none") paths[id] = path;
      else assert.deepEqual(path, paths[id], `${id}: step for step as without it`);
    }
  }
  registry.beforeHandoff = (agent, session) => {
    said.push(`wait ${agent}:${session}`);
    return waits!();
  };
  for (const id of ["included", "credits", "queue"]) {
    const billing = id === "queue" ? [] : ["billing"];
    waits = async () => void (await setImmediate());
    said.length = 0;
    assert.equal((await deliver(id)).state, "queued");
    assert.deepEqual(said, [...billing, `wait ${id}:s`, "last look, all of it", "handed over"], id);
    said.length = 0;
    assert.deepEqual(await registry.get(id)!.replies!.send("s", "x"), { id: "sent" });
    assert.deepEqual(said, [...billing, `wait ${id}:s`, "handed over"], `${id}: the owner's own message`);
    // What the last look goes by, and has to be waited for, is the last of the waits.
    said.length = 0;
    const beforeLook = async () => {
      await setImmediate();
      said.push("read");
    };
    await registry.get(id)!.delivery!.dispatch("s", { id: "m", text: "x" }, { mayWake: false, beforeLook, lastLook: () => void said.push("last look") });
    assert.deepEqual(said, [...billing, `wait ${id}:s`, "read", "last look", "handed over"], id);
    // A pause while it waits.
    waits = async () => {
      await setImmediate();
      stop = "Paused.";
    };
    said.length = 0;
    assert.deepEqual(await deliver(id), { state: "refused", reason: "Paused." });
    assert.deepEqual(said, [...billing, `wait ${id}:s`, "last look, all of it"], id);
    stop = undefined;
  }
});
