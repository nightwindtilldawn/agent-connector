import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setImmediate } from "node:timers/promises";
import { syntheticAccounts } from "../src/api-routes/accounts.ts";
import { conversationCosts, type ConversationReport } from "../src/api-routes/conversation-costs.ts";
import { trialReports } from "../src/api-routes/claude-reporting.ts";
import { costEndpoint } from "../src/api-routes/claude-costs.ts";
import { price, sonnetTariff } from "../src/api-routes/pricing.ts";
import { Billing } from "../src/billing.ts";
import { openDb } from "../src/db.ts";
import { AuditLog } from "../src/messaging/audit.ts";

const provider = "claude-agent";
const current = () => true;
const workspace = "wrkspc_Offline";
const now = Date.UTC(2026, 0, 12);

function fixture(t: TestContext, durable = false) {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now });
  const root = durable ? mkdtempSync(join(tmpdir(), "conversation-test-")) : undefined;
  const file = root ? join(root, "test.sqlite") : ":memory:";
  const db = openDb(file);
  const store = syntheticAccounts();
  const account = store.enable(store.add({ provider, label: "Offline", inference: "synthetic-inference", reporting: "synthetic-reports" }).id);
  const billing = new Billing(db);
  const { requests } = billing;
  const options = { db, store, account, current };
  t.after(() => {
    if (db.isOpen) db.close();
    store.close();
    if (root) rmSync(root, { recursive: true, force: true });
  });
  const pricing = { account: account.id, tariff: sonnetTariff };
  const adapter = billing.guard({
    id: provider,
    workbench: { desktopOnly: true },
    billing: {
      requestMetered: true,
      ...(durable ? { supervisedPricing: pricing } : { offlinePricing: pricing }),
      verify: () => ({ source: "api", currency: "USD" }),
      meter: {
        sources: ["api"],
        async read(id) {
          return { id, source: "api", at: Date.now(), currency: "USD", kind: "estimate", cents: requests.snapshot(id).reported };
        },
        async cancel() {},
      },
    },
    replies: { status: () => undefined, send: (_, __, id) => ({ id: id! }) },
  });
  function configure(pause: boolean) {
    const rule = { mode: pause ? "subscription" : "monitored", sources: pause ? [] : ["api"], monthlyCents: 100, taskCents: 80, stopPercent: 99 };
    const change = { revision: billing.view([]).revision, provider, rule, ...(!pause && { acceptOvershoot: true }) };
    assert.equal(billing.change({ kind: "user" }, change, [adapter]), undefined);
  }
  configure(false);
  const send = () => adapter.replies!.send("offline", "hello");
  async function prompt(scale = 1) {
    const result = await send();
    assert.ok("id" in result);
    const task = result.id;
    const tokens = { tariff: sonnetTariff, input: 5000 * scale, output: 1000 * scale };
    const cents = price(tokens)!.cents;
    assert.equal(await requests.forward({ task, identity: task, attempt: "call", ceiling: Math.max(1, cents) }, current, () => {}), "sent");
    if (!scale) {
      requests.stop(task);
      return;
    }
    assert.equal(await requests.report(task, "call", { receipt: task, evidence: "test", tokens, cents }), "counted");
    assert.equal(await requests.complete(task, 1), "provisional");
  }
  function report(cents: number, revision = 0): ConversationReport {
    return { provider, account: account.id, through: now, revision, month: "2026-01", currency: "USD", cents };
  }
  function watch(extra: Partial<Parameters<typeof conversationCosts>[0]>) {
    const costs = conversationCosts({ ...options, ...extra });
    t.after(costs.close);
    return costs;
  }
  return { ...options, billing, file, prompt, send, report, configure, watch };
}

test("Claude reads only the pinned workspace every five hours, even while spending is paused, and resumes reporting on reopen", async (t) => {
  const f = fixture(t, true);
  const admin = "sk-ant-admin-synthetic-report";
  const saved = () => f.store.list()[0];
  const requests: Request[] = [];
  let cents = 4;
  const transport = async (req: Request) => {
    requests.push(req);
    const url = new URL(req.url);
    const starting_at = url.searchParams.get("starting_at");
    const ending_at = url.searchParams.get("ending_at");
    return Response.json({
      data_refreshed_at: new Date().toISOString(),
      has_more: false,
      data: [
        {
          starting_at,
          ending_at,
          group: { workspace_id: workspace },
          cost: { currency: "USD", amount: cents + ".000000" },
        },
      ],
    });
  };
  const open = () => trialReports(f.db, saved, transport, { workspace, admin });
  const r = open();
  t.after(r.stop);
  assert.equal(requests.length, 0);
  r.bind(f.account, workspace);
  await setImmediate();
  assert.equal(requests.length, 2);
  await f.prompt();
  assert.equal(r.view()?.estimatedMicros, 30000);
  assert.equal(r.view()?.budgetCents, 4);
  assert.equal(r.view()?.reportedCents, null);
  const period = 5 * 3600000;
  async function tick(expected: number) {
    t.mock.timers.tick(period - 1);
    await setImmediate();
    assert.equal(requests.length, expected - 2);
    t.mock.timers.tick(1);
    await setImmediate();
    assert.equal(requests.length, expected);
  }
  await tick(4);
  assert.equal(r.view()?.reportedCents, 4);
  assert.equal(r.view()?.budgetCents, 4);
  assert.equal(r.view()?.estimatedMicros, 30000);
  cents = 60;
  await tick(6);
  assert.ok(r.view()?.discrepancy && r.view()?.blocked);
  f.configure(true);
  cents = 0;
  await tick(8);
  assert.equal(r.view()?.discrepancy, false);
  assert.ok(r.view()?.ownerPaused && r.view()?.blocked);
  assert.equal(r.view()?.budgetCents, 0);
  r.stop();
  t.mock.timers.tick(period);
  assert.equal(requests.length, 8);
  assert.throws(() => trialReports(f.db, saved, transport, { workspace: "wrkspc_Elsewhere", admin }));
  const reopened = open();
  t.after(reopened.stop);
  await setImmediate();
  assert.equal(requests.length, 10);
  assert.ok(reopened.view()?.ownerPaused);
  assert.ok(!JSON.stringify(reopened.view()).includes(admin));
  for (const req of requests) {
    const url = new URL(req.url);
    assert.equal(url.origin + url.pathname, costEndpoint);
    assert.equal(url.searchParams.get("workspace_ids[]"), workspace);
    assert.equal(req.headers.get("x-api-key"), admin);
    assert.equal(req.method, "GET");
    assert.equal(req.redirect, "error");
  }
  f.store.disable(f.account.id);
  t.mock.timers.tick(period);
  await setImmediate();
  assert.equal(requests.length, 10);
});

test("Claude workspace changes before the first send keep later reports bound to the verified destination", async (t) => {
  const f = fixture(t, true);
  const saved = () => f.store.list()[0];
  const admin = "sk-ant-admin-synthetic-report";
  const targets: string[] = [];
  const transport = async (req: Request) => {
    targets.push(new URL(req.url).searchParams.get("workspace_ids[]")!);
    return Response.json({});
  };
  const first = trialReports(f.db, saved, transport, { workspace, admin });
  first.bind(f.account, workspace);
  first.stop();
  const second = "wrkspc_Second";
  const estimates = trialReports(f.db, saved, transport);
  estimates.stop();
  estimates.bind(f.account, second);
  await f.prompt();
  estimates.stop();
  assert.throws(() => estimates.bind(f.account, workspace));
  assert.throws(() => trialReports(f.db, saved, transport, { workspace, admin }));
  const resumed = trialReports(f.db, saved, transport, { workspace: second, admin });
  t.after(resumed.stop);
  await setImmediate();
  assert.deepEqual(targets, [workspace, workspace, second, second]);
  assert.equal(resumed.view()?.estimatedMicros, 30000);
});

test("a Claude reporting key cannot claim an unscoped ledger or settle an unresolved send", async (t) => {
  const f = fixture(t, true);
  const admin = "sk-ant-admin-synthetic-report";
  const saved = () => f.store.list()[0];
  const requests: Request[] = [];
  const transport = async (req: Request) => {
    requests.push(req);
    return Response.json({});
  };
  assert.throws(() => trialReports(f.db, saved, transport, { workspace, admin: "sk-ant-inference" }));
  await f.prompt(0);
  assert.throws(() => trialReports(f.db, saved, transport, { workspace, admin }));
  const r = trialReports(f.db, saved, transport);
  t.after(r.stop);
  assert.ok(r.view()?.reservedCents && r.view()?.blocked);
  t.mock.timers.tick(5 * 3600000);
  await setImmediate();
  assert.equal(requests.length, 0);
});

test("gross provider costs replace only covered estimates, with included, paid and unknown amounts separate", async (t) => {
  const f = fixture(t, true);
  await f.prompt();
  t.mock.timers.tick(1);
  let report = { ...f.report(5), includedCents: 2, paidCents: 1 };
  const costs = f.watch({ read: async () => [report] });
  await costs.poll();
  await f.prompt();
  assert.deepEqual(costs.view(), {
    estimatedMicros: 60_000,
    reportedCents: 5,
    includedCents: 2,
    paidCents: 1,
    unknownCents: 2,
    through: now,
    reportStatus: "current",
    budgetCents: 9,
    reservedCents: 0,
    stopCents: 99,
    ownerPaused: false,
    discrepancy: false,
    exhausted: false,
    blocked: false,
  });
  await costs.poll();
  assert.equal(f.db.prepare("SELECT COUNT(*) AS n FROM billing_gateway_statements").get()!.n, 1);
  report = { ...f.report(6, 1), includedCents: 6, paidCents: 2 };
  await costs.poll();
  assert.equal(costs.view().includedCents, null);
  assert.equal(costs.view().paidCents, null);
  assert.equal(costs.view().unknownCents, 6);
  assert.equal(costs.view().budgetCents, 10);
  costs.close();
  f.db.close();
  const fresh = openDb(f.file);
  try {
    const restart = f.watch({ db: fresh });
    assert.equal(restart.view().reportedCents, 6);
    assert.equal(restart.view().unknownCents, 6);
    assert.equal(restart.view().budgetCents, 10);
  } finally {
    fresh.close();
  }
});

test("empty accounts wait for usage and conflicting allocation replays cannot relabel a charge", async (t) => {
  const f = fixture(t, true);
  let reports: ConversationReport[] = [];
  const costs = f.watch({ read: async () => reports });
  await costs.poll();
  assert.equal(costs.view().reportStatus, "waiting");
  assert.equal(costs.view().reportedCents, null);
  await f.prompt();
  t.mock.timers.tick(1);
  reports = [{ ...f.report(3), includedCents: 3, paidCents: 0 }];
  await costs.poll();
  assert.equal(costs.view().includedCents, 3);
  reports = [{ ...f.report(3), includedCents: 0, paidCents: 3 }];
  await costs.poll();
  assert.equal(costs.view().reportStatus, "unavailable");
  assert.equal(costs.view().paidCents, null);
  assert.equal(costs.view().unknownCents, 3);
  assert.equal(costs.view().budgetCents, 3);
  costs.close();
  f.db.close();
  const db = openDb(f.file);
  try {
    const reopened = f.watch({ db, read: async () => reports });
    await reopened.poll();
    assert.equal(reopened.view().reportStatus, "unavailable");
    assert.equal(reopened.view().paidCents, null);
    reports = [{ ...f.report(3, 1), includedCents: 0, paidCents: 3 }];
    await reopened.poll();
    assert.equal(reopened.view().paidCents, 3);
    assert.equal(reopened.view().budgetCents, 3);
  } finally {
    db.close();
  }
});

for (const failure of ["busy", "trigger", "busy through shutdown"])
  test("a funding conflict stays hidden until saved after a failed write · " + failure, async (t) => {
    const f = fixture(t, true);
    await f.prompt();
    t.mock.timers.tick(1);
    const original = { ...f.report(3), includedCents: 3, paidCents: 0 };
    let report = original;
    const read = async () => [report];
    const costs = f.watch({ read });
    await costs.poll();
    assert.equal(costs.view().includedCents, 3);
    f.db.exec("PRAGMA busy_timeout=0");
    const lock = openDb(f.file);
    try {
      if (failure !== "trigger") lock.exec("BEGIN IMMEDIATE");
      else f.db.exec("CREATE TRIGGER refuse_conflict BEFORE UPDATE ON chat_funding BEGIN SELECT RAISE(ABORT,'locked'); END");
      report = { ...original, includedCents: 0, paidCents: 3 };
      await costs.poll();
      assert.equal(costs.view().reportStatus, "unavailable");
      assert.equal(costs.view().includedCents, null);
      assert.equal(costs.view().paidCents, null);
      assert.equal(costs.view().unknownCents, 3);
      report = original;
      if (failure === "busy through shutdown") {
        costs.close();
        f.db.close();
      } else {
        await costs.poll();
        assert.equal(costs.view().reportStatus, "unavailable");
      }
    } finally {
      lock.close();
    }
    if (failure === "trigger") f.db.exec("DROP TRIGGER refuse_conflict");
    if (f.db.isOpen) {
      await costs.poll();
      assert.equal(costs.view().reportStatus, "unavailable");
      assert.equal(costs.view().unknownCents, 3);
      costs.close();
      f.db.close();
    }
    const db = openDb(f.file);
    try {
      const fresh = f.watch({ db, read });
      assert.equal(fresh.view().unknownCents, 3);
      await fresh.poll();
      assert.equal(fresh.view().unknownCents, 3);
      assert.equal(fresh.view().reportStatus, "unavailable");
      report = { ...original, revision: 1, includedCents: 0, paidCents: 3 };
      await fresh.poll();
      assert.equal(fresh.view().reportStatus, "current");
      assert.equal(fresh.view().paidCents, 3);
      assert.equal(fresh.view().budgetCents, 3);
    } finally {
      db.close();
    }
  });

for (const clean of [true, false])
  test("only a clean last reader close preserves a known split · " + clean, async (t) => {
    const f = fixture(t, true);
    await f.prompt();
    t.mock.timers.tick(1);
    const read = async () => [{ ...f.report(3), includedCents: 3, paidCents: 0 }];
    const first = f.watch({ read });
    await first.poll();
    const second = f.watch({ read });
    await second.poll();
    first.close();
    first.close();
    assert.equal(second.view().includedCents, 3);
    if (clean) second.close();
    f.db.close();
    const db = openDb(f.file);
    try {
      assert.equal(f.watch({ db }).view().includedCents, clean ? 3 : null);
      const after = f.watch({ db, read });
      await after.poll();
      assert.equal(after.view().includedCents, clean ? 3 : null);
      assert.equal(after.view().budgetCents, 3);
    } finally {
      db.close();
    }
  });

test("a new reporting scope cannot clear a discrepancy across restart", async (t) => {
  const f = fixture(t, true);
  await f.prompt();
  t.mock.timers.setTime(now + 2 * 86400000);
  let cents = 90;
  const filter = { apiKeyId: "apikey_Example", model: "claude-sonnet-4-6" };
  const readCosts = async (url: URL) =>
    Response.json({
      data: [
        {
          starting_at: url.searchParams.get("starting_at"),
          ending_at: url.searchParams.get("ending_at"),
          group: { workspace_id: workspace, api_key_id: filter.apiKeyId, model: filter.model },
          cost: { currency: "USD", amount: cents.toFixed(6) },
        },
      ],
      data_refreshed_at: new Date().toISOString(),
      has_more: false,
      next_page: null,
    });
  const costs = f.watch({ workspace, filter, readCosts });
  await costs.poll();
  assert.equal(costs.view().discrepancy, true);
  costs.close();
  f.db.close();
  const db = openDb(f.file);
  try {
    t.mock.timers.tick(3600000);
    cents = 0;
    for (const changed of [{ ...filter, apiKeyId: "apikey_Other" }, { ...filter, model: "claude-other" }, undefined])
      assert.throws(() => f.watch({ db, workspace, filter: changed, readCosts }), /scope changed/);
    assert.throws(() => f.watch({ db, workspace: "wrkspc_Other", filter, readCosts }), /scope changed/);
    assert.throws(() => f.watch({ db, read: async () => [] }), /scope changed/);
    assert.equal(f.watch({ db }).view().blocked, true);
    cents = 3;
    const same = f.watch({ db, workspace, filter, readCosts });
    await same.poll();
    assert.equal(same.view().discrepancy, false);
    assert.equal(same.view().budgetCents, 3);
  } finally {
    db.close();
  }
});

test("scheduled correction clears only the statement alert, even if the owner paused while waiting", async (t) => {
  const f = fixture(t);
  await f.prompt();
  t.mock.timers.tick(1);
  const queue = [f.report(5), f.report(4, 1)];
  const costs = f.watch({ intervalMs: 1000, tolerance: { percent: 0, minimumCents: 1 }, read: async () => [queue.shift()!] });
  await costs.poll();
  assert.equal(costs.view().discrepancy, true);
  f.configure(true);
  const revision = f.billing.view([]).revision;
  t.mock.timers.tick(1000);
  await setImmediate();
  assert.equal(costs.view().discrepancy, false);
  assert.equal(costs.view().ownerPaused, true);
  assert.equal(costs.view().blocked, true);
  assert.equal(f.billing.view([]).revision, revision);
  assert.ok("error" in (await f.send()));
  costs.close();
  t.mock.timers.tick(2000);
  assert.equal(queue.length, 0);
});

test("included credits never reopen an exhausted budget after automatic recovery", async (t) => {
  const f = fixture(t);
  await f.prompt(20);
  t.mock.timers.tick(1);
  let current = f.report(111);
  const costs = f.watch({ read: async () => [{ ...current, includedCents: current.cents, paidCents: 0 }] });
  await costs.poll();
  assert.equal(costs.view().discrepancy, true);
  current = f.report(99, 1);
  await costs.poll();
  assert.equal(costs.view().discrepancy, false);
  assert.equal(costs.view().includedCents, 99);
  assert.equal(costs.view().paidCents, 0);
  assert.equal(costs.view().budgetCents, 99);
  assert.equal(costs.view().exhausted, true);
  assert.equal(costs.view().blocked, true);
  assert.ok("error" in (await f.send()));
});

test("older, mismatched, failed and revoked reads cannot clear a pause or expose source errors", async (t) => {
  const f = fixture(t);
  await f.prompt();
  t.mock.timers.tick(1);
  const initial = f.report(54, 2);
  let reports = [initial];
  const costs = f.watch({
    read: async () => {
      if (!reports.length) throw Error("synthetic-do-not-log");
      return reports;
    },
  });
  await costs.poll();
  const correction = f.report(3, 3);
  for (reports of [[f.report(3, 1)], [f.report(3, 2)], [{ ...correction, account: "other" }], [{ ...correction, provider: "other" }], []]) {
    await costs.poll();
    assert.equal(costs.view().reportStatus, "unavailable");
    assert.equal(costs.view().reportedCents, 54);
    assert.equal(costs.view().discrepancy, true);
  }
  const reply = Promise.withResolvers<ConversationReport[]>();
  let count = 0;
  const pending = f.watch({
    read: () => {
      count++;
      return reply.promise;
    },
  });
  const poll = pending.poll();
  assert.equal(pending.poll(), poll);
  f.store.disable(f.account.id);
  reply.resolve([correction]);
  await poll;
  assert.equal(count, 1);
  assert.equal(pending.view().blocked, true);
  assert.equal(pending.view().discrepancy, true);
  assert.doesNotMatch(JSON.stringify(new AuditLog(f.db).recent()), /synthetic-do-not-log/);
});

test("missing usage retains the full reservation and excludes the interval from settlement", async (t) => {
  const f = fixture(t);
  await f.prompt();
  await f.prompt(0);
  t.mock.timers.tick(1);
  const costs = f.watch({ read: async () => [{ ...f.report(0), includedCents: 0 }] });
  await costs.poll();
  assert.equal(costs.view().reportStatus, "deferred");
  assert.equal(costs.view().reportedCents, null);
  assert.equal(costs.view().estimatedMicros, 30_000);
  assert.equal(costs.view().budgetCents, 4);
  assert.equal(costs.view().reservedCents, 80);
  assert.equal(costs.view().blocked, true);
});

test("Claude workspace analytics use the reporting key only and do not imply a payment", async (t) => {
  const f = fixture(t);
  await f.prompt();
  t.mock.timers.setTime(now + 2 * 86_400_000);
  let scope = workspace;
  const costs = f.watch({
    workspace,
    readCosts: async (url, init) => {
      assert.equal(url.searchParams.get("workspace_ids[]"), workspace);
      assert.equal(new Headers(init.headers).get("x-api-key"), "synthetic-reports");
      const row = {
        starting_at: url.searchParams.get("starting_at"),
        ending_at: url.searchParams.get("ending_at"),
        group: { workspace_id: scope },
        cost: { currency: "USD", amount: "4.000000" },
      };
      return Response.json({ data: [row], data_refreshed_at: new Date().toISOString(), has_more: false, next_page: null });
    },
  });
  await costs.poll();
  assert.equal(costs.view().reportStatus, "current");
  assert.equal(costs.view().reportedCents, 4);
  assert.equal(costs.view().paidCents, null);
  assert.equal(costs.view().includedCents, null);
  assert.equal(costs.view().unknownCents, 4);
  scope = "other";
  await costs.poll();
  assert.equal(costs.view().reportStatus, "unavailable");
  assert.equal(costs.view().budgetCents, 4);
  assert.throws(() => f.watch({ workspace, readCosts: async () => new Response(), read: async () => [] }));
});
