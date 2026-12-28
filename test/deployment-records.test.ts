// What an earlier ledger must not bring back (src/deployment/reconcile.ts), on the real ledger with all of its own rules.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { existsSync, mkdirSync, renameSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { Worker } from "node:worker_threads";
import { openDb } from "../src/db.ts";
import { copyLedger, inspect, KEPT, LEDGER, schemaOf, tablesOf } from "../src/deployment/checkpoint.ts";
import { bringBack } from "../src/deployment/kept.ts";
import { restoredLedger } from "../src/deployment/plan.ts";
import { fingerprint, kindOf, lostBetween, reconcile, rewritten, ruleOf } from "../src/deployment/reconcile.ts";
import { MIGRATIONS } from "../src/migrations.ts";
import { Operations } from "../src/operations.ts";
import { ending } from "./development-repo.ts";
import { tempDir } from "./temp-dir.ts";

test("every table of the ledger has a place in a restoration", () => {
  const db = openDb(":memory:");
  const unplaced = tablesOf(db as unknown as DatabaseSync).filter((t) => ruleOf(t) === null);
  db.close();
  assert.deepEqual(unplaced, [], "Say in src/deployment/reconcile.ts whether a restoration may bring back earlier rows of these.");
});

// Found by `rollback.ts random`: a command that read the ledger while the engine had it to itself for a moment gave up at once.
test("a ledger that another program has locked for a moment is waited for", async (t) => {
  const at = tempDir(t, "ac-locked-");
  const file = join(at, LEDGER);
  const db = new DatabaseSync(file);
  db.exec("PRAGMA user_version = 7; CREATE TABLE a (id INTEGER PRIMARY KEY); INSERT INTO a VALUES (1)");
  db.close();
  const locks = `
    const { DatabaseSync } = require("node:sqlite");
    const { parentPort, workerData } = require("node:worker_threads");
    const db = new DatabaseSync(workerData);
    db.exec("BEGIN EXCLUSIVE");
    parentPort.postMessage("locked");
    setTimeout(() => db.close(), 300);`;
  const reads: Array<() => unknown> = [
    () => assert.equal(schemaOf(file), 7),
    () => assert.deepEqual(inspect(file).rows, { a: 1 }),
    () => copyLedger(file, join(at, "copy.db")),
    () => assert.deepEqual(lostBetween(file, join(at, "copy.db")), []),
  ];
  for (const read of reads) {
    const other = new Worker(locks, { eval: true, workerData: file });
    const ended = once(other, "exit");
    await once(other, "message");
    await read();
    await ended;
  }
});

/** A ledger with grants, an approved operation, messages and content, a copy of it, and what happened after the copy. */
async function twoMoments(test: { after(fn: () => void): void }) {
  const t = ending(test);
  const at = tempDir(t, "ac-records-");
  const file = (name: string) => join(at, name);
  const db = openDb(file("ledger.db"));
  t.after(() => {
    if (db.isOpen) db.close();
  });
  let now = 1_000_000_000;
  const ops = new Operations(db, () => now);
  const secret = "5".repeat(64);
  let asked = 0;
  const ask = () => {
    const uses = [`case-attempt.case-${++asked}.attempt-1`];
    const binds = { revision: "a".repeat(40), protocol: "b".repeat(64), bundle: "c".repeat(64) };
    const r = ops.request("r1-execution", { uses, binds }, createHash("sha256").update(secret).digest("hex"));
    ops.decideRequest({ request: r.id, operation: r.operation, digest: r.digest }, true);
    return { id: r.id, use: uses[0]! };
  };
  const message = (id: string, state: string) =>
    db
      .prepare(
        `INSERT INTO agent_messages (id, schema, exchange_id, idempotency_key, grant_session, from_principal, to_agent, to_session, text, state, created_at, updated_at)
         VALUES (?, 'agent-message/1', 'e', ?, 's', '{"kind":"agent"}', 'claude', '1', 'text', ?, 1, 1)`,
      )
      .run(id, id, state);
  const leads = (id: string) =>
    db
      .prepare(
        `INSERT INTO work_designations (id, project, session, integration, role, label, schema, actions, exclusive, state, created_at)
         VALUES (?, 'p', 'claude:' || ?, 'claude', 'leads', 'leads', 'role/1', '["oversee"]', 0, 'live', 1)`,
      )
      .run(id, id);
  const trusts = (project: string) => {
    db.prepare("INSERT INTO knowledge_enrollments (id, root, enrolled_at) VALUES (?, ?, 1)").run(project, `C:/${project}`);
    db.prepare("UPDATE knowledge_trust SET mode = 'project', configured = 1 WHERE enrollment = ?").run(project);
    db.prepare("INSERT INTO knowledge_trust_rules VALUES (?, 'claude', 'full', 1, 1)").run(project);
  };
  db.prepare("INSERT INTO work_roles (id, schema, label, actions, exclusive) VALUES ('leads', 'role/1', 'leads', '[\"oversee\"]', 0)").run();
  db.prepare(
    `INSERT INTO work_project_settings (project, mode, acceptance, offers, review_separation, review_trust, team, limits, updated_at)
     VALUES ('p', 'ask', 'owner', 'owner', 'session', 'corroborated', 'off', '{}', 1)`,
  ).run();
  for (const id of ["delivered", "waiting", "purged"]) message(id, "held");
  for (const id of ["ended", "live"]) leads(id);
  trusts("trusted");
  db.exec("INSERT INTO agent_pair_approvals VALUES ('a', 'kept', 1), ('a', 'revoked', 1)");
  db.exec(
    "INSERT INTO workstreams (id, project, name, position, state, revision, created_at, updated_at) VALUES ('w', 'p', 'First name', 0, 'active', 1, 1, 1)",
  );
  const first = ask();
  await copyLedger(file("ledger.db"), file("then.db"));

  now += 1000;
  db.exec("UPDATE agent_messages SET state = 'observed' WHERE id = 'delivered'; DELETE FROM agent_messages WHERE id = 'purged'");
  message("new", "held");
  db.exec("UPDATE work_designations SET state = 'ended', reason = 'revoked', ended_at = 2 WHERE id = 'ended'");
  leads("since");
  db.exec("DELETE FROM knowledge_trust_rules WHERE enrollment = 'trusted'; UPDATE knowledge_trust SET mode = 'manual', revision = 1");
  db.exec("DELETE FROM agent_pair_approvals WHERE session_b = 'revoked'; INSERT INTO agent_pair_approvals VALUES ('a', 'since', 2)");
  db.exec("INSERT INTO agent_access_revocations VALUES ('session:claude:ended', 2, NULL)");
  db.exec("UPDATE workstreams SET name = 'Second name', revision = 2 WHERE id = 'w'");
  ops.step(first.id, secret, first.use, "task.B.preparer");
  ops.end(first.id, secret);
  const second = ask();
  ops.step(second.id, secret, second.use, "task.B.preparer");
  await copyLedger(file("ledger.db"), file("now.db"));
  return { scope: t, file, db, ops, first, second, secret };
}
const list = (db: { prepare(sql: string): { all(): unknown[] } }, sql: string) => (db.prepare(sql).all() as object[]).map((r) => Object.values(r).join(" "));

test("an earlier ledger brings back content, and no permission, approval or message that is over", async (t) => {
  const a = await twoMoments(t);
  const rules = (file: string) => {
    const db = new DatabaseSync(file);
    const all = db
      .prepare("SELECT type, name, tbl_name, sql FROM sqlite_schema ORDER BY type, name")
      .all()
      .map((r) => ({ ...r }));
    db.close();
    return all;
  };
  const before = rules(a.file("then.db"));
  const changed = reconcile(a.file("then.db"), a.file("now.db"));
  assert.deepEqual(rules(a.file("then.db")), before, "all of its own rules are there again");
  assert.deepEqual(Object.fromEntries(lostBetween(a.file("now.db"), a.file("then.db")).map((l) => [l.what, [l.added, l.changed, l.removed]])), {
    "Messages between agents": [1, 0, 0],
    "Permissions of agents": [1, 0, 0],
    "Tasks, claims and reviews": [1, 0, 0],
    Workstreams: [0, 1, 0],
    // Agents add to these all the time, and nobody is asked again about it: so it is said also where nothing came yet.
    "Turns and what they changed": [0, 0, 0],
  });
  // The version that belongs to it opens it, and works with it under those rules.
  const db = openDb(a.file("then.db"));
  a.scope.after(() => {
    if (db.isOpen) db.close();
  });
  assert.deepEqual(list(db, "SELECT id, state FROM agent_messages ORDER BY id"), ["delivered observed", "waiting held"]);
  assert.deepEqual(list(db, "SELECT id, state FROM work_designations ORDER BY id"), ["ended ended", "live live"]);
  assert.deepEqual(list(db, "SELECT session_b FROM agent_pair_approvals"), ["kept"]);
  assert.deepEqual(list(db, "SELECT subject FROM agent_access_revocations"), ["session:claude:ended"]);
  assert.deepEqual([list(db, "SELECT mode FROM knowledge_trust"), list(db, "SELECT * FROM knowledge_trust_rules")], [["manual"], []]);
  assert.deepEqual(list(db, "SELECT paused FROM team_pause"), ["1"], "nobody is woken before the owner goes on");
  assert.deepEqual(list(db, "SELECT name FROM workstreams"), ["First name"], "content is as it was");
  assert.deepEqual(list(db, "SELECT count(*) FROM audit_log"), list(a.db, "SELECT count(*) FROM audit_log"), "the audit record has no gap");
  const ops = new Operations(db, () => 1_000_002_000);
  assert.throws(() => ops.step(a.first.id, a.secret, a.first.use, "task.B.receiver"), /ended/i, "what was ended since stays ended");
  assert.throws(() => ops.step(a.second.id, a.secret, a.second.use, "task.B.preparer"), /already/i, "a step that was used since stays used");
  assert.deepEqual(
    [changed.agent_messages, changed.work_designations, changed.operation_requests, changed.operation_steps, changed.workstreams],
    [2, 1, 2, 2, undefined],
  );
  db.close();
  assert.equal(inspect(a.file("then.db")).schema, inspect(a.file("now.db")).schema);
});

test("the digest of what could be lost changes with an update or a deletion too, and not with an approval or with usage", async (t) => {
  const a = await twoMoments(t);
  const first = fingerprint(a.file("now.db"));
  const after = async (sql: string) => {
    a.db.exec(`SAVEPOINT s; ${sql}`);
    a.db.exec("RELEASE s");
    await copyLedger(a.file("ledger.db"), a.file("next.db"));
    const next = fingerprint(a.file("next.db"));
    return Object.keys({ ...first, ...next }).filter((k) => first[k] !== next[k]);
  };
  a.ops.end(a.second.id, a.secret);
  assert.deepEqual(await after("INSERT INTO sessions (key, agent, session_id) VALUES ('claude:9', 'claude', '9')"), []);
  assert.deepEqual(await after("UPDATE workstreams SET name = 'Third name' WHERE id = 'w'"), ["Workstreams"]);
  assert.deepEqual(await after("DELETE FROM agent_messages WHERE id = 'new'"), ["Messages between agents", "Workstreams"]);
  assert.equal(kindOf("operation_requests").what, "Approvals of operations");
});

test("a row that refers to one made since brings it along, and one whose other end is gone goes too", (t) => {
  const at = tempDir(t, "ac-records-");
  const make = (name: string, sql: string) => {
    const db = new DatabaseSync(join(at, name));
    db.exec(`PRAGMA foreign_keys = OFF;
      CREATE TABLE workstreams (id TEXT PRIMARY KEY) WITHOUT ROWID;
      CREATE TABLE team_plans (id TEXT PRIMARY KEY, state TEXT CHECK (state IN (${name === "then.db" ? "'open', 'closed'" : "'open', 'closed', 'parked'"}))) WITHOUT ROWID;
      CREATE TABLE team_runs (id TEXT PRIMARY KEY, plan TEXT REFERENCES team_plans(id), stream TEXT REFERENCES workstreams(id)) WITHOUT ROWID;
      CREATE TABLE organize_places (id TEXT PRIMARY KEY, run TEXT REFERENCES team_runs(id));
      ${name === "then.db" ? "CREATE TABLE team_former (id TEXT); INSERT INTO team_former VALUES ('x');" : ""}
      ${sql}`);
    db.close();
    return join(at, name);
  };
  const then = make(
    "then.db",
    `INSERT INTO workstreams VALUES ('s1'); INSERT INTO team_plans VALUES ('p1', 'open'), ('p2', 'open'); INSERT INTO team_runs VALUES ('r1', 'p1', 's1'), ('r2', 'p2', NULL), ('gone', 'p1', NULL);
     INSERT INTO organize_places VALUES ('a', 'r1'), ('b', 'gone')`,
  );
  const now = make(
    "now.db",
    `INSERT INTO workstreams VALUES ('s1'), ('s2'); INSERT INTO team_plans VALUES ('p1', 'closed'), ('p2', 'parked'), ('p3', 'open'), ('p4', 'open');
     INSERT INTO team_runs VALUES ('r1', 'p3', 's2'), ('r2', 'p2', NULL); INSERT INTO organize_places VALUES ('a', 'r1')`,
  );
  reconcile(then, now);
  const db = new DatabaseSync(then);
  // p2 has a state that version has no word for. So it isn't there, and what hangs on it isn't either.
  assert.deepEqual(list(db, "SELECT * FROM team_plans"), ["p1 closed", "p3 open"]);
  assert.deepEqual(list(db, "SELECT * FROM team_runs"), ["r1 p3 s2"]);
  assert.deepEqual(list(db, "SELECT * FROM organize_places"), ["a r1"]);
  assert.deepEqual(list(db, "SELECT * FROM team_former"), [], "nothing says any more whether these hold");
  assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
  db.close();
});

/** Writes past the ledger's own triggers, which are about how a thing comes to be. They are put back as they were. */
function past(db: ReturnType<typeof openDb>, write: () => void) {
  const triggers = db.prepare("SELECT name, sql FROM sqlite_schema WHERE type = 'trigger'").all() as Array<{ name: string; sql: string }>;
  for (const { name } of triggers) db.exec(`DROP TRIGGER ${name}`);
  write();
  for (const { sql } of triggers) db.exec(sql);
}
/** What development coordination has on record of one branch: a used retry, a failure with its count, a notice, settings. */
const DEVELOPMENT = `
  INSERT INTO development_projects VALUES ('p', 'coordinate', '{}', 3, 1);
  INSERT INTO development_branches (id, project, ref, session, source, state, commit_id, tree, files, committed_at, changed_at, seen_at)
    VALUES ('db-1', 'p', 'one', 'claude:1', 'registered', 'active', 'c', 't', 1, 1, 1, 1);
  INSERT INTO development_reruns VALUES ('p', 'github', '7', 1, 'asked', 1);
  INSERT INTO development_failures (id, project, branch, source, name, first_commit, commit_id, run, attempt, class, why, corrections, state, opened_at, at)
    VALUES ('df-1', 'p', 'db-1', 'github', 'CI / tests', 'c', 'c', '7', 1, 'regression', 'w', 2, 'correcting', 1, 1);
  INSERT INTO development_notices (id, project, session, kind, about, key, branches, facts, state, at, settled_at)
    VALUES ('dn-1', 'p', 'claude:1', 'ci-failed', 'df-1', 'k', '["one"]', '{}', 'seen', 1, 1);`;

// Reported by the second independent review: a retry that was made could be made again after going back to a version
// without the table for it, and forward again.
test("what stays survives a version that has no place for it, and comes back with the next one that has", async (t) => {
  const at = tempDir(ending(t), "ac-records-");
  const [file, former] = [(name: string) => join(at, name), MIGRATIONS.filter((m) => m.version <= 50)];
  openDb(file("then.db"), former).close();
  await copyLedger(file("then.db"), file("now.db"));
  const db = openDb(file("now.db"));
  db.exec(DEVELOPMENT);
  db.close();
  mkdirSync(file("work"));
  const first = await restoredLedger(file("then.db"), file("now.db"), file("work"), at);
  assert.deepEqual(
    [first.aside, first.lost.map((l) => [l.what, l.added, l.changed, l.removed, l.again, l.ongoing])],
    [
      { "Development coordination": 4 },
      [
        ["Development coordination", 1, 0, 0, false, false],
        ["Turns and what they changed", 0, 0, 0, false, true],
      ],
    ],
  );
  // The settings let the engine run commands, so like any permission they are given again, and not brought back. That is
  // a loss the owner is shown, and asked about again when it grows.
  const more = new DatabaseSync(file("now.db"));
  more.exec("INSERT INTO development_projects VALUES ('q', 'observe', '{}', 1, 1)");
  more.close();
  assert.notEqual(fingerprint(file("now.db"))["Development coordination"], first.scope["Development coordination"]);

  // The earlier version runs on it, and later one that knows the tables again.
  renameSync(join(file("work"), KEPT), file(KEPT));
  const earlier = openDb(join(file("work"), LEDGER), former);
  assert.throws(() => earlier.prepare("SELECT * FROM development_reruns"), /no such table/);
  assert.deepEqual(bringBack(earlier, at), {}, "a version without a place for them leaves them where they are");
  earlier.close();
  // Another restoration in between keeps what is still aside.
  mkdirSync(file("again"));
  assert.deepEqual((await restoredLedger(file("then.db"), join(file("work"), LEDGER), file("again"), at)).aside, { "Development coordination": 4 });
  const later = openDb(join(file("work"), LEDGER));
  const back = { development_branches: 1, development_failures: 1, development_notices: 1, development_reruns: 1 };
  assert.deepEqual(bringBack(later, at), back);
  assert.deepEqual(bringBack(later, at), {}, "once");
  assert.deepEqual(list(later, "SELECT run, attempt, state FROM development_reruns"), ["7 1 asked"]);
  assert.deepEqual(list(later, "SELECT corrections, state FROM development_failures"), ["2 correcting"]);
  assert.deepEqual(list(later, "SELECT count(*) FROM development_projects"), ["0"]);
  assert.throws(() => later.exec("UPDATE development_failures SET corrections = 0"), /keeps the count/, "the ledger's own rules are there");
  later.close();
  // One that can't come back stops the engine: going on without it would allow again what was used.
  const spoilt = new DatabaseSync(join(file("again"), KEPT));
  spoilt.exec("UPDATE rows_1 SET project = NULL; UPDATE rows_2 SET project = NULL; UPDATE rows_3 SET project = NULL; UPDATE rows_4 SET project = NULL");
  spoilt.close();
  const other = openDb(file("fresh.db"));
  assert.throws(() => bringBack(other, file("again")), /can't be brought back: .*kept-records\.db/);
  assert.deepEqual(list(other, "SELECT count(*) FROM development_branches"), ["0"], "all or nothing");
  other.close();
  assert.ok(existsSync(join(file("again"), KEPT)));
});

// Schema 51, which came to main while this was in review.
test("what a run did without asking still counts after a restoration, and it does nothing more until the owner allows it again", async (t) => {
  const at = tempDir(ending(t), "ac-records-");
  const file = (name: string) => join(at, name);
  /** Everything from before: two runs led by session 1, a policy for the first one, and one act under it. */
  const before = (db: ReturnType<typeof openDb>, autonomy: boolean) =>
    past(db, () => {
      db.exec(`
        INSERT INTO work_roles (id, schema, label, actions, exclusive) VALUES ('leads', 'role/1', 'leads', '["oversee"]', 0);
        INSERT INTO work_designations (id, project, session, integration, role, label, schema, actions, exclusive, state, created_at)
          VALUES ('d1', 'p', 'claude:1', 'claude', 'leads', 'leads', 'role/1', '["oversee"]', 0, 'live', 1),
                 ('d2', 'q', 'claude:2', 'claude', 'leads', 'leads', 'role/1', '["oversee"]', 0, 'live', 1);
        INSERT INTO team_runs (id, project, leader, goal, state, turn_limit, started_at)
          VALUES ('r1', 'p', 'd1', 'A goal', 'running', 10, 1), ('r2', 'q', 'd2', 'A goal', 'running', 10, 1);
        INSERT INTO sessions (key, agent, session_id) VALUES ('claude:1', 'claude', '1');`);
      if (autonomy)
        db.exec(`
          INSERT INTO team_autonomy_standbys VALUES ('d2', 'r2', 1);
          INSERT INTO team_autonomy (run, revision, written_at, until, grace_ms, acts_max) VALUES ('r1', 1, 1, 80000000, 60000, 2);
          INSERT INTO session_access VALUES ('claude:1', 'read-only');`);
    });
  /** Since then: acts, a second policy, a stand-in made for one run, and a session that was allowed to write. */
  const since = (db: ReturnType<typeof openDb>) => {
    past(db, () =>
      db.exec(`
        INSERT OR IGNORE INTO team_autonomy (run, revision, written_at, until, grace_ms, acts_max) VALUES ('r1', 1, 1, 80000000, 60000, 2);
        INSERT INTO team_autonomy (run, revision, written_at, until, grace_ms, acts_max) VALUES ('r2', 1, 5, 80000000, 60000, 2);
        INSERT INTO team_autonomy_acts (run, revision, kind, reason, at) VALUES ('r1', 1, 'end-claim', 'Gone.', 6), ('r1', 1, 'failover', 'Gone.', 7);
        INSERT INTO work_designations (id, project, session, integration, role, label, schema, actions, exclusive, state, created_at)
          VALUES ('standby', 'p', 'claude:3', 'claude', 'leads', 'leads', 'role/1', '["oversee"]', 0, 'live', 7);
        INSERT INTO team_autonomy_standbys VALUES ('standby', 'r1', 7);
        UPDATE team_runs SET leader = 'standby' WHERE id = 'r1';
        UPDATE team_runs SET state = 'ended', reason = 'stopped', ended_at = 8 WHERE id = 'r2';
        INSERT INTO team_run_ends VALUES ('r2', 40);
        INSERT INTO team_waits (claim, task, kind, began, until) VALUES ('c1', 't1', 'ci', 7, 9);
        INSERT INTO desktop_only_agents VALUES ('codex');
        INSERT OR REPLACE INTO session_access VALUES ('claude:1', 'write');`),
    );
  };
  const says = (db: ReturnType<typeof openDb>) => ({
    acts: list(db, "SELECT run, revision, kind FROM team_autonomy_acts ORDER BY seq"),
    policies: list(db, "SELECT run, revision, withdrawn_at IS NOT NULL FROM team_autonomy ORDER BY run"),
    ends: list(db, "SELECT * FROM team_run_ends"),
    waits: list(db, "SELECT claim, kind FROM team_waits"),
    agents: list(db, "SELECT * FROM desktop_only_agents"),
  });
  const stayed = { acts: ["r1 1 end-claim", "r1 1 failover"], policies: ["r1 1 1", "r2 1 1"], ends: ["r2 40"], waits: ["c1 ci"], agents: ["codex"] };
  /** A designation that was made for one run never stands without saying so: it would lead the whole project. */
  const unbound =
    "SELECT id FROM work_designations d WHERE id IN ('standby', 'd2') AND NOT EXISTS (SELECT 1 FROM team_autonomy_standbys WHERE designation = d.id)";
  const allows = (db: ReturnType<typeof openDb>) =>
    db.exec("INSERT INTO team_autonomy_acts (run, revision, kind, reason, at) VALUES ('r1', 1, 'failover', 'Gone.', 9)");

  // To an earlier moment of the same version.
  const db = openDb(file("ledger.db"));
  before(db, true);
  await copyLedger(file("ledger.db"), file("then.db"));
  since(db);
  db.close();
  reconcile(file("then.db"), file("ledger.db"));
  const there = openDb(file("then.db"));
  assert.deepEqual([says(there), list(there, "SELECT * FROM session_access"), list(there, unbound)], [stayed, ["claude:1 write"], []]);
  assert.equal(Number(there.prepare("SELECT paused FROM team_pause").get()?.paused), 1);
  // Also once Team goes on: the policy ended with the restoration.
  there.exec("UPDATE team_pause SET paused = 0");
  assert.throws(() => allows(there), /No policy allows this now/);
  there.close();

  // To a version from before 51, and to this one again.
  const former = MIGRATIONS.filter((m) => m.version <= 50);
  const old = openDb(file("old.db"), former);
  before(old, false);
  await copyLedger(file("old.db"), file("now.db"));
  old.close();
  const now = openDb(file("now.db"));
  since(now);
  now.close();
  mkdirSync(file("work"));
  await restoredLedger(file("old.db"), file("now.db"), file("work"), at);
  renameSync(join(file("work"), KEPT), file(KEPT));
  const again = openDb(join(file("work"), LEDGER));
  bringBack(again, at);
  // The upgrade to 51 writes two of these itself, for what a ledger has from before: a session of which it isn't known
  // whether it could write, and a run that ended (docs/team-report.md, "Limit"). There its word stands.
  assert.deepEqual([says(again), list(again, "SELECT * FROM session_access")], [{ ...stayed, ends: ["r2 0"] }, ["claude:1 unknown"]]);
  assert.deepEqual(list(again, "SELECT id FROM work_designations ORDER BY id"), ["d1", "d2"], "and nobody leads who was named since");
  again.exec("UPDATE team_pause SET paused = 0");
  assert.throws(() => allows(again), /No policy allows this now/);
  again.close();
});

test("a column the earlier version doesn't have is kept too, and an upgrade says what it takes out or rewrites", async (t) => {
  const at = tempDir(ending(t), "ac-records-");
  const make = (name: string, sql: string) => {
    const db = new DatabaseSync(join(at, name));
    db.exec(sql);
    db.close();
    return join(at, name);
  };
  const steps = "CREATE TABLE operation_steps (operation TEXT, use TEXT, step TEXT";
  const then = make("then.db", `${steps}); INSERT INTO operation_steps VALUES ('o', 'u', 's')`);
  const now = make("now.db", `${steps}, spent TEXT); INSERT INTO operation_steps VALUES ('o', 'u', 's', 'at noon'), ('o', 'v', 's', NULL)`);
  mkdirSync(join(at, "to"));
  assert.deepEqual((await restoredLedger(then, now, join(at, "to"), at)).aside, { "Approvals of operations": 1 });
  const db = new DatabaseSync(join(at, "to", LEDGER));
  db.exec("ALTER TABLE operation_steps ADD COLUMN spent TEXT");
  assert.deepEqual(bringBack(db, join(at, "to")), { operation_steps: 1 });
  assert.deepEqual(list(db, "SELECT use, spent FROM operation_steps ORDER BY use"), ["u at noon", "v "]);
  db.close();

  // A version in between that has a place for one of two columns only: the other waits on, also for a whole table.
  const two = make(
    "two.db",
    `${steps}, spent TEXT, by TEXT, PRIMARY KEY (operation, use)); INSERT INTO operation_steps VALUES ('o', 'u', 's', 'at noon', 'x')`,
  );
  for (const [name, table] of [
    ["columns", `${steps}, PRIMARY KEY (operation, use)); INSERT INTO operation_steps VALUES ('o', 'u', 's')`],
    ["table", "CREATE TABLE other (id)"],
  ] as const) {
    const earlier = make(`${name}.db`, table);
    const to = join(at, name);
    mkdirSync(to);
    await restoredLedger(earlier, two, to, at);
    const back = new DatabaseSync(join(to, LEDGER));
    back.exec(name === "table" ? `${steps}, spent TEXT, PRIMARY KEY (operation, use))` : "ALTER TABLE operation_steps ADD COLUMN spent TEXT");
    assert.deepEqual(bringBack(back, to), { operation_steps: 1 }, name);
    assert.deepEqual([list(back, "SELECT * FROM operation_steps"), bringBack(back, to)], [["o u s at noon"], {}], name);
    back.exec("UPDATE operation_steps SET spent = 'later'; ALTER TABLE operation_steps ADD COLUMN by TEXT");
    assert.deepEqual(bringBack(back, to), { operation_steps: 1 }, name);
    assert.deepEqual([list(back, "SELECT * FROM operation_steps"), bringBack(back, to)], [["o u s later x"], {}], "and only that one");
    back.close();
  }

  const before = make(
    "before.db",
    "CREATE TABLE agent_messages (id INTEGER PRIMARY KEY, text TEXT, note TEXT); INSERT INTO agent_messages VALUES (1, 'a', NULL), (2, 'b', 'n'), (3, 'c', NULL); CREATE TABLE team_runs (id TEXT PRIMARY KEY); INSERT INTO team_runs VALUES ('r'); CREATE TABLE workstreams (id TEXT PRIMARY KEY); INSERT INTO workstreams VALUES ('w')",
  );
  const after = make(
    "after.db",
    "CREATE TABLE agent_messages (id INTEGER PRIMARY KEY, text TEXT); INSERT INTO agent_messages VALUES (2, 'b'), (3, 'C'), (4, 'new'); CREATE TABLE workstreams (id TEXT PRIMARY KEY, more TEXT); INSERT INTO workstreams VALUES ('w', 'x')",
  );
  assert.deepEqual(
    rewritten(before, after).map((u) => [u.what, u.gone, u.changed]),
    [
      ["Messages between agents", 1, 2],
      ["Team runs", 1, 0],
    ],
  );
});
