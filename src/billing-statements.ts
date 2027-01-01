// An adapter supplies cumulative monthly statements for one dedicated billing account.
// No credential or statement enters through the workbench.
import { createHash } from "node:crypto";
import { compareStatement, defaultTolerance, microsPerCent, reconciliationIntervalMs, type Tolerance } from "./api-routes/pricing.ts";
import { disputePending, requireSync } from "./billing-requests.ts";
import type { Db } from "./db.ts";
import { AuditLog } from "./messaging/audit.ts";
import { writeTransaction } from "./transaction.ts";

const system = { kind: "system", component: "billing" } as const;
export function gatewayScope(provider: string, account: string) {
  if (![provider, account].every((s) => typeof s === "string" && s.trim() && s.length <= 4096)) throw Error("Missing billing scope.");
  return createHash("sha256")
    .update(JSON.stringify([provider, account]))
    .digest("hex");
}
export interface Statement {
  provider: string;
  account: string;
  month: string;
  through: number; // inclusive provider coverage cutoff in UTC milliseconds
  revision?: number; // explicit provider correction to an already closed interval
  currency: "USD";
  cents: number;
}
const period = (at: number) => new Date(at).toISOString().slice(0, 7);

// A comparable statement which could not commit must not leave gateways using
// the old spend until the next poll. A successful retry or later coverage clears it.
interface PendingStatement {
  provider: string;
  through: number;
  revision: number;
  cents: number;
}
const interrupted = new WeakMap<Db, Map<string, PendingStatement>>();

export function gatewayBalance(db: Db, provider: string, month: string) {
  const waiting = disputePending(db, provider) || Array.from(interrupted.get(db)?.values() ?? []).some((s) => s.provider === provider);
  const costs = db
    .prepare(`SELECT COUNT(*) AS prompts, COALESCE(SUM(g.micros) FILTER(WHERE t.month=?),0) AS micros,
    MAX(g.disputed) AS disputed FROM billing_gateway_prompts g JOIN billing_tasks t ON t.id=g.task
    WHERE t.provider=? AND (t.month=? OR g.disputed=1)`)
    .get(month, provider, month)!;
  if (!costs.prompts && !waiting) {
    if (!db.prepare("SELECT 1 FROM billing_current_statements WHERE provider=? AND paused=1").get(provider)) return;
  }
  // Each statement replaces the previous total for that account and month. Keep uncovered
  // prompts at their metered cost plus a temporary 20% buffer. A discrepancy in a prior month still blocks the provider.
  const statements = db.prepare("SELECT * FROM billing_current_statements WHERE provider=? AND (month=? OR paused=1)").all(provider, month);
  let providerCents: number | null = null;
  let adjustmentMicros = 0;
  let uncoveredMicros = Number(costs.micros);
  let paused = !!costs.disputed || waiting;
  for (const s of statements) {
    if (s.paused) paused = true;
    if (s.month !== month) continue;
    providerCents = (providerCents ?? 0) + Number(s.reported);
    // An aggregate correction can replace estimates, never erase a definitive prompt charge.
    const delta = Math.max(Number(s.reported), Number(s.confirmed)) * microsPerCent - Number(s.estimated_micros);
    // Keep the hold on a disputed downward correction. Confirmed task charges
    // already count separately and were never part of the provisional total.
    if (s.paused && delta < 0) continue;
    uncoveredMicros -= Number(s.estimated_micros) - Number(s.confirmed) * microsPerCent;
    // If both totals round to zero the cent-resolution report cannot resolve
    // a fractional cost. Keep those micros unbuffered until the next report.
    if (s.reported === 0 && Number(s.estimated_micros) < microsPerCent / 2) continue;
    adjustmentMicros += delta;
  }
  const estimatedMicros = Number(costs.micros);
  // One fifth of the uncovered total. Round only the aggregate, never each
  // prompt. Statement comparison and historical estimates stay unpadded.
  const bufferMicros = Math.ceil(uncoveredMicros / 5);
  const budgetCents = Math.ceil((estimatedMicros + adjustmentMicros + bufferMicros) / microsPerCent);
  return { estimatedMicros, providerCents, adjustmentMicros, budgetCents, paused };
}

export class BillingStatements {
  private readonly db: Db;
  constructor(db: Db) {
    this.db = db;
  }

  // The exclusive reader may be closing, or the provider may no longer
  // return the conflicting total. Retry the evidence we actually received.
  flushInterrupted(provider: string, account: string, policy: Tolerance) {
    const scope = gatewayScope(provider, account);
    const pending = interrupted.get(this.db);
    if (!pending) return true;
    for (const [key, value] of Array.from(pending)) {
      if (value.provider !== provider || !key.startsWith(scope)) continue;
      try {
        this.record({ ...value, account, month: period(value.through), currency: "USD" }, policy, "pause");
      } catch {
        // Even a durably paused contradiction is rejected as a statement.
        // Only the committed writer removes the retry barrier.
      }
    }
    return !Array.from(pending.keys()).some((key) => key.startsWith(scope));
  }

  record(statement: Statement, policy: Tolerance = defaultTolerance, onConflict: "reject" | "pause" = "reject") {
    const { provider, account, month, through, currency, cents, revision = 0 } = statement;
    const scope = gatewayScope(provider, account);
    if (
      currency !== "USD" ||
      !Number.isSafeInteger(through) ||
      through < 0 ||
      through >= Date.now() ||
      period(through) !== month ||
      !Number.isSafeInteger(revision) ||
      revision < 0 ||
      !Number.isSafeInteger(cents * microsPerCent)
    )
      throw Error("Invalid provider coverage.");
    compareStatement(0, cents, policy);
    const db = this.db;
    const key = scope + month;
    const pending = interrupted.get(db) ?? new Map<string, PendingStatement>();
    interrupted.set(db, pending);
    const prior = pending.get(key);
    if (
      prior &&
      (through < prior.through || (through === prior.through && (revision < prior.revision || (revision === prior.revision && cents !== prior.cents))))
    )
      throw Error("Older than or inconsistent with interrupted statement.");
    // Reject known replays before installing a retry barrier. There is one writer
    // and no yield between this read and BEGIN IMMEDIATE.
    const previous = db
      .prepare("SELECT through,revision,reported,paused FROM billing_current_statements WHERE provider=? AND scope=? AND month=?")
      .get(provider, scope, month);
    if (previous && (through < Number(previous.through) || (through === previous.through && revision <= Number(previous.revision)))) {
      if (through === previous.through && previous.revision === revision && previous.reported === cents) return "replay";
      // Some sources publish no revision. A different total for exactly
      // the same interval cannot silently replace the last accepted amount.
      // Only later coverage or a trusted correction can supersede this pause.
      if (onConflict === "pause" && through === previous.through && previous.revision === revision && !previous.paused) {
        pending.set(key, { provider, through, revision, cents });
        requireSync(db);
        writeTransaction(db, () => {
          const changed = db
            .prepare(`UPDATE billing_gateway_statements SET paused=1
            WHERE provider=? AND scope=? AND month=? AND through=? AND revision=? AND paused=0`)
            .run(provider, scope, month, through, revision);
          if (changed.changes !== 1) throw Error("Could not pause conflicting statement.");
          new AuditLog(db).record(
            system,
            "billing-statement",
            provider,
            "conflict",
            JSON.stringify({ month, through, revision, previousCents: previous.reported, conflictingCents: cents }),
          );
        });
        pending.delete(key);
      }
      throw Error("Stale or conflicting provider statement.");
    }
    const row = db
      .prepare(`SELECT COUNT(*) AS prompts, COUNT(*) FILTER(WHERE g.disputed OR
          (g.completed IS NULL AND t.charged IS NULL) OR g.completed>? OR (t.charged IS NOT NULL AND t.observed>?)) AS incomplete,
          COALESCE(SUM(t.charged),0) AS confirmed, COALESCE(SUM(g.micros),0) AS total
        FROM billing_gateway_prompts g JOIN billing_tasks t ON t.id=g.task
        WHERE t.provider=? AND g.scope=? AND t.month=? AND t.opened<=?`)
      .get(through, through, provider, scope, month, through)!;
    // Never interpret a missing receipt, a prompt straddling the cutoff or another account as zero.
    if (!row.prompts || row.incomplete) return "deferred";
    // A deferred period must neither create a pause nor erase a prior
    // comparable statement that still needs to commit.
    pending.set(key, { provider, through, revision, cents });
    requireSync(db);
    const outcome = writeTransaction(db, () => {
      const confirmed = Number(row.confirmed);
      const micros = Number(row.total) + confirmed * microsPerCent;
      const { difference, tolerance, paused } = compareStatement(Math.round(micros / microsPerCent), cents, policy);
      db.prepare(`INSERT INTO billing_gateway_statements(provider,scope,month,through,revision,reported,estimated_micros,confirmed,tolerance,difference,paused)
        VALUES (?,?,?,?,?,?,?,?,?,?,?)`).run(provider, scope, month, through, revision, cents, micros, confirmed, tolerance, difference, Number(paused));
      const result = paused ? "paused" : difference ? "adjusted" : "matched";
      new AuditLog(db).record(
        system,
        "billing-statement",
        provider,
        result,
        JSON.stringify({ month, through, revision, reportedCents: cents, estimatedMicros: micros, difference, tolerance }),
      );
      return result;
    });
    pending.delete(key);
    return outcome;
  }

  // One poll at a time, with no database lock held during the read. The source may
  // include corrections for previous months. A failed read never clears an alert.
  schedule(read: () => Promise<readonly Statement[]>, options: { intervalMs?: number; tolerance?: Tolerance } = {}) {
    const { intervalMs = reconciliationIntervalMs, tolerance = defaultTolerance } = options;
    if (!Number.isInteger(intervalMs) || intervalMs < 1000 || intervalMs > 2_147_483_647) throw Error("Invalid reconciliation interval.");
    const policy = { ...tolerance };
    compareStatement(0, 0, policy);
    let stopped = false;
    let timer: NodeJS.Timeout | undefined;
    const unavailable = () => {
      if (stopped || !this.db.isOpen) return;
      try {
        new AuditLog(this.db).record(system, "billing-statement", null, "unavailable");
      } catch {
        /* retry next poll */
      }
    };
    const poll = async () => {
      try {
        const reports = await read();
        if (stopped || !this.db.isOpen) return;
        // One invalid interval cannot prevent another account or a correction from being checked.
        for (const report of reports) {
          try {
            this.record(report, policy);
          } catch {
            unavailable();
          }
        }
      } catch {
        unavailable();
      } finally {
        if (!stopped && this.db.isOpen) timer = setTimeout(poll, intervalMs).unref();
      }
    };
    void poll();
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  }
}
