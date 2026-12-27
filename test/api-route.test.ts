import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { setImmediate } from "node:timers/promises";
import { Billing } from "../src/billing.ts";
import { ClaudeChannel } from "../src/claude-channel.ts";
import { workbenchIntegrations } from "../src/messaging/integrations/index.ts";
import { readMeter } from "../src/billing-meter.ts";
import { openDb } from "../src/db.ts";
import { Registry } from "../src/registry/registry.ts";
import { budgetForPrompt, promptGateway, type PromptBudget, type ReceiptResult } from "../src/api-routes/gateway.ts";
import { claudeAgent, sendSample, startExample, type SampleTransport } from "../src/api-routes/claude-agent.ts";
import { dimensions, offlineSession, sampleRoute } from "../experiments/api-route-offline/session.ts";

const budget: PromptBudget = {
  rule: { mode: "monitored", sources: ["api"], monthlyCents: 100, taskCents: 10, stopPercent: 80 },
  charged: 0,
  acceptOvershoot: true,
};
const unexpected = () => assert.fail("unexpected dispatch");

test("neither the preview nor its fixture can participate in live billing or messaging", (t) => {
  const db = openDb(":memory:");
  t.after(() => db.close());
  const policy = new Billing(db);
  const entries = workbenchIntegrations(db, { claude: new ClaudeChannel("offline") }).all();
  for (const provider of [claudeAgent.id, sampleRoute]) {
    assert.equal(
      entries.some((entry) => entry.id === provider),
      false,
    );
    const change = { provider, revision: policy.view(entries).revision, rule: budget.rule, acceptOvershoot: true };
    assert.ok(policy.change({ kind: "user" }, change, entries));
    assert.equal(
      policy.view(entries).providers.some((row) => row.id === provider),
      false,
    );
  }
});

test("API policy excludes other funding paths, absent risk acceptance and invalid amounts", () => {
  assert.equal(claudeAgent.available, false);
  for (const change of [
    { mode: "strict" },
    { mode: "provider" },
    { mode: "subscription" },
    { sources: ["credits"] },
    { sources: ["api", "overage"] },
    { taskCents: 0 },
    { taskCents: 11.5 },
    { monthlyCents: 5 },
    { stopPercent: 100 },
    { stopPercent: NaN },
  ] as Partial<PromptBudget["rule"]>[])
    assert.throws(() => budgetForPrompt({ ...budget, rule: { ...budget.rule, ...change } }));
  assert.throws(() => budgetForPrompt({ ...budget, acceptOvershoot: false }));
  assert.throws(() => budgetForPrompt({ ...budget, charged: 80 }));
  assert.deepEqual(budgetForPrompt({ ...budget, charged: 77 }), { reserved: 10, stopAt: 3 });
  assert.deepEqual(budgetForPrompt({ ...budget, rule: { ...budget.rule, stopPercent: 99 }, charged: 98 }), { reserved: 2, stopAt: 1 });
});

test("helper, parent and retry share exposure even when the next request arrives inside dispatch", () => {
  const g = promptGateway("task", budget, () => true);
  const reports: ((c: number) => ReceiptResult)[] = [];
  assert.equal(
    g.forward("parent", 4, (report) => {
      reports.push(report);
      assert.equal(
        g.forward("helper", 4, (r) => reports.push(r)),
        "sent",
      );
      assert.equal(g.forward("helper", 4, unexpected), "replay");
      assert.equal(g.forward("retry", 1, unexpected), "blocked");
    }),
    "sent",
  );
  assert.equal(g.snapshot().held, 8);
  assert.equal(reports[1](3), "counted");
  assert.equal(reports[1](3), "replay");
  assert.equal(reports[0](0), "counted");
  assert.equal(g.snapshot().estimate, 3);
  assert.equal(g.snapshot().held, 0);
  assert.equal(g.forward("retry", 1, unexpected), "blocked");
  assert.equal(reports[0](2), "unconfirmed");
  assert.equal(g.snapshot().unreliable, true);
});

test("task-bound meter emits only current estimates and retains holds and late usage across cancellation", async () => {
  const g = promptGateway("task", budget, () => true);
  let late!: (n: number) => ReceiptResult;
  g.forward("one", 5, (r) => {
    late = r;
  });
  assert.equal((await readMeter(g.meter, "task", "api"))?.kind, "estimate");
  assert.equal(await readMeter(g.meter, "other", "api"), undefined);
  assert.equal(await readMeter(g.meter, "task", "overage"), undefined);
  await assert.rejects(g.meter.cancel("other"));
  await g.meter.cancel("task");
  assert.equal(g.snapshot().held, 5);
  assert.equal(g.forward("after", 1, unexpected), "blocked");
  assert.equal(late(9), "counted");
  assert.equal(g.snapshot().estimate, 9);
  assert.equal(g.snapshot().unreliable, true);
  assert.equal(await readMeter(g.meter, "task", "api"), undefined);
});
test("telemetry loss, stale samples, clock regression, month rollover and withdrawn consent all stop dispatch", () => {
  for (const delta of [10000, -1, 500]) {
    let now = Date.UTC(2026, 0, 31, 23, 59, 59, 500);
    const g = promptGateway(
      "task",
      budget,
      () => true,
      () => now,
    );
    now += delta;
    assert.equal(g.forward("early", 1, unexpected), "blocked");
  }
  const g = promptGateway("task", budget, () => false);
  assert.equal(g.forward("early", 1, unexpected), "blocked");
  const failed = promptGateway("task", budget, () => true);
  failed.forward("one", 3, () => {
    throw Error("disconnect");
  });
  assert.equal(failed.snapshot().held, 3);
  assert.equal(failed.forward("two", 1, unexpected), "blocked");
});

test("reject unpriced request features and conflicting replays, distinguish missing usage from zero", () => {
  const req = { model: "sample" as const, input: 100, maxOutput: 100 };
  for (const extra of [{ model: "other" }, { maxOutput: Infinity }, { input: -1 }, { fast: true }, { tools: [] }]) {
    const g = promptGateway("task", budget, () => true);
    assert.equal(sendSample(g, "one", Object.assign({}, req, extra), unexpected), "blocked");
  }
  const g = promptGateway("task", budget, () => true);
  sendSample(g, "one", req, (_, report) => report({ input: 0, output: 0 }));
  assert.equal(g.snapshot().held, 0);
  assert.equal(sendSample(g, "one", { ...req, input: 99 }, unexpected), "blocked");
  assert.equal(g.snapshot().unreliable, true);
  const lost = promptGateway("task", budget, () => true);
  sendSample(lost, "first", req, (_, report) => report({ input: 100, output: NaN }));
  assert.equal(lost.snapshot().held, 3);
  assert.equal(lost.snapshot().unreliable, true);
});
test("the settings example models a single decision, denial, stop, lost usage and parallel admission", () => {
  const ex = startExample(budget, "approval");
  assert.equal(ex.view().waiting, true);
  assert.equal(ex.choose("allow").estimate, 4);
  assert.equal(ex.choose("allow").requests, 2);
  for (const choice of ["deny", "stop"] as const) {
    const s = startExample(budget, "approval");
    s.choose(choice);
    assert.equal(s.choose("allow").requests, 1);
  }
  assert.equal(startExample(budget, "missing").view().held, 3);
  assert.equal(startExample(budget, "parallel").view().estimate, 4);
  assert.equal(startExample({ ...budget, charged: 75 }, "parallel").view().requests, 1);
  assert.equal(startExample({ ...budget, charged: 78 }, "approval").view().waiting, false);
});

function fixture(t: TestContext) {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.UTC(2026, 0, 1) });
  const db = openDb(":memory:");
  t.after(() => db.close());
  const registry = new Registry(db);
  const billing = new Billing(db);
  const queries = dimensions("v1", "sample-account");
  function qualify(enabled = true) {
    for (const q of queries)
      registry.observe({ ...q, value: enabled, source: { kind: q.field === "entitlement" ? "reader" : "qualification", id: "scripted" } });
    registry.promote("synthetic");
  }
  function authorize(rule = budget.rule) {
    const change = { provider: sampleRoute, revision: billing.view([]).revision, rule, acceptOvershoot: true };
    assert.equal(billing.change({ kind: "user" }, change, [{ id: sampleRoute }]), undefined);
  }
  let allowed = true,
    calls = 0;
  const transport: SampleTransport = (_, report) => {
    calls++;
    report({ input: 100, output: 50 });
  };
  function launch(version = "v1", account = "sample-account", exchange = transport) {
    return offlineSession(db, version, account, () => allowed, exchange);
  }
  return {
    launch,
    qualify,
    authorize,
    registry,
    db,
    calls: () => calls,
    revoke: () => {
      allowed = false;
    },
  };
}
test("qualification, billing, owner and account must match before the synthetic adapter can start", async (t) => {
  const f = fixture(t);
  assert.ok("error" in (await f.launch().open()));
  f.qualify();
  assert.ok("error" in (await f.launch().open()));
  f.authorize();
  assert.ok("error" in (await f.launch("v2").open()));
  assert.ok("error" in (await f.launch("v1", "other").open()));
  f.revoke();
  assert.ok("error" in (await f.launch().open()));
  assert.equal(f.calls(), 0);
});
test("a completely metered prompt releases the parent provisionally and permits the next prompt", async (t) => {
  const f = fixture(t);
  f.authorize();
  f.qualify();
  const s = f.launch();
  const start = await s.open();
  assert.ok("id" in start, JSON.stringify(start));
  const { approval, billing, reference } = s.state();
  assert.equal(billing.reserved, 10);
  assert.equal(billing.pending, 1);
  assert.equal(f.registry.readReference(reference!)?.items.length, 3);
  assert.ok("error" in (await s.open()));
  assert.equal(await s.decide("wrong", true), false);
  assert.equal(await s.decide(approval!, true), true);
  assert.equal(await s.decide(approval!, true), false);
  assert.equal(f.calls(), 2);
  const requests = new Billing(f.db).requests.snapshot(start.id);
  assert.equal(requests.requests, 2);
  assert.equal(requests.reported, 4);
  assert.equal(requests.pending, 0);
  t.mock.timers.tick(1000);
  await setImmediate();
  assert.equal(f.db.prepare("SELECT estimate FROM billing_tasks").get()!.estimate, 4);
  s.close();
  t.mock.timers.tick(1000);
  await setImmediate();
  assert.equal(s.state().billing.pending, 0);
  assert.equal(s.state().billing.reserved, 0);
  assert.equal(s.state().billing.charged, 0);
  assert.deepEqual(s.state().billing.gateway, { estimatedMicros: 40000, providerCents: null, adjustmentMicros: 0, budgetCents: 4, paused: false });
  const next = f.launch();
  assert.ok("id" in (await next.open()));
  assert.equal(next.state().billing.pending, 1);
  assert.equal(next.state().billing.gateway?.budgetCents, 4);
});
test("a short allowance never strands the prompt or offers an unaffordable follow-up", async (t) => {
  const f = fixture(t);
  f.qualify();
  f.authorize({ ...budget.rule, taskCents: 3 });
  assert.ok("error" in (await f.launch().open()));
  assert.equal(f.db.prepare("SELECT COUNT(*) AS n FROM billing_tasks").get()?.n, 0);
  f.authorize({ ...budget.rule, taskCents: 4 });
  const s = f.launch("v1", "sample-account", (_, report) => {
    report({ input: 100, output: 100 });
  });
  assert.ok("id" in (await s.open()));
  assert.equal(s.state().approval, undefined);
  assert.equal(s.state().billing.pending, 0);
  assert.equal(s.state().billing.gateway?.budgetCents, 3);
});
test("offline gateway reports close successive prompts and feed the scheduled provider comparison", async (t) => {
  const f = fixture(t);
  f.authorize();
  f.qualify();
  let through = 0;
  const s = offlineSession(
    f.db,
    "v1",
    "sample-account",
    () => true,
    (_, report) => {
      report({ input: 100, output: 50 });
    },
    {
      intervalMs: 1000,
      async read() {
        return through ? [{ provider: sampleRoute, account: "sample-account", month: "2026-01", through, currency: "USD", cents: 8 }] : [];
      },
    },
  );
  const first = await s.open();
  assert.ok("id" in first);
  assert.ok("error" in (await s.next()));
  const approval = s.state().approval!;
  assert.equal(await s.decide(approval, true), true);
  const second = await s.next();
  assert.ok("id" in second);
  assert.notEqual(first.id, second.id);
  assert.equal(await s.decide(approval, true), false);
  assert.equal(await s.decide(s.state().approval!, false), false);
  through = Date.now();
  t.mock.timers.tick(1000);
  await setImmediate();
  assert.deepEqual(s.state().billing.gateway, { estimatedMicros: 60000, providerCents: 8, adjustmentMicros: 20000, budgetCents: 8, paused: false });
  assert.equal(s.state().billing.charged, 0);
  assert.ok("id" in (await s.next()));
  s.close();
  assert.ok("error" in (await s.next()));
});

for (const reason of ["missing", "uncertain", "extra usage"])
  test("no provisional settlement after " + reason, async (t) => {
    const f = fixture(t);
    f.authorize();
    f.qualify();
    const s = f.launch("v1", "sample-account", (_, report) => {
      if (reason === "missing") return;
      report({ input: reason === "extra usage" ? 101 : 100, output: 50 });
      if (reason === "uncertain") throw Error("uncertain");
    });
    assert.ok("error" in (await s.open()));
    assert.equal(s.state().billing.reserved, 10);
    assert.equal(s.state().billing.gateway?.budgetCents, 0);
    assert.equal(s.state().billing.blocked, true);
  });
test("a fresh helper report cannot revive another attempt whose usage was lost", async () => {
  let clock = Date.UTC(2026, 0, 1);
  const g = promptGateway(
    "task",
    budget,
    () => true,
    () => clock,
  );
  g.forward("lost", 2, () => {});
  clock += 9_999;
  g.forward("helper", 2, (report) => report(1));
  clock++;
  assert.equal(g.forward("retry", 1, unexpected), "blocked");
  assert.equal(g.snapshot().held, 2);
});

test("differing usage that rounds to the same number of cents isn't a replay", () => {
  const g = promptGateway("task", budget, () => true);
  const results: ReceiptResult[] = [];
  sendSample(g, "one", { model: "sample", input: 100, maxOutput: 100 }, (_, report) => {
    results.push(report({ input: 100, output: 1 }), report({ input: 100, output: 2 }));
  });
  assert.deepEqual(results, ["counted", "unconfirmed"]);
  assert.ok(g.snapshot().unreliable);
});

test("only one opener reaches the endpoint, even if both ask before verification completes", async (t) => {
  const f = fixture(t);
  f.authorize();
  f.qualify();
  const a = f.launch(),
    b = f.launch();
  const results = await Promise.all([a.open(), b.open()]);
  assert.equal(results.filter((v) => "id" in v).length, 1);
  assert.equal(f.calls(), 1);
  assert.equal(a.state().billing.pending, 1);
  a.close();
  b.close();
});

test("a refused second open must not run recovery against the first prompt", async (t) => {
  const f = fixture(t);
  f.authorize();
  f.qualify();
  const active = f.launch();
  assert.ok("id" in (await active.open()));
  const id = active.state().approval!;
  assert.ok("error" in (await f.launch().open()));
  t.mock.timers.tick(1100);
  await setImmediate();
  assert.equal(active.state().billing.blocked, false);
  assert.equal(await active.decide(id, true), true);
  assert.equal(f.calls(), 2);
  active.close();
});

test("a rollback behind a successful meter poll stops a dispatch even if usage is older", async () => {
  let clock = Date.UTC(2026, 0, 1);
  const g = promptGateway(
    "rollback",
    budget,
    () => true,
    () => clock,
  );
  clock += 4000;
  const estimate = await g.meter.read("rollback", new AbortController().signal);
  assert.equal(estimate.at, clock - 4000);
  clock -= 3000;
  assert.equal(g.forward("one", 1, unexpected), "blocked");
  assert.equal(g.snapshot().requests, 0);
});

test("an approval that expires while the loopback connection opens cannot dispatch", async (t) => {
  const f = fixture(t);
  f.authorize();
  f.qualify();
  const s = f.launch();
  assert.ok("id" in (await s.open()));
  const id = s.state().approval!;
  t.mock.timers.setTime(Date.now() + 4999);
  const result = s.decide(id, true);
  t.mock.timers.setTime(Date.now() + 1);
  assert.equal(await result, false);
  assert.equal(f.calls(), 1);
  assert.equal(s.state().usage?.requests, 1);
  s.close();
});

test("declining the optional follow-up settles only the completed first request", async (t) => {
  const f = fixture(t);
  f.authorize();
  f.qualify();
  const s = f.launch();
  assert.ok("id" in (await s.open()));
  const { approval, usage } = s.state();
  assert.equal(await s.decide(approval!, false), false);
  for (let i = 0; i < 2; i++) {
    t.mock.timers.tick(1000);
    await setImmediate();
  }
  const row = f.db.prepare("SELECT estimate,observed,reserved,charged,stopping FROM billing_tasks WHERE id=?").get(usage!.id)!;
  assert.deepEqual({ ...row }, { estimate: 2, observed: usage!.at, reserved: 10, charged: null, stopping: 0 });
  assert.equal(s.state().billing.reserved, 0);
  assert.equal(s.state().billing.gateway?.budgetCents, 2);
  s.close();
});

for (const cause of ["expire", "close", "deny", "owner", "billing", "registry"]) {
  test("no follow-up after " + cause, async (t) => {
    const f = fixture(t);
    f.authorize();
    f.qualify();
    const s = f.launch();
    const result = await s.open();
    assert.ok("id" in result, JSON.stringify(result));
    const id = s.state().approval!;
    if (cause === "expire") t.mock.timers.tick(5000);
    if (cause === "close") s.close();
    if (cause === "deny") await s.decide(id, false);
    if (cause === "owner") f.revoke();
    if (cause === "billing") f.authorize();
    if (cause === "registry") f.qualify(false);
    assert.equal(await s.decide(id, true), false);
    assert.equal(f.calls(), 1);
    assert.equal(s.state().billing.reserved, cause === "deny" ? 0 : 10);
  });
}
