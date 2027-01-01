import assert from "node:assert/strict";
import { test } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { openDb } from "../src/db.ts";
import { ledgerSummary, limitSummary, readSpending } from "../src/api-routes/spending.ts";
import { setupProviders } from "../src/api-routes/provider-catalog.ts";
import { figures, measured } from "../web/src/spending.ts";

test("A clean desktop has no ledger or implied zero, and inspecting it creates no account", (t) => {
  const root = mkdtempSync(join(tmpdir(), "empty-spending-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const rows = readSpending(root);
  assert.deepEqual(readdirSync(root), []);
  assert.deepEqual(
    rows.map((r) => r.id),
    setupProviders.map((p) => p.id),
  );
  for (const row of rows) {
    assert.equal(row.limits, null);
    assert.equal(figures(row).total, ["claude-agent", "openai-api"].includes(row.id) ? "No records" : "Setup only");
    assert.equal(figures({ ...row, ledger: "unavailable" }).total, "Ledger unavailable");
  }
  assert.equal(measured(229000), "$0.229");
  assert.equal(measured(1000000), "$1.00");
});

test("An API summary follows provisional costs, cross-month holds and reports, without projecting text or identifiers", (t) => {
  const db = openDb(":memory:");
  t.after(() => db.close());
  const provider = "claude-agent";
  const time = Date.now(),
    month = new Date(time).toISOString().slice(0, 7);
  const add = db.prepare(
    "INSERT INTO billing_tasks(id,provider,integration,source,mode,month,reserved,stop_at,opened,observed,request_metered) VALUES(?,?,'private','api','monitored',?,25,24,?,?,1)",
  );
  add.run("private-task", provider, month, time, time);
  db.prepare("INSERT INTO billing_gateway_prompts(task,scope,tariff,completed,micros) VALUES('private-task','private-scope','private-tariff',?,1000000)").run(
    time,
  );
  add.run("private-hold", provider, "2020-04", time - 10, time - 10);
  db.exec("INSERT INTO billing_gateway_prompts(task,scope,tariff) VALUES('private-hold','private-scope','private-tariff')");
  const read = () => ledgerSummary(db, provider);
  let row = read();
  assert.equal(row.counted, 145);
  assert.equal(row.reserved, 25);
  assert.equal(row.ownerPaused, false);
  db.prepare("INSERT INTO billing_policy SELECT ?,1,settings FROM billing_policy WHERE provider=''").run(provider);
  assert.equal(read().ownerPaused, true);
  assert.equal(ledgerSummary(db, "openai-api").ownerPaused, false);
  db.prepare("DELETE FROM billing_policy WHERE provider=?").run(provider);
  assert.equal(row.blocked, true);
  assert.equal(row.recent[0].held, null);
  assert.equal(row.recent[1].held, 25);
  assert.equal(row.daily.length, 1);
  assert.equal(row.daily[0].micros, 1000000);
  assert.equal(row.reported, null);
  assert.equal(ledgerSummary(db, "openai-api").counted, 0);
  db.exec("UPDATE billing_tasks SET charged=0 WHERE id='private-hold'");
  db.prepare("INSERT INTO billing_gateway_statements VALUES(?, 'private-scope',?,?,0,97,1000000,0,50,3,0)").run(provider, month, time);
  row = read();
  assert.equal(row.counted, 97);
  assert.equal(row.paid, null);
  assert.equal(row.reported, 97);
  assert.equal(row.recent[0].micros, 1000000);
  db.exec(
    "CREATE TABLE chat_reporting_open(scope TEXT);CREATE TABLE chat_funding(scope TEXT,month TEXT,through INTEGER,revision INTEGER,paid INTEGER,included INTEGER,conflict INTEGER)",
  );
  db.prepare("INSERT INTO chat_funding VALUES('private-scope',?,?,0,90,7,0)").run(month, time);
  assert.equal(read().paid, 90);
  assert.equal(read().included, 7);
  db.exec("UPDATE chat_funding SET conflict=1");
  assert.equal(read().paid, null);
  assert.doesNotMatch(JSON.stringify(read()), /private/);
  db.exec("PRAGMA query_only=1");
  assert.equal(read().counted, 97);
});
test("The desktop read exposes saved status and validated limits only, including after key removal", (t) => {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  db.exec(`CREATE TABLE api_limits(provider TEXT, monthly INTEGER,prompt INTEGER,stop INTEGER,revision TEXT);
 CREATE TABLE accounts(provider TEXT,enabled INTEGER,reporting BLOB,inference TEXT);
 INSERT INTO api_limits VALUES('openai-api',500,100,90,'hidden');
 INSERT INTO accounts VALUES('openai-api',0,NULL,'hidden')`);
  const read = () => limitSummary(db, "openai-api");
  assert.deepEqual(read(), { saved: true, monthlyCents: 500, taskCents: 100, stopPercent: 90 });
  db.exec("UPDATE accounts SET enabled=1");
  assert.throws(read);
  db.exec("DELETE FROM accounts");
  assert.equal(read()?.saved, false);
  db.exec("UPDATE api_limits SET stop=100");
  assert.throws(read);
});
