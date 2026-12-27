// Engine-only request accounting. One queue per Engine connection, including when different
// integrations use different Billing instances. The data-directory lock excludes another Engine.
import { createHash } from "node:crypto";
import { price, type Tokens } from "./api-routes/pricing.ts";
import { fresh } from "./billing-meter.ts";
import { threshold, type Rule } from "./billing-types.ts";
import type { Db } from "./db.ts";
import { AuditLog } from "./messaging/audit.ts";
import { writeTransaction } from "./transaction.ts";

const system = { kind: "system", component: "billing" } as const;
const digest = (...parts: string[]) => createHash("sha256").update(JSON.stringify(parts)).digest("hex");
const key = (s: string) => typeof s === "string" && s.length > 0 && s.length <= 4096;
const amount = (n: number) => Number.isSafeInteger(n) && n >= 0 && n <= 999_999_999_999;
export function requireSync(db: Db) {
  if (
    !(Number(db.prepare("PRAGMA synchronous").get()?.synchronous) >= 2) ||
    (db.location() !== null && db.prepare("PRAGMA journal_mode").get()?.journal_mode !== "wal")
  )
    throw Error("Billing requires synchronized commits.");
}

// No transport or permission callback runs under the write lock. Even a successful operation
// has no observable result until the entire batch, including its audit records, commits.
interface Item {
  run(): () => void;
  fail(): void;
}
const queues = new WeakMap<Db, Item[]>();
const dispatches = new WeakMap<Db, Map<string, number>>();
// A failed write cannot be our only record of cancellation. Keep the intent across every
// wrapper until the monitor sees a committed stop or settlement. On restart, recovery stops
// all unfinished prompts before the first admission, including any whose stop rolled back.
const stops = new WeakMap<Db, Set<string>>();
const reportedIntent = new WeakMap<Db, Map<string, string>>();
// Completed tasks have no running monitor to retry a rolled-back dispute.
// A normal stop or a new Billing wrapper must never clear that evidence.
const disputes = new WeakMap<Db, Map<string, string>>();
export function disputePending(db: Db, provider: string) {
  return Array.from(disputes.get(db)?.values() ?? []).includes(provider);
}
export function pendingStops(db: Db) {
  let pending = stops.get(db);
  if (!pending) {
    pending = new Set();
    stops.set(db, pending);
  }
  return pending;
}

function enqueue<T>(db: Db, run: () => T): Promise<T | "unavailable"> {
  let queue = queues.get(db);
  if (!queue) {
    queue = [];
    queues.set(db, queue);
  }
  if (queue.length >= 128) return Promise.resolve("unavailable");
  return new Promise((resolve) => {
    if (!queue.length) setImmediate(drain, db, queue);
    queue.push({
      run() {
        const result = run();
        return () => resolve(result);
      },
      fail: () => resolve("unavailable"),
    });
  });
}
function drain(db: Db, queue: Item[]) {
  const batch = queue.splice(0, 64);
  try {
    requireSync(db);
    const replies = writeTransaction(db, () => batch.map((item) => item.run()));
    for (const reply of replies) reply();
  } catch {
    for (const item of batch) item.fail();
  }
  if (queue.length) setImmediate(drain, db, queue);
}

/** Run once at Engine startup, even for an integration no longer installed. Never resume a prompt. */
export function recoverBillingRequests(db: Db) {
  const pending =
    "SELECT id FROM billing_tasks WHERE request_metered=1 AND charged IS NULL AND stopping=0 AND NOT EXISTS (SELECT 1 FROM billing_gateway_prompts WHERE task=billing_tasks.id AND completed IS NOT NULL)";
  if (!db.prepare(pending).get()) return;
  requireSync(db);
  writeTransaction(db, () => {
    const audit = new AuditLog(db);
    for (const { id } of db.prepare(pending).all()) {
      db.prepare("UPDATE billing_tasks SET stopping=1 WHERE id=?").run(id);
      audit.record(system, "billing-request", String(id), "recovered");
    }
  });
}

interface Policy {
  rule: Rule;
  charged: number;
  estimated: number;
  blocked: boolean;
}
interface Parent {
  tariff: string | null;
  completed: number | null;
  provider: string;
  month: string;
  observed: number;
  stopping: number;
  stop_at: number;
  estimate: number;
  charged: number | null;
}
export interface Attempt {
  task: string;
  attempt: string;
  identity: string;
  ceiling: number;
}
export interface RequestUsage {
  tokens?: Tokens;
  /** Stable external request identity, unique in the provider's billing scope. */
  receipt: string;
  cents: number;
  /** Canonical usage details, so two reports rounded to the same price can still conflict. */
  evidence: string;
}
export type ReportResult = "counted" | "replay" | "conflict" | "invalid" | "unavailable";
export type RequestReport = (usage: RequestUsage) => Promise<ReportResult>;

export class BillingRequests {
  private readonly db: Db;
  private readonly audit: AuditLog;
  private readonly policy: (provider: string, period: string) => Policy;

  constructor(db: Db, policy: (provider: string, period: string) => Policy) {
    this.db = db;
    this.audit = new AuditLog(db);
    this.policy = policy;
  }
  private parent(task: string) {
    return this.db
      .prepare(`SELECT t.*,g.tariff,g.completed FROM billing_tasks t LEFT JOIN billing_gateway_prompts g ON g.task=t.id
      WHERE t.id=? AND t.request_metered=1`)
      .get(task) as Parent | undefined;
  }
  stopPending(provider: string) {
    for (const task of pendingStops(this.db)) {
      const parent = this.parent(task);
      if (parent?.provider === provider && parent.charged === null) return true;
    }
    return false;
  }
  snapshot(task: string) {
    const row = this.db
      .prepare(`SELECT COUNT(*) AS requests, COUNT(*) FILTER(WHERE state<>'reported') AS pending,
      COUNT(*) FILTER(WHERE state='unresolved') AS unresolved,
      COALESCE(SUM(ceiling) FILTER(WHERE state<>'reported'),0) AS held, COALESCE(SUM(cents),0) AS reported,
      MAX(opened) AS latest, MIN(opened) FILTER(WHERE state<>'reported') AS oldest
      FROM billing_request_holds WHERE task=?`)
      .get(task)!;
    return {
      requests: Number(row.requests),
      pending: Number(row.pending),
      unresolved: Number(row.unresolved),
      held: Number(row.held),
      reported: Number(row.reported),
      latest: row.latest === null ? null : Number(row.latest),
      oldest: row.oldest === null ? null : Number(row.oldest),
    };
  }
  private flagDispute(task: string, provider: string) {
    const pending = disputes.get(this.db) ?? new Map<string, string>();
    disputes.set(this.db, pending);
    pending.set(task, provider);
  }
  private pause(task: string, reason: string) {
    const parent = this.parent(task);
    if (parent?.completed != null) {
      if (reason === "conflicting usage" || reason === "invalid usage") {
        this.flagDispute(task, parent.provider);
        this.db.prepare("UPDATE billing_gateway_prompts SET disputed=1 WHERE task=?").run(task);
        this.audit.record(system, "billing-request", task, "disputed", reason);
      }
      return "blocked" as const;
    }
    // The entire batch can still roll back, even after this UPDATE succeeds.
    if (parent?.charged === null) pendingStops(this.db).add(task);
    const result = this.db.prepare("UPDATE billing_tasks SET stopping=1 WHERE id=? AND request_metered=1 AND charged IS NULL").run(task);
    if (result.changes) this.audit.record(system, "billing-request", task, "stopped", reason);
    else if (this.parent(task)?.charged != null) this.audit.record(system, "billing-request", task, "after-settlement", reason);
    return "blocked" as const;
  }
  // Stop must also veto earlier admissions still waiting for the batch or for their dispatch callback.
  stop(task: string) {
    if (!key(task)) return false;
    const pending = pendingStops(this.db);
    pending.add(task);
    try {
      requireSync(this.db);
      writeTransaction(this.db, () => this.pause(task, "stopped or delivery uncertain"));
      pending.delete(task);
      return true;
    } catch {
      // Even BEGIN IMMEDIATE can fail. The monitor retries when the writer is available.
      return false;
    }
  }
  private fits(task: string, parent: Parent, additional: number) {
    if (parent.stopping || parent.completed !== null || parent.charged !== null || parent.month !== new Date().toISOString().slice(0, 7)) return false;
    const { rule, charged, estimated, blocked } = this.policy(parent.provider, parent.month);
    if (blocked || rule.mode !== "monitored" || rule.sources.length !== 1 || rule.sources[0] !== "api") return false;
    const open = this.db
      .prepare(`SELECT COALESCE(SUM(h.ceiling),0) AS total,
      COALESCE(SUM(h.ceiling) FILTER(WHERE h.task=?),0) AS own, MIN(h.opened) AS oldest, MAX(h.opened) AS latest
      FROM billing_tasks t JOIN billing_request_holds h ON h.task=t.id
      WHERE t.provider=? AND t.charged IS NULL AND h.state<>'reported'`)
      .get(task, parent.provider)!;
    if (open.oldest !== null && (!fresh(Number(open.oldest)) || !fresh(Number(open.latest)))) return false;
    return (
      parent.estimate + Number(open.own) + additional <= parent.stop_at &&
      charged + estimated + Number(open.total) + additional <= threshold(rule.monthlyCents, rule.stopPercent)
    );
  }
  private admit({ task, attempt, identity, ceiling }: Attempt) {
    const parent = this.parent(task);
    if (!parent) return "blocked";
    if (!key(attempt) || !key(identity) || !amount(ceiling) || !ceiling) return this.pause(task, "unpriced or unidentified");
    const id = digest(attempt);
    const fingerprint = digest(identity);
    const prior = this.db.prepare("SELECT fingerprint, ceiling FROM billing_request_holds WHERE task=? AND attempt=?").get(task, id);
    if (prior) {
      if (prior.fingerprint === fingerprint && prior.ceiling === ceiling) return "replay";
      return this.pause(task, "conflicting attempt");
    }
    if (!this.fits(task, parent, ceiling)) return "blocked";
    this.db
      .prepare(`INSERT INTO billing_request_holds(task,attempt,fingerprint,ceiling,opened,state)
      VALUES(?,?,?,?,?,'held')`)
      .run(task, id, fingerprint, ceiling, Date.now());
    this.audit.record(system, "billing-request", task, "held", "ceiling=" + ceiling);
    return "held";
  }

  /** The send callback initiates dispatch synchronously. A lost answer never authorizes a second send. */
  async forward(input: Attempt, current: () => boolean, send: (report: RequestReport) => void | Promise<void>) {
    const active = dispatches.get(this.db) ?? new Map<string, number>();
    dispatches.set(this.db, active);
    const request = { ...input };
    const task = request.task;
    active.set(task, (active.get(task) ?? 0) + 1);
    try {
      return await this.dispatch(request, current, send);
    } finally {
      const left = active.get(task)! - 1;
      if (left) active.set(task, left);
      else active.delete(task);
    }
  }

  private async dispatch(request: Attempt, current: () => boolean, send: (report: RequestReport) => void | Promise<void>) {
    const { task, attempt } = request;
    if (!key(task)) return "blocked";
    let authorized = false;
    try {
      authorized = current() === true;
    } catch {
      // Inability to check the route is a refusal.
    }
    if (!authorized) {
      this.stop(task);
      return "blocked";
    }
    const result = await enqueue(this.db, () => this.admit(request));
    if (result !== "held") return result;
    try {
      // A policy change, Stop, expiry or conflicting replay can intervene even after admission.
      const parent = current() === true && this.parent(task);
      if (
        !parent ||
        !this.fits(task, parent, 0) ||
        !this.db.prepare("SELECT 1 FROM billing_request_holds WHERE task=? AND attempt=? AND state='held'").get(task, digest(attempt))
      ) {
        this.stop(task);
        return "blocked";
      }
      await send((usage) => this.report(task, attempt, usage));
      return "sent";
    } catch {
      // A throw can follow a successful network write. Never free the hold on that evidence.
      this.stop(task);
      return "uncertain";
    }
  }

  /** Trusted late reports use the original binding, even after cancellation or restart. */
  report(task: string, attempt: string, usage: RequestUsage): Promise<ReportResult> {
    const { receipt, cents, evidence } = usage ?? {};
    const tokens = usage?.tokens && { ...usage.tokens };
    const validate = (parent: Parent) => {
      const priced = tokens && price(tokens);
      if (
        !key(receipt) ||
        !key(evidence) ||
        !amount(cents) ||
        (parent.tariff !== null ? !priced || tokens?.tariff !== parent.tariff || priced.cents !== cents : tokens !== undefined)
      ) {
        return;
      }
      const ref = digest(parent.provider, receipt);
      const details = tokens ? digest(evidence, tokens.tariff, String(tokens.input), String(tokens.output)) : digest(evidence);
      return { ref, details, priced };
    };
    // Bind evidence to a committed, priced hold before queue admission.
    // The writer can be full or roll back before this item runs. A conflicting
    // delivery must also veto a completion queued behind the original report.
    // Keep one digest per uncommitted hold. An identical retry can still commit.
    let binding: string | undefined;
    if (key(task) && key(attempt) && this.db.isOpen) {
      const parent = this.parent(task);
      if (parent?.tariff) {
        const id = digest(attempt);
        const prior = this.db.prepare("SELECT state,receipt,cents,evidence FROM billing_request_holds WHERE task=? AND attempt=?").get(task, id);
        if (prior) {
          const checked = validate(parent);
          binding = digest(task, id);
          const intent = reportedIntent.get(this.db) ?? new Map<string, string>();
          reportedIntent.set(this.db, intent);
          const signature = checked && digest(checked.ref, String(cents), checked.details);
          const mismatch =
            !checked ||
            (prior.state === "reported"
              ? prior.receipt !== checked.ref || prior.cents !== cents || prior.evidence !== checked.details
              : intent.has(binding) && intent.get(binding) !== signature);
          if (mismatch) {
            if (parent.completed !== null) this.flagDispute(task, parent.provider);
            else pendingStops(this.db).add(task);
          } else if (prior.state !== "reported" && signature) intent.set(binding, signature);
        }
      }
    }
    return enqueue<ReportResult>(this.db, () => {
      if (!key(task) || !key(attempt)) return "invalid";
      const id = digest(attempt);
      const parent = this.parent(task);
      const prior = this.db.prepare("SELECT * FROM billing_request_holds WHERE task=? AND attempt=?").get(task, id);
      if (!parent || !prior) return "invalid";
      const checked = validate(parent);
      if (!checked) {
        this.pause(task, "invalid usage");
        return "invalid";
      }
      const { ref, details, priced } = checked;
      if (prior.state === "reported" || this.db.prepare("SELECT 1 FROM billing_request_holds WHERE receipt=?").get(ref)) {
        if (prior.receipt === ref && prior.cents === cents && prior.evidence === details) return "replay";
        this.pause(task, "conflicting usage");
        return "conflict";
      }
      if (parent.charged !== null || parent.completed !== null) return "invalid";
      const now = Date.now();
      const estimate = parent.estimate + cents;
      if (!Number.isSafeInteger(estimate)) throw Error("Unrepresentable usage.");
      this.db
        .prepare(`UPDATE billing_request_holds SET state='reported',receipt=?,evidence=?,cents=?
        WHERE task=? AND attempt=?`)
        .run(ref, details, cents, task, id);
      if (tokens && priced)
        this.db
          .prepare("INSERT INTO billing_gateway_usage(task,attempt,input,output,micros) VALUES(?,?,?,?,?)")
          .run(task, id, tokens.input, tokens.output, priced.micros);
      this.db.prepare("UPDATE billing_tasks SET estimate=?, observed=MAX(observed,?) WHERE id=?").run(estimate, now, task);
      this.audit.record(system, "billing-request", task, "reported", "cents=" + cents);
      const { rule, charged, estimated } = this.policy(parent.provider, parent.month);
      if (!fresh(parent.observed) || !fresh(Number(prior.opened))) this.pause(task, "stale usage");
      else if (cents > Number(prior.ceiling)) this.pause(task, "allowance exceeded");
      // At the limit fits() already refuses every positive ceiling. A priced gateway
      // can still close a fully measured prompt before the next monitor tick.
      else if (!parent.tariff && (estimate >= parent.stop_at || charged + estimated >= threshold(rule.monthlyCents, rule.stopPercent)))
        this.pause(task, "stop threshold");
      return "counted";
    }).then((result) => {
      if (binding && (result === "counted" || result === "replay")) reportedIntent.get(this.db)?.delete(binding);
      if (
        (result === "conflict" || result === "invalid") &&
        disputes.get(this.db)?.has(task) &&
        this.db.prepare("SELECT 1 FROM billing_gateway_prompts WHERE task=? AND disputed=1").get(task)
      )
        disputes.get(this.db)?.delete(task);
      return result;
    });
  }

  /** Only the trusted gateway knows when the prompt is over. Never infer this from silence or a polling sample. */
  complete(task: string, requests: number) {
    return enqueue(this.db, () => {
      const parent = this.parent(task);
      if (!parent?.tariff || parent.charged !== null || !Number.isSafeInteger(requests) || requests <= 0) return "blocked";
      const rows = this.snapshot(task);
      if (requests !== rows.requests || rows.pending) return "blocked";
      if (parent.completed !== null) return "replay";
      const completed = Date.now();
      if (parent.month !== new Date(completed).toISOString().slice(0, 7)) return this.pause(task, "month ended");
      if (
        dispatches.get(this.db)?.has(task) ||
        parent.stopping ||
        pendingStops(this.db).has(task) ||
        !fresh(parent.observed) ||
        !fresh(rows.latest!) ||
        parent.estimate !== rows.reported
      )
        return "blocked";
      const totals = this.db.prepare("SELECT COUNT(*) AS n,SUM(micros) AS cost FROM billing_gateway_usage WHERE task=?").get(task)!;
      if (totals.n !== requests || !Number.isSafeInteger(totals.cost)) return "blocked";
      this.db.prepare("UPDATE billing_gateway_prompts SET completed=?,micros=? WHERE task=? AND completed IS NULL").run(completed, totals.cost, task);
      this.audit.record(system, "billing-request", task, "provisional", JSON.stringify({ tariff: parent.tariff, requests, estimatedMicros: totals.cost }));
      return "provisional";
    });
  }

  /** Read-only comparison for legacy definitive-charge adapters. */
  reconcile(provider: string, period: string, statementCents: number) {
    if (!key(provider) || !/^\d{4}-(0[1-9]|1[0-2])$/.test(period) || !amount(statementCents)) throw Error("Invalid statement.");
    const row = this.db
      .prepare(`WITH prompts AS (
        SELECT id,charged FROM billing_tasks WHERE request_metered=1 AND provider=? AND month=?
        AND NOT EXISTS (SELECT 1 FROM billing_gateway_prompts WHERE task=billing_tasks.id)
      ) SELECT COALESCE(SUM(charged),0) AS charged, COUNT(*) FILTER(WHERE charged IS NULL) AS pending,
        (SELECT COALESCE(SUM(cents),0) FROM billing_request_holds WHERE task IN (SELECT id FROM prompts)) AS reported,
        (SELECT COUNT(*) FROM billing_request_holds WHERE task IN (SELECT id FROM prompts) AND state<>'reported') AS outstanding
      FROM prompts`)
      .get(provider, period)!;
    const charged = Number(row.charged),
      pending = Number(row.pending),
      outstanding = Number(row.outstanding);
    return {
      charged,
      reported: Number(row.reported),
      pending,
      outstanding,
      difference: statementCents - charged,
      reconciled: !pending && !outstanding && statementCents === charged,
    };
  }
}
