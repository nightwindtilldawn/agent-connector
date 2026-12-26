// One independent process with its own connection to the disposable ledger.
import { writeFileSync } from "node:fs";
import { Billing } from "../../src/billing.ts";
import { admit, exposure, invariants, ledgerMeter, open, route, seal, settle, sleep, tx } from "./request-holds.mjs";

const [file, name] = process.argv.slice(2);
let db, target;

// Control arms: the same capacity question, asked without the candidate's transaction.
function unsafe(m) {
  const fits = () => {
    const t = db.prepare("SELECT reserved FROM billing_tasks WHERE id=?").get(m.task);
    const e = exposure(db, m.task);
    return m.check === "threshold" ? e.counted < Number(t.reserved) : m.ceiling <= Number(t.reserved) - e.exposure;
  };
  const write = () =>
    db
      .prepare("INSERT INTO billing_requests(task,attempt,fingerprint,ceiling,owner,opened,state) VALUES(?,?,?,?,?,?,'held')")
      .run(m.task, m.attempt, m.attempt, m.ceiling, name, Date.now());
  if (m.isolation === "deferred") db.exec("BEGIN");
  try {
    const ok = fits();
    sleep(m.gap);
    if (ok) write();
    if (db.isTransaction) db.exec("COMMIT");
    return { ok };
  } finally {
    if (db.isTransaction) db.exec("ROLLBACK");
  }
}

async function run(m) {
  switch (m.mode) {
    case "unsafe":
      return unsafe(m);
    case "admit":
      return admit(db, { ...m.request, owner: name }, m.gap ? () => sleep(m.gap) : undefined);
    case "settle":
      return settle(db, m.receipt);
    case "seal":
      return seal(db, m.task);
    case "task":
      // The real task-level path: Billing.guard, verify, meter and reserve.
      return await target.delivery.dispatch("session-" + name, "synthetic", {});
    case "hold-lock":
      return tx(db, () => {
        writeFileSync(m.marker, "locked");
        sleep(m.ms);
        return { ok: true };
      });
    case "crash-in-transaction":
      db.exec("BEGIN IMMEDIATE");
      db.prepare("INSERT INTO billing_requests(task,attempt,fingerprint,ceiling,owner,opened,state) VALUES(?,?,?,?,?,?,'held')").run(
        m.task,
        m.attempt,
        m.attempt,
        m.ceiling,
        name,
        Date.now(),
      );
      writeFileSync(m.marker, "inside");
      sleep(600000); // killed here, before COMMIT
      return {};
    case "crash-after-commit": {
      const result = admit(db, { ...m.request, owner: name });
      writeFileSync(m.marker, JSON.stringify(result));
      sleep(600000); // killed here, after COMMIT and before any receipt
      return {};
    }
    case "stress": {
      let state = m.seed >>> 0;
      // mulberry32: integer-safe, unlike an LCG whose product passes 2^53 and loses its low bits.
      const rnd = (n) => {
        state = (state + 0x6d2b79f5) >>> 0;
        let x = Math.imul(state ^ (state >>> 15), 1 | state);
        x = (x + Math.imul(x ^ (x >>> 7), 61 | x)) ^ x;
        return ((x ^ (x >>> 14)) >>> 0) % n;
      };
      const mine = [];
      const out = { admitted: 0, refused: 0, settled: 0, violations: 0, maxMs: 0, slow: 0, reasons: {} };
      for (let i = 0; i < m.ops; i++) {
        const started = performance.now();
        if (mine.length && rnd(3) === 0) {
          const h = mine.splice(rnd(mine.length), 1)[0];
          if (settle(db, { ...h, receipt: `${name}-${h.attempt}`, cents: rnd(h.ceiling + 1) }).ok) out.settled++;
        } else {
          const request = { task: m.tasks[rnd(m.tasks.length)], attempt: `${name}-${i}`, fingerprint: "f", ceiling: 1 + rnd(m.ceilMax) };
          const decision = admit(db, { ...request, owner: name });
          if (decision.ok) {
            mine.push(request);
            out.admitted++;
          } else {
            out.refused++;
            out.reasons[decision.reason] = (out.reasons[decision.reason] ?? 0) + 1;
          }
        }
        const took = performance.now() - started;
        if (took > 50) out.slow++;
        out.maxMs = Math.max(out.maxMs, took);
        if (!invariants(db, m.provider, m.monthlyCents).ok) out.violations++;
      }
      return out;
    }
  }
  throw Error("Unknown mode");
}

process.on("message", async (m) => {
  try {
    if (m.op === "open") {
      db = open(file, { busyMs: m.busyMs });
      // Billing.guard treats every unsettled task of its integration as left by a restart, so it is opt-in here.
      if (m.guard) target = new Billing(db).guard(route(m.guard, ledgerMeter(db)));
      process.send({ ready: true });
    } else process.send({ result: await run(m) });
  } catch (e) {
    process.send({ error: { message: e.message, code: e.code, errcode: e.errcode } });
  }
});
