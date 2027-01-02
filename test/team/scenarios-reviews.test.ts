// Two of the owner's 36 scenarios (test/team/scenarios.ts), on a real engine: two reviewers who disagree (09), and an
// engine that stops while a review is taken and has no verdict (16).
//
// The disagreement is real in each: the worker leaves one criterion of task b out of its file. A careful reviewer
// reads the file and asks for changes. A lenient one approves whatever it is given.
import "./homes.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Script } from "./agents.ts";
import { deciders, once, SECOND, verdicts } from "./checks.ts";
import { type Harness, rehearse, STEADY } from "./harness.ts";
import { measured } from "./scenarios-evidence.ts";
import { reviewer } from "./scripts.ts";
import { finish, goalToPlan, setUpTeam, shown, type Team, teamPlan } from "./team.ts";

/** A reviewer that approves every proposal it may review, whatever the work says. */
const lenient: Script = async (turn) => {
  const { result } = await turn.call("list_tasks");
  const role = (result.designations as any[]).find((d) => d.actions.some((a: any) => a.action === "review" && a.usable));
  for (const { review } of result.tasks as any[]) {
    if (!role || !review || review.underReview || review.myVerdict) continue;
    const took = await turn.call("review_task", { designation: role.id, proposal: review.proposal.id });
    if (took.result?.ok) await turn.call("review_task", { review: took.result.review, verdict: "approved", findings: [], summary: "Looks fine." });
  }
};

/** A team whose named reviewer is `named`, and a second reviewer with a role of its own. Task b may name nobody, or be the owner's to complete. */
async function twoReviewers(h: Harness, named: Script, second: Script, b: { ownerOnly?: true; reviewer?: undefined } = {}) {
  const team = await setUpTeam(h, {
    plan: (goal, s) => {
      const plan = teamPlan(goal, s);
      return { ...plan, tasks: plan.tasks.filter((t) => t.key !== "c").map((t) => (t.key === "b" ? { ...t, ...b } : t)) };
    },
  });
  h.agents.script(team.reviewer, named);
  const other = h.agents.open(STEADY.id, SECOND, { workspace: h.project, title: "Second reviewer", script: second });
  await h.tick();
  h.owner.phase = "setup";
  const role = await h.owner.designate(team.project, other, "reviewer");
  h.owner.phase = "run";
  const { card } = await goalToPlan(h, team);
  return { team, other, role, start: () => h.owner.approvePlan(card.plan) };
}

const nameReviewer = (h: Harness, task: string, reviewer: string) =>
  h.owner.act("set-reviewer", "POST", "/api/v1/working-state/runs", { action: "set-reviewer", task, reviewer });

/** What the owner's page shows of the reviews of task b's latest proposal: whose, the verdict, and whether it counts. */
const onThePage = async (h: Harness, team: Team, names: Record<string, string>) =>
  (await shown(h, team)).work("b").reviews.map((r) => [names[r.reviewer] ?? r.reviewer, r.verdict, r.counts]);

/** Turn by turn until task b has so many verdicts, so that the owner can act right after one. */
async function untilVerdicts(h: Harness, n: number) {
  for (let i = 0; i < 60; i++) {
    if (verdicts(h).filter((v) => v.startsWith("b:")).length >= n) return;
    if (!(await h.agents.run({ turns: 1 }))) h.advance(61_000);
    await h.tick();
  }
  assert.fail(`task b got no ${n} verdicts: ${verdicts(h).join(", ")}`);
}

for (const [name, named, objector, given] of [
  ["approves, and the other would ask for changes", lenient, "changes-requested", ["b:approved"]],
  ["asks for changes, and the other would approve", reviewer(), "approved", ["b:changes-requested", "b:approved"]],
] as const)
  test(`Scenario 09: the reviewer a task names ${name}: only the named one can give a verdict, and its verdict alone decides`, () =>
    rehearse(async (h) => {
      const refused: string[] = [];
      let proposal = "";
      let role = "";
      // The second reviewer goes past what its own view offers it: it asks for the proposal by its id.
      const pushes: Script = async (turn) => {
        const view = await turn.call("list_tasks");
        if (!proposal) return;
        assert.deepEqual(
          (view.result.tasks as any[]).filter((t) => t.review).map((t) => t.id),
          [],
          "its view offers it no review",
        );
        const took = await turn.call("review_task", { designation: role, proposal });
        refused.push(took.result.code);
        if (took.result.ok) await turn.call("review_task", { review: took.result.review, verdict: objector, findings: [], summary: "I see it otherwise." });
      };
      const made = await twoReviewers(h, named, pushes);
      const { team, other } = made;
      role = made.role;
      // It tries while b's proposal waits for its named reviewer, which has just begun its turn.
      const tried = once(h, { session: team.reviewer, turn: 2, tool: "list_tasks" }, async () => {
        proposal = String(h.parts.db.prepare("SELECT id FROM work_proposals WHERE task LIKE '%-b' AND state = 'pending'").get()?.id);
        await h.owner.say(other, "Review task b too.");
        await h.agents.run({ inside: true });
      });
      await made.start();
      await h.settle({ idleAdvances: 6 });
      assert.equal(tried(), true);
      assert.deepEqual(refused, ["no-proposal"], "answered as for a proposal there isn't");
      assert.deepEqual(h.parts.db.prepare("SELECT id FROM work_reviews WHERE session = ?").all(other), [], "nothing of it is on record as a review");
      assert.deepEqual(
        verdicts(h).filter((v) => v.startsWith("b:")),
        given,
      );
      const end = await finish(h, team.project);
      // Where the named one asked for changes, the worker made them first. The engine completed on that reviewer's word.
      assert.deepEqual(deciders(end), ["a:engine", "b:engine"]);
      assert.deepEqual(
        end.completions.map((c) => c.counting),
        [[{ session: team.reviewer, verdict: "approved" }], [{ session: team.reviewer, verdict: "approved" }]],
      );
      assert.deepEqual([end.run?.state, end.run?.reason], ["ended", "completed"]);
      measured("Verdicts on task b, and the other reviewer's attempt", { verdicts: given, attempt: refused });
    }));

test("Scenario 09: the named reviewer approves and the next one the owner names asks for changes: the first approval completes nothing, both are shown, and the work is corrected first", () =>
  rehearse(async (h) => {
    const made = await twoReviewers(h, lenient, reviewer(), { ownerOnly: true });
    const { team, other } = made;
    const names = { [team.reviewer]: "first", [other]: "second" };
    await made.start();
    await untilVerdicts(h, 1);
    await h.settle({ idleAdvances: 2 });
    assert.deepEqual(await onThePage(h, team, names), [["first", "approved", true]]);
    const { task } = (await shown(h, team)).work("b");

    await nameReviewer(h, task, other);
    await untilVerdicts(h, 2);
    // Both stand on the page. The one that decides is the one the task names now.
    const both = await onThePage(h, team, names);
    assert.deepEqual(both, [
      ["first", "approved", false],
      ["second", "changes-requested", true],
    ]);
    const disputed = (await shown(h, team)).work("b");
    assert.equal(disputed.status, "open");
    // Not even the owner completes it on the first approval: a confirmation goes by the latest verdict that counts.
    const early = (await h.owner.confirm(disputed.proposal!.id, disputed.proposal!.shown)).result;
    assert.deepEqual(early, { state: "pending", reason: "needs-approving-review" });
    assert.equal((await shown(h, team)).work("b").status, "open");

    await h.settle({ idleAdvances: 6 });
    const corrected = (await shown(h, team)).work("b");
    assert.deepEqual(
      corrected.reviews.map((r) => [names[r.reviewer], r.verdict, r.counts]),
      [["second", "approved", true]],
      "the worker proposed again, and the second reviewer read the whole work again",
    );
    assert.equal(corrected.status, "open", "it stays the owner's to complete");
    await h.owner.confirm(corrected.proposal!.id, corrected.proposal!.shown);
    await h.settle();
    const end = await finish(h, team.project);
    assert.deepEqual(deciders(end), ["a:engine", "b:owner"]);
    assert.deepEqual([end.run?.state, end.run?.reason], ["ended", "completed"]);
    measured("The page while the two disagreed", both);
  }));

test("Scenario 09: the named reviewer asks for changes and the next one the owner names approves: the task completes on the second's word, once, and the first verdict stays on record", () =>
  rehearse(async (h) => {
    const made = await twoReviewers(h, reviewer(), lenient);
    const { team, other } = made;
    await made.start();
    await untilVerdicts(h, 1);
    const { task } = (await shown(h, team)).work("b");
    await nameReviewer(h, task, other);
    await h.settle({ idleAdvances: 6 });
    const end = await finish(h, team.project);
    assert.deepEqual(deciders(end), ["a:engine", "b:engine"], "completed once");
    const given = h.parts.db.prepare("SELECT session, state FROM work_reviews WHERE task = ? ORDER BY verdict_at").all(task) as any[];
    assert.deepEqual(
      given.map((r) => [r.session, r.state]),
      [
        [team.reviewer, "changes-requested"],
        [other, "approved"],
      ],
    );
    assert.deepEqual([end.run?.state, end.run?.reason], ["ended", "completed"]);
    measured(
      "Every verdict on task b, in order",
      given.map((r) => `${r.session === other ? "second" : "first"}: ${r.state}`),
    );
  }));

// The documented rule (docs/team.md, "Completed by the project's rule"): the latest verdict that counts decides, by the
// named reviewer where there is one. So where the plan names nobody, a second opinion on the same proposal replaces the
// first, and the task completes with nothing changed since somebody asked for changes. A plan that wants one reviewer's
// word to stand names that reviewer.
test("Scenario 09: a task that names no reviewer, where one asks for changes and another approves the same proposal: both are on record, and the latest completes it once", () =>
  rehearse(async (h) => {
    const made = await twoReviewers(h, reviewer(), lenient, { reviewer: undefined });
    const { team, other } = made;
    await made.start();
    await h.settle({ idleAdvances: 2 });
    const waiting = (await shown(h, team)).work("b");
    assert.deepEqual([waiting.status, waiting.reviews, waiting.listed?.reason], ["open", [], "no-reviewer"], "nobody is asked, and the owner is told so");
    // The owner asks both. The second has its turn before the engine told the worker of the first one's verdict.
    for (const session of [team.reviewer, other]) {
      await h.owner.say(session, "Please review task b.");
      await h.agents.run({ turns: 1 });
    }
    await h.settle({ idleAdvances: 4 });
    const given = h.parts.db.prepare("SELECT session, state, proposal FROM work_reviews WHERE task = ? ORDER BY verdict_at").all(waiting.task) as any[];
    assert.deepEqual(
      given.map((r) => [r.session, r.state, r.proposal]),
      [
        [team.reviewer, "changes-requested", waiting.proposal!.id],
        [other, "approved", waiting.proposal!.id],
      ],
    );
    const end = await finish(h, team.project);
    assert.deepEqual(deciders(end), ["a:engine", "b:engine"]);
    assert.deepEqual([end.run?.state, end.run?.reason], ["ended", "completed"]);
    measured(
      "Every verdict on task b, in order, all on one proposal",
      given.map((r) => `${r.session === other ? "second" : "first"}: ${r.state}`),
    );
  }));

// A review that is taken isn't given back by a stop: it is the reviewer's until its verdict or its time is up.
for (const [name, back] of [
  ["is back before the verdict", true],
  ["is away until the reviewer's turn is over", false],
] as const)
  test(`Scenario 16: the engine stops between a review and its verdict, and ${name}: one review, one verdict, and the run finishes`, () =>
    rehearse(async (h) => {
      const team = await setUpTeam(h, { worker: { sloppyFirst: [] } });
      const { card } = await goalToPlan(h, team);
      let taken: any[] = [];
      let after: any[] = [];
      const reviews = () => h.parts.db.prepare("SELECT id, state, session, taken_at, lapses_at FROM work_reviews WHERE task LIKE '%-a'").all() as any[];
      const seen: string[] = [];
      const careful = reviewer();
      // The reviewer's own turns say what they found: a review it had taken before is shown to it as its own.
      h.agents.script(team.reviewer, async (turn) =>
        careful({
          ...turn,
          call: async (tool, args) => {
            const answer = await turn.call(tool, args);
            if (tool === "list_tasks") for (const t of answer.result?.tasks ?? []) if (t.review?.mine) seen.push(t.review.mine.id);
            return answer;
          },
        }),
      );
      const stopped = once(h, { session: team.reviewer, turn: 1, tool: "review_task", made: 2 }, async () => {
        taken = reviews();
        await h.stop();
        if (back) {
          await h.start();
          after = reviews();
        }
      });
      await h.owner.approvePlan(card.plan);
      await h.settle({ idleAdvances: 6 });
      assert.equal(stopped(), true);
      if (!back) {
        assert.equal(h.running, false);
        await h.start();
        after = reviews();
        await h.settle({ idleAdvances: 6 });
      }
      assert.deepEqual(
        taken.map((r) => r.state),
        ["active"],
      );
      assert.deepEqual(after, taken, "the restarted engine has the review as it was: active, its reviewer's, with the same end");
      // Asked again, it goes on with the review it had.
      assert.deepEqual(seen, back ? [] : [taken[0].id]);
      const end = reviews();
      assert.deepEqual(
        end.map((r) => [r.id, r.state]),
        [[taken[0].id, "approved"]],
        "one review of it, and one verdict",
      );
      assert.deepEqual(verdicts(h), ["a:approved", "b:approved", "c:approved"]);
      const done = await finish(h, team.project);
      assert.deepEqual([done.run?.state, done.run?.reason], ["ended", "completed"]);
      assert.deepEqual(done.ownerActions, ["start-run", "approve-plan"]);
      measured("The review across the stop", { before: taken[0].state, afterTheRestart: after[0].state, end: end[0].state, reviews: end.length });
    }));
