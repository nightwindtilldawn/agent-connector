// Read-only desktop projection. No vault secrets, account identifiers, session
// identifiers, prompts, provider strings from disk, or write-capable revisions.
import { lstatSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Billing } from "../billing.ts";
import { readTransaction } from "../transaction.ts";
import { accountFile } from "./account-protection.ts";
import { setupProviders, validLimits, type Spending, type SetupProvider } from "./provider-catalog.ts";

function amount(n: unknown) {
  if (typeof n !== "number" || !Number.isSafeInteger(n) || n < 0) throw Error("Invalid amount");
  return n;
}
export function ledgerSummary(db: DatabaseSync, provider: SetupProvider) {
  return readTransaction(db, () => {
    const {
      month,
      providers: [row],
    } = new Billing(db).view([{ id: provider }]);
    const since = Date.parse(month + "-01T00:00Z") - 30 * 86400000;
    const daily = db
      .prepare(`SELECT date(t.opened/1000,'unixepoch') day, SUM(g.micros) cost
      FROM billing_tasks t JOIN billing_gateway_prompts g ON g.task=t.id
      WHERE t.provider=? AND t.opened>=? AND g.completed IS NOT NULL GROUP BY day ORDER BY day DESC LIMIT 31`)
      .all(provider, since)
      .map((r) => ({ day: new Date(String(r.day)).toISOString().slice(0, 10), micros: amount(r.cost) }));
    const recent = db
      .prepare(`SELECT t.opened,t.charged,t.reserved,t.estimate,g.completed,g.micros,g.disputed,
      (SELECT SUM(input) FROM billing_gateway_usage WHERE task=t.id) inputs,
      (SELECT SUM(output) FROM billing_gateway_usage WHERE task=t.id) outputs
      FROM billing_tasks t JOIN billing_gateway_prompts g ON g.task=t.id
      WHERE t.provider=? ORDER BY t.opened DESC,t.rowid DESC LIMIT 30`)
      .all(provider)
      .map((r) => ({
        at: amount(r.opened),
        disputed: !!r.disputed,
        held: r.completed === null && r.charged === null ? Math.max(amount(r.reserved), amount(r.estimate)) : null,
        confirmed: r.completed === null && r.charged !== null ? amount(r.charged) : null,
        micros: r.micros === null ? null : amount(r.micros),
        input: r.inputs === null ? null : amount(r.inputs),
        output: r.outputs === null ? null : amount(r.outputs),
      }));
    const table = (name: string) => !!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(name);
    const needsReview = !!(
      table("chat_gross_missing") &&
      db
        .prepare(`SELECT 1 FROM chat_gross_missing m WHERE NOT EXISTS
      (SELECT 1 FROM billing_current_statements s WHERE s.provider=? AND s.scope=m.scope AND s.month=m.month)`)
        .get(provider)
    );
    const reported = row.gateway?.providerCents ?? null;
    // Show only a complete, undisputed allocation matching the current reports.
    const split =
      reported !== null &&
      !row.blocked &&
      !needsReview &&
      table("chat_funding") &&
      table("chat_reporting_open") &&
      !db.prepare("SELECT 1 FROM chat_reporting_open").get()
        ? db
            .prepare(`SELECT CASE WHEN count(*)=count(f.paid) THEN sum(f.paid) END paid,
          CASE WHEN count(*)=count(f.included) THEN sum(f.included) END included
        FROM billing_current_statements s LEFT JOIN chat_funding f ON f.scope=s.scope AND f.month=s.month
          AND f.through=s.through AND f.revision=s.revision AND f.conflict=0
        WHERE s.provider=? AND s.month=?`)
            .get(provider, month)
        : null;
    return {
      month,
      daily,
      recent,
      ownerPaused: !!row.override && row.override.mode !== "monitored",
      blocked: row.blocked || needsReview,
      confirmed: amount(row.charged),
      estimated: amount(row.gateway?.estimatedMicros ?? 0),
      reserved: amount(row.reserved),
      counted: amount(row.charged + (row.gateway?.budgetCents ?? 0) + row.reserved),
      reported: reported === null ? null : amount(reported),
      paid: split?.paid == null ? null : amount(split.paid),
      included: split?.included == null ? null : amount(split.included),
    };
  });
}
export function limitSummary(db: DatabaseSync, provider: SetupProvider) {
  const row = db
    .prepare(`SELECT monthly,prompt,stop,count(a.provider) saved,sum(a.enabled) enabled,count(a.reporting) reporting
    FROM api_limits l LEFT JOIN accounts a ON a.provider=l.provider WHERE l.provider=? GROUP BY l.provider`)
    .get(provider);
  if (!row) return null;
  const limits = { monthlyCents: amount(row.monthly), taskCents: amount(row.prompt), stopPercent: amount(row.stop) };
  if (!validLimits(limits) || amount(row.saved) > 1 || row.enabled || row.reporting) throw Error("Setup unavailable");
  return { ...limits, saved: !!row.saved };
}

function inspect<T>(root: string, name: string, read: (db: DatabaseSync) => T) {
  try {
    const file = join(root, "api-accounts", name);
    if (!lstatSync(file, { throwIfNoEntry: false })) return null;
    accountFile(root); // same directory, ACL and reparse checks as the private editor
    for (const suffix of ["", "-wal", "-shm", "-journal"]) {
      const entry = lstatSync(file + suffix, { throwIfNoEntry: false });
      if (entry && (!entry.isFile() || entry.nlink !== 1)) throw Error();
    }
    const db = new DatabaseSync(file, { readOnly: true });
    try {
      return read(db);
    } finally {
      db.close();
    }
  } catch {
    return "unavailable" as const;
  }
}
export function readSpending(root: string): Spending[] {
  const setup = inspect(join(root, "AgentConnector-API-Setup"), "accounts.sqlite", (db) =>
    readTransaction(db, () => setupProviders.map((p) => limitSummary(db, p.id))),
  );
  return setupProviders.map(({ id }, i) => {
    const limits = setup === "unavailable" ? setup : (setup?.[i] ?? null);
    const ledger =
      id === "openai-api"
        ? inspect(join(root, "AgentConnector-GPT-Supervised"), "accounts.sqlite", (db) => ledgerSummary(db, id))
        : id === "claude-agent"
          ? inspect(join(root, "AgentConnector-Claude-Trial"), "trial.sqlite", (db) => ledgerSummary(db, id))
          : undefined;
    return { id, limits, ledger };
  });
}
