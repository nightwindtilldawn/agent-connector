// What a restoration makes of the project coordinator's records (ADR 0010, decision 12, and ADR 0012). Each test plays
// a coordinator, leaders and the owner through the engine's own code on a ledger file, takes a checkpoint in the middle,
// goes on, and puts the checkpoint back as src/deployment does. No agent runs, and every ledger is a temporary one.
import "./team/homes.ts";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, renameSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { pathToFileURL } from "node:url";
import { openDb } from "../src/db.ts";
import { copyLedger, KEPT, LEDGER } from "../src/deployment/checkpoint.ts";
import { bringBack } from "../src/deployment/kept.ts";
import { restoredLedger } from "../src/deployment/plan.ts";
import { MIGRATIONS } from "../src/migrations.ts";
import { TeamWakes } from "../src/team-wakes.ts";
import { ClaimError } from "../src/working-errors.ts";
import { type CoordinationWorld, code, codeOf, coordinationWorld, planTask, ROLE } from "./team-coordination-world.ts";

const root = mkdtempSync(join(tmpdir(), "ac-coordinator-rollback-"));
const sites: Site[] = [];
after(() => {
  for (const s of sites) s.stop();
  rmSync(root, { recursive: true, force: true });
});

/** The version before the coordinator's tables. */
const COORDINATOR = MIGRATIONS.find((m) => m.makes?.includes("team_coordination"))!.version;
const former = MIGRATIONS.filter((m) => m.version < COORDINATOR);
const ALL = {
  workstreams: {},
  leaders: { role: ROLE.lead, sessions: ["alpha:l2", "beta:l3", "beta:l4", "beta:spare"], endOpen: true },
  turns: {},
  plans: { claimsWithoutAsking: true },
  priority: {},
  dependencies: {},
};

/** One installation: its data folder, the engine that runs on it, checkpoints, and going back to one. */
class Site {
  readonly dir: string;
  world: CoordinationWorld;
  private n = 0;
  private open = true;
  constructor(name: string) {
    this.dir = join(root, name);
    mkdirSync(this.dir, { recursive: true });
    this.world = coordinationWorld(this.dir, { file: this.ledger });
    sites.push(this);
  }
  get ledger() {
    return join(this.dir, LEDGER);
  }
  /** A consistent copy of the ledger as it is now, as a checkpoint has one. */
  async checkpoint(): Promise<string> {
    const file = join(this.dir, `checkpoint-${++this.n}.db`);
    await copyLedger(this.ledger, file);
    return file;
  }
  stop() {
    if (this.open) this.world.db.close();
    this.open = false;
  }
  /** The engine starts: what waits beside the ledger comes back first, as src/compose.ts has it. The owner lets Team go on. */
  start(goesOn = true) {
    const db = openDb(this.ledger);
    const back = bringBack(db, this.dir);
    db.close();
    const at = this.world.time.now;
    this.world = coordinationWorld(this.dir, { file: this.ledger });
    this.open = true;
    this.world.time.now = Math.max(at, this.world.time.now) + 1000;
    if (goesOn) this.world.runs.resumeAll();
    return back;
  }
  /** Puts the checkpoint back with its data, while nothing runs. */
  async restore(checkpoint: string) {
    this.stop();
    const now = await this.checkpoint();
    const work = join(this.dir, `work-${this.n}`);
    mkdirSync(work);
    const made = await restoredLedger(checkpoint, now, work, this.dir);
    for (const end of ["", "-wal", "-shm"]) rmSync(this.ledger + end, { force: true });
    rmSync(join(this.dir, KEPT), { force: true });
    renameSync(join(work, LEDGER), this.ledger);
    if (existsSync(join(work, KEPT))) renameSync(join(work, KEPT), join(this.dir, KEPT));
    return made;
  }
  /** What the version before the coordinator does with the ledger: opens it, and is used for something else. */
  former(use: (db: ReturnType<typeof openDb>) => void = () => {}) {
    const db = openDb(this.ledger, former);
    assert.deepEqual(bringBack(db, this.dir), {}, "it has no place for them, and leaves them where they are");
    use(db);
    db.close();
  }
  rows(sql: string, ...params: string[]): string[] {
    return (this.world.db.prepare(sql).all(...params) as object[]).map((r) => Object.values(r).join(" "));
  }
}

/** Two workstreams with their own leaders and runs of 10 turns, and a coordinator with an authority over both. */
async function two(name: string, more: Record<string, unknown> = {}) {
  const s = new Site(name);
  const a = await s.world.workstream("Auth", "alpha:l1", 10);
  const b = await s.world.workstream("Mobile", "alpha:l2", 10);
  const coordinator = await s.world.appoint();
  s.world.grant([a.scope, b.scope], ALL, more);
  return { s, a, b, coordinator };
}
const refused = (answer: Record<string, unknown>) => (answer.ok === false ? answer.code : null);
const turns = (w: CoordinationWorld) => w.runs.turnsRevision(w.project);
const move = (w: CoordinationWorld, from: string, to: string, n: number, request?: string) =>
  w.act("move-turns", { from, to, turns: n, ...(request ? { request } : {}), seen: { turns: turns(w) } });

test("what the coordinator spent, did and was allowed stays on record after a restoration, and allows nothing any more", async () => {
  const { s, a, b } = await two("spent", { actsMax: 3 });
  assert.equal((await move(s.world, a.run.id, b.run.id, 1, "before")).ok, true);
  const then = await s.checkpoint();
  // Since then: another act under the same terms, and a new authority with its own.
  assert.equal((await move(s.world, a.run.id, b.run.id, 2, "since")).ok, true);
  s.world.grant([a.scope, b.scope], { turns: {} });
  assert.equal((await move(s.world, b.run.id, a.run.id, 1, "under-the-second")).ok, true);
  const form = s.world.coordination.view(s.world.project).version;
  const limits = () => s.rows("SELECT turn_limit FROM team_runs ORDER BY leader_scope = ? DESC", a.scope);
  const [before, total] = [limits(), s.world.runs.turnsAuthorized(s.world.project)];
  assert.deepEqual(before, ["8", "12"]);

  await s.restore(then);
  s.start();
  const w = s.world;
  assert.deepEqual(s.rows("SELECT request, revision FROM team_coordination_acts ORDER BY seq"), ["before 1", "since 1", "under-the-second 2"]);
  assert.deepEqual(s.rows("SELECT revision, withdrawn_at IS NOT NULL FROM team_coordination ORDER BY revision"), ["1 1", "2 1"], "both are over");
  // What Auth gave away since isn't back, and what Mobile got since it hasn't got: no more than then, and no more than now.
  const after = ["8", "11"];
  assert.deepEqual([limits(), w.runs.turnsAuthorized(w.project), total], [after, 19, 20]);
  const view = w.coordination.view(w.project);
  assert.equal(view.stands, false);
  // Nothing goes under either authority. A request that was made answers what it did, and does it no second time.
  assert.equal(refused(await move(w, a.run.id, b.run.id, 1)), "no-authority");
  const again = await w.act("move-turns", { request: "since", from: a.run.id, to: b.run.id, turns: 2, seen: { authority: 1, turns: Number.NaN } });
  assert.equal(refused(again), "request-reused", "and never as another request");
  assert.deepEqual(limits(), after);
  // A form from before can't put it back. The owner's next decision has the next number, which no act names yet.
  assert.equal(
    code(() => w.grant([a.scope], { turns: {} }, { expected: form })),
    "stale",
  );
  w.grant([a.scope, b.scope], { turns: {} }, { actsMax: 3 });
  assert.equal(w.coordination.view(w.project).authority?.revision, 3);
  assert.equal(w.coordination.view(w.project).actsUsed, 0);
  assert.equal((await move(w, a.run.id, b.run.id, 1)).ok, true, "a new decision allows what it says");
  s.stop();
});

test("a repeated request is answered from the record after a restoration, whichever side of the checkpoint it was made", async () => {
  const { s, a, b } = await two("repeated");
  const ask = (request: string) => ({
    act: "move-turns",
    request,
    reason: "Mobile is ahead.",
    seen: { authority: 1, turns: turns(s.world) },
    from: a.run.id,
    to: b.run.id,
    turns: 1,
  });
  const one = ask("one");
  const first = await s.world.call("alpha:coord", "team_coordinate", one);
  const then = await s.checkpoint();
  const two_ = ask("two");
  const second = await s.world.call("alpha:coord", "team_coordinate", two_);
  await s.restore(then);
  s.start();
  for (const [args, was] of [
    [one, first],
    [two_, second],
  ] as const) {
    const answer = await s.world.call("alpha:coord", "team_coordinate", args);
    assert.deepEqual([answer.ok, answer.repeated, answer.act], [true, true, was.act]);
  }
  assert.deepEqual(s.rows("SELECT turn_limit FROM team_runs ORDER BY leader_scope = ? DESC", a.scope), ["8", "11"], "nothing was moved again");
  s.stop();
});

test("what leaders asked the coordinator stays on record after a restoration and waits for nobody, also what a run started since asked", async () => {
  const { s, a, b } = await two("asked", { powers: { ...ALL, attention: {} } });
  const answered = await s.world.ask("alpha:l2", b.run, { kind: "decision" });
  assert.equal((await s.world.act("answer", { request: "said", asked: answered.asked, words: "Yes, drop it." })).state, "answered");
  const before = await s.world.ask("alpha:l1", a.run, { request: "before" });
  const then = await s.checkpoint();
  // Since then: Mobile's run ended and another began under the same leader, which asks for it under the same authority.
  s.world.runs.stop(b.run.id);
  const since = s.world.begin(b.scope, 5);
  const later = await s.world.ask("alpha:l2", since);
  assert.deepEqual([before.state, later.state], ["open", "open"]);

  await s.restore(then);
  s.start();
  const w = s.world;
  // The run started since is gone without having ended. Its request is kept, and lapses with the authority, which
  // the restoration ends: nobody is left that could answer it. The answer given before stays its author's.
  assert.deepEqual(s.rows("SELECT 1 FROM team_runs WHERE id = ?", since.id), []);
  assert.deepEqual(s.rows("SELECT id, state FROM team_coordination_requests ORDER BY created_at"), [
    `${answered.asked} answered`,
    `${before.asked} lapsed`,
    `${later.asked} lapsed`,
  ]);
  assert.deepEqual(s.rows("SELECT answer, answered_session FROM team_coordination_requests WHERE state = 'answered'"), ["Yes, drop it. alpha:coord"]);
  assert.equal(refused(await w.act("answer", { asked: before.asked, words: "Yes." })), "no-authority");
  assert.equal(refused(await w.ask("alpha:l1", w.runs.run(a.run.id)!)), "no-coordinator");
  // The same calls again answer from the record, and their ids are still taken.
  const again = await w.ask("alpha:l1", w.runs.run(a.run.id)!, { request: "before" });
  assert.deepEqual([again.repeated, again.asked, again.state], [true, before.asked, "lapsed"]);
  assert.equal(refused(await move(w, a.run.id, b.run.id, 1, "said")), "request-reused");
  s.stop();
});

test("a withdrawal since the checkpoint holds, and so does the removal of the coordinator", async () => {
  const withdrawn = await two("withdrawn");
  let then = await withdrawn.s.checkpoint();
  withdrawn.s.world.coordination.withdraw(withdrawn.s.world.project, withdrawn.s.world.coordination.view(withdrawn.s.world.project).version);
  const [when] = withdrawn.s.rows("SELECT withdrawn_at FROM team_coordination");
  await withdrawn.s.restore(then);
  withdrawn.s.start();
  assert.deepEqual(withdrawn.s.rows("SELECT withdrawn_at FROM team_coordination"), [when], "with the owner's own time");
  assert.equal(refused(await move(withdrawn.s.world, withdrawn.a.run.id, withdrawn.b.run.id, 1)), "no-authority");
  withdrawn.s.stop();

  const removed = await two("removed");
  then = await removed.s.checkpoint();
  removed.s.world.claims.removeDesignation(removed.coordinator);
  await removed.s.restore(then);
  removed.s.start();
  assert.deepEqual(removed.s.rows("SELECT state FROM work_designations WHERE id = ?", removed.coordinator), ["ended"]);
  assert.equal(refused(await move(removed.s.world, removed.a.run.id, removed.b.run.id, 1)), "not-coordinating");
  removed.s.stop();
});

test("a coordinator appointed since the checkpoint coordinates no more, and what it did is still told as its own", async () => {
  const s = new Site("appointed");
  const a = await s.world.workstream("Auth", "alpha:l1", 10);
  const b = await s.world.workstream("Mobile", "alpha:l2", 10);
  const then = await s.checkpoint();
  const coordinator = await s.world.appoint();
  s.world.grant([a.scope, b.scope], ALL);
  assert.equal((await move(s.world, a.run.id, b.run.id, 3, "moved")).ok, true);
  await s.world.propose("alpha:l1", a.run, a.scope);
  const plan = s.world.waiting(a.run.id);
  assert.equal((await s.world.act("approve-plan", { plan: plan.id, request: "approved", seen: { plan: plan.revision } })).ok, true);

  await s.restore(then);
  s.start();
  const w = s.world;
  assert.deepEqual(
    s.rows("SELECT session, state, reason FROM work_designations WHERE id = ?", coordinator),
    ["alpha:coord ended removed"],
    "its role is on record, and over",
  );
  assert.deepEqual(s.rows("SELECT request, session FROM team_coordination_acts ORDER BY seq"), ["moved alpha:coord", "approved alpha:coord"]);
  assert.deepEqual(s.rows("SELECT workstream, session FROM team_coordination_approvals"), [`${a.scope} alpha:coord`]);
  assert.equal(refused(await move(w, a.run.id, b.run.id, 1)), "not-coordinating");
  assert.equal(w.claims.directs({ principal: w.who("alpha:coord"), integration: "alpha" } as never), null);
  // Who approved a workstream's plan leads nothing there, though the plan's tasks went back.
  assert.equal(await codeOf(() => w.lead(a.scope, "alpha:coord")), "apart");
  // The owner can appoint one again, the same or another: the role that is over is in nobody's way.
  const again = await w.appoint();
  assert.notEqual(again, coordinator);
  w.grant([a.scope, b.scope], ALL);
  assert.equal(w.coordination.view(w.project).authority?.revision, 2);
  assert.equal((await move(w, a.run.id, b.run.id, 1)).ok, true);
  // Past retention the role that is over is still on record with the authority that names it, and housekeeping and
  // the board go on (the authority refers to it for good).
  const ended = Number(w.db.prepare("SELECT ended_at FROM work_designations WHERE id = ?").get(coordinator)?.ended_at);
  w.time.now = ended + 91 * 86_400_000;
  w.claims.sweep();
  assert.equal(w.claims.board().tasks.length >= 0, true);
  assert.deepEqual(s.rows("SELECT state FROM work_designations WHERE id = ?", coordinator), ["ended"]);
  assert.deepEqual(w.db.prepare("PRAGMA foreign_key_check").all(), []);
  s.stop();
});

/** A plan of Auth's run approved by the owner, and its one task claimed by a worker the plan names. */
async function worked(s: Site, a: { scope: string; run: { id: string; leader: string | null } }) {
  const w = s.world;
  await w.propose("alpha:l1", a.run, a.scope, [planTask("parse"), planTask("store")]);
  const plan = w.waiting(a.run.id);
  w.plans.approve(plan.id, plan.revision);
  return s.rows("SELECT task FROM team_run_tasks WHERE run = ? ORDER BY position", a.run.id) as [string, string];
}

test("who took part in a workstream since the checkpoint can't approve its plans after it", async () => {
  // Each took part in another way: led it, was named for a task and unnamed again, held a claim, and gave a review.
  const s = new Site("took-part");
  const a = await s.world.workstream("Auth", "alpha:l1", 10);
  const b = await s.world.workstream("Mobile", "alpha:l2", 10);
  const [task, other] = await worked(s, a);
  const then = await s.checkpoint();
  const w = s.world;
  w.runs.setAgent(task, "alpha:w1");
  w.runs.setAgent(task, null);
  w.db.exec("PRAGMA foreign_keys = OFF");
  const triggers = w.db.prepare("SELECT name, sql FROM sqlite_schema WHERE type = 'trigger' AND tbl_name IN ('work_claims', 'work_reviews')").all();
  for (const { name } of triggers as Array<{ name: string }>) w.db.exec(`DROP TRIGGER ${name}`);
  // Rows as the engine writes them for a claim that was released and a review that was given: how each comes about is
  // tested where it is made (test/working-claims.test.ts, test/working-reviews.test.ts).
  w.db
    .prepare(
      `INSERT INTO work_claims (id, task, project, session, integration, principal, trust, basis, state, progress, acquired_at, renewed_at, ended_at)
       VALUES ('c1', ?, ?, 'beta:w2', 'beta', '{}', 'corroborated', 'owner-approved', 'released', 'in_progress', 5, 5, 6)`,
    )
    .run(task, w.project);
  const review = w.db.prepare("SELECT name, \"notnull\" AS needed, dflt_value AS usual FROM pragma_table_info('work_reviews')").all() as Array<{
    name: string;
    needed: number;
    usual: string | null;
  }>;
  const values: Record<string, string | number> = {
    id: "v1",
    task: other,
    project: w.project,
    session: "beta:spare",
    integration: "beta",
    state: "ended",
    reason: "released",
    taken_at: 5,
    ended_at: 6,
  };
  const columns = review.filter((c) => c.name in values || (c.needed && c.usual === null));
  w.db.exec("PRAGMA ignore_check_constraints = ON");
  w.db
    .prepare(`INSERT INTO work_reviews (${columns.map((c) => c.name).join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`)
    .run(...columns.map((c) => values[c.name] ?? 1));
  for (const { sql } of triggers as Array<{ sql: string }>) w.db.exec(sql);
  await w.lead(a.scope, "beta:l3");
  await s.restore(then);
  s.start();
  assert.deepEqual(s.rows("SELECT count(*) FROM work_claims UNION ALL SELECT count(*) FROM work_reviews"), ["0", "0"], "the work itself went back");
  assert.deepEqual(s.rows("SELECT coalesce(leader, 'nobody') FROM team_runs WHERE id = ?", a.run.id), ["nobody"]);
  // The owner starts another run there, under the first leader, who proposes a plan. Each of the four is made coordinator,
  // and none may decide it.
  s.world.runs.stop(a.run.id);
  await s.world.lead(a.scope, "alpha:l1");
  const next = s.world.begin(a.scope, 5);
  assert.equal((await s.world.propose("alpha:l1", next, a.scope, [planTask("more")])).ok, true);
  const plan = s.world.waiting(next.id);
  for (const session of ["beta:l3", "alpha:w1", "beta:w2", "beta:spare"]) {
    const id = await s.world.appoint(session);
    s.world.grant([a.scope, b.scope], { plans: { claimsWithoutAsking: true } });
    assert.equal(refused(await s.world.act("approve-plan", { plan: plan.id, seen: { plan: plan.revision } }, session)), "apart", session);
    s.world.claims.removeDesignation(id);
  }
  // Somebody who had no part may.
  await s.world.appoint("beta:l4");
  s.world.grant([a.scope, b.scope], { plans: { claimsWithoutAsking: true } });
  assert.equal((await s.world.act("approve-plan", { plan: plan.id, seen: { plan: plan.revision } }, "beta:l4")).ok, true);
  s.stop();
});

test("who was named in a run that is gone can't approve either, also when somebody else was named afterwards", async () => {
  const s = new Site("run-gone");
  const a = await s.world.workstream("Auth", "alpha:l1", 10);
  const then = await s.checkpoint();
  // Another run since: two sessions are named for its tasks, and then not any more. Only the run's history knows of them.
  s.world.runs.stop(a.run.id);
  const since = { scope: a.scope, run: s.world.begin(a.scope, 5) };
  const [task, other] = await worked(s, since);
  s.world.runs.setAgent(task, "alpha:w1");
  s.world.runs.setAgent(task, "beta:l3");
  s.world.runs.setAgent(task, null);
  s.world.runs.setReviewer(other, "beta:w2");
  s.world.runs.setReviewer(other, null);
  await s.restore(then);
  s.start();
  assert.deepEqual(s.rows("SELECT id FROM team_runs"), [a.run.id]);
  s.world.runs.stop(a.run.id);
  const next = s.world.begin(a.scope, 5);
  assert.equal((await s.world.propose("alpha:l1", next, a.scope, [planTask("more")])).ok, true);
  const plan = s.world.waiting(next.id);
  for (const session of ["alpha:w1", "beta:l3", "beta:w2"]) {
    const id = await s.world.appoint(session);
    s.world.grant([a.scope], { plans: { claimsWithoutAsking: true } });
    assert.equal(refused(await s.world.act("approve-plan", { plan: plan.id, seen: { plan: plan.revision } }, session)), "apart", session);
    s.world.claims.removeDesignation(id);
  }
  s.stop();
});

test("a decided request to the owner isn't decided again, and one that waits still changes nothing by itself", async () => {
  const { s, a, b } = await two("escalated");
  const ask = (limit: number, run = a.run.id) => s.world.act("escalate", { run, limit, words: "It needs more turns." });
  await ask(14);
  const then = await s.checkpoint();
  const [first] = s.rows("SELECT id FROM team_escalations");
  const seen = () => ({ limit: s.world.runs.run(a.run.id)!.turnLimit, revision: turns(s.world) });
  s.world.coordination.decide(s.world.project, { escalation: first, decision: "accept", seen: seen() });
  await ask(20);
  // One for a run that is started only now, by the coordinator, from Mobile's turns.
  const c = s.world.stream("Docs");
  s.world.grant([a.scope, b.scope, c], ALL);
  await s.world.lead(c, "beta:l3");
  const led = s.world.target(c);
  const started = await s.world.act("start-run", {
    workstream: c,
    leader: led.designation,
    goal: "Write the documents.",
    from: b.run.id,
    turns: 4,
    seen: { turns: turns(s.world), epoch: led.epoch },
  });
  assert.equal(started.ok, true, JSON.stringify(started));
  await ask(9, String(started.run));
  const total = s.world.runs.turnsAuthorized(s.world.project);
  assert.equal(total, 24);

  await s.restore(then);
  s.start();
  const w = s.world;
  assert.deepEqual(s.rows("SELECT asked_limit, state FROM team_escalations ORDER BY created_at"), ["14 accepted", "20 open", "9 open"]);
  assert.equal(
    code(() => w.coordination.decide(w.project, { escalation: first, decision: "accept", seen: seen() })),
    "stale",
    "decided once",
  );
  assert.equal(w.runs.run(a.run.id)!.turnLimit, 10, "what the owner gave since isn't given any more, and an old request doesn't give it again");
  // The run that was started since is gone, and its turns are with nobody: never more than were authorized.
  assert.deepEqual([w.runs.turnsAuthorized(w.project), w.runs.run(b.run.id)!.turnLimit], [16, 6]);
  const waits = w.coordination.view(w.project).escalations.filter((e) => e.state === "open");
  const gone = waits.find((e) => e.askedLimit === 9)!;
  assert.notEqual(
    code(() => w.coordination.decide(w.project, { escalation: gone.id, decision: "accept", seen: { limit: 4, revision: turns(w) } })),
    null,
    "there is no such run to give them to",
  );
  assert.equal(w.runs.turnsAuthorized(w.project), 16);
  for (const e of waits) w.coordination.decide(w.project, { escalation: e.id, decision: "decline" });
  assert.deepEqual(s.rows("SELECT count(*) FROM team_escalations WHERE state = 'open'"), ["0"]);
  s.stop();
});

test("a limit that was read before a restoration can't be written after it, also where it is the same number", async () => {
  const { s, a, b } = await two("limits");
  const then = await s.checkpoint();
  await s.world.workstream("Docs", "beta:l3", 10);
  const shown = { limit: 10, revision: turns(s.world) };
  await s.restore(then);
  s.start();
  assert.equal(s.world.runs.run(a.run.id)!.turnLimit, 10);
  assert.ok(turns(s.world) > shown.revision, "the number only goes up");
  assert.equal(
    code(() => s.world.runs.setLimit(a.run.id, 30, shown)),
    "stale",
  );
  assert.equal(
    code(() => s.world.runs.moveTurns({ project: s.world.project, from: a.run.id, to: b.run.id, amount: 5, revision: shown.revision })),
    "stale",
  );
  assert.equal(s.world.runs.setLimit(a.run.id, 11, { limit: 10, revision: turns(s.world) }).turnLimit, 11);
  s.stop();

  // Also in a project that had its first run only since then: its number doesn't begin again.
  const first = new Site("first-run");
  const none = await first.checkpoint();
  await first.world.workstream("Auth", "alpha:l1", 10);
  const read = turns(first.world);
  await first.restore(none);
  first.start();
  assert.deepEqual(first.rows("SELECT count(*) FROM team_runs"), ["0"]);
  assert.ok(turns(first.world) > read);
  first.stop();
});

/** Who gets the one slot, pass after pass, where every run waits again at once: the engine's own order of the queues. */
function slots(s: Site, runs: Array<{ id: string; letter: string }>, count: number): string {
  const wakes = TeamWakes.prototype as unknown as { preferred<Q>(this: { db: unknown }, queues: Q[]): Q[] };
  const last = new Map(runs.map((r) => [r.id, 0]));
  let out = "";
  for (let i = 0; i < count; i++) {
    const queues = [...last].sort((x, y) => x[1] - y[1]).map(([run, at]) => ({ run, last: at }));
    const [first] = wakes.preferred.call({ db: s.world.db }, queues) as typeof queues;
    out += runs.find((r) => r.id === first!.run)!.letter;
    last.set(first!.run, message(s));
  }
  return out;
}
let messages = 0;
/** One message in the journal, and its position there. */
const message = (s: Site) =>
  Number(
    s.world.db
      .prepare(
        `INSERT INTO agent_messages (id, schema, exchange_id, idempotency_key, grant_session, from_principal, to_agent, to_session, text, state, created_at, updated_at)
         VALUES (?, 'agent-message/1', 'e', ?, 's', '{"kind":"agent"}', 'alpha', 'l1', 'text', 'observed', 1, 1)`,
      )
      .run(`m${++messages}`, `m${messages}`).lastInsertRowid,
  );

test("a project whose runs are older than the version of its limits: a limit read there is old after a restoration too", async () => {
  // The ledger as an upgrade leaves it: two runs that the version before began, and no number for their project.
  const upgraded = async (name: string) => {
    const s = new Site(name);
    const a = await s.world.workstream("Auth", "alpha:l1", 10);
    await s.world.workstream("Mobile", "alpha:l2", 10);
    s.stop();
    olden(s.ledger);
    const before = join(s.dir, "former.db");
    await copyLedger(s.ledger, before);
    s.start();
    assert.deepEqual(s.rows("SELECT * FROM team_turn_revisions"), []);
    const shown = { limit: 10, revision: turns(s.world) };
    return { s, a, before, shown };
  };
  const refuses = (s: Site, run: string, shown: { limit: number; revision: number }) => {
    assert.equal(s.world.runs.run(run)!.turnLimit, 10);
    assert.equal(
      code(() => s.world.runs.setLimit(run, 30, shown)),
      "stale",
    );
    assert.equal(s.world.runs.setLimit(run, 11, { limit: 10, revision: turns(s.world) }).turnLimit, 11);
    s.stop();
  };
  const direct = await upgraded("older-runs");
  const then = await direct.s.checkpoint();
  await direct.s.restore(then);
  direct.s.start();
  refuses(direct.s, direct.a.run.id, direct.shown);

  const through = await upgraded("older-runs-through");
  await through.s.restore(through.before);
  through.s.former();
  through.s.start();
  refuses(through.s, through.a.run.id, through.shown);
});

test("the order of workstreams goes back with them, and every workstream still gets its turn", async () => {
  const s = new Site("order");
  const made = [];
  for (const [name, leader] of [
    ["Auth", "alpha:l1"],
    ["Mobile", "alpha:l2"],
    ["Docs", "beta:l3"],
  ] as const)
    made.push(await s.world.workstream(name, leader, 10));
  const [a, b, c] = made as [(typeof made)[0], (typeof made)[0], (typeof made)[0]];
  const runs = [a, b, c].map((x, i) => ({ id: x.run.id, letter: "ABC"[i]! }));
  await s.world.appoint();
  s.world.grant([a.scope, b.scope, c.scope], ALL);
  for (let i = 0; i < 40; i++) message(s);
  const order = (workstreams: string[], seen: number) => s.world.act("set-order", { workstreams, seen: { order: seen } });
  assert.equal((await order([b.scope, a.scope, c.scope], 0)).ok, true);
  assert.equal(slots(s, runs, 6), "BACBAC");
  const then = await s.checkpoint();
  const [, , position] = (s.rows("SELECT revision, workstreams, rotation_from FROM team_priorities")[0] as string).split(" ");
  assert.ok(Number(position) >= 40);
  // Since then: a new workstream comes first, and the journal's older messages go past retention.
  const d = s.world.stream("Later");
  s.world.grant([a.scope, b.scope, c.scope, d], ALL);
  assert.equal((await order([d, c.scope, b.scope, a.scope], 1)).ok, true);
  s.world.db.exec("DELETE FROM agent_messages");
  message(s);

  await s.restore(then);
  s.start();
  assert.deepEqual(s.rows("SELECT revision, workstreams FROM team_priorities"), [`1 ${JSON.stringify([b.scope, a.scope, c.scope])}`]);
  assert.deepEqual(s.rows("SELECT name FROM workstreams ORDER BY position"), ["Auth", "Mobile", "Docs"], "it names the workstreams that are there");
  // The rotation begins at the journal's end. Left at the old position, the first workstream would have every slot.
  assert.equal(slots(s, runs, 9), "BACBACBAC");
  s.stop();
});

test("the engine is killed in the middle of an act: a restoration finds none, and the request can be made once", async () => {
  const { s, a, b } = await two("killed");
  const then = await s.checkpoint();
  assert.equal((await move(s.world, a.run.id, b.run.id, 1, "done")).ok, true);
  const revision = turns(s.world);
  s.stop();
  // Killed right before the act's transaction is committed, with everything in it written.
  const child = spawnSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `const { coordinationWorld } = await import(${JSON.stringify(pathToFileURL(join(import.meta.dirname, "team-coordination-world.ts")).href)});
       const w = coordinationWorld(${JSON.stringify(s.dir)}, { file: ${JSON.stringify(s.ledger)} });
       w.time.now = ${s.world.time.now + 1000};
       const exec = w.db.exec.bind(w.db);
       w.db.exec = (sql) => {
         if (sql === "COMMIT" && w.count("SELECT count(*) AS n FROM team_coordination_acts") === 2) process.kill(process.pid, "SIGKILL");
         return exec(sql);
       };
       const answer = await w.act("move-turns", { request: "cut", from: ${JSON.stringify(a.run.id)}, to: ${JSON.stringify(b.run.id)}, turns: 4, seen: { turns: ${revision} } });
       console.log("not killed", JSON.stringify(answer));`,
    ],
    { encoding: "utf8" },
  );
  assert.deepEqual([child.stdout, child.status === 0], ["", false], child.stderr || child.stdout);
  await s.restore(then);
  s.start();
  assert.deepEqual(s.rows("SELECT request FROM team_coordination_acts"), ["done"]);
  assert.deepEqual(
    s.rows("SELECT turn_limit FROM team_runs ORDER BY leader_scope = ? DESC", a.scope),
    ["9", "10"],
    "of the one that was made what was given away, and of the other nothing",
  );
  s.world.grant([a.scope, b.scope], ALL);
  assert.equal((await move(s.world, a.run.id, b.run.id, 4, "cut")).ok, true);
  assert.deepEqual(s.rows("SELECT turn_limit FROM team_runs ORDER BY leader_scope = ? DESC", a.scope), ["5", "14"]);
  s.stop();
});

test("restored again and again, and started again in between, nothing that was spent comes back", async () => {
  const { s, a, b } = await two("again");
  const then = await s.checkpoint();
  const requests: string[] = [];
  let [version, authority] = [turns(s.world), 1];
  for (let round = 1; round <= 3; round++) {
    for (const [from, to] of [
      [a, b],
      [b, a],
    ] as const) {
      requests.push(`round-${round}-${from === a ? "there" : "back"}`);
      assert.equal((await move(s.world, from.run.id, to.run.id, round, requests.at(-1))).ok, true);
    }
    await s.restore(then);
    s.start(false);
    s.stop();
    s.start();
    assert.deepEqual(s.rows("SELECT request FROM team_coordination_acts ORDER BY seq"), requests, `round ${round}`);
    assert.deepEqual(s.rows("SELECT count(*) FROM team_coordination WHERE withdrawn_at IS NULL"), ["0"]);
    assert.ok(turns(s.world) > version);
    version = turns(s.world);
    s.world.grant([a.scope, b.scope], ALL);
    assert.equal(s.world.coordination.view(s.world.project).authority?.revision, ++authority);
    assert.equal(s.world.runs.turnsAuthorized(s.world.project), 20);
  }
  s.stop();
});

test("through a version without the seven tables and back again, all of it is remembered and none of it is in force", async () => {
  const s = new Site("former");
  // A checkpoint of that version: the same project with two workstreams, before there was a coordinator.
  const a = await s.world.workstream("Auth", "alpha:l1", 10);
  const b = await s.world.workstream("Mobile", "alpha:l2", 10);
  const then = await s.checkpoint();
  olden(then);
  const coordinator = await s.world.appoint();
  s.world.grant([a.scope, b.scope], ALL);
  await s.world.propose("alpha:l1", a.run, a.scope);
  const plan = s.world.waiting(a.run.id);
  assert.equal((await s.world.act("approve-plan", { plan: plan.id, request: "approved", seen: { plan: plan.revision } })).ok, true);
  assert.equal((await move(s.world, a.run.id, b.run.id, 2, "moved")).ok, true);
  await s.world.act("escalate", { run: a.run.id, limit: 9, words: "It needs one more." });
  await s.world.act("set-order", { workstreams: [b.scope, a.scope], seen: { order: 0 } });
  // A leader of Mobile who is there only since then.
  await s.world.lead(b.scope, "beta:l4");
  const version = turns(s.world);
  const kept = ["team_coordination", "team_coordination_acts", "team_coordination_approvals", "team_escalations"];
  const before = kept.map((t) => s.rows(`SELECT * FROM ${t} ORDER BY 1, 2`));

  const made = await s.restore(then);
  assert.ok(Number(made.aside["Team runs"]) >= 5, "the plan says how much waits beside the ledger");
  assert.ok(existsSync(join(s.dir, KEPT)));
  // That version runs on it, names a leader of its own, and the restoration is made once more from there.
  s.former((old) => assert.deepEqual(old.prepare("SELECT 1 FROM work_designations WHERE id = ?").all(coordinator), []));
  await s.restore(then);
  s.former();
  const back = s.start();
  for (const t of kept) assert.ok(back[t], `${t} is back`);
  const w = s.world;
  const without = (rows: string[]) => rows.map((r) => r.replace(/ \d*$/, ""));
  assert.deepEqual(
    kept.slice(1).map((t) => s.rows(`SELECT * FROM ${t} ORDER BY 1, 2`)),
    before.slice(1),
    "word for word",
  );
  assert.deepEqual(without(s.rows("SELECT * FROM team_coordination")), without(before[0]!));
  assert.deepEqual(s.rows("SELECT withdrawn_at IS NOT NULL FROM team_coordination"), ["1"], "and over");
  assert.deepEqual(s.rows("SELECT state, session FROM work_designations WHERE id = ?", coordinator), ["ended alpha:coord"]);
  assert.deepEqual(w.db.prepare("PRAGMA foreign_key_check").all(), []);
  assert.deepEqual(s.rows("SELECT session FROM team_coordination_parts WHERE workstream = ? ORDER BY session", b.scope), ["alpha:l2", "beta:l4"]);
  assert.ok(turns(w) > version, "a number that was read before the way back is old");
  assert.deepEqual(s.rows("SELECT * FROM team_priorities"), [], "the order was content, and went back");
  assert.equal(refused(await move(w, a.run.id, b.run.id, 1)), "not-coordinating");
  assert.equal(await codeOf(() => w.lead(a.scope, "alpha:coord")), "apart");
  await w.appoint();
  w.grant([a.scope, b.scope], ALL);
  assert.equal(w.coordination.view(w.project).authority?.revision, 2);
  // The next start changes nothing more.
  s.stop();
  assert.deepEqual(s.start(), {});
  assert.equal(s.world.coordination.view(s.world.project).stands, true);
  s.stop();
});

test("who approved a plan and was given a part there on a version that doesn't know the bar has none when the approval is back", async () => {
  // In the workstream whose plan it approved, and in the other one, where the approval bars nothing.
  for (const barred of [true, false]) {
    const s = new Site(`part-on-former-${barred}`);
    const a = await s.world.workstream("Auth", "alpha:l1", 10);
    const b = await s.world.workstream("Mobile", "alpha:l2", 10);
    await s.world.appoint();
    s.world.grant([a.scope, b.scope], { plans: { claimsWithoutAsking: true } });
    await s.world.propose("alpha:l1", a.run, a.scope, [planTask("parse"), planTask("store")]);
    const plan = s.world.waiting(a.run.id);
    assert.equal((await s.world.act("approve-plan", { plan: plan.id, seen: { plan: plan.revision } })).ok, true);
    await s.world.propose("alpha:l2", b.run, b.scope, [planTask("screen"), planTask("sync")]);
    const other = s.world.waiting(b.run.id);
    s.world.plans.approve(other.id, other.revision);
    const [project, there] = [s.world.project, barred ? a : b];
    const [its, others] = s.rows("SELECT task FROM team_run_tasks WHERE run = ? ORDER BY position", there.run.id) as [string, string];
    const then = await s.checkpoint();
    olden(then);
    await s.restore(then);
    s.former((old) => {
      const put = (table: string, row: Record<string, string | number | null>) => {
        const names = Object.keys(row);
        old.prepare(`INSERT INTO ${table} (${names.join(", ")}) VALUES (${names.map(() => "?").join(", ")})`).run(...Object.values(row));
      };
      // The owner makes the one who approved the leader there, with that version's own rules on.
      const [was] = old.prepare("SELECT * FROM work_designations WHERE scope = ? AND state = 'live'").all(there.scope) as Array<Record<string, string>>;
      old.prepare("UPDATE work_designations SET state = 'ended', reason = 'replaced', ended_at = created_at + 1 WHERE id = ?").run(was!.id!);
      put("work_designations", { ...was, id: "since", session: "alpha:coord", state: "live", reason: null, ended_at: null });
      old.prepare("UPDATE team_runs SET leader = 'since' WHERE id = ?").run(there.run.id);
      // And every other way to have a part: named for a task, holding it, offered it, and reviewing it. The same for
      // somebody else. How each comes about is tested where it is made, so these are written as they end up.
      const triggers = old.prepare("SELECT name, sql FROM sqlite_schema WHERE type = 'trigger'").all() as Array<{ name: string; sql: string }>;
      for (const { name } of triggers) old.exec(`DROP TRIGGER ${name}`);
      for (const [n, task, session] of [
        ["1", its, "alpha:coord"],
        ["2", others, "beta:w2"],
      ] as const) {
        const row = { task, project, session, integration: session.split(":")[0]! };
        const time = { acquired_at: 5, renewed_at: 5 };
        old.prepare("UPDATE team_run_tasks SET agent = ?, reviewer = ? WHERE task = ?").run(session, session, task);
        put("work_claims", {
          ...{ id: `c${n}`, ...row, ...time, principal: "{}", trust: "corroborated" },
          ...{ basis: "owner-approved", state: "active", progress: "in_progress" },
        });
        put("work_offers", { id: `o${n}`, ...row, revision: 1, maker: "owner", state: "pending", created_at: 5, pending_at: 5, expires_at: 9e12 });
        put("work_reviews", {
          ...{ id: `v${n}`, ...row, principal: "{}", revision: 1, proposal: `p${n}`, claim: `c${n}`, designation: "d" },
          ...{ state: "active", taken_at: 5, lapses_at: 9e12 },
        });
      }
      for (const { sql } of triggers) old.exec(sql);
    });
    // As the engine's start has it, and looked at before the engine does anything of its own.
    const db = openDb(s.ledger);
    bringBack(db, s.dir);
    const list = (sql: string, ...params: string[]) => (db.prepare(sql).all(...params) as object[]).map((r) => Object.values(r).join(" "));
    const states = (table: string) => list(`SELECT id, state FROM ${table} ORDER BY id`);
    const [leader] = list(
      "SELECT coalesce(d.session, 'nobody') FROM team_runs r LEFT JOIN work_designations d ON d.id = r.leader WHERE r.id = ?",
      there.run.id,
    );
    const named = list("SELECT coalesce(agent, 'nobody'), coalesce(reviewer, 'nobody') FROM team_run_tasks WHERE run = ? ORDER BY position", there.run.id);
    assert.deepEqual(
      [list("SELECT state FROM work_designations WHERE id = 'since'")[0], leader, named, states("work_claims"), states("work_offers"), states("work_reviews")],
      barred
        ? ["ended", "nobody", ["nobody nobody", "beta:w2 beta:w2"], ["c1 revoked", "c2 active"], ["o1 ended", "o2 pending"], ["v1 ended", "v2 active"]]
        : [
            "live",
            "alpha:coord",
            ["alpha:coord alpha:coord", "beta:w2 beta:w2"],
            ["c1 active", "c2 active"],
            ["o1 pending", "o2 pending"],
            ["v1 active", "v2 active"],
          ],
    );
    assert.deepEqual(list("SELECT subject, outcome FROM audit_log WHERE action = 'team-approval-apart'"), barred ? ["alpha:coord ended"] : [], "on record");
    db.close();
    if (!barred) continue;
    s.start();
    assert.equal(await codeOf(() => s.world.lead(a.scope, "alpha:coord")), "apart");
    s.stop();
  }
});

test("two who approved plans of one workstream and are both named for one of its tasks on such a version are both taken off it", async () => {
  const s = new Site("two-apart");
  const a = await s.world.workstream("Auth", "alpha:l1", 10);
  let run = a.run;
  for (const session of ["alpha:coord", "beta:spare"]) {
    if (session === "beta:spare") {
      s.world.runs.stop(run.id);
      run = s.world.begin(a.scope, 10);
    }
    const designation = await s.world.appoint(session);
    s.world.grant([a.scope], { plans: { claimsWithoutAsking: true } });
    await s.world.propose("alpha:l1", run, a.scope, [planTask(`first-${session.slice(0, 4)}`), planTask("second", { agent: "beta:w2" })]);
    const plan = s.world.waiting(run.id);
    assert.equal((await s.world.act("approve-plan", { plan: plan.id, seen: { plan: plan.revision } }, session)).ok, true);
    s.world.claims.removeDesignation(designation);
  }
  const [first, second] = s.rows("SELECT task FROM team_run_tasks WHERE run = ? ORDER BY position", run.id) as [string, string];
  const then = await s.checkpoint();
  olden(then);
  await s.restore(then);
  const named = () => s.rows("SELECT coalesce(agent, 'nobody'), coalesce(reviewer, 'nobody') FROM team_run_tasks WHERE run = ? ORDER BY position", run.id);
  s.former((old) => {
    // One name after the other, as the owner gives them, with that version's own rules on.
    old.prepare("UPDATE team_run_tasks SET agent = 'alpha:coord' WHERE task = ?").run(first);
    old.prepare("UPDATE team_run_tasks SET reviewer = 'beta:spare' WHERE task = ?").run(first);
    old.prepare("UPDATE team_run_tasks SET reviewer = 'beta:spare' WHERE task = ?").run(second);
  });
  s.start();
  assert.deepEqual(named(), ["nobody nobody", "beta:w2 nobody"], "and who approved nothing stays named");
  assert.deepEqual(s.rows("SELECT subject, json_extract(actor, '$.kind') FROM audit_log WHERE action = 'team-approval-apart' ORDER BY subject"), [
    "alpha:coord system",
    "beta:spare system",
  ]);
  assert.equal(s.world.target(a.scope).session, "alpha:l1", "the workstream has its leader");
  s.stop();
  s.start();
  assert.equal(s.rows("SELECT count(*) FROM audit_log WHERE action = 'team-approval-apart'")[0], "2", "the next start has nothing to end");
  s.stop();
});

for (const mode of ["ask", "allow"] as const)
  test(`what is taken off who approved the plan is free for nobody without the owner, where sessions ${mode === "ask" ? "ask first" : "begin without asking"}`, async () => {
    const s = new Site(`nobody-else-${mode}`);
    const a = await s.world.workstream("Auth", "alpha:l1", 10);
    await s.world.appoint();
    s.world.grant([a.scope], { plans: { claimsWithoutAsking: true } });
    const keys = ["named", "offered", "held", "reviewed", "finished", "other"];
    await s.world.propose(
      "alpha:l1",
      a.run,
      a.scope,
      keys.map((key) => planTask(key, { agent: "beta:w2", reviewer: "beta:l3" })),
    );
    const plan = s.world.waiting(a.run.id);
    assert.equal((await s.world.act("approve-plan", { plan: plan.id, seen: { plan: plan.revision } })).ok, true);
    const ids = s.rows("SELECT task FROM team_run_tasks WHERE run = ? ORDER BY position", a.run.id);
    const id = Object.fromEntries(keys.map((key, i) => [key, ids[i]!]));
    const project = s.world.project;
    const [first] = s.rows("SELECT DISTINCT revision FROM work_tasks").map(Number) as [number];
    const then = await s.checkpoint();
    olden(then);
    await s.restore(then);
    s.former((old) => {
      // As that version leaves them, written directly: how each comes about is tested where it is made.
      const triggers = old.prepare("SELECT name, sql FROM sqlite_schema WHERE type = 'trigger'").all() as Array<{ name: string; sql: string }>;
      for (const { name } of triggers) old.exec(`DROP TRIGGER ${name}`);
      old.prepare("UPDATE work_project_settings SET mode = ? WHERE project = ?").run(mode, project);
      old.exec("UPDATE work_offers SET state = 'ended', reason = 'designation-ended', ended_at = created_at + 1 WHERE state IN ('held', 'pending')");
      const names = old.prepare("UPDATE team_run_tasks SET agent = ?, reviewer = ? WHERE task = ?");
      names.run("alpha:coord", "beta:l3", id.named!);
      for (const key of ["offered", "held"]) names.run(null, "beta:l3", id[key]!);
      for (const key of ["reviewed", "finished"]) names.run("beta:w2", "alpha:coord", id[key]!);
      old.prepare("UPDATE work_tasks SET body = json_set(body, '$.status', 'done') WHERE id = ?").run(id.finished!);
      old
        .prepare(
          "INSERT INTO work_offers (id, task, project, session, integration, revision, maker, state, created_at, pending_at, expires_at) VALUES ('o', ?, ?, 'alpha:coord', 'alpha', 1, 'owner', 'pending', 5, 5, 9e12)",
        )
        .run(id.offered!, project);
      old
        .prepare(
          `INSERT INTO work_claims (id, task, project, session, integration, principal, trust, basis, state, progress, acquired_at, renewed_at)
            VALUES ('c', ?, ?, 'alpha:coord', 'alpha', '{}', 'corroborated', 'owner-approved', 'active', 'in_progress', 5, 5)`,
        )
        .run(id.held!, project);
      for (const { sql } of triggers) old.exec(sql);
    });
    const read = () =>
      Object.fromEntries(
        keys.map((key) => [
          key,
          s.rows(
            `SELECT json_extract(t.body, '$.status'), t.revision, coalesce(r.agent, 'nobody'), coalesce(r.reviewer, 'nobody'), r.needs_owner
              FROM work_tasks t JOIN team_run_tasks r ON r.task = t.id WHERE t.id = ?`,
            id[key]!,
          )[0],
        ]),
      );
    s.start(false);
    const waits = mode === "allow" ? `blocked ${first + 1}` : `open ${first}`;
    const settled = {
      named: `${waits} nobody beta:l3 []`,
      offered: `${waits} nobody beta:l3 []`,
      held: `${waits} nobody beta:l3 []`,
      reviewed: `open ${first} beta:w2 nobody ["owner"]`,
      finished: `done ${first} beta:w2 nobody []`,
      other: `open ${first} beta:w2 beta:l3 []`,
    };
    assert.deepEqual(read(), settled);
    s.world.claims.setSettings(project, { mode });
    for (const key of ["named", "offered", "held"]) {
      const answer = await s.world.call("beta:spare", "claim_task", { task: id[key]! });
      assert.equal(answer.ok ? answer.state : answer.code, mode === "ask" ? "pending-approval" : "not-ready", key);
      if (mode === "ask") continue;
      assert.match(s.world.state.task(id[key]!)!.blocker ?? "", /^Whoever had this on an earlier version/);
      assert.equal(s.rows("SELECT count(*) FROM work_task_history WHERE task = ? AND revision = ?", id[key]!, String(first + 1))[0], "1");
      assert.equal(s.rows("SELECT count(*) FROM audit_log WHERE subject = ? AND reason LIKE 'After an earlier version%'", id[key]!)[0], "1");
      const { schema: _s, revision, createdAt: _c, updatedAt: _u, ...body } = s.world.state.task(id[key]!)!;
      s.world.state.update({ ...body, status: "open", blocker: null }, revision);
    }
    if (mode === "allow") assert.equal((await s.world.call("beta:spare", "claim_task", { task: id.held! })).state, "active", "once the owner opened it");
    const now = read();
    s.stop();
    s.start(false);
    assert.deepEqual(read(), now, "the next start has nothing to set aside");
    s.stop();
  });

/**
 * What the checkpoint would be if the version before the coordinator had made it: nothing in it that that version
 * didn't make. It is read from an empty ledger of that version, so it holds for whatever a later version adds: each
 * view, table, index and column made since is gone, and the triggers are that version's own again. Every later
 * migration then finds what it found the first time.
 */
function olden(file: string) {
  type Made = { type: string; name: string; sql: string | null };
  const made = (db: ReturnType<typeof openDb>) =>
    db.prepare("SELECT type, name, sql FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%' ORDER BY rowid").all() as unknown as Made[];
  const columns = (db: ReturnType<typeof openDb>, table: string) =>
    (db.prepare(`PRAGMA table_info("${table}")`).all() as unknown as Array<{ name: string }>).map((c) => c.name);
  const old = openDb(":memory:", former);
  const then = made(old);
  const had = new Set(then.map((o) => `${o.type} ${o.name}`));
  const db = openDb(file);
  db.exec("PRAGMA foreign_keys = OFF");
  const now = made(db);
  // A view goes before the tables it reads. A later version may also have made one anew, over columns this one doesn't
  // know: that version's own are made below.
  for (const o of [...now].reverse()) if (o.type === "trigger" || o.type === "view") db.exec(`DROP ${o.type} "${o.name}"`);
  for (const o of now) if (o.type === "index" && !had.has(`index ${o.name}`)) db.exec(`DROP INDEX "${o.name}"`);
  for (const o of [...now].reverse()) if (o.type === "table" && !had.has(`table ${o.name}`)) db.exec(`DROP TABLE "${o.name}"`);
  for (const o of then) {
    if (o.type !== "table") continue;
    const known = columns(old, o.name);
    // The newest first: a later column's own check may name an earlier one, which then can't go before it.
    for (const column of columns(db, o.name).reverse()) if (!known.includes(column)) db.exec(`ALTER TABLE "${o.name}" DROP COLUMN "${column}"`);
    assert.deepEqual(columns(db, o.name), known, `${o.name} has the columns that version knew`);
    // A later version may have widened a rule of the table, which its definition carries: that version's own is back.
    if ((db.prepare("SELECT sql FROM sqlite_schema WHERE type = 'table' AND name = ?").get(o.name) as { sql: string }).sql === o.sql) continue;
    db.exec(`PRAGMA legacy_alter_table = ON; ALTER TABLE "${o.name}" RENAME TO "${o.name}__later"; ${o.sql};
      INSERT INTO "${o.name}" SELECT * FROM "${o.name}__later"; DROP TABLE "${o.name}__later"; PRAGMA legacy_alter_table = OFF`);
    for (const i of then) if (i.type === "index" && i.sql && made(db).every((m) => m.name !== i.name)) db.exec(i.sql);
  }
  for (const o of then) if (o.type === "view") db.exec(o.sql!);
  for (const o of then) if (o.type === "trigger") db.exec(o.sql!);
  db.exec(`PRAGMA user_version = ${COORDINATOR - 1}`);
  db.close();
  old.close();
  openDb(file, former).close();
}

/**
 * One history made of what a coordinator, leaders and the owner can do, in an order the seed decides, with a checkpoint
 * somewhere in it. Then the checkpoint is put back, of this version or of the one before. `SEEDS` runs more of them.
 */
async function history(seed: number) {
  let state = seed * 0x9e3779b9;
  const random = (n: number) => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) % n;
  };
  const s = new Site(`history-${seed}`);
  await s.world.workstream("Auth", "alpha:l1", 12);
  await s.world.workstream("Mobile", "alpha:l2", 12);
  const viaFormer = random(3) === 0;
  let then = viaFormer ? await s.checkpoint() : "";
  if (viaFormer) olden(then);
  const calls: Array<{ session: string; args: Record<string, unknown> }> = [];
  const scopes = () => s.rows("SELECT id FROM workstreams WHERE state = 'active' ORDER BY position");
  const runs = () => s.rows("SELECT id FROM team_runs WHERE state = 'running' ORDER BY started_at, id");
  const pickOne = <T>(from: T[]) => from[random(from.length)]!;
  const pick = (from: string[]) => (from.length ? from[random(from.length)]! : "");
  const holder = () => s.world.coordination.view(s.world.project).coordinator;
  let request = 0;
  const acts = async (act: string, fields: Record<string, unknown>, seen: Record<string, unknown>) => {
    const session = holder()?.session ?? "alpha:coord";
    const authority = s.world.coordination.view(s.world.project).authority?.revision ?? 0;
    const args = { act, request: `h${++request}`, reason: "It keeps the work moving.", seen: { authority, ...seen }, ...fields };
    const answer = await s.world.call(session, "team_coordinate", args);
    if (answer.ok) calls.push({ session, args });
  };
  const does: Array<() => unknown> = [
    () => (holder() ? null : s.world.appoint(pick(["alpha:coord", "beta:spare", "beta:w2"]))),
    () => s.world.grant(scopes(), random(4) ? ALL : { turns: {} }, { actsMax: 1 + random(5) }),
    () => s.world.grant(scopes(), ALL, { actsMax: 20 }),
    () => s.world.coordination.withdraw(s.world.project, s.world.coordination.view(s.world.project).version),
    () => (random(3) ? null : s.world.claims.removeDesignation(holder()?.designation)),
    () => acts("move-turns", { from: pick(runs()), to: pick(runs()), turns: 1 + random(3) }, { turns: turns(s.world) }),
    () => acts("move-turns", { from: pick(runs()), to: pick(runs()), turns: 1 }, { turns: turns(s.world) }),
    () => acts("escalate", random(2) ? { words: "Which comes first?" } : { run: pick(runs()), limit: 20 + random(9), words: "More turns." }, {}),
    () => {
      const e = pick(s.rows("SELECT id FROM team_escalations WHERE state = 'open' ORDER BY created_at"));
      const row = s.world.db.prepare("SELECT kind, run FROM team_escalations WHERE id = ?").get(e) as { kind: string; run: string } | undefined;
      if (!row) return;
      const decision = row.kind === "decision" ? "close" : random(2) ? "accept" : "decline";
      const limit = row.run ? s.world.runs.run(row.run)?.turnLimit : undefined;
      s.world.coordination.decide(s.world.project, { escalation: e, decision, seen: { limit, revision: turns(s.world) } });
    },
    async () => {
      const [run, leader, scope, session] = pick(
        s.rows(
          "SELECT r.id, r.leader, r.leader_scope, d.session FROM team_runs r JOIN work_designations d ON d.id = r.leader WHERE r.state = 'running' ORDER BY r.id",
        ),
      ).split(" ") as [string, string, string, string];
      if (!session) return;
      await s.world.propose(session, { id: run, leader }, scope, [planTask("part", random(2) ? { agent: "alpha:w1" } : {})]);
      const plan = s.world.plans.waitingFor(run);
      if (plan) await acts("approve-plan", { plan: plan.id }, { plan: plan.revision });
    },
    () => acts("create-workstream", { name: `Stream ${request}` }, {}),
    () =>
      acts("set-order", { workstreams: random(2) ? scopes() : scopes().reverse() }, { order: Number(s.rows("SELECT revision FROM team_priorities")[0] ?? 0) }),
    () => s.world.lead(pick(scopes()), pick(["beta:l3", "beta:l4", "alpha:l2", "beta:spare"])),
    () => {
      const [scope] = scopes().filter((x) => !s.rows("SELECT leader_scope FROM team_runs WHERE state <> 'ended'").includes(x) && s.world.target(x).designation);
      if (scope) s.world.begin(scope, 1 + random(8));
    },
    () => (random(4) ? null : s.world.runs.stop(pick(runs()))),
    () => {
      const run = pick(runs());
      if (run) s.world.runs.setLimit(run, 5 + random(12), { limit: s.world.runs.run(run)!.turnLimit, revision: turns(s.world) });
    },
    () => message(s),
    () => void s.world.db.exec("DELETE FROM agent_messages WHERE rowid <= (SELECT max(rowid) / 2 FROM agent_messages)"),
  ];
  await s.world.appoint();
  s.world.grant(scopes(), ALL, { actsMax: 20 });
  // The coordinator's own acts come up more often than what ends its authority.
  const often = [2, 5, 6, 7, 8, 9, 9, 10, 11].map((i) => does[i]!);
  const length = 24 + random(16);
  const moment = random(length);
  for (let i = 0; i < length; i++) {
    if (i === moment && !viaFormer) then = await s.checkpoint();
    try {
      await pickOne(random(2) ? often : does)();
    } catch (error) {
      // A refusal is an answer, and storage's own rules refuse in words. Anything else is a mistake of this test.
      if (!(error instanceof ClaimError) && (error as { code?: string }).code !== "ERR_SQLITE_ERROR") throw error;
    }
  }
  const spent = ["team_coordination_acts", "team_coordination_approvals", "team_escalations"];
  const all = () => spent.map((t) => s.rows(`SELECT * FROM ${t} ORDER BY 1, 2, 3`));
  const authorities = () => s.rows("SELECT project, revision, designation, scope, powers, until, acts_max FROM team_coordination ORDER BY 2");
  const parts = () => s.rows("SELECT workstream, session FROM team_coordination_parts");
  const limits = () =>
    new Map(
      (s.world.db.prepare("SELECT id, turn_limit, turns_used FROM team_runs").all() as object[])
        .map((r) => Object.values(r))
        .map((v) => [v[0], v.slice(1).join("/")]),
    );
  const live = () => s.rows("SELECT id FROM work_designations WHERE state = 'live'");
  const was = {
    spent: all(),
    authorities: authorities(),
    parts: parts(),
    limits: limits(),
    live: live(),
    version: turns(s.world),
    total: s.world.runs.turnsAuthorized(s.world.project),
  };
  const old = openDb(then, viaFormer ? former : MIGRATIONS);
  const given = new Map(
    old
      .prepare("SELECT id, turn_limit FROM team_runs")
      .all()
      .map((r) => [r.id, Number(r.turn_limit)]),
  );
  const before = (old.prepare("SELECT id FROM work_designations WHERE state = 'live'").all() as Array<{ id: string }>).map((r) => r.id);
  old.close();

  await s.restore(then);
  if (viaFormer) s.former();
  s.start();
  const at = `seed ${seed}`;
  assert.deepEqual(all(), was.spent, `${at}: every act, approval and request, and none more`);
  assert.deepEqual(authorities(), was.authorities, `${at}: every authority on its own number`);
  assert.deepEqual(s.rows("SELECT revision FROM team_coordination WHERE withdrawn_at IS NULL"), [], `${at}: none in force`);
  for (const p of was.parts) assert.ok(parts().includes(p), `${at}: ${p} had a part`);
  for (const d of live()) assert.ok(before.includes(d) && was.live.includes(d), `${at}: ${d} was live then and is now`);
  const ended = s.rows("SELECT id FROM team_runs WHERE state = 'ended'");
  for (const [run, left] of limits()) {
    const [now, used] = was.limits.get(run)!.split("/").map(Number) as [number, number];
    const limit = ended.includes(String(run)) ? now : Math.max(used, Math.min(now, given.get(run)!));
    assert.equal(left, `${limit}/${used}`, `${at}: the turns of ${run}`);
  }
  assert.ok(s.world.runs.turnsAuthorized(s.world.project) <= was.total, `${at}: no turn more than was authorized`);
  assert.ok(turns(s.world) > was.version, `${at}: a reading from before is old`);
  assert.deepEqual(s.world.db.prepare("PRAGMA foreign_key_check").all(), [], at);
  const journal = Number(s.rows("SELECT coalesce(max(rowid), 0) FROM agent_messages")[0]);
  for (const from of s.rows("SELECT rotation_from FROM team_priorities")) assert.ok(Number(from) <= journal, `${at}: a rotation begins within the journal`);
  for (const w of s.rows("SELECT j.value FROM team_priorities p, json_each(p.workstreams) j")) assert.ok(s.rows("SELECT id FROM workstreams").includes(w), at);
  // Everything that was asked is asked again, word for word, by whoever may coordinate now.
  const [after, count] = [[...limits()].join(), calls.length];
  if (!holder()) await s.world.appoint("beta:l3").catch(() => null);
  try {
    s.world.grant([], ALL);
  } catch {}
  for (const { args } of calls) {
    const answer = await s.world.call(holder()?.session ?? "alpha:coord", "team_coordinate", args);
    assert.ok(!answer.ok || answer.repeated, `${at}: ${JSON.stringify([args, answer])}`);
  }
  assert.deepEqual([[...limits()].join(), s.rows("SELECT count(*) FROM team_coordination_acts")[0]], [after, String(was.spent[0]!.length)], at);
  s.stop();
  return { viaFormer, asked: count, acts: was.spent[0]!.length, approvals: was.spent[1]!.length, requests: was.spent[2]!.length };
}

test("whatever was done before and after a checkpoint, going back to it forgets nothing that was spent and allows nothing", async () => {
  const [from, count] = (process.env.SEEDS ?? "1:8").split(":").map(Number) as [number, number];
  const sum = { histories: 0, viaFormer: 0, acts: 0, approvals: 0, requests: 0 };
  for (let seed = from; seed < from + count; seed++) {
    const h = await history(seed);
    sum.histories++;
    sum.viaFormer += Number(h.viaFormer);
    sum.acts += h.acts;
    sum.approvals += h.approvals;
    sum.requests += h.requests;
  }
  if (process.env.SEEDS) console.log(JSON.stringify(sum));
  assert.ok(sum.acts && sum.approvals && sum.requests && sum.viaFormer, JSON.stringify(sum));
});
