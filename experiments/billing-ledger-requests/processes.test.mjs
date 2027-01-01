// #228 follow-up: can the existing Billing Ledger coordinate request-level
// admission across independent processes? Disposable ledgers, synthetic cents.
// No provider, gateway, key, account, production ledger or paid request.
import { test } from "node:test";
import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { Billing } from "../../src/billing.ts";
import { admit, cancel, exposure, install, invariants, ledgerMeter, missing, open, reconcile, recover, route, seal, settle, status } from "./request-holds.mjs";

const provider = "apiroute";
const owner = { kind: "user" };
const worker = join(import.meta.dirname, "worker.mjs");

/** A fresh ledger with the real schema, a Monitored rule set through the real owner path, and the candidate table. */
function ledger(t, { monthlyCents = 100, taskCents = 100, busyMs = 5000 } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "billing-requests-"));
  const file = join(dir, "ledger.db");
  const db = open(file, { busyMs });
  install(db);
  const billing = new Billing(db);
  const cancelled = [],
    dispatched = [];
  const meter = ledgerMeter(db, { cancelled });
  const target = billing.guard(route(provider, meter, dispatched));
  const rule = { mode: "monitored", monthlyCents, taskCents, stopPercent: 80, sources: ["api"] };
  assert.equal(billing.change(owner, { revision: 0, provider: null, rule, acceptOvershoot: true }, [target]), undefined);
  const children = [];
  t.after(async () => {
    // Windows retains SQLite handles until the child actually exits.
    await Promise.all(children.map(async (child) => {
      if (child.exitCode !== null || child.signalCode !== null) return;
      const exited = once(child, "exit");
      child.kill();
      await exited;
    }));
    if (db.isOpen) db.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  /** Opens a task through the real guard and reserve path; returns its ledger id. */
  async function task() {
    const before = dispatched.length;
    const result = await target.delivery.dispatch("session", "synthetic", {});
    assert.deepEqual(result, { state: "queued" });
    assert.equal(dispatched.length, before + 1);
    return dispatched.at(-1);
  }
  /** Independent processes, each with its own connection, opened one at a time. */
  async function fleet(n, childBusyMs = busyMs, guard) {
    const out = [];
    for (let i = 0; i < n; i++) {
      const child = fork(worker, [file, "p" + children.length], { stdio: ["ignore", "inherit", "inherit", "ipc"] });
      children.push(child);
      const reply = () => new Promise((resolve) => child.once("message", resolve));
      const ready = reply();
      child.send({ op: "open", busyMs: childBusyMs, guard });
      assert.deepEqual(await ready, { ready: true });
      out.push({ child, ask: (m) => (child.send(m), reply()) });
    }
    return out;
  }
  /** Sends every message in the same tick, so the processes race. */
  const race = (procs, message) => Promise.all(procs.map((p, i) => p.ask(typeof message === "function" ? message(i) : message)));
  const view = () => billing.view([target]).providers[0];
  const marker = (name) => join(dir, name);
  return { db, file, billing, task, fleet, race, view, cancelled, marker, monthlyCents };
}
const until = async (file) => {
  for (let i = 0; i < 200 && !existsSync(file); i++) await wait(25);
  assert.ok(existsSync(file), "worker reached its marker");
};
const count = (results, fn) => results.filter(fn).length;
/** One task of 100 with 70 already charged: three requests of 15 can fit only two. */
async function seventy(l) {
  // Open through the real guard, then let its process exit before the three-way race. A meter
  // poll in the middle of the deferred reads would invalidate all three snapshots at once.
  const [opener] = await l.fleet(1, 5000, provider);
  assert.deepEqual(await opener.ask({ mode: "task" }), { result: { state: "queued" } });
  const exited = once(opener.child, "exit");
  opener.child.disconnect();
  assert.deepEqual(await exited, [0, null]);
  const { id } = l.db.prepare("SELECT id FROM billing_tasks").get();
  assert.ok(admit(l.db, { task: id, attempt: "first", fingerprint: "f", ceiling: 70 }).ok);
  assert.ok(settle(l.db, { task: id, attempt: "first", receipt: "r-first", cents: 70 }).ok);
  return id;
}

for (const [check, isolation] of [
  ["threshold", "none"],
  ["holds", "none"],
])
  test(`control: ${check} check without a write transaction overshoots across processes`, async (t) => {
    const l = ledger(t);
    const id = await seventy(l);
    const results = await l.race(await l.fleet(3), (i) => ({ mode: "unsafe", check, isolation, task: id, attempt: "a" + i, ceiling: 15, gap: 300 }));
    assert.equal(count(results, (r) => r.result?.ok), 3);
    assert.equal(exposure(l.db, id).exposure, 115);
    assert.equal(invariants(l.db, provider, 100).ok, false);
  });

test("control: a deferred transaction cannot overshoot but fails the losers at once despite the busy timeout", async (t) => {
  const l = ledger(t);
  const id = await seventy(l);
  const results = await l.race(await l.fleet(3), (i) => ({ mode: "unsafe", check: "holds", isolation: "deferred", task: id, attempt: "a" + i, ceiling: 15, gap: 300 }));
  assert.equal(count(results, (r) => r.result?.ok), 1);
  // The winner either still holds the lock (SQLITE_BUSY) or has committed since the read
  // (SQLITE_BUSY_SNAPSHOT). Neither loser can upgrade its snapshot, even with a 5 s timeout.
  assert.equal(count(results, (r) => r.error?.errcode === 5 || r.error?.errcode === 517), 2);
  assert.equal(exposure(l.db, id).exposure, 85);
});

test("BEGIN IMMEDIATE with no busy timeout stays within the limit but refuses by error", async (t) => {
  const l = ledger(t);
  const id = await seventy(l);
  const request = (i) => ({ mode: "admit", gap: 300, request: { task: id, attempt: "a" + i, fingerprint: "f", ceiling: 15 } });
  const results = await l.race(await l.fleet(3, 0), request);
  assert.equal(count(results, (r) => r.result?.ok), 1);
  assert.equal(count(results, (r) => r.error?.errcode === 5), 2); // SQLITE_BUSY at once: capacity for a second request went unused
  assert.equal(exposure(l.db, id).exposure, 85);
});

test("candidate: BEGIN IMMEDIATE with a busy timeout admits exactly what fits across processes", async (t) => {
  const l = ledger(t);
  const id = await seventy(l);
  const request = (i) => ({ mode: "admit", gap: 300, request: { task: id, attempt: "a" + i, fingerprint: "f", ceiling: 15 } });
  const results = await l.race(await l.fleet(3), request);
  assert.equal(count(results, (r) => r.result?.ok), 2);
  assert.equal(count(results, (r) => r.result?.reason === "insufficient"), 1);
  assert.equal(count(results, (r) => r.error), 0);
  assert.equal(exposure(l.db, id).exposure, 100);
  assert.ok(invariants(l.db, provider, 100).ok);
});

test("the existing task reservation is already atomic across processes when writers wait", async (t) => {
  const l = ledger(t, { monthlyCents: 100, taskCents: 40 });
  const results = await l.race(await l.fleet(5, 5000, provider), { mode: "task", provider });
  // Monitored reserves min(taskCents, available): 40 + 40 + 20, then nothing.
  assert.equal(count(results, (r) => r.result?.state === "queued"), 3);
  assert.equal(count(results, (r) => r.result?.reason === "Insufficient task or monthly budget."), 2);
  assert.equal(l.view().reserved, 100);
  assert.equal(Number(l.db.prepare("SELECT COUNT(*) n FROM billing_tasks").get().n), 3);
});

test("without a busy timeout the existing path fails closed as 'ledger unavailable'", async (t) => {
  const l = ledger(t, { busyMs: 0 });
  const [holder] = await l.fleet(1, 0);
  const held = holder.ask({ mode: "hold-lock", ms: 600, marker: l.marker("locked") });
  await until(l.marker("locked"));
  assert.throws(() => l.billing.refuse(provider, "task"), /database is locked/);
  assert.deepEqual(await l.billing.guard(route(provider, ledgerMeter(l.db))).delivery.dispatch("s", "synthetic", {}), {
    state: "refused",
    reason: "Billing ledger unavailable. No turn was dispatched.",
  });
  assert.deepEqual(await held, { result: { ok: true } });
});

test("a second process that guards the same integration stops the first one's live task", async (t) => {
  const l = ledger(t);
  const id = await l.task();
  assert.equal(l.view().blocked, false);
  await l.fleet(1, 5000, provider);
  // Billing.guard assumes one owner: an unsettled task found at start belongs to a turn nobody is running.
  assert.equal(Number(l.db.prepare("SELECT stopping FROM billing_tasks WHERE id=?").get(id).stopping), 1);
  assert.equal(l.view().blocked, true);
});

for (const busyMs of [0, 5000])
  test(`another process's write during a meter poll ${busyMs ? "is waited out" : "cancels a healthy task"} (busy timeout ${busyMs})`, async (t) => {
    const l = ledger(t, { busyMs });
    const [holder] = await l.fleet(1, 0);
    const id = await l.task(); // the real monitor now polls once a second
    // The lock is held for 1.6 s from the marker on, so at least one poll falls inside it whatever the startup time.
    const held = holder.ask({ mode: "hold-lock", ms: 1600, marker: l.marker("locked") });
    await until(l.marker("locked"));
    assert.deepEqual(await held, { result: { ok: true } });
    await wait(300);
    assert.deepEqual(l.cancelled, busyMs ? [] : [id]);
  });

test("task and monthly limits count each cent once", async (t) => {
  const l = ledger(t, { monthlyCents: 100, taskCents: 40 });
  const a = await l.task(),
    b = await l.task();
  assert.equal(l.view().reserved, 80);
  for (const [task, attempt, ceiling] of [
    [a, "1", 25],
    [a, "2", 15],
    [b, "1", 40],
  ])
    assert.ok(admit(l.db, { task, attempt, fingerprint: "f", ceiling }).ok);
  // Request holds live inside the task reservation: the provider total does not move.
  assert.equal(l.view().reserved, 80);
  assert.deepEqual(status(l.file, provider), { reserved: 80, charged: 0, held: 80, unresolved: 0, paused: false });
  assert.equal(admit(l.db, { task: a, attempt: "3", fingerprint: "f", ceiling: 1 }).reason, "insufficient");
  // Out-of-order settlement frees only the unused part, and only inside its own task.
  assert.ok(settle(l.db, { task: a, attempt: "2", receipt: "r-a2", cents: 5 }).ok);
  assert.equal(admit(l.db, { task: b, attempt: "2", fingerprint: "f", ceiling: 1 }).reason, "insufficient");
  assert.ok(admit(l.db, { task: a, attempt: "3", fingerprint: "f", ceiling: 10 }).ok);
  assert.equal(l.view().reserved, 80);
  assert.ok(invariants(l.db, provider, 100).ok);
  // A third task still gets only what the two reservations left.
  const c = await l.task();
  assert.equal(Number(l.db.prepare("SELECT reserved FROM billing_tasks WHERE id=?").get(c).reserved), 20);
  assert.equal(l.view().reserved, 100);
});

test("the same attempt and the same receipt from several processes count once", async (t) => {
  const l = ledger(t);
  // Keep process startup outside the metered interval. This test races
  // request writers, not the guard's independent one-second polling timer.
  const procs = await l.fleet(4);
  const id = await l.task();
  const request = { task: id, attempt: "one", fingerprint: "f", ceiling: 30 };
  const admitted = await l.race(procs, { mode: "admit", request });
  assert.equal(count(admitted, (r) => r.result?.ok && !r.result.replayed), 1);
  assert.equal(count(admitted, (r) => r.result?.replayed), 3);
  assert.equal(exposure(l.db, id).exposure, 30);
  const receipt = { task: id, attempt: "one", receipt: "r-one", cents: 12 };
  const settled = await l.race(procs, { mode: "settle", receipt });
  assert.equal(count(settled, (r) => r.result?.ok && !r.result.replayed), 1);
  assert.equal(count(settled, (r) => r.result?.replayed), 3);
  assert.deepEqual(exposure(l.db, id), { exposure: 12, counted: 12, open: 0 });
  assert.equal(l.view().blocked, false);
  // A different amount for the same receipt, or a different request under the same attempt, pauses the scope.
  assert.equal(settle(l.db, { ...receipt, cents: 13 }).reason, "conflict");
  assert.equal(exposure(l.db, id).counted, 12);
  assert.equal(l.view().blocked, true);
  assert.equal(admit(l.db, { task: id, attempt: "two", fingerprint: "f", ceiling: 1 }).reason, "paused");
});

test("a retry is a new attempt with its own hold, and missing usage is not zero", async (t) => {
  const l = ledger(t);
  const id = await l.task();
  assert.ok(admit(l.db, { task: id, attempt: "first", fingerprint: "f", ceiling: 60 }).ok);
  assert.equal(admit(l.db, { task: id, attempt: "retry", fingerprint: "f", ceiling: 60 }).reason, "insufficient");
  assert.equal(settle(l.db, { task: id, attempt: "first", receipt: "none", cents: undefined }).reason, "invalid");
  assert.ok(missing(l.db, id, "first"));
  assert.deepEqual(status(l.file, provider), { reserved: 100, charged: 0, held: 60, unresolved: 1, paused: true });
  assert.equal(admit(l.db, { task: id, attempt: "retry", fingerprint: "f", ceiling: 1 }).reason, "paused");
  // The late receipt lands on the original hold. Recovery of the pause is an owner decision, so it stays.
  assert.deepEqual(settle(l.db, { task: id, attempt: "first", receipt: "late", cents: 24 }), { ok: true, over: false, afterTaskClosed: false });
  assert.deepEqual(status(l.file, provider), { reserved: 100, charged: 0, held: 0, unresolved: 0, paused: true });
});

test("cancellation is targeted, pauses the scope as today, and keeps forwarded requests outstanding", async (t) => {
  const l = ledger(t, { monthlyCents: 100, taskCents: 40 });
  const a = await l.task(),
    b = await l.task();
  assert.ok(admit(l.db, { task: a, attempt: "1", fingerprint: "f", ceiling: 30 }).ok);
  assert.ok(admit(l.db, { task: b, attempt: "1", fingerprint: "f", ceiling: 30 }).ok);
  assert.ok(cancel(l.db, a));
  assert.equal(exposure(l.db, a).exposure, 30);
  assert.equal(admit(l.db, { task: a, attempt: "2", fingerprint: "f", ceiling: 1 }).reason, "paused");
  // Existing rule, unchanged: an unsettled stopping task blocks its provider until a definitive charge.
  assert.equal(admit(l.db, { task: b, attempt: "2", fingerprint: "f", ceiling: 1 }).reason, "paused");
  assert.ok(settle(l.db, { task: b, attempt: "1", receipt: "r-b1", cents: 30 }).ok);
  assert.ok(settle(l.db, { task: a, attempt: "1", receipt: "r-a1", cents: 30 }).ok);
});

test("an underestimated ceiling is recorded in full and reaches the existing monthly totals", async (t) => {
  const l = ledger(t, { monthlyCents: 100, taskCents: 40 });
  const id = await l.task();
  for (const ceiling of [undefined, 0, -1, NaN, 0.4, Infinity]) assert.equal(admit(l.db, { task: id, attempt: "x", fingerprint: "f", ceiling }).reason, "unpriced");
  assert.ok(admit(l.db, { task: id, attempt: "x", fingerprint: "f", ceiling: 40 }).ok);
  assert.deepEqual(settle(l.db, { task: id, attempt: "x", receipt: "r", cents: 52 }), { ok: true, over: true, afterTaskClosed: false });
  // The ledger is correct and the ceiling was wrong: concurrency control cannot make a ceiling true.
  assert.equal(l.view().reserved, 52);
  assert.equal(l.view().blocked, true);
  assert.equal(invariants(l.db, provider, 100).overTask, 1);
});

test("a process killed inside the transaction leaves no hold and no lock", async (t) => {
  const l = ledger(t);
  const id = await l.task();
  const [victim] = await l.fleet(1);
  victim.child.send({ mode: "crash-in-transaction", task: id, attempt: "lost", ceiling: 50, marker: l.marker("inside") });
  await until(l.marker("inside"));
  victim.child.kill();
  await new Promise((resolve) => victim.child.once("exit", resolve));
  const started = performance.now();
  assert.ok(admit(l.db, { task: id, attempt: "next", fingerprint: "f", ceiling: 100 }).ok);
  assert.ok(performance.now() - started < 1000);
  assert.equal(l.db.prepare("SELECT 1 FROM billing_requests WHERE attempt='lost'").get(), undefined);
  assert.equal(l.db.prepare("PRAGMA integrity_check").get().integrity_check, "ok");
});

test("a process killed after commit leaves its hold until a receipt arrives", async (t) => {
  const l = ledger(t);
  const id = await l.task();
  const [victim] = await l.fleet(1);
  const request = { task: id, attempt: "sent", fingerprint: "f", ceiling: 60 };
  victim.child.send({ mode: "crash-after-commit", request, marker: l.marker("committed") });
  await until(l.marker("committed"));
  victim.child.kill();
  await new Promise((resolve) => victim.child.once("exit", resolve));
  // No timeout, restart or acknowledgement releases it. Another process sees the exposure at once.
  const [other] = await l.fleet(1);
  assert.equal((await other.ask({ mode: "admit", request: { ...request, attempt: "other" } })).result.reason, "insufficient");
  // A restarted worker repeating the attempt learns it already holds it, and must not forward again blindly.
  assert.deepEqual(admit(l.db, request), { ok: true, replayed: true, state: "held" });
  assert.equal(recover(l.db, "p0"), 1);
  assert.deepEqual(status(l.file, provider), { reserved: 100, charged: 0, held: 60, unresolved: 1, paused: true });
  assert.ok(settle(l.db, { task: id, attempt: "sent", receipt: "late", cents: 41 }).ok);
  assert.deepEqual(exposure(l.db, id), { exposure: 41, counted: 41, open: 0 });
});

test("a task is sealed in one transaction: never with a request outstanding, and nothing is admitted after", async (t) => {
  const l = ledger(t);
  const id = await l.task();
  assert.ok(admit(l.db, { task: id, attempt: "1", fingerprint: "f", ceiling: 30 }).ok);
  assert.ok(admit(l.db, { task: id, attempt: "2", fingerprint: "f", ceiling: 30 }).ok);
  assert.ok(settle(l.db, { task: id, attempt: "1", receipt: "r1", cents: 20 }).ok);
  assert.deepEqual(seal(l.db, id), { ok: false, reason: "outstanding" });
  assert.equal(l.view().pending, 1);
  assert.ok(settle(l.db, { task: id, attempt: "2", receipt: "r2", cents: 9 }).ok);
  // Assumption under test: the ledger's own count closes the task. Settlement authority is undecided.
  assert.deepEqual(seal(l.db, id), { ok: true, charged: 29 });
  assert.deepEqual(seal(l.db, id), { ok: true, replayed: true, charged: 29 });
  assert.deepEqual([l.view().charged, l.view().reserved, l.view().pending], [29, 0, 0]);
  assert.equal(admit(l.db, { task: id, attempt: "3", fingerprint: "f", ceiling: 1 }).reason, "no open task");
});

test("sealing and admitting from two processes at once: one of them loses, every time", async (t) => {
  const l = ledger(t, { monthlyCents: 1000, taskCents: 100 });
  const [a, b] = await l.fleet(2);
  const outcomes = { sealed: 0, admitted: 0 };
  for (let round = 0; round < 10; round++) {
    const id = await l.task();
    const [admitted, sealed] = await Promise.all([
      a.ask({ mode: "admit", request: { task: id, attempt: "x", fingerprint: "f", ceiling: 70 } }),
      b.ask({ mode: "seal", task: id }),
    ]);
    assert.ok(!(admitted.result.ok && sealed.result.ok), "a sealed task never has a hold");
    assert.ok(admitted.result.ok || sealed.result.ok);
    outcomes[sealed.result.ok ? "sealed" : "admitted"]++;
    // Leave the round closed, so the next task has budget.
    if (admitted.result.ok) assert.ok(settle(l.db, { task: id, attempt: "x", receipt: "r" + round, cents: 0 }).ok);
    assert.ok(seal(l.db, id).ok);
  }
  t.diagnostic(JSON.stringify(outcomes));
});

test("regression (review of #232): a polled final sample can be overtaken, which is why a poll never closes a task", async (t) => {
  const l = ledger(t);
  const other = open(l.file, { busyMs: 5000 }); // an independent writer
  let id,
    armed = false;
  // The existing monitor accepts kind "actual" from the meter. Between this meter's read and its use, 70 cents are admitted.
  const meter = ledgerMeter(l.db);
  meter.read = async (task) => {
    const cents = exposure(l.db, task).counted;
    if (!armed) return { id: task, source: "api", currency: "USD", kind: "estimate", cents, at: Date.now() };
    assert.ok(admit(other, { task, attempt: "late", fingerprint: "f", ceiling: 70 }).ok);
    return { id: task, source: "api", currency: "USD", kind: "actual", cents, at: Date.now() };
  };
  const dispatched = [];
  const target = l.billing.guard(route(provider, meter, dispatched));
  assert.deepEqual(await target.delivery.dispatch("session", "synthetic", {}), { state: "queued" });
  id = dispatched[0];
  armed = true;
  await wait(1300);
  other.close();
  // Closed at zero with 70 cents outstanding, and nothing paused.
  assert.deepEqual(status(l.file, provider), { reserved: 0, charged: 0, held: 70, unresolved: 0, paused: false });
  // The receipt is kept, changes no total, and is marked for reconciliation.
  assert.deepEqual(settle(l.db, { task: id, attempt: "late", receipt: "r", cents: 64 }), { ok: true, over: false, afterTaskClosed: true });
  assert.equal(l.view().charged, 0);
  assert.ok(l.db.prepare("SELECT 1 FROM audit_log WHERE action='billing-request' AND outcome='late-after-close'").get());
  assert.equal(reconcile(l.db, provider, new Date().toISOString().slice(0, 7), 64, 0).counted, 64);
});

for (const what of ["a larger amount", "a later timestamp"])
  test(`a polled estimate overtaken by a settlement with ${what} alone stops a healthy task as 'unreliable usage'`, async (t) => {
    const l = ledger(t);
    // One settlement lands between the meter's read and the monitor's check. Only one of amount and time moves,
    // and the stored reading stays fresh, so nothing but the overtaking can stop the task.
    const amount = what === "a larger amount";
    let id,
      raced = false;
    const cancelled = [];
    const meter = ledgerMeter(l.db, { cancelled });
    const read = meter.read;
    meter.read = async (task) => {
      const sample = await read(task);
      if (id && !raced) {
        raced = true;
        // Amount: 5 cents recorded at time zero, which moves no timestamp. Time: zero cents, one millisecond after the sample.
        if (!amount) sample.at = Date.now() - 1;
        assert.ok(settle(l.db, { task: id, attempt: "1", receipt: "r1", cents: amount ? 5 : 0 }, amount ? 0 : sample.at + 1).ok);
      }
      return sample;
    };
    const dispatched = [];
    const target = l.billing.guard(route(provider, meter, dispatched));
    assert.deepEqual(await target.delivery.dispatch("session", "synthetic", {}), { state: "queued" });
    assert.ok(admit(l.db, { task: dispatched[0], attempt: "1", fingerprint: "f", ceiling: 10 }).ok);
    const before = l.db.prepare("SELECT estimate, observed FROM billing_tasks WHERE id=?").get(dispatched[0]);
    id = dispatched[0];
    await wait(1300);
    assert.equal(raced, true);
    assert.deepEqual(exposure(l.db, id), { exposure: amount ? 5 : 0, counted: amount ? 5 : 0, open: 0 });
    const after = l.db.prepare("SELECT estimate, observed FROM billing_tasks WHERE id=?").get(id);
    assert.equal(Number(after.estimate) > Number(before.estimate), amount);
    assert.equal(Number(after.observed) > Number(before.observed), !amount);
    assert.ok(Number(after.observed) <= Date.now(), "the stored reading is not in the future");
    assert.deepEqual(cancelled, [id]);
    assert.ok(l.db.prepare("SELECT 1 FROM audit_log WHERE action='billing-meter' AND outcome='stop-requested' AND reason LIKE '%unreliable usage'").get());
  });

test("stress: six processes, three tasks in one funding scope, every limit holds after every operation", async (t) => {
  const l = ledger(t, { monthlyCents: 100000, taskCents: 40000 });
  // Reserved by processes that then die, so no monitor polls these tasks: the stress isolates ledger admission.
  const openers = await l.fleet(3, 5000, provider);
  for (const o of openers) assert.deepEqual((await o.ask({ mode: "task", provider })).result, { state: "queued" });
  for (const o of openers) o.child.kill();
  const tasks = l.db.prepare("SELECT id FROM billing_tasks").all().map((r) => r.id);
  assert.equal(l.view().reserved, 100000);
  const started = performance.now();
  const results = await l.race(await l.fleet(6), (i) => ({ mode: "stress", provider, monthlyCents: 100000, tasks, ops: 150, ceilMax: 400, seed: 7 + i }));
  const ms = performance.now() - started;
  assert.equal(count(results, (r) => r.error), 0);
  const sum = (k) => results.reduce((n, r) => n + r.result[k], 0);
  assert.equal(sum("violations"), 0);
  assert.ok(sum("admitted") > 0 && sum("refused") > 0 && sum("settled") > 0);
  assert.ok(invariants(l.db, provider, 100000).ok);
  assert.equal(l.view().reserved, 100000);
  const maxMs = Math.max(...results.map((r) => r.result.maxMs));
  t.diagnostic(`900 operations in ${Math.round(ms)} ms; admitted ${sum("admitted")}, refused ${sum("refused")}, settled ${sum("settled")}; slowest ${maxMs.toFixed(1)} ms, over 50 ms: ${sum("slow")}; refusals ${JSON.stringify(results.map((r) => r.result.reasons))}`);
});

test("budget status needs only a read-only connection, which cannot write", async (t) => {
  const l = ledger(t);
  const id = await l.task();
  assert.ok(admit(l.db, { task: id, attempt: "1", fingerprint: "f", ceiling: 30 }).ok);
  assert.deepEqual(status(l.file, provider), { reserved: 100, charged: 0, held: 30, unresolved: 0, paused: false });
  const { DatabaseSync } = await import("node:sqlite");
  const reader = new DatabaseSync(l.file, { readOnly: true });
  try {
    assert.throws(() => reader.exec("UPDATE billing_tasks SET reserved=1"), /readonly/);
  } finally {
    reader.close();
  }
});
