import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { mkdtempSync, rmSync } from "node:fs";
import { openDb, type Db } from "../src/db.ts";
import { reconcile } from "../src/deployment/reconcile.ts";
import { MIGRATIONS, SCHEMA_VERSION } from "../src/migrations.ts";
import { upgradeBillingPilot } from "../src/billing-pilot.ts";

const base = MIGRATIONS.filter((m) => m.version <= 50);
const legacy = [...base, { ...MIGRATIONS.find((m) => m.version === 54)!, version: 51 }];
const schema = (db: Db) => db.prepare("SELECT type,name,tbl_name,sql FROM sqlite_schema WHERE name NOT GLOB 'sqlite_*' ORDER BY type,name").all();
const fileFor = (t: TestContext) => {
  const dir = mkdtempSync(join(tmpdir(), "pilot-upgrade-"));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));
  return join(dir, "trial.sqlite");
};
function fixture(file: string) {
  const db = openDb(file, legacy);
  db.exec(`
    INSERT INTO billing_policy SELECT 'fixture',7,settings FROM billing_policy WHERE provider='';
    INSERT INTO billing_tasks(id,provider,integration,source,month,mode,reserved,stop_at,opened,observed,request_metered,stopping,estimate)
    VALUES ('one','fixture','fixture','api','2026-01','monitored',4,3,1,1,1,1,0),
           ('two','fixture','fixture','api','2026-01','monitored',4,3,2,2,1,1,1);
    INSERT INTO billing_request_holds VALUES ('one','a','a',3,1,'unresolved',NULL,NULL,NULL),
                                            ('two','b','b',3,2,'reported','demo','demo',1);
    INSERT INTO billing_gateway_prompts(task,scope,tariff) VALUES ('one','test','demo'),('two','test','demo');
    INSERT INTO billing_gateway_usage VALUES ('two','b',10,10,180);
    INSERT INTO billing_gateway_statements VALUES ('fixture','test','2026-01',3,1,180,180,1,0,0,0),
                                                 ('fixture','test','2026-01',3,2,200,180,1,0,20,1);
  `);
  return db;
}
const records = (db: Db) =>
  [
    "billing_policy",
    "billing_tasks",
    "billing_request_holds",
    "billing_gateway_prompts",
    "billing_gateway_usage",
    "billing_gateway_statements",
    "billing_current_statements",
  ].map((name) => db.prepare("SELECT * FROM " + name + " ORDER BY 1,2").all());

const version = (db: Db) => db.prepare("PRAGMA user_version").get()?.user_version;
test("exact pilot 51 upgrades once on reopen, preserving statements, unresolved holds and measurements", (t) => {
  const file = fileFor(t);
  const db = fixture(file);
  db.exec("CREATE TABLE preview_owner(provider TEXT PRIMARY KEY) STRICT; INSERT INTO preview_owner VALUES ('example')");
  const before = records(db);
  db.close();
  const fresh = openDb(":memory:");
  fresh.exec("CREATE TABLE preview_owner(provider TEXT PRIMARY KEY) STRICT");
  for (let i = 0; i < 2; i++) {
    const upgraded = openDb(file);
    assert.deepEqual(records(upgraded), before);
    assert.equal(upgraded.prepare("SELECT provider FROM preview_owner").get()?.provider, "example");
    assert.deepEqual(schema(upgraded), schema(fresh));
    assert.equal(version(upgraded), version(fresh));
    upgraded.close();
  }
  fresh.close();
});
test("the exact pre-coordination billing 53 gains Team coordination without recreating its gateway tables", (t) => {
  const file = fileFor(t);
  const old = openDb(file, [...MIGRATIONS.filter((m) => m.version <= 52), { ...legacy.at(-1)!, version: 53 }]);
  old.exec("CREATE TABLE preview_owner(provider TEXT PRIMARY KEY) STRICT; INSERT INTO preview_owner VALUES ('preview')");
  old.close();
  const upgraded = openDb(file);
  try {
    // The conversion ends at 54, and the migrations after it follow as for any ledger.
    assert.equal(version(upgraded), SCHEMA_VERSION);
    assert.equal(upgraded.prepare("SELECT provider FROM preview_owner").get()?.provider, "preview");
    assert.ok(upgraded.prepare("SELECT 1 FROM sqlite_schema WHERE name='team_coordination'").get());
  } finally {
    upgraded.close();
  }
});

test("restoration keeps current gateway statements, holds and usage with their tasks", (t) => {
  const now = fileFor(t);
  const back = fileFor(t);
  fixture(now).close();
  const current = openDb(now);
  const expected = records(current).slice(1);
  current.close();
  const earlier = openDb(back);
  earlier.exec("INSERT INTO billing_policy SELECT 'fixture',7,settings FROM billing_policy WHERE provider=''");
  earlier.close();
  reconcile(back, now);
  const restored = openDb(back);
  try {
    assert.deepEqual(records(restored).slice(1), expected);
    assert.deepEqual(restored.prepare("PRAGMA foreign_key_check").all(), []);
  } finally {
    restored.close();
  }
});

test("interrupted pilot conversion rolls back even after applying all migrations", () => {
  const db = fixture(":memory:");
  const before = schema(db);
  const exec = db.exec.bind(db);
  db.exec = (sql) => {
    if (sql.includes("user_version=54")) throw Error("interrupted");
    return exec(sql);
  };
  const upgrade = () => upgradeBillingPilot(db, () => openDb(":memory:", base));
  assert.throws(upgrade, /interrupted/);
  assert.deepEqual(schema(db), before);
  assert.equal(version(db), 51);
  db.exec = exec;
  upgrade();
  assert.equal(version(db), 54);
  db.close();
});
test("nonmatching and damaged pilots remain untouched", (t) => {
  for (const sql of [
    "DROP INDEX billing_gateway_scope",
    "ALTER TABLE billing_gateway_usage ADD COLUMN extra INTEGER",
    "CREATE TABLE desktop_only_agents(x)",
    "CREATE TABLE chat_sessions(x)",
    "PRAGMA foreign_keys=OFF; UPDATE billing_gateway_usage SET attempt='lost'",
  ]) {
    const file = fileFor(t),
      db = fixture(file);
    db.exec(sql);
    const before = schema(db),
      data = records(db);
    db.close();
    assert.throws(() => openDb(file), /team_autonomy|integrity/);
    const after = new DatabaseSync(file, { readOnly: true });
    assert.equal(version(after), 51);
    assert.deepEqual(schema(after), before);
    assert.deepEqual(records(after), data);
    after.close();
  }
});
