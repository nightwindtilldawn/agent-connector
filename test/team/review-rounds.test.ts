// Review rounds a run's leader manages (docs/team-review-rounds.md), rehearsed with test agents and a real engine:
// off, two change requests in a row wait for the owner as before; on, rounds that make progress go on without the
// owner, rounds that make none hold the task for its leader, and an independent arbiter's ruling ends a dispute
// without approving anything.
import "./homes.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { waitsForOwner } from "../../src/team-report.ts";
import { ReviewRounds } from "../../src/team-review-rounds.ts";
import { roleTemplates } from "../../src/working-roles.ts";
import type { Script, ToolAnswer } from "./agents.ts";
import { SECOND, verdicts } from "./checks.ts";
import { browserPage, type Harness, ROUTED, rehearse, STEADY } from "./harness.ts";
import { leader, reviewer, worker, workFile } from "./scripts.ts";
import { finish, GOAL, setUpTeam, shown, type Team, teamPlan } from "./team.ts";

const THIRD = "eeeeeeee-0000-4000-8000-000000000005";
const FOURTH = "ffffffff-0000-4000-8000-000000000006";
const role = (action: string, without?: string) => roleTemplates().find((r) => r.actions.includes(action) && !(without && r.actions.includes(without)))!.id;
const ARBITER = role("arbitrate");
const ALLOWED = { minutes: 600, reviewRounds: 2 };

async function wait(h: Harness, minutes: number) {
  for (let i = 0; i < minutes; i++) {
    h.advance(60_000);
    await h.settle({ idleAdvances: 0 });
  }
}

async function begin(h: Harness, team: Team, autonomy: Record<string, unknown>) {
  const run = await h.owner.startRun(team.project, GOAL, team.leads, 400, autonomy);
  await h.settle();
  const { card } = await h.owner.plans(run.id);
  assert.ok(card, "the leader's plan waits for the owner");
  await h.owner.approvePlan(card.plan);
  await h.settle({ idleAdvances: 0 });
  return run;
}

/** One more session with a role, opened before any run. `agent`: whose session it is, the reviewer's agent unless said. */
async function another(h: Harness, team: Team, id: string, title: string, script: Script, roles: string[], agent = STEADY): Promise<string> {
  const key = h.agents.open(agent.id, id, { workspace: h.project, title, script });
  await h.tick();
  h.owner.phase = "setup";
  for (const r of roles) await h.owner.designate(team.project, key, r);
  h.owner.phase = "run";
  return key;
}

interface Insists {
  insists: boolean;
  /** It sends task b back without naming any finding. */
  silent?: boolean;
  /** It sends task b back for every criterion, each a finding of its own. */
  every?: boolean;
  /** Runs inside its turn, right before it gives its n-th verdict on task b. */
  before?: (n: number) => Promise<unknown>;
}

/**
 * A reviewer that, while `state.insists`, sends task b back every time for its last criterion, whatever the work
 * shows: a finding nothing supports. Every other proposal it reviews as a careful reviewer does.
 */
function insisting(state: Insists): Script {
  const fair = reviewer();
  let given = 0;
  return async (turn) => {
    if (!state.insists) return fair(turn);
    const view = (await turn.call("list_tasks")).result;
    const designation = (view?.designations ?? []).find((d: any) => d.actions.some((a: any) => a.action === "review" && a.usable));
    if (!designation) return;
    for (const task of [...(view.tasks as any[])].sort((a, b) => (a.id < b.id ? -1 : 1))) {
      const review = task.review;
      if (!review || review.underReview || review.myVerdict) continue;
      const took = review.mine?.id ?? (await turn.call("review_task", { designation: designation.id, proposal: review.proposal.id })).result?.review;
      if (typeof took !== "string") continue;
      const text = turn.read(workFile(task.id)) ?? "";
      const missing = task.acceptance.map((_: unknown, i: number) => i).filter((i: number) => !text.includes(`- [x] ${i}: `));
      const b = String(task.id).endsWith("-b");
      const blocking = !b ? missing : state.every ? task.acceptance.map((_: unknown, i: number) => i) : [task.acceptance.length - 1];
      if (b) await state.before?.(++given);
      await turn.call("review_task", {
        review: took,
        verdict: blocking.length ? "changes-requested" : "approved",
        findings: b && state.silent ? [] : blocking.map((criterion: number) => ({ blocking: true, criterion, text: "I don't accept this line." })),
        summary: blocking.length ? "Not accepted." : "Every criterion is covered.",
      });
    }
  };
}

/** What a session's tool call came to: `ok`, the code of a refusal, or that the engine has no such tool for it now. */
const came = (answer: ToolAnswer): string => (!answer.ok ? "no-tool" : answer.result?.ok === true ? "ok" : String(answer.result?.code ?? "refused"));

/** One turn of a session in which it makes these calls and nothing else, begun by the owner's own message. Then it is itself again. */
async function asks(h: Harness, session: string, itself: Script, calls: ReadonlyArray<[tool: string, args: Record<string, unknown>]>): Promise<ToolAnswer[]> {
  const answers: ToolAnswer[] = [];
  let done = false;
  h.agents.script(session, async (turn) => {
    if (done) return itself(turn);
    done = true;
    for (const [tool, args] of calls) answers.push(await turn.call(tool, args));
  });
  await h.owner.say(session, "Please look at this now.");
  await h.settle({ idleAdvances: 0 });
  h.agents.script(session, itself);
  assert.equal(answers.length, calls.length, `${session} had its turn`);
  return answers;
}

const count = (h: Harness, sql: string, ...args: Array<string | number>) => Number((h.parts.db.prepare(sql).get(...args) as { n: number }).n);
const holds = (h: Harness) =>
  (h.parts.db.prepare("SELECT state, how FROM team_review_holds ORDER BY held").all() as Array<{ state: string; how: string | null }>).map(
    (r) => `${r.state}${r.how ? `:${r.how}` : ""}`,
  );
const sentBack = (h: Harness) => verdicts(h).filter((v) => v === "b:changes-requested").length;
/** The hold task b is under, as its leader would name it, with the task's id. */
const heldB = (h: Harness) =>
  h.parts.db.prepare("SELECT id AS hold, task, run FROM team_review_holds WHERE state = 'held' ORDER BY held DESC LIMIT 1").get() as
    | { hold: string; task: string; run: string }
    | undefined;
/** The arguments of a leader's step on the hold task b is under. */
const step = (h: Harness, team: Team, action: string, more: Record<string, unknown> = {}) => {
  const held = heldB(h);
  assert.ok(held, "task b is held");
  return [
    "team_run",
    { action, run: held.run, designation: team.leads, task: held.task, hold: held.hold, reason: "The same finding comes back.", ...more },
  ] as [string, Record<string, unknown>];
};

test("Review rounds, off: a policy that says nothing of them leaves two change requests in a row to the owner, and nothing is held", () =>
  rehearse(async (h) => {
    const team = await setUpTeam(h, { firstContactApproval: false, worker: { sloppyFirst: [] } });
    h.agents.script(team.reviewer, insisting({ insists: true }));
    await begin(h, team, { minutes: 600 });
    await wait(h, 12);
    const b = (await shown(h, team)).work("b");
    assert.deepEqual([sentBack(h), b.needsOwner, holds(h)], [2, ["disagreement"], []]);
    assert.notEqual(b.listed?.reason, "no-progress");
  }));

test("Review rounds, on: rounds that make progress go on without the owner, and the task completes by its review", () =>
  rehearse(async (h) => {
    // Task b: the first try leaves out the last criterion, its correction drops the first, the next is whole.
    const team = await setUpTeam(h, { firstContactApproval: false, worker: { sloppyFirst: ["b"], breaksOnFix: ["b"] } });
    await begin(h, team, ALLOWED);
    await wait(h, 15);
    const end = await finish(h, team.project);
    assert.deepEqual(verdicts(h), ["a:approved", "b:changes-requested", "b:changes-requested", "b:approved", "c:approved"]);
    assert.deepEqual(
      end.tasks.map((t) => t.status),
      ["done", "done", "done"],
    );
    assert.deepEqual([...new Set(end.completions.map((c) => c.by))], ["engine"]);
    // Each round closed a finding, so nothing was held and the owner was never needed.
    assert.deepEqual(holds(h), []);
    assert.equal(count(h, "SELECT count(*) AS n FROM work_events WHERE action = 'team-mark' AND outcome = 'disagreement'"), 0);
  }));

test("Review rounds, on: two rounds without progress hold the task for its leader, who resumes once and then asks an arbiter, whose ruling approves nothing", () =>
  rehearse(async (h) => {
    const team = await setUpTeam(h, { firstContactApproval: false, worker: { sloppyFirst: [] } });
    const state = { insists: true };
    const reviews = insisting(state);
    h.agents.script(team.reviewer, reviews);
    const leads = leader({ plan: (goal) => teamPlan(goal, team) });
    const arbiter = await another(h, team, THIRD, "Arbiter", async () => {}, [ARBITER]);
    const run = await begin(h, team, ALLOWED);
    await wait(h, 25);

    // The first proposal showed the criteria met, the second answered the finding, the third and fourth changed
    // nothing that counts: held with the fourth change request. The owner is not needed, and nobody is asked again.
    assert.deepEqual([sentBack(h), holds(h)], [4, ["held"]]);
    let b = (await shown(h, team)).work("b");
    assert.deepEqual([b.needsOwner, b.listed?.reason, b.listed?.last], [[], "no-progress", "with-leader"]);
    // The owner's view says whose step it is, and that no arbiter was asked: it is listed, and waits for no owner.
    assert.deepEqual([b.hold?.with, b.hold?.rounds, b.hold?.at, b.arbitration], ["with-leader", 2, b.listed?.at, undefined]);
    assert.equal(waitsForOwner({ ...b, heldWith: b.hold?.with }), false);
    await wait(h, 6);
    assert.equal(sentBack(h), 4, "no fifth round while it is held");
    // The reviewer's own call to take another review of it is refused, and it is shown none to take.
    const pending = h.parts.db.prepare("SELECT id FROM work_proposals WHERE task = ? AND state = 'pending'").get(b.task) as { id: string };
    const reviewerRole = h.parts.db.prepare("SELECT id FROM work_designations WHERE session = ? AND state = 'live'").get(team.reviewer) as { id: string };
    const [take, list] = await asks(h, team.reviewer, reviews, [
      ["review_task", { designation: reviewerRole.id, proposal: pending.id }],
      ["list_tasks", {}],
    ]);
    assert.equal(came(take), "review-held");
    assert.equal(
      (list.result.tasks as any[]).some((t) => t.review),
      false,
    );
    // The leader is told, by the same item a wake-up stands for, and reads what it can do about it.
    const [told, read] = await asks(h, team.leader, leads, [
      ["list_tasks", {}],
      ["team_run", { action: "rounds", run: run.id, designation: team.leads }],
    ]);
    const item = (told.result.tasks as any[]).flatMap((t) => t.overseen?.needsAttention ?? []).find((i: any) => i.reason === "no-progress");
    assert.deepEqual([item?.item, item?.next], ["review", "review-rounds"]);
    assert.deepEqual(
      (read.result.holds as any[]).map((x) => [x.task, x.state, x.rounds, x.can]),
      [[b.task, "held", 2, ["resume", "arbitrate", "escalate"]]],
    );

    // The leader says it looked into it: the round goes on, and that is recorded with its session and its words.
    const [resumed] = await asks(h, team.leader, leads, [step(h, team, "resume", { how: "investigated" })]);
    assert.equal(came(resumed), "ok");
    assert.deepEqual(
      h.parts.db.prepare("SELECT state, how, by, reason FROM team_review_holds ORDER BY held LIMIT 1").get(),
      Object.assign(Object.create(null), { state: "resumed", how: "investigated", by: team.leader, reason: "The same finding comes back." }),
    );
    await wait(h, 15);
    // Two more rounds of the same: held again. By its own word the leader can't resume this claim a second time.
    assert.deepEqual([sentBack(h), holds(h)], [6, ["resumed:investigated", "held"]]);
    // The worker proposes again by itself while the task is held, which supersedes the proposal the verdict was given
    // on. That ends no hold and starts no review: the reviewer is asked nothing, and the leader's ways out are as before.
    const pendingOf = () => (h.parts.db.prepare("SELECT id FROM work_proposals WHERE task = ? AND state = 'pending'").get(b.task) as { id: string }).id;
    const heldProposal = pendingOf();
    await h.owner.say(team.worker, "Go on with it.");
    await wait(h, 3);
    assert.notEqual(pendingOf(), heldProposal, "the worker's newer proposal waits");
    assert.deepEqual([sentBack(h), verdicts(h).length, holds(h)], [6, 7, ["resumed:investigated", "held"]]);
    const [again, asked] = await asks(h, team.leader, leads, [step(h, team, "resume", { how: "changed-approach" }), step(h, team, "arbitrate", { arbiter })]);
    assert.deepEqual([came(again), came(asked)], ["no-way", "ok"]);
    b = (await shown(h, team)).work("b");
    assert.deepEqual([b.needsOwner, b.listed?.reason, b.listed?.last], [[], "no-progress", "with-arbiter"]);
    // And who was asked, by whom and until when.
    assert.equal(b.hold?.with, "with-arbiter");
    assert.deepEqual(
      [b.arbitration?.state, b.arbitration?.current, b.arbitration?.arbiter, b.arbitration?.askedBy, b.arbitration?.endedAt],
      ["open", true, arbiter, team.leader, null],
    );
    assert.ok(b.arbitration && b.arbitration.lapsesAt > b.arbitration.askedAt);
    assert.equal(waitsForOwner({ ...b, heldWith: b.hold?.with }), false);

    // The arbiter reads what it is asked: the criteria as the owner approved them, the disputed verdict, the work.
    const [shownIt] = await asks(h, arbiter, async () => {}, [["team_run", { action: "arbitrations" }]]);
    const [asking] = shownIt.result.arbitrations as any[];
    assert.equal(asking.task, b.task);
    assert.deepEqual(
      asking.criteria,
      b.rubric.map((r) => r.criterion),
    );
    assert.equal(asking.askedBecause, "The same finding comes back.");
    // It rules on the verdict as it was given, and is told that the worker has proposed again since.
    assert.equal(asking.newerProposal, true);
    const blocking = (asking.disputed.findings as any[]).filter((f) => f.blocking);
    assert.equal(blocking.length, 1);
    // It dismisses the finding, with the evidence: the work has the line. The reviewer, for now, only notes that it was asked.
    let askedAgain = 0;
    h.agents.script(team.reviewer, async () => {
      askedAgain++;
    });
    const before = verdicts(h).length;
    const [ruled] = await asks(h, arbiter, async () => {}, [
      [
        "team_run",
        {
          action: "rule",
          arbitration: asking.arbitration,
          findings: blocking.map((f) => ({
            finding: f.finding,
            ruling: "dismissed",
            evidence: `${workFile(b.task)} has a line for criterion ${f.criterion}.`,
          })),
          summary: "Nothing supports the finding.",
        },
      ],
    ]);
    assert.deepEqual([ruled.result.ok, ruled.result.upheld, ruled.result.dismissed, ruled.result.next], [true, 0, 1, "review-again"]);
    // The ruling approved nothing and completed nothing: the task is open, the same work waits, and its reviewer was
    // asked for a review of it again.
    assert.equal(count(h, "SELECT count(*) AS n FROM work_reviews WHERE session = ?", arbiter), 0);
    b = (await shown(h, team)).work("b");
    assert.equal(b.status, "open");
    // The hold is over, and the ruling stays readable with its counts and the arbiter's own summary.
    assert.deepEqual(
      [b.hold, b.arbitration?.state, b.arbitration?.upheld, b.arbitration?.dismissed, b.arbitration?.summary, b.arbitration?.ended],
      [undefined, "ruled", 0, 1, "Nothing supports the finding.", null],
    );
    // A browser that isn't told of the arbiter's session is given the ruling's counts and not the arbiter's words.
    const browser = await browserPage(h);
    const inBrowser = async () => {
      const { body } = await browser("GET", `/api/v1/working-state/runs?project=${encodeURIComponent(team.project)}`);
      const seen = body.runs[0].work.find((w: any) => w.task === b.task).arbitration;
      return [seen.state, seen.dismissed, seen.summary, seen.arbiter === arbiter];
    };
    assert.deepEqual(await inBrowser(), ["ruled", 1, "Nothing supports the finding.", true]);
    const its = h.parts.integrations.get(arbiter.split(":")[0]) as { workbench?: { desktopOnly?: boolean } };
    const was = its.workbench;
    its.workbench = { ...was, desktopOnly: true };
    try {
      assert.deepEqual(await inBrowser(), ["ruled", 1, null, false]);
    } finally {
      its.workbench = was;
    }
    assert.equal(verdicts(h).length, before);
    assert.ok(askedAgain > 0, "the reviewer is asked again");
    // The reviewer reviews it fairly this time. Its own verdict, and no ruling, completes the task.
    state.insists = false;
    h.agents.script(team.reviewer, reviews);
    await h.owner.say(team.reviewer, "Please review it again.");
    await wait(h, 12);
    const end = await finish(h, team.project);
    // The reviewer was asked again on the same work and approved it. That verdict, and no ruling, completed the task.
    assert.deepEqual(verdicts(h).slice(before), ["b:approved", "c:approved"]);
    assert.deepEqual(
      end.tasks.map((t) => t.status),
      ["done", "done", "done"],
    );
    assert.deepEqual([...new Set(end.completions.map((c) => c.by))], ["engine"]);
    assert.deepEqual(holds(h), ["resumed:investigated", "ruled:arbitration"]);
    const kept = h.parts.db.prepare("SELECT state, session, ruling, summary FROM team_arbitrations").all() as Array<Record<string, string>>;
    assert.deepEqual(
      kept.map((a) => [a.state, a.session, (JSON.parse(a.ruling) as any[]).map((r) => r.ruling), a.summary]),
      [["ruled", arbiter, ["dismissed"], "Nothing supports the finding."]],
    );
    // Each change request was decided as the leader's when it was given, with what the engine measured of it: the
    // first showed the criteria met, the second new evidence for the finding, and the four after that nothing.
    assert.deepEqual(
      h.parts.db
        .prepare("SELECT progress FROM team_review_rounds ORDER BY at")
        .all()
        .map((r) => r.progress),
      [1, 1, 0, 0, 0, 0],
    );
    // This run is of the whole project, not of a workstream: an arbiter's part is recorded for no workstream.
    assert.equal((h.parts.db.prepare("SELECT leader_scope FROM team_runs WHERE id = ?").get(run.id) as { leader_scope: string }).leader_scope, "");
    assert.equal(count(h, "SELECT count(*) AS n FROM team_coordination_parts"), 0);
    // The owner was never needed for the dispute, and the criteria are as they were approved.
    assert.equal(count(h, "SELECT count(*) AS n FROM work_events WHERE action = 'team-mark' AND outcome = 'disagreement'"), 0);
    assert.deepEqual(
      (await shown(h, team)).work("b").rubric.map((r) => r.criterion),
      b.rubric.map((r) => r.criterion),
    );
  }));

test("Review rounds, refusals: only the run's leader steps, only an independent arbiter is asked and rules, and a stale, concurrent, revoked or foreign request changes nothing", () =>
  rehearse(async (h) => {
    const team = await setUpTeam(h, { firstContactApproval: false, worker: { sloppyFirst: [] } });
    const state = { insists: true };
    const reviews = insisting(state);
    h.agents.script(team.reviewer, reviews);
    const leads = leader({ plan: (goal) => teamPlan(goal, team) });
    const idle: Script = async () => {};
    const arbiter = await another(h, team, THIRD, "Arbiter", idle, [ARBITER]);
    // A session that coordinates the project is no arbiter of its runs, whatever else the owner made it.
    const coordinator = await another(h, team, FOURTH, "Coordinator", idle, [role("coordinate", "direct"), ARBITER]);
    const plain = h.agents.open(STEADY.id, SECOND, { workspace: h.project, title: "Bystander", script: idle });
    await h.tick();
    const run = await begin(h, team, ALLOWED);
    await wait(h, 25);
    assert.deepEqual([sentBack(h), holds(h)], [4, ["held"]]);
    const held = heldB(h)!;
    const other = (await shown(h, team)).work("c").task;

    // Not the leader: refused as any call of a run's leader is, whatever it names.
    const [notLeader] = await asks(h, team.reviewer, reviews, [step(h, team, "resume", { how: "investigated" })]);
    assert.equal(came(notLeader), "not-leading");
    // Stale: a hold that isn't the one standing, or named for another task. And not anybody who had a part, coordinates, or has no role.
    const refusals = await asks(h, team.leader, leads, [
      ["team_run", { ...step(h, team, "resume", { how: "investigated" })[1], hold: "another-hold" }],
      ["team_run", { ...step(h, team, "escalate")[1], task: other }],
      step(h, team, "arbitrate", { arbiter: team.reviewer }),
      step(h, team, "arbitrate", { arbiter: team.worker }),
      step(h, team, "arbitrate", { arbiter: team.leader }),
      step(h, team, "arbitrate", { arbiter: plain }),
      step(h, team, "arbitrate", { arbiter: coordinator }),
    ]);
    assert.deepEqual(refusals.map(came), ["stale", "stale", "not-independent", "not-independent", "not-independent", "not-independent", "not-independent"]);
    assert.deepEqual([holds(h), count(h, "SELECT count(*) AS n FROM team_arbitrations")], [["held"], 0]);
    // A hold of this run is no hold for the leader of another: the same step under another run's name is stale.
    const elsewhere = new ReviewRounds(h.parts.db, {
      claims: h.parts.workClaims,
      runs: h.parts.teamRuns,
      autonomy: { leading: () => ({ ...h.parts.teamRuns.run(run.id)!, id: "another-run" }), standing: () => h.parts.teamAutonomy.standing(run.id) },
    });
    const foreign = elsewhere.call(
      { principal: {} as never, integration: STEADY.id, request: "r" },
      {
        action: "resume",
        run: "another-run",
        designation: team.leads,
        task: held.task,
        hold: held.hold,
        reason: "Not mine.",
        how: "investigated",
      },
    );
    assert.equal(foreign.code, "stale");

    // Asked once. A second request while it is open is refused, and so is going on by the leader's own word.
    const concurrent = await asks(h, team.leader, leads, [
      step(h, team, "arbitrate", { arbiter }),
      step(h, team, "arbitrate", { arbiter }),
      step(h, team, "resume", { how: "investigated" }),
    ]);
    assert.deepEqual(concurrent.map(came), ["ok", "no-way", "no-way"]);
    const open = h.parts.db.prepare("SELECT id FROM team_arbitrations WHERE state = 'open'").get() as { id: string };
    const dismissal = (evidence?: string) =>
      ["team_run", { action: "rule", arbitration: open.id, findings: [{ finding: 0, ruling: "dismissed", ...(evidence && { evidence }) }] }] as [
        string,
        Record<string, unknown>,
      ];
    // Nobody else rules on it, and the arbiter's own ruling is whole or refused: evidence for a dismissal, each blocking finding once.
    const [byOther] = await asks(h, team.leader, leads, [dismissal("The file has the line.")]);
    assert.equal(came(byOther), "no-arbitration");
    const invalid = await asks(h, arbiter, idle, [
      dismissal(),
      ["team_run", { action: "rule", arbitration: open.id, findings: [{ finding: 7, ruling: "upheld" }] }],
    ]);
    assert.deepEqual(invalid.map(came), ["invalid", "invalid"]);

    // A restart in the middle: the hold and the open arbitration are as they were, and still nobody is asked for a round.
    await h.stop();
    await h.start();
    await wait(h, 3);
    assert.deepEqual([sentBack(h), holds(h), count(h, "SELECT count(*) AS n FROM team_arbitrations WHERE state = 'open'")], [4, ["held"], 1]);
    // What was decided of each change request when it was given is read, not worked out again: none became the owner's.
    const restarted = (await shown(h, team)).work("b");
    assert.deepEqual([restarted.listed?.reason, restarted.needsOwner, count(h, "SELECT count(*) AS n FROM team_review_rounds")], ["no-progress", [], 4]);

    // Revoked: the owner's next policy lets no leader manage rounds. The arbiter rules nothing and the leader steps nowhere.
    const policy = (await h.owner.autonomy(run.id)).policy!;
    await h.owner.setAutonomy(run.id, policy.revision, { minutes: null, reviewRounds: 0 });
    const [late] = await asks(h, arbiter, idle, [dismissal("The file has the line.")]);
    const [lateStep] = await asks(h, team.leader, leads, [step(h, team, "resume", { how: "investigated" })]);
    assert.deepEqual([came(late), came(lateStep)], ["not-allowed", "not-allowed"]);
    assert.equal(count(h, "SELECT count(*) AS n FROM team_arbitrations WHERE state = 'ruled'"), 0);
    // From then on the held task is the owner's, by the mark two change requests in a row always had.
    await wait(h, 2);
    let b = (await shown(h, team)).work("b");
    assert.deepEqual([b.needsOwner, b.listed?.reason, b.listed?.last, sentBack(h)], [["disagreement"], "no-progress", "with-owner", 4]);
    // The owner lets them go on: the hold no longer stands and the round goes on, without any ruling.
    state.insists = false;
    await h.owner.clearMark(b, "disagreement");
    await wait(h, 12);
    const end = await finish(h, team.project);
    b = (await shown(h, team)).work("b");
    assert.deepEqual([b.status, b.needsOwner, end.tasks.map((t) => t.status)], ["done", [], ["done", "done", "done"]]);
    assert.equal(count(h, "SELECT count(*) AS n FROM team_arbitrations WHERE state = 'ruled'"), 0);
  }));

test("Review rounds, a ruling that upholds: it is binding, the worker is asked for the change, and the next hold of that claim can only go to the owner", () =>
  rehearse(async (h) => {
    const team = await setUpTeam(h, { firstContactApproval: false, worker: { sloppyFirst: [] } });
    h.agents.script(team.reviewer, insisting({ insists: true }));
    const leads = leader({ plan: (goal) => teamPlan(goal, team) });
    const idle: Script = async () => {};
    const arbiter = await another(h, team, THIRD, "Arbiter", idle, [ARBITER]);
    const second = await another(h, team, FOURTH, "Second arbiter", idle, [ARBITER]);
    const run = await begin(h, team, ALLOWED);
    await wait(h, 25);
    assert.deepEqual([sentBack(h), holds(h)], [4, ["held"]]);
    const [asked] = await asks(h, team.leader, leads, [step(h, team, "arbitrate", { arbiter })]);
    assert.equal(came(asked), "ok");
    const [ruled] = await asks(h, arbiter, idle, [
      ["team_run", { action: "rule", arbitration: asked.result.arbitration, findings: [{ finding: 0, ruling: "upheld" }], summary: "The finding stands." }],
    ]);
    assert.deepEqual([ruled.result.ok, ruled.result.upheld, ruled.result.dismissed, ruled.result.next], [true, 1, 0, "changes"]);
    // Ruled once: the same arbitration takes no second ruling.
    const [twice] = await asks(h, arbiter, idle, [
      ["team_run", { action: "rule", arbitration: asked.result.arbitration, findings: [{ finding: 0, ruling: "dismissed", evidence: "On second thought." }] }],
    ]);
    assert.equal(came(twice), "arbitration-ended");
    // The verdict stands as the reviewer gave it and the worker is asked for the change. It changes nothing that
    // counts, twice more: held again, and neither the leader's word nor a second arbiter reopens what was ruled.
    await wait(h, 15);
    assert.deepEqual([sentBack(h), holds(h)], [6, ["ruled:arbitration", "held"]]);
    const [read, resume, arbitrate] = await asks(h, team.leader, leads, [
      ["team_run", { action: "rounds", run: run.id, designation: team.leads }],
      step(h, team, "resume", { how: "changed-approach" }),
      step(h, team, "arbitrate", { arbiter: second }),
    ]);
    assert.deepEqual(
      (read.result.holds as any[]).map((x) => x.can),
      [["escalate"]],
    );
    assert.deepEqual([came(resume), came(arbitrate)], ["no-way", "no-way"]);
    // The leader hands it to the owner: it waits for the owner like any dispute, and nobody goes on meanwhile.
    const [handed] = await asks(h, team.leader, leads, [step(h, team, "escalate")]);
    assert.equal(came(handed), "ok");
    const b = (await shown(h, team)).work("b");
    assert.deepEqual(
      [holds(h), b.needsOwner, b.listed?.reason, b.listed?.last],
      [["ruled:arbitration", "escalated:owner"], ["disagreement"], "no-progress", "with-owner"],
    );
    assert.ok(b.can.includes("clear-mark"));
    await wait(h, 5);
    assert.equal(sentBack(h), 6, "nobody goes on while the owner hasn't decided");
    assert.equal(b.status, "open");
  }));

test("Review rounds, a ruling that dismisses one finding and upholds another: the worker and the next reviewer read what was ruled of each, on the verdict as it was given", () =>
  rehearse(async (h) => {
    const team = await setUpTeam(h, { firstContactApproval: false, worker: { sloppyFirst: [] } });
    const state: Insists = { insists: true, every: true };
    const reviews = insisting(state);
    h.agents.script(team.reviewer, reviews);
    const leads = leader({ plan: (goal) => teamPlan(goal, team) });
    const idle: Script = async () => {};
    const works = worker({ sloppyFirst: [] });
    const arbiter = await another(h, team, THIRD, "Arbiter", idle, [ARBITER]);
    await begin(h, team, ALLOWED);
    await wait(h, 25);
    assert.deepEqual(holds(h), ["held"]);
    const held = heldB(h);
    const disputed = h.parts.db
      .prepare("SELECT r.review FROM team_review_holds h JOIN work_reviews r ON r.id = h.review WHERE h.id = ?")
      .get(held?.hold ?? "") as {
      review: string;
    };
    const given = JSON.parse(disputed.review).findings as Array<{ blocking: boolean }>;
    assert.ok(given.length >= 2 && given.every((f) => f.blocking), "the verdict the task is held by names several blocking findings");
    // The worker does nothing for now: what it is shown is read before it answers anything.
    h.agents.script(team.worker, idle);
    const [asked] = await asks(h, team.leader, leads, [step(h, team, "arbitrate", { arbiter })]);
    const EVIDENCE = "The file has this line, checked.";
    const ruling = given.map((_, finding) => (finding === 0 ? { finding, ruling: "dismissed", evidence: EVIDENCE } : { finding, ruling: "upheld" }));
    const [ruled] = await asks(h, arbiter, idle, [
      ["team_run", { action: "rule", arbitration: asked.result.arbitration, findings: ruling, summary: "One stands." }],
    ]);
    assert.deepEqual([ruled.result.upheld, ruled.result.dismissed, ruled.result.next], [given.length - 1, 1, "changes"]);
    const expected = {
      findings: given.map((_, finding) => ({ finding, ruling: finding === 0 ? "dismissed" : "upheld", evidence: finding === 0 ? EVIDENCE : null })),
      summary: "One stands.",
    };
    const ruledOf = (v: any) => v?.ruling && { findings: v.ruling.findings, summary: v.ruling.summary };

    // The worker, on the proposal the verdict was given on: the verdict as the reviewer gave it, every finding still
    // blocking in it, and beside it what was ruled of each. Nobody is named.
    const [mine] = await asks(h, team.worker, idle, [["list_tasks", {}]]);
    const own = (mine.result.tasks as any[]).find((t) => t.id === held?.task)?.claim?.proposal?.verdicts.at(-1);
    assert.deepEqual([own?.findings.map((f: any) => f.blocking), ruledOf(own)], [given.map(() => true), expected], JSON.stringify(mine.result.tasks));
    assert.equal(typeof mine.result.historyNote, "string");
    const text = JSON.stringify(mine.result);
    assert.equal(
      [arbiter, team.reviewer, THIRD].some((id) => text.includes(id)),
      false,
      "no session is named to the worker",
    );

    // The worker goes on and proposes again. The round is then an earlier one, to the worker and to whoever reviews
    // next, and the ruling is still on exactly that verdict and on no other.
    state.insists = false;
    h.agents.script(team.reviewer, idle);
    h.agents.script(team.worker, works);
    // The wake-up the ruling sent it came while it did nothing. The owner's own message gives it its turn.
    await h.owner.say(team.worker, "Please go on with it.");
    await wait(h, 4);
    const [again] = await asks(h, team.worker, idle, [["list_tasks", {}]]);
    const earlier = ((again.result.tasks as any[]).find((t) => t.id === held?.task)?.earlierReviews?.rounds ?? []) as any[];
    assert.deepEqual(earlier.filter((r) => r.ruling).map(ruledOf), [expected], JSON.stringify(again.result.tasks));
    assert.deepEqual(earlier.at(-1)?.ruling && ruledOf(earlier.at(-1)), expected);
    const [next] = await asks(h, team.reviewer, idle, [["list_tasks", {}]]);
    const history = ((next.result.tasks as any[]).find((t) => t.id === held?.task)?.review?.history?.rounds ?? []) as any[];
    assert.deepEqual(history.filter((r) => r.ruling).map(ruledOf), [expected], JSON.stringify(next.result.tasks));
    assert.equal(JSON.stringify(next.result).includes(arbiter), false, "the arbiter is not named to the reviewer");
  }));

test("Review rounds, a verdict dismissed whole is no first of two for the owner's rule either: one change request after it waits for nobody, a second in a row does", () =>
  rehearse(async (h) => {
    const team = await setUpTeam(h, { firstContactApproval: false, worker: { sloppyFirst: [] } });
    const state: Insists = { insists: true };
    const reviews = insisting(state);
    h.agents.script(team.reviewer, reviews);
    const leads = leader({ plan: (goal) => teamPlan(goal, team) });
    const idle: Script = async () => {};
    const works = worker({ sloppyFirst: [] });
    const arbiter = await another(h, team, THIRD, "Arbiter", idle, [ARBITER]);
    const run = await begin(h, team, ALLOWED);
    await wait(h, 25);
    assert.deepEqual([sentBack(h), holds(h)], [4, ["held"]]);
    // Nobody acts by itself from here: each step below is the one the rehearsal gives a turn for.
    h.agents.script(team.worker, idle);
    h.agents.script(team.reviewer, idle);
    const [asked] = await asks(h, team.leader, leads, [step(h, team, "arbitrate", { arbiter })]);
    const [ruled] = await asks(h, arbiter, idle, [
      [
        "team_run",
        { action: "rule", arbitration: asked.result.arbitration, findings: [{ finding: 0, ruling: "dismissed", evidence: "The work has the line." }] },
      ],
    ]);
    assert.deepEqual([ruled.result.dismissed, ruled.result.next], [1, "review-again"]);
    // The owner ends the leader's part in review rounds before the reviewer acts again: from here the rule is the
    // owner's own, two change requests in a row.
    const { policy } = await h.owner.autonomy(run.id);
    assert.ok(policy);
    await h.owner.setAutonomy(run.id, policy.revision, { minutes: null, reviewRounds: 0 });
    // The reviewer gives one change request on the same proposal. The one before it was dismissed whole: this is a
    // first, and the worker is asked for the change as after any first.
    h.agents.script(team.reviewer, reviews);
    await h.owner.say(team.reviewer, "Please review it again.");
    await wait(h, 3);
    let b = (await shown(h, team)).work("b");
    assert.deepEqual([sentBack(h), b.needsOwner, holds(h)], [5, [], ["ruled:arbitration"]]);
    // A second in a row is the owner's, as it always was.
    h.agents.script(team.worker, works);
    await h.owner.say(team.worker, "Please go on with it.");
    await wait(h, 6);
    b = (await shown(h, team)).work("b");
    assert.deepEqual([sentBack(h), b.needsOwner], [6, ["disagreement"]]);
  }));

test("Review rounds, escalation while an arbiter is asked: the request ends with it, and the arbiter rules nothing afterwards", () =>
  rehearse(async (h) => {
    const team = await setUpTeam(h, { firstContactApproval: false, worker: { sloppyFirst: [] } });
    h.agents.script(team.reviewer, insisting({ insists: true }));
    const leads = leader({ plan: (goal) => teamPlan(goal, team) });
    const idle: Script = async () => {};
    const arbiter = await another(h, team, THIRD, "Arbiter", idle, [ARBITER]);
    await begin(h, team, ALLOWED);
    await wait(h, 25);
    assert.deepEqual(holds(h), ["held"]);
    const [asked, handed] = await asks(h, team.leader, leads, [step(h, team, "arbitrate", { arbiter }), step(h, team, "escalate")]);
    assert.deepEqual([came(asked), came(handed)], ["ok", "ok"]);
    assert.deepEqual(
      h.parts.db
        .prepare("SELECT state, reason FROM team_arbitrations")
        .all()
        .map((a: any) => [a.state, a.reason]),
      [["ended", "escalated"]],
    );
    const [late, none] = await asks(h, arbiter, idle, [
      [
        "team_run",
        { action: "rule", arbitration: asked.result.arbitration, findings: [{ finding: 0, ruling: "dismissed", evidence: "The file has the line." }] },
      ],
      ["team_run", { action: "arbitrations" }],
    ]);
    assert.equal(came(late), "arbitration-ended");
    assert.deepEqual(none.result.arbitrations, []);
    const b = (await shown(h, team)).work("b");
    assert.deepEqual([holds(h), b.needsOwner, b.listed?.last], [["escalated:owner"], ["disagreement"], "with-owner"]);
    assert.deepEqual([b.hold?.with, b.arbitration?.state, b.arbitration?.ended], ["with-owner", "ended", "escalated"]);
    assert.equal(waitsForOwner({ ...b, heldWith: b.hold?.with }), true);
    await wait(h, 5);
    assert.equal(sentBack(h), 4);
  }));

test("Review rounds, the policy withdrawn while an arbiter is asked: the hold is the owner's at once, said once, and a pause leaves it with the arbiter", () =>
  rehearse(async (h) => {
    const team = await setUpTeam(h, { firstContactApproval: false, worker: { sloppyFirst: [] } });
    h.agents.script(team.reviewer, insisting({ insists: true }));
    const leads = leader({ plan: (goal) => teamPlan(goal, team) });
    const arbiter = await another(h, team, THIRD, "Arbiter", async () => {}, [ARBITER]);
    const run = await begin(h, team, ALLOWED);
    await wait(h, 25);
    const [asked] = await asks(h, team.leader, leads, [step(h, team, "arbitrate", { arbiter })]);
    assert.equal(came(asked), "ok");
    const reads = async () => {
      const b = (await shown(h, team)).work("b");
      const check = (await h.parts.overnight(run.id))!;
      return {
        with: b.hold?.with,
        owners: waitsForOwner({ ...b, heldWith: b.hold?.with }),
        lines: check.lines.filter((l) => l.keys?.includes("b") && ["task-waits", "review-held"].includes(l.id)).map((l) => l.id),
      };
    };
    assert.deepEqual(await reads(), { with: "with-arbiter", owners: false, lines: ["review-held"] });
    // A pause passes by itself, and takes nothing from whoever is asked.
    await h.owner.pauseRun(run.id);
    assert.deepEqual(await reads(), { with: "with-arbiter", owners: false, lines: ["review-held"] });
    await h.workbench("POST", "/api/v1/working-state/runs", { action: "resume", run: run.id });
    // Nobody may rule from the moment the owner withdraws: said then, and not only once the engine has marked the task.
    await h.owner.withdrawAutonomy(run.id, 1);
    assert.deepEqual((await shown(h, team)).work("b").needsOwner, [], "no pass has looked at it yet");
    assert.deepEqual(await reads(), { with: "with-owner", owners: true, lines: ["task-waits"] });
    await wait(h, 1);
    assert.deepEqual((await shown(h, team)).work("b").needsOwner, ["disagreement"]);
    assert.deepEqual(await reads(), { with: "with-owner", owners: true, lines: ["task-waits"] });
  }));

test("Review rounds, an arbiter is held to the project's review separation: where a review must come from another agent than the work, so must a ruling", () =>
  rehearse(async (h) => {
    const team = await setUpTeam(h, { firstContactApproval: false, worker: { sloppyFirst: [] } });
    h.agents.script(team.reviewer, insisting({ insists: true }));
    const leads = leader({ plan: (goal) => teamPlan(goal, team) });
    // A session of the worker's own agent, with the role, and with no part in the task or the run.
    const sameAgent = await another(h, team, THIRD, "Arbiter of the worker's agent", async () => {}, [ARBITER], ROUTED);
    await begin(h, team, ALLOWED);
    await wait(h, 25);
    assert.deepEqual(holds(h), ["held"]);
    await h.owner.settings(team.project, { reviewSeparation: "integration" });
    const [refused] = await asks(h, team.leader, leads, [step(h, team, "arbitrate", { arbiter: sameAgent })]);
    assert.deepEqual([came(refused), count(h, "SELECT count(*) AS n FROM team_arbitrations")], ["not-independent", 0]);
    // The same session is asked once the project requires no more of a reviewer than another session.
    await h.owner.settings(team.project, { reviewSeparation: "session" });
    const [asked] = await asks(h, team.leader, leads, [step(h, team, "arbitrate", { arbiter: sameAgent })]);
    assert.deepEqual([came(asked), count(h, "SELECT count(*) AS n FROM team_arbitrations WHERE state = 'open'")], ["ok", 1]);
  }));

test("Review rounds, a change request that names no finding: it closes nothing and defers no hold, and there is nothing an arbiter could rule on", () =>
  rehearse(async (h) => {
    const team = await setUpTeam(h, { firstContactApproval: false, worker: { sloppyFirst: [] } });
    h.agents.script(team.reviewer, insisting({ insists: true, silent: true }));
    const leads = leader({ plan: (goal) => teamPlan(goal, team) });
    const arbiter = await another(h, team, THIRD, "Arbiter", async () => {}, [ARBITER]);
    const run = await begin(h, team, ALLOWED);
    await wait(h, 25);
    // The first proposal showed the criteria met. Nothing after it counts: no finding was ever open that the worker's
    // new evidence could answer or the reviewer's silence could close. Held with the third change request.
    assert.deepEqual([sentBack(h), holds(h)], [3, ["held"]]);
    const [read, asked] = await asks(h, team.leader, leads, [
      ["team_run", { action: "rounds", run: run.id, designation: team.leads }],
      step(h, team, "arbitrate", { arbiter }),
    ]);
    assert.deepEqual(
      (read.result.holds as any[]).map((x) => x.can),
      [["resume", "escalate"]],
    );
    // No ruling, an empty one least of all, can clear a verdict that names nothing.
    assert.deepEqual([came(asked), count(h, "SELECT count(*) AS n FROM team_arbitrations"), holds(h)], ["nothing-to-rule", 0, ["held"]]);
    assert.equal((await shown(h, team)).work("b").status, "open");
  }));

/**
 * The owner's rule is kept wherever the policy didn't actually stand when the second change request was given:
 * `stops` runs inside the reviewer's turn, right before that verdict. The first was the leader's, and is recorded so.
 */
function staysTheOwners(
  name: string,
  policy: Record<string, unknown>,
  stops: (h: Harness, run: string) => Promise<unknown>,
  after: (h: Harness, run: string, team: Team, state: Insists) => Promise<void>,
) {
  test(name, () =>
    rehearse(async (h) => {
      const team = await setUpTeam(h, { firstContactApproval: false, worker: { sloppyFirst: [] } });
      const started: { run?: string } = {};
      const state: Insists = { insists: true, before: async (n) => n === 2 && stops(h, started.run as string) };
      h.agents.script(team.reviewer, insisting(state));
      // The run's id is known before any review: the plan is approved first.
      const run = await h.owner.startRun(team.project, GOAL, team.leads, 400, policy);
      started.run = run.id;
      await h.settle();
      const { card } = await h.owner.plans(run.id);
      assert.ok(card);
      await h.owner.approvePlan(card.plan);
      await wait(h, 12);
      const b = (await shown(h, team)).work("b");
      assert.deepEqual([sentBack(h), b.needsOwner, holds(h), count(h, "SELECT count(*) AS n FROM team_review_rounds")], [2, ["disagreement"], [], 1]);
      await after(h, run.id, team, state);
    }),
  );
}

staysTheOwners(
  "Review rounds, the policy's steps are used: it is still in date, and the second change request waits for the owner",
  { ...ALLOWED, actsMax: 1 },
  async (h, run) =>
    h.parts.db
      .prepare(
        "INSERT INTO team_autonomy_acts(run, revision, kind, task, detail, reason, at) VALUES (?, 1, 'end-claim', NULL, '{}', 'A step taken for the run.', ?)",
      )
      .run(run, Date.now()),
  async (h, run, team) => {
    const view = await h.owner.autonomy(run);
    assert.deepEqual([view.why, view.policy?.withdrawnAt, (view.policy?.until ?? 0) > Date.now()], ["acts-used", null, true]);
    await wait(h, 5);
    assert.deepEqual([sentBack(h), (await shown(h, team)).work("b").needsOwner], [2, ["disagreement"]]);
  },
);

staysTheOwners(
  "Review rounds, the policy runs out while the second change request is being written: it is decided at that moment, and waits for the owner",
  ALLOWED,
  async (h, run) => {
    // Five minutes from here, and the verdict's call begins a second before they end. The ledger then takes two seconds
    // over the verdict itself, as a write that had to wait would: the time the call took at its start is the past.
    await h.owner.setAutonomy(run, 1, { minutes: 5, reviewRounds: 2 });
    const until = (await h.owner.autonomy(run)).policy?.until ?? 0;
    h.advance(until - 1000 - Date.now());
    let slow = true;
    h.parts.db.function("verdict_takes_long", () => {
      if (slow) h.advance(2000);
      slow = false;
      return 0;
    });
    h.parts.db.exec("CREATE TEMP TRIGGER slow_verdict BEFORE UPDATE OF verdict_seq ON work_reviews BEGIN SELECT verdict_takes_long(); END");
  },
  async (h, run, team) => {
    const view = await h.owner.autonomy(run);
    assert.deepEqual([view.policy?.revision, (view.policy?.until ?? 0) <= Date.now()], [2, true]);
    // The one round on record is the first, under the first revision. Nothing was decided under the one that ran out.
    assert.equal(count(h, "SELECT count(*) AS n FROM team_review_rounds WHERE policy = 2"), 0);
    await wait(h, 5);
    assert.deepEqual([sentBack(h), (await shown(h, team)).work("b").needsOwner, holds(h)], [2, ["disagreement"], []]);
  },
);

staysTheOwners(
  "Review rounds, the run is paused: a change request given meanwhile waits for the owner, and still does when the run goes on",
  ALLOWED,
  (h, run) => h.owner.pauseRun(run),
  async (h, run, team) => {
    await h.owner.resumeRun(run);
    await wait(h, 5);
    assert.deepEqual([(await h.owner.autonomy(run)).why, sentBack(h), (await shown(h, team)).work("b").needsOwner, holds(h)], [null, 2, ["disagreement"], []]);
  },
);

staysTheOwners(
  "Review rounds, the policy is withdrawn and written again: what was the owner's when it was given stays the owner's, after a restart too",
  ALLOWED,
  (h, run) => h.owner.withdrawAutonomy(run, 1),
  async (h, run, team, state) => {
    // The owner allows it again. That decides nothing about a change request given while nothing allowed it.
    const again = await h.owner.setAutonomy(run, 1, ALLOWED);
    assert.equal((await h.owner.autonomy(run)).policy?.reviewRounds, 2, JSON.stringify(again));
    await wait(h, 3);
    await h.stop();
    await h.start();
    await wait(h, 3);
    let b = (await shown(h, team)).work("b");
    assert.deepEqual([sentBack(h), b.needsOwner, holds(h), count(h, "SELECT count(*) AS n FROM team_review_rounds")], [2, ["disagreement"], [], 1]);
    // The owner lets them go on. From here the rounds are the leader's: the next two make no progress, and hold the task.
    state.before = undefined;
    await h.owner.clearMark(b, "disagreement");
    await wait(h, 15);
    b = (await shown(h, team)).work("b");
    assert.deepEqual([sentBack(h), b.needsOwner, holds(h), count(h, "SELECT count(*) AS n FROM team_review_rounds")], [4, [], ["held"], 3]);
  },
);
