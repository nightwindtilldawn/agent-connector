// Offline experiment for #228. A candidate extension of the existing Billing
// Ledger: request-level holds nested inside a task's existing reservation.
// Disposable ledgers only. Never imported by production code.
import { tmpdir } from "node:os";
import { resolve, sep } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { openDb } from "../../src/db.ts";

const month = () => new Date().toISOString().slice(0, 7);
const amount = (v) => Number.isSafeInteger(v) && v >= 0 && v <= 999999999999;

/** A disposable ledger with the real schema. Refuses any path outside the temp folder. */
export function open(file, { busyMs = 0, relaxedSync = false } = {}) {
  if (!resolve(file).startsWith(resolve(tmpdir()) + sep)) throw Error("Disposable ledgers only.");
  const db = openDb(file);
  // The only connection-level change the candidate needs: wait for another process's short write instead of failing.
  if (busyMs) db.exec(`PRAGMA busy_timeout = ${Number(busyMs)}`);
  // close-budget.md: a commit is written to the journal and not synced one by one. See `synced` below.
  if (relaxedSync) db.exec("PRAGMA synchronous = NORMAL");
  return db;
}

/**
 * The rules of close-budget.md, for a budget that is followed closely and not to the cent. EXACT is every rule of
 * the README. CLOSE keeps every record and every count, and stops pausing the provider for what a count already covers.
 */
export const EXACT = Object.freeze({ close: false });
export const CLOSE = Object.freeze({ close: true });

/**
 * Runs `fn` with this connection's commits synced to disk, whatever the connection's own setting.
 * `fn` is synchronous and finishes its own transactions. It cannot be called inside a transaction, because the
 * setting cannot change there. A transaction that `fn` leaves open, by throwing or by returning, is rolled back
 * here, so the connection always gets its own setting back.
 */
export function synced(db, fn) {
  if (db.isTransaction) throw Error("synced: not inside a transaction");
  const before = Number(db.prepare("PRAGMA synchronous").get().synchronous);
  if (before !== 2) db.exec("PRAGMA synchronous = FULL");
  const restore = () => {
    const open = db.isTransaction;
    if (open) db.exec("ROLLBACK");
    if (before !== 2) db.exec(`PRAGMA synchronous = ${before}`);
    return open;
  };
  let result;
  try {
    result = fn();
  } catch (error) {
    restore();
    throw error;
  }
  if (restore()) throw Error("synced: the function left a transaction open; it was rolled back");
  return result;
}

/** What a migration would add. One row per forwarded attempt; the task row stays the only monthly reservation. */
export function install(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS billing_requests (
    task TEXT NOT NULL REFERENCES billing_tasks(id),
    attempt TEXT NOT NULL,
    fingerprint TEXT NOT NULL,
    ceiling INTEGER NOT NULL CHECK(ceiling>0),
    owner TEXT NOT NULL,
    opened INTEGER NOT NULL,
    state TEXT NOT NULL CHECK(state IN ('held','unresolved','settled')),
    receipt TEXT UNIQUE,
    charged INTEGER CHECK(charged>=0),
    CHECK((state='settled') = (charged IS NOT NULL AND receipt IS NOT NULL)),
    PRIMARY KEY(task, attempt)
  ) STRICT`);
}

/** Contention counters for this thread's connections, and an optional stand-in for a slow disk. */
export const stats = { tx: 0, waitedMs: 0, maxWaitMs: 0, waits: 0, busy: 0, slowMs: 0 };
const pause1 = new Int32Array(new SharedArrayBuffer(4));
export const sleep = (ms) => Atomics.wait(pause1, 0, 0, ms);

// The Shared Working State form (src/working-state.ts): a failed BEGIN leaves nothing to roll back.
// Inside a transaction the caller already holds, the work joins it: a batch commits or fails as one.
export function tx(db, fn) {
  if (db.isTransaction) return fn();
  const started = performance.now();
  try {
    db.exec("BEGIN IMMEDIATE");
  } catch (error) {
    if (error.errcode === 5) stats.busy++;
    throw error;
  }
  const waited = performance.now() - started;
  stats.tx++;
  stats.waitedMs += waited;
  if (waited > 1) stats.waits++;
  if (waited > stats.maxWaitMs) stats.maxWaitMs = waited;
  try {
    const result = fn();
    // A slow commit holds the write lock while it syncs, exactly where this sleep sits.
    if (stats.slowMs) sleep(stats.slowMs);
    db.exec("COMMIT");
    return result;
  } finally {
    if (db.isTransaction) db.exec("ROLLBACK");
  }
}

const audit = (db, outcome, task, detail, at) =>
  db
    .prepare("INSERT INTO audit_log (at, actor, action, subject, outcome, reason) VALUES (?,?,?,?,?,?)")
    .run(at, '{"kind":"system","component":"billing"}', "billing-request", task, outcome, detail);

/** An unsettled request counts at its ceiling, a settled one at its charge. */
export function exposure(db, task) {
  const r = db
    .prepare(`SELECT COALESCE(SUM(CASE WHEN state='settled' THEN charged ELSE ceiling END),0) exposure,
      COALESCE(SUM(charged),0) counted, COUNT(*) FILTER(WHERE state<>'settled') open FROM billing_requests WHERE task=?`)
    .get(task);
  return { exposure: Number(r.exposure), counted: Number(r.counted), open: Number(r.open) };
}

// The existing sticky pause: an unsettled task with stopping=1 blocks its whole provider (Billing.totals).
const pause = (db, task) => db.prepare("UPDATE billing_tasks SET stopping=1 WHERE id=? AND charged IS NULL").run(task);
// A subset of Billing.totals' `blocked`: unsettled stopping or earlier-month tasks, a strict overspend, and a pending
// subscription operation. The ten-second freshness rule is left out. Production must ask Billing itself.
const BLOCKED = `SELECT 1 FROM billing_tasks WHERE provider=?1 AND ((charged IS NULL AND (stopping=1 OR month<>?2)) OR (mode='strict' AND charged>reserved))
  UNION ALL SELECT 1 FROM billing_included_pending WHERE provider=?1`;
const scopePaused = (db, provider) => !!db.prepare(BLOCKED).get(provider, month());

/**
 * Decide and record exposure in one write transaction, before anything is forwarded.
 * A known attempt returns its first decision and adds nothing. `hook` only widens the race in tests.
 */
export function admit(db, { task, attempt, fingerprint, ceiling, owner = "?" }, hook, now = Date.now()) {
  if (!task || !attempt || !fingerprint || !amount(ceiling) || ceiling === 0) return { ok: false, reason: "unpriced" };
  return tx(db, () => {
    const prior = db.prepare("SELECT fingerprint, ceiling, state FROM billing_requests WHERE task=? AND attempt=?").get(task, attempt);
    if (prior) {
      if (prior.fingerprint === fingerprint && Number(prior.ceiling) === ceiling) return { ok: true, replayed: true, state: prior.state };
      pause(db, task);
      audit(db, "conflict", task, attempt, now);
      return { ok: false, reason: "conflict" };
    }
    const t = db.prepare("SELECT provider, reserved, stop_at, charged FROM billing_tasks WHERE id=?").get(task);
    if (!t || t.charged !== null) return { ok: false, reason: "no open task" };
    if (scopePaused(db, t.provider)) return { ok: false, reason: "paused" };
    const e = exposure(db, task);
    if (e.counted >= Number(t.stop_at)) return { ok: false, reason: "task threshold" };
    if (ceiling > Number(t.reserved) - e.exposure) return { ok: false, reason: "insufficient" };
    hook?.();
    db.prepare("INSERT INTO billing_requests(task,attempt,fingerprint,ceiling,owner,opened,state) VALUES(?,?,?,?,?,?,'held')").run(
      task,
      attempt,
      fingerprint,
      ceiling,
      owner,
      now,
    );
    audit(db, "held", task, attempt + " ceiling=" + ceiling, now);
    return { ok: true };
  });
}

/** One immutable receipt per attempt. Missing usage is never zero. A late receipt still lands on its own hold. */
export function settle(db, { task, attempt, receipt, cents }, now = Date.now(), policy = EXACT) {
  if (!receipt || !amount(cents)) return { ok: false, reason: "invalid" };
  return tx(db, () => {
    const r = db.prepare("SELECT ceiling, state, receipt, charged FROM billing_requests WHERE task=? AND attempt=?").get(task, attempt);
    if (!r) return { ok: false, reason: "unknown attempt" };
    const used = db.prepare("SELECT task, attempt, charged FROM billing_requests WHERE receipt=?").get(receipt);
    if (r.state === "settled" || used) {
      const same = !!used && used.task === task && used.attempt === attempt && Number(used.charged) === cents;
      if (!same) {
        pause(db, task);
        audit(db, "conflict", task, attempt + " receipt", now);
      }
      return same ? { ok: true, replayed: true } : { ok: false, reason: "conflict" };
    }
    db.prepare("UPDATE billing_requests SET state='settled', receipt=?, charged=? WHERE task=? AND attempt=?").run(receipt, cents, task, attempt);
    // Feed the existing task columns, so Billing.totals sees an overshoot through MAX(reserved, estimate).
    const counted = exposure(db, task).counted;
    const open = db.prepare("UPDATE billing_tasks SET estimate=MAX(estimate,?), observed=MAX(observed,?) WHERE id=? AND charged IS NULL").run(counted, now, task);
    const over = cents > Number(r.ceiling);
    // CLOSE: a charge above its ceiling is in the count already. The provider pauses only when the task's own
    // reservation is really exceeded.
    const overrun = policy.close && counted > Number(db.prepare("SELECT reserved FROM billing_tasks WHERE id=?").get(task).reserved);
    if (policy.close ? overrun : over) pause(db, task);
    // A receipt for a task already closed changes no total here. It is recorded and must go to reconciliation.
    audit(db, !open.changes ? "late-after-close" : over ? "overspent" : "settled", task, attempt + " cents=" + cents, now);
    return policy.close ? { ok: true, over, overrun, afterTaskClosed: !open.changes } : { ok: true, over, afterTaskClosed: !open.changes };
  });
}

/**
 * Closes a task at the ledger's own count. One write transaction checks that no request is outstanding, computes
 * the total and writes it, so no admission can land between the check and the close. Whether this count is the
 * definitive charge is the open settlement question.
 */
export function seal(db, task, now = Date.now()) {
  return tx(db, () => {
    const t = db.prepare("SELECT charged FROM billing_tasks WHERE id=?").get(task);
    if (!t) return { ok: false, reason: "no task" };
    if (t.charged !== null) return { ok: true, replayed: true, charged: Number(t.charged) };
    const e = exposure(db, task);
    if (e.open) return { ok: false, reason: "outstanding" };
    db.prepare("UPDATE billing_tasks SET charged=?, observed=MAX(observed,?) WHERE id=? AND charged IS NULL").run(e.counted, now, task);
    audit(db, "sealed", task, "cents=" + e.counted, now);
    return { ok: true, charged: e.counted };
  });
}

/** A timeout or disconnect without usage: the hold stays at its ceiling and the scope pauses. */
export function missing(db, task, attempt, now = Date.now(), policy = EXACT) {
  return tx(db, () => {
    const changed = db.prepare("UPDATE billing_requests SET state='unresolved' WHERE task=? AND attempt=? AND state='held'").run(task, attempt).changes;
    if (changed) {
      // CLOSE: the hold goes on counting at its ceiling, which is what the task has left. Nothing pauses.
      if (!policy.close) pause(db, task);
      audit(db, "unresolved", task, attempt, now);
    }
    return !!changed;
  });
}

/**
 * Report-after (close-budget.md): nothing is asked before a request and nothing is held. One row per receipt, written
 * settled. `go` says whether the task may start another request: false from the task's existing stop threshold on, so
 * the room between that threshold and the reservation is what requests already in flight may still use.
 */
export function report(db, { task, attempt, receipt, cents, owner = "?" }, now = Date.now()) {
  if (!task || !attempt || !receipt || !amount(cents)) return { ok: false, reason: "invalid" };
  return tx(db, () => {
    // Everything the ledger knows under this attempt or this receipt. A replay is exactly one settled row that
    // matches in all four: task, attempt, receipt and amount. Anything else that is found is a conflict: another
    // receipt for the attempt, the receipt on another attempt, another amount, or an attempt that is held and has
    // to be settled, not reported.
    const used = db
      .prepare("SELECT task, attempt, state, receipt, charged FROM billing_requests WHERE receipt=?1 OR (task=?2 AND attempt=?3)")
      .all(receipt, task, attempt);
    if (used.length) {
      const [u] = used;
      const same = used.length === 1 && u.state === "settled" && u.task === task && u.attempt === attempt && u.receipt === receipt && u.charged !== null && Number(u.charged) === cents;
      if (!same) {
        pause(db, task);
        audit(db, "conflict", task, attempt + " receipt", now);
      }
      return same ? { ok: true, replayed: true, go: mayStart(db, task) } : { ok: false, reason: "conflict" };
    }
    const t = db.prepare("SELECT reserved FROM billing_tasks WHERE id=?").get(task);
    if (!t) return { ok: false, reason: "no task" };
    db.prepare("INSERT INTO billing_requests(task,attempt,fingerprint,ceiling,owner,opened,state,receipt,charged) VALUES(?,?,'reported',?,?,?,'settled',?,?)").run(
      task,
      attempt,
      Math.max(cents, 1),
      owner,
      now,
      receipt,
      cents,
    );
    const counted = exposure(db, task).counted;
    const open = db.prepare("UPDATE billing_tasks SET estimate=MAX(estimate,?), observed=MAX(observed,?) WHERE id=? AND charged IS NULL").run(counted, now, task);
    const overrun = counted > Number(t.reserved);
    if (overrun) pause(db, task);
    audit(db, !open.changes ? "late-after-close" : overrun ? "overspent" : "reported", task, attempt + " cents=" + cents, now);
    return { ok: true, overrun, go: mayStart(db, task), afterTaskClosed: !open.changes };
  });
}

/** Whether a task may start another request under report-after. A read: it writes nothing and holds nothing. */
export function mayStart(db, task) {
  const t = db.prepare("SELECT provider, stop_at, charged FROM billing_tasks WHERE id=?").get(task);
  if (!t || t.charged !== null) return false;
  return !scopePaused(db, t.provider) && exposure(db, task).counted < Number(t.stop_at);
}

/** Targeted: no new request for this task. Requests already forwarded stay outstanding. */
export const cancel = (db, task) => tx(db, () => !!pause(db, task).changes);

/**
 * Tells a long tool run from missing telemetry, from the ledger alone. With no request outstanding nothing can
 * be spending, however old the last reading is. Only an outstanding request can be overdue.
 */
export function liveness(db, task, limitMs, now = Date.now()) {
  const r = db.prepare("SELECT COUNT(*) open, MIN(opened) oldest FROM billing_requests WHERE task=? AND state<>'settled'").get(task);
  if (!Number(r.open)) return "idle";
  return now - Number(r.oldest) < limitMs ? "in-flight" : "overdue";
}

/** One owner's restart: every hold it left becomes unresolved. Used when the single writer owns all holds. */
export function recoverAll(db, now = Date.now(), policy = EXACT) {
  return tx(db, () => {
    const rows = db.prepare("SELECT task, attempt FROM billing_requests WHERE state='held'").all();
    for (const r of rows) {
      db.prepare("UPDATE billing_requests SET state='unresolved' WHERE task=? AND attempt=?").run(r.task, r.attempt);
      if (!policy.close) pause(db, r.task);
      audit(db, "unresolved", r.task, r.attempt + " after restart", now);
    }
    return rows.length;
  });
}

/** One month's statement against the ledger's count for tasks of that month. The difference is reported; what it pauses is undecided. */
export function reconcile(db, provider, period, statementCents, toleranceCents) {
  const counted = Number(
    db
      .prepare("SELECT COALESCE(SUM(r.charged),0) n FROM billing_requests r JOIN billing_tasks t ON t.id=r.task WHERE t.provider=? AND t.month=?")
      .get(provider, period).n,
  );
  const difference = statementCents - counted;
  return { counted, difference, within: Math.abs(difference) <= toleranceCents };
}

/** Holds whose process is gone. A restart converts them; nothing but a receipt releases them. */
export function recover(db, owner, now = Date.now()) {
  return tx(db, () => {
    const rows = db.prepare("SELECT task, attempt FROM billing_requests WHERE owner=? AND state='held'").all(owner);
    for (const r of rows) {
      db.prepare("UPDATE billing_requests SET state='unresolved' WHERE task=? AND attempt=?").run(r.task, r.attempt);
      pause(db, r.task);
      audit(db, "unresolved", r.task, r.attempt + " after restart", now);
    }
    return rows.length;
  });
}

/** What Shared Working State could show: a read-only connection and one statement, so one consistent snapshot. */
export function status(file, provider) {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    const r = db
      .prepare(`SELECT
        (SELECT COALESCE(SUM(MAX(reserved,estimate)),0) FROM billing_tasks WHERE provider=?1 AND charged IS NULL) reserved,
        (SELECT COALESCE(SUM(charged),0) FROM billing_tasks WHERE provider=?1 AND month=?2) charged,
        (SELECT COALESCE(SUM(r.ceiling),0) FROM billing_requests r JOIN billing_tasks t ON t.id=r.task WHERE t.provider=?1 AND r.state<>'settled') held,
        (SELECT COUNT(*) FROM billing_requests r JOIN billing_tasks t ON t.id=r.task WHERE t.provider=?1 AND r.state='unresolved') unresolved,
        (SELECT COUNT(*) FROM (${BLOCKED})) paused`)
      .get(provider, month());
    return { reserved: Number(r.reserved), charged: Number(r.charged), held: Number(r.held), unresolved: Number(r.unresolved), paused: Number(r.paused) > 0 };
  } finally {
    db.close();
  }
}

/**
 * True when every limit holds. One statement, so no concurrent writer can split it. The monthly figure follows
 * Billing.totals: every unsettled reservation whatever its month, plus this month's charges.
 */
export function invariants(db, provider, monthlyCents, period = month()) {
  const r = db
    .prepare(`SELECT
      (SELECT COUNT(*) FROM billing_tasks t WHERE t.provider=?1 AND
        (SELECT COALESCE(SUM(CASE WHEN state='settled' THEN charged ELSE ceiling END),0) FROM billing_requests WHERE task=t.id) > t.reserved) overTask,
      (SELECT COALESCE(SUM(CASE WHEN charged IS NULL THEN MAX(reserved,estimate) WHEN month=?2 THEN charged ELSE 0 END),0) FROM billing_tasks WHERE provider=?1) committed,
      (SELECT COALESCE(SUM(CASE WHEN r.state='settled' THEN r.charged ELSE r.ceiling END),0) FROM billing_requests r JOIN billing_tasks t ON t.id=r.task
        WHERE t.provider=?1 AND t.charged IS NULL) requests`)
    .get(provider, period);
  const out = { overTask: Number(r.overTask), committed: Number(r.committed), requests: Number(r.requests) };
  return { ...out, ok: out.overTask === 0 && out.committed <= monthlyCents && out.requests <= monthlyCents };
}

/**
 * A meter over the ledger's own request rows, for the existing Meter interface. It reports estimates only.
 * A task is closed by `seal`, never by a polled sample: a poll can be overtaken between its read and its use.
 */
export function ledgerMeter(db, { cancelled = [] } = {}) {
  return {
    sources: ["api"],
    async read(id) {
      return { id, source: "api", currency: "USD", kind: "estimate", cents: exposure(db, id).counted, at: Date.now() };
    },
    async cancel(id) {
      cancelled.push(id);
    },
  };
}

/** A synthetic integration around the real Billing.guard. It contacts nothing. */
export function route(provider, meter, dispatched = []) {
  return {
    id: provider,
    billing: { meter, verify: () => ({ source: "api", currency: "USD" }) },
    delivery: {
      availability: () => ({ ok: true, needsWake: false }),
      observe: () => "unknown",
      async dispatch(_session, _message, options) {
        dispatched.push(options.billingId);
        return { state: "queued" };
      },
    },
  };
}
