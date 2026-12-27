// Reviewer continuity (docs/team-review-continuity.md), rehearsed with test agents and a real engine: a reviewer that
// reviews a task's work again is shown what was found before and what the holder said it did, a reviewer that takes
// another's place starts from the same record, and a correction that breaks what passed before is still found.
import "./homes.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { REVIEW_HISTORY_NOTE, type ReviewHistory, reviewHistory } from "../../src/team-review-history.ts";
import type { Script } from "./agents.ts";
import { SECOND, verdicts } from "./checks.ts";
import { type Harness, rehearse, ROUTED, STEADY } from "./harness.ts";
import { reviewer, worker } from "./scripts.ts";

const THIRD = "eeeeeeee-0000-4000-8000-000000000005";
import { finish, GOAL, goalToPlan, setUpTeam, shown, type Team } from "./team.ts";

/** `note`: what that same answer said about the earlier rounds it showed, of any task. */
type Seen = { task: string; proposal: string; history: ReviewHistory | undefined; note?: string };

/** A script that notes what its own list_tasks shows it of each task's earlier reviews, then goes on as `then` does. */
function noting(seen: Seen[], field: "review" | "claim", then: Script): Script {
  return async (turn) => {
    const view = (await turn.call("list_tasks")).result;
    for (const t of (view?.tasks ?? []) as Array<Record<string, any>>) {
      const key = String(t.id).split("-").at(-1) as string;
      if (field === "review" && t.review && !t.review.myVerdict && !t.review.underReview)
        seen.push({ task: key, proposal: t.review.proposal.id, history: t.review.history, note: view.historyNote });
      if (field === "claim" && (t.claim?.id || t.offer))
        seen.push({ task: key, proposal: t.claim?.proposal?.id ?? "", history: t.earlierReviews, note: view.historyNote });
    }
    await then(turn);
  };
}

async function wait(h: Harness, minutes: number) {
  for (let i = 0; i < minutes; i++) {
    h.advance(60_000);
    await h.settle({ idleAdvances: 0 });
  }
}

async function begin(h: Harness, team: Team, autonomy?: Record<string, unknown>) {
  if (!autonomy) {
    const { run, card } = await goalToPlan(h, team);
    await h.owner.approvePlan(card.plan);
    await h.settle({ idleAdvances: 0 });
    return run;
  }
  const run = await h.owner.startRun(team.project, GOAL, team.leads, undefined, autonomy);
  await h.settle();
  const { card } = await h.owner.plans(run.id);
  assert.ok(card);
  await h.owner.approvePlan(card.plan);
  await h.settle({ idleAdvances: 0 });
  return run;
}

/** The distinct histories a session was shown for one task, in the order it first saw each. */
const shownFor = (seen: Seen[], task: string) => {
  const out: Seen[] = [];
  for (const s of seen)
    if (s.task === task && !out.some((o) => o.proposal === s.proposal && o.history?.rounds.length === s.history?.rounds.length)) out.push(s);
  return out;
};

test("Reviewer continuity: a second review shows the first round, the holder's answer and what changed, and a regression is still found", () =>
  rehearse(async (h) => {
    // Task b: the first try leaves out the last criterion, and its correction drops the first.
    const team = await setUpTeam(h, { firstContactApproval: false, worker: { sloppyFirst: ["b"], breaksOnFix: ["b"] } });
    const reviews: Seen[] = [];
    h.agents.script(team.reviewer, noting(reviews, "review", reviewer()));
    await begin(h, team);
    await wait(h, 15);
    // Sent back twice in a row: by Team's own rule that is a disagreement, and the task waits for the owner.
    const b = (await shown(h, team)).work("b");
    assert.deepEqual([verdicts(h), b.needsOwner], [["a:approved", "b:changes-requested", "b:changes-requested"], ["disagreement"]]);
    // The owner reads both rounds and lets the work go on.
    await h.owner.clearMark(b, "disagreement");
    await wait(h, 30);
    const end = await finish(h, team.project);
    assert.deepEqual(
      end.tasks.map((t) => t.status),
      ["done", "done", "done"],
    );
    // Once for what was missing, once for what the correction broke.
    assert.deepEqual(verdicts(h), ["a:approved", "b:changes-requested", "b:changes-requested", "b:approved", "c:approved"]);

    // Tasks that were never sent back have no history: the reviewer's view of them is what it always was.
    assert.deepEqual(
      shownFor(reviews, "a").map((s) => s.history),
      [undefined],
    );
    const [first, second, third] = shownFor(reviews, "b");
    assert.equal(first.history, undefined, "nothing was found before the first review");

    // The second review: its own first round, with its finding, and what the holder said when it proposed again.
    const two = second.history;
    assert.ok(two);
    assert.deepEqual([two.rounds.length, two.earlier], [1, 0]);
    // The answer that shows earlier rounds says once whose words they are. One that shows none says nothing of it.
    assert.equal(second.note, REVIEW_HISTORY_NOTE);
    assert.equal(first.note, undefined);
    const [r1] = two.rounds;
    assert.deepEqual(
      [r1.verdict, r1.mine, r1.onCurrent, r1.proposal, r1.findings.map((f) => `${f.blocking}:${f.criterion}`), r1.summary],
      ["changes-requested", true, false, first.proposal, ["true:1"], "Not every criterion is covered."],
    );
    assert.deepEqual(r1.answer, { proposal: second.proposal, summary: "Done, with the review's finding fixed.", limitations: null });
    assert.deepEqual(
      [two.changes?.since, two.changes?.evidenceAdded.map((e) => e.label), two.changes?.evidenceRemoved.map((e) => e.label), two.changes?.criteriaChanged],
      [first.proposal, ["file, fixed"], ["file"], []],
    );

    // The holder's report said every criterion was met, both times. The reviewer read the whole work again and found
    // the first criterion gone, which the first round had passed: the record of the second round says so.
    const three = third.history;
    assert.ok(three);
    assert.deepEqual(
      three.rounds.map((r) => `${r.verdict}:${r.findings.map((f) => f.criterion).join()}:${r.onCurrent}`),
      ["changes-requested:1:false", "changes-requested:0:false"],
    );
    // By the holder's account every criterion was met in its second proposal as in its third. Only reading the work shows otherwise.
    assert.deepEqual(
      [
        three.changes?.since,
        three.changes?.evidenceAdded.map((e) => e.label),
        three.changes?.evidenceRemoved.map((e) => e.label),
        three.changes?.criteriaChanged,
      ],
      [second.proposal, ["file, fixed again"], ["file, fixed"], []],
    );
  }));

test("Reviewer continuity: a reviewer that takes another's place starts from what was found, and nobody is named", () =>
  rehearse(async (h) => {
    const team = await setUpTeam(h, { firstContactApproval: false });
    const seen: Seen[] = [];
    const second = h.agents.open(STEADY.id, SECOND, { workspace: h.project, title: "Second reviewer", script: noting(seen, "review", reviewer()) });
    await h.tick();
    h.owner.phase = "setup";
    await h.owner.designate(team.project, second, "reviewer");
    h.owner.phase = "run";
    // The plan's reviewer sends task b back once, and is gone when b comes back to it.
    let sentBack = false;
    h.agents.script(team.reviewer, async (turn) => {
      await reviewer()(turn);
      if (verdicts(h).includes("b:changes-requested") && !sentBack) {
        sentBack = true;
        h.agents.close(team.reviewer);
      }
    });
    const run = await begin(h, team, { minutes: 600, graceMinutes: 1, reviewers: "any" });
    await wait(h, 30);
    assert.deepEqual(
      (await finish(h, team.project)).tasks.map((t) => t.status),
      ["done", "done", "done"],
    );
    assert.ok((await h.owner.autonomy(run.id)).acts.some((a) => a.kind === "replace-reviewer"));
    // What the second reviewer was shown of b: the round before it, not its own, with the finding and the holder's answer.
    const handed = shownFor(seen, "b").at(-1)?.history;
    assert.ok(handed, "the reviewer that took over was shown the earlier round");
    assert.deepEqual(
      handed.rounds.map((r) => [r.verdict, r.mine, r.onCurrent, r.findings.length, r.answer?.summary]),
      [["changes-requested", false, false, 1, "Done, with the review's finding fixed."]],
    );
    // Nothing in what it was shown names a session: neither the earlier reviewer nor the holder.
    const text = JSON.stringify(handed);
    for (const session of [team.reviewer, team.worker, team.leader]) assert.equal(text.includes(session) || text.includes(session.split(":")[1]), false);
  }));

test("Reviewer continuity: a worker that takes a task over is shown what the review found on the work before it", () =>
  rehearse(async (h) => {
    const team = await setUpTeam(h, { firstContactApproval: false });
    const offered: Seen[] = [];
    const spare = h.agents.open(ROUTED.id, THIRD, { workspace: h.project, title: "Spare worker", script: noting(offered, "claim", worker()) });
    await h.tick();
    // The first worker's task b is sent back, and it is gone before it corrects it.
    h.agents.script(team.worker, async (turn) => {
      if (verdicts(h).includes("b:changes-requested")) return void h.agents.close(team.worker);
      await worker({ sloppyFirst: ["b"] })(turn);
    });
    const run = await begin(h, team, { minutes: 600, graceMinutes: 1, workers: [spare], endGoneClaims: true });
    await wait(h, 40);
    assert.deepEqual(
      (await finish(h, team.project)).tasks.map((t) => t.status),
      ["done", "done", "done"],
    );
    assert.deepEqual((await h.owner.autonomy(run.id)).acts.map((a) => a.kind).slice(0, 2), ["end-claim", "replace-worker"]);
    assert.deepEqual(verdicts(h), ["a:approved", "b:changes-requested", "b:approved", "c:approved"]);
    // Offered task b, before it accepted anything: the round that sent the earlier work back, with its finding.
    const handed = offered.find((s) => s.task === "b")?.history;
    assert.ok(handed, "the session that took the task over was shown what was found");
    assert.deepEqual(
      handed.rounds.map((r) => [r.verdict, r.mine, r.onCurrent, r.findings.map((f) => f.criterion), r.answer]),
      [["changes-requested", false, false, [1], undefined]],
    );
    assert.equal(handed.changes, undefined);
    assert.equal(JSON.stringify(handed).includes(team.reviewer) || JSON.stringify(handed).includes(team.worker), false);
    // A task nothing was found on has no such field.
    assert.equal(offered.find((s) => s.task === "c")?.history, undefined);
  }));

test("Reviewer continuity: where no verdict was ever given there is nothing to continue from", () =>
  rehearse(async (h) => {
    assert.equal(reviewHistory(h.parts.db, "no-such-task", "no-such-project", null, { session: "a:b", integration: "a" }), null);
  }));
