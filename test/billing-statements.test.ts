import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { setImmediate } from "node:timers/promises";
import { openDb } from "../src/db.ts";
import { Billing } from "../src/billing.ts";
import type { AgentIntegration } from "../src/messaging/integration.ts";
import type { Statement } from "../src/billing-statements.ts";
import { price, sampleTariff, compareStatement } from "../src/api-routes/pricing.ts";
import { recoverBillingRequests } from "../src/billing-requests.ts";
import { AuditLog } from "../src/messaging/audit.ts";

const account = "fixture-account";
const provider = "samples";
const current = () => true;
const send = () => {};
const attempt = (task: string, id = "first", ceiling = 3) => ({ task, attempt: id, identity: "sample-v1", ceiling });
function usage(receipt: string, input = 100, output = 50) {
  const tokens = { tariff: sampleTariff, input, output };
  return { receipt, tokens, cents: price(tokens)!.cents, evidence: "fixture" };
}
function fixture(t: TestContext, monthlyCents = 100, taskCents = 10) {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.UTC(2026, 0, 12) });
  const db = openDb(":memory:");
  t.after(() => db.close());
  const billing = new Billing(db);
  const { requests, statements } = billing;
  const adapter: AgentIntegration = {
    id: provider,
    billing: {
      requestMetered: true,
      offlinePricing: { account, tariff: sampleTariff },
      verify: () => ({ source: "api", currency: "USD" }),
      meter: {
        sources: ["api"],
        async read(id) {
          return { id, at: Date.now(), source: "api", currency: "USD", kind: "estimate", cents: requests.snapshot(id).reported };
        },
        async cancel() {},
      },
    },
    replies: { status: () => undefined, send: (_, __, id) => ({ id: id! }) },
  };
  const target = billing.guard(adapter);
  const rule = { mode: "monitored", sources: ["api"], monthlyCents, taskCents, stopPercent: 80 };
  const authorize = () =>
    assert.equal(billing.change({ kind: "user" }, { provider, revision: billing.view([]).revision, rule, acceptOvershoot: true }, [adapter]), undefined);
  authorize();
  const run = async () => target.replies!.send("sample", "fixed");
  async function open() {
    const result = await run();
    assert.ok("id" in result, JSON.stringify(result));
    return result.id;
  }
  async function finish(input = 100, output = 50) {
    const task = await open();
    const measured = usage(task, input, output);
    assert.equal(await requests.forward(attempt(task, "first", Math.max(1, measured.cents)), current, send), "sent");
    assert.equal(await requests.report(task, "first", measured), "counted");
    assert.equal(await requests.complete(task, 1), "provisional");
    return task;
  }
  function statement(cents: number): Statement {
    const through = Date.now();
    t.mock.timers.tick(1);
    return { provider, account, month: "2026-01", currency: "USD", through, cents };
  }
  const state = () => new Billing(db).view([adapter]).providers[0];
  return { db, billing, requests, statements, open, run, finish, statement, state, authorize, adapter };
}
test("fractional prices accumulate before rounding, and no estimate becomes a confirmed charge", async (t) => {
  const f = fixture(t);
  const task = await f.finish(1, 0);
  assert.equal(await f.requests.complete(task, 1), "replay");
  assert.equal(await f.requests.forward(attempt(task, "new"), current, send), "blocked");
  await f.finish(1, 0);
  assert.equal(f.state().charged, 0);
  assert.equal(f.state().reserved, 0);
  assert.equal(f.state().pending, 0);
  assert.deepEqual(f.state().gateway, { estimatedMicros: 200, providerCents: null, adjustmentMicros: 0, budgetCents: 1, paused: false });
  assert.equal(f.db.prepare("SELECT tariff FROM billing_gateway_prompts WHERE task=?").get(task)?.tariff, sampleTariff);
  assert.equal(f.db.prepare("SELECT charged FROM billing_tasks WHERE id=?").get(task)?.charged, null);
  recoverBillingRequests(f.db);
  f.authorize();
  assert.equal(f.state().blocked, false);
  assert.equal(f.db.prepare("SELECT SUM(stopping) AS n FROM billing_tasks").get()?.n, 0);
});

test("a lower aggregate report cannot create credit against confirmed task charges", async (t) => {
  const f = fixture(t);
  const id = await f.open();
  await f.requests.forward(attempt(id), current, send);
  await f.requests.report(id, "first", usage(id));
  f.adapter.billing!.meter!.read = async (id) => ({ id, source: "api", currency: "USD", at: Date.now(), kind: "actual", cents: 5 });
  t.mock.timers.tick(1000);
  await setImmediate();
  assert.equal(f.state().charged, 5);
  assert.equal(f.statements.record(f.statement(4)), "adjusted");
  assert.equal(f.state().gateway?.budgetCents, 0);
  assert.equal(f.state().charged, 5);
  assert.equal(f.state().blocked, false);
});

test("completion must cover all reports and commit before the reservation is released", async (t) => {
  const f = fixture(t);
  const id = await f.open();
  await f.requests.forward(attempt(id), current, send);
  await f.requests.forward(attempt(id, "helper"), current, send);
  await f.requests.report(id, "first", usage("first"));
  assert.equal(await f.requests.complete(id, 2), "blocked");
  await f.requests.report(id, "helper", usage("helper"));
  assert.equal(await f.requests.complete(id, 1), "blocked");
  f.db.exec("CREATE TEMP TRIGGER no_completion BEFORE INSERT ON audit_log WHEN NEW.outcome='provisional' BEGIN SELECT RAISE(ROLLBACK,'unavailable'); END");
  assert.equal(await f.requests.complete(id, 2), "unavailable");
  assert.equal(f.state().reserved, 10);
  assert.equal(f.state().gateway?.budgetCents, 0);
  f.db.exec("DROP TRIGGER no_completion");
  assert.equal(await f.requests.complete(id, 2), "provisional");
  assert.equal(f.state().reserved, 0);
  assert.equal(f.state().gateway?.budgetCents, 5);
});

test("only unreported usage carries a 20% buffer until automatic reconciliation", async (t) => {
  const f = fixture(t, 1000, 250);
  await f.finish(10000, 0);
  const first = f.statement(97);
  assert.equal(f.state().gateway?.budgetCents, 120);
  const reports: Statement[] = [];
  const stop = f.statements.schedule(async () => reports);
  t.after(stop);
  await setImmediate();
  t.mock.timers.tick(24 * 60 * 60_000);
  await setImmediate();
  assert.equal(f.state().gateway?.budgetCents, 120);
  await f.finish(500, 0);
  reports.push(first);
  t.mock.timers.tick(5 * 60 * 60_000);
  await setImmediate();
  assert.equal(f.state().gateway?.budgetCents, 103); // 97 reported + 5 * 1.2
  assert.equal(f.statements.record(first), "replay");
  assert.equal(f.state().gateway?.budgetCents, 103);
  reports[0] = f.statement(108);
  t.mock.timers.tick(5 * 60 * 60_000);
  await setImmediate();
  assert.equal(f.state().gateway?.budgetCents, 108);
  assert.equal(f.state().gateway?.estimatedMicros, 1050000);
});

test("5% or 50 cents is inclusive, configurable and symmetric", () => {
  assert.deepEqual(compareStatement(5, 55), { tolerance: 50, difference: 50, paused: false });
  assert.equal(compareStatement(5, 56).paused, true);
  assert.equal(compareStatement(2000, 1900).paused, false);
  assert.equal(compareStatement(2000, 1899).paused, true);
  assert.equal(compareStatement(2000, 2100).paused, false);
  assert.equal(compareStatement(2000, 2101).paused, true);
  assert.equal(compareStatement(2000, 2101, { percent: 6, minimumCents: 1 }).paused, false);
  assert.throws(() => compareStatement(10, 12, { percent: -1, minimumCents: 0 }));
  assert.throws(() => compareStatement(10, 12, { percent: 101, minimumCents: 0 }));
  assert.throws(() => compareStatement(10, 12, { percent: 1, minimumCents: 0.5 }));
});

test("cumulative statements replace only covered estimates and cannot double apply a correction", async (t) => {
  const f = fixture(t);
  await f.finish();
  const first = f.statement(5);
  await f.finish();
  assert.equal(f.statements.record(first), "adjusted");
  assert.equal(f.statements.record(first), "replay");
  assert.deepEqual(f.state().gateway, { estimatedMicros: 40000, providerCents: 5, adjustmentMicros: 30000, budgetCents: 8, paused: false });
  assert.equal(f.statements.record(f.statement(3)), "adjusted");
  assert.equal(f.state().gateway?.budgetCents, 3);
  assert.equal(f.state().charged, 0);
  assert.throws(() => f.statements.record(first));
  assert.equal(new AuditLog(f.db).recent().filter((e) => e.action === "billing-statement" && e.outcome === "adjusted").length, 2);
  assert.doesNotMatch(JSON.stringify(new AuditLog(f.db).recent()), /fixture-account/);
});

test("even a minor discrepancy can reach the independent monthly stop threshold", async (t) => {
  const f = fixture(t, 20);
  await f.finish();
  const open = await f.open();
  assert.equal(f.statements.record(f.statement(16)), "deferred");
  assert.equal(f.state().reserved, 10);
  await f.requests.forward(attempt(open), current, send);
  await f.requests.report(open, "first", usage("second"));
  await f.requests.complete(open, 1);
  assert.equal(f.statements.record(f.statement(16), { percent: 100, minimumCents: 100 }), "adjusted");
  assert.equal(f.state().gateway?.paused, false);
  assert.ok("error" in (await f.run()));
  assert.equal(f.statements.record(f.statement(14)), "adjusted");
  const task = await f.open();
  assert.equal(f.state().reserved, 6);
  assert.equal(await f.requests.forward(attempt(task), current, send), "blocked");
  assert.equal(await f.requests.forward(attempt(task, "small", 2), current, send), "sent");
});

test("a significant discrepancy pauses queued and new spending across wrappers until corrected", async (t) => {
  const f = fixture(t, 5000, 2000);
  await f.finish(110000, 0);
  const large = f.statement(1044);
  const other = await f.open();
  let sent = false;
  const waiting = f.requests.forward(attempt(other), current, () => {
    sent = true;
  });
  assert.equal(f.statements.record(large), "paused");
  assert.equal(await waiting, "blocked");
  assert.equal(sent, false);
  assert.equal(f.state().gateway?.budgetCents, 1320);
  assert.equal(f.state().blocked, true);
  assert.ok("error" in (await f.run()));
  assert.equal(f.statements.record({ ...large, account: "other" }), "deferred");
  assert.equal(f.state().gateway?.paused, true);
  assert.equal(
    new AuditLog(f.db).recent().some((e) => e.action === "billing-statement" && e.outcome === "paused"),
    true,
  );
  t.mock.timers.tick(2);
  assert.equal(f.statements.record({ ...large, through: large.through + 1, cents: 1100 }), "deferred");
  assert.equal(f.state().blocked, true);
  assert.throws(() => f.statements.record({ ...large, cents: 1100 }));
  assert.equal(f.statements.record({ ...large, cents: 1100, revision: 1 }), "matched");
  assert.throws(() => f.statements.record(large));
  assert.equal(f.state().blocked, false);
  assert.equal(await f.requests.forward(attempt(other), current, send), "sent");
});

test("a corrected monthly total unpauses automatically, including across the month boundary", async (t) => {
  const f = fixture(t);
  await f.finish();
  const big = f.statement(53);
  assert.equal(f.statements.record(big), "paused");
  f.authorize();
  assert.ok("error" in (await f.run()));
  t.mock.timers.setTime(Date.UTC(2026, 1, 2));
  assert.equal(f.state().blocked, true);
  assert.equal(f.state().gateway?.budgetCents, 0);
  assert.equal(f.statements.record({ ...big, cents: 2, through: big.through + 1 }), "matched");
  assert.equal(f.state().blocked, false);
  assert.ok(await f.open());
});

test("periodic reconciliation retries after a failed read, honors tolerance and stops on disposal", async (t) => {
  const f = fixture(t);
  await f.finish();
  let count = 0;
  const snapshots = [f.statement(4), f.statement(2)];
  const cancel = f.statements.schedule(
    async () => {
      count++;
      if (count === 1) throw Error("unavailable");
      return [snapshots[count - 2]];
    },
    { intervalMs: 1000, tolerance: { percent: 0, minimumCents: 1 } },
  );
  await setImmediate();
  assert.equal(f.state().gateway?.providerCents, null);
  t.mock.timers.tick(1000);
  await setImmediate();
  assert.equal(f.state().blocked, true);
  t.mock.timers.tick(1000);
  await setImmediate();
  assert.equal(f.state().blocked, false);
  cancel();
  t.mock.timers.tick(3000);
  await setImmediate();
  assert.equal(count, 3);
});

test("a continuous approval wait keeps only its fully reported request set current", async (t) => {
  const f = fixture(t);
  const task = await f.open();
  await f.requests.forward(attempt(task), current, send);
  assert.equal(f.requests.idle(task), false);
  assert.equal(await f.requests.report(task, "first", usage("tool")), "counted");
  for (let i = 0; i < 4; i++) {
    t.mock.timers.setTime(Date.now() + 5000);
    assert.equal(f.requests.idle(task), true);
  }
  assert.equal(await new Billing(f.db).requests.complete(task, 1), "blocked");
  assert.equal(await f.requests.complete(task, 1), "provisional");
});

test("idle settlement cannot pass queued work, pending dispatch or a failed audit", async (t) => {
  const f = fixture(t);
  const task = await f.open();
  await f.requests.forward(attempt(task), current, async (report) => {
    assert.equal(await report(usage(task)), "counted");
    assert.equal(f.requests.completeIdle(task, 1), false);
  });
  const replay = f.requests.report(task, "first", usage(task));
  assert.equal(f.requests.completeIdle(task, 1), false);
  assert.equal(await replay, "replay");
  f.db.exec("CREATE TRIGGER fail_idle BEFORE INSERT ON audit_log BEGIN SELECT RAISE(ABORT,'unavailable'); END");
  assert.equal(f.requests.completeIdle(task, 1), false);
  assert.equal(f.state().reserved, 10);
  f.db.exec("DROP TRIGGER fail_idle");
  assert.equal(f.requests.completeIdle(task, 1), true);
  assert.equal(f.requests.completeIdle(task, 1), false);
});

test("a gap in approval monitoring cannot revive a completed exchange", async (t) => {
  const f = fixture(t);
  const task = await f.open();
  await f.requests.forward(attempt(task), current, send);
  await f.requests.report(task, "first", usage("tool"));
  assert.equal(f.requests.idle(task), true);
  t.mock.timers.setTime(Date.now() + 10001);
  assert.equal(f.requests.idle(task), false);
  assert.equal(await f.requests.complete(task, 1), "blocked");
});

test("unknown prices, missing reports, mismatched amounts and incomplete request sets cannot settle", async (t) => {
  const f = fixture(t);
  assert.throws(() => f.billing.guard({ ...f.adapter, billing: { ...f.adapter.billing, offlinePricing: { account, tariff: "unknown" } } }));
  const task = await f.open();
  assert.equal(await f.requests.complete(task, 0), "blocked");
  await f.requests.forward(attempt(task), current, send);
  assert.equal(await f.requests.complete(task, 1), "blocked");
  assert.equal(f.statements.record(f.statement(0)), "deferred");
  const item = usage("test");
  for (const bad of [
    { ...item, tokens: undefined },
    { ...item, cents: 0 },
    { ...item, tokens: { ...item.tokens, tariff: "unknown" } },
    { ...item, tokens: { ...item.tokens, input: -1 } },
  ])
    assert.equal(await f.requests.report(task, "first", bad), "invalid");
  assert.equal(await f.requests.report(task, "first", item), "counted");
  assert.equal(await f.requests.complete(task, 1), "blocked");
  assert.equal(f.state().reserved, 10);
  assert.equal(f.state().blocked, true);
});

test("a receipt cannot settle an in-flight transport, even if delivery later fails", async (t) => {
  const f = fixture(t);
  const task = await f.open();
  const started = Promise.withResolvers<void>(),
    finish = Promise.withResolvers<void>();
  const run = f.requests.forward(attempt(task), current, async (report) => {
    await report(usage("first"));
    started.resolve();
    await finish.promise;
    throw Error("uncertain");
  });
  await started.promise;
  assert.equal(await new Billing(f.db).requests.complete(task, 1), "blocked");
  finish.resolve();
  assert.equal(await run, "uncertain");
  assert.equal(await f.requests.complete(task, 1), "blocked");
  assert.equal(f.state().reserved, 10);
});

test("rollback, post-settlement conflicts and bad statements never silently change the balance", async (t) => {
  const f = fixture(t);
  const task = await f.finish();
  const s = f.statement(3);
  assert.throws(() => f.statements.record({ ...s, cents: -1 }));
  assert.throws(() => f.statements.record({ ...s, month: "2025-12" }));
  assert.throws(() => f.statements.record({ ...s, through: Date.now() }));
  f.db.exec("CREATE TEMP TRIGGER deny_audit BEFORE INSERT ON audit_log BEGIN SELECT RAISE(ROLLBACK,'interrupted'); END");
  assert.throws(() => f.statements.record(s));
  assert.equal(f.state().gateway?.budgetCents, 3);
  assert.equal(f.state().blocked, true);
  assert.ok("error" in (await f.run()));
  f.db.exec("DROP TRIGGER deny_audit");
  assert.equal(f.statements.record(s), "adjusted");
  assert.equal(f.state().blocked, false);
  assert.equal(await f.requests.report(task, "first", usage(task)), "replay");
  assert.equal(await f.requests.report(task, "first", usage(task, 99)), "conflict");
  assert.equal(f.state().blocked, true);
  assert.equal(f.statements.record(f.statement(3)), "deferred");
  assert.equal(f.state().gateway?.budgetCents, 3);
});

test("rolled-back usage disputes block even without an open prompt and survive ordinary stops", async (t) => {
  const f = fixture(t);
  const id = await f.finish();
  f.db.exec("CREATE TEMP TRIGGER deny_dispute BEFORE INSERT ON audit_log WHEN NEW.outcome='disputed' BEGIN SELECT RAISE(ROLLBACK,'offline'); END");
  assert.equal(await f.requests.report(id, "first", usage(id, 99)), "unavailable");
  f.db.exec("DROP TRIGGER deny_dispute");
  f.requests.stop(id);
  assert.equal(f.state().blocked, true);
  assert.ok("error" in (await f.run()));
  assert.equal(await f.requests.report(id, "first", usage(id, 99)), "conflict");
  assert.equal(f.state().blocked, true);
  assert.equal(f.db.prepare("SELECT disputed FROM billing_gateway_prompts WHERE task=?").get(id)?.disputed, 1);
});

for (const early of [true, false])
  test("failed statement binds amount through retry, early failure " + early, async (t) => {
    const f = fixture(t);
    await f.finish();
    const s = f.statement(60);
    f.db.exec(early ? "PRAGMA synchronous=NORMAL" : "CREATE TEMP TRIGGER fail_report BEFORE INSERT ON audit_log BEGIN SELECT RAISE(ROLLBACK,'offline'); END");
    assert.throws(() => f.statements.record(s));
    f.db.exec(early ? "PRAGMA synchronous=FULL" : "DROP TRIGGER fail_report");
    const other = new Billing(f.db);
    assert.throws(() => other.statements.record({ ...s, cents: 2 }));
    assert.equal(f.state().blocked, true);
    assert.ok("error" in (await f.run()));
    assert.equal(other.statements.record(s), "paused");
    assert.equal(f.state().blocked, true);
    assert.equal(other.statements.record({ ...s, revision: 1, cents: 2 }), "matched");
    assert.equal(f.state().blocked, false);
  });

for (const late of [true, false])
  test("UTC rollover holds a prompt completed in February, late usage " + late, async (t) => {
    const f = fixture(t);
    t.mock.timers.setTime(Date.UTC(2026, 1, 1) - 5);
    const id = await f.open();
    await f.requests.forward(attempt(id), current, send);
    if (late) t.mock.timers.setTime(Date.UTC(2026, 1, 1) + 5);
    assert.equal(await f.requests.report(id, "first", usage(id)), "counted");
    if (!late) t.mock.timers.setTime(Date.UTC(2026, 1, 1) + 5);
    assert.equal(await f.requests.complete(id, 1), "blocked");
    assert.equal(f.state().reserved, 10);
    assert.ok("error" in (await f.run()));
  });

test("automatic discrepancy recovery cannot undo a desktop owner pause or spend past the monthly stop", async (t) => {
  const f = fixture(t, 20);
  await f.finish();
  assert.equal(f.statements.record(f.statement(60)), "paused");
  const revision = f.billing.view([]).revision;
  assert.equal(
    f.billing.change({ kind: "user" }, { provider, revision, rule: { mode: "subscription", sources: [], taskCents: 10, monthlyCents: 20, stopPercent: 80 } }, [
      f.adapter,
    ]),
    undefined,
  );
  let next = f.statement(2);
  const stop = f.statements.schedule(async () => [next], { intervalMs: 1000 });
  t.after(stop);
  await setImmediate();
  assert.equal(f.state().gateway?.paused, false);
  assert.equal(f.state().override?.mode, "subscription");
  assert.ok("error" in (await f.run()));
  f.authorize();
  next = f.statement(60);
  t.mock.timers.tick(1000);
  await setImmediate();
  assert.equal(f.state().gateway?.paused, true);
  next = f.statement(16);
  t.mock.timers.tick(1000);
  await setImmediate();
  assert.equal(f.state().gateway?.paused, false);
  assert.equal(f.state().gateway?.budgetCents, 16);
  assert.ok("error" in (await f.run()));
});

for (const failure of ["batch", "sync", "queue"])
  test("unprocessed late usage cannot hide a dispute after " + failure + " failure", async (t) => {
    const f = fixture(t);
    const task = await f.finish();
    const open = await f.open();
    if (failure === "batch") await f.requests.forward(attempt(open, "earlier"), current, send);
    async function interrupt(input: number) {
      const batch: Promise<unknown>[] = [];
      if (failure === "batch") {
        f.db.exec("CREATE TEMP TRIGGER fail_hold BEFORE INSERT ON audit_log WHEN NEW.outcome='reported' BEGIN SELECT RAISE(ROLLBACK,'offline'); END");
        batch.push(f.requests.report(open, "earlier", usage(open)));
      } else if (failure === "sync") f.db.exec("PRAGMA synchronous=NORMAL");
      else for (let i = 0; i < 128; i++) batch.push(f.requests.report(task, "first", usage(task)));
      batch.push(f.requests.report(task, "first", usage(task, input)));
      const results = await Promise.all(batch);
      assert.equal(results.at(-1), "unavailable");
      if (failure === "batch") f.db.exec("DROP TRIGGER fail_hold");
      if (failure === "sync") f.db.exec("PRAGMA synchronous=FULL");
    }
    await interrupt(100);
    assert.equal(f.state().blocked, false);
    await interrupt(99);
    assert.equal(f.state().blocked, true);
    assert.equal(await new Billing(f.db).requests.forward(attempt(open), current, send), "blocked");
  });

test("a failed sync check cannot wedge an unrelated month or forget a comparable interruption", async (t) => {
  const f = fixture(t);
  await f.finish();
  const s = f.statement(60);
  const empty = { ...s, month: "2025-12", through: Date.UTC(2026, 0, 1) - 1 };
  f.db.exec("PRAGMA synchronous=NORMAL");
  assert.equal(f.statements.record(empty), "deferred");
  f.db.exec("PRAGMA synchronous=FULL");
  assert.equal(f.statements.record(empty), "deferred");
  assert.equal(f.state().blocked, false);
  await f.open();
  f.db.exec("PRAGMA synchronous=NORMAL");
  assert.throws(() => f.statements.record(s));
  f.db.exec("PRAGMA synchronous=FULL");
  assert.equal(f.statements.record(f.statement(2)), "deferred");
  assert.equal(f.state().blocked, true);
  assert.throws(() => f.statements.record({ ...s, cents: 2 }));
  assert.equal(f.statements.record(s), "paused");
});

for (const before of [true, false])
  test("a late conflict vetoes completion even with a full queue and first report queued " + before, async (t) => {
    const f = fixture(t);
    const task = await f.open(),
      other = await f.open();
    await f.requests.forward(attempt(task), current, send);
    const report = (input = 100) => f.requests.report(task, "first", usage(task, input));
    const first = report();
    if (!before) await first;
    const closing = f.requests.complete(task, 1);
    const pending = Array.from({ length: before ? 126 : 127 }, () => report());
    assert.equal(await report(99), "unavailable");
    assert.equal(await first, "counted");
    assert.equal(await closing, "blocked");
    await Promise.all(pending);
    assert.equal(f.state().blocked, true);
    assert.equal(await new Billing(f.db).requests.forward(attempt(other), current, send), "blocked");
  });

test("an exact retry during a full queue still permits a single measured settlement", async (t) => {
  const f = fixture(t);
  const task = await f.open();
  await f.requests.forward(attempt(task), current, send);
  const first = f.requests.report(task, "first", usage(task));
  const closing = f.requests.complete(task, 1);
  const pending = Array.from({ length: 127 }, () => f.requests.report(task, "first", usage(task)));
  assert.equal(await pending.at(-1), "unavailable");
  assert.equal(await first, "counted");
  assert.equal(await closing, "provisional");
  await Promise.all(pending);
  assert.equal(f.state().blocked, false);
});

test("a conflict received before completion survives a failed sync check", async (t) => {
  const f = fixture(t);
  const task = await f.open();
  await f.requests.forward(attempt(task), current, send);
  await f.requests.report(task, "first", usage(task));
  f.db.exec("PRAGMA synchronous=NORMAL");
  assert.equal(await f.requests.report(task, "first", usage(task, 99)), "unavailable");
  f.db.exec("PRAGMA synchronous=FULL");
  assert.equal(await new Billing(f.db).requests.complete(task, 1), "blocked");
  assert.ok("error" in (await f.run()));
});
