// Proactive reassignment (docs/team-reassignment.md; ADR 0011, decision 5), read without an engine: that it is off in
// every engine an owner starts, what the upgrade does to a ledger, what storage holds of a handoff whoever writes, what
// the leader's tool takes, and what a reader that isn't told of every session is given. In-memory ledgers only. The
// upgrade is found by what it does, so the test holds whatever number it is integrated under. The handoff itself is
// rehearsed on a real engine in test/team/reassignment*.test.ts.
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { test } from "node:test";
import type { AutonomyView, TaskHandoff } from "../src/api-types.ts";
import { type Db, openDb } from "../src/db.ts";
import { MIGRATIONS, migrate } from "../src/migrations.ts";
import { AUTONOMY_LIMITS, autonomyFor } from "../src/team-autonomy.ts";
import { HANDOFF_LIMITS, HANDOFF_STEPS, HANDOFF_WRITE_STEPS } from "../src/team-handoffs.ts";
import { HANDOFF_ACTIONS, handoffCommand } from "../src/team-handoffs-command.ts";
import { teamHandoffsSchema } from "../src/team-handoffs-schema.ts";
import { LEADERS, MEASURED, SCENARIOS, table, unnecessary } from "./team/reassignment-evaluation-results.ts";

const ROOT = join(import.meta.dirname, "..");
const HANDOFFS = MIGRATIONS.find((m) => m.up === teamHandoffsSchema)!.version;
const before = MIGRATIONS.filter((m) => m.version < HANDOFFS);
const version = (db: Db) => Number((db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version);
const HOUR = 3_600_000;

/** Every source file under a folder of the repository, by its path from the root. */
function sources(folder: string): string[] {
  const out: string[] = [];
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      if (name === "node_modules" || name === "dist") continue;
      const path = join(dir, name);
      if (statSync(path).isDirectory()) walk(path);
      else if (/\.(ts|tsx|mjs|cjs|js)$/.test(name)) out.push(relative(ROOT, path).replaceAll("\\", "/"));
    }
  };
  walk(join(ROOT, folder));
  return out.sort();
}
const text = (path: string) => readFileSync(join(ROOT, path), "utf8");

test("off: no engine an owner starts is told the behaviour is qualified, nothing reads it from a setting, and the page offers no such term", () => {
  // The one switch is an argument of composeEngine. What starts the owner's engine, and the desktop app around it,
  // never names it: only a test's harness does.
  const shipped = [...sources("src"), ...sources("app"), ...sources("web/src")];
  const naming = shipped.filter((path) => /proactiveReassignment|handoffProbe/.test(text(path)));
  assert.deepEqual(naming, ["src/compose.ts"], "the switch is named where it is declared and read, and nowhere else an owner's engine runs");
  const compose = text("src/compose.ts");
  // It is read from the argument alone: by no environment variable, no file, no ledger row and no setting.
  const reads = compose.split("\n").filter((line) => /proactiveReassignment|handoffProbe/.test(line) && !/^\s*(\*|\/\/)/.test(line));
  assert.equal(reads.length, 4, reads.join("\n"));
  for (const line of reads) assert.doesNotMatch(line, /process\.env|readFile|settings|config|db\./, line);
  assert.equal(reads.filter((line) => /qualified\?\.proactiveReassignment === true/.test(line)).length, 2, "said in so many words, and to both parts that ask");
  assert.equal(reads.filter((line) => /qualified\?\.handoffProbe/.test(line)).length, 1);
  const main = text("src/main.ts");
  assert.match(main, /composeEngine\(\{/);
  assert.doesNotMatch(main, /qualified/);
  for (const path of sources("app")) assert.doesNotMatch(text(path), /qualified\s*:/, path);
  // The harness of the rehearsals is the one caller that passes it on.
  const tests = sources("test").filter((path) => /proactiveReassignment/.test(text(path)));
  assert.ok(tests.includes("test/team/reassignment.ts"), tests.join(", "));
  // The page's policy form writes no such term and shows none: nothing the browser runs names it.
  for (const path of sources("web/src")) assert.doesNotMatch(text(path), /reassignments|TaskHandoff|handoffNote/, path);
  // The part itself refuses before it reads anything where it isn't qualified.
  const part = text("src/team-handoffs.ts");
  assert.match(part, /if \(!this\.deps\.qualified \|\| !keeps\(this\.db\)\)\s+return refuse\("not-qualified"/);
  // And so does the owner's own path for writing a policy, and the leader's tool lists no such action.
  assert.match(text("src/team-autonomy.ts"), /if \(command\.reassignments > 0 && !this\.deps\.qualified\?\.reassignment\)\s+return refuse\("not-qualified"/);
  assert.match(text("src/team-autonomy-tools.ts"), /const moves = handoffs\?\.qualified \? handoffs : undefined;/);
});

test("the page says in so many words that it is off, and shows the evaluation's table as the rehearsals measured it", () => {
  const page = text("docs/team-reassignment.md").replaceAll("\r\n", "\n");
  assert.match(page, /\*\*Status: built on `claude\/team-proactive-reassignment`, and off\./);
  assert.match(page, /No owner can turn it on/);
  assert.match(page, /\*\*None of it has been independently reviewed yet\.\*\*/);
  assert.match(page, /## What remains before it can be on/);
  // The table is the one the measuring rehearsals assert, number for number (test/team/reassignment-evaluation.ts).
  assert.ok(page.includes(table()), "docs/team-reassignment.md shows the measured table");
  for (const scenario of SCENARIOS) assert.ok(page.includes(`| \`${scenario}\` |`), `${scenario} is described`);
  // What the table's own summary says is what the numbers say.
  const switches = SCENARIOS.flatMap((s) => LEADERS.map((l) => MEASURED[s][l].switches)).reduce((a, b) => a + b, 0);
  const wasted = SCENARIOS.flatMap((s) => LEADERS.map((l) => unnecessary(s, l))).reduce((a, b) => a + b, 0);
  assert.deepEqual([switches, wasted], [6, 2]);
  assert.match(page, /So of six switches, four finished the task sooner and two made it later\./);
  // Nothing was lost or switched where the leader never asks.
  for (const scenario of SCENARIOS)
    assert.deepEqual([MEASURED[scenario].keeps.switches, MEASURED[scenario].keeps.refused, MEASURED[scenario].keeps.lostTurns], [0, 0, 0]);
  // The autonomy page says the term isn't available, and offers it in no table of what a policy has.
  const autonomy = text("docs/team-autonomy.md");
  assert.match(autonomy, /One more term is built and \*\*not available\*\*: `reassignments`/);
  assert.doesNotMatch(autonomy, /^\| `reassignments` \|/m);
});

test("the upgrade is one step of its own, and a ledger made new has the term at 0 and no handoff", () => {
  assert.equal(MIGRATIONS.filter((m) => m.up === teamHandoffsSchema).length, 1);
  const step = MIGRATIONS.find((m) => m.version === HANDOFFS);
  assert.match(step?.description ?? "", /^Team: how many tasks a run's leader may hand to another session where the owner's policy says so/);
  assert.deepEqual(step?.makes, ["team_handoffs"]);
  const db = openDb(":memory:");
  assert.ok(version(db) >= HANDOFFS);
  const column = (db.prepare("PRAGMA table_info(team_autonomy)").all() as Array<{ name: string; dflt_value: string | null; notnull: number }>).find(
    (c) => c.name === "reassignments",
  );
  assert.deepEqual([column?.dflt_value, column?.notnull], ["0", 1]);
  assert.equal(Number((db.prepare("SELECT count(*) AS n FROM team_handoffs").get() as { n: number }).n), 0);
  assert.equal(AUTONOMY_LIMITS.reassignments.max, HANDOFF_LIMITS.max);
  db.close();
});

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
const written = "INSERT INTO team_autonomy(run, revision, written_at, until, workers, grace_ms, acts_max) VALUES (?, ?, ?, ?, ?, 600000, 40)";

test("a policy written before the upgrade allows no handoff, as it did, and every term of a revision is still only withdrawn once", () => {
  const db = openDb(":memory:", before);
  assert.equal(version(db), before.at(-1)?.version);
  run(db, "run-going");
  db.prepare(written).run("run-going", 1, 1000, 1000 + HOUR, '["codex:spare"]');
  db.prepare("UPDATE team_autonomy SET withdrawn_at = 2000 WHERE run = 'run-going' AND revision = 1").run();
  db.prepare(written).run("run-going", 2, 3000, 3000 + HOUR, "[]");
  // The columns a policy had, and the one this step adds. What a later step adds is that step's own to hold.
  let known: Set<string> | null = null;
  const all = () =>
    db
      .prepare("SELECT * FROM team_autonomy ORDER BY revision")
      .all()
      .map((r) => Object.fromEntries(Object.entries(r).filter(([column]) => !known || known.has(column))));
  const had = all();
  known = new Set([...Object.keys(had[0]), "reassignments"]);
  const triggers = () =>
    (db.prepare("SELECT name FROM sqlite_schema WHERE type = 'trigger' AND tbl_name = 'team_autonomy' ORDER BY name").all() as Array<{ name: string }>).map(
      (t) => t.name,
    );
  const guards = triggers();

  assert.ok(migrate(db).includes(HANDOFFS));
  assert.deepEqual(migrate(db), [], "applied once");
  assert.deepEqual(
    all(),
    had.map((r) => ({ ...r, reassignments: 0 })),
    "every policy is what it was, and lets a leader hand over nothing",
  );
  assert.deepEqual(triggers(), guards, "the table keeps every guard it had, by name");

  // What a revision says is fixed, every term of it, the new one included: whichever column, whichever revision.
  const columns = (db.prepare("PRAGMA table_info(team_autonomy)").all() as Array<{ name: string }>).map((c) => c.name);
  assert.ok(columns.includes("reassignments") && columns.length >= 14, columns.join(", "));
  for (const column of columns.filter((c) => c !== "withdrawn_at"))
    for (const revision of [1, 2])
      assert.throws(
        () =>
          db
            .prepare(
              `UPDATE team_autonomy SET ${column} = CASE typeof(${column}) WHEN 'integer' THEN ${column} + 1 WHEN 'null' THEN '{"role":"r","actions":[],"endOpen":true}' ELSE 'any' END
                WHERE run = 'run-going' AND revision = ?`,
            )
            .run(revision),
        /only withdrawn/,
        `${column} of revision ${revision}`,
      );
  assert.throws(() => db.prepare("UPDATE team_autonomy SET reassignments = 3 WHERE run = 'run-going' AND revision = 2").run(), /only withdrawn/);
  assert.deepEqual(
    all(),
    had.map((r) => ({ ...r, reassignments: 0 })),
  );
  // It is withdrawn once, as before.
  db.prepare("UPDATE team_autonomy SET withdrawn_at = 4000 WHERE run = 'run-going' AND revision = 2").run();
  assert.throws(() => db.prepare("UPDATE team_autonomy SET withdrawn_at = 5000 WHERE run = 'run-going' AND revision = 2").run(), /only withdrawn/);
  // The term is a small whole number, whoever writes it.
  const term = written.replace("acts_max)", "acts_max, reassignments)").replace("40)", "40, ?)");
  for (const bad of [-1, HANDOFF_LIMITS.max + 1])
    assert.throws(() => db.prepare(term).run("run-going", 3, 6000, 6000 + HOUR, "[]", bad), /CHECK constraint failed/);
  db.close();
});

test("storage takes a handoff only under a standing revision that says the term, for a task that names its successor, and keeps it as it was recorded", () => {
  const db = openDb(":memory:");
  run(db, "run-going");
  const term = written.replace("acts_max)", "acts_max, reassignments)").replace("40)", "40, ?)");
  db.prepare(term).run("run-going", 1, 1000, 1000 + HOUR, '["codex:spare"]', 2);
  const row = {
    id: "h1",
    run: "run-going",
    task: "t1",
    request: "r-1",
    policy: 1,
    asked_by: "claude:lead",
    designation: "d1",
    from_session: "codex:worker",
    from_claim: null as string | null,
    to_session: "codex:spare",
    why: "It stopped.",
    events: 0,
    at: 2000,
  };
  const insert = (more: Partial<typeof row> = {}) => {
    const r = { ...row, ...more };
    return db
      .prepare(
        `INSERT INTO team_handoffs(id, run, task, request, policy, asked_by, designation, from_session, from_claim, to_session, why, events, at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(r.id, r.run, r.task, r.request, r.policy, r.asked_by, r.designation, r.from_session, r.from_claim, r.to_session, r.why, r.events, r.at);
  };
  const LIVE = /A handoff is recorded under the run's policy as it stands/;
  // No task of the run names the successor: whatever else holds, nothing is recorded.
  assert.throws(() => insert(), LIVE);
  // Nor for a run that has no such policy, a revision that isn't there, or a time outside the revision's own.
  assert.throws(() => insert({ run: "run-other" }), LIVE);
  assert.throws(() => insert({ policy: 2 }), LIVE);
  assert.throws(() => insert({ at: 1000 + HOUR }), LIVE);
  // Never to the session it comes from, and never to the one that asked.
  assert.throws(() => insert({ to_session: "codex:worker" }), /CHECK constraint failed|A handoff is recorded/);
  assert.throws(() => insert({ to_session: "claude:lead" }), /CHECK constraint failed|A handoff is recorded/);
  assert.equal(Number((db.prepare("SELECT count(*) AS n FROM team_handoffs").get() as { n: number }).n), 0);

  // One that was recorded (here past the guard, which is put back as it was) is never changed and never removed, and
  // its request names one handoff of its run.
  const live = db.prepare("SELECT sql FROM sqlite_schema WHERE type = 'trigger' AND name = 'team_handoffs_live'").get() as { sql: string };
  db.exec("DROP TRIGGER team_handoffs_live");
  insert();
  assert.throws(() => insert({ id: "h2", to_session: "codex:worker" }), /CHECK constraint failed/);
  assert.throws(() => insert({ id: "h2", to_session: "claude:lead" }), /CHECK constraint failed/);
  assert.throws(() => insert({ id: "h2", why: "" }), /CHECK constraint failed/);
  assert.throws(() => insert({ id: "h2", why: "x".repeat(HANDOFF_LIMITS.reason + 1) }), /CHECK constraint failed/);
  assert.throws(() => insert({ id: "h2", request: "x".repeat(HANDOFF_LIMITS.request + 1) }), /CHECK constraint failed/);
  assert.throws(() => insert({ id: "h2", request: "r-2", policy: 7 }), /FOREIGN KEY constraint failed/);
  assert.throws(() => insert({ id: "h2" }), /UNIQUE constraint failed/);
  db.exec(live.sql);
  for (const column of ["to_session", "from_session", "from_claim", "why", "at", "events", "policy", "request", "task", "run", "asked_by", "designation"])
    assert.throws(() => db.prepare(`UPDATE team_handoffs SET ${column} = ${column} WHERE id = 'h1'`).run(), /kept as it was recorded/, column);
  assert.throws(() => db.prepare("DELETE FROM team_handoffs WHERE id = 'h1'").run(), /kept as it was recorded/);
  // With the first on record, the same successor is taken for nothing more under a revision whose handoffs are used up.
  db.prepare("UPDATE team_autonomy SET withdrawn_at = 3000 WHERE run = 'run-going' AND revision = 1").run();
  assert.throws(() => insert({ id: "h2", request: "r-2", at: 3500 }), LIVE);
  assert.equal(Number((db.prepare("SELECT count(*) AS n FROM team_handoffs").get() as { n: number }).n), 1);
  db.close();
});

test("the leader's tool takes one request in so many words: sessions by their ids, a reason, and its own id for the act", () => {
  const ok = {
    action: "reassign",
    run: "run-1",
    designation: "d1",
    task: "t1",
    from: "codex:worker",
    claim: "c1",
    to: "codex:spare",
    reason: "It stopped after its first part.",
    request: "r-1",
  };
  assert.equal(handoffCommand.safeParse(ok).success, true);
  const { claim: _none, ...unheld } = ok;
  assert.equal(handoffCommand.safeParse(unheld).success, true, "a task its worker hasn't taken yet has no claim to name");
  assert.equal(handoffCommand.safeParse({ action: "handoffs", run: "run-1", designation: "d1" }).success, true);
  for (const bad of [
    { ...ok, to: "spare" },
    { ...ok, from: "" },
    { ...ok, reason: "   " },
    { ...ok, reason: "x".repeat(HANDOFF_LIMITS.reason + 1) },
    { ...ok, request: "" },
    { ...ok, request: "x".repeat(HANDOFF_LIMITS.request + 1) },
    { ...ok, turnLimit: 500 },
    { ...ok, reviewer: "codex:spare" },
    { ...ok, action: "replace" },
    { action: "handoffs", run: "run-1", designation: "d1", task: "t1" },
    { action: "reassign", run: "run-1", designation: "d1" },
  ])
    assert.equal(handoffCommand.safeParse(bad).success, false, JSON.stringify(bad));
  assert.deepEqual([...HANDOFF_ACTIONS], ["reassign", "handoffs"]);
  // The steps a test can stop a handoff at, in their order: two before the one write, three in it, one after it.
  assert.deepEqual([...HANDOFF_STEPS], ["asked", "looked", "released", "named", "recorded", "committed"]);
  assert.deepEqual([...HANDOFF_WRITE_STEPS], ["released", "named", "recorded"]);
});

test("a reader that isn't told of every session is given a handoff without the session it can't see, and without the leader's words", () => {
  const moved: TaskHandoff = {
    handoff: "h1",
    run: "run-1",
    task: "t1",
    request: "r-1",
    policy: 1,
    by: "claude:lead",
    from: "codex:worker",
    claim: "c1",
    to: "codex:spare",
    reason: "codex:worker stopped; codex:spare is free.",
    at: 2000,
    state: "pending",
    waits: null,
    stopped: null,
  };
  const whole: AutonomyView = {
    run: "run-1",
    policy: null,
    stands: false,
    why: "none",
    actsUsed: 0,
    acts: [],
    reassignments: [moved],
  };
  assert.equal(
    autonomyFor(whole, () => true),
    whole,
    "a reader told of every session reads it whole",
  );
  const part = autonomyFor(whole, (s) => s !== "codex:worker");
  assert.deepEqual(part.reassignments, [{ ...moved, from: null, reason: null }]);
  // An agent's words could name anybody: where anything is hidden, they aren't given at all.
  assert.doesNotMatch(JSON.stringify(part), /codex:worker/);
  const none = autonomyFor(whole, () => false);
  assert.deepEqual(none.reassignments, [{ ...moved, by: null, from: null, to: null, reason: null }]);
  // A view with no handoff has no such field, hidden or not.
  const { reassignments: _gone, ...plain } = whole;
  assert.equal("reassignments" in autonomyFor(plain, () => false), false);
});
