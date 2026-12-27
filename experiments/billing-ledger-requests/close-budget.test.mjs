// A budget that is followed closely and not to the cent (close-budget.md): which rules can go, and how far over each
// form can run. Offline: disposable ledgers, loopback only, synthetic cents.
import { test } from "node:test";
import assert from "node:assert/strict";
import { fork } from "node:child_process";
import http from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { admit, CLOSE, EXACT, exposure, install, invariants, mayStart, missing, open, report, settle, status, synced } from "./request-holds.mjs";
import { draw } from "./bench/agent-loop.mjs";

const month = new Date().toISOString().slice(0, 7);
const engineScript = join(import.meta.dirname, "bench", "engine.mjs");

function ledger(t, options = {}) {
  const dir = mkdtempSync(join(tmpdir(), "billing-close-"));
  const file = join(dir, "ledger.db");
  const db = open(file, { busyMs: 2000, ...options });
  install(db);
  const children = [];
  t.after(async () => {
    for (const c of children) c.kill();
    await wait(100);
    if (db.isOpen) db.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  });
  // The stop threshold is 80% of the reservation, as in the other tests of this study.
  const task = (id, reserved = 100, provider = "fund") =>
    db
      .prepare("INSERT INTO billing_tasks(id,provider,integration,source,month,mode,reserved,stop_at,opened,observed) VALUES(?,?,?,'api',?,'monitored',?,?,?,?)")
      .run(id, provider, "bench", month, reserved, Math.floor(reserved * 0.8), Date.now(), Date.now());
  async function engine(options = {}) {
    const child = fork(engineScript, [file, "main", JSON.stringify({ background: false, ...options })], { stdio: ["ignore", "inherit", "inherit", "ipc"] });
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
    return { op: (m) => call("/op", m), stats: () => call("/stats"), kill: () => new Promise((r) => (child.once("exit", r), child.kill())) };
  }
  return { db, file, task, engine };
}
const request = (attempt, ceiling = 10, task = "t") => ({ task, attempt, fingerprint: "f", ceiling, owner: "client" });
const paused = (l) => status(l.file, "fund").paused;

test("a charge above its ceiling: the exact rules pause the provider, the close rules count it and go on", (t) => {
  for (const policy of [EXACT, CLOSE]) {
    const l = ledger(t);
    l.task("t", 100);
    l.task("sibling", 100);
    assert.ok(admit(l.db, request("a", 40)).ok);
    const r = settle(l.db, { task: "t", attempt: "a", receipt: "r-a", cents: 52 }, Date.now(), policy);
    assert.equal(r.over, true);
    assert.equal(exposure(l.db, "t").counted, 52); // the whole charge is in the count under both
    assert.equal(paused(l), !policy.close);
    assert.equal(admit(l.db, request("b", 10)).ok, policy.close);
    assert.equal(admit(l.db, request("c", 10, "sibling")).ok, policy.close);
    // What the task has left is still exact against the count: 52 charged and 10 held leave 38.
    if (policy.close) assert.deepEqual([admit(l.db, request("d", 39)).reason, admit(l.db, request("e", 38)).ok], ["insufficient", true]);
  }
});

test("close rules: a task that really exceeds its reservation still pauses the provider, and the excess is in the totals", (t) => {
  const l = ledger(t);
  l.task("t", 100);
  l.task("sibling", 100);
  assert.ok(admit(l.db, request("a", 60)).ok);
  assert.ok(admit(l.db, request("b", 40)).ok);
  assert.equal(settle(l.db, { task: "t", attempt: "a", receipt: "r-a", cents: 60 }, Date.now(), CLOSE).overrun, false);
  const r = settle(l.db, { task: "t", attempt: "b", receipt: "r-b", cents: 47 }, Date.now(), CLOSE);
  assert.deepEqual([r.over, r.overrun], [true, true]);
  assert.equal(paused(l), true);
  assert.equal(admit(l.db, request("c", 1, "sibling")).reason, "paused");
  // 107 of 100: the 7 are counted against the month through the task's estimate, as Billing.totals reads it.
  assert.equal(Number(l.db.prepare("SELECT MAX(reserved,estimate) n FROM billing_tasks WHERE id='t'").get().n), 107);
});

test("close rules: a request without usage keeps its ceiling counted and pauses nothing; its late receipt still lands", (t) => {
  const l = ledger(t);
  l.task("t", 100);
  assert.ok(admit(l.db, request("lost", 30)).ok);
  assert.equal(missing(l.db, "t", "lost", Date.now(), CLOSE), true);
  assert.equal(paused(l), false);
  assert.deepEqual(status(l.file, "fund"), { reserved: 100, charged: 0, held: 30, unresolved: 1, paused: false });
  // Missing usage is still never zero: the 30 stay counted, so 71 does not fit and 70 does.
  assert.equal(admit(l.db, request("big", 71)).reason, "insufficient");
  assert.ok(admit(l.db, request("fits", 70)).ok);
  assert.equal(invariants(l.db, "fund", 100).ok, true);
  assert.ok(settle(l.db, { task: "t", attempt: "lost", receipt: "late", cents: 12 }, Date.now(), CLOSE).ok);
  assert.deepEqual(exposure(l.db, "t"), { exposure: 82, counted: 12, open: 1 });
});

test("close rules: after an Engine restart the holds stay counted, nothing pauses and work goes on within what is left", async (t) => {
  const l = ledger(t);
  l.task("t", 100);
  let e = await l.engine({ close: true });
  for (const a of ["one", "two", "three"]) assert.ok((await e.op({ op: "admit", request: request(a, 20) })).ok);
  await e.kill();
  e = await l.engine({ close: true });
  assert.equal((await e.stats()).recovered, 3);
  assert.deepEqual(status(l.file, "fund"), { reserved: 100, charged: 0, held: 60, unresolved: 3, paused: false });
  assert.equal((await e.op({ op: "admit", request: request("more", 41) })).reason, "insufficient");
  assert.ok((await e.op({ op: "admit", request: request("more", 40) })).ok);
  // A client that never got its answer learns the attempt is held and unresolved. Its receipt lands on that hold.
  assert.deepEqual(await e.op({ op: "admit", request: request("two", 20) }), { ok: true, replayed: true, state: "unresolved" });
  assert.ok((await e.op({ op: "settle", receipt: { task: "t", attempt: "two", receipt: "r-two", cents: 5 } })).ok);
  assert.deepEqual(exposure(l.db, "t"), { exposure: 85, counted: 5, open: 3 });
  // The same restart under the exact rules, for contrast: the provider waits for every receipt.
  const x = ledger(t);
  x.task("t", 100);
  let old = await x.engine();
  assert.ok((await old.op({ op: "admit", request: request("one", 20) })).ok);
  await old.kill();
  old = await x.engine();
  assert.equal((await old.op({ op: "admit", request: request("more", 1) })).reason, "paused");
});

test("unsynced hold commits: an Engine killed under load loses no acknowledged hold", async (t) => {
  const l = ledger(t);
  l.task("t", 1e9);
  const e = await l.engine({ relaxedSync: true, close: true });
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
  await e.kill(); // the process dies; the operating system does not. A power cut is a different case and is not tested.
  stop = true;
  await Promise.all(clients);
  assert.ok(acknowledged.size > 0);
  assert.equal(l.db.prepare("PRAGMA integrity_check").get().integrity_check, "ok");
  const stored = new Set(l.db.prepare("SELECT attempt FROM billing_requests").all().map((r) => r.attempt));
  for (const a of acknowledged) assert.ok(stored.has(a), "an acknowledged hold is in the ledger");
  t.diagnostic(`${acknowledged.size} acknowledged, ${stored.size - acknowledged.size} committed without an answer`);
});

test("the sync setting is the connection's, and a synced write restores it", (t) => {
  const full = ledger(t);
  const relaxed = ledger(t, { relaxedSync: true });
  const mode = (db) => Number(db.prepare("PRAGMA synchronous").get().synchronous);
  assert.deepEqual([mode(full.db), mode(relaxed.db)], [2, 1]); // 2 is FULL, the ledger's setting today; 1 is NORMAL
  let inside;
  synced(relaxed.db, () => {
    inside = mode(relaxed.db);
  });
  assert.deepEqual([inside, mode(relaxed.db)], [2, 1]);
  assert.throws(() =>
    synced(relaxed.db, () => {
      throw Error("x");
    }),
  );
  assert.equal(mode(relaxed.db), 1);
});

test("a synced write that leaves a transaction open, by throwing or by returning, is rolled back and the setting restored (review of #232)", (t) => {
  const l = ledger(t, { relaxedSync: true });
  l.task("t", 100);
  const mode = () => Number(l.db.prepare("PRAGMA synchronous").get().synchronous);
  const insert = () => l.db.prepare("INSERT INTO billing_requests(task,attempt,fingerprint,ceiling,owner,opened,state) VALUES('t','x','f',1,'o',0,'held')").run();
  assert.throws(
    () =>
      synced(l.db, () => {
        l.db.exec("BEGIN IMMEDIATE");
        insert();
        throw Error("mid-transaction");
      }),
    /mid-transaction/,
  );
  assert.deepEqual([mode(), l.db.isTransaction, exposure(l.db, "t").open], [1, false, 0]);
  assert.throws(
    () =>
      synced(l.db, () => {
        l.db.exec("BEGIN IMMEDIATE");
        insert();
      }),
    /left a transaction open/,
  );
  assert.deepEqual([mode(), l.db.isTransaction, exposure(l.db, "t").open], [1, false, 0]);
  // It cannot run inside a transaction, where the setting cannot change.
  l.db.exec("BEGIN IMMEDIATE");
  assert.throws(() => synced(l.db, () => 1), /not inside a transaction/);
  l.db.exec("ROLLBACK");
  assert.equal(mode(), 1);
});

test("report-after: a second receipt for a reported attempt, and a report for a held attempt, are conflicts (review of #232)", (t) => {
  const l = ledger(t);
  l.task("t", 100);
  assert.ok(report(l.db, { task: "t", attempt: "a", receipt: "r1", cents: 30 }).ok);
  // The same attempt and amount under another receipt is not a replay: the receipt is part of what was recorded.
  assert.deepEqual(report(l.db, { task: "t", attempt: "a", receipt: "r2", cents: 30 }), { ok: false, reason: "conflict" });
  assert.equal(paused(l), true);
  assert.equal(exposure(l.db, "t").counted, 30);
  assert.equal(Number(l.db.prepare("SELECT COUNT(*) n FROM billing_requests WHERE receipt='r2'").get().n), 0);
  // The true repeat is still a replay, and says the task may not go on, since it is paused now.
  assert.deepEqual(report(l.db, { task: "t", attempt: "a", receipt: "r1", cents: 30 }), { ok: true, replayed: true, go: false });

  // An attempt that is held has no charge. Reporting it, with zero or any amount, must not read as a replay
  // and must not leave it looking settled: it is settled through its hold.
  const h = ledger(t);
  h.task("t", 100);
  assert.ok(admit(h.db, request("held", 20)).ok);
  for (const cents of [0, 20]) assert.deepEqual(report(h.db, { task: "t", attempt: "held", receipt: "r" + cents, cents }), { ok: false, reason: "conflict" });
  assert.deepEqual(exposure(h.db, "t"), { exposure: 20, counted: 0, open: 1 });
  assert.equal(paused(h), true);
  assert.ok(settle(h.db, { task: "t", attempt: "held", receipt: "r-held", cents: 7 }).ok);
  assert.deepEqual(exposure(h.db, "t"), { exposure: 7, counted: 7, open: 0 });
});

test("report-after: one row per receipt, a repeat is a replay, a different amount is a conflict, and the threshold says stop", (t) => {
  const l = ledger(t);
  l.task("t", 100); // stops at 80
  assert.equal(mayStart(l.db, "t"), true);
  const first = report(l.db, { task: "t", attempt: "a", receipt: "r-a", cents: 30 });
  assert.deepEqual([first.ok, first.go, first.overrun], [true, true, false]);
  assert.deepEqual(report(l.db, { task: "t", attempt: "a", receipt: "r-a", cents: 30 }), { ok: true, replayed: true, go: true });
  assert.equal(exposure(l.db, "t").counted, 30);
  assert.equal(report(l.db, { task: "t", attempt: "b", receipt: "r-b", cents: 49 }).go, true); // 79 of 80
  assert.equal(report(l.db, { task: "t", attempt: "c", receipt: "r-c", cents: 1 }).go, false); // 80: no new request
  assert.equal(mayStart(l.db, "t"), false);
  assert.equal(paused(l), false); // the threshold stops this task only
  // A request that was already in flight still reports, and takes the task over its reservation: that pauses.
  const late = report(l.db, { task: "t", attempt: "d", receipt: "r-d", cents: 25 });
  assert.deepEqual([late.ok, late.overrun, late.go], [true, true, false]);
  assert.equal(paused(l), true);
  assert.equal(Number(l.db.prepare("SELECT estimate FROM billing_tasks WHERE id='t'").get().estimate), 105);
  // The same receipt with another amount, or another attempt's receipt, is a conflict and changes no count.
  assert.equal(report(l.db, { task: "t", attempt: "a", receipt: "r-a", cents: 31 }).reason, "conflict");
  assert.equal(report(l.db, { task: "t", attempt: "e", receipt: "r-a", cents: 30 }).reason, "conflict");
  assert.equal(exposure(l.db, "t").counted, 105);
  // Nothing was ever held: a request that never reports leaves no trace.
  assert.equal(Number(l.db.prepare("SELECT COUNT(*) n FROM billing_requests WHERE state<>'settled'").get().n), 0);
});

/**
 * One task of 5,000 cents that stops at 4,000, used until nothing more may start, with `inflight` requests always
 * outstanding. Requests ask for 1 to 100 cents. With `error`, a charge can exceed its ceiling by up to that share,
 * and with `always` every charge does, by all of it.
 * No clock and no process: the order is fixed, so every figure is the same on every run.
 */
function useUp(t, { form, inflight, error = 0, always = false }) {
  const l = ledger(t, { relaxedSync: true }); // thousands of commits, and no figure here depends on the disk
  l.task("t", 5000);
  const policy = form === "exact" ? EXACT : CLOSE;
  const flying = [];
  let n = 0,
    done = 0,
    refused = null;
  for (let guard = 0; guard < 100000; guard++) {
    while (!refused && flying.length < inflight) {
      const i = ++n;
      const ceiling = 1 + draw(7, i, 2, 100);
      const cents = always ? Math.floor(ceiling * (1 + error)) : draw(7, i, 4, Math.floor(ceiling * (1 + error)) + 1);
      if (form === "report") {
        if (mayStart(l.db, "t")) flying.push({ i, cents });
        else refused = "threshold";
      } else {
        const r = admit(l.db, request("a" + i, ceiling));
        if (r.ok) flying.push({ i, cents });
        else refused = r.reason;
      }
    }
    const f = flying.shift();
    if (!f) break;
    const receipt = { task: "t", attempt: "a" + f.i, receipt: "r" + f.i, cents: f.cents };
    assert.ok((form === "report" ? report(l.db, receipt) : settle(l.db, receipt, Date.now(), policy)).ok);
    done++;
    // "insufficient" is about one request's size: a smaller one may fit, and a settlement frees room. The others are final.
    if (refused === "insufficient") refused = null;
  }
  const counted = exposure(l.db, "t").counted;
  return { counted, over: Math.max(0, counted - 5000), requests: done, ended: refused ?? "nothing left", paused: paused(l) };
}
const SIZES = [1, 5, 20, 50, 100];

test("how far over: true ceilings", (t) => {
  for (const inflight of SIZES) {
    const exact = useUp(t, { form: "exact", inflight });
    const close = useUp(t, { form: "close", inflight });
    const after = useUp(t, { form: "report", inflight });
    // With true ceilings the two hold forms are the same thing, and neither can pass the reservation.
    assert.deepEqual(close, exact);
    assert.equal(exact.over, 0);
    assert.equal(exact.paused, false);
    // Report-after: the last request started below the threshold, with at most `inflight` outstanding, each up to 100.
    assert.ok(after.counted <= 3999 + inflight * 100);
    t.diagnostic(`in flight ${inflight}: holds ${exact.counted} (${exact.requests} requests, ended ${exact.ended}); report-after ${after.counted}, over by ${after.over}, paused ${after.paused}`);
  }
});

test("how far over: ceilings that can be 30% too low", (t) => {
  for (const inflight of SIZES) {
    const exact = useUp(t, { form: "exact", inflight, error: 0.3 });
    const close = useUp(t, { form: "close", inflight, error: 0.3 });
    const after = useUp(t, { form: "report", inflight, error: 0.3 });
    // Exact rules: the first charge above its ceiling pauses the provider. Only what was already outstanding still lands.
    assert.equal(exact.paused, true);
    assert.equal(exact.ended, "paused");
    assert.ok(exact.requests < close.requests);
    // Close rules: every admission fitted what was left, so only what was outstanding can exceed its ceiling, by 30 each.
    assert.ok(close.over <= inflight * 30);
    assert.ok(close.counted >= 4000);
    assert.ok(after.counted <= 3999 + inflight * 130);
    t.diagnostic(
      `in flight ${inflight}: exact stopped at ${exact.counted} after ${exact.requests} requests (${exact.ended}); close ${close.counted}, over by ${close.over}, paused ${close.paused} (${close.requests} requests); report-after ${after.counted}, over by ${after.over}, paused ${after.paused}`,
    );
  }
});

test("how far over: every charge 30% above its ceiling, the worst a ceiling that wrong can do", (t) => {
  for (const inflight of SIZES) {
    const close = useUp(t, { form: "close", inflight, error: 0.3, always: true });
    const after = useUp(t, { form: "report", inflight, error: 0.3, always: true });
    // Holds: what was outstanding fitted the reservation at its ceilings, so the excess is at most 30% of that.
    assert.ok(close.over <= inflight * 30);
    assert.ok(close.over <= 0.3 * 5000);
    assert.ok(after.counted <= 3999 + inflight * 130);
    t.diagnostic(`in flight ${inflight}: close ${close.counted}, over by ${close.over}, paused ${close.paused}; report-after ${after.counted}, over by ${after.over}, paused ${after.paused}`);
  }
});
