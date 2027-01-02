// Discovery and adoption by a run's leader (docs/team-adoption.md, "By the run's leader"): what the leader reads of
// the work under way outside its run, what it may bring in and only under the owner's term, what is left to the owner
// instead and asked once, and what storage holds of both whoever writes.
import "./team/homes.ts";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { MIGRATIONS } from "../src/migrations.ts";
import { adoptionsOf, type BranchSeen } from "../src/team-adoption.ts";
import { teamAdoptionSchema } from "../src/team-autonomy-schema.ts";
import { TEAM_RUN_TOOL } from "../src/team-autonomy-tools.ts";
import { roleTemplates } from "../src/working-roles.ts";
import { type CoordinationWorld, coordinationWorld, planTask, ROLE } from "./team-coordination-world.ts";

const root = mkdtempSync(join(tmpdir(), "ac-team-adoption-"));
after(() => rmSync(root, { recursive: true, force: true }));
let made = 0;
const world = (file?: string) => coordinationWorld(join(root, `w${++made}`), file ? { file } : {});

const HOUR = 3_600_000;
const LEADER = "alpha:l1";
const WORKER = "beta:w2";
const REVIEWER = "beta:spare";
const ARBITER = roleTemplates().find((r) => r.actions.includes("arbitrate"))!.id;
type Stream = Awaited<ReturnType<CoordinationWorld["workstream"]>>;

/** A revision of a run's policy, as the owner's write stores it: with the term for adoption or without it. */
function policy(w: CoordinationWorld, run: string, revision: number, adopts: boolean, more: { until?: number; actsMax?: number; workers?: string[] } = {}) {
  w.db
    .prepare(
      `INSERT INTO team_autonomy(run, revision, written_at, until, workers, reviewers, standby, end_claims, grace_ms, acts_max, adopts)
        VALUES (?, ?, ?, ?, ?, 'off', '[]', 0, 600000, ?, ?)`,
    )
    .run(run, revision, w.time.now, more.until ?? w.time.now + HOUR, JSON.stringify(more.workers ?? [WORKER, REVIEWER]), more.actsMax ?? 40, adopts ? 1 : 0);
}
const withdraw = (w: CoordinationWorld, run: string, revision: number) =>
  w.db.prepare("UPDATE team_autonomy SET withdrawn_at = ? WHERE run = ? AND revision = ?").run(w.time.now, run, revision);

/** A workstream with its leader, its run and the run's approved plan of one task. */
async function led(w: CoordinationWorld, name = "Parser", leader = LEADER) {
  const stream = await w.workstream(name, leader, 10);
  const proposed = await w.propose(leader, stream.run, stream.scope, [planTask(`plan-${name.toLowerCase()}`)]);
  assert.equal(proposed.ok, true, JSON.stringify(proposed));
  w.plans.approve(w.waiting(stream.run.id).id, 1);
  return stream;
}

/** The owner writes a task outside any run, in a workstream where one is named. */
async function task(w: CoordinationWorld, id: string, scope?: string) {
  w.state.create([
    {
      id,
      title: `Task ${id}`,
      objective: `Do ${id}.`,
      acceptance: ["It works.", "It is tested."],
      assignee: null,
      dependencies: [],
      status: "open",
      blocker: null,
      evidence: [],
      project: w.project,
    },
  ]);
  if (scope) await w.claims.applyScope(w.claims.previewScope({ kind: "delegate", project: w.project, scope, task: id }).token);
  return id;
}

/** A session takes the task with the owner's approval, and has begun: the task is under way. Answers its claim. */
async function underWay(w: CoordinationWorld, id: string, session = WORKER) {
  const asked = await w.call(session, "claim_task", { task: id });
  assert.equal(asked.ok, true, JSON.stringify(asked));
  if (asked.state !== "active") await w.claims.decideRequest(asked.request as string, true);
  const claim = (w.db.prepare("SELECT id FROM work_claims WHERE task = ? AND state = 'active'").get(id) as { id: string }).id;
  const began = await w.call(session, "report_progress", { claim, progress: "in_progress", note: "Started." });
  assert.equal(began.ok, true, JSON.stringify(began));
  return claim;
}

/** The holder proposes the task as done. Answers the proposal. */
async function proposed(w: CoordinationWorld, id: string, claim: string, session = WORKER) {
  const revision = w.state.task(id)!.revision;
  const answer = await w.call(session, "report_progress", {
    claim,
    proposal: {
      revision,
      evidence: [{ label: "file", ref: `work/${id}.md` }],
      report: {
        revision,
        criteria: [0, 1].map((index) => ({ index, status: "met", evidence: [0] })),
        verification: [{ what: "Read the file", result: "passed" }],
        summary: "Done.",
      },
    },
  });
  assert.equal(answer.ok, true, JSON.stringify(answer));
  return (w.db.prepare("SELECT id FROM work_proposals WHERE claim = ? AND state = 'pending'").get(claim) as { id: string }).id;
}

/** The owner names a reviewer for a workstream. Answers its designation. */
async function reviewerOf(w: CoordinationWorld, scope: string, session = REVIEWER) {
  const result = await w.claims.applyScope(w.claims.previewScope({ kind: "grant", project: w.project, scope, role: ROLE.review, session }).token);
  assert.ok("designation" in result && typeof result.designation === "string");
  return result.designation;
}

/** A reviewer takes the proposal up, and gives its verdict where one is named. Answers the review. */
async function reviewed(w: CoordinationWorld, designation: string, proposal: string, verdict?: "approved" | "changes-requested", session = REVIEWER) {
  const took = await w.call(session, "review_task", { designation, proposal });
  assert.equal(took.ok, true, JSON.stringify(took));
  const review = took.review as string;
  if (!verdict) return review;
  const gave = await w.call(session, "review_task", {
    review,
    verdict,
    findings: verdict === "approved" ? [] : [{ blocking: true, criterion: 1, text: "No test is shown." }],
    summary: verdict === "approved" ? "Every criterion is covered." : "Not every criterion is covered.",
  });
  assert.equal(gave.ok, true, JSON.stringify(gave));
  return review;
}

const discover = (w: CoordinationWorld, s: Stream, session = s.leader) =>
  w.call(session, TEAM_RUN_TOOL, { action: "discover", run: s.run.id, designation: s.run.leader });
let requests = 0;
const adopt = (w: CoordinationWorld, s: Stream, id: string, claim: string, more: Record<string, unknown> = {}, session = s.leader) =>
  w.call(session, TEAM_RUN_TOOL, {
    action: "adopt",
    run: s.run.id,
    designation: s.run.leader,
    task: id,
    revision: w.state.task(id)?.revision ?? 1,
    claim,
    request: `adopt-${++requests}`,
    ...more,
  });
/** One task of a reading. */
const found = (reading: Record<string, unknown>, id: string) => (reading.tasks as Array<Record<string, unknown>>).find((t) => t.task === id);
const changes = (w: CoordinationWorld) => w.count("SELECT total_changes() AS n");
/** What the run's history has of its leader's adoptions: each as outcome, task and the policy it names. */
const history = (w: CoordinationWorld, run: string) => adoptionsOf(w.db, run).map((a) => `${a.outcome} ${a.task} ${a.revision}${a.waits ? " waits" : ""}`);
/** Everything of a task that adoption must leave as it was. */
const kept = (w: CoordinationWorld, id: string) =>
  JSON.stringify([
    w.db.prepare("SELECT id, session, state, progress, basis, acquired_at FROM work_claims WHERE task = ? ORDER BY id").all(id),
    w.db.prepare("SELECT id, claim, state, revision FROM work_proposals WHERE task = ? ORDER BY rowid").all(id),
    w.db.prepare("SELECT id, session, state, proposal, verdict_seq FROM work_reviews WHERE task = ? ORDER BY id").all(id),
    w.state.task(id)?.revision,
  ]);

test("the adoption step of the ledger is one entry that makes no table, found by what it does", () => {
  const entry = MIGRATIONS.filter((m) => m.up === teamAdoptionSchema);
  assert.equal(entry.length, 1);
  assert.equal("makes" in entry[0]! && entry[0].makes !== undefined, false, "it adds a column, two indexes and a trigger");
});

test("a leader reads what is under way in its own workstream outside its run, with who holds it, and the reading writes nothing", async () => {
  const w = world();
  const a = await led(w);
  const b = await led(w, "Mobile", "alpha:l2");
  const free = await task(w, "free", a.scope);
  const begun = await task(w, "begun", a.scope);
  const theirs = await task(w, "theirs", b.scope);
  const loose = await task(w, "loose");
  const claim = await underWay(w, begun);
  await underWay(w, theirs, "alpha:w1");
  const proposal = await proposed(w, begun, claim);
  const reviewer = await reviewerOf(w, a.scope);
  await reviewed(w, reviewer, proposal);
  const before = changes(w);
  const reading = await discover(w, a);
  assert.equal(reading.ok, true, JSON.stringify(reading));
  assert.equal(changes(w), before, "nothing was written");
  // Its own workstream's tasks only: not the other workstream's, not one in no workstream, not its run's own.
  assert.deepEqual((reading.tasks as Array<{ task: string }>).map((t) => t.task).sort(), [begun, free].sort());
  assert.equal((reading.tasks as Array<{ task: string }>)[0]!.task, begun, "work under way first");
  assert.deepEqual(reading.adoption, { allowed: false, why: "not-allowed" }, "no policy: it may read, and adopt nothing");
  const seen = found(reading, begun)!;
  assert.equal(seen.holder, WORKER);
  assert.equal((seen.claim as { id: string }).id, claim);
  assert.equal((seen.claim as { progress: string }).progress, "in_progress");
  assert.equal((seen.proposal as { id: string }).id, proposal);
  assert.deepEqual(seen.review, { state: "active", by: [REVIEWER] });
  assert.deepEqual(seen.branches, [], "development coordination isn't on for agents here: nothing of a branch is told");
  const free1 = { task: free, title: "Task free", revision: w.state.task(free)!.revision, branches: [], claim: null, adoptable: false };
  assert.deepEqual(found(reading, free), free1, "a task nobody holds is shown, and is nothing to adopt");
  assert.deepEqual(reading.sessions, [
    { session: WORKER, holds: [begun], reviews: [], branches: [] },
    { session: REVIEWER, holds: [], reviews: [begun], branches: [] },
  ]);
  // The other workstream's leader reads the other half, and neither reads through the other's designation.
  const other = await discover(w, b);
  assert.deepEqual(
    (other.tasks as Array<{ task: string }>).map((t) => t.task),
    [theirs],
  );
  assert.equal((await w.call("alpha:l2", TEAM_RUN_TOOL, { action: "discover", run: a.run.id, designation: a.run.leader })).code, "not-leading");
  assert.equal((await w.call(LEADER, TEAM_RUN_TOOL, { action: "discover", run: a.run.id, designation: b.run.leader })).code, "not-leading");
  assert.equal((await w.call(WORKER, TEAM_RUN_TOOL, { action: "discover", run: a.run.id, designation: a.run.leader })).code, "not-leading");
  assert.equal(found(reading, loose), undefined);
  assert.equal(changes(w), before, "and the refused readings wrote nothing either");
});

test("a leader that could review a task itself is not told who holds it, who reviews it or whose its branch is, and a hidden workstream's leader reads nothing", async () => {
  const w = world();
  const { a, id, claim } = await one(w);
  const proposal = await proposed(w, id, claim);
  await reviewed(w, await reviewerOf(w, a.scope), proposal);
  w.world.development = () => ({ branches: [branch("work/begun", id, WORKER, { pull: 7 })], checks: () => null });
  assert.equal(found(await discover(w, a), id)!.holder, WORKER);
  // The owner lets the leader review in its workstream as well.
  await reviewerOf(w, a.scope, LEADER);
  const reading = await discover(w, a);
  const seen = found(reading, id)!;
  assert.deepEqual([seen.holder, seen.heldByAnotherSession, seen.review], [undefined, true, { state: "active" }]);
  assert.deepEqual(seen.branches, [{ branch: "work/begun", state: "active", attribution: "registered", pull: 7, checks: null }]);
  assert.deepEqual(reading.sessions, []);
  assert.equal(JSON.stringify(reading).includes(WORKER) || JSON.stringify(reading).includes(REVIEWER), false);
  // A workstream the owner hides from agents is shown to none, its leader included.
  w.db.prepare("INSERT INTO team_workstream_notes(workstream, purpose, hidden, updated_at) VALUES (?, '', 1, ?)").run(a.scope, w.time.now);
  const hidden = await discover(w, a);
  assert.deepEqual([hidden.ok, hidden.tasks, hidden.sessions, hidden.adoption], [true, [], [], { allowed: false, why: "not-allowed" }]);
  policy(w, a.run.id, 1, true);
  assert.equal((await adopt(w, a, id, claim)).code, "not-allowed");
});

/** A run with its plan approved and one task under way outside it, in its workstream. */
async function one(w: CoordinationWorld) {
  const a = await led(w);
  const id = await task(w, "begun", a.scope);
  const claim = await underWay(w, id);
  return { a, id, claim };
}
const refusals = (w: CoordinationWorld, id: string) =>
  (
    w.db.prepare("SELECT reason FROM audit_log WHERE action = 'team-adopt' AND subject = ? AND outcome = 'refused' ORDER BY id").all(id) as Array<{
      reason: string;
    }>
  ).map((r) => r.reason);

test("with no policy, or one that doesn't say the term, a leader adopts nothing: it is refused, and the task and the run are as they were", async () => {
  const w = world();
  const { a, id, claim } = await one(w);
  const was = kept(w, id);
  assert.equal((await adopt(w, a, id, claim)).code, "not-allowed", "no policy");
  policy(w, a.run.id, 1, false);
  const reading = await discover(w, a);
  assert.deepEqual(reading.adoption, { allowed: false, why: "not-allowed" });
  assert.equal(found(reading, id)!.adoptable, true, "it reads that nothing about the task is disputed");
  const refused = await adopt(w, a, id, claim);
  assert.deepEqual([refused.ok, refused.code], [false, "not-allowed"]);
  assert.equal(kept(w, id), was);
  assert.deepEqual(history(w, a.run.id), []);
  assert.equal(w.count("SELECT count(*) AS n FROM team_run_tasks WHERE task = ?", id), 0);
  assert.deepEqual(refusals(w, id), ["not-allowed", "not-allowed"], "each refusal is in the audit log");
  assert.equal((await w.status(LEADER, a.run)).ok, true);
  assert.equal(((await w.status(LEADER, a.run)).allowance as { adoption: boolean }).adoption, false, "and its status says so");
});

test("an undisputed task under way is adopted as it is: its claim, holder, proposal and review go on, the limits stay, and the history names the leader and the revision", async () => {
  const w = world();
  const { a, id, claim } = await one(w);
  policy(w, a.run.id, 1, true);
  const proposal = await proposed(w, id, claim);
  const reviewer = await reviewerOf(w, a.scope);
  const review = await reviewed(w, reviewer, proposal);
  const was = kept(w, id);
  const run = w.runs.run(a.run.id)!;
  const reading = await discover(w, a);
  assert.deepEqual(reading.adoption, { allowed: true, revision: 1 });
  assert.equal(found(reading, id)!.adoptable, true);
  assert.equal(((await w.status(LEADER, a.run)).allowance as { adoption: boolean }).adoption, true);
  const answer = await adopt(w, a, id, claim, { request: "first" });
  assert.deepEqual([answer.ok, answer.outcome, answer.task], [true, "adopted", id], JSON.stringify(answer));
  assert.equal("holder" in answer || "reviewer" in answer, false, "who holds and reviews it isn't said by the act");
  // Nothing is restarted and nobody is replaced.
  assert.equal(kept(w, id), was);
  const named = w.db.prepare("SELECT run, agent, reviewer, revision FROM team_run_tasks WHERE task = ?").get(id);
  assert.deepEqual({ ...named }, { run: a.run.id, agent: WORKER, reviewer: REVIEWER, revision: w.state.task(id)!.revision });
  // The run's limits and its policy are as they were.
  const now = w.runs.run(a.run.id)!;
  assert.deepEqual([now.turnLimit, now.turnsUsed, now.state], [run.turnLimit, run.turnsUsed, run.state]);
  assert.equal(w.count("SELECT count(*) AS n FROM team_autonomy WHERE run = ?", a.run.id), 1);
  assert.equal(w.count("SELECT count(*) AS n FROM team_autonomy_acts WHERE run = ?", a.run.id), 0);
  // The history: the engine's act, with who asked, under which revision, by which request.
  const event = w.db.prepare("SELECT actor, detail FROM team_run_events WHERE run = ? AND action = 'adopt-task'").get(a.run.id) as {
    actor: string;
    detail: string;
  };
  const detail = JSON.parse(event.detail) as Record<string, unknown>;
  assert.equal(event.actor, "engine");
  assert.deepEqual(
    [detail.task, detail.policy, detail.session, detail.designation, detail.request, detail.claim, detail.reviewer],
    [id, 1, LEADER, a.run.leader, "first", claim, REVIEWER],
  );
  assert.deepEqual(history(w, a.run.id), [`adopted ${id} 1`]);
  assert.deepEqual(
    w.autonomy.view(a.run.id).adoptions?.map((x) => [x.outcome, x.task, x.title, x.session, x.revision, x.waits]),
    [["adopted", id, "Task begun", LEADER, 1, false]],
    "the owner's page reads who adopted it and under which revision",
  );
  const task1 = w.db.prepare("SELECT actor FROM work_events WHERE task = ? AND action = 'adopt-task'").get(id) as { actor: string } | undefined;
  assert.equal(JSON.parse(task1?.actor ?? "{}").kind, "engine", "the task's own history says the engine did it, not the owner");
  // The review that was under way is the same review, and its verdict is taken.
  const gave = await w.call(REVIEWER, "review_task", { review, verdict: "approved", findings: [], summary: "Every criterion is covered." });
  assert.equal(gave.ok, true, JSON.stringify(gave));
  assert.equal((w.db.prepare("SELECT state FROM work_reviews WHERE id = ?").get(review) as { state: string }).state, "approved");
  // Its completion is still the owner's: the engine confirmed nothing, and the task is open.
  assert.equal(w.state.task(id)!.status, "open");
  assert.equal((w.db.prepare("SELECT state FROM work_proposals WHERE id = ?").get(proposal) as { state: string }).state, "pending");
  // It is the run's now: the next reading doesn't list it, and a second request for it adopts nothing.
  assert.equal(found(await discover(w, a), id), undefined);
  assert.equal((await adopt(w, a, id, claim)).code, "in-run");
  assert.equal(w.count("SELECT count(*) AS n FROM team_run_tasks WHERE task = ?", id), 1);
});

test("a policy withdrawn, past its time, or replaced by one without the term between the reading and the act lets nothing be adopted", async () => {
  const w = world();
  const { a, id, claim } = await one(w);
  const was = kept(w, id);
  const allowed = async () => (await discover(w, a)).adoption;
  policy(w, a.run.id, 1, true);
  assert.deepEqual(await allowed(), { allowed: true, revision: 1 });
  withdraw(w, a.run.id, 1);
  assert.equal((await adopt(w, a, id, claim)).code, "not-allowed", "withdrawn");
  policy(w, a.run.id, 2, true, { until: w.time.now + 1000 });
  assert.deepEqual(await allowed(), { allowed: true, revision: 2 });
  w.time.now += 2000;
  assert.equal((await adopt(w, a, id, claim)).code, "not-allowed", "past its time");
  policy(w, a.run.id, 3, true);
  assert.deepEqual(await allowed(), { allowed: true, revision: 3 });
  policy(w, a.run.id, 4, false);
  assert.equal((await adopt(w, a, id, claim)).code, "not-allowed", "the newer revision doesn't say it");
  policy(w, a.run.id, 5, true, { actsMax: 1 });
  w.db
    .prepare("INSERT INTO team_autonomy_acts(run, revision, kind, task, detail, reason, at) VALUES (?, 5, 'end-claim', NULL, '{}', 'A step.', ?)")
    .run(a.run.id, w.time.now);
  assert.equal((await adopt(w, a, id, claim)).code, "not-allowed", "every step the owner allowed is used");
  assert.equal(kept(w, id), was);
  assert.deepEqual(history(w, a.run.id), []);
  assert.equal(w.count("SELECT count(*) AS n FROM team_run_tasks WHERE task = ?", id), 0);
});

test("a run that is paused, at its turn limit, without an approved plan or ended adopts nothing, and adopts again when it goes on", async () => {
  const w = world();
  const { a, id, claim } = await one(w);
  policy(w, a.run.id, 1, true);
  w.runs.pause(a.run.id);
  assert.equal((await adopt(w, a, id, claim)).code, "not-allowed", "paused");
  assert.deepEqual((await discover(w, a)).adoption, { allowed: false, why: "not-allowed" });
  w.runs.resume(a.run.id);
  w.runs.pauseAll();
  assert.equal((await adopt(w, a, id, claim)).code, "not-allowed", "every run paused");
  w.runs.resumeAll();
  w.turnsUsed(a.run.id, 10);
  assert.equal((await adopt(w, a, id, claim)).code, "turn-limit");
  assert.deepEqual((await discover(w, a)).adoption, { allowed: false, why: "turn-limit" });
  assert.deepEqual(history(w, a.run.id), []);
  assert.equal(w.runs.run(a.run.id)!.turnLimit, 10, "and the limit is the owner's still");
  // A run whose plan the owner hasn't approved has nothing a task could be adopted beside.
  const b = await w.workstream("Mobile", "alpha:l2", 10);
  policy(w, b.run.id, 1, true);
  const other = await task(w, "other", b.scope);
  const held = await underWay(w, other);
  assert.equal((await adopt(w, b, other, held)).code, "no-plan");
  // The owner raises the limit: the same task is adopted then, by a new request.
  w.runs.setLimit(a.run.id, 12, { limit: 10, revision: w.runs.turnsRevision(w.project) });
  assert.equal((await adopt(w, a, id, claim)).outcome, "adopted");
  w.runs.stop(a.run.id);
  const late = await task(w, "late", a.scope);
  assert.equal((await adopt(w, a, late, await underWay(w, late))).code, "not-leading", "an ended run is led by nobody");
});

test("a task that became disputed between the reading and the act stays where it is and waits for the owner, asked once, while what is undisputed is adopted", async () => {
  const w = world();
  const { a, id, claim } = await one(w);
  policy(w, a.run.id, 1, true);
  const clear = await task(w, "clear", a.scope);
  const clearClaim = await underWay(w, clear);
  const proposal = await proposed(w, id, claim);
  const reviewer = await reviewerOf(w, a.scope);
  const review = await reviewed(w, reviewer, proposal);
  assert.equal(found(await discover(w, a), id)!.adoptable, true, "as the leader read it");
  // The reviewer asks for changes before the leader acts.
  await w.call(REVIEWER, "review_task", {
    review,
    verdict: "changes-requested",
    findings: [{ blocking: true, criterion: 1, text: "No test is shown." }],
    summary: "Not every criterion is covered.",
  });
  const was = kept(w, id);
  const left = await adopt(w, a, id, claim, { request: "ask-1" });
  assert.deepEqual([left.ok, left.outcome, left.reasons], [true, "left", ["changes-requested"]], JSON.stringify(left));
  assert.equal(kept(w, id), was, "nothing about the task changed");
  assert.equal(w.count("SELECT count(*) AS n FROM team_run_tasks WHERE task = ?", id), 0);
  assert.deepEqual(history(w, a.run.id), [`left ${id} 1 waits`]);
  // Asked again by the same request: what was recorded is answered, and nothing is written.
  const before = changes(w);
  const same = await adopt(w, a, id, claim, { request: "ask-1" });
  assert.deepEqual([same.ok, same.repeated, same.outcome, same.reasons], [true, true, "left", ["changes-requested"]]);
  assert.equal(changes(w), before, "it wrote nothing");
  // Asked again by a new request: refused. The one line stands, and the new request is bound to nothing.
  const again = await adopt(w, a, id, claim, { request: "ask-2" });
  assert.deepEqual([again.ok, again.code, again.outcome], [false, "asked-before", undefined], JSON.stringify(again));
  assert.deepEqual(refusals(w, id), ["asked-before"]);
  assert.deepEqual(history(w, a.run.id), [`left ${id} 1 waits`]);
  assert.equal(w.count("SELECT count(*) AS n FROM team_run_events WHERE run = ? AND action IN ('adopt-task', 'adopt-left')", a.run.id), 1);
  // The leader reads that it asked, and why the task waits.
  const reading = await discover(w, a);
  assert.deepEqual([found(reading, id)!.adoptable, found(reading, id)!.leftToOwner, found(reading, id)!.asked], [false, ["changes-requested"], true]);
  assert.deepEqual(
    (reading.waiting as Array<{ task: string; reasons: string[] }>).map((x) => [x.task, x.reasons]),
    [[id, ["changes-requested"]]],
  );
  // Everything undisputed goes on.
  assert.equal((await adopt(w, a, clear, clearClaim)).outcome, "adopted");
  assert.deepEqual(history(w, a.run.id), [`left ${id} 1 waits`, `adopted ${clear} 1`]);
  const page = w.autonomy.view(a.run.id).adoptions!;
  assert.deepEqual(
    page.map((x) => [x.outcome, x.task, x.session, x.revision, x.reasons, x.waits]),
    [
      ["left", id, LEADER, 1, ["changes-requested"], true],
      ["adopted", clear, LEADER, 1, [], false],
    ],
  );
  // The question ends by itself when the owner takes the task into the run.
  const t = w.state.task(id)!;
  w.runs.adoptTask(a.run.id, id, { revision: t.revision, claim });
  assert.deepEqual(history(w, a.run.id), [`left ${id} 1`, `adopted ${clear} 1`], "it waits no more, and the owner's adoption is the owner's own line");
});

test("a claim or a task that changed since the reading is refused, and what the leader may not be told of stays untold", async () => {
  const w = world();
  const { a, id, claim } = await one(w);
  policy(w, a.run.id, 1, true);
  const read = w.state.task(id)!.revision;
  assert.equal((await adopt(w, a, id, "another-claim")).code, "stale");
  assert.equal((await adopt(w, a, id, claim, { revision: read + 1 })).code, "stale-revision");
  assert.equal((await adopt(w, a, "no-such-task", claim)).code, "unknown");
  const free = await task(w, "free", a.scope);
  assert.equal((await adopt(w, a, free, claim)).code, "stale", "a task nobody holds is not work under way");
  // The holder lets go between the reading and the act.
  const let1 = await w.call(WORKER, "release_task", { claim, reason: "Something else came up." });
  assert.equal(let1.ok, true, JSON.stringify(let1));
  assert.equal((await adopt(w, a, id, claim)).code, "stale");
  assert.deepEqual(history(w, a.run.id), []);
  // A malformed request is refused by the tool before anything is read.
  const malformed = await w.call(LEADER, TEAM_RUN_TOOL, { action: "adopt", run: a.run.id, designation: a.run.leader, task: id });
  assert.equal(malformed.ok, false);
  assert.deepEqual(refusals(w, id), ["stale", "stale-revision", "stale"]);
});

test("a repeated request answers what was recorded and adopts nothing twice, and an id used for another request is refused, also after a restart", async (t) => {
  const dir = join(root, `restart-${++made}`);
  mkdirSync(dir, { recursive: true });
  const file = join(dir, "ledger.db");
  const w = coordinationWorld(dir, { file });
  t.after(() => w.db.close());
  const { a, id, claim } = await one(w);
  policy(w, a.run.id, 1, true);
  const other = await task(w, "other", a.scope);
  const otherClaim = await underWay(w, other, "alpha:w1");
  const revision = w.state.task(id)!.revision;
  const first = await adopt(w, a, id, claim, { request: "same" });
  assert.equal(first.outcome, "adopted");
  const was = kept(w, id);
  const before = changes(w);
  const again = await adopt(w, a, id, claim, { request: "same", revision });
  assert.deepEqual([again.ok, again.repeated, again.outcome, again.task], [true, true, "adopted", id]);
  assert.equal(changes(w), before, "nothing was written for it");
  // The same id for another task, or for another reading of the same task: refused, and nothing is adopted under it.
  assert.equal((await adopt(w, a, other, otherClaim, { request: "same" })).code, "request-reused");
  assert.equal((await adopt(w, a, id, claim, { request: "same", revision: revision + 1 })).code, "request-reused");
  assert.equal(w.count("SELECT count(*) AS n FROM team_run_tasks WHERE task = ?", other), 0);
  // alpha:w1 isn't on the run's list: its task is left to the owner, under a request of its own.
  const left = await adopt(w, a, other, otherClaim, { request: "left" });
  assert.deepEqual([left.outcome, left.reasons], ["left", ["holder-outside"]]);
  const told = history(w, a.run.id);
  assert.deepEqual(told, [`adopted ${id} 1`, `left ${other} 1 waits`]);
  // The engine stops in the middle and starts on the same ledger, with the policy withdrawn meanwhile.
  const next = coordinationWorld(dir, { file });
  t.after(() => next.db.close());
  next.time.now = w.time.now + 1;
  withdraw(next, a.run.id, 1);
  const replayed = await adopt(next, a, id, claim, { request: "same", revision });
  assert.deepEqual([replayed.ok, replayed.repeated, replayed.outcome, replayed.task], [true, true, "adopted", id], "the same call answers what was recorded");
  const asked = await adopt(next, a, other, otherClaim, { request: "left" });
  assert.deepEqual([asked.ok, asked.repeated, asked.outcome, asked.reasons], [true, true, "left", ["holder-outside"]]);
  assert.equal((await adopt(next, a, other, otherClaim, { request: "same" })).code, "request-reused", "the id is still taken");
  assert.equal((await adopt(next, a, other, otherClaim, { request: "new" })).code, "not-allowed", "and a new request is decided as the ledger stands now");
  assert.equal(kept(next, id), was);
  assert.deepEqual(history(next, a.run.id), told);
  assert.equal(next.count("SELECT count(*) AS n FROM team_run_events WHERE run = ? AND action IN ('adopt-task', 'adopt-left')", a.run.id), 2);
});

test("the leader of another workstream or of another run adopts nothing here, and a task of another part or another run is left to the owner", async () => {
  const w = world();
  const { a, id, claim } = await one(w);
  const b = await led(w, "Mobile", "alpha:l2");
  policy(w, a.run.id, 1, true);
  policy(w, b.run.id, 1, true);
  // Mobile's leader by Parser's run, and by its own run for Parser's task.
  const through = await w.call("alpha:l2", TEAM_RUN_TOOL, {
    ...{ action: "adopt", run: a.run.id, designation: a.run.leader },
    ...{ task: id, revision: w.state.task(id)!.revision, claim, request: "theirs" },
  });
  assert.equal(through.code, "not-leading");
  const crossed = await w.call("alpha:l2", TEAM_RUN_TOOL, {
    ...{ action: "adopt", run: a.run.id, designation: b.run.leader },
    ...{ task: id, revision: w.state.task(id)!.revision, claim, request: "theirs-2" },
  });
  assert.equal(crossed.code, "not-leading");
  const reached = await adopt(w, b, id, claim);
  assert.deepEqual([reached.outcome, reached.reasons], ["left", ["scope"]], "another workstream's task stays in its workstream");
  assert.equal(w.count("SELECT count(*) AS n FROM team_run_tasks WHERE task = ?", id), 0);
  // Mobile's leader is never shown the task, and its reading says nothing of what it asked about it: not the
  // task's id, not why it stays, not when. A reading tells a leader only of what its designation reaches now.
  const mobile = await discover(w, b);
  assert.deepEqual([mobile.ok, mobile.tasks, mobile.waiting], [true, [], []], JSON.stringify(mobile));
  assert.equal(JSON.stringify(mobile).includes(id), false, "Parser's task is named nowhere in Mobile's reading");
  // The owner's history of Mobile's run is whole: the question is there and waits.
  assert.deepEqual(
    w.autonomy.view(b.run.id).adoptions?.map((x) => [x.outcome, x.task, x.title, x.session, x.reasons, x.waits]),
    [["left", id, "Task begun", "alpha:l2", ["scope"], true]],
  );
  // A task of the project that is in no workstream isn't a workstream's leader's either.
  const loose = await task(w, "loose");
  const looseClaim = await underWay(w, loose);
  assert.deepEqual((await adopt(w, a, loose, looseClaim)).reasons, ["scope"]);
  const parser = await discover(w, a);
  assert.deepEqual([(parser.tasks as Array<{ task: string }>).map((t) => t.task), parser.waiting], [[id], []], "nor is Parser's leader told of the loose one");
  assert.deepEqual(history(w, b.run.id), [`left ${id} 1 waits`]);
  assert.deepEqual(history(w, a.run.id), [`left ${loose} 1 waits`]);
  // Parser's own leader adopts its task. Then it is that run's: Mobile's question about it ends by itself.
  assert.equal((await adopt(w, a, id, claim)).outcome, "adopted");
  assert.equal((w.db.prepare("SELECT run FROM team_run_tasks WHERE task = ?").get(id) as { run: string }).run, a.run.id);
  assert.deepEqual(history(w, b.run.id), [`left ${id} 1`], "it no longer waits: the task is a run's now");
  const asked = await adopt(w, b, id, claim);
  assert.deepEqual([asked.ok, asked.code], [false, "asked-before"], "and it is not asked of the owner a second time");
  assert.equal(w.count("SELECT count(*) AS n FROM team_run_events WHERE run = ? AND action = 'adopt-left'", b.run.id), 1);
});

test("a new request for a task that already waits for the owner is refused and bound to nothing, so no answered request ever answers anything else, also after a restart", async (t) => {
  const dir = join(root, `replay-${++made}`);
  mkdirSync(dir, { recursive: true });
  const file = join(dir, "ledger.db");
  const w = coordinationWorld(dir, { file });
  t.after(() => w.db.close());
  const { a, id, claim } = await one(w);
  policy(w, a.run.id, 1, true);
  const revision = w.state.task(id)!.revision;
  const was = kept(w, id);
  /** What development coordination says of the task's branches, in whichever engine is asked. */
  const branches = (world: CoordinationWorld, list: BranchSeen[]) => {
    world.world.development = () => ({ branches: list, checks: () => null });
  };
  const lines = (world: CoordinationWorld) =>
    world.count("SELECT count(*) AS n FROM team_run_events WHERE run = ? AND action IN ('adopt-task', 'adopt-left')", a.run.id);
  const inRun = (world: CoordinationWorld) => world.count("SELECT count(*) AS n FROM team_run_tasks WHERE task = ?", id);
  const replaysLeft = async (world: CoordinationWorld, why: string) => {
    const answer = await adopt(world, a, id, claim, { request: "A", revision });
    assert.deepEqual([answer.ok, answer.repeated, answer.outcome, answer.reasons], [true, true, "left", ["branch-of-another"]], why);
  };

  // Another session's open branch is registered for the task. Request A: the task is left to the owner.
  branches(w, [branch("work/begun", id, "alpha:w1")]);
  const first = await adopt(w, a, id, claim, { request: "A" });
  assert.deepEqual([first.ok, first.outcome, first.reasons], [true, "left", ["branch-of-another"]], JSON.stringify(first));
  // A new request B for it, while it is disputed still: refused. A success that is recorded nowhere is never said.
  const second = await adopt(w, a, id, claim, { request: "B" });
  assert.notEqual(second.ok, true, `nothing is recorded under B, so B is not answered as done: ${JSON.stringify(second)}`);
  assert.deepEqual([second.ok, second.code], [false, "asked-before"]);
  assert.deepEqual([lines(w), inRun(w), refusals(w, id)], [1, 0, ["asked-before"]]);
  // The dispute changes, and stays one: A answers what was recorded, B is refused as before, and the owner is asked once.
  branches(w, [branch("work/begun", id, WORKER), branch("work/second", id, null, { state: "complete" })]);
  await replaysLeft(w, "the reasons recorded with A, not the ones that hold now");
  assert.equal((await adopt(w, a, id, claim, { request: "B" })).code, "asked-before");
  const reading = await discover(w, a);
  assert.deepEqual(
    [found(reading, id)!.leftToOwner, found(reading, id)!.asked, (reading.waiting as Array<{ reasons: string[] }>).map((x) => x.reasons)],
    [["several-branches", "branch-of-another"], true, [["branch-of-another"]]],
    "the reading says why it would stay now, and what the owner was asked",
  );
  // A's id for anything else is refused.
  assert.equal((await adopt(w, a, id, claim, { request: "A", revision: revision + 1 })).code, "request-reused");
  assert.equal((await adopt(w, a, id, "another-claim", { request: "A" })).code, "request-reused");
  assert.deepEqual([lines(w), inRun(w)], [1, 0]);

  // The engine restarts on the same ledger. Both answer as before.
  const next = coordinationWorld(dir, { file });
  t.after(() => next.db.close());
  next.time.now = w.time.now + 1;
  branches(next, [branch("work/begun", id, "alpha:w1")]);
  await replaysLeft(next, "after a restart");
  assert.equal((await adopt(next, a, id, claim, { request: "B" })).code, "asked-before", "after a restart");
  // The other session's branch is gone, and neither the task's revision nor its claim changed.
  branches(next, []);
  assert.equal(kept(next, id), was);
  // A was answered: sent again, it answers the same and moves nothing into the run.
  await replaysLeft(next, "after the dispute ended");
  assert.deepEqual([lines(next), inRun(next)], [1, 0], "a retry of a request that was answered `left` adopts nothing");
  // B was refused and bound to nothing: sent again it is a request like any other, decided as the ledger stands now.
  const taken = await adopt(next, a, id, claim, { request: "B" });
  assert.deepEqual([taken.ok, taken.repeated, taken.outcome, taken.key], [true, undefined, "adopted", "adopted-1"], JSON.stringify(taken));
  assert.deepEqual([lines(next), inRun(next)], [2, 1]);
  // From here B is bound to that answer, and A to its own. Neither id is good for anything else.
  const replays = async (world: CoordinationWorld, why: string) => {
    await replaysLeft(world, why);
    const b2 = await adopt(world, a, id, claim, { request: "B", revision });
    assert.deepEqual([b2.ok, b2.repeated, b2.outcome, b2.task], [true, true, "adopted", id], why);
    assert.equal((await adopt(world, a, id, claim, { request: "B", revision: revision + 1 })).code, "request-reused", why);
    assert.equal((await adopt(world, a, id, "another-claim", { request: "A", revision })).code, "request-reused", why);
    assert.deepEqual([lines(world), inRun(world)], [2, 1], why);
  };
  await replays(next, "before the next restart");
  const last = coordinationWorld(dir, { file });
  t.after(() => last.db.close());
  last.time.now = next.time.now + 1;
  branches(last, [branch("work/begun", id, "alpha:w1")]);
  await replays(last, "after it, whatever is said of the branch now");
  assert.deepEqual(history(last, a.run.id), [`left ${id} 1`, `adopted ${id} 1`]);
  assert.equal(kept(last, id), was, "and the task is as it was: its claim, its holder, its revision");
});

test("a task another run has, one that is held and one under arbitration stay where they are, and the question waits while the task isn't this run's", async () => {
  const w = world();
  const { a, id, claim } = await one(w);
  const b = await led(w, "Mobile", "alpha:l2");
  policy(w, a.run.id, 1, true);
  // Another run has the task, which Parser's leader still reaches: as storage would hold it, whoever wrote it.
  w.db
    .prepare("INSERT INTO team_run_tasks(task, run, key, position, revision, created_at) VALUES (?, ?, 'begun', 5, ?, ?)")
    .run(id, b.run.id, w.state.task(id)!.revision, w.time.now);
  const reasons = async () => found(await discover(w, a), id)?.leftToOwner;
  assert.deepEqual(await reasons(), ["other-run", "holder-elsewhere"]);
  assert.equal(found(await discover(w, a), id)!.inAnotherRun, true);
  // That run's leader manages its review rounds, and a round without progress holds the task (decision 4).
  w.db
    .prepare(
      `INSERT INTO team_autonomy(run, revision, written_at, until, workers, reviewers, standby, end_claims, grace_ms, acts_max, review_rounds)
        VALUES (?, 1, ?, ?, '[]', 'off', '[]', 0, 600000, 40, 2)`,
    )
    .run(b.run.id, w.time.now, w.time.now + HOUR);
  w.db
    .prepare("INSERT INTO team_review_rounds(review, run, task, claim, policy, rounds, progress, at) VALUES ('v1', ?, ?, ?, 1, 2, 0, ?)")
    .run(b.run.id, id, claim, w.time.now);
  w.db
    .prepare("INSERT INTO team_review_holds(id, run, task, claim, review, rounds, policy, held, at, state) VALUES ('h1', ?, ?, ?, 'v1', 2, 1, 1, ?, 'held')")
    .run(b.run.id, id, claim, w.time.now);
  assert.deepEqual(await reasons(), ["other-run", "holder-elsewhere", "held"]);
  // An independent session is asked to rule on it.
  const arbiter = (await w.claims.designate(w.project, "alpha:w1", ARBITER)).designation;
  w.db
    .prepare(
      `INSERT INTO team_arbitrations(id, hold, run, task, claim, proposal, review, asked_by, why, session, designation, state, asked_at, lapses_at)
        VALUES ('a1', 'h1', ?, ?, ?, 'p', 'v1', 'alpha:l2', 'They disagree.', 'alpha:w1', ?, 'open', ?, ?)`,
    )
    .run(b.run.id, id, claim, arbiter, w.time.now, w.time.now + 60_000);
  assert.deepEqual(await reasons(), ["other-run", "holder-elsewhere", "held", "arbitration"]);
  const was = kept(w, id);
  const left = await adopt(w, a, id, claim);
  assert.deepEqual([left.outcome, left.reasons], ["left", ["other-run", "holder-elsewhere", "held", "arbitration"]]);
  assert.equal(kept(w, id), was);
  assert.equal((w.db.prepare("SELECT run FROM team_run_tasks WHERE task = ?").get(id) as { run: string }).run, b.run.id, "it is the other run's still");
  assert.equal(w.count("SELECT count(*) AS n FROM team_review_holds WHERE state = 'held'"), 1);
  assert.equal(w.count("SELECT count(*) AS n FROM team_arbitrations WHERE state = 'open'"), 1);
  assert.deepEqual(history(w, a.run.id), [`left ${id} 1 waits`], "asked of the owner while it is another run's");
  w.runs.stop(a.run.id);
  assert.deepEqual(history(w, a.run.id), [`left ${id} 1`], "and no more once the run that asked has ended");
});

/** A branch as development coordination has it. */
const branch = (ref: string, of: string, session: string | null, more: Partial<BranchSeen> = {}): BranchSeen => ({
  ref,
  session,
  source: session ? "registered" : "unknown",
  task: of,
  pull: null,
  state: "active",
  commit_id: `commit-${ref}`,
  ...more,
});

test("a task's branch, pull request and checks are read from development coordination only, and a branch that isn't plainly the holder's leaves the task to the owner", async () => {
  const w = world();
  const { a, id, claim } = await one(w);
  policy(w, a.run.id, 1, true);
  const asked: string[] = [];
  const seen = (branches: BranchSeen[]) => {
    w.world.development = (project) => {
      assert.equal(project, w.project);
      return {
        branches,
        checks: (commit, ref) => (
          asked.push(`${ref} at ${commit}`), commit === "commit-work/begun" ? { state: "passed", passed: 3, failed: 0, pending: 0 } : null
        ),
      };
    };
  };
  // The holder's own branch, with its pull request and its checks: shown, and nothing is disputed.
  seen([
    branch("work/begun", id, WORKER, { pull: 7 }),
    branch("work/else", "another-task", "alpha:w1"),
    branch("work/old", id, "alpha:w1", { state: "merged" }),
  ]);
  const reading = await discover(w, a);
  assert.deepEqual(found(reading, id)!.branches, [
    {
      branch: "work/begun",
      state: "active",
      attribution: "registered",
      pull: 7,
      session: WORKER,
      checks: { state: "passed", passed: 3, failed: 0, pending: 0 },
    },
  ]);
  assert.deepEqual(asked, ["work/begun at commit-work/begun"], "checks are asked for the branch at the exact commit development coordination has");
  assert.equal(found(reading, id)!.adoptable, true);
  assert.deepEqual(reading.sessions, [{ session: WORKER, holds: [id], reviews: [], branches: ["work/begun"] }]);
  // A branch another session registered for the task.
  seen([branch("work/begun", id, "alpha:w1")]);
  assert.deepEqual(found(await discover(w, a), id)!.leftToOwner, ["branch-of-another"]);
  // More than one open branch, one of them nobody's.
  seen([branch("work/begun", id, WORKER), branch("work/second", id, null, { state: "complete" })]);
  assert.deepEqual(found(await discover(w, a), id)!.leftToOwner, ["several-branches", "branch-of-another"]);
  const left = await adopt(w, a, id, claim);
  assert.deepEqual([left.outcome, left.reasons], ["left", ["several-branches", "branch-of-another"]]);
  assert.equal(w.count("SELECT count(*) AS n FROM team_run_tasks WHERE task = ?", id), 0);
  // Where development coordination isn't on for agents in the project, nothing of a branch is read or told.
  w.world.development = () => null;
  const quiet = await discover(w, a);
  assert.deepEqual([found(quiet, id)!.branches, found(quiet, id)!.adoptable], [[], true]);
});

test("a holder or a reviewer the run doesn't name, the leader's own task and an approval that waits for the owner each leave it to the owner", async () => {
  const w = world();
  const a = await led(w);
  policy(w, a.run.id, 1, true, { workers: [WORKER] });
  const reviewer = await reviewerOf(w, a.scope);
  const reasons = async (id: string) => found(await discover(w, a), id)!.leftToOwner ?? [];
  // Held by a session the run doesn't list, and by the leader itself: nobody adds a session or its own work to a run.
  const outside = await task(w, "outside", a.scope);
  await underWay(w, outside, "alpha:w1");
  assert.deepEqual(await reasons(outside), ["holder-outside"]);
  const own = await task(w, "own", a.scope);
  const ownClaim = await underWay(w, own, LEADER);
  assert.deepEqual(await reasons(own), ["own-task"]);
  assert.deepEqual((await adopt(w, a, own, ownClaim)).reasons, ["own-task"]);
  // A review under way by a session the run doesn't list: adopting would end it, so it isn't adopted.
  const seen = await task(w, "seen", a.scope);
  const seenClaim = await underWay(w, seen);
  const proposal = await proposed(w, seen, seenClaim);
  const review = await reviewed(w, reviewer, proposal);
  assert.deepEqual(await reasons(seen), ["reviewer-outside"]);
  // Its approval waits for the owner's confirmation: the owner is the one it is asked of.
  await w.call(REVIEWER, "review_task", { review, verdict: "approved", findings: [], summary: "Every criterion is covered." });
  assert.deepEqual(await reasons(seen), ["awaits-confirmation"]);
  // Somebody's request for the task still waits for the owner: the owner's answer to that comes first.
  const wanted = await task(w, "wanted", a.scope);
  await underWay(w, wanted);
  assert.deepEqual(await reasons(wanted), []);
  w.db
    .prepare(
      `INSERT INTO work_claim_requests(id, task, project, revision, terms, session, integration, principal, trust, state, created_at, expires_at)
        SELECT 'q1', task, project, revision, terms, 'alpha:w1', 'alpha', principal, trust, 'pending', ?, ? FROM work_claim_requests WHERE task = ?`,
    )
    .run(w.time.now, w.time.now + HOUR, wanted);
  assert.deepEqual(await reasons(wanted), ["request-open"]);
  assert.deepEqual(history(w, a.run.id), [`left ${own} 1 waits`]);
});

test("storage holds a leader's adoption to a policy that says the term and stands, a request's id to one use, and a task to one question", async () => {
  const w = world();
  const { a, id, claim } = await one(w);
  const write = (action: string, detail: Record<string, unknown>, actor = "engine", at = w.time.now) =>
    w.db.prepare("INSERT INTO team_run_events(run, action, actor, detail, at) VALUES (?, ?, ?, ?, ?)").run(a.run.id, action, actor, JSON.stringify(detail), at);
  const refused = /No policy lets this run's leader adopt a task now/;
  const row = (request: string, more: Record<string, unknown> = {}) => ({ task: id, policy: 1, session: LEADER, request, ...more });
  // No policy; one without the term; one that is withdrawn, not yet written, or past its time; a paused run.
  for (const action of ["adopt-task", "adopt-left"]) assert.throws(() => write(action, row("r0")), refused, action);
  policy(w, a.run.id, 1, false);
  assert.throws(() => write("adopt-task", row("r0")), refused, "no term");
  policy(w, a.run.id, 2, true);
  assert.throws(() => write("adopt-left", row("r0")), refused, "another revision's name");
  assert.throws(() => write("adopt-left", row("r0", { policy: 2 }), "engine", w.time.now - 10), refused, "before it was written");
  assert.throws(() => write("adopt-left", row("r0", { policy: 2 }), "engine", w.time.now + HOUR), refused, "past its time");
  assert.throws(() => write("adopt-left", { task: id, request: "r0" }), refused, "no revision named");
  w.runs.pause(a.run.id);
  assert.throws(() => write("adopt-left", row("r0", { policy: 2 })), refused, "paused");
  w.runs.resume(a.run.id);
  w.runs.pauseAll();
  assert.throws(() => write("adopt-left", row("r0", { policy: 2 })), refused, "every run paused");
  w.runs.resumeAll();
  // It stands: the line is written. The owner's own lines were never held to any of it.
  write("adopt-left", row("r1", { policy: 2 }));
  write("adopt-task", { task: id }, "owner");
  // One request id in a run, whatever it was used for, and one question a task.
  assert.throws(() => write("adopt-task", row("r1", { policy: 2, task: "another" })), /UNIQUE/);
  assert.throws(() => write("adopt-left", row("r2", { policy: 2 })), /UNIQUE/);
  write("adopt-task", row("r2", { policy: 2 }));
  // A newer revision without the term ends what the older one allowed.
  policy(w, a.run.id, 3, false);
  assert.throws(() => write("adopt-task", row("r3", { policy: 2, task: "another" })), refused);
  withdraw(w, a.run.id, 3);
  assert.throws(() => write("adopt-task", row("r3", { policy: 2, task: "another" })), refused, "a withdrawn revision brings no older one back");
  // The term is part of the revision: it is never changed afterwards.
  assert.throws(() => w.db.prepare("UPDATE team_autonomy SET adopts = 1 WHERE run = ? AND revision = 1").run(a.run.id), /only withdrawn, once/);
  assert.equal(claim.length > 0, true);
});
