// What an earlier ledger must not bring back (src/deployment/reconcile.ts), on the real ledger with all of its own rules.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { openDb } from "../src/db.ts";
import { copyLedger, inspect, tablesOf } from "../src/deployment/checkpoint.ts";
import { fingerprint, kindOf, lostBetween, reconcile, ruleOf } from "../src/deployment/reconcile.ts";
import { Operations } from "../src/operations.ts";
import { ending } from "./development-repo.ts";
import { tempDir } from "./temp-dir.ts";

test("every table of the ledger has a place in a restoration", () => {
  const db = openDb(":memory:");
  const unplaced = tablesOf(db as unknown as DatabaseSync).filter((t) => ruleOf(t) === null);
  db.close();
  assert.deepEqual(unplaced, [], "Say in src/deployment/reconcile.ts whether a restoration may bring back earlier rows of these.");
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
