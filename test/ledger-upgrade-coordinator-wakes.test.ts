// Upgrading a ledger to the version that lets a run pay for waking the project's coordinator
// (src/team-coordinator-wakes-schema.ts): what was there is there afterwards, in its order and with every rule it had,
// and nothing written before wakes a coordinator. In-memory ledgers only. The version is found by what it says it
// does, so the test holds whatever number it is integrated under.
import assert from "node:assert/strict";
import { test } from "node:test";
import { type Db, openDb } from "../src/db.ts";
import { MIGRATIONS, migrate } from "../src/migrations.ts";

const WAKES = MIGRATIONS.find((m) => m.description.startsWith("Team: a run may pay for waking the project's coordinator"))!.version;
const before = MIGRATIONS.filter((m) => m.version < WAKES);

/** Writes past the triggers of some tables, which are put back as they were. */
function past(db: Db, tables: string[], write: () => void) {
  const guards = db
    .prepare(`SELECT name, sql FROM sqlite_schema WHERE type = 'trigger' AND tbl_name IN (${tables.map(() => "?").join(", ")})`)
    .all(...tables) as Array<{ name: string; sql: string }>;
  for (const guard of guards) db.exec(`DROP TRIGGER ${guard.name}`);
  write();
  for (const guard of guards) db.exec(guard.sql);
}

const rows = (db: Db, sql: string) =>
  db
    .prepare(sql)
    .all()
    .map((r) => ({ ...r }));
/** Every index and trigger there is, by its name, with what it says. */
const rules = (db: Db) =>
  new Map(rows(db, "SELECT name, sql FROM sqlite_schema WHERE type IN ('index', 'trigger') AND sql IS NOT NULL").map((r) => [String(r.name), String(r.sql)]));

function populated(): Db {
  const db = openDb(":memory:", before);
  past(db, ["team_runs", "team_wakes", "team_wake_causes", "team_delivery_bindings", "team_turns"], () => {
    db.prepare(
      "INSERT INTO team_runs(id, project, goal, state, reason, turn_limit, started_at, ended_at) VALUES ('r1', 'C:/work/one', 'A goal', 'running', NULL, 10, 1, NULL)",
    ).run();
    db.prepare(
      "INSERT INTO team_wakes(id, run, recipient, state, message, causes, created_at, sending_at, handed_at, sent_at) VALUES ('w-1', 'r1', 'codex:a', 'sent', 'm-1', ?, 5, 6, 6, 7)",
    ).run('[{"reason":"task-offered","subject":"o1","task":null,"at":5}]');
    const cause = db.prepare(
      "INSERT INTO team_wake_causes(seq, run, recipient, reason, subject, state, wake, armed, first_at, at, settled_at) VALUES (?, 'r1', ?, ?, ?, ?, ?, ?, 5, 5, ?)",
    );
    // Not in the order of their numbers' gaps: 3, 7 and 9 are what they are afterwards too.
    cause.run(3, "codex:a", "task-offered", "o1", "sent", "w-1", 1, 6);
    cause.run(7, null, "task-done", "t1:2", "waiting", null, 2, null);
    cause.run(9, "codex:b", "review-ready", "p1", "waiting", null, 3, null);
    db.prepare(
      "INSERT INTO team_delivery_bindings(message, recipient, run, recipient_epoch, sender, sender_run, sender_epoch, single_run) VALUES ('m-1', 'codex:a', 'r1', 4, NULL, NULL, 0, NULL)",
    ).run();
    db.prepare("INSERT INTO team_turns(message, run, folder, state, reserved_at, handed_at) VALUES ('m-1', 'r1', 'C:/work/one', 'reserved', 6, 6)").run();
  });
  db.prepare("INSERT INTO team_autonomy(run, revision, written_at, until, standby, grace_ms, acts_max) VALUES ('r1', 1, 1000, 9000, '[]', 600000, 40)").run();
  return db;
}

test("what a ledger held of wake-ups, deliveries and policies is there after the upgrade, with every rule it had", () => {
  const db = populated();
  const tables = ["team_wakes", "team_wake_causes", "team_delivery_bindings", "team_turns", "team_autonomy"];
  const had = tables.map((t) => rows(db, `SELECT * FROM ${t}`));
  const ruled = rules(db);
  // This step alone: what a later one adds to the same tables is that step's own to hold.
  const upgrade = MIGRATIONS.filter((m) => m.version <= WAKES);
  assert.deepEqual(migrate(db, upgrade), [WAKES]);
  assert.deepEqual(migrate(db, upgrade), [], "applied once");
  assert.deepEqual(
    tables.map((t) => rows(db, `SELECT * FROM ${t}`)),
    [
      had[0],
      had[1],
      // Nobody was woken as a coordinator, and no policy lets a run pay for that.
      had[2]!.map((r) => ({ ...r, attend_run: null, attend_wake: null, attend_revision: null })),
      had[3],
      had[4]!.map((r) => ({ ...r, coordinator_wakes: 0 })),
    ],
  );
  // Every index and trigger is there, and only the two whose rule is this upgrade's say something else.
  const now = rules(db);
  assert.deepEqual(
    [...ruled.keys()].filter((name) => !now.has(name)),
    [],
  );
  assert.deepEqual(
    [...ruled]
      .filter(([name, sql]) => now.get(name) !== sql)
      .map(([name]) => name)
      .sort(),
    ["team_autonomy_fixed", "team_delivery_debit"],
  );
  assert.equal(db.prepare("PRAGMA integrity_check").get()?.integrity_check, "ok");
  assert.deepEqual(rows(db, "PRAGMA foreign_key_check"), []);
  db.close();
});

test("after the upgrade a cause is still one, the new reasons are taken and no others, and a binding says all of it or nothing", () => {
  const db = populated();
  migrate(db);
  const cause =
    (reason: string, subject: string, recipient: string | null = "claude:c") =>
    () =>
      db
        .prepare("INSERT INTO team_wake_causes(run, recipient, reason, subject, state, armed, first_at, at) VALUES ('r1', ?, ?, ?, 'waiting', 9, 9, 9)")
        .run(recipient, reason, subject);
  assert.throws(cause("review-ready", "p1", "codex:b"), /UNIQUE/);
  for (const reason of ["coordination-asked", "coordination-plan", "coordination-turns"]) {
    cause(reason, "s1")();
    assert.throws(cause(reason, "s1"), /UNIQUE/);
    assert.throws(cause(reason, "s2", null), /CHECK/, "it names the coordinator");
  }
  // A leader's own names nobody, as its others do.
  cause("coordination-answered", "s1", null)();
  assert.throws(cause("coordination-answered", "s2"), /CHECK/);
  assert.throws(cause("coordination-anything", "s1"), /CHECK/);

  const bind = (message: string, fields: Record<string, string | number | null>) => () => {
    const all = { message, recipient: "claude:c", recipient_epoch: 0, sender_epoch: 0, ...fields };
    const names = Object.keys(all);
    db.prepare(`INSERT INTO team_delivery_bindings(${names.join(", ")}) VALUES (${names.map(() => "?").join(", ")})`).run(...Object.values(all));
  };
  const attends = { attend_run: "r1", attend_wake: "w-2", attend_revision: 1 };
  for (const missing of Object.keys(attends)) assert.throws(bind(`m-${missing}`, { ...attends, [missing]: null }), /CHECK/);
  const others: Array<Record<string, string>> = [{ run: "r1" }, { single_run: "r1" }, { sender: "codex:a" }];
  for (const more of others) assert.throws(bind("m-more", { ...attends, ...more }), /CHECK/);
  assert.throws(() => db.prepare("UPDATE team_autonomy SET coordinator_wakes = 5").run(), /only withdrawn/);
  const policy = (wakes: number) => () =>
    db
      .prepare(
        "INSERT INTO team_autonomy(run, revision, written_at, until, standby, grace_ms, acts_max, coordinator_wakes) VALUES ('r1', 2, 2000, 9000, '[]', 600000, 40, ?)",
      )
      .run(wakes);
  for (const wakes of [-1, 21]) assert.throws(policy(wakes), /CHECK/);
  db.close();
});
