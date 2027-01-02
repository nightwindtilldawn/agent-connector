// Upgrading a ledger to the version that says whether a run may pass to a session that knows its work
// (src/team-autonomy-schema.ts, teamSuccessionSchema): every policy a ledger had allows what it allowed before, which
// is the listed sessions alone, and a written policy still only ever changes by being withdrawn once. In-memory
// ledgers only. The version is found by what it does, so the test holds whatever number it is integrated under.
import assert from "node:assert/strict";
import { test } from "node:test";
import { type Db, openDb } from "../src/db.ts";
import { MIGRATIONS, migrate } from "../src/migrations.ts";
import { teamSuccessionSchema } from "../src/team-autonomy-schema.ts";

const SUCCESSION = MIGRATIONS.find((m) => m.up === teamSuccessionSchema)!.version;
const before = MIGRATIONS.filter((m) => m.version < SUCCESSION);
const version = (db: Db) => Number((db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version);
const HOUR = 3_600_000;

/** A run that goes on, written past the triggers that say how a run starts, which are put back as they were. */
function run(db: Db, id: string) {
  const guards = db.prepare("SELECT name, sql FROM sqlite_schema WHERE type = 'trigger' AND tbl_name = 'team_runs'").all() as Array<{
    name: string;
    sql: string;
  }>;
  for (const guard of guards) db.exec(`DROP TRIGGER ${guard.name}`);
  db.prepare(
    "INSERT INTO team_runs(id, project, goal, state, reason, turn_limit, started_at, ended_at) VALUES (?, 'C:/work/one', 'A goal', 'running', NULL, 10, 1, NULL)",
  ).run(id);
  for (const guard of guards) db.exec(guard.sql);
}

test("the upgrade is one step of its own, and a ledger made new has it", () => {
  assert.equal(MIGRATIONS.filter((m) => m.up === teamSuccessionSchema).length, 1);
  assert.match(
    MIGRATIONS.find((m) => m.version === SUCCESSION)?.description ?? "",
    /^Team: whether a run whose leader is gone may pass to a session that knows its work/,
  );
  const db = openDb(":memory:");
  assert.ok(version(db) >= SUCCESSION);
  const columns = (db.prepare("PRAGMA table_info(team_autonomy)").all() as Array<{ name: string; dflt_value: string | null; notnull: number }>).find(
    (c) => c.name === "succession",
  );
  assert.deepEqual([columns?.dflt_value, columns?.notnull], ["'listed'", 1]);
  db.close();
});

test("a policy written before the upgrade allows the listed sessions alone, as it did, and is still only withdrawn once", () => {
  const db = openDb(":memory:", before);
  assert.equal(version(db), before.at(-1)?.version);
  run(db, "run-going");
  const written = "INSERT INTO team_autonomy(run, revision, written_at, until, standby, grace_ms, acts_max) VALUES (?, ?, ?, ?, ?, 600000, 40)";
  db.prepare(written).run("run-going", 1, 1000, 1000 + HOUR, '["codex:standby"]');
  db.prepare("UPDATE team_autonomy SET withdrawn_at = 2000 WHERE run = 'run-going' AND revision = 1").run();
  db.prepare(written).run("run-going", 2, 3000, 3000 + HOUR, "[]");
  const had = db
    .prepare("SELECT * FROM team_autonomy ORDER BY revision")
    .all()
    .map((r) => ({ ...r }));

  assert.ok(migrate(db).includes(SUCCESSION));
  assert.deepEqual(migrate(db), [], "applied once");
  // The columns a policy had, and the two this step adds. What a later step adds is that step's own to hold.
  const known = new Set([...Object.keys(had[0]), "succession", "scoped_handoff"]);
  assert.deepEqual(
    db
      .prepare("SELECT * FROM team_autonomy ORDER BY revision")
      .all()
      .map((r) => Object.fromEntries(Object.entries(r).filter(([column]) => known.has(column)))),
    had.map((r) => ({ ...r, succession: "listed", scoped_handoff: null })),
    "every policy is what it was: it passes a run to nobody the owner didn't list, and says nothing of handing a workstream's run on",
  );

  // What a revision says is fixed, the new term included: it is withdrawn once, and nothing else of it changes.
  const change =
    (set: string, revision = 2) =>
    () =>
      db.prepare(`UPDATE team_autonomy SET ${set} WHERE run = 'run-going' AND revision = ?`).run(revision);
  assert.throws(change("succession = 'familiar'"), /only withdrawn/);
  assert.throws(change("coordinator_wakes = 5"), /only withdrawn/);
  // That a workstream's run may be handed on is nothing an earlier policy can be made to say afterwards.
  assert.throws(change(`scoped_handoff = '{"role":"r","actions":[],"endOpen":true}'`), /only withdrawn/);
  assert.throws(change(`scoped_handoff = '{"role":"r","actions":[],"endOpen":true}'`, 1), /only withdrawn/);
  assert.throws(change("standby = '[\"codex:other\"]'"), /only withdrawn/);
  // What an earlier step added to a policy (the leader's review rounds) is as fixed after this one as before it.
  assert.throws(change("review_rounds = 3"), /only withdrawn/);
  assert.throws(change("review_rounds = 3", 1), /only withdrawn/);
  assert.throws(change("until = until + 1"), /only withdrawn/);
  assert.throws(change("withdrawn_at = NULL", 1), /only withdrawn/);
  change("withdrawn_at = 4000")();
  assert.throws(change("withdrawn_at = 5000"), /only withdrawn/);
  // The owner's next revision may say that a session that knows the work may lead. No other word is a rule.
  db.prepare(`${written.replace("acts_max)", "acts_max, succession)").replace("40)", "40, ?)")}`).run("run-going", 3, 6000, 6000 + HOUR, "[]", "familiar");
  assert.equal((db.prepare("SELECT succession FROM team_autonomy WHERE revision = 3").get() as { succession: string }).succession, "familiar");
  assert.throws(
    () =>
      db.prepare(`${written.replace("acts_max)", "acts_max, succession)").replace("40)", "40, ?)")}`).run("run-going", 4, 7000, 7000 + HOUR, "[]", "anybody"),
    /CHECK constraint failed/,
  );
  // The word for a workstream's run is a role, the actions it had and whether what is open may end: all three, or none.
  const terms = written.replace("acts_max)", "acts_max, scoped_handoff)").replace("40)", "40, ?)");
  db.prepare(terms).run("run-going", 4, 7000, 7000 + HOUR, "[]", '{"role":"lead","actions":["propose"],"endOpen":false}');
  for (const half of [
    '{"role":"lead"}',
    '{"role":"lead","actions":["propose"]}',
    '{"actions":[],"endOpen":true}',
    '{"role":"lead","actions":[],"endOpen":1}',
    "yes",
  ])
    assert.throws(() => db.prepare(terms).run("run-going", 5, 8000, 8000 + HOUR, "[]", half), /CHECK constraint failed/, half);
  db.close();
});
