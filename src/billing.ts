import { randomUUID } from "node:crypto";
import { validIntegrationId } from "./agents/types.ts";
import { accountSignals, paidLabels, threshold, type BillingView, type PaidSource, type Rule } from "./billing-types.ts";
import type { Db } from "./db.ts";
import { AuditLog } from "./messaging/audit.ts";
import type { AgentIntegration, HandedOver } from "./messaging/integration.ts";
import type { Principal } from "./messaging/principal.ts";
import type { QuotaReading } from "./quotas.ts";
import { type Meter, fresh, readMeter, watch, type Reading } from "./billing-meter.ts";

// Only the trusted adapter supplies proof. Its maximum must cover the entire
// operation (including retries and fallback), never a plan window or balance.
type Proof = { source: "subscription"; paidFallback: false } | { source: "local"; remoteFallback: false } | { source: "unknown" };
type Paid = { source: PaidSource; currency: "USD"; enforcedMaximumCents?: number };
export type BillingProof = Proof | Paid;
export interface BillingCapability {
  provider?: string;
  note?: string;
  /** A restriction, never proof. These routes cannot submit remote or billed requests. */
  localOnly?: true;
  /** Explicitly supported native queue. Never infers authorization from missing evidence. */
  providerManaged?: true;
  /** A desktop-only launcher can begin provider work before a reply queue exists. */
  ownerLaunch?: true;
  verify?(session: string, id: string): BillingProof | Promise<BillingProof>;
  meter?: Meter;
}
type Operation = "delivery" | "reply" | "question" | "task" | "start";
function supportsDelegation(i: AgentIntegration) {
  return i.billing?.providerManaged === true && !i.billing.localOnly && !!(i.delivery || i.replies || i.billing.ownerLaunch);
}
// Adapter attestations, never user input or a quota snapshot. One operation
// covers bootstrap, one prompt, helpers, retries, cancellation and teardown.
export interface IncludedOperation {
  provider: string;
  operation: string;
  scope: string;
}
export interface Settlement extends IncludedOperation {
  settlement: string;
}
export interface IncludedReceipt extends Settlement {
  at: number;
  final: boolean;
  allRequestsIncluded: boolean;
  grantUsed: boolean;
  prepaidUsed: boolean;
  autoPurchase: boolean;
  additionalCents: number;
}
const system = { kind: "system", component: "billing" } as const;
const unknown = "Billing cannot be verified for this operation. Check Usage & Billing.";
const invalid = "Invalid billing settings. Reload Usage & Billing.";
const exact = (o: object, ...keys: string[]) => Object.keys(o).length === keys.length && keys.every((k) => Object.hasOwn(o, k));
const paid = (s: unknown): s is PaidSource => typeof s === "string" && Object.hasOwn(paidLabels, s);
const cents = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 0 && v <= 999999999999;
const month = () => new Date().toISOString().slice(0, 7);
function usable(m: Meter | undefined): m is Meter {
  return (
    !!m &&
    typeof m.cancel === "function" &&
    typeof m.read === "function" &&
    Array.isArray(m.sources) &&
    m.sources.every(paid) &&
    (m.guaranteed === undefined || (Array.isArray(m.guaranteed) && m.guaranteed.every((s) => m.sources.includes(s))))
  );
}
function valid(r: unknown): r is Rule {
  if (!r || typeof r !== "object" || !exact(r, "mode", "monthlyCents", "taskCents", "stopPercent", "sources")) return false;
  const x = r as Rule;
  return (
    ["subscription", "strict", "monitored", "provider"].includes(x.mode) &&
    cents(x.monthlyCents) &&
    cents(x.taskCents) &&
    x.taskCents <= x.monthlyCents &&
    Number.isInteger(x.stopPercent) &&
    x.stopPercent >= 1 &&
    x.stopPercent < 100 &&
    Array.isArray(x.sources) &&
    x.sources.every(paid) &&
    (x.mode !== "provider" || (x.monthlyCents === 0 && x.taskCents === 0 && x.sources.length === 0 && x.stopPercent === 80)) &&
    new Set(x.sources).size === x.sources.length
  );
}
interface Row {
  revision: number;
  settings: string;
}
interface Task {
  id: string;
  provider: string;
  source: PaidSource;
  mode: string;
  reserved: number;
  stop_at: number;
  observed: number;
  opened: number;
  estimate: number;
  stopping: number;
  month: string;
}

export class Billing {
  private readonly db: Db;
  private readonly audit: AuditLog;
  constructor(db: Db) {
    this.db = db;
    this.audit = new AuditLog(db);
  }
  private atomic<T>(fn: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = fn();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }
  private row(id: string) {
    const row = this.db.prepare("SELECT revision,settings FROM billing_policy WHERE provider=?").get(id) as Row | undefined;
    if (!row) return null;
    const rule: unknown = JSON.parse(row.settings);
    if (!valid(rule)) throw Error("Invalid stored billing policy.");
    return { rule, revision: row.revision };
  }
  private global() {
    const global = this.row("");
    if (!global || global.rule.mode === "provider") throw Error("Missing billing policy.");
    return global;
  }
  private effective(id: string) {
    const global = this.global();
    return (this.row(id) ?? global).rule;
  }
  // All enabled sources share the provider's monthly allowance. An unresolved
  // reservation from any earlier month blocks the next until a receipt arrives.
  private totals(provider: string, period: string) {
    const row = this.db
      .prepare(`SELECT
    COALESCE(SUM(CASE WHEN charged IS NULL THEN MAX(reserved,estimate) ELSE 0 END),0) reserved,
    COALESCE(SUM(CASE WHEN charged IS NULL THEN estimate ELSE 0 END),0) estimated,
    COALESCE(SUM(charged) FILTER(WHERE month=?),0) charged, COUNT(*) FILTER(WHERE charged IS NULL) pending,
    MIN(observed) FILTER(WHERE charged IS NULL) oldest, MAX(observed) FILTER(WHERE charged IS NULL) latest,
    COUNT(*) FILTER(WHERE (charged IS NULL AND (month<>? OR stopping=1)) OR (mode='strict' AND charged>reserved)) blocked
    FROM billing_tasks WHERE provider=? AND (month=? OR charged IS NULL OR (mode='strict' AND charged>reserved))`)
      .get(period, period, provider, period)!;
    const included = this.db.prepare("SELECT 1 FROM billing_included_pending WHERE provider=?").get(provider);
    return {
      charged: Number(row.charged),
      estimated: Number(row.estimated),
      reserved: Number(row.reserved),
      pending: Number(row.pending) + Number(!!included),
      blocked: !!included || !!row.blocked || (!!row.pending && (!fresh(Number(row.oldest)) || !fresh(Number(row.latest)))),
    };
  }
  view(integrations: AgentIntegration[], readings: QuotaReading[] = [], editable = false): BillingView {
    const period = month(),
      providers = new Map<string, BillingView["providers"][number]>();
    for (const i of integrations) {
      const id = i.billing?.provider ?? i.id;
      const { charged, reserved, pending, blocked } = this.totals(id, period);
      const entry: BillingView["providers"][number] = providers.get(id) ?? {
        id,
        name: i.name ?? id,
        override: this.row(id)?.rule ?? null,
        notes: [],
        providerManaged: false,
        strict: [],
        monitored: [],
        charged,
        reserved,
        pending,
        blocked,
        usage: readings.filter((r) => r.agent === id).flatMap((r) => r.windows.map(({ name, usedPercent }) => ({ name, usedPercent }))),
      };
      const reading = readings.find((r) => r.agent === id);
      if (
        reading &&
        !reading.error &&
        reading.accountSignal &&
        Object.hasOwn(accountSignals, reading.accountSignal) &&
        reading.observedAt &&
        Number.isSafeInteger(reading.observedAt) &&
        reading.observedAt > 0 &&
        reading.observedAt <= Date.now()
      ) {
        entry.snapshot = { signal: reading.accountSignal, observedAt: reading.observedAt };
      }
      if (supportsDelegation(i)) entry.providerManaged = true;
      const meter = i.billing?.meter;
      if (usable(meter) && typeof i.billing?.verify === "function" && (i.delivery || i.replies)) {
        for (const s of meter.sources) {
          if (!entry.monitored.includes(s)) entry.monitored.push(s);
          if (meter.guaranteed?.includes(s) && !entry.strict.includes(s)) entry.strict.push(s);
        }
      }
      const note =
        i.billing?.note ??
        (meter ? "Managed turns only." : i.delivery || i.replies ? "Billing cannot be verified. Turns are blocked." : "No managed turns on this connection.");
      if (!entry.notes.includes(note)) entry.notes.push(note);
      providers.set(id, entry);
    }
    return { ...this.global(), editable, month: period, providers: [...providers.values()] };
  }
  refuseBrowserChange() {
    this.audit.record({ kind: "unidentified", reason: "paired browser" }, "billing-policy", null, "denied", "Desktop owner required.");
  }
  change(actor: Principal, input: unknown, integrations: AgentIntegration[]): string | undefined {
    return this.atomic(() => {
      const deny = (reason: string) => {
        this.audit.record(actor, "billing-policy", null, "denied", reason);
        return reason;
      };
      if (actor.kind !== "user") return deny("Desktop owner required.");
      if (!input || typeof input !== "object" || Array.isArray(input)) return deny(invalid);
      const v = input as Record<string, unknown>;
      const id = v.provider,
        r = v.rule;
      if (v.revision !== this.global().revision) return deny("Billing settings changed. Reload and try again.");
      if (id !== null && (!validIntegrationId(id) || !integrations.some((i) => (i.billing?.provider ?? i.id) === id))) return deny(invalid);
      if (r !== null && !valid(r)) return deny(invalid);
      if (r === null && id === null) return deny(invalid);
      const optIn = (r ?? this.global().rule).mode === "monitored";
      const delegated = r?.mode === "provider";
      if (delegated) {
        if (!id || !integrations.some((i) => (i.billing?.provider ?? i.id) === id && supportsDelegation(i)))
          return deny("Provider Managed requires a supported provider override.");
        if (!exact(v, "revision", "provider", "rule", "acceptProviderBilling") || v.acceptProviderBilling !== true)
          return deny("Provider Managed requires explicit acceptance of provider charges without Connector limits.");
        if (this.unsettled(id)) return deny("Resolve outstanding budgeted charges before choosing Provider Managed.");
      } else if (!exact(v, "revision", "provider", "rule", ...(optIn ? ["acceptOvershoot"] : [])) || (optIn && v.acceptOvershoot !== true))
        return deny("Monitored Budget requires explicit acceptance of possible overspending.");
      const provider = id ?? "";
      const revision = this.global().revision + 1;
      if (r === null) this.db.prepare("DELETE FROM billing_policy WHERE provider=?").run(provider);
      else
        this.db
          .prepare(
            "INSERT INTO billing_policy(provider,revision,settings) VALUES(?,?,?) ON CONFLICT(provider) DO UPDATE SET settings=excluded.settings,revision=excluded.revision",
          )
          .run(provider, revision, JSON.stringify(r));
      this.db.prepare("UPDATE billing_policy SET revision=? WHERE provider=''").run(revision);
      // An edit withdraws outstanding work under the affected rule, including a
      // rapid Off/On change between polls. Keep reservations until settled.
      if (provider) this.db.prepare("UPDATE billing_tasks SET stopping=1 WHERE charged IS NULL AND provider=?").run(provider);
      else this.db.exec("UPDATE billing_tasks SET stopping=1 WHERE charged IS NULL AND provider NOT IN (SELECT provider FROM billing_policy)");
      this.audit.record(
        actor,
        "billing-policy",
        provider || null,
        "changed",
        JSON.stringify({ revision, rule: r, acceptOvershoot: optIn, ...(delegated && { acceptProviderBilling: true }) }),
      );
      return undefined;
    });
  }
  private decision(id: string, op: Operation, mode: string, source: string, reason?: string, detail?: string) {
    this.audit.record(system, "billing-" + op, id, reason ? "denied" : "admitted", [mode, source, reason ?? detail].filter(Boolean).join(" / "));
    return reason;
  }
  private unsettled(id: string) {
    const totals = this.totals(id, month());
    return totals.pending > 0 || totals.blocked;
  }
  // An additional owner opt-in is required by the practical review entry point.
  // Reserve the attempt, never an amount or a strict subscription receipt.
  reviewAttempt(provider: string, operation: string) {
    return this.atomic(() => {
      if (
        !validIntegrationId(provider) ||
        !/^[a-f0-9]{64}$/.test(operation) ||
        this.effective(provider).mode !== "subscription" ||
        this.unsettled(provider) ||
        this.db.prepare("SELECT 1 FROM audit_log WHERE action='practical-review' AND subject=?").get(operation)
      )
        return;
      const revision = this.global().revision;
      this.audit.record(system, "practical-review", operation, "consumed");
      return () => this.global().revision === revision && this.effective(provider).mode === "subscription" && !this.unsettled(provider);
    });
  }
  /** Claim the operation before any potentially billable startup. Never charge
   * an artificial cent to the paid ledger for a subscription reservation. */
  beginIncluded(key: IncludedOperation, proof: BillingProof) {
    return this.atomic(() => {
      const { provider, operation, scope } = key;
      const mode = this.effective(provider).mode;
      if (
        !validIntegrationId(provider) ||
        !operation ||
        !scope ||
        mode !== "subscription" ||
        this.unsettled(provider) ||
        proof.source !== "subscription" ||
        !exact(proof, "source", "paidFallback") ||
        proof.paidFallback !== false
      ) {
        return this.decision(provider, "task", mode, "unknown", unknown);
      }
      this.db
        .prepare("INSERT INTO billing_included_pending(provider,operation,scope,revision,opened) VALUES(?,?,?,?,?)")
        .run(provider, operation, scope, this.global().revision, Date.now());
      return this.decision(provider, "task", mode, "subscription", undefined, operation);
    });
  }
  includedCurrent({ provider, operation, scope }: IncludedOperation) {
    return (
      this.effective(provider).mode === "subscription" &&
      !!this.db
        .prepare("SELECT 1 FROM billing_included_pending WHERE provider=? AND operation=? AND scope=? AND revision=? AND closed IS NULL")
        .get(provider, operation, scope, this.global().revision)
    );
  }
  /** Only after confirmed cleanup. A bootstrap receipt must be unusable even
   * if a very fast exchange opens and closes in the same millisecond. */
  finishIncluded(key: IncludedOperation): Settlement {
    const settlement = randomUUID();
    const { provider, operation, scope } = key;
    const result = this.db
      .prepare("UPDATE billing_included_pending SET closed=?, settlement=? WHERE provider=? AND operation=? AND scope=? AND closed IS NULL")
      .run(Date.now(), settlement, provider, operation, scope);
    if (!result.changes) throw Error("Cannot confirm subscription cleanup.");
    return Object.freeze({ ...key, settlement });
  }
  /** Settlement remains possible after withdrawal, policy changes or a restart. */
  reconcileIncluded(receipt: IncludedReceipt): boolean {
    return this.atomic(() => {
      const { provider, operation, scope, at } = receipt;
      if (
        !Number.isSafeInteger(at) ||
        at > Date.now() ||
        receipt.final !== true ||
        receipt.allRequestsIncluded !== true ||
        receipt.grantUsed !== false ||
        receipt.prepaidUsed !== false ||
        receipt.autoPurchase !== false ||
        receipt.additionalCents !== 0
      )
        return false;
      const result = this.db
        .prepare("DELETE FROM billing_included_pending WHERE provider=? AND operation=? AND scope=? AND closed<=? AND settlement=?")
        .run(provider, operation, scope, at, receipt.settlement);
      if (!result.changes) return false;
      this.audit.record(system, "billing-meter", provider, "settled", operation + " / subscription");
      return true;
    });
  }
  // Keep the provider's own revision. Removing and re-adding the override
  // cannot reauthorize an old launch, and unrelated providers stay independent.
  providerRevision(id: string, capability: BillingCapability | undefined): number | undefined {
    try {
      if (capability?.providerManaged !== true || capability.localOnly || (capability.provider !== undefined && capability.provider !== id)) return;
      this.global();
      const row = this.row(id);
      if (row?.rule.mode === "provider" && !this.unsettled(id)) return row.revision;
    } catch {
      return;
    }
  }
  providerReady(id: string, capability: BillingCapability | undefined): boolean {
    return this.providerRevision(id, capability) !== undefined;
  }
  // Only trusted queue adapters call this, immediately before handing off work.
  admitQueue(id: string, op: "question" | "delivery" | "reply" | "start", capability: BillingCapability): string | undefined {
    return this.atomic(() => {
      const { mode } = this.effective(id);
      const supported = capability.ownerLaunch ? op === "start" || op === "reply" : op !== "start";
      return supported && this.providerReady(id, capability)
        ? this.decision(id, op, mode, "provider-controlled", undefined, "Unmetered by Connector. Provider charges may apply.")
        : this.decision(id, op, mode, "unknown", unknown);
    });
  }
  // Synchronous free-only path for existing dedicated launchers. It cannot
  // authorize paid work or supply authority for any registered operation.
  refuse(id: string, op: Operation, proof?: Proof): string | undefined {
    return this.atomic(() => {
      const { mode } = this.effective(id);
      if (proof?.source === "subscription" && exact(proof, "source", "paidFallback") && proof.paidFallback === false)
        return this.decision(id, op, mode, "subscription");
      if (proof?.source === "local" && exact(proof, "source", "remoteFallback") && proof.remoteFallback === false)
        return this.decision(id, op, mode, "local", mode === "subscription" ? "Subscription Only requires verified included usage." : undefined);
      return this.decision(id, op, mode, "unknown", unknown);
    });
  }
  private reserve(provider: string, integration: string, op: Operation, id: string, p: Paid, meter: Meter | undefined, start: Reading | undefined) {
    return this.atomic(() => {
      const r = this.effective(provider);
      const decide = (reason?: string, detail?: string) => this.decision(provider, op, r.mode, p.source, reason, detail);
      if ((r.mode !== "strict" && r.mode !== "monitored") || !r.sources.includes(p.source))
        return decide("This paid source is not authorized in Usage & Billing.");
      if (
        !(
          exact(p, "source", "currency") ||
          (exact(p, "source", "currency", "enforcedMaximumCents") && cents(p.enforcedMaximumCents) && p.enforcedMaximumCents > 0)
        )
      )
        return decide(unknown);
      if (
        !usable(meter) ||
        !meter.sources.includes(p.source) ||
        p.currency !== "USD" ||
        !start ||
        start.kind !== "estimate" ||
        start.cents !== 0 ||
        !fresh(start.at)
      )
        return decide(unknown);
      const period = month(),
        totals = this.totals(provider, period);
      if (totals.blocked) return decide("Usage is stale or unresolved. Paid turns are paused.");
      const available = r.monthlyCents - totals.charged - totals.reserved;
      const strict = r.mode === "strict";
      if (strict && (!meter.guaranteed?.includes(p.source) || !cents(p.enforcedMaximumCents) || !p.enforcedMaximumCents))
        return decide("Strict Budget requires a provider-guaranteed maximum.");
      const amount = strict ? p.enforcedMaximumCents! : Math.min(r.taskCents, available);
      if (amount <= 0 || amount > r.taskCents || amount > available) return decide("Insufficient task or monthly budget.");
      if (!strict && totals.charged + totals.estimated >= threshold(r.monthlyCents, r.stopPercent)) return decide("Monthly stopping threshold reached.");
      const stop = strict ? amount : threshold(amount, r.stopPercent);
      this.db
        .prepare(`INSERT INTO billing_tasks (id,provider,integration,source,month,mode,reserved,stop_at,opened,observed)
      VALUES (?,?,?,?,?,?,?,?,?,?)`)
        .run(id, provider, integration, p.source, period, r.mode, amount, stop, start.at, start.at);
      return decide(undefined, id + " reserved USD cents=" + amount);
    });
  }
  private observe(id: string, sample?: Reading): "continue" | "stop" | "done" {
    return this.atomic(() => {
      const t = this.db.prepare("SELECT * FROM billing_tasks WHERE id=? AND charged IS NULL").get(id) as Task | undefined;
      if (!t) return "done";
      const audit = (result: string, reason: string) => this.audit.record(system, "billing-meter", t.provider, result, id + " / " + t.source + " / " + reason);
      // A final, task-bound receipt supersedes estimates, even following a
      // cancellation or overshoot. No message acknowledgement can release funds.
      if (sample?.kind === "actual" && sample.at >= t.opened) {
        this.db.prepare("UPDATE billing_tasks SET charged=?,observed=? WHERE id=? AND charged IS NULL").run(sample.cents, sample.at, id);
        audit(sample.cents > t.reserved ? "overspent" : "settled", "actual USD cents=" + sample.cents);
        return "done";
      }
      // A stop request can fail. Keep accounting until a definitive receipt,
      // even when the provider continues generating after cancellation.
      const usableEstimate = sample?.kind === "estimate" && sample.at >= t.observed && sample.cents >= t.estimate && fresh(sample.at);
      if (usableEstimate) this.db.prepare("UPDATE billing_tasks SET estimate=?,observed=? WHERE id=?").run(sample.cents, sample.at, id);
      if (t.stopping) return "stop";
      let reason: string | undefined;
      if (!usableEstimate || !fresh(t.observed)) reason = "unreliable usage";
      else {
        const r = this.effective(t.provider),
          totals = this.totals(t.provider, t.month);
        if (month() !== t.month) reason = "month ended";
        else if (sample.cents >= t.stop_at) reason = "task threshold";
        else if (t.mode === "monitored" && totals.charged + totals.estimated >= threshold(r.monthlyCents, r.stopPercent)) reason = "monthly threshold";
      }
      if (!reason) return "continue";
      this.db.prepare("UPDATE billing_tasks SET stopping=1 WHERE id=?").run(id);
      audit("stop-requested", reason);
      return "stop";
    });
  }
  private monitor(meter: Meter, id: string, source: PaidSource, provider: string, recover = false) {
    const log = (result: string) => this.audit.record(system, "billing-cancel", provider, result, id);
    return watch(meter, id, source, (s) => this.observe(id, s), log, recover);
  }
  /**
   * `before`: what a handoff to a session waits for, asked after every wait here and before the caller's last look.
   * `after`: told of everything that was handed over, or may have been. It never changes the result.
   */
  guard(
    i: AgentIntegration,
    before: (session: string) => Promise<unknown> | undefined = () => undefined,
    after: (session: string, what: HandedOver) => void = () => undefined,
  ): AgentIntegration {
    const provider = i.billing?.provider ?? i.id;
    if (!validIntegrationId(provider)) throw Error("Invalid billing provider.");
    const localOnly = i.billing?.localOnly === true;
    if (localOnly && (i.billing?.providerManaged || i.billing?.meter)) throw Error("Local-only routes cannot declare a paid transport.");
    const meter = i.billing?.meter;
    // Only one workbench owns a ledger. A restarted engine never resumes a turn.
    if (usable(meter)) {
      const pending = this.db.prepare("SELECT id,source FROM billing_tasks WHERE integration=? AND provider=? AND charged IS NULL").all(i.id, provider) as Pick<
        Task,
        "id" | "source"
      >[];
      for (const t of pending) this.monitor(meter, t.id, t.source, provider, true);
    }
    // `last.lastLook` is the caller's final check. It is asked after everything this guard waits for and before the
    // guard reserves anything, with nothing awaited from there to `dispatch`: a refusal there leaves nothing reserved.
    // It is told whether `before` made it wait, since it then has more to ask again. What it goes by and has to be
    // waited for (`last.beforeLook`) is the last of those waits.
    const run = async <T>(
      session: string,
      op: Operation,
      dispatch: (id?: string) => T | Promise<T>,
      deny: (reason: string) => T,
      last: { beforeLook?: () => Promise<void>; lastLook?: (looked?: boolean) => string | undefined } = {},
    ): Promise<T> => {
      const unavailable = "Billing ledger unavailable. No turn was dispatched.";
      if (!localOnly && i.billing?.providerManaged === true && (op === "delivery" || op === "reply") && this.providerReady(provider, i.billing)) {
        // Nothing is waited for on this route but this. After it the caller looks again.
        const first = before(session);
        if (first || last.beforeLook) {
          if (first) await first;
          if (last.beforeLook) await last.beforeLook();
          const stopped = last.lastLook?.(!!first);
          if (stopped) return deny(stopped);
        }
        let reason: string | undefined;
        try {
          reason = this.admitQueue(provider, op, i.billing);
        } catch {
          return deny(unavailable);
        }
        return reason ? deny(reason) : dispatch();
      }
      const id = randomUUID();
      let proof: BillingProof | undefined;
      try {
        proof = await i.billing?.verify?.(session, id);
      } catch {
        /* fail closed */
      }
      if (localOnly && proof?.source !== "local") proof = undefined;
      if (!proof || !paid(proof.source)) {
        const first = before(session);
        if (first) await first;
        if (last.beforeLook) await last.beforeLook();
        const stopped = last.lastLook?.(!!first);
        if (stopped) return deny(stopped);
        let reason: string | undefined;
        try {
          reason = this.refuse(provider, op, proof as Proof | undefined);
        } catch {
          return deny(unavailable);
        }
        return reason ? deny(reason) : dispatch();
      }
      const source = proof.source;
      const start = usable(meter) && meter.sources.includes(source) ? await readMeter(meter, id, source) : undefined;
      const first = before(session);
      if (first) await first;
      if (last.beforeLook) await last.beforeLook();
      const stopped = last.lastLook?.(!!first);
      if (stopped) return deny(stopped);
      let reason: string | undefined;
      try {
        reason = this.reserve(provider, i.id, op, id, proof as Paid, meter, start);
      } catch {
        return deny(unavailable);
      }
      if (reason || !meter) return deny(reason ?? unknown);
      const stop = this.monitor(meter, id, source, provider);
      try {
        const result = await dispatch(id);
        if (result && typeof result === "object" && ("error" in result || ("state" in result && result.state !== "queued"))) stop();
        return result;
      } catch (e) {
        stop();
        throw e;
      }
    };
    const { delivery, replies, workbench } = i;
    /** Tells `after` of a handoff, by whichever route it went. */
    const handed = async <T>(session: string, what: (result: T | undefined) => HandedOver | undefined, handoff: () => Promise<T>): Promise<T> => {
      let result: T | undefined;
      try {
        result = await handoff();
        return result;
      } finally {
        const went = what(result);
        if (went)
          try {
            after(session, went);
          } catch (error) {
            console.error(`[handoff] not recorded for ${i.id}: ${(error as Error).message}`);
          }
      }
    };
    // Capabilities can rule a connection out before prompting the owner or reserving message quota.
    // Presence of a verifier never grants permission. Recheck at the dispatch boundary.
    const blocked = typeof i.billing?.verify !== "function";
    const blockedNow = () => {
      if (localOnly) {
        try {
          if (this.effective(provider).mode === "subscription") return "Subscription Only blocks local scripted replies. No hosted fallback is available.";
        } catch {
          return unknown;
        }
      }
      return blocked && !this.providerReady(provider, i.billing) ? unknown : undefined;
    };
    const footer = workbench?.footer;
    return {
      ...i,
      ...((blocked || localOnly) &&
        replies && {
          workbench: {
            ...workbench,
            footer(session) {
              const original = footer?.call(workbench, session);
              // The composer owns Stop. Keep it mounted until the active turn
              // ends, while run() continues to check every new dispatch.
              if ((localOnly || i.billing?.ownerLaunch) && session.state === "running" && session.reachable) return original;
              const reason = blockedNow();
              return reason && ((!original && session.reachable) || original?.kind === "composer") ? { kind: "readonly" as const, title: reason } : original;
            },
          },
        }),
      ...(delivery && {
        delivery: {
          ...delivery,
          get nativeBlocked() {
            return delivery.nativeBlocked ?? blockedNow();
          },
          dispatch: (session, message, opts) =>
            // One that ended with an error may have arrived, as the journal takes it as well.
            handed(
              session,
              (result) => (result?.state === "refused" ? undefined : { route: "message", id: message.id }),
              () =>
                run<import("./messaging/integration.ts").DispatchResult>(
                  session,
                  "delivery",
                  (id) => delivery.dispatch(session, message, id ? { ...opts, billingId: id } : opts),
                  (reason) => ({ state: "refused", reason }),
                  opts,
                ),
            ),
        },
      }),
      ...(replies && {
        replies: {
          ...replies,
          send: (session, text, _billingId, ownerCurrent) => {
            // By the ledger's own order: the computer's clock can be set back before the reply is handed over.
            const { written } = this.db.prepare("SELECT coalesce(max(seq), 0) AS written FROM work_events").get() as { written: number };
            return handed(
              session,
              (result) => (result && "id" in result ? { route: "reply", id: result.id, written: Number(written) } : undefined),
              () =>
                run<{ id: string } | { error: string }>(
                  session,
                  "reply",
                  (id) => replies.send(session, text, id, workbench?.desktopOnly ? ownerCurrent : undefined),
                  (error) => ({ error }),
                ),
            );
          },
        },
      }),
    };
  }
}
