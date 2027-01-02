// A run's policy is what the owner wrote: a revision is withdrawn once and never changed (src/team-autonomy-schema.ts).
// Each step that adds a term rebuilds the trigger that holds this, from a list it writes out again. Branches that were
// built beside each other each knew their own term only, so the last one applied would have let the others' terms be
// changed by the very update that withdraws a policy. This asks the ledger as it is now about every column it has, so
// a term that a later step adds and forgets is found here.
import assert from "node:assert/strict";
import { test } from "node:test";
import { type Db, openDb } from "../src/db.ts";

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

test("withdrawing a policy changes no term of it, whichever step added the term", () => {
  const db = openDb(":memory:");
  run(db, "run-going");
  db.prepare("INSERT INTO team_autonomy(run, revision, written_at, until, standby, grace_ms, acts_max) VALUES (?, 1, 1000, ?, '[]', 600000, 40)").run(
    "run-going",
    1000 + HOUR,
  );
  const columns = (db.prepare("PRAGMA table_info(team_autonomy)").all() as Array<{ name: string; type: string }>).filter((c) => c.name !== "withdrawn_at");
  assert.ok(columns.length >= 16, `the policy has its terms: ${columns.map((c) => c.name).join(", ")}`);
  for (const { name, type } of columns)
    assert.throws(
      () =>
        db.prepare(`UPDATE team_autonomy SET withdrawn_at = 2000, ${name} = ${type === "INTEGER" ? `${name} + 1` : "'another'"} WHERE run = 'run-going'`).run(),
      /only withdrawn/,
      `${name} could be changed by the update that withdraws the policy`,
    );
  // The withdrawal by itself is the one change there is, once.
  db.prepare("UPDATE team_autonomy SET withdrawn_at = 2000 WHERE run = 'run-going'").run();
  assert.throws(() => db.prepare("UPDATE team_autonomy SET withdrawn_at = 3000 WHERE run = 'run-going'").run(), /only withdrawn/);
  db.close();
});
