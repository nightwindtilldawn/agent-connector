// Only the normal opener can convert the pilot. Read-only diagnostics still
// refuse an unconverted pilot. No account, prompt or hold is reconstructed.
import type { Db } from "./db.ts";
import { MIGRATIONS } from "./migrations.ts";
import { writeTransaction } from "./transaction.ts";

// Frozen companion schemas in pilot conversation profiles. Their presence is
// optional. Compare the stored definitions without executing any ledger SQL.
const companions = `
CREATE TABLE IF NOT EXISTS chat_sessions(id TEXT PRIMARY KEY,account TEXT NOT NULL,title TEXT NOT NULL) STRICT;
      CREATE TABLE IF NOT EXISTS chat_models(session TEXT PRIMARY KEY REFERENCES chat_sessions(id),model TEXT NOT NULL) STRICT;
      CREATE TABLE IF NOT EXISTS chat_breakdown(task TEXT PRIMARY KEY REFERENCES billing_tasks(id),cached INTEGER NOT NULL,reasoning INTEGER NOT NULL) STRICT;
      CREATE TABLE IF NOT EXISTS chat_selected(account TEXT PRIMARY KEY,id TEXT NOT NULL REFERENCES chat_sessions(id)) STRICT;
      CREATE TABLE IF NOT EXISTS chat_turns(id TEXT PRIMARY KEY,session TEXT NOT NULL REFERENCES chat_sessions(id),prompt TEXT NOT NULL,
        text TEXT NOT NULL,status TEXT NOT NULL,task TEXT UNIQUE REFERENCES billing_tasks(id),limited INTEGER NOT NULL DEFAULT 0,notice TEXT) STRICT;
      CREATE INDEX IF NOT EXISTS chat_session ON chat_turns(session);
      UPDATE chat_turns SET status='failed',notice='Interrupted before completion. No request was retried. Check the budget for pending usage.'
      WHERE status IN ('running','approval');
    ;
CREATE TABLE IF NOT EXISTS preview_owner(provider TEXT PRIMARY KEY) STRICT;
CREATE TABLE IF NOT EXISTS gpt_profile(provider TEXT,account TEXT,rehearsal INTEGER NOT NULL,PRIMARY KEY(provider,account)) STRICT;
CREATE TABLE IF NOT EXISTS chat_report_scope(scope TEXT PRIMARY KEY, dimensions TEXT NOT NULL) STRICT;
CREATE TABLE IF NOT EXISTS chat_reporting_open(scope TEXT PRIMARY KEY) STRICT;
    CREATE TABLE IF NOT EXISTS chat_funding(scope TEXT,month TEXT,through INTEGER,revision INTEGER,
      included INTEGER,paid INTEGER,conflict INTEGER NOT NULL DEFAULT 0,PRIMARY KEY(scope,month)) STRICT;
CREATE TABLE IF NOT EXISTS chat_gross_watch(scope TEXT PRIMARY KEY, since TEXT NOT NULL) STRICT;
      CREATE TABLE IF NOT EXISTS chat_gross_missing(scope TEXT,month TEXT, PRIMARY KEY(scope,month)) STRICT;
CREATE TABLE IF NOT EXISTS simulated_invoice(id TEXT PRIMARY KEY,provider TEXT NOT NULL,at INTEGER NOT NULL,nanos INTEGER NOT NULL) STRICT
`;
const schema = (db: Db) => db.prepare("SELECT type,name,tbl_name,sql FROM sqlite_schema WHERE name NOT GLOB 'sqlite_*' ORDER BY type,name").all();
function matches(db: Db, reference: Db) {
  const actual = schema(db);
  const core = schema(reference);
  const names = new Set(actual.map((row) => row.name));
  reference.exec("SAVEPOINT expected");
  try {
    reference.exec(companions);
    const required = new Set(core.map((row) => row.name));
    const expected = schema(reference).filter((row) => required.has(row.name) || names.has(row.name));
    return JSON.stringify(actual) === JSON.stringify(expected);
  } finally {
    reference.exec("ROLLBACK TO expected; RELEASE expected");
  }
}
function verify(db: Db) {
  const integrity = db.prepare("PRAGMA integrity_check").all();
  if (integrity.length !== 1 || integrity[0].integrity_check !== "ok" || db.prepare("PRAGMA foreign_key_check").get())
    throw Error("Billing trial ledger failed its integrity check.");
}
const version = (db: Db) => Number(db.prepare("PRAGMA user_version").get()?.user_version);

export function upgradeBillingPilot(db: Db, baseline: () => Db) {
  const prior = version(db);
  if (
    (prior !== 51 && prior !== 53) ||
    db.prepare("SELECT 1 FROM sqlite_schema WHERE name=?").get(prior === 51 ? "team_autonomy" : "team_coordination") ||
    !db.prepare("SELECT 1 FROM sqlite_schema WHERE name='billing_gateway_prompts'").get()
  )
    return;
  const ref = baseline();
  try {
    // The later pilot already included Team and Development, but used 53 for billing.
    if (prior === 53) for (const n of [51, 52]) MIGRATIONS.find((m) => m.version === n)!.up(ref);
    MIGRATIONS.find((m) => m.version === 54)!.up(ref);
    if (!matches(db, ref)) return; // existing foreign-version refusal, before any write
    db.exec("PRAGMA synchronous=FULL; PRAGMA recursive_triggers=ON");
    writeTransaction(db, () => {
      if (version(db) !== prior || !matches(db, ref)) throw Error("Billing trial ledger changed during upgrade.");
      verify(db);
      for (const n of prior === 51 ? [51, 52, 53] : [53]) {
        const migration = MIGRATIONS.find((m) => m.version === n)!;
        migration.up(ref);
        migration.up(db);
      }
      if (!matches(db, ref)) throw Error("Unexpected billing upgrade result.");
      verify(db);
      db.exec("PRAGMA user_version=54");
    });
  } finally {
    ref.close();
  }
}
