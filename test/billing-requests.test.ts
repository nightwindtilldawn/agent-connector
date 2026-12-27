import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { setImmediate } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { Billing } from "../src/billing.ts";
import type { Meter, Reading } from "../src/billing-meter.ts";
import { recoverBillingRequests, type RequestReport } from "../src/billing-requests.ts";
import type { Rule } from "../src/billing-types.ts";
import { composeEngine } from "../src/compose.ts";
import { openDb } from "../src/db.ts";
import type { AgentIntegration } from "../src/messaging/integration.ts";
import { workbenchIntegrations } from "../src/messaging/integrations/index.ts";
import { migrate, MIGRATIONS } from "../src/migrations.ts";

const rule: Rule = { mode: "monitored", sources: ["api"], taskCents: 50, monthlyCents: 100, stopPercent: 80 };
const provider = "synthetic";
const period = "2026-01";
const current = () => true;
const ignore = () => {};
const request = (task: string, attempt = "retry", ceiling = 15) => ({ task, attempt, identity: "sample", ceiling });
const usage = (receipt: string, cents = 10) => ({ receipt, cents, evidence: "synthetic usage" });
const reading = (id: string, cents: number, kind: Reading["kind"] = "actual"): Reading => ({ id, source: "api", currency: "USD", kind, cents, at: Date.now() });

function temporary(t: TestContext) {
  const dataDir = mkdtempSync(join(tmpdir(), "billing-writer-"));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  return { dataDir, ledger: join(dataDir, "ledger.db") };
}

function fixture(t: TestContext, db = openDb(":memory:"), now = Date.UTC(2026, 0, 15)) {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now });
  t.after(() => {
    if (db.isOpen) db.close();
  });
  const billing = new Billing(db);
  const requests = billing.requests;
  const cancelled: string[] = [];
  const meter: Meter = {
    sources: ["api"],
    async read(id) {
      return reading(id, requests.snapshot(id).reported, "estimate");
    },
    async cancel(id) {
      cancelled.push(id);
    },
  };
  const adapter: AgentIntegration = {
    id: provider,
    billing: { requestMetered: true, meter, verify: () => ({ source: "api", currency: "USD" }) },
    replies: { status: () => undefined, send: (_, __, id) => ({ id: id! }) },
  };
  const target = billing.guard(adapter);
  const change = (next = rule) =>
    assert.equal(billing.change({ kind: "user" }, { provider, revision: billing.view([]).revision, rule: next, acceptOvershoot: true }, [adapter]), undefined);
  change();
  const run = async () => target.replies!.send("session", "sample");
  async function open() {
    const r = await run();
    assert.ok("id" in r, JSON.stringify(r));
    return r.id;
  }
  const state = () => billing.view([adapter]).providers[0];
  const tick = async (ms = 1000) => {
    t.mock.timers.tick(ms);
    await setImmediate();
  };
  return { db, requests, adapter, meter, cancelled, change, run, open, state, tick };
}

test("schema 50 preserves legacy reservations without granting them request accounting", async (t) => {
  const db = openDb(
    ":memory:",
    MIGRATIONS.filter((m) => m.version <= 49),
  );
  t.after(() => db.close());
  db.exec(`INSERT INTO billing_tasks(id,provider,integration,source,month,mode,reserved,stop_at,opened,observed)
    VALUES ('existing','synthetic','synthetic','api','2026-01','monitored',35,28,1,1)`);
  migrate(db);
  recoverBillingRequests(db);
  assert.deepEqual({ ...db.prepare("SELECT reserved,stopping,request_metered FROM billing_tasks").get() }, { reserved: 35, stopping: 0, request_metered: 0 });
  assert.equal(await new Billing(db).requests.forward(request("existing"), current, ignore), "blocked");
  assert.throws(() => db.exec("UPDATE billing_tasks SET request_metered=1, mode='strict'"), /CHECK/);
});

test("request metering refuses mixed funding and requires the monitored API rule", async (t) => {
  const f = fixture(t);
  f.change({ ...rule, sources: ["api", "credits"] });
  assert.ok("error" in (await f.run()));
  assert.equal(f.state().pending, 0);
  f.change();
  const task = await f.open();
  assert.equal(await f.requests.forward(request(task), () => false, ignore), "blocked");
  assert.equal(f.requests.snapshot(task).requests, 0);
  assert.equal(f.state().blocked, true);
});

test("independent Billing wrappers share one synchronized commit before either callback can dispatch", async (t) => {
  const paths = temporary(t);
  const f = fixture(t, openDb(paths.ledger));
  const task = await f.open();
  const second = new Billing(f.db).requests;
  const reader = new DatabaseSync(paths.ledger, { readOnly: true });
  try {
    assert.equal(f.db.prepare("PRAGMA synchronous").get()?.synchronous, 2);
    assert.equal(f.db.prepare("PRAGMA journal_mode").get()?.journal_mode, "wal");
    const seen: unknown[] = [];
    const send = () => {
      seen.push([f.db.isTransaction, reader.prepare("SELECT COUNT(*) AS n FROM billing_request_holds").get()!.n]);
    };
    assert.deepEqual(await Promise.all([f.requests.forward(request(task, "one"), current, send), second.forward(request(task, "two"), current, send)]), [
      "sent",
      "sent",
    ]);
    assert.deepEqual(seen, [
      [false, 2],
      [false, 2],
    ]);
    assert.equal(f.state().reserved, 50);
    assert.equal(f.requests.snapshot(task).held, 30);
  } finally {
    reader.close();
    f.db.close();
  }
});

test("an aborted batch rolls back every hold and audit entry, and a weaker sync mode refuses work", async (t) => {
  const f = fixture(t);
  const task = await f.open();
  let calls = 0;
  const send = () => {
    calls++;
  };
  f.db.exec(`CREATE TEMP TRIGGER abort_second BEFORE INSERT ON audit_log
    WHEN NEW.action='billing-request' AND NEW.outcome='held' AND (SELECT COUNT(*) FROM billing_request_holds)=2
    BEGIN SELECT RAISE(ROLLBACK,'interrupted'); END`);
  const results = await Promise.all([
    f.requests.forward(request(task, "one"), current, send),
    new Billing(f.db).requests.forward(request(task, "two"), current, send),
  ]);
  assert.deepEqual(results, ["unavailable", "unavailable"]);
  assert.equal(calls, 0);
  assert.equal(f.db.isTransaction, false);
  assert.equal(f.requests.snapshot(task).requests, 0);
  assert.equal(f.db.prepare("SELECT 1 FROM audit_log WHERE action='billing-request'").get(), undefined);
  f.db.exec("DROP TRIGGER abort_second; PRAGMA synchronous=NORMAL");
  assert.equal(await f.requests.forward(request(task), current, send), "unavailable");
  assert.ok("error" in (await f.run()));
  assert.equal(calls, 0);
  f.db.exec("PRAGMA synchronous=FULL");
  assert.equal(await f.requests.forward(request(task), current, send), "sent");
  assert.equal(calls, 1);
});

test("bounded queue handles duplicate bursts, and an async transport holds no writer lock", async (t) => {
  const f = fixture(t);
  const task = await f.open();
  const gate = Promise.withResolvers<void>();
  let calls = 0;
  const work = Array.from({ length: 129 }, () =>
    f.requests.forward(request(task), current, async () => {
      calls++;
      await gate.promise;
    }),
  );
  const results = await Promise.all(work.slice(1));
  assert.equal(results.filter((r) => r === "replay").length, 127);
  assert.equal(results.at(-1), "unavailable");
  assert.equal(await f.requests.forward(request(task, "helper"), current, ignore), "sent");
  gate.resolve();
  assert.equal(await work[0], "sent");
  assert.equal(calls, 1);
  assert.equal(f.requests.snapshot(task).held, 30);
});

test("helpers and retries share the parent stop limit, reports count once even out of order", async (t) => {
  const f = fixture(t);
  const task = await f.open();
  const reports: RequestReport[] = [];
  const results = await Promise.all(
    [
      ["a", 25],
      ["b", 15],
      ["c", 1],
    ].map(([key, n]) =>
      f.requests.forward(request(task, String(key), Number(n)), current, (r) => {
        reports.push(r);
      }),
    ),
  );
  assert.deepEqual(results, ["sent", "sent", "blocked"]);
  assert.equal(f.requests.snapshot(task).held, 40);
  assert.deepEqual(await Promise.all([reports[1](usage("b", 5)), reports[1](usage("b", 5)), reports[0](usage("a", 20))]), ["counted", "replay", "counted"]);
  assert.equal(f.requests.snapshot(task).reported, 25);
  assert.equal(f.requests.snapshot(task).held, 0);
  assert.equal(f.state().reserved, 50);
  assert.equal(f.state().charged, 0);
  assert.equal(await f.requests.forward(request(task, "retry", 16), current, ignore), "blocked");
  assert.equal(await f.requests.forward(request(task, "retry", 15), current, ignore), "sent");
  assert.equal(await f.requests.report(task, "retry", usage("retry", 15)), "counted");
  assert.equal(f.state().blocked, true);
  await f.tick();
  assert.deepEqual(f.cancelled, [task]);
});

test("the monthly stop threshold includes previous actuals and all open holds, without charging them twice", async (t) => {
  const f = fixture(t);
  const paid = await f.open();
  await f.requests.forward(request(paid), current, ignore);
  await f.requests.report(paid, "retry", usage("first"));
  const estimate = f.meter.read;
  f.meter.read = async (id) => reading(id, 74);
  await f.tick();
  assert.equal(f.state().charged, 74);
  f.meter.read = estimate;
  const task = await f.open();
  assert.equal(f.state().reserved, 26);
  assert.deepEqual(await Promise.all(["a", "b", "c"].map((id) => f.requests.forward(request(task, id, 3), current, ignore))), ["sent", "sent", "blocked"]);
  assert.equal(f.requests.snapshot(task).held, 6);
  assert.equal(f.state().reserved, 26);
  await Promise.all(["a", "b"].map((id) => f.requests.report(task, id, usage(id, 3))));
  assert.equal(f.state().blocked, true);
  assert.equal(f.state().charged, 74);
});

test("conflicting attempt identity prevents both dispatches even within a batch", async (t) => {
  const f = fixture(t);
  const task = await f.open();
  let calls = 0;
  const send = () => {
    calls++;
  };
  const input = request(task);
  const first = f.requests.forward(input, current, send);
  input.identity = "a different request";
  const other = f.requests.forward(input, current, send);
  assert.deepEqual(await Promise.all([first, other]), ["blocked", "blocked"]);
  assert.equal(calls, 0);
  assert.equal(f.requests.snapshot(task).unresolved, 1);
  assert.equal(f.state().blocked, true);
});

test("a receipt cannot fund another prompt or revise earlier evidence, even at the same price", async (t) => {
  const f = fixture(t);
  const [a, b] = await Promise.all([f.open(), f.open()]);
  assert.equal(f.state().reserved, 100);
  assert.ok("error" in (await f.run()));
  for (const task of [a, b]) assert.equal(await f.requests.forward(request(task), current, ignore), "sent");
  const item = usage("provider-unique");
  assert.equal(await f.requests.report(a, "retry", item), "counted");
  assert.equal(await f.requests.report(b, "retry", item), "conflict");
  assert.equal(f.requests.snapshot(b).held, 15);
  assert.equal(await f.requests.report(a, "retry", { ...item, evidence: "revised tokens" }), "conflict");
  assert.equal(f.requests.snapshot(a).reported, 10);
  assert.equal(await f.requests.report(b, "retry", usage("correct", 0)), "counted");
  assert.equal(f.requests.snapshot(b).pending, 0);
  assert.equal(f.state().blocked, true);
  const saved = JSON.stringify(f.db.prepare("SELECT * FROM billing_request_holds").all());
  assert.doesNotMatch(saved, /provider-unique|synthetic usage|sample|retry/);
});

test("constructing another guard neither recovers a live task nor duplicates its cancellation", async (t) => {
  const f = fixture(t);
  const task = await f.open();
  new Billing(f.db).guard(f.adapter);
  assert.equal(await f.requests.forward(request(task), current, ignore), "sent");
  assert.deepEqual(f.cancelled, []);
  f.requests.stop(task);
  await f.tick();
  assert.deepEqual(f.cancelled, [task]);
});

test("a report that arrived in the admission batch prevents a second send", async (t) => {
  const f = fixture(t);
  const task = await f.open();
  let sent = false;
  const admission = f.requests.forward(request(task), current, () => {
    sent = true;
  });
  const report = f.requests.report(task, "retry", usage("in flight"));
  assert.deepEqual(await Promise.all([admission, report]), ["blocked", "counted"]);
  assert.equal(sent, false);
  assert.equal(f.requests.snapshot(task).reported, 10);
});

test("receipts and new holds in one failed commit leave the prior exposure unchanged", async (t) => {
  const f = fixture(t);
  const task = await f.open();
  await f.requests.forward(request(task), current, ignore);
  f.db.exec(`CREATE TEMP TRIGGER abort_hold BEFORE INSERT ON billing_request_holds
    BEGIN SELECT RAISE(ABORT, 'ledger unavailable'); END`);
  const report = f.requests.report(task, "retry", usage("response"));
  const next = f.requests.forward(request(task, "helper", 30), current, ignore);
  assert.deepEqual(await Promise.all([report, next]), ["unavailable", "unavailable"]);
  assert.equal(f.requests.snapshot(task).held, 15);
  assert.equal(f.requests.snapshot(task).reported, 0);
  assert.equal(f.db.prepare("SELECT estimate FROM billing_tasks").get()?.estimate, 0);
  f.db.exec("DROP TRIGGER abort_hold");
  assert.equal(await f.requests.report(task, "retry", usage("response")), "counted");
});

test("owner stop jumps the queue and prevents a concurrent sibling from dispatching", async (t) => {
  const f = fixture(t);
  const [a, b] = await Promise.all([f.open(), f.open()]);
  const queued = f.requests.forward(request(a), current, ignore);
  f.requests.stop(a);
  assert.equal(await queued, "blocked");
  assert.equal(f.requests.snapshot(a).requests, 0);
  assert.equal(await f.requests.forward(request(b), current, ignore), "blocked");
});

const failStop = `CREATE TEMP TRIGGER fail_stop BEFORE UPDATE OF stopping ON billing_tasks
  WHEN NEW.stopping=1 BEGIN SELECT RAISE(ROLLBACK,'stop failed'); END`;

for (const failure of ["delivery", "monitor", "conflict"]) {
  test("a rolled back stop after " + failure + " blocks every gateway until recovery and settlement", async (t) => {
    const f = fixture(t);
    f.change({ ...rule, taskCents: 30 });
    const [a, b] = await Promise.all([f.open(), f.open()]);
    const other = new Billing(f.db).requests;
    assert.equal(await other.forward(request(b), current, ignore), "sent");
    f.db.exec(failStop);
    if (failure === "delivery") {
      assert.equal(
        await f.requests.forward(request(a), current, () => {
          throw Error("lost answer");
        }),
        "uncertain",
      );
    } else {
      assert.equal(await f.requests.forward(request(a), current, ignore), "sent");
      if (failure === "monitor") {
        const read = f.meter.read;
        f.meter.read = async (id, signal) => {
          if (id === a) throw Error("lost meter");
          return read(id, signal);
        };
        await f.tick();
        f.meter.read = read;
        assert.deepEqual(f.cancelled, [a]);
      } else {
        assert.equal(await other.forward(request(a, "retry", 12), current, ignore), "unavailable");
      }
    }
    const stopping = () => f.db.prepare("SELECT stopping FROM billing_tasks WHERE id=?").get(a)?.stopping;
    assert.equal(stopping(), 0);
    assert.equal(f.state().blocked, true);
    f.db.exec("DROP TRIGGER fail_stop");
    assert.ok("error" in (await f.run()));
    const blocked = async () => {
      for (const task of [a, b]) assert.equal(await other.forward(request(task, "helper", 2), current, ignore), "blocked");
    };
    await blocked();
    await f.tick(failure === "monitor" ? 5000 : 1000);
    assert.equal(stopping(), 1);
    assert.equal(other.snapshot(a).unresolved, 1);
    assert.deepEqual(f.cancelled, [a]);
    await blocked();
    assert.equal(await other.report(a, "retry", usage("late")), "counted");
    // Keep the sibling's telemetry current across the two five-second cancellation polls.
    assert.equal(await other.report(b, "retry", usage("sibling", 0)), "counted");
    assert.equal(f.state().blocked, true);
    f.meter.read = async (id) => reading(id, id === a ? 10 : 0, id === a ? "actual" : "estimate");
    await f.tick(5000);
    assert.equal(f.state().charged, 10);
    assert.equal(f.state().blocked, false);
    assert.equal(await other.forward(request(b, "recovered", 2), current, ignore), "sent");
  });
}

test("a failed explicit stop vetoes both queued requests and callbacks from the same committed batch", async (t) => {
  const f = fixture(t);
  const [a, b] = await Promise.all([f.open(), f.open()]);
  const other = new Billing(f.db).requests;
  f.db.exec(failStop);
  let calls = 0;
  const send = () => {
    calls++;
  };
  let queued: ReturnType<typeof other.forward> | undefined;
  const first = f.requests.forward(request(a), current, () => {
    queued = other.forward(request(b, "queued", 2), current, send);
    f.requests.stop(a);
  });
  const second = other.forward(request(b), current, send);
  assert.deepEqual(await Promise.all([first, second]), ["sent", "blocked"]);
  assert.equal(await queued, "blocked");
  assert.equal(calls, 0);
  assert.equal(other.snapshot(b).requests, 1);
  f.db.exec("DROP TRIGGER fail_stop");
  await f.tick();
  assert.equal(other.snapshot(a).unresolved, 1);
  assert.equal(other.snapshot(b).unresolved, 1);
});

test("a busy WAL writer prevents the stop transaction from starting without losing cancellation", async (t) => {
  const paths = temporary(t);
  const f = fixture(t, openDb(paths.ledger));
  const task = await f.open();
  await f.requests.forward(request(task), current, ignore);
  const competing = new DatabaseSync(paths.ledger);
  try {
    competing.exec("BEGIN IMMEDIATE");
    assert.equal(f.requests.stop(task), false);
  } finally {
    competing.close();
  }
  try {
    const other = new Billing(f.db).requests;
    assert.equal(await other.forward(request(task, "retry2"), current, ignore), "blocked");
    assert.equal(await other.report(task, "retry", usage("late")), "counted");
    assert.ok("error" in (await f.run()));
    await f.tick();
    assert.deepEqual(f.cancelled, [task]);
    assert.equal(f.db.prepare("SELECT stopping FROM billing_tasks WHERE id=?").get(task)?.stopping, 1);
  } finally {
    f.db.close();
  }
});

test("a policy rewrite after admission leaves the committed request unresolved and unsent", async (t) => {
  const f = fixture(t);
  const task = await f.open();
  let sent = false;
  assert.equal(
    await f.requests.forward(
      request(task),
      () => {
        if (f.requests.snapshot(task).pending) f.change();
        return true;
      },
      () => {
        sent = true;
      },
    ),
    "blocked",
  );
  assert.equal(sent, false);
  assert.equal(f.requests.snapshot(task).unresolved, 1);
  assert.equal(f.state().reserved, 50);
});

test("a report over its ceiling pauses the provider even if the parent budget has room", async (t) => {
  const f = fixture(t);
  const [a, b] = await Promise.all([f.open(), f.open()]);
  await f.requests.forward(request(a), current, ignore);
  assert.equal(await f.requests.report(a, "retry", usage("over", 16)), "counted");
  assert.equal(f.requests.snapshot(a).reported, 16);
  assert.equal(f.state().blocked, true);
  assert.equal(await f.requests.forward(request(b), current, ignore), "blocked");
});

test("uncertain delivery, invalid usage and overshoot never grant capacity", async (t) => {
  const f = fixture(t);
  const task = await f.open();
  assert.equal(
    await f.requests.forward(request(task), current, async () => {
      throw Error("transport disconnected");
    }),
    "uncertain",
  );
  assert.equal(f.requests.snapshot(task).unresolved, 1);
  assert.equal(await f.requests.report(task, "retry", usage("invalid", 0.5)), "invalid");
  assert.equal(f.requests.snapshot(task).held, 15);
  assert.equal(await f.requests.report(task, "retry", usage("real", 52)), "counted");
  assert.equal(f.state().reserved, 52);
  assert.equal(f.state().charged, 0);
  assert.equal(await f.requests.forward(request(task, "new", 1), current, ignore), "blocked");
});

test("unpriced attempts stop the prompt without creating a hold", async (t) => {
  const f = fixture(t);
  const task = await f.open();
  for (const n of [0, 0.5, -1, NaN, Infinity, Number.MAX_SAFE_INTEGER])
    assert.equal(await f.requests.forward(request(task, "bad", n), current, ignore), "blocked");
  assert.equal(f.requests.snapshot(task).requests, 0);
  assert.equal(f.state().blocked, true);
});

test("one recent report cannot refresh a different hold or carry the prompt into a new month", async (t) => {
  const f = fixture(t);
  const task = await f.open();
  await f.requests.forward(request(task), current, ignore);
  await f.tick(9000);
  assert.equal(await f.requests.forward(request(task, "helper"), current, ignore), "sent");
  await f.requests.report(task, "helper", usage("helper"));
  await f.tick();
  assert.equal(await f.requests.forward(request(task, "after"), current, ignore), "blocked");
  assert.equal(f.requests.snapshot(task).unresolved, 1);
  t.mock.timers.setTime(Date.UTC(2026, 1, 1));
  assert.equal(f.state().blocked, true);
  assert.ok("error" in (await f.run()));
  assert.equal(await f.requests.report(task, "retry", usage("late")), "counted");
  assert.equal(f.requests.reconcile(provider, period, 20).reported, 20);
  assert.equal(f.requests.reconcile(provider, "2026-02", 0).reported, 0);
});

test("a meter estimate overtaken by a report cannot undo it, and a later rollback stops the task", async (t) => {
  const f = fixture(t);
  const task = await f.open();
  await f.requests.forward(request(task), current, ignore);
  const poll = Promise.withResolvers<Reading>();
  f.meter.read = () => poll.promise;
  await f.tick();
  const old = reading(task, 0, "estimate");
  await f.requests.report(task, "retry", usage("initial"));
  poll.resolve(old);
  await setImmediate();
  assert.equal(f.state().blocked, false);
  assert.equal(f.requests.snapshot(task).reported, 10);
  await f.tick();
  assert.equal(f.state().blocked, true);
});

test("an actual read before a new request is not final, even if that request has since reported", async (t) => {
  const f = fixture(t);
  const task = await f.open();
  const poll = Promise.withResolvers<Reading>();
  f.meter.read = () => poll.promise;
  await f.tick();
  const obsolete = reading(task, 0);
  await f.requests.forward(request(task), current, ignore);
  await f.requests.report(task, "retry", usage("first"));
  poll.resolve(obsolete);
  await setImmediate();
  assert.equal(f.state().pending, 1);
  assert.equal(f.state().charged, 0);
  assert.deepEqual(f.cancelled, [task]);
  // Re-reading the same cached final must not make it current.
  await f.tick(5000);
  assert.equal(f.state().pending, 1);
  f.meter.read = async (id) => reading(id, 10);
  await f.tick(5000);
  assert.equal(f.state().charged, 10);
});

test("only a fresh read of a definitive task charge settles after late usage, reconciliation is read-only", async (t) => {
  const f = fixture(t);
  const task = await f.open();
  await f.requests.forward(request(task), current, ignore);
  f.meter.read = async (id) => reading(id, 12);
  await f.tick();
  assert.deepEqual(f.requests.reconcile(provider, period, 0), { charged: 0, reported: 0, pending: 1, outstanding: 1, difference: 0, reconciled: false });
  assert.equal(f.state().reserved, 50);
  assert.equal(await f.requests.report(task, "retry", usage("late")), "counted");
  assert.equal(f.state().reserved, 50);
  await f.tick(5000);
  assert.deepEqual(f.requests.reconcile(provider, period, 12), { charged: 12, reported: 10, pending: 0, outstanding: 0, difference: 0, reconciled: true });
  assert.equal(f.requests.reconcile(provider, period, 9).difference, -3);
  assert.equal(f.requests.reconcile(provider, period, 13).reconciled, false);
  assert.throws(() => f.requests.reconcile(provider, period, 1.3));
  assert.throws(() => f.requests.reconcile(provider, "2026-13", 0));
  assert.equal(await f.requests.report(task, "retry", usage("late")), "replay");
  assert.equal(await f.requests.forward(request(task, "later"), current, ignore), "blocked");
  assert.equal(f.state().reserved, 0);
  assert.equal(f.state().charged, 12);
});

for (const [stage, exitCode, outstanding] of [
  ["before hold", 86, 0],
  ["after hold", 87, 1],
  ["before report", 88, 1],
  ["after report", 89, 0],
] as const)
  test("writer exits " + stage + " commit, Engine recovery preserves only committed exposure", async (t) => {
    const paths = temporary(t);
    const f = fixture(t, openDb(paths.ledger), Date.now());
    const task = await f.open();
    f.db.close();
    const child = spawnSync(process.execPath, [fileURLToPath(new URL("./billing-crash.ts", import.meta.url)), paths.ledger, task, stage], {
      windowsHide: true,
      encoding: "utf8",
      timeout: 15000,
    });
    assert.equal(child.status, exitCode, child.error?.message ?? child.stderr);
    const { db } = composeEngine({ ...paths, agents: [], integrations: workbenchIntegrations });
    try {
      const billing = new Billing(db);
      const requests = billing.requests;
      assert.equal(db.prepare("PRAGMA integrity_check").get()?.integrity_check, "ok");
      assert.equal(requests.snapshot(task).unresolved, outstanding);
      assert.equal(requests.snapshot(task).held, outstanding * 15);
      assert.equal(requests.snapshot(task).reported, stage === "after report" ? 10 : 0);
      assert.equal(db.prepare("SELECT estimate FROM billing_tasks WHERE id=?").get(task)?.estimate, requests.snapshot(task).reported);
      recoverBillingRequests(db);
      assert.equal(db.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE action='billing-request' AND outcome='recovered'").get()?.n, 1);
      assert.equal(await requests.forward(request(task), current, ignore), stage === "before hold" ? "blocked" : "replay");
      assert.equal(await requests.forward(request(task, "new"), current, ignore), "blocked");
      if (stage !== "before hold") {
        assert.equal(await requests.report(task, "retry", usage("synthetic receipt")), outstanding ? "counted" : "replay");
        assert.equal(await requests.report(task, "retry", usage("synthetic receipt")), "replay");
        assert.equal(requests.snapshot(task).reported, 10);
        assert.equal(requests.snapshot(task).held, 0);
      }
      assert.equal(billing.view([{ id: provider }]).providers[0].reserved, 50);
    } finally {
      db.close();
    }
  });
