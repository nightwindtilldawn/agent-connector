// Review rounds a run's leader manages (docs/team-review-rounds.md): how progress is measured, read without an
// engine, and what storage holds of rounds, holds and arbitrations whoever writes, with "approval apart from
// judgment" (ADR 0012) for an arbiter in both orders.
import "./team/homes.ts";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { REPORT_SCHEMA } from "../src/api-types.ts";
import { endForbidden } from "../src/deployment/reconcile.ts";
import { leadersRound, progressOf, type Round, roundOf, standingHold, withoutProgress } from "../src/team-review-rounds.ts";
import { roleTemplates } from "../src/working-roles.ts";
import { type CoordinationWorld, coordinationWorld, planTask } from "./team-coordination-world.ts";

const root = mkdtempSync(join(tmpdir(), "ac-team-review-rounds-"));
after(() => rmSync(root, { recursive: true, force: true }));
let made = 0;
const world = () => coordinationWorld(join(root, `w${++made}`));
const ARBITER = roleTemplates().find((r) => r.actions.includes("arbitrate"))!.id;

/** What a proposal shows: its evidence by label, the criteria it reports met and what each cites, and its words. */
interface Shows {
  evidence?: string[];
  met?: number[];
  cites?: Record<number, number[]>;
  notApplicable?: number[];
  note?: string;
  summary?: string;
}

/** A round as the ledger would hold it: the blocking findings' criteria (null: none named), and what the proposal shows. */
function round(id: string, blocking: Array<number | null>, shows: Shows = {}): Round {
  const { evidence = ["file"], met = [0, 1], cites = {}, notApplicable = [], note, summary = "Done." } = shows;
  return roundOf(
    {
      id,
      review: JSON.stringify({
        schema: "review/1",
        verdict: "changes-requested",
        findings: blocking.map((criterion) => ({ blocking: true, text: "Not shown.", ...(criterion !== null && { criterion }) })),
      }),
    },
    {
      evidence: JSON.stringify(evidence.map((label) => ({ label, ref: "work/x.md" }))),
      report: JSON.stringify({
        schema: REPORT_SCHEMA,
        revision: 1,
        criteria: [
          ...met.map((index) => ({ index, status: "met", evidence: cites[index] ?? [0], ...(note && { note }) })),
          ...notApplicable.map((index) => ({ index, status: "not-applicable", reason: "It doesn't apply." })),
        ],
        summary,
      }),
    },
  );
}

test("progress is a finding closed by the reviewer's own word, a criterion newly shown met, or new evidence for an open finding, each once", () => {
  // The first proposal shows criteria met for the first time. The same proposal again shows nothing new.
  const same = [round("v1", [1]), round("v2", [1]), round("v3", [1])];
  assert.deepEqual(progressOf(same), [true, false, false]);
  assert.equal(withoutProgress(same), 2);
  // A finding the reviewer no longer raises, in a verdict that still names one, was closed by the reviewer's own word.
  assert.deepEqual(progressOf([round("v1", [0, 1]), round("v2", [1])]), [true, true]);
  // One that comes back was not closed: closing it a second time counts for nothing.
  assert.deepEqual(progressOf([round("v1", [1]), round("v2", [0]), round("v3", [1]), round("v4", [0])]), [true, true, true, false]);
  // A criterion newly reported met with evidence is progress, once.
  assert.deepEqual(progressOf([round("v1", [1], { met: [0] }), round("v2", [1]), round("v3", [1])]), [true, true, false]);
  // New evidence cited for the criterion a finding names answers it, the first time, and not again for that finding.
  const answered = [round("v1", [1]), round("v2", [1], { evidence: ["file, fixed"] }), round("v3", [1], { evidence: ["file, fixed again"] })];
  assert.deepEqual(progressOf(answered), [true, true, false]);
  // For a finding that names no criterion, new evidence anywhere in the proposal answers it.
  assert.deepEqual(progressOf([round("v1", [null]), round("v2", [null], { evidence: ["file", "a test run"] })]), [true, true]);
  // Counted from where the matter was last dealt with: what went before a hold isn't counted against the rounds after it.
  assert.equal(withoutProgress(same, 2), 1);
  assert.equal(withoutProgress(same, 3), 0);
  // A verdict or a report that can't be read shows nothing: no progress, and nothing thrown.
  assert.deepEqual(progressOf([roundOf({ id: "v1", review: "{" }, undefined), roundOf({ id: "v2", review: null }, { report: "x", evidence: "x" })]), [
    false,
    false,
  ]);
});

test("no progress: other words, a criterion turned not applicable, evidence nobody cites, or a change request that names no finding defer no hold", () => {
  const first = round("v1", [1]);
  const none = (second: Round, why: string) => assert.deepEqual(progressOf([first, second]), [true, false], why);
  // The same blocking finding stays, and only the report's words differ.
  none(round("v2", [1], { note: "Looked at it again." }), "a note");
  none(round("v2", [1], { summary: "Done, differently." }), "a summary");
  assert.deepEqual(
    progressOf([round("v1", [null]), round("v2", [null], { summary: "Done, differently." })]),
    [true, false],
    "for a finding that names no criterion",
  );
  // The criterion the finding names went from met to not applicable: that shows nothing for it.
  none(round("v2", [1], { met: [0], notApplicable: [1] }), "met turned not applicable");
  // Evidence that isn't cited for the finding's criterion, and the same evidence in another place.
  none(round("v2", [1], { evidence: ["file", "another"], cites: { 0: [1] } }), "evidence cited for another criterion");
  none(round("v2", [1], { evidence: ["another", "file"], cites: { 0: [1], 1: [1] } }), "the same evidence in another position");
  // Two items the proposal gave all along, cited the other way round: the open finding's criterion now cites one it
  // didn't before, and nothing is new. The hold two such rounds bring isn't put off.
  const two = { evidence: ["first", "second"], cites: { 0: [0], 1: [1] } };
  const swapped = [round("v1", [1], two), round("v2", [1], two), round("v3", [1], { ...two, cites: { 0: [1], 1: [0] } })];
  assert.deepEqual(progressOf(swapped), [true, false, false], "citations swapped between criteria");
  assert.equal(withoutProgress(swapped), 2);
  // A change request with no blocking finding says nothing of what was open. It closes nothing, so what was open is
  // still open afterwards: the next verdict that names the same finding closed nothing either.
  const empty = [first, round("v2", []), round("v3", [1])];
  assert.deepEqual(progressOf(empty), [true, false, false]);
  assert.equal(withoutProgress(empty), 2);
  // Only a verdict that names a blocking finding and leaves the open one out closes it.
  assert.deepEqual(progressOf([first, round("v2", []), round("v3", [0])]), [true, false, true]);
  // And one that never named any has nothing that could be closed or answered.
  assert.deepEqual(progressOf([round("v1", []), round("v2", [], { evidence: ["more"] }), round("v3", [])]), [true, false, false]);
});

const HOUR = 3_600_000;
/** A revision of a run's policy, as the owner's write stores it. */
function policy(w: CoordinationWorld, run: string, revision: number, rounds: number, more: { until?: number; actsMax?: number } = {}) {
  w.db
    .prepare(
      "INSERT INTO team_autonomy(run, revision, written_at, until, workers, reviewers, standby, end_claims, grace_ms, acts_max, review_rounds) VALUES (?, ?, ?, ?, '[]', 'off', '[]', 0, 600000, ?, ?)",
    )
    .run(run, revision, w.time.now, more.until ?? w.time.now + HOUR, more.actsMax ?? 40, rounds);
}
/** That a verdict was the leader's to manage, as the engine records it when the verdict is given. */
const decided = (w: CoordinationWorld, review: string, run: string, task: string, more: { policy?: number; rounds?: number; progress?: number } = {}) =>
  w.db
    .prepare("INSERT INTO team_review_rounds(review, run, task, claim, policy, rounds, progress, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
    .run(review, run, task, `claim-${task}`, more.policy ?? 1, more.rounds ?? 2, more.progress ?? 0, w.time.now);
/** A hold by a verdict that was decided as the leader's, without progress. */
const hold = (w: CoordinationWorld, id: string, run: string, task: string) => {
  decided(w, `verdict-${id}`, run, task);
  w.db
    .prepare("INSERT INTO team_review_holds(id, run, task, claim, review, rounds, policy, held, at, state) VALUES (?, ?, ?, ?, ?, 2, 1, 1, ?, 'held')")
    .run(id, run, task, `claim-${task}`, `verdict-${id}`, w.time.now);
};

test("a change request is recorded as the leader's only under the run's policy as it stands at that write, and the record is kept as it was", async () => {
  const w = world();
  const a = await w.workstream("Parser", "alpha:l1", 10);
  const b = await w.workstream("Mobile", "alpha:l2", 10);
  const refused = /only under the run's policy as it stands/;
  // No policy, and a policy that says nothing of review rounds: the owner's rule, and no record.
  assert.throws(() => decided(w, "v0", a.run.id, "t1"), refused);
  policy(w, a.run.id, 1, 0);
  assert.throws(() => decided(w, "v0", a.run.id, "t1", { rounds: 2 }), refused);
  assert.equal(leadersRound(w.db, "v0"), false);
  // The owner's number, in its revision: only that number, that revision and that run.
  policy(w, a.run.id, 2, 3);
  assert.throws(() => decided(w, "v0", a.run.id, "t1", { policy: 2, rounds: 2 }), refused, "another number");
  assert.throws(() => decided(w, "v0", a.run.id, "t1", { policy: 1, rounds: 3 }), refused, "an older revision");
  assert.throws(() => decided(w, "v0", b.run.id, "t1", { policy: 2, rounds: 3 }), refused, "another run's policy");
  decided(w, "v1", a.run.id, "t1", { policy: 2, rounds: 3, progress: 1 });
  assert.equal(leadersRound(w.db, "v1"), true);
  // Its steps are used: the policy is in date and allows nothing, so the next change request is the owner's.
  policy(w, b.run.id, 1, 2, { actsMax: 1 });
  decided(w, "v2", b.run.id, "t2");
  w.db
    .prepare("INSERT INTO team_autonomy_acts(run, revision, kind, task, detail, reason, at) VALUES (?, 1, 'end-claim', NULL, '{}', 'A step.', ?)")
    .run(b.run.id, w.time.now);
  assert.throws(() => decided(w, "v3", b.run.id, "t2"), refused, "steps used");
  // Paused, the run or everything: nothing is decided under a policy that allows nothing right now.
  w.runs.pause(a.run.id);
  assert.throws(() => decided(w, "v4", a.run.id, "t1", { policy: 2, rounds: 3 }), refused, "the run is paused");
  w.runs.resume(a.run.id);
  w.runs.pauseAll();
  assert.throws(() => decided(w, "v4", a.run.id, "t1", { policy: 2, rounds: 3 }), refused, "everything is paused");
  w.runs.resumeAll();
  decided(w, "v4", a.run.id, "t1", { policy: 2, rounds: 3 });
  // Withdrawn, and past its time.
  w.db.prepare("UPDATE team_autonomy SET withdrawn_at = ? WHERE run = ? AND revision = 2").run(w.time.now, a.run.id);
  assert.throws(() => decided(w, "v5", a.run.id, "t1", { policy: 2, rounds: 3 }), refused, "withdrawn");
  policy(w, a.run.id, 3, 3, { until: w.time.now + 1000 });
  w.time.now += 1000;
  assert.throws(() => decided(w, "v5", a.run.id, "t1", { policy: 3, rounds: 3 }), refused, "past its time");
  // What was decided reads the same afterwards, whatever became of the policy: nothing is worked out again.
  assert.deepEqual([leadersRound(w.db, "v1"), leadersRound(w.db, "v4"), leadersRound(w.db, "v5")], [true, true, false]);
  assert.throws(() => w.db.prepare("UPDATE team_review_rounds SET progress = 1 WHERE review = 'v4'").run(), /kept as it was/);
  assert.throws(() => w.db.prepare("DELETE FROM team_review_rounds").run(), /kept as it was/);
  // The number is fixed with its revision, and only what the owner can say is stored.
  assert.throws(() => w.db.prepare("UPDATE team_autonomy SET review_rounds = 5 WHERE run = ? AND revision = 1").run(a.run.id), /only withdrawn, once/);
  assert.throws(() => policy(w, a.run.id, 4, 1), /CHECK constraint failed/);
  assert.throws(() => policy(w, a.run.id, 4, 6), /CHECK constraint failed/);
});

test("storage keeps a hold and an arbitration as they were recorded, and asks an arbitration only of a session with no part in the task or the run", async () => {
  const w = world();
  const a = await w.workstream("Parser", "alpha:l1", 10);
  const b = await w.workstream("Mobile", "alpha:l2", 10);
  policy(w, a.run.id, 1, 2);
  const arbiter = (await w.claims.designate(w.project, "beta:spare", ARBITER)).designation;
  const ask = (id: string, on: { hold: string; task: string; run?: string }, session: string, designation: string, by = "alpha:l1") =>
    w.db
      .prepare(
        `INSERT INTO team_arbitrations(id, hold, run, task, claim, proposal, review, asked_by, why, session, designation, state, asked_at, lapses_at)
         VALUES (?, ?, ?, ?, ?, 'p', 'v', ?, 'They disagree.', ?, ?, 'open', ?, ?)`,
      )
      .run(id, on.hold, on.run ?? a.run.id, on.task, `claim-${on.task}`, by, session, designation, w.time.now, w.time.now + 60_000);
  const refused = /asked of an independent session, on a task that is held, one at a time/;
  // A hold begins held, by a round that was decided as the leader's and made no progress. Nothing else holds a task.
  const insert = w.db.prepare(
    "INSERT INTO team_review_holds(id, run, task, claim, review, rounds, policy, held, at, state) VALUES (?, ?, ?, ?, ?, 2, 1, 1, ?, 'held')",
  );
  const begins = /A hold begins held, by a review round that was the leader's to manage and made no progress/;
  assert.throws(() => insert.run("h0", a.run.id, "t1", "claim-t1", "verdict-nobody-decided", w.time.now), begins);
  decided(w, "verdict-progress", a.run.id, "t1", { progress: 1 });
  assert.throws(() => insert.run("h0", a.run.id, "t1", "claim-t1", "verdict-progress", w.time.now), begins);
  decided(w, "verdict-other-task", a.run.id, "t9");
  assert.throws(() => insert.run("h0", a.run.id, "t1", "claim-t1", "verdict-other-task", w.time.now), begins);
  hold(w, "h1", a.run.id, "t1");
  // It is closed once with who closed it and why, and is never deleted.
  assert.throws(() => w.db.prepare("UPDATE team_review_holds SET state = 'resumed' WHERE id = 'h1'").run(), /CHECK constraint failed/);
  assert.throws(() => w.db.prepare("UPDATE team_review_holds SET review = 'another' WHERE id = 'h1'").run(), /only closed, once/);
  assert.throws(() => w.db.prepare("DELETE FROM team_review_holds").run(), /A hold is kept/);

  // Not the run's leader, not the session that asks, not a session without the role, not for another run's hold.
  const leads = w.runs.run(a.run.id)!.leader as string;
  assert.throws(() => ask("a0", { hold: "h1", task: "t1" }, "alpha:l1", leads), refused);
  assert.throws(() => ask("a0", { hold: "h1", task: "t1" }, "beta:spare", arbiter, "beta:spare"), refused);
  assert.throws(() => ask("a0", { hold: "h1", task: "t1" }, "beta:w2", arbiter), refused);
  assert.throws(() => ask("a0", { hold: "h1", task: "t1", run: b.run.id }, "beta:spare", arbiter), refused, "a hold of one run is no hold in another");
  assert.throws(() => ask("a0", { hold: "h1", task: "t2" }, "beta:spare", arbiter), refused, "nor a hold of one task for another task");
  // Asked of an independent arbiter: recorded, and one at a time for a task.
  ask("a1", { hold: "h1", task: "t1" }, "beta:spare", arbiter);
  assert.throws(() => ask("a2", { hold: "h1", task: "t1" }, "beta:spare", arbiter), refused);
  // Who is or was an arbiter of a run is one plain read.
  assert.deepEqual(
    w.db
      .prepare("SELECT DISTINCT session FROM team_arbitrations WHERE run = ?")
      .all(a.run.id)
      .map((r) => r.session),
    ["beta:spare"],
  );
  // Being asked is a part in the workstream from then on: the record the approvals' own rule reads says so.
  assert.equal(w.count("SELECT count(*) AS n FROM team_coordination_parts WHERE workstream = ? AND session = 'beta:spare'", a.scope), 1);
  assert.throws(
    () =>
      w.db
        .prepare("INSERT INTO team_coordination_approvals(project, workstream, session, run, plan, act, at) VALUES (?, ?, 'beta:spare', ?, 'plan', 1, ?)")
        .run(w.project, a.scope, a.run.id, w.time.now),
    /takes no other part in that workstream/,
  );
  // Only ruled or ended, once: nothing else of it changes, a ruling has what was ruled, and it is never deleted.
  assert.throws(() => w.db.prepare("UPDATE team_arbitrations SET why = 'Other words.' WHERE id = 'a1'").run(), /only ruled or ended, once/);
  assert.throws(() => w.db.prepare("UPDATE team_arbitrations SET state = 'ruled', ended_at = 1 WHERE id = 'a1'").run(), /CHECK constraint failed/);
  assert.throws(() => w.db.prepare("DELETE FROM team_arbitrations").run(), /An arbitration is kept/);
  // Independence is read again at the write that records the ruling: an arbiter whose role ended meanwhile rules nothing.
  w.claims.removeDesignation(arbiter);
  const rule = w.db.prepare("UPDATE team_arbitrations SET state = 'ruled', ruling = '[]', ended_at = ? WHERE id = 'a1'");
  assert.throws(() => rule.run(w.time.now), /still independent of the task and its run/);
  w.db.prepare("UPDATE team_arbitrations SET state = 'ended', reason = 'lapsed', ended_at = ? WHERE id = 'a1'").run(w.time.now);
  assert.throws(() => rule.run(w.time.now), /only ruled or ended, once/);
});

test("approval apart from judgment: a coordinator that approved a workstream's plan arbitrates nothing there, and a restoration ends what an earlier version let it begin", async () => {
  const w = world();
  const a = await w.workstream("Parser", "alpha:l1", 10);
  const b = await w.workstream("Mobile", "alpha:l2", 10);
  await w.appoint();
  w.grant([a.scope, b.scope], { plans: { claimsWithoutAsking: true } });
  await w.propose("alpha:l1", a.run, a.scope, [planTask("parse")]);
  const plan = w.waiting(a.run.id);
  assert.equal((await w.act("approve-plan", { plan: plan.id, seen: { plan: plan.revision } })).ok, true);
  const { task } = w.db.prepare("SELECT task FROM team_run_tasks WHERE run = ?").get(a.run.id) as { task: string };
  // The owner may make the coordinator an arbiter for the project. It still rules on nothing in the workstream it approved.
  const arbiter = (await w.claims.designate(w.project, "alpha:coord", ARBITER)).designation;
  policy(w, a.run.id, 1, 2);
  policy(w, b.run.id, 1, 2);
  hold(w, "h1", a.run.id, task);
  hold(w, "h2", b.run.id, "other");
  const ask = w.db.prepare(
    `INSERT INTO team_arbitrations(id, hold, run, task, claim, proposal, review, asked_by, why, session, designation, state, asked_at, lapses_at)
     VALUES (?, ?, ?, ?, ?, 'p', 'v', ?, 'They disagree.', 'alpha:coord', ?, 'open', ?, ?)`,
  );
  const asked = (id: string, on: string, run: string, of: string, by: string) =>
    ask.run(id, on, run, of, `claim-${of}`, by, arbiter, w.time.now, w.time.now + 60_000);
  assert.throws(() => asked("a1", "h1", a.run.id, task, "alpha:l1"), /takes no other part in that workstream/);
  // In a workstream whose plan it didn't approve, storage has nothing against it.
  asked("a2", "h2", b.run.id, "other", "alpha:l2");
  assert.equal(w.count("SELECT count(*) AS n FROM team_arbitrations WHERE state = 'open'"), 1);

  // An earlier version knew nothing of the bar, so there such a session could have been asked. When the approvals are
  // back, that ends as the rest of its part does: the hold stays, and nothing was ruled.
  const rule = w.db.prepare("SELECT sql FROM sqlite_schema WHERE name = 'team_coordination_apart_team_arbitrations'").get() as { sql: string };
  w.db.exec("DROP TRIGGER team_coordination_apart_team_arbitrations");
  asked("a3", "h1", a.run.id, task, "alpha:l1");
  w.db.exec(rule.sql);
  endForbidden(w.db, w.time.now + 5);
  const left = w.db.prepare("SELECT id, state, reason, ended_at FROM team_arbitrations ORDER BY id").all() as Array<Record<string, unknown>>;
  assert.deepEqual(
    left.map((r) => [r.id, r.state, r.reason]),
    [
      ["a2", "open", null],
      ["a3", "ended", "apart"],
    ],
  );
  assert.equal(w.count("SELECT count(*) AS n FROM team_review_holds WHERE id = 'h1' AND state = 'held'"), 1);
  // A hold whose claim isn't active stands for nothing: these were written without one.
  assert.equal(standingHold(w.db, task), null);
});
