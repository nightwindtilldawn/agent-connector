// What an earlier ledger must not bring back (src/deployment/reconcile.ts), on the real ledger with all of its own rules.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { existsSync, mkdirSync, renameSync, rmSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { Worker } from "node:worker_threads";
import { type Db, openDb } from "../src/db.ts";
import { NARROWER } from "../src/deployment/allowed.ts";
import { copyLedger, inspect, KEPT, LEDGER, schemaOf, tablesOf } from "../src/deployment/checkpoint.ts";
import { bringBack } from "../src/deployment/kept.ts";
import { restoredLedger } from "../src/deployment/plan.ts";
import { fingerprint, kindOf, lostBetween, NOTED, reconcile, rewritten, type Rule, ruleOf } from "../src/deployment/reconcile.ts";
import { ProjectTrust } from "../src/knowledge/project-trust.ts";
import { MIGRATIONS } from "../src/migrations.ts";
import { Operations } from "../src/operations.ts";
import { keepReset, providerStop } from "../src/team-provider-stops.ts";
import { ending } from "./development-repo.ts";
import { tempDir } from "./temp-dir.ts";

/**
 * What becomes of each table, by name. The rules go by how a name begins, so a new table can fall under one that nobody
 * chose for it: that is how seven tables with an authority, its spent acts and two version counters came to be treated
 * as grants. A new table is therefore named here too, once somebody has thought about it, with a test of what it does.
 * If a row of it can come to allow more or less, it belongs in src/deployment/allowed.ts too, and if it bars, in BARS.
 * The rows of the others whose present state is kept are about one thing: a message, a claim, a turn, a finding. What names
 * somebody for a task is settled in src/deployment/tasks.ts.
 */
const PLACED: Record<Rule | "as now, and no more than then", string> = {
  stays: `agent_access_revocations agent_pair_manual agent_projects_unregistered audit_log billing_included_pending billing_policy
    billing_gateway_prompts billing_gateway_statements billing_gateway_usage
    billing_request_holds billing_tasks codex_question_receipts desktop_only_agents development_branches development_checks development_failures
    development_integrations development_notices development_reruns development_runs development_targets initiative_suppression organize_calls
    knowledge_access_epochs knowledge_context_attempts knowledge_context_offers knowledge_context_slots knowledge_read_debits
    knowledge_trust_events knowledge_trust_exclusions message_purge_cleanup operation_requests operation_steps owner_reply_receipts session_access
    team_arbitrations team_autonomy team_autonomy_acts team_coordination team_coordination_acts team_coordination_approvals team_coordination_parts
    team_coordination_requests team_escalations team_handoffs team_membership team_plan_calls team_review_holds team_review_rounds team_run_ends team_run_events
    team_target_events team_turn_revisions team_waits team_worker_grants team_worker_history team_worker_requests work_agent_requests work_agent_writes
    work_delegations work_designation_ids work_events work_offer_ids work_policy_decisions work_review_ids work_scope_endings work_scope_serial
    work_task_history`,
  "as now": `agent_exchange_participants agent_messages agent_pair_approvals agent_project_folders development_merges
    development_overlaps development_resolutions initiative_associations initiative_audience initiative_incarnations
    initiative_intake initiative_proposals initiative_publications initiative_roots knowledge_candidate_requests
    knowledge_candidates knowledge_enrollments knowledge_read_items knowledge_read_units knowledge_revisions
    knowledge_session_records knowledge_session_scopes team_autonomy_standbys team_blockers team_blockers_facts
    team_blockers_written team_blockers_written_as team_circles team_delivery_bindings team_delivery_resolutions team_folder_looks
    team_hold_folders team_hold_gaps team_hold_marks team_offer_attempts team_pause team_plan_asks team_plan_texts team_plans
    team_prompt_handoffs team_quiet_turns team_review_levels team_run_tasks team_sightings team_stalls team_task_strays team_task_work
    team_turn_checks team_turns team_unbound_places team_wake_attempts team_wake_causes team_wake_clock team_wakes
    work_claim_notes work_claim_requests work_claims
    work_designations work_guidelines work_offers work_proposals work_reviews work_roles work_tasks`,
  "as now, and no more than then": `agent_contact_consents agent_exchanges agent_project_directions development_projects knowledge_read_collections
    knowledge_read_settings knowledge_trust knowledge_trust_rules native_startup team_execution team_runs
    work_project_settings work_task_scopes`,
  "as then": `events files organize_revision organized_workstreams plan_reports registry_head registry_observation
    registry_reference registry_snapshot session_files session_places session_purposes session_reminders sessions team_priorities team_provider_resets turn_changes turn_marks
    turn_record_claims turn_records workstream_batches workstream_bindings workstream_import_entries workstream_import_groups
    workstream_imports workstream_initiative_members workstream_initiative_names workstream_revision workstream_session_choices
    workstream_session_matches workstream_sightings workstream_task_placements workstreams team_workstream_notes`,
};
test("every table of the ledger has the place in a restoration that somebody chose for it", () => {
  const db = openDb(":memory:");
  const tables = tablesOf(db as unknown as DatabaseSync);
  db.close();
  const placed = new Map(Object.entries(PLACED).flatMap(([rule, names]) => names.split(/\s+/).map((name) => [name, rule] as const)));
  const done = (t: string) => (NARROWER[t] ? `${ruleOf(t)}, and no more than then` : ruleOf(t));
  const other = tables.filter((t) => done(t) !== placed.get(t)).map((t) => `${t}: ${done(t)} in the code, ${placed.get(t) ?? "nothing"} by choice`);
  assert.deepEqual(other, [], "Say in src/deployment/reconcile.ts what a restoration does with these, and here that it was thought about.");
  assert.deepEqual(
    [...placed.keys()].filter((t) => !tables.includes(t)),
    [],
    "no such table any more",
  );
});

test("a record that stays goes with a grant that went only where that is meant", () => {
  const db = openDb(":memory:");
  const found = tablesOf(db as unknown as DatabaseSync).flatMap((table) => {
    const parents = db.prepare('SELECT DISTINCT "table" AS parent FROM pragma_foreign_key_list(?)').all(table) as Array<{ parent: string }>;
    // One whose parent is written down with it needs nothing more: a role comes along as one that is over.
    const lost = parents.filter((p) => ruleOf(p.parent) === "as now" && !NOTED.some((n) => n.into === p.parent && n.with === table));
    return ruleOf(table) === "stays" ? lost.map((p) => `${table} of ${p.parent}`) : [];
  });
  db.close();
  // The ledger does the same when that one ends: its own rules delete these with it.
  const meant = ["knowledge_trust_events of knowledge_trust", "knowledge_trust_exclusions of knowledge_trust", "owner_reply_receipts of team_prompt_handoffs"];
  assert.deepEqual(found.sort(), meant, "Such a record is lost with a grant that was given since. Say how it is kept, or here that it needn't be.");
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

test("a row that refers to content made since brings it along, no row brings a grant along, and one whose other end is gone goes too", (t) => {
  const at = tempDir(t, "ac-records-");
  const make = (name: string, sql: string) => {
    const db = new DatabaseSync(join(at, name));
    db.exec(`PRAGMA foreign_keys = OFF;
      CREATE TABLE workstreams (id TEXT PRIMARY KEY) WITHOUT ROWID;
      CREATE TABLE team_plans (id TEXT PRIMARY KEY, state TEXT CHECK (state IN (${name === "then.db" ? "'open', 'closed'" : "'open', 'closed', 'parked'"}))) WITHOUT ROWID;
      CREATE TABLE team_wakes (id TEXT PRIMARY KEY, plan TEXT REFERENCES team_plans(id), stream TEXT REFERENCES workstreams(id)) WITHOUT ROWID;
      CREATE TABLE organize_places (id TEXT PRIMARY KEY, wake TEXT REFERENCES team_wakes(id));
      CREATE TABLE operation_steps (id TEXT PRIMARY KEY, plan TEXT REFERENCES team_plans(id), stream TEXT REFERENCES workstreams(id)) WITHOUT ROWID;
      ${name === "then.db" ? "CREATE TABLE team_former (id TEXT); INSERT INTO team_former VALUES ('x');" : ""}
      ${sql}`);
    db.close();
    return join(at, name);
  };
  const then = make(
    "then.db",
    `INSERT INTO workstreams VALUES ('s1'); INSERT INTO team_plans VALUES ('p1', 'open'), ('p2', 'open'); INSERT INTO team_wakes VALUES ('r1', 'p1', 's1'), ('r2', 'p2', NULL), ('r3', 'p1', NULL), ('gone', 'p1', NULL);
     INSERT INTO organize_places VALUES ('a', 'r1'), ('b', 'gone'); INSERT INTO operation_steps VALUES ('x', 'p1', NULL)`,
  );
  const now = make(
    "now.db",
    `INSERT INTO workstreams VALUES ('s1'), ('s2'), ('s3'); INSERT INTO team_plans VALUES ('p1', 'closed'), ('p2', 'parked'), ('p3', 'open'), ('p4', 'open');
     INSERT INTO team_wakes VALUES ('r1', 'p1', 's2'), ('r2', 'p2', NULL), ('r3', 'p3', NULL); INSERT INTO organize_places VALUES ('a', 'r1');
     INSERT INTO operation_steps VALUES ('x', 'p1', 's3'), ('y', 'p4', NULL)`,
  );
  reconcile(then, now);
  const db = new DatabaseSync(then);
  // p2 has a state that version has no word for. So it isn't there, and what hangs on it isn't either.
  assert.deepEqual(list(db, "SELECT * FROM team_plans"), ["p1 closed"], "p3 and p4 were given since: neither what waits nor a record gives them again");
  assert.deepEqual(list(db, "SELECT * FROM team_wakes"), ["r1 p1 s2"]);
  assert.deepEqual(list(db, "SELECT * FROM operation_steps"), ["x p1 s3"]);
  assert.deepEqual(list(db, "SELECT * FROM workstreams"), ["s1", "s2", "s3"], "content is brought along");
  assert.deepEqual(list(db, "SELECT * FROM organize_places"), ["a r1"]);
  assert.deepEqual(list(db, "SELECT * FROM team_former"), [], "nothing says any more whether these hold");
  assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
  db.close();
});

// The history of a project's trust stays, and it refers to the trust. So it brought back one that was given since.
test("a project that is trusted since isn't trusted after a restoration, and what was taken away since stays away", async (t) => {
  const at = tempDir(ending(t), "ac-records-");
  const file = (name: string) => join(at, name);
  const unit = (sessionId: string) => ({ agent: "claude", sessionId }) as const;
  const db = openDb(file("ledger.db"));
  const trust = new ProjectTrust(db);
  const decides = async (what: () => void, copy: string) => {
    db.exec("BEGIN");
    what();
    db.exec("COMMIT");
    await copyLedger(file("ledger.db"), file(copy));
  };
  const trusts = (enrollment: string) => {
    db.prepare("INSERT INTO knowledge_enrollments (id, root, enrolled_at) VALUES (?, ?, 1)").run(enrollment, `C:/${enrollment}`);
    trust.save(enrollment, 0, "project", [{ agent: "claude", profile: "full", read: true, contribute: true }]);
  };
  await copyLedger(file("ledger.db"), file("untrusted.db"));
  await decides(() => trusts("first"), "trusted.db");
  await decides(() => trust.exclude("first", unit("1")), "excluded.db");
  await decides(() => {
    db.exec("UPDATE knowledge_enrollments SET withdrawn_at = 2 WHERE id = 'first'");
    trusts("second");
  }, "another.db");
  db.close();
  const says = async (then: string, now: string) => {
    await copyLedger(file(then), file("back.db"));
    reconcile(file("back.db"), file(now));
    const back = openDb(file("back.db"));
    const found = [
      list(back, "SELECT id FROM knowledge_enrollments WHERE withdrawn_at IS NULL"),
      list(back, "SELECT enrollment, mode FROM knowledge_trust"),
      list(back, "SELECT DISTINCT enrollment FROM knowledge_trust_events"),
    ];
    const reads = found[1]!.length ? ["1", "2"].filter((id) => !new ProjectTrust(back).check("first", unit(id)).excluded) : [];
    back.close();
    rmSync(file("back.db"));
    return [...found, reads];
  };
  assert.deepEqual(await says("untrusted.db", "trusted.db"), [[], [], [], []], "its history goes with it, as when the owner ends it");
  assert.deepEqual(await says("trusted.db", "another.db"), [[], [], [], []], "neither the one that was ended nor the one that came after it");
  assert.deepEqual(await says("trusted.db", "excluded.db"), [["first"], ["first project"], ["first"], ["2"]]);
});

test("a run isn't led by who was named since, and a session is in no run that it has no part in any more", async (t) => {
  const at = tempDir(ending(t), "ac-records-");
  const file = (name: string) => join(at, name);
  const db = openDb(file("ledger.db"));
  const leads = (id: string, session: string, scope: string) => `
    INSERT INTO work_designations (id, project, session, integration, role, label, schema, actions, exclusive, state, created_at, scope, scope_identity)
      VALUES ('${id}', 'p', '${session}', 'claude', 'leads', 'leads', 'role/1', '["propose"]', 0, 'live', 1, '${scope}', 'folder');`;
  const ends = (id: string) => `UPDATE work_designations SET state = 'ended', reason = 'replaced', ended_at = 2 WHERE id = '${id}';`;
  const runs = (id: string, leader: string, scope: string) => `
    INSERT INTO team_runs (id, project, leader, leader_scope, goal, state, turn_limit, started_at) VALUES ('${id}', 'p', '${leader}', '${scope}', 'A goal', 'running', 10, 1);`;
  const event = (run: string, to: string) => `
    INSERT INTO team_run_events (run, action, actor, detail, at) VALUES ('${run}', 'set-leader', 'owner', '{"to":"${to}"}', 2);`;
  // With the ledger's own rules at work: they write who is in which run, and the generations of a workstream's target.
  db.exec(`
    INSERT INTO work_roles (id, schema, label, actions, exclusive) VALUES ('leads', 'role/1', 'leads', '["propose"]', 0);
    INSERT INTO work_project_settings (project, mode, acceptance, limits, updated_at, team) VALUES ('p', 'ask', 'owner', '{}', 1, 'ask');
    INSERT INTO workstreams (id, project, name, position, state, revision, created_at, updated_at)
      VALUES ('one', 'p', 'One', 0, 'active', 1, 1, 1), ('two', 'p', 'Two', 1, 'active', 1, 1, 1), ('three', 'p', 'Three', 2, 'active', 1, 1, 1);
    INSERT INTO team_execution VALUES ('p', 'workstreams', 1);
    ${leads("d1", "claude:1", "one")} ${runs("r1", "d1", "one")} ${leads("d2", "claude:2", "two")} ${runs("r2", "d2", "two")}`);
  await copyLedger(file("ledger.db"), file("then.db"));
  // Session 3 takes the lead of the first run, and leads the third workstream too once it left that one.
  db.exec(`
    ${ends("d1")} ${leads("d3", "claude:3", "one")} UPDATE team_runs SET leader = 'd3' WHERE id = 'r1'; ${event("r1", "d3")}`);
  await copyLedger(file("ledger.db"), file("now.db"));
  const generation = (from: typeof db) => list(from, "SELECT max(seq) FROM team_target_events")[0];
  const before = Number(generation(db));
  db.close();
  reconcile(file("then.db"), file("now.db"));
  const back = openDb(file("then.db"));
  assert.deepEqual(list(back, "SELECT id, state FROM work_designations ORDER BY id"), ["d1 ended", "d2 live"]);
  assert.deepEqual(list(back, "SELECT id, coalesce(leader, 'nobody') FROM team_runs ORDER BY id"), ["r1 nobody", "r2 d2"], "as when a leader's role ends");
  assert.deepEqual(
    list(back, "SELECT session, coalesce(run, 'none'), coalesce(previous, 'none') FROM team_membership ORDER BY session"),
    ["claude:1 none r1", "claude:2 r2 none", "claude:3 none r1"],
    "and who was in it is on record",
  );
  assert.deepEqual(list(back, "SELECT run, action, detail FROM team_run_events"), ['r1 set-leader {"to":"d3"}'], "a history has no gap");
  assert.ok(Number(generation(back)) > before, "nothing that was read before the restoration is still up to date");
  // So the session can lead another run. While the ledger held it for the first one, that was refused.
  back.exec(`UPDATE team_pause SET paused = 0; ${leads("d4", "claude:3", "three")} ${runs("r3", "d4", "three")}`);
  assert.deepEqual(list(back, "SELECT session, run FROM team_membership WHERE session = 'claude:3'"), ["claude:3 r3"]);
  back.close();

  // Through a version that knows nothing of it: there the second run ends, and nobody writes down who left it.
  const former = MIGRATIONS.filter((m) => m.version < EXECUTION);
  openDb(file("old.db"), former).close();
  await copyLedger(file("old.db"), file("source.db"));
  mkdirSync(file("work"));
  await restoredLedger(file("source.db"), file("now.db"), file("work"), at);
  renameSync(join(file("work"), KEPT), file(KEPT));
  openDb(join(file("work"), LEDGER), former).close();
  const again = openDb(join(file("work"), LEDGER));
  bringBack(again, at);
  assert.deepEqual(
    list(again, "SELECT session, coalesce(run, 'none'), previous FROM team_membership ORDER BY session"),
    ["claude:1 none r1", "claude:2 none r2", "claude:3 none r1"],
    "no session is held for a run that isn't there",
  );
  assert.equal(generation(again), String(before), "and the generations go on from where they were");
  again.close();
});

/** The version that let runs go on beside each other, with the tables for who is in which one. */
const EXECUTION = MIGRATIONS.find((m) => m.up.toString().includes("teamExecutionSchema"))!.version;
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

// Found by the second independent review of 2 January 2027: the resets of now stayed with the turns of then. A new turn got
// the number of one that was gone, and was waited for until that one's reset, for less than no time.
test("the reset a stopped session waits for goes back with its turn, and is no other's that gets a number again", async (t) => {
  const at = tempDir(ending(t), "ac-records-resets-");
  const file = (name: string) => join(at, name);
  const began = 1_800_000_000_000;
  const stopped = (db: Db, n: number, reset: number | null) => {
    const ended = began + n * 60_000;
    const { lastInsertRowid } = db
      .prepare("INSERT INTO turn_records(session, started_at, ended_at, ended, closed_by, late) VALUES ('claude:1', ?, ?, 'usage-limit', 'log', 0)")
      .run(ended - 1000, ended);
    if (reset !== null) keepReset(db, "claude:1", ended, () => reset);
    return Number(lastInsertRowid);
  };
  const kept = (db: Db) => list(db, "SELECT session, turn, reset_at FROM team_provider_resets");
  const then = openDb(file("then.db"));
  assert.equal(stopped(then, 1, began + 90_000), 1);
  then.close();
  await copyLedger(file("then.db"), file("now.db"));
  const now = openDb(file("now.db"));
  assert.equal(stopped(now, 2, began + 150_000), 2);
  assert.deepEqual(kept(now), [`claude:1 2 ${began + 150_000}`]);
  now.close();
  mkdirSync(file("work"));
  await restoredLedger(file("then.db"), file("now.db"), file("work"), at);
  const back = openDb(join(file("work"), LEDGER));
  assert.deepEqual(kept(back), [`claude:1 1 ${began + 90_000}`]);
  // The next stop has the number of the one that is gone, and an account whose reset is an hour away.
  assert.equal(stopped(back, 10, null), 2);
  const ended = began + 600_000;
  const reset = ended + 3_600_000;
  const stop = providerStop(back, "claude:1", ended + 1, () => reset)!;
  assert.deepEqual([stop.turn, stop.reset, stop.wait], [2, reset, 3_660_000]);
  back.close();
});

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
