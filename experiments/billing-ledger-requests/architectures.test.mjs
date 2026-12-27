// Single-writer ownership of the Billing Ledger: correctness, crashes and restart.
// Offline: disposable ledgers, loopback only, synthetic cents. Performance is in bench/.
import { test } from "node:test";
import assert from "node:assert/strict";
import { fork } from "node:child_process";
import http from "node:http";
import net from "node:net";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { Billing } from "../../src/billing.ts";
import { admit, exposure, install, invariants, ledgerMeter, liveness, missing, open, reconcile, recoverAll, route, settle, stats, status } from "./request-holds.mjs";
import { agentLoop } from "./bench/agent-loop.mjs";
import { contention } from "./bench/run.mjs";
import { localService, threadedService } from "./bench/service.mjs";

const month = new Date().toISOString().slice(0, 7);
const lastMonth = new Date(Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth() - 1, 1)).toISOString().slice(0, 7);
const engineScript = join(import.meta.dirname, "bench", "engine.mjs");

function ledger(t, { busyMs = 2000 } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "billing-arch-"));
  const file = join(dir, "ledger.db");
  const db = open(file, { busyMs });
  install(db);
  const children = [],
    closers = [];
  t.after(async () => {
    for (const c of children) c.kill();
    for (const close of closers) await close();
    await wait(100);
    if (db.isOpen) db.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  });
  const task = (id, reserved = 100, provider = "fund") =>
    db
      .prepare("INSERT INTO billing_tasks(id,provider,integration,source,month,mode,reserved,stop_at,opened,observed) VALUES(?,?,?,'api',?,'monitored',?,?,?,?)")
      .run(id, provider, "bench", month, reserved, Math.floor(reserved * 0.8), Date.now(), Date.now());
  async function engine(arch, options = {}) {
    const child = fork(engineScript, [file, arch, JSON.stringify({ background: false, ...options })], { stdio: ["ignore", "inherit", "inherit", "ipc"] });
    children.push(child);
    const { port } = await new Promise((resolve) => child.once("message", resolve));
    const call = (path, body) =>
      new Promise((resolve) => {
        const req = http.request({ host: "127.0.0.1", port, path, method: "POST" }, (res) => {
          let text = "";
          res.on("data", (c) => (text += c));
          res.on("end", () => resolve(JSON.parse(text)));
        });
        req.on("error", () => resolve({ ok: false, reason: "connection" }));
        req.end(JSON.stringify(body ?? {}));
      });
    return { child, port, op: (m) => call("/op", m), stats: () => call("/stats"), kill: () => new Promise((r) => (child.once("exit", r), child.kill())) };
  }
  return { db, file, task, engine, closers };
}
const request = (attempt, ceiling = 10, task = "t") => ({ task, attempt, fingerprint: "f", ceiling, owner: "client" });
const rows = (db, where = "1") => Number(db.prepare(`SELECT COUNT(*) n FROM billing_requests WHERE ${where}`).get().n);

for (const [arch, batch] of [
  ["main", false],
  ["main", true],
  ["worker", false],
  ["worker", true],
]) {
  const label = arch + (batch ? " with batching" : "");
  test(`${label}: concurrent identical requests are held once, and capacity is exact`, async (t) => {
    const l = ledger(t);
    l.task("t", 100);
    const e = await l.engine(arch, { batch });
    const same = await Promise.all(Array.from({ length: 8 }, () => e.op({ op: "admit", request: request("one", 30) })));
    assert.equal(same.filter((r) => r.ok && !r.replayed).length, 1);
    assert.equal(same.filter((r) => r.replayed).length, 7);
    // 30 held of 100: of twenty requests for 15, exactly four fit.
    const many = await Promise.all(Array.from({ length: 20 }, (_, i) => e.op({ op: "admit", request: request("m" + i, 15) })));
    assert.equal(many.filter((r) => r.ok).length, 4);
    assert.equal(many.filter((r) => r.reason === "insufficient").length, 16);
    assert.equal(exposure(l.db, "t").exposure, 90);
    const receipt = { task: "t", attempt: "one", receipt: "r1", cents: 12 };
    const settled = await Promise.all(Array.from({ length: 6 }, () => e.op({ op: "settle", receipt })));
    assert.equal(settled.filter((r) => r.ok && !r.replayed).length, 1);
    assert.equal(exposure(l.db, "t").counted, 12);
  });

  test(`${label}: an engine killed under load loses no acknowledged hold, and restart resolves ownership`, async (t) => {
    const l = ledger(t);
    l.task("t", 1e9);
    let e = await l.engine(arch, { batch });
    const acknowledged = new Set();
    let sent = 0,
      stop = false;
    const clients = Array.from({ length: 8 }, async (_, c) => {
      while (!stop) {
        const attempt = `c${c}-${++sent}`;
        const r = await e.op({ op: "admit", request: request(attempt, 1) });
        if (r.ok) acknowledged.add(attempt);
        else if (r.reason === "connection") break;
      }
    });
    await wait(400);
    await e.kill(); // mid-load: some requests committed without an answer, some never arrived
    stop = true;
    await Promise.all(clients);
    assert.ok(acknowledged.size > 0);
    assert.equal(l.db.prepare("PRAGMA integrity_check").get().integrity_check, "ok");
    const stored = new Set(l.db.prepare("SELECT attempt FROM billing_requests").all().map((r) => r.attempt));
    for (const a of acknowledged) assert.ok(stored.has(a), "an acknowledged hold is on disk");
    const unanswered = stored.size - acknowledged.size; // held without the client knowing: the safe direction
    // The new owner: every hold it finds was left by the old one. Nothing is released; the scope waits for receipts.
    e = await l.engine(arch, { batch });
    assert.equal((await e.stats()).recovered, stored.size);
    assert.equal(rows(l.db, "state='held'"), 0);
    assert.deepEqual(status(l.file, "fund"), { reserved: 1e9, charged: 0, held: stored.size, unresolved: stored.size, paused: true });
    assert.equal((await e.op({ op: "admit", request: request("after", 1) })).reason, "paused");
    // A client that never got its answer repeats the attempt and learns it is held and unresolved: it must not forward.
    const any = [...stored][0];
    assert.deepEqual(await e.op({ op: "admit", request: request(any, 1) }), { ok: true, replayed: true, state: "unresolved" });
    assert.ok((await e.op({ op: "settle", receipt: { task: "t", attempt: any, receipt: "late", cents: 1 } })).ok);
    t.diagnostic(`${acknowledged.size} acknowledged, ${unanswered} committed without an answer`);
  });
}

test("a client that dies before sending leaves nothing; one that dies before the answer leaves one hold", async (t) => {
  const l = ledger(t);
  l.task("t", 100);
  const e = await l.engine("main");
  const body = JSON.stringify({ op: "admit", request: request("half", 10) });
  const raw = (text) =>
    new Promise((resolve) => {
      const socket = net.connect(e.port, "127.0.0.1", () => socket.write(text, () => (socket.destroy(), resolve())));
    });
  const head = `POST /op HTTP/1.1\r\nHost: x\r\nContent-Length: ${body.length}\r\n\r\n`;
  await raw(head + body.slice(0, 10)); // crashed before the reservation reached the owner
  await wait(100);
  assert.equal(rows(l.db), 0);
  await raw(head + body); // crashed after sending, before reading the answer
  await wait(200);
  assert.equal(rows(l.db, "attempt='half' AND state='held'"), 1);
  // Its restart repeats the attempt: a replay, never a second hold. It cannot know whether it forwarded.
  assert.deepEqual(await e.op({ op: "admit", request: request("half", 10) }), { ok: true, replayed: true, state: "held" });
  assert.equal(rows(l.db), 1);
});

test("a client that dies while forwarding or before settlement: the hold goes overdue, a long tool run does not", async (t) => {
  const l = ledger(t);
  l.task("t", 100);
  const now = Date.now();
  // No request outstanding: nothing can be spending, however long the tool runs.
  assert.equal(liveness(l.db, "t", 60000, now + 3600000), "idle");
  assert.ok(admit(l.db, request("sent", 40), undefined, now).ok);
  assert.equal(liveness(l.db, "t", 60000, now + 1000), "in-flight");
  // The client died with the request forwarded. No receipt within the limit is missing telemetry.
  assert.equal(liveness(l.db, "t", 60000, now + 60000), "overdue");
  assert.ok(missing(l.db, "t", "sent"));
  assert.deepEqual(status(l.file, "fund"), { reserved: 100, charged: 0, held: 40, unresolved: 1, paused: true });
  assert.ok(settle(l.db, { task: "t", attempt: "sent", receipt: "late", cents: 33 }).ok);
  assert.equal(liveness(l.db, "t", 60000, now + 3600000), "idle");
});

test("late receipts and underestimated ceilings reach reconciliation as a difference", async (t) => {
  const l = ledger(t);
  l.task("t", 100);
  assert.ok(admit(l.db, request("a", 40)).ok);
  assert.ok(admit(l.db, request("b", 20)).ok);
  assert.ok(settle(l.db, { task: "t", attempt: "a", receipt: "ra", cents: 52 }).over);
  assert.deepEqual(reconcile(l.db, "fund", month, 52, 2), { counted: 52, difference: 0, within: true });
  // The statement includes b's charge before its receipt arrives.
  assert.deepEqual(reconcile(l.db, "fund", month, 70, 2), { counted: 52, difference: 18, within: false });
  assert.ok(settle(l.db, { task: "t", attempt: "b", receipt: "rb", cents: 18 }).ok);
  assert.equal(reconcile(l.db, "fund", month, 70, 2).within, true);
});

test("month rollover: reconciliation and limits count one period, and an unsettled earlier month still blocks", async (t) => {
  const l = ledger(t);
  // A task closed last period at 40, and this month's task of 100 with 70 settled inside it.
  l.task("old", 100);
  assert.ok(admit(l.db, request("o", 40, "old")).ok);
  assert.ok(settle(l.db, { task: "old", attempt: "o", receipt: "ro", cents: 40 }).ok);
  l.db.prepare("UPDATE billing_tasks SET month=?, charged=40 WHERE id='old'").run(lastMonth);
  l.task("t", 100);
  assert.ok(admit(l.db, request("a", 70)).ok);
  assert.ok(settle(l.db, { task: "t", attempt: "a", receipt: "ra", cents: 70 }).ok);
  assert.deepEqual(reconcile(l.db, "fund", month, 70, 0), { counted: 70, difference: 0, within: true });
  assert.deepEqual(reconcile(l.db, "fund", lastMonth, 40, 0), { counted: 40, difference: 0, within: true });
  assert.deepEqual(invariants(l.db, "fund", 100), { overTask: 0, committed: 100, requests: 70, ok: true });
  // Billing.totals carries an unsettled earlier month into this one, and blocks until its receipt.
  l.task("carried", 30);
  l.db.prepare("UPDATE billing_tasks SET month=? WHERE id='carried'").run(lastMonth);
  assert.equal(invariants(l.db, "fund", 100).committed, 130);
  assert.equal(admit(l.db, request("b", 1)).reason, "paused");
});

test("the pause follows more of Billing's own rule: a strict overspend or a pending subscription operation blocks siblings", async (t) => {
  const l = ledger(t);
  l.task("open", 100, "strictfund");
  assert.ok(admit(l.db, request("a", 10, "open")).ok);
  l.task("spent", 100, "strictfund");
  l.db.prepare("UPDATE billing_tasks SET mode='strict', charged=110 WHERE id='spent'").run();
  assert.equal(admit(l.db, request("b", 10, "open")).reason, "paused");
  assert.equal(status(l.file, "strictfund").paused, true);
  l.task("other", 100, "included");
  assert.ok(admit(l.db, request("a", 10, "other")).ok);
  l.db.prepare("INSERT INTO billing_included_pending(provider,operation,scope,revision,opened) VALUES('included','op','scope',0,0)").run();
  assert.equal(admit(l.db, request("b", 10, "other")).reason, "paused");
  assert.equal(status(l.file, "included").paused, true);
});

test("outstanding exposure and the charged estimate are different figures", async (t) => {
  const l = ledger(t);
  l.task("t", 100);
  assert.ok(admit(l.db, request("a", 40)).ok);
  assert.ok(admit(l.db, request("b", 60)).ok);
  assert.ok(settle(l.db, { task: "t", attempt: "a", receipt: "ra", cents: 52 }).over);
  // 52 paid and 60 still held: exposure 112 against a reservation of 100, while the task's estimate is the 52 paid.
  assert.deepEqual(exposure(l.db, "t"), { exposure: 112, counted: 52, open: 1 });
  assert.equal(Number(l.db.prepare("SELECT estimate FROM billing_tasks WHERE id='t'").get().estimate), 52);
  assert.deepEqual(status(l.file, "fund"), { reserved: 100, charged: 0, held: 60, unresolved: 0, paused: true });
});

test("worker thread killed inside a transaction: waiting requests are refused, nothing uncommitted survives", async (t) => {
  const l = ledger(t);
  l.task("t", 100);
  const service = threadedService(l.file, { limit: 64 });
  l.closers.push(() => service.close());
  assert.ok((await service.submit({ op: "admit", request: request("before", 10) })).ok);
  const results = await Promise.all([service.submit({ op: "crash", task: "t" }), ...Array.from({ length: 5 }, (_, i) => service.submit({ op: "admit", request: request("q" + i, 10) }))]);
  assert.ok(results.every((r) => r.reason === "unavailable"));
  assert.equal(service.depth.restarts, 1);
  assert.equal(rows(l.db, "attempt='lost'"), 0);
  // Refused callers retry the same attempts against the restarted writer.
  const retried = await Promise.all(Array.from({ length: 5 }, (_, i) => service.submit({ op: "admit", request: request("q" + i, 10) })));
  assert.ok(retried.every((r) => r.ok && !r.replayed));
  assert.equal(exposure(l.db, "t").exposure, 60);
});

test("a batch commits or fails as one, and answers only after commit", async (t) => {
  const l = ledger(t);
  l.task("t", 100);
  const service = localService(l.db, { batch: true });
  const results = await Promise.all([
    service.submit({ op: "admit", request: request("a", 10) }),
    service.submit({ op: "admit" }), // malformed: throws inside the batch
    service.submit({ op: "admit", request: request("b", 10) }),
  ]);
  assert.ok(results.every((r) => !r.ok && r.reason === "unavailable"));
  assert.equal(rows(l.db), 0);
  assert.ok((await service.submit({ op: "admit", request: request("a", 10) })).ok);
});

test("the worker queue is bounded: a flood is refused at once instead of waiting", async (t) => {
  const l = ledger(t);
  l.task("t", 1e9);
  const service = threadedService(l.file, { limit: 8, slowMs: 20 });
  l.closers.push(() => service.close());
  await service.stats();
  const started = performance.now();
  let refusedBy = 0;
  const results = await Promise.all(
    Array.from({ length: 200 }, (_, i) => service.submit({ op: "admit", request: request("f" + i, 1) }).then((r) => (r.reason === "busy" && (refusedBy = Math.max(refusedBy, performance.now() - started)), r))),
  );
  assert.equal(results.filter((r) => r.ok).length, 8);
  assert.equal(results.filter((r) => r.reason === "busy").length, 192);
  assert.equal(service.depth.max, 8);
  assert.ok(refusedBy < 50, "refusals do not wait for the queue");
  assert.equal(rows(l.db), 8);
});

// The three single-process assumptions found in the direct-writer study, under each single-writer form.
// The real Billing runs on the main connection with no busy timeout, as production does today.
for (const arch of ["main", "worker"])
  test(`issue 1 (no busy timeout) ${arch === "main" ? "is not observed" : "returns"} when the ledger writer is the ${arch} thread`, async (t) => {
    const l = ledger(t, { busyMs: 0 });
    const billing = new Billing(l.db);
    const cancelled = [],
      dispatched = [];
    const target = billing.guard(route("fund2", ledgerMeter(l.db, { cancelled }), dispatched));
    const rule = { mode: "monitored", monthlyCents: 100, taskCents: 100, stopPercent: 80, sources: ["api"] };
    assert.equal(billing.change({ kind: "user" }, { revision: 0, provider: null, rule, acceptOvershoot: true }, [target]), undefined);
    l.task("t", 1e9); // after the rule edit, which withdraws every task open at that moment
    assert.deepEqual(await target.delivery.dispatch("s", "synthetic", {}), { state: "queued" });
    // Request traffic on another task while the real monitor polls. Each commit takes 100 ms in both forms, so the
    // write lock is held nearly all the time and three polls fall inside the run.
    const service = arch === "main" ? localService(l.db) : threadedService(l.file, { slowMs: 100 });
    if (service.close) l.closers.push(() => service.close());
    if (arch === "main") {
      stats.slowMs = 100;
      t.after(() => (stats.slowMs = 0));
    }
    const until = Date.now() + 3500;
    const outcomes = {};
    for (let i = 0; Date.now() < until; i++) {
      const r = await service.submit({ op: "admit", request: request("x" + i, 1) });
      outcomes[r.ok ? "ok" : r.reason] = (outcomes[r.ok ? "ok" : r.reason] ?? 0) + 1;
      if (arch === "main") await wait(5);
    }
    assert.ok(outcomes.ok >= 10 && Object.keys(outcomes).length === 1, "the traffic was admitted: " + JSON.stringify(outcomes));
    assert.deepEqual(cancelled, arch === "main" ? [] : dispatched);
  });

test("issue 3 (poll against settlement) is not observed on the main thread while the meter's read does not yield: 500 settlements, three polls", async (t) => {
  const l = ledger(t, { busyMs: 0 });
  const billing = new Billing(l.db);
  const cancelled = [],
    dispatched = [];
  const target = billing.guard(route("fund", ledgerMeter(l.db, { cancelled }), dispatched));
  const rule = { mode: "monitored", monthlyCents: 1000, taskCents: 1000, stopPercent: 80, sources: ["api"] };
  assert.equal(billing.change({ kind: "user" }, { revision: 0, provider: null, rule, acceptOvershoot: true }, [target]), undefined);
  assert.deepEqual(await target.delivery.dispatch("s", "synthetic", {}), { state: "queued" });
  const id = dispatched[0];
  const service = localService(l.db);
  // 500 settlements, one per event-loop turn, across three monitor polls.
  let n = 0;
  await new Promise((resolve) => {
    const timer = setInterval(async () => {
      const attempt = "s" + ++n;
      await service.submit({ op: "admit", request: request(attempt, 1, id) });
      await service.submit({ op: "settle", receipt: { task: id, attempt, receipt: "r" + n, cents: 1 } });
      if (n >= 500) resolve(clearInterval(timer));
    }, 6);
  });
  assert.equal(exposure(l.db, id).counted, 500);
  assert.deepEqual(cancelled, []);
  assert.equal(l.db.prepare("SELECT 1 FROM audit_log WHERE action='billing-meter' AND outcome='stop-requested'").get(), undefined);
});

test("issue 2 (one owner) is the rule a single writer already satisfies: a restart stops its tasks and keeps their holds", async (t) => {
  const l = ledger(t);
  const first = new Billing(l.db);
  const dispatched = [];
  const target = first.guard(route("fund", ledgerMeter(l.db), dispatched));
  const rule = { mode: "monitored", monthlyCents: 100, taskCents: 100, stopPercent: 80, sources: ["api"] };
  assert.equal(first.change({ kind: "user" }, { revision: 0, provider: null, rule, acceptOvershoot: true }, [target]), undefined);
  assert.deepEqual(await target.delivery.dispatch("s", "synthetic", {}), { state: "queued" });
  assert.ok(admit(l.db, request("sent", 40, dispatched[0])).ok);
  // The restarted engine: the existing recovery and the hold recovery agree, because one owner held everything.
  new Billing(l.db).guard(route("fund", ledgerMeter(l.db)));
  assert.equal(recoverAll(l.db), 1);
  assert.equal(Number(l.db.prepare("SELECT stopping FROM billing_tasks WHERE id=?").get(dispatched[0]).stopping), 1);
  assert.deepEqual(status(l.file, "fund"), { reserved: 100, charged: 0, held: 40, unresolved: 1, paused: true });
});

// The benchmark's measurement window, on a virtual clock. A blocking writer takes 55 ms per call.
function virtual() {
  let time = 1000;
  return { now: () => time, wait: async (ms) => void (time += ms), block: (ms) => void (time += ms) };
}
test("benchmark window: nothing starts at or after the cutoff, late answers are counted apart, latency runs from the schedule", async () => {
  const clock = virtual();
  const calls = [];
  const call = (m) => {
    calls.push([m.op, clock.now() - 1000]);
    clock.block(55);
    return m.op === "admit" ? { ok: true } : { ok: true, replayed: false };
  };
  const m = { startAt: 1000, endAt: 1120, seed: 9, own: "t", shared: "t", workload: { periodMs: 1000, burst: 5, providerMs: 100 } };
  const out = await agentLoop({ call, post: async () => ({}), wait: clock.wait, m, name: "a", now: clock.now });
  const admits = calls.filter((c) => c[0] === "admit").map((c) => c[1]);
  // Five were scheduled at 0. The third starts at 110 and is answered at 165, after the cutoff at 120. Two never start.
  assert.deepEqual(admits, [0, 55, 110]);
  assert.deepEqual([out.started, out.accepted, out.acceptedLate, out.missed], [3, 2, 1, 2]);
  // Latency is from the scheduled instant, so waiting behind earlier items of the burst is included.
  assert.deepEqual(out.okMs, [55, 110, 165]);
  // Every hold is settled, though the settlements begin after the cutoff and count as drain, not as latency.
  assert.equal(calls.filter((c) => c[0] === "settle").length >= out.forwards, true);
  assert.equal(out.settleMs.length, 0);
  assert.ok(out.drainMs > 0);

  // An answer exactly at the cutoff belongs only to the late count, but still contributes to its latency sample.
  for (const ok of [true, false]) {
    const boundary = virtual();
    const answer = async ({ op }) => {
      if (op !== "admit") return { ok: true };
      boundary.block(120);
      return ok ? { ok } : { ok, reason: "busy" };
    };
    const one = await agentLoop({
      call: answer, post: async () => ({}), wait: boundary.wait, now: boundary.now, name: "a",
      m: { ...m, workload: { periodMs: 200 } },
    });
    assert.deepEqual([one.started, one.accepted, one.refused], [1, 0, 0]);
    assert.deepEqual([one.acceptedLate, one.refusedLate], ok ? [1, 0] : [0, 1]);
    assert.deepEqual([one.okMs, one.refusedMs], ok ? [[120], []] : [[], [120]]);
  }
});

test("direct burst: a slow duplicate cannot move earlier answers across the cutoff", async () => {
  const clock = virtual();
  const seen = new Set();
  const call = ({ op, request }) => {
    if (op !== "admit") return { ok: true };
    const replayed = seen.has(request.attempt);
    seen.add(request.attempt);
    clock.block(replayed ? 100 : 10);
    return { ok: true, replayed };
  };
  // Seed 22 duplicates the first admission. All five original answers precede that duplicate.
  const m = { startAt: 1000, endAt: 1120, seed: 22, own: "t", shared: "t", workload: { periodMs: 1000, burst: 5 } };
  const out = await agentLoop({ call, post: async () => ({}), wait: clock.wait, m, name: "a", now: clock.now });
  assert.equal(out.mix.duplicateAdmits, 1);
  assert.deepEqual([out.started, out.accepted, out.acceptedLate, out.missed], [5, 5, 0, 0]);
  assert.deepEqual(out.okMs, [10, 20, 30, 40, 50]);
  assert.equal(out.anomalies, 0);
});

test("contention counts each Engine and agent writer once for every metric", () => {
  const main = { waits: 3, maxWaitMs: 40, busy: 2 };
  const worker = { waits: 7, maxWaitMs: 55, busy: 1 };
  const agents = [{ sqlite: { waits: 9, maxWaitMs: 12, busy: 5 } }, { sqlite: { waits: 1, maxWaitMs: 8, busy: 6 } }];
  assert.deepEqual(contention("main", { main, writer: { ...main } }, []), { waitsOver1ms: 3, maxWaitMs: 40, busyErrors: 2 });
  assert.deepEqual(contention("worker", { main, writer: worker }, []), { waitsOver1ms: 10, maxWaitMs: 55, busyErrors: 3 });
  assert.deepEqual(contention("direct", { main, writer: null }, agents), { waitsOver1ms: 13, maxWaitMs: 40, busyErrors: 13 });
});

test("benchmark window (review of #232): a wait that oversleeps a whole period misses that slot and does not run it late", async () => {
  // Slots at 0, 200 and 400, cutoff at 600. The wait for the slot at 200 wakes at 420.
  let time = 1000;
  const starts = [];
  const wait = async (ms) => void (time += time === 1000 && ms === 200 ? 420 : ms);
  const call = async (m) => (m.op === "admit" && starts.push(time - 1000), { ok: true });
  const m = { startAt: 1000, endAt: 1600, seed: 9, own: "t", shared: "t", workload: { periodMs: 200 } };
  const out = await agentLoop({ call, post: async () => ({}), wait, m, name: "a", now: () => time });
  assert.deepEqual(starts, [0, 420]);
  assert.deepEqual([out.started, out.missed], [2, 1]);
});

test("benchmark window (review of #232): a wait that wakes a millisecond early starts nothing before its slot", async () => {
  // Slots at 0, 200 and 400, cutoff at 600. Every wait wakes one millisecond before it was asked to.
  let time = 1000;
  const starts = [];
  const wait = async (ms) => void (time += Math.max(1, ms - 1));
  const call = async (m) => (m.op === "admit" && starts.push(time - 1000), { ok: true });
  const m = { startAt: 1000, endAt: 1600, seed: 9, own: "t", shared: "t", workload: { periodMs: 200, providerMs: 100 } };
  const out = await agentLoop({ call, post: async () => ({}), wait, m, name: "a", now: () => time });
  assert.deepEqual(starts.slice(0, 3), [0, 200, 400]);
  assert.deepEqual([out.started, out.missed], [3, 0]);
  assert.deepEqual(out.okMs, [0, 0, 0]);
  // The same with five requests in a burst once a second: all five start at the slot, none before it.
  time = 1000;
  starts.length = 0;
  const burst = await agentLoop({ call, post: async () => ({}), wait, m: { ...m, endAt: 3000, workload: { periodMs: 1000, burst: 5 } }, name: "b", now: () => time });
  assert.deepEqual([...new Set(starts)], [0, 1000]);
  assert.ok(burst.okMs.every((ms) => ms >= 0));
});

test("benchmark window (review of #232): the Engine resets and reads its figures by its own clock and reports the span", async (t) => {
  const l = ledger(t);
  l.task("t", 1e9);
  const e = await l.engine("main");
  const post = (path, body) =>
    new Promise((resolve) => {
      const req = http.request({ host: "127.0.0.1", port: e.port, path, method: "POST" }, (res) => {
        let text = "";
        res.on("data", (c) => (text += c));
        res.on("end", () => resolve(JSON.parse(text)));
      });
      req.end(JSON.stringify(body));
    });
  // Work before the window must not be in its figures: the reset is the Engine's, at the start.
  for (let i = 0; i < 5; i++) assert.ok((await e.op({ op: "admit", request: request("before" + i, 1) })).ok);
  const startAt = Date.now() + 150,
    endAt = startAt + 400;
  await post("/window", { startAt, endAt });
  await wait(Math.max(0, startAt + 100 - Date.now()));
  for (let i = 0; i < 3; i++) assert.ok((await e.op({ op: "admit", request: request("inside" + i, 1) })).ok);
  await wait(Math.max(0, endAt + 150 - Date.now()));
  // Work after the cutoff must not be in them either, however late the runner asks.
  for (let i = 0; i < 7; i++) assert.ok((await e.op({ op: "admit", request: request("after" + i, 1) })).ok);
  const s = await e.stats();
  // Exactly the three operations that arrived inside the window: not the five before it, and not the seven after.
  assert.equal(s.ops, 3);
  assert.equal(s.maxInflight, 1);
  // A timer is never early and can be late, at either end. The span is the window less the first lateness plus the second.
  assert.ok(s.window.resetLateMs >= 0 && s.window.resetLateMs < 250 && s.window.readLateMs >= 0 && s.window.readLateMs < 250, JSON.stringify(s.window));
  assert.ok(Math.abs(s.spanMs - (400 - s.window.resetLateMs + s.window.readLateMs)) < 20, `${s.spanMs} ${JSON.stringify(s.window)}`);
  // The same figures again: a later request reads what was taken at the cutoff.
  assert.equal((await e.stats()).spanMs, s.spanMs);
});

test("benchmark window: a slot already a whole period late is skipped and counted, not run late", async () => {
  const clock = virtual();
  const call = async () => (clock.block(450), { ok: true });
  const m = { startAt: 1000, endAt: 2000, seed: 9, own: "t", shared: "t", workload: { periodMs: 200 } };
  const out = await agentLoop({ call, post: async () => ({}), wait: clock.wait, m, name: "a", now: clock.now });
  // Five slots in the second. Each cycle takes 900 ms of the clock, so most slots pass unserved.
  assert.equal(out.started + out.missed, 5);
  assert.ok(out.missed >= 3, JSON.stringify(out));
});
