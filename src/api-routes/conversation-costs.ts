// Engine-only reporting for one dedicated account. The provider's aggregate
// is before credits. Funding information is optional, display-only evidence.
import { Billing } from "../billing.ts";
import { requireSync } from "../billing-requests.ts";
import { gatewayScope, type Statement } from "../billing-statements.ts";
import { threshold } from "../billing-types.ts";
import type { Db } from "../db.ts";
import { AuditLog } from "../messaging/audit.ts";
import { writeTransaction } from "../transaction.ts";
import type { Account, Accounts } from "./accounts.ts";
import { claudeReports, costFilter, type CostFilter } from "./claude-costs.ts";
import { compareStatement, defaultTolerance, reconciliationIntervalMs, type Tolerance } from "./pricing.ts";

export interface ConversationReport extends Statement {
  includedCents?: number;
  paidCents?: number;
}

interface Options {
  db: Db;
  store: Pick<Accounts, "current" | "withKey">;
  account: Account;
  current(): boolean;
  read?: () => Promise<readonly ConversationReport[]>;
  workspace?: string;
  filter?: CostFilter;
  readCosts?: Parameters<typeof claudeReports>[3];
  tolerance?: Tolerance;
  grossFloor?: boolean;
  pauseOnConflict?: boolean;
  intervalMs?: number;
}

type Status = "waiting" | "current" | "unavailable" | "deferred";
const period = () => new Date().toISOString().slice(0, 7);

// A reader must stop trusting a contradicted allocation immediately, even
// when another writer prevents us recording the conflict. Share this barrier
// between watchers on the same ledger. Never block gross-cost reconciliation.
type Coverage = readonly [scope: string, month: string, through: number, revision: number];
const conflicts = new WeakMap<Db, Map<string, Coverage>>();
const readers = new WeakMap<Db, Map<string, number>>();

function funding({ includedCents, paidCents, cents }: ConversationReport) {
  const valid = [includedCents, paidCents].every((n) => n === undefined || (Number.isSafeInteger(n) && n >= 0));
  const allocated = (includedCents ?? 0) + (paidCents ?? 0);
  // A gross total alone never establishes who paid it. A malformed split
  // cannot suppress a significant discrepancy or reduce budget consumption.
  if (!valid || allocated > cents) return { includedCents: null, paidCents: null };
  return { includedCents: includedCents ?? null, paidCents: paidCents ?? null };
}

// Keep the same account binding from the first scoped send through later
// reporting sessions, including sessions with a rotated Admin credential.
export function reportScope(db: Db) {
  db.exec("CREATE TABLE IF NOT EXISTS chat_report_scope(scope TEXT PRIMARY KEY, dimensions TEXT NOT NULL) STRICT");
  return {
    dimensions: (provider: string, workspace?: string, filter?: CostFilter) =>
      gatewayScope(provider, JSON.stringify([workspace, filter?.apiKeyId, filter?.model])),
    get: (scope: string) => db.prepare("SELECT dimensions FROM chat_report_scope WHERE scope=?").get(scope)?.dimensions,
  };
}

export function conversationCosts(options: Options) {
  const { db, store, account, current, workspace, readCosts, intervalMs = reconciliationIntervalMs } = options;
  const { provider, id } = account;
  const scope = gatewayScope(provider, id);
  const billing = new Billing(db);
  const tolerance = { ...(options.tolerance ?? defaultTolerance) };
  compareStatement(0, 0, tolerance);
  if (!Number.isInteger(intervalMs) || intervalMs < 1000 || intervalMs > 2_147_483_647) throw Error("Invalid reconciliation interval.");
  let read = options.read;
  const filter = costFilter(options.filter);
  if (workspace !== undefined || readCosts !== undefined || options.filter !== undefined) {
    if (read || !readCosts || provider !== "claude-agent" || !workspace || !/^wrkspc_[A-Za-z0-9]+$/.test(workspace)) throw Error("Invalid reporting scope.");
    read = claudeReports(store, account, workspace, readCosts, filter);
  }

  // Private conversation profile. An account must never switch the set of
  // charges being compared, even across restarts or reporting key rotations.
  const binding = reportScope(db);
  db.exec(`CREATE TABLE IF NOT EXISTS chat_reporting_open(scope TEXT PRIMARY KEY) STRICT;
    CREATE TABLE IF NOT EXISTS chat_funding(scope TEXT,month TEXT,through INTEGER,revision INTEGER,
      included INTEGER,paid INTEGER,conflict INTEGER NOT NULL DEFAULT 0,PRIMARY KEY(scope,month)) STRICT`);
  if (read && account.reporting && store.current(account) && current()) {
    const dimensions = binding.dimensions(provider, workspace, filter);
    db.prepare(`INSERT OR IGNORE INTO chat_report_scope SELECT ?,? WHERE NOT EXISTS
      (SELECT 1 FROM billing_current_statements WHERE scope=?)`).run(scope, dimensions, scope);
    if (binding.get(scope) !== dimensions) throw Error("Reporting scope changed. Use a separate account.");
  } else if (read) throw Error("Reporting unavailable.");

  // The exclusive desktop worker installs its marker before any report read.
  // If the ledger stays locked through shutdown, that marker survives even
  // though the conflict itself could not commit. Recover *all* projects before
  // admitting a prompt, including when this session has no reporting key.
  const active = readers.get(db) ?? new Map<string, number>();
  readers.set(db, active);
  if (options.pauseOnConflict) {
    if (active.size) throw Error("Reporting profile already in use.");
    requireSync(db);
    db.exec(`CREATE TABLE IF NOT EXISTS chat_gross_watch(scope TEXT PRIMARY KEY, since TEXT NOT NULL) STRICT;
      CREATE TABLE IF NOT EXISTS chat_gross_missing(scope TEXT,month TEXT, PRIMARY KEY(scope,month)) STRICT`);
    writeTransaction(db, () => {
      for (const lost of db
        .prepare(`SELECT o.scope,w.since FROM chat_reporting_open o
        LEFT JOIN chat_gross_watch w ON w.scope=o.scope`)
        .all()) {
        const args = [provider, lost.scope, lost.since ?? ""] as const;
        // An interrupted first report has no prior statement to pause. Keep
        // closed-day usage protected until that project has a comparable report.
        const cutoff = provider === "claude-agent" ? new Date().setUTCMinutes(0, 0, 0) : new Date().setUTCHours(0, 0, 0, 0);
        const missing = db
          .prepare(`INSERT OR IGNORE INTO chat_gross_missing
          SELECT DISTINCT g.scope,t.month FROM billing_gateway_prompts g JOIN billing_tasks t ON t.id=g.task
          WHERE t.provider=? AND g.scope=? AND t.month>=? AND g.completed<?
          AND NOT EXISTS (SELECT 1 FROM billing_current_statements s WHERE s.scope=g.scope AND s.month=t.month)`)
          .run(...args, cutoff);
        const affected = db
          .prepare(`SELECT month,through,revision FROM billing_current_statements
          WHERE provider=? AND scope=? AND month>=? AND paused=0`)
          .all(...args);
        for (const row of affected) {
          if (
            db
              .prepare(`UPDATE billing_gateway_statements SET paused=1 WHERE provider=? AND scope=? AND month=? AND through=? AND revision=?`)
              .run(provider, lost.scope, row.month, row.through, row.revision).changes !== 1
          )
            throw Error("Could not protect interrupted reporting.");
        }
        if (affected.length || missing.changes) new AuditLog(db).record({ kind: "system", component: "billing" }, "billing-statement", provider, "interrupted");
        db.prepare("DELETE FROM chat_funding WHERE scope=?").run(lost.scope);
        db.prepare("DELETE FROM chat_reporting_open WHERE scope=?").run(lost.scope);
        db.prepare("DELETE FROM chat_gross_watch WHERE scope=?").run(lost.scope);
      }
      if (read) {
        const now = new Date();
        const since = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 1)).toISOString().slice(0, 7);
        db.prepare("INSERT INTO chat_gross_watch VALUES (?,?)").run(scope, since);
        if (db.prepare("INSERT INTO chat_reporting_open VALUES (?)").run(scope).changes !== 1) throw Error("Reporting unavailable.");
      }
    });
  } else if (!active.has(scope))
    writeTransaction(db, () => {
      if (db.prepare("SELECT 1 FROM chat_reporting_open WHERE scope=?").get(scope)) {
        db.prepare("DELETE FROM chat_funding WHERE scope=?").run(scope);
        if (db.prepare("SELECT 1 FROM chat_funding WHERE scope=?").get(scope)) throw Error("Could not retire stale funding evidence.");
      } else if (read && db.prepare("INSERT INTO chat_reporting_open VALUES (?)").run(scope).changes !== 1) throw Error("Reporting unavailable.");
    });
  if (read) active.set(scope, (active.get(scope) ?? 0) + 1);

  let closed = false;
  let pending: Promise<void> | undefined;
  let timer: NodeJS.Timeout | undefined;
  let status: Status = "waiting";
  let month = period();
  const disputed = conflicts.get(db) ?? new Map<string, Coverage>();
  conflicts.set(db, disputed);
  function flushConflicts() {
    if (!db.isOpen || db.isTransaction) return;
    for (const [key, coverage] of disputed) {
      try {
        const updated = db.prepare("UPDATE chat_funding SET conflict=1 WHERE scope=? AND month=? AND through=? AND revision=?").run(...coverage);
        if (!updated.changes && db.prepare("SELECT 1 FROM chat_funding WHERE scope=? AND month=? AND through=? AND revision=? AND conflict=0").get(...coverage))
          continue;
        disputed.delete(key);
      } catch {
        // Keep masking this exact revision until the writer recovers.
      }
    }
  }

  function authorized() {
    try {
      return !closed && db.isOpen && store.current(account) && current();
    } catch {
      return false;
    }
  }
  function unavailable() {
    if (closed || !db.isOpen || (status === "unavailable" && month === period())) return;
    month = period();
    status = "unavailable";
    try {
      new AuditLog(db).record({ kind: "system", component: "billing" }, "billing-statement", provider, "unavailable");
    } catch {
      // Retry on the next poll. The writer retains interrupted statement barriers.
    }
  }
  async function refresh() {
    if (!read || !account.reporting) return;
    if (!authorized()) return unavailable();
    flushConflicts();
    if (options.pauseOnConflict) billing.statements.flushInterrupted(provider, id, tolerance);
    const reports = await read();
    if (!authorized()) return unavailable();
    const periodNow = period();
    if (month !== periodNow) {
      status = "waiting";
      month = periodNow;
    }
    // A new account can have no billable history yet. Do not log repeated
    // failures while waiting for the first usage to enter an export.
    if (
      reports.length === 0 &&
      !db
        .prepare(`SELECT 1 FROM billing_gateway_prompts g JOIN billing_tasks t ON t.id=g.task
      WHERE t.provider=? AND g.scope=? AND t.month=? LIMIT 1`)
        .get(provider, scope, month)
    ) {
      status = "waiting";
      return;
    }
    let latest: Status | undefined;
    for (const report of reports) {
      // Keep older corrections independent of this month's availability.
      if (report?.provider !== provider || report.account !== id) continue;
      try {
        const result = billing.statements.record(report, tolerance, options.pauseOnConflict ? "pause" : "reject");
        if (report.month !== month) continue;
        if (result === "deferred") {
          latest = "deferred";
          continue;
        }
        const { through, revision = 0 } = report;
        const split = funding(report);
        const args = [scope, month, through, revision, split.includedCents, split.paidCents] as const;
        if (result !== "replay") {
          db.prepare("INSERT OR REPLACE INTO chat_funding(scope,month,through,revision,included,paid) VALUES(?,?,?,?,?,?)").run(...args);
          latest = "current";
        } else {
          // Missing evidence (e.g. crash after the gross commit) and conflicting
          // splits stay unknown until a newer statement supersedes this one.
          const previous = allocation(month, through, revision);
          if (previous && (previous.included !== split.includedCents || previous.paid !== split.paidCents)) {
            const coverage = [scope, month, through, revision] as const;
            disputed.set(JSON.stringify(coverage), coverage);
            flushConflicts();
            latest = "unavailable";
          } else latest = previous ? "current" : "unavailable";
        }
      } catch {
        if (report.month === month) latest = "unavailable";
      }
    }
    if (!latest || latest === "unavailable") unavailable();
    else status = latest;
  }

  // Scheduled and on-demand reads share one in-flight operation. No database
  // transaction spans a read. Stopping or revoking the lease discards late results.
  function poll(): Promise<void> {
    if (pending) return pending;
    if (closed || !db.isOpen || !read || !account.reporting) return Promise.resolve();
    clearTimeout(timer);
    pending = refresh()
      .catch(unavailable)
      .finally(() => {
        pending = undefined;
        if (!closed && db.isOpen) timer = setTimeout(poll, intervalMs).unref();
      });
    return pending;
  }

  function allocation(month: string, through: number, revision: number) {
    if (disputed.has(JSON.stringify([scope, month, through, revision]))) return;
    return db
      .prepare("SELECT included,paid FROM chat_funding WHERE scope=? AND month=? AND through=? AND revision=? AND conflict=0")
      .get(scope, month, through, revision);
  }
  function view() {
    const state = billing.view([{ id: provider }]);
    const row = state.providers[0];
    const rule = row.override ?? state.rule;
    const ownerPaused = rule.mode !== "monitored" || rule.sources.length !== 1 || rule.sources[0] !== "api";
    const stopCents = threshold(rule.monthlyCents, rule.stopPercent);
    // Spending protection covers all accounts for this provider, including
    // outstanding reservations. Statements only change the ledger adjustment.
    // Rounded reports cannot establish that fractional usage was free. Apply
    // the floor across projects and key changes, but keep estimates scoped.
    const floor = options.grossFloor ? Math.ceil((row.gateway?.estimatedMicros ?? 0) / 10000) : 0;
    const budgetCents = row.charged + Math.max(floor, row.gateway?.budgetCents ?? 0);
    const missing =
      options.pauseOnConflict &&
      !!db
        .prepare(`SELECT 1 FROM chat_gross_missing m
      WHERE NOT EXISTS (SELECT 1 FROM billing_current_statements s WHERE s.provider=? AND s.scope=m.scope AND s.month=m.month)`)
        .get(provider);
    const exhausted = budgetCents + row.reserved >= stopCents || rule.taskCents === 0;
    const costs = db
      .prepare(`SELECT COALESCE(SUM(g.micros),0) AS micros
      FROM billing_gateway_prompts g JOIN billing_tasks t ON t.id=g.task
      WHERE t.provider=? AND g.scope=? AND t.month=? AND g.completed IS NOT NULL`)
      .get(provider, scope, state.month)!;
    // A complete tool call may already be metered while its parent prompt
    // waits for a decision. Display it once, without reducing the reservation.
    const pending =
      provider === "claude-agent"
        ? db
            .prepare(`SELECT SUM(u.micros) AS amount FROM billing_gateway_usage u
      JOIN billing_tasks t ON t.id=u.task JOIN billing_gateway_prompts g ON g.task=u.task
      JOIN billing_request_holds h ON h.task=u.task AND h.attempt=u.attempt
      WHERE t.provider=? AND g.scope=? AND t.month=? AND g.completed IS NULL AND g.disputed=0 AND h.state='reported'`)
            .get(provider, scope, state.month)
        : undefined;
    const statement = db
      .prepare("SELECT reported,through,revision FROM billing_current_statements WHERE provider=? AND scope=? AND month=?")
      .get(provider, scope, state.month);
    const reportedCents = statement ? Number(statement.reported) : null;
    const evidence = statement && allocation(state.month, Number(statement.through), Number(statement.revision));
    const includedCents = evidence?.included == null ? null : Number(evidence.included);
    const paidCents = evidence?.paid == null ? null : Number(evidence.paid);
    return {
      estimatedMicros: Number(costs.micros) + Number(pending?.amount ?? 0),
      reportedCents,
      includedCents,
      paidCents,
      unknownCents: reportedCents === null ? null : reportedCents - (includedCents ?? 0) - (paidCents ?? 0),
      through: statement ? Number(statement.through) : null,
      reportStatus: state.month !== month ? ("waiting" as Status) : status === "current" && !evidence ? ("unavailable" as Status) : status,
      budgetCents,
      reservedCents: row.reserved,
      stopCents,
      ownerPaused,
      discrepancy: !!row.gateway?.paused || !!missing,
      exhausted,
      blocked: ownerPaused || exhausted || row.blocked || !!missing || !!row.pending || !authorized(),
    };
  }

  void poll();
  return {
    poll,
    view,
    close() {
      if (closed) return;
      closed = true;
      clearTimeout(timer);
      flushConflicts();
      if (!read) return;
      const left = active.get(scope)! - 1;
      if (left) {
        active.set(scope, left);
        return;
      }
      active.delete(scope);
      if (!db.isOpen || db.isTransaction || Array.from(disputed.values()).some(([account]) => account === scope)) return;
      try {
        if (options.pauseOnConflict) {
          if (!billing.statements.flushInterrupted(provider, id, tolerance)) return;
          requireSync(db);
          writeTransaction(db, () => {
            db.prepare("DELETE FROM chat_gross_watch WHERE scope=?").run(scope);
            db.prepare("DELETE FROM chat_reporting_open WHERE scope=?").run(scope);
          });
        } else db.prepare("DELETE FROM chat_reporting_open WHERE scope=?").run(scope);
      } catch {
        // A failed close keeps the marker for conservative restart recovery.
      }
    },
  };
}

export type ConversationCostsView = ReturnType<ReturnType<typeof conversationCosts>["view"]>;
