// Upgrading a ledger to the version that knows why a wake-up waits for a session its provider stopped
// (src/team-provider-stops-schema.ts): what was there is there afterwards with every rule it had, no policy written
// before has a session replaced that is there, and a leader's own turn renews what it has to do and no news. In-memory
// ledgers only. The version is found by what it says it does, so the test holds whatever number it is integrated under.
import assert from "node:assert/strict";
import { test } from "node:test";
import { type Db, openDb } from "../src/db.ts";
import { MIGRATIONS, migrate } from "../src/migrations.ts";

const STOPS = MIGRATIONS.find((m) => m.description.startsWith("Team: a wake-up that waits because its session's provider stopped it"))!.version;
const before = MIGRATIONS.filter((m) => m.version < STOPS);

const rows = (db: Db, sql: string) =>
  db
    .prepare(sql)
    .all()
    .map((r) => ({ ...r }));
const rules = (db: Db) =>
  new Map(rows(db, "SELECT name, sql FROM sqlite_schema WHERE type IN ('index', 'trigger') AND sql IS NOT NULL").map((r) => [String(r.name), String(r.sql)]));

function populated(): Db {
  const db = openDb(":memory:", before);
  // Written past the triggers of these tables, which are put back as they were.
  const tables = ["team_runs", "team_wakes", "team_wake_causes"];
  const guards = db
    .prepare(`SELECT name, sql FROM sqlite_schema WHERE type = 'trigger' AND tbl_name IN (${tables.map(() => "?").join(", ")})`)
    .all(...tables) as Array<{ name: string; sql: string }>;
  for (const guard of guards) db.exec(`DROP TRIGGER ${guard.name}`);
  db.prepare(
    "INSERT INTO team_runs(id, project, goal, state, reason, turn_limit, started_at, ended_at) VALUES ('r1', 'C:/work/one', 'A goal', 'running', NULL, 10, 1, NULL)",
  ).run();
  const wake = db.prepare("INSERT INTO team_wakes(id, run, recipient, state, hold, created_at) VALUES (?, 'r1', ?, 'waiting', ?, 5)");
  wake.run("w-1", "codex:a", "closed");
  wake.run("w-2", "codex:b", "low-memory");
  const cause = db.prepare(
    "INSERT INTO team_wake_causes(seq, run, recipient, reason, subject, state, armed, first_at, at, settled_at) VALUES (?, 'r1', ?, ?, ?, 'seen', ?, 5, 5, 6)",
  );
  cause.run(3, null, "task-blocked", "c1:1", 1);
  cause.run(4, null, "task-stalled", "held:2", 2);
  cause.run(5, null, "task-done", "t1:2", 3);
  cause.run(8, "codex:a", "review-ready", "p1", 4);
  for (const guard of guards) db.exec(guard.sql);
  db.prepare("INSERT INTO team_autonomy(run, revision, written_at, until, standby, grace_ms, acts_max) VALUES ('r1', 1, 1000, 9000, '[]', 600000, 40)").run();
  return db;
}

test("what a ledger held of wake-ups and policies is there after the upgrade, with every rule it had", () => {
  const db = populated();
  const tables = ["team_wakes", "team_wake_causes", "team_autonomy"];
  const had = tables.map((t) => rows(db, `SELECT * FROM ${t}`));
  const ruled = rules(db);
  // This step alone: what a later one adds to the same tables is that step's own to hold.
  const upgrade = MIGRATIONS.filter((m) => m.version <= STOPS);
  assert.deepEqual(migrate(db, upgrade), [STOPS]);
  assert.deepEqual(migrate(db, upgrade), [], "applied once");
  assert.deepEqual(
    tables.map((t) => rows(db, `SELECT * FROM ${t}`)),
    [had[0], had[1], had[2]!.map((r) => ({ ...r, replaces_stopped: 0 }))],
  );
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
    ["team_autonomy_fixed", "team_wake_causes_renewed"],
  );
  assert.equal(db.prepare("PRAGMA integrity_check").get()?.integrity_check, "ok");
  assert.deepEqual(rows(db, "PRAGMA foreign_key_check"), []);
  db.close();
});

test("after the upgrade a wake-up waits for the new reasons and no others, and a policy says whether a stopped session is replaced", () => {
  const db = populated();
  migrate(db);
  const hold = (why: string) => () => db.prepare("UPDATE team_wakes SET hold = ? WHERE id = 'w-1'").run(why);
  for (const why of ["usage-limit", "provider-error", "low-disk", "closed"]) hold(why)();
  assert.throws(hold("something-else"), /CHECK/);
  assert.throws(() => db.prepare("UPDATE team_autonomy SET replaces_stopped = 1").run(), /only withdrawn/);
  const policy = (value: number) => () =>
    db
      .prepare(
        "INSERT INTO team_autonomy(run, revision, written_at, until, standby, grace_ms, acts_max, replaces_stopped) VALUES ('r1', 2, 2000, 9000, '[]', 600000, 40, ?)",
      )
      .run(value);
  assert.throws(policy(2), /CHECK/);
  policy(1)();
  db.close();
});

test("after the upgrade a leader's own turn renews what is wrong with a task, once each, and never what it was only told of", () => {
  const db = populated();
  migrate(db);
  const renew = (seq: number, attempt: string | null, raised: number) => () =>
    db.prepare("UPDATE team_wake_causes SET state = 'waiting', settled_at = NULL, attempt = ?, raised = ?, armed = 99 WHERE seq = ?").run(attempt, raised, seq);
  const tried = (seq: number, attempt: string, raised: number) =>
    db.prepare("INSERT INTO team_wake_attempts(cause, attempt, raised, at, upto) VALUES (?, ?, ?, 9, '{}')").run(seq, attempt, raised);
  for (const seq of [3, 4]) {
    assert.throws(renew(seq, null, 1), /renewed only by what its recipient/, "not by itself");
    assert.throws(renew(seq, "turn:codex:lead:7", 2), /renewed only by what its recipient/, "nor by a turn that isn't on record");
    tried(seq, "turn:codex:lead:7", 2);
    renew(seq, "turn:codex:lead:7", 2)();
  }
  tried(5, "turn:codex:lead:7", 2);
  assert.throws(renew(5, "turn:codex:lead:7", 2), /renewed only by what its recipient/, "a finished task is news: it is told once");
  tried(8, "turn:codex:a:7", 2);
  renew(8, "turn:codex:a:7", 2)();
  db.close();
});
