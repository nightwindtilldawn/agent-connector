// Upgrading a ledger to the version that lets a worker grant be compared again after a restart. The version is read
// from the list of migrations, not written here: it is renumbered when this lands. In-memory ledgers only.
import assert from "node:assert/strict";
import { test } from "node:test";
import { type Db, openDb } from "../src/db.ts";
import { MIGRATIONS, migrate } from "../src/migrations.ts";

const RECOVERY = MIGRATIONS.find((m) => /worker grant's choices are compared with after a restart/.test(m.description))!.version;
const before = MIGRATIONS.filter((m) => m.version < RECOVERY);
const version = (db: Db) => Number((db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version);
const about = (db: Db) =>
  db.prepare("SELECT type, name, sql FROM sqlite_schema WHERE tbl_name IN ('team_worker_grants', 'team_worker_requests') ORDER BY type, name").all();

test("a ledger from before a grant wrote down what to compare with is upgraded: its grants have nothing written, and storage holds a choice that ran another model", () => {
  const db = openDb(":memory:", before);
  assert.ok(version(db) < RECOVERY);
  db.prepare(`INSERT INTO team_worker_grants(id,run,task,revision,leader,binding,reuse,choices,simultaneous,total,created,expires)
    VALUES ('g','r','t',1,'d','b','[]','[{"id":"sample","model":"permitted"}]',1,2,1,2)`).run();
  const request =
    db.prepare(`INSERT INTO team_worker_requests(id,caller,request,transport,payload,run,task,revision,leader,permission,action,state,created,updated)
    VALUES (?,'sample:leader',?,?,?,'r','t',1,'d','g','create','reserved',1,1)`);
  request.run("held", "one", "one", JSON.stringify({ provider: "sample", model: "permitted" }));
  request.run("free", "two", "two", JSON.stringify({ provider: "sample", model: "second" }));

  assert.ok(migrate(db).includes(RECOVERY));
  // Nothing is made up for a grant that was given before: it has nothing to be compared with, and the engine's start
  // revokes such a grant as every start did before (test/team-workers.test.ts, "a restart revives nothing…").
  assert.deepEqual(
    { ...db.prepare("SELECT pins, choices, revoked FROM team_worker_grants WHERE id='g'").get() },
    {
      pins: "[]",
      choices: '[{"id":"sample","model":"permitted"}]',
      revoked: null,
    },
  );
  assert.throws(() => db.prepare("UPDATE team_worker_grants SET pins='{}' WHERE id='g'").run(), /constraint/i);

  // The run's own history says a worker created on one choice ran another model: no creation opens on that choice in
  // that run, and one on another choice or in another run does.
  const event = db.prepare("INSERT INTO team_run_events(run, action, actor, detail, at) VALUES (?, 'worker-model', 'engine', ?, 1)");
  event.run("r", JSON.stringify({ creation: "c", provider: "sample", model: "permitted", ran: "other", same: 0 }));
  event.run("r", JSON.stringify({ creation: "d", provider: "sample", model: "second", ran: "second", same: 1 }));
  event.run("another", JSON.stringify({ creation: "e", provider: "sample", model: "second", ran: "other", same: 0 }));
  const open = db.prepare("UPDATE team_worker_requests SET state='opening', updated=2 WHERE id=?");
  assert.throws(() => open.run("held"), /another model/);
  open.run("free");
  assert.equal(db.prepare("SELECT state FROM team_worker_requests WHERE id='held'").get()?.state, "reserved");

  // What the upgrade leaves of the two tables is what a new ledger has.
  const fresh = openDb(":memory:");
  assert.deepEqual(about(db), about(fresh));
  fresh.close();
  db.close();
});
