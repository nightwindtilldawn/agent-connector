// Upgrading a ledger to the version that lets a worker grant be compared again after a restart, and going back from
// it to the version before. The version is read from the list of migrations, not written here: it is renumbered when
// this lands. In-memory and temporary ledgers only.
import assert from "node:assert/strict";
import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { type Db, openDb } from "../src/db.ts";
import { copyLedger, KEPT, LEDGER } from "../src/deployment/checkpoint.ts";
import { bringBack } from "../src/deployment/kept.ts";
import { restoredLedger } from "../src/deployment/plan.ts";
import { MIGRATIONS, migrate } from "../src/migrations.ts";
import { tempDir } from "./temp-dir.ts";

const RECOVERY = MIGRATIONS.find((m) => /worker grant's choices are compared with after a restart/.test(m.description))!.version;
const before = MIGRATIONS.filter((m) => m.version < RECOVERY);
const version = (db: Db) => Number((db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version);
const about = (db: Db) =>
  db.prepare("SELECT type, name, sql FROM sqlite_schema WHERE tbl_name IN ('team_worker_grants', 'team_worker_requests') ORDER BY type, name").all();

test("a ledger from before a grant wrote down what to compare with is upgraded: every grant it had is over, also one for listed sessions only, and storage holds a choice that ran another model", () => {
  const db = openDb(":memory:", before);
  assert.ok(version(db) < RECOVERY);
  const grant = db.prepare(`INSERT INTO team_worker_grants(id,run,task,revision,leader,binding,reuse,choices,simultaneous,total,created,expires)
    VALUES (?,'r',?,1,'d','b',?,?,1,2,1,?)`);
  const far = Date.now() + 3_600_000;
  grant.run("g", "t", "[]", '[{"id":"sample","model":"permitted"}]', far);
  // One that names no choice: for a session the owner listed. Nothing in it tells it from such a grant of this version.
  grant.run("listed", "u", '["sample:existing"]', "[]", far);
  const request =
    db.prepare(`INSERT INTO team_worker_requests(id,caller,request,transport,payload,run,task,revision,leader,permission,action,state,session,created,updated)
    VALUES (?,'sample:leader',?,?,?,'r','t',1,'d','g','create',?,?,1,1)`);
  request.run("never", "zero", "zero", JSON.stringify({ provider: "sample", model: "permitted" }), "reserved", null);
  request.run("begun", "half", "half", JSON.stringify({ provider: "sample", model: "permitted" }), "waiting", "sample:begun");

  assert.ok(migrate(db).includes(RECOVERY));
  // The upgrade is a start of the engine, and every start of the version before ended every grant: both are over, by
  // the ledger's own rule for a revoked one. Nothing is made up to compare with for a grant that was given before.
  assert.deepEqual(
    db
      .prepare("SELECT id, pins, revoked IS NOT NULL AS over FROM team_worker_grants ORDER BY id")
      .all()
      .map((row) => ({ ...row })),
    [
      { id: "g", pins: "[]", over: 1 },
      { id: "listed", pins: "[]", over: 1 },
    ],
  );
  assert.deepEqual(
    db
      .prepare("SELECT id, state FROM team_worker_requests ORDER BY id")
      .all()
      .map((row) => ({ ...row })),
    [
      { id: "begun", state: "quarantined" },
      { id: "never", state: "cancelled" },
    ],
  );
  assert.throws(() => db.prepare("UPDATE team_worker_grants SET pins='{}' WHERE id='g'").run(), /constraint/i);
  // A grant given since stands, with or without a choice: only what was there at the upgrade ended.
  grant.run("since", "t", '["sample:existing"]', "[]", far);
  assert.equal(db.prepare("SELECT revoked FROM team_worker_grants WHERE id='since'").get()?.revoked, null);
  const later =
    db.prepare(`INSERT INTO team_worker_requests(id,caller,request,transport,payload,run,task,revision,leader,permission,action,state,created,updated)
    VALUES (?,'sample:leader',?,?,?,'r','t',1,'d','since','create','reserved',1,1)`);
  later.run("held", "one", "one", JSON.stringify({ provider: "sample", model: "permitted" }));
  later.run("free", "two", "two", JSON.stringify({ provider: "sample", model: "second" }));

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

test("going back to a ledger of the version before: the starts made since are on record there, every delegation is over, and what was written for one waits beside the ledger", async (t) => {
  const dir = tempDir(t, "ac-worker-former-");
  const ledger = join(dir, LEDGER);
  const far = Date.now() + 3_600_000;
  const choices = '[{"id":"sample","model":"permitted"}]';
  const grant = `INSERT INTO team_worker_grants(id,run,task,revision,leader,binding,reuse,choices,simultaneous,total,created,expires)
    VALUES (?,'r',?,1,'d','b','[]',?,1,1,1,?)`;
  // The version before: the run, one delegation for it, for one start in all, and nothing started.
  let db = openDb(ledger, before);
  // The run is written past the triggers that say how a run starts, which are put back as they were.
  const guards = db.prepare("SELECT name, sql FROM sqlite_schema WHERE type = 'trigger' AND tbl_name = 'team_runs'").all() as Array<{
    name: string;
    sql: string;
  }>;
  for (const guard of guards) db.exec(`DROP TRIGGER ${guard.name}`);
  db.prepare("INSERT INTO team_runs (id, project, goal, state, turn_limit, turns_used, started_at) VALUES ('r', 'r', 'g', 'running', 10, 0, 1)").run();
  for (const guard of guards) db.exec(guard.sql);
  db.prepare(grant).run("then", "t", choices, far);
  db.close();
  const checkpoint = join(dir, "checkpoint.db");
  await copyLedger(ledger, checkpoint);

  // Upgraded, which ends the delegation that was there. One given since has what to compare with written down, two
  // workers were started under it, and one request never reached a client.
  db = openDb(ledger);
  assert.ok(version(db) >= RECOVERY);
  assert.notEqual(db.prepare("SELECT revoked FROM team_worker_grants WHERE id='then'").get()?.revoked, null);
  db.prepare(grant).run("since", "u", choices, far);
  const pins = (installation: string) => JSON.stringify([{ id: "sample", model: "permitted", identity: "i", installation, retained: null }]);
  db.prepare("UPDATE team_worker_grants SET pins=? WHERE id=?").run(pins("build-2"), "since");
  const request =
    db.prepare(`INSERT INTO team_worker_requests(id,caller,request,transport,payload,run,task,revision,leader,permission,action,state,session,created,updated)
    VALUES (?,'sample:leader',?,?,'{"provider":"sample","model":"permitted"}','r','u',1,'d','since','create',?,?,2,2)`);
  request.run("a", "one", "one", "waiting", "sample:a");
  request.run("b", "two", "two", "assigned", "sample:b");
  request.run("c", "three", "three", "reserved", null);
  db.close();

  const now = join(dir, "now.db");
  await copyLedger(ledger, now);
  const work = join(dir, "work");
  mkdirSync(work);
  await restoredLedger(checkpoint, now, work, dir);
  const all = (of: Db, sql: string) =>
    of
      .prepare(sql)
      .all()
      .map((row) => Object.values(row).join(" "));
  const delegations = "SELECT id, revoked IS NOT NULL FROM team_worker_grants ORDER BY id";
  const requests = "SELECT id, state, session FROM team_worker_requests ORDER BY id";
  const started = ["a quarantined sample:a", "b assigned sample:b", "c cancelled "];

  // As the version before opens it: both delegations are there and over, the one it never knew too, and every start
  // is on record, so nothing counts from nothing again. Their run is in the checkpoint, so nothing held for it is let
  // go: a worker that had been offered work keeps its place, one that waited is held for the owner, and what never
  // reached a client is cancelled. (A run that began since is the other case: test/team-workers.test.ts.)
  db = openDb(join(work, LEDGER), before);
  assert.ok(version(db) < RECOVERY);
  assert.deepEqual(all(db, delegations), ["since 1", "then 1"]);
  assert.deepEqual(all(db, requests), started);
  assert.equal(db.prepare("SELECT 1 FROM pragma_table_info('team_worker_grants') WHERE name='pins'").get(), undefined);
  assert.equal(
    Number(
      db.prepare("SELECT count(*) AS n FROM team_worker_requests WHERE run='r' AND action='create' AND state NOT IN ('refused','cancelled','reserved')").get()
        ?.n,
    ),
    2,
  );
  db.close();
  // It has no place for what was written down to compare with. That waits beside the ledger.
  assert.ok(existsSync(join(work, KEPT)));

  // The newer version again: what waited is back with its delegation, which is as over as it was, so no engine that
  // starts takes it up, and nothing that was started is forgotten.
  db = openDb(join(work, LEDGER));
  assert.ok("team_worker_grants" in bringBack(db, work));
  assert.deepEqual(all(db, "SELECT id, revoked IS NOT NULL, coalesce(json_extract(pins, '$[0].installation'), 'none') FROM team_worker_grants ORDER BY id"), [
    "since 1 build-2",
    "then 1 none",
  ]);
  assert.deepEqual(all(db, requests), started);
  db.close();
});

test("a delegation from before one could go on with a successor stands after that upgrade as it was, without the owner's tick, and nothing ticks or marks it afterwards", () => {
  const step = MIGRATIONS.find((m) => m.description.startsWith("Team: a worker delegation may go on with"))!.version;
  const upTo = MIGRATIONS.filter((m) => m.version < step);
  const db = openDb(":memory:", upTo);
  const grants = () =>
    db
      .prepare("SELECT * FROM team_worker_grants ORDER BY id")
      .all()
      .map((row) => ({ ...row }));
  const grant = db.prepare(`INSERT INTO team_worker_grants(id,run,task,revision,leader,binding,reuse,choices,simultaneous,total,created,expires,revoked)
    VALUES (?,'r',?,1,'d','b','["sample:existing"]','[]',1,1,1,?,?)`);
  grant.run("over", "t", 9, 5);
  grant.run("stands", "u", Date.now() + 3_600_000, null);
  const had = grants();
  assert.deepEqual(migrate(db, [...upTo, MIGRATIONS.find((m) => m.version === step)!]), [step]);
  assert.deepEqual(
    grants(),
    had.map((row) => ({ ...row, continues: 0, passing: null })),
  );
  for (const change of ["continues=1", "passing=1", "leader='another', binding='another'"])
    assert.throws(() => db.prepare(`UPDATE team_worker_grants SET ${change} WHERE id='stands'`).run(), /delegation|constraint/i, change);
  // What ended it before ends it still.
  db.prepare("UPDATE team_worker_grants SET revoked=7 WHERE id='stands'").run();
  assert.equal(db.prepare("SELECT count(*) AS n FROM team_worker_grants WHERE revoked IS NULL").get()?.n, 0);
  db.close();
});
