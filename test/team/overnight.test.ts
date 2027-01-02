// The unattended night (docs/team-next-gen.md, "Acceptance"), rehearsed with test agents and a real engine. The owner
// gives one goal and approves one plan, and does nothing else. In the night that follows: tasks that depend on each
// other are done in order, a worker waits on its tests in the background, a review sends work back and gets it
// corrected, the leader paces the run inside the one turn limit the owner set, the engine is stopped and started again, a
// wake-up is cut off in the middle of its hand-over, the worker and then the reviewer go away and are replaced under
// the owner's policy. In the morning the owner reads one report.
//
// The third night is a workstream's, and before it the owner reads the unattended check (docs/team-overnight.md). In
// it the leader goes away and a session that knows the work takes over, a worker is taken under the owner's
// delegation after a restart, a review is held and an arbiter rules on it, a wait ends at its CI result, and the
// leader's request waits for the coordinator. The night brings what the check said and nothing it didn't.
//
// No agent is a real one, the ledger is a temporary one and no provider is called.
import "./homes.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import type { OvernightReadiness, PlanProposal, TeamReport, TeamTaskView } from "../../src/api-types.ts";
import { overnightText } from "../../src/team-overnight.ts";
import { roleTemplates } from "../../src/working-roles.ts";
import { FakeGithub, passes } from "../development-github.ts";
import type { Script } from "./agents.ts";
import { SECOND, verdicts, VERDICTS } from "./checks.ts";
import { type Harness, rehearse, ROUTED, type ShownRun, STEADY } from "./harness.ts";
import { repository } from "./repository.ts";
import { leader, reviewer, type TurnsSeen, worker, workFile } from "./scripts.ts";
import { chainIn, night, twoStreams } from "./streams.ts";
import { finish, GOAL, problems, setUpTeam, shown, TEAM_LEADER, type Team, teamPlan } from "./team.ts";

const THIRD = "eeeeeeee-0000-4000-8000-000000000005";
const FOURTH = "ffffffff-0000-4000-8000-000000000006";
const FIFTH = "abababab-0000-4000-8000-000000000009";
/** The roles the owner gives beside a leader's and a reviewer's: the arbiter's, and the coordinator's that may be given authority. */
const roleWith = (action: string) => roleTemplates().find((r) => r.actions.includes(action))!.id;
const [ARBITER, DIRECTS] = [roleWith("arbitrate"), roleWith("direct")];
const MINUTE = 60_000;
/** The owner's one turn limit for the night's run: the most it may use, set with the goal. */
const LIMIT = 90;

/** One more session, opened before any run. With a role, the owner designates it as part of the setup. */
async function another(h: Harness, team: Team, agent: { id: string }, id: string, title: string, script: Script, role?: string): Promise<string> {
  const key = h.agents.open(agent.id, id, { workspace: h.project, title, script });
  await h.tick();
  if (role) {
    h.owner.phase = "setup";
    await h.owner.designate(team.project, key, role);
    h.owner.phase = "run";
  }
  return key;
}

/** Where a night doesn't end, the failure says where each task and each wake-up of the run stood. */
const stood = async (h: Harness, run: ShownRun, more: unknown) =>
  JSON.stringify({
    run: { state: run.state, turnsUsed: run.turnsUsed, turnLimit: run.turnLimit },
    more,
    acts: (await h.owner.autonomy(run.id)).acts.map((a) => `${a.kind}:${a.task?.slice(-1)}`),
    work: run.work.map((w) => ({
      key: w.key,
      status: w.status,
      phase: w.phase,
      waits: w.waits,
      listed: w.listed?.reason,
      needsOwner: w.needsOwner,
      claim: w.claim && `${w.claim.session} ${w.claim.state}`,
      offer: w.offer && `${w.offer.to} ${w.offer.state}`,
      reservedFor: w.reservedFor,
      reviewer: w.reviewer,
      proposal: w.proposal?.state,
    })),
    wakes: (await h.owner.wakes(run.id)).map(
      (w) => `${w.recipient} ${w.state} ${w.hold ?? ""} ${w.causes.map((c) => `${c.reason}:${c.task?.slice(-1)}`).join("+")}`,
    ),
  });

const key = (task: { id: string }) => String(task.id).split("-").at(-1);
const count = (h: Harness, sql: string, ...args: string[]) => Number((h.parts.db.prepare(sql).get(...args) as { n: number }).n);

test("Overnight: one goal and one approved plan, and the run ends by itself with a report for the morning", () =>
  rehearse(async (h) => {
    const team = await setUpTeam(h, { firstContactApproval: false });
    const spare = await another(h, team, ROUTED, SECOND, "Spare worker", worker());
    // Of another provider's agent than the workers, as the first reviewer is: its verdict counts in this project.
    const second = await another(h, team, STEADY, THIRD, "Second reviewer", reviewer(), "reviewer");
    // The leader reads what is left of the owner's limit each time it is woken, and asks for nothing.
    const seen: TurnsSeen[] = [];
    h.agents.script(team.leader, leader({ plan: (goal) => teamPlan(goal, team), turns: (turns) => seen.push(turns) }));

    // The worker starts its tests on task a and waits for them, gets task b sent back once, and is gone when task c
    // is offered to it. The reviewer is gone when task c's work waits for it.
    const works = worker({ sloppyFirst: ["b"], runsTests: { a: 20 } });
    h.agents.script(team.worker, async (turn) => {
      const view = (await turn.call("list_tasks")).result;
      if ((view.tasks as Array<{ id: string; offer?: unknown }>).some((t) => key(t) === "c" && t.offer)) return void h.agents.close(team.worker);
      await works(turn);
    });
    const reviews = reviewer();
    h.agents.script(team.reviewer, async (turn) => {
      const view = (await turn.call("list_tasks")).result;
      if ((view.tasks as Array<{ id: string; review?: unknown }>).some((t) => key(t) === "c" && t.review)) return void h.agents.close(team.reviewer);
      await reviews(turn);
    });

    // The owner's two acts: the goal with its one turn limit for the whole night and what the run may do without
    // asking, and the plan as the leader proposed it.
    const policy = { minutes: 600, workers: [spare], reviewers: "prefer-cross-provider", graceMinutes: 2, endGoneClaims: true };
    const run = await h.owner.startRun(team.project, GOAL, team.leads, LIMIT, policy);
    await h.settle();
    const { card } = await h.owner.plans(run.id);
    assert.ok(card, "the leader's plan waits for the owner");
    await h.owner.approvePlan(card.plan);
    const began = h.now();
    // From here to the morning no page is connected: the engines of this night are sent no request but the agents'
    // own tool calls, by the owner or by anything that reads for a page, and the test looks only into the ledger.
    // Whatever the run needs to go on, the engine does on its own timers: nothing may wait for a page to ask.
    const asked = h.pageRequests.length;
    const waiting = () => count(h, "SELECT count(*) AS n FROM team_waits WHERE ended IS NULL AND task LIKE '%-a'");

    // The worker took task a, started its tests and ended its turn. The engine is stopped in the middle of that wait
    // and comes back after it was due.
    await night(h, 5);
    assert.equal(waiting(), 1, "the worker waits on task a's tests in the background");
    await h.stop();
    h.advance(30 * MINUTE);
    await h.start();

    // Later the first wake-up for the spare worker is cut off inside its hand-over: the session has it, and the
    // engine stops before it hears so.
    let cut = 0;
    h.agents.faults.onDispatch = async (session) => {
      if (session === spare && !cut++) await h.stop();
      return "take" as const;
    };
    const complaint = console.error;
    console.error = () => {};
    try {
      await night(h, 240, async () => h.parts.teamRuns.run(run.id)?.state === "ended");
    } finally {
      console.error = complaint;
      h.agents.faults.onDispatch = undefined;
    }
    // The whole night, the two restarts included, ran with no page connected.
    const ended = h.parts.teamRuns.run(run.id);
    assert.deepEqual(
      [h.pageRequests.slice(asked), ended?.state, ended?.reason],
      [[], "ended", "completed"],
      "the night needed a page to ask the engine something",
    );

    // Morning. The run ended by itself, completed, and the owner did nothing after approving the plan.
    const end = await finish(h, team.project);
    if (end.run?.state !== "ended") assert.fail(`the run didn't end: ${await stood(h, (await shown(h, team)).run, { cut })}`);
    assert.deepEqual([end.run?.state, end.run?.reason], ["ended", "completed"]);
    assert.deepEqual(end.ownerActions, ["start-run", "approve-plan"]);
    assert.deepEqual(
      end.tasks.map((t) => t.status),
      ["done", "done", "done"],
    );
    assert.deepEqual(problems(end), []);
    // Each task was reviewed by another session than did it, and task b was sent back once and corrected.
    assert.deepEqual(verdicts(h), VERDICTS);
    assert.equal(cut >= 1, true, "a wake-up for the spare worker was cut off in its hand-over");

    // Nothing was done twice: one claim and one proposal for each piece of work, whoever restarted in between.
    const claimsOf = (task: string) => count(h, "SELECT count(*) AS n FROM work_claims WHERE task LIKE ?", `%-${task}`);
    const proposalsOf = (task: string) => count(h, "SELECT count(*) AS n FROM work_proposals WHERE task LIKE ?", `%-${task}`);
    assert.deepEqual([claimsOf("a"), claimsOf("b"), claimsOf("c")], [1, 1, 1]);
    assert.deepEqual([proposalsOf("a"), proposalsOf("b"), proposalsOf("c")], [1, 2, 1]);
    assert.equal(count(h, "SELECT count(*) AS n FROM team_waits WHERE how = 'reported'"), 1, "the wait on task a's tests was reported once and came back from");
    const doer = (task: string) => (h.parts.db.prepare("SELECT session FROM work_claims WHERE task LIKE ?").get(`%-${task}`) as { session: string }).session;
    assert.deepEqual([doer("a"), doer("b"), doer("c")], [team.worker, team.worker, spare]);

    // What was done without asking is on record as the engine's, each step inside what the owner allowed.
    const view = await h.owner.autonomy(run.id);
    const kinds = view.acts.map((a) => `${a.kind}${a.task ? `:${a.task.split("-").at(-1)}` : ""}`);
    assert.ok(kinds.includes("replace-worker:c"), kinds.join(", "));
    assert.ok(kinds.includes("replace-reviewer:c"), kinds.join(", "));
    // One turn limit for the whole night, the owner's: the leader read what was left of it as the night went, the run
    // finished with turns to spare, and nobody moved the limit.
    assert.ok(seen.length >= 3, `the leader looked at its turns ${seen.length} times`);
    for (const turns of seen) assert.deepEqual([turns.limit, turns.left], [LIMIT, LIMIT - turns.used]);
    assert.deepEqual([end.run?.turnLimit, (end.run?.turnsUsed ?? LIMIT) < LIMIT], [LIMIT, true], `${end.run?.turnsUsed} of ${LIMIT} turns were used`);
    assert.equal(count(h, "SELECT count(*) AS n FROM team_run_events WHERE run = ? AND action = 'limit'", run.id), 0);
    const reviewedC = h.parts.db
      .prepare("SELECT session FROM work_reviews WHERE task LIKE '%-c' AND state = 'approved'")
      .all()
      .map((r) => r.session);
    assert.deepEqual(reviewedC, [second]);

    // The morning report, as the owner's page reads it.
    const hours = Math.ceil((h.now() - began) / 3_600_000) + 1;
    const report: TeamReport = await h.owner.read(`/api/v1/working-state/report?project=${encodeURIComponent(team.project)}&hours=${hours}`);
    assert.deepEqual(
      { ...report.totals, turnsUsed: 0, acts: 0 },
      { runs: 1, ended: 1, tasks: 3, done: 3, sentBack: 1, turnsUsed: 0, acts: 0, stalls: report.totals.stalls },
    );
    assert.equal(report.totals.turnsUsed, end.run?.turnsUsed);
    assert.equal(report.totals.acts, view.acts.length);
    assert.deepEqual(report.forOwner, []);
    const [night1] = report.runs;
    assert.deepEqual([night1.workstream, night1.state, night1.reason, night1.goal], [null, "ended", "completed", GOAL]);
    assert.deepEqual(
      night1.tasks.map((t) => [t.key, t.status, t.sentBack, t.approved, t.completed?.by]),
      [
        ["a", "done", 0, true, "rule"],
        ["b", "done", 1, true, "rule"],
        ["c", "done", 0, true, "rule"],
      ],
    );
    assert.deepEqual([night1.tasks[2].worker, night1.tasks[2].reviewer], [spare, second]);
    assert.match(report.text, /^# Team report, /);
    assert.match(report.text, /## Waits for you\n\nNothing\./);
    assert.match(report.text, new RegExp(`Turns: ${end.run?.turnsUsed} of ${LIMIT}\\.`));
    assert.match(report.text, /the engine named another worker \(The named worker's session is gone, and the task waited for it\.\)/);
    assert.match(report.text, /the engine named another reviewer \(The named reviewer's session is gone, and a proposal waited for it\.\)/);
    assert.doesNotMatch(report.text, /raised the turn limit/);

    // Who did each task, from the engine's own records: the session whose proposal was confirmed in this run.
    const credit = async () => (await h.parts.report(team.project, hours)).runs[0].tasks.map((t) => [t.key, t.status, t.worker]);
    assert.deepEqual(await credit(), [
      ["a", "done", team.worker],
      ["b", "done", team.worker],
      ["c", "done", spare],
    ]);
    // The owner reopens task a and later sets it to Done by hand. The confirmation of the night no longer stands: the
    // report names nobody for it, however many confirmed proposals its history holds.
    const a = end.tasks[0].id;
    const edit = (status: string) => {
      const { schema: _s, revision, createdAt: _c, updatedAt: _u, ...input } = h.parts.workingState.task(a)!;
      h.parts.workingState.update({ ...input, status }, revision);
    };
    edit("open");
    // Open again, it names who the run names for it, as any open work does.
    assert.deepEqual((await credit())[0], ["a", "open", team.worker]);
    edit("done");
    assert.deepEqual(await credit(), [
      ["a", "done", null],
      ["b", "done", team.worker],
      ["c", "done", spare],
    ]);
  }));

test("Overnight: two workstreams run at once on their own turns, and what one may do is nothing the other may", () =>
  rehearse(async (h) => {
    const { owner } = h;
    // The owner's setup: two workstreams, each run by itself, each with a leader, a worker and a reviewer of its own.
    const { project, search, billing, leadA, leadB, workA, workB, seesA, seesB, start, runs: shownRuns } = await twoStreams(h);

    // Each workstream has the one turn limit its owner gave it. Search's is enough for its work. Billing's isn't, and
    // its leader tries to get more by the tool Search's policy puts in every leader's list, in every way it can think of.
    const refused: unknown[] = [];
    const seenA: TurnsSeen[] = [];
    h.agents.script(leadA, leader({ plan: () => chainIn(search, ["a", "b", "c"], workA, seesA), turns: (turns) => seenA.push(turns) }));
    const plansB = leader({ plan: () => chainIn(billing, ["x", "y", "z"], workB, seesB) });
    h.agents.script(leadB, async (turn) => {
      await plansB(turn);
      const run = (await turn.call("list_tasks")).result?.run;
      if (!run || run.needsPlan) return;
      for (const asked of [
        { action: "raise-limit", turnLimit: 40, reason: "The plan's tasks still need their turns.", request: "billing-1" },
        { action: "status", turnLimit: 40 },
      ]) {
        const answer = await turn.call("team_run", { run: run.id, designation: run.designation, ...asked });
        refused.push(answer.ok ? answer.result : answer);
      }
    });

    // The night's four acts of the owner: a goal for each workstream with its own turn limit, one of them with a
    // policy, and each one's plan.
    const before = h.agents.trace.length;
    const runA = await start(search, "Make search find a, b and c.", 60, { minutes: 600, reviewers: "any" });
    const runB = await start(billing, "Bill for x, y and z.", 6);
    await h.settle();
    for (const run of [runA, runB]) {
      const { card } = await owner.plans(run.id);
      assert.ok(card, "each leader's plan waits for the owner");
      await owner.approvePlan(card.plan);
    }
    const runs = async () => {
      const all = await shownRuns();
      const of = (id: string) => all.find((r) => r.id === id)!;
      return { a: of(runA.id), b: of(runB.id) };
    };
    await night(h, 120, async () => {
      const { a, b } = await runs();
      return a.state === "ended" && b.turnsUsed >= b.turnLimit;
    });
    // And an hour more, in which nothing can happen in Billing.
    await night(h, 60);

    const { a, b } = await runs();
    if (a.state !== "ended") assert.fail(`Search didn't end: ${await stood(h, a, refused)}`);
    assert.deepEqual(owner.runActions, ["start-run", "start-run", "approve-plan", "approve-plan"]);
    // Search finished by itself inside the limit its owner gave it, which nobody moved.
    assert.deepEqual([a.state, a.reason], ["ended", "completed"]);
    assert.ok(a.turnLimit === 60 && a.turnsUsed < 60, `Search used ${a.turnsUsed} of ${a.turnLimit}`);
    assert.ok(seenA.length >= 1 && seenA.every((t) => t.limit === 60 && t.left === 60 - t.used), JSON.stringify(seenA));
    // Billing used the turns the owner gave it and no more. No leader's call gets a run more turns, whatever it asks.
    assert.deepEqual([b.state, b.turnsUsed, b.turnLimit], ["running", 6, 6]);
    assert.ok(refused.length >= 2, "Billing's leader asked for turns");
    for (const answer of refused) assert.notEqual((answer as { ok?: boolean })?.ok, true, JSON.stringify(answer));
    const [viewA, viewB] = [await owner.autonomy(runA.id), await owner.autonomy(runB.id)];
    assert.ok(viewA.acts.every((act) => act.run === runA.id));
    assert.deepEqual([viewB.policy, viewB.acts], [null, []]);
    assert.equal(count(h, "SELECT count(*) AS n FROM team_run_events WHERE action = 'limit'"), 0, "no limit moved in the night");
    // Each run counted its own sessions' turns only.
    const turnsOf = (sessions: string[]) => h.agents.trace.slice(before).filter((t) => sessions.includes(t.session)).length;
    assert.ok(turnsOf([leadB, workB, seesB]) <= 6 + 1, `Billing's sessions had ${turnsOf([leadB, workB, seesB])} turns on a limit of 6`);

    // The morning report covers both, and says first which one waits for the owner and for what.
    const report: TeamReport = await owner.read(`/api/v1/working-state/report?project=${encodeURIComponent(project)}&hours=12`);
    assert.deepEqual(report.runs.map((r) => [r.workstream?.name, r.state]).sort(), [
      ["Billing", "running"],
      ["Search", "ended"],
    ]);
    assert.deepEqual(report.held, [{ run: runB.id, why: "turn-limit" }]);
    assert.match(
      report.text,
      /## Waits for you\n\n- Workstream "Billing": every turn of its limit is used \(6 of 6\) and work is left\. It goes on when you raise the limit\./,
    );
    assert.match(report.text, /## Workstream "Search": ended \(completed\)/);
    assert.deepEqual([report.totals.runs, report.totals.ended, report.totals.turnsUsed], [2, 1, a.turnsUsed + b.turnsUsed]);

    // What the report says is so: the owner raises Billing's limit, and it goes on to its end with nothing done twice.
    await owner.limitRun(runB.id, 40, project);
    await night(h, 120, async () => (await runs()).b.state === "ended");
    const end = await runs();
    assert.deepEqual([end.b.state, end.b.reason], ["ended", "completed"]);
    assert.deepEqual([end.a.turnsUsed, end.a.turnLimit], [a.turnsUsed, a.turnLimit], "Search's record didn't move after it ended");
    for (const k of ["a", "b", "c", "x", "y", "z"]) {
      assert.equal(count(h, "SELECT count(*) AS n FROM work_claims WHERE task LIKE ?", `%-${k}`), 1, `one claim for ${k}`);
      assert.equal(count(h, "SELECT count(*) AS n FROM work_proposals WHERE task LIKE ?", `%-${k}`), 1, `one proposal for ${k}`);
    }
  }));

/**
 * A reviewer that, while `state.insists`, sends task b back every time for its last criterion, whatever the work
 * shows: a finding nothing supports (as in test/team/review-rounds.test.ts). Everything else it reviews with care.
 */
function insisting(state: { insists: boolean }): Script {
  const fair = reviewer();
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
      const blocking = key(task) === "b" ? [task.acceptance.length - 1] : missing;
      await turn.call("review_task", {
        review: took,
        verdict: blocking.length ? "changes-requested" : "approved",
        findings: blocking.map((criterion: number) => ({ blocking: true, criterion, text: "I don't accept this line." })),
        summary: blocking.length ? "Not accepted." : "Every criterion is covered.",
      });
    }
  };
}

/**
 * What the third night can have different: an arbiter that has no work of its own that night, which the policy then
 * lets the run wake. A leader that goes away before it took the worker the owner's delegation allows, which the owner
 * then lets go on with the one the policy names. And, for what doesn't fit together yet (docs/team-overnight.md,
 * "Limits"), a project whose claims wait for the owner.
 */
interface ThirdNight {
  idleArbiter?: true;
  leaderGoesFirst?: true;
  claimsAsk?: true;
}

/**
 * The third night: everything decisions 2, 3, 4, 6 and 7 added, together. The owner gives Search a goal, a policy, a
 * plan and a worker delegation, reads the check, and leaves. In the night the engine restarts, a wait ends at its CI
 * result, the leader takes a worker under the delegation and goes away, a session that knows the work takes over,
 * a review is held after two rounds without progress and an arbiter rules on it, and the leader's request waits for
 * the coordinator. In the morning the report says all of it, and the check said before what would and wouldn't stop.
 */
function thirdNight(variant: ThirdNight = {}) {
  const github = new FakeGithub(() => Date.now());
  return rehearse(
    async (h) => {
      const { owner } = h;
      // ---- The owner's setup: the folder as a repository with development coordination on, two workstreams that
      // run by themselves, and in Search a second worker, a spare session, an arbiter, and the project's coordinator.
      const repo = repository(h);
      const placed = h.parts.projects.contactPlacement(h.project)?.project;
      assert.equal(placed?.kind, "git");
      const s = await twoStreams(h, placed!.id);
      const { project, search, billing, leadA, leadB, workA, seesA, seesB } = s;
      owner.phase = "setup";
      // A leader may be given workers only where the project's offers are its designated leaders' to make. A worker it
      // takes claims its task by itself, so the owner lets sessions the engine can tell apart claim without asking.
      await owner.settings(project, { mode: variant.claimsAsk ? "ask" : "allow", acceptance: "owner-after-review", team: "ask", offers: "designated" });
      await owner.act("development", "POST", "/api/v1/development/settings", {
        project,
        revision: 0,
        settings: { github: true, mode: "coordinate", wake: true },
      });
      github.run(repo.head("main"), [passes()], "main");
      const open = (agent: { id: string }, id: string, title: string, script: Script) => h.agents.open(agent.id, id, { workspace: h.project, title, script });
      const second = open(STEADY, SECOND, "Second worker", async () => {});
      // A session the engine can tell apart from others: only such a one claims without asking where the owner allows it.
      const spare = open(STEADY, THIRD, "Spare worker", worker());
      const arbiter = open(STEADY, FOURTH, "Arbiter", async () => {});
      const coordinator = open(STEADY, FIFTH, "Coordinator", async (turn) => void (await turn.call("list_tasks")));
      await h.tick();
      await s.grant(search, arbiter, ARBITER);
      const coordinates = await owner.designate(project, coordinator, DIRECTS);
      const coordination = await owner.read(`/api/v1/working-state/coordination?project=${encodeURIComponent(project)}`);
      await owner.act("coordination", "POST", "/api/v1/working-state/coordination", {
        action: "grant",
        project,
        authority: {
          designation: coordinates,
          objective: "Keep Search and Billing moving.",
          scope: [search, billing],
          powers: { attention: {} },
          minutes: 720,
          expected: coordination.version,
        },
      });
      owner.phase = "run";

      // ---- The sessions. Search's first worker does task a on a branch and waits on its checks, then task b, which
      // its reviewer sends back again and again for a finding nothing supports. The second worker does task c, and
      // leads as the leader does once the run is its own. Task d comes after c and names nobody: it is for a worker
      // the leader takes under the owner's delegation. Task e comes after d and is the second worker's again.
      const plan = (): PlanProposal => {
        const chain = chainIn(search, ["a", "b", "c", "d", "e"], workA, seesA);
        const [a, b, c, d, e] = chain.tasks;
        const { agent: _nobody, ...slot } = d!;
        return { ...chain, tasks: [a!, b!, { ...c!, agent: second, dependencies: [] }, slot as (typeof chain.tasks)[number], { ...e!, agent: second }] };
      };
      // This policy lets the run wake no arbiter. This one has work of its own that night, in Billing: one task that
      // waits ninety minutes on its tests. It rules when that next gives it a turn. Or it has none (`idleArbiter`),
      // and the policy lets the run wake it.
      h.agents.script(leadB, leader({ plan: () => ({ ...chainIn(billing, ["x"], arbiter, seesB) }) }));
      let folder = "";
      const pushed: Array<ReturnType<FakeGithub["run"]>> = [];
      h.agents.script(
        workA,
        worker({
          sloppyFirst: [],
          starts: {
            a: {
              kind: "ci",
              minutes: 180,
              begin: async (turn, task) => {
                folder = repo.branch("work-a");
                pushed.push(github.run(repo.commit("src/a.txt", "1\n", folder), [{ name: "tests" }], "work-a"));
                const registered = await turn.call("development", { action: "register", branch: "work-a", task: task.id });
                assert.ok(registered.ok && registered.result.ok, JSON.stringify(registered.result));
              },
            },
          },
        }),
      );
      const state = { insists: true };
      h.agents.script(seesA, insisting(state));
      // What each leader of the run did with its tool, in order, with who did it.
      const led: Array<{ by: string; did: string; answer: any }> = [];
      const statuses: Array<{ by: string; status: Record<string, any> }> = [];
      const leads = (me: string): Script => {
        const plans = leader({ plan });
        return async (turn) => {
          await plans(turn);
          const run = (await turn.call("list_tasks")).result?.run;
          if (!run || run.needsPlan) return;
          const mine = { run: run.id, designation: run.designation };
          const note = async (did: string, tool: string, args: Record<string, unknown>) => {
            const answer = await turn.call(tool, args);
            led.push({ by: me, did, answer: answer.ok ? answer.result : answer });
            return answer.ok ? answer.result : undefined;
          };
          const status = (await turn.call("team_run", { action: "status", ...mine })).result;
          if (status?.ok) statuses.push({ by: me, status });
          // What Search needs of the project's coordinator, asked once: the same request id records nothing twice.
          if (status?.asking?.canAsk && !(status.asking.requests as unknown[]).length)
            await note("ask-coordinator", "team_run", {
              action: "ask-coordinator",
              ...mine,
              kind: "decision",
              words: "May Search ship before Billing does?",
              request: "search-1",
            });
          // A task held after rounds without progress: it asks the arbiter the owner designated to rule.
          const rounds = (await turn.call("team_run", { action: "rounds", ...mine })).result;
          for (const hold of (rounds?.holds ?? []) as Array<{ task: string; hold: string; can: string[] }>)
            if (hold.can.includes("arbitrate"))
              await note("arbitrate", "team_run", {
                action: "arbitrate",
                ...mine,
                task: hold.task,
                hold: hold.hold,
                arbiter,
                reason: "The same finding comes back.",
              });
          // Once task c is done, the worker the owner's delegation lets it take for task d, which names nobody.
          const { c, d } = taskIds(run.id);
          if (!c || !d || h.parts.workingState.task(c)?.status !== "done" || led.some((l) => l.did === "assign-worker" && l.answer?.ok)) return;
          const scope = { ...mine, task: d, revision: h.parts.workingState.task(d)!.revision };
          const list = await turn.call("team_workers", { action: "list", ...scope });
          if (!list.ok || !list.result?.grant || !(list.result.workers as string[]).includes(spare)) {
            refusals.push({ by: me, answer: list.ok ? list.result : list });
            return;
          }
          await note("assign-worker", "team_workers", { action: "assign", ...scope, worker: spare, grant: list.result.grant, request: "search-d" });
        };
      };
      /** What a leader was answered when it asked which workers it may take, where that wasn't a worker to take. */
      const refusals: Array<{ by: string; answer: any }> = [];
      const taskIds = (run: string) =>
        Object.fromEntries(
          (h.parts.db.prepare("SELECT key, task FROM team_run_tasks WHERE run = ?").all(run) as Array<{ key: string; task: string }>).map((t) => [
            t.key,
            t.task,
          ]),
        ) as Record<"a" | "b" | "c" | "d" | "e", string>;
      h.agents.script(leadA, leads(leadA));
      // Its own task waits ten minutes on its tests, so it holds the task when the owner reads the check.
      const works = worker({ runsTests: { c: 10 } });
      const succeeds = leads(second);
      h.agents.script(second, async (turn) => {
        await works(turn);
        await succeeds(turn);
      });
      const ownWork = worker({ runsTests: { x: 90 } });
      h.agents.script(arbiter, async (turn) => {
        await ownWork(turn);
        const asked = (await turn.call("team_run", { action: "arbitrations" })).result;
        for (const one of (asked?.arbitrations ?? []) as any[]) {
          const findings = (one.disputed.findings as any[])
            .filter((f) => f.blocking)
            .map((f) => ({ finding: f.finding, ruling: "dismissed", evidence: `${workFile(one.task)} has a line for criterion ${f.criterion}.` }));
          const ruled = (await turn.call("team_run", { action: "rule", arbitration: one.arbitration, findings, summary: "Nothing supports the finding." }))
            .result;
          led.push({ by: arbiter, did: "rule", answer: ruled });
          // The reviewer goes by the ruling: it reviews the work again as it is.
          if (ruled?.ok) state.insists = false;
        }
      });

      // ---- The owner's acts: for each workstream the goal with one turn limit and the plan, and for Search what the
      // run may do without asking and a worker delegation for task d: the spare session, to reuse, for five hours of
      // the policy's ten.
      const approve = async (id: string) => {
        await h.settle();
        const { card } = await owner.plans(id);
        assert.ok(card, "the leader's plan waits for the owner");
        await owner.approvePlan(card.plan);
      };
      if (!variant.idleArbiter) await approve((await s.start(billing, "Make billing do x.", 30)).id);
      const policy = {
        minutes: 600,
        graceMinutes: 2,
        reviewers: "any",
        reviewRounds: 2,
        succession: "familiar",
        workstreamHandoff: { role: TEAM_LEADER, endOpen: true },
        // Without work of its own the arbiter has no turn to rule in: the run may wake it, once.
        ...(variant.idleArbiter && { arbiterWakes: 1 }),
      };
      const run = await s.start(search, "Make search find a, b, c, d and e.", LIMIT3, policy);
      await approve(run.id);
      const began = h.now();
      const workers = "/api/v1/workbench/team-workers";
      const offered = (await owner.act("view-workers", "POST", workers, { action: "view", run: run.id })).tasks as Array<{
        task: string;
        revision: number;
        binding: string;
      }>;
      const d = (h.parts.db.prepare("SELECT task FROM team_run_tasks WHERE run = ? AND key = 'd'").get(run.id) as { task: string }).task;
      const slot = offered.find((t) => t.task === d);
      assert.ok(slot, `task d can be delegated: ${JSON.stringify(offered)}`);
      const lead = (await s.runs()).find((r) => r.id === run.id)!.leader;
      const grant = { action: "grant", run: run.id, task: d, revision: slot.revision, designation: lead, binding: slot.binding, replace: null, reuse: [spare] };
      await owner.act("grant-workers", "POST", workers, {
        ...grant,
        choices: [],
        minutes: 300,
        simultaneous: 1,
        total: 1,
        // The leader goes before it used the delegation: the owner lets it go on with the one the policy names.
        ...(variant.leaderGoesFirst && { continues: true }),
      });
      // What the agents do at once, with the owner still there: the workers take their tasks, the first one pushes its
      // branch and waits on its checks, and the leader asks the coordinator.
      await h.settle({ idleAdvances: 0 });
      const ids = taskIds(run.id);
      const work = () => Object.fromEntries(h.parts.workClaims.runTasks(run.id).map((t) => [t.key, t])) as Record<"a" | "b" | "c" | "d" | "e", TeamTaskView>;
      const standing = (await owner.autonomy(run.id)).policy!;
      const granted = h.parts.db.prepare("SELECT id, expires FROM team_worker_grants WHERE run = ? AND revoked IS NULL").get(run.id) as {
        id: string;
        expires: number;
      };

      // ---- Before leaving, the owner reads the check.
      const readCheck = (): Promise<OvernightReadiness> => owner.read(`/api/v1/working-state/overnight?run=${encodeURIComponent(run.id)}`);
      const before = await readCheck();
      const said = (c: OvernightReadiness, when: string) => c.lines.filter((l) => l.when === when).map((l) => l.id);
      const lineOf = (c: OvernightReadiness, id: string) => c.lines.find((l) => l.id === id);
      // Nothing stops the run now, and nothing about it couldn't be told. Two things come by the clock: the
      // delegation's end, then the policy's.
      assert.deepEqual([before.goesOn, said(before, "now"), said(before, "unknown")], ["yes", [], []], overnightText(before));
      assert.deepEqual(
        before.lines.filter((l) => l.when === "at").map((l) => [l.id, l.at]),
        [
          ["delegation-ends", granted.expires],
          ["policy-ends", standing.until],
        ],
      );
      assert.equal(before.first?.id, "delegation-ends");
      // What would stop it, if it happened. Of these the night brings three: the leader goes, a review is held and
      // an arbiter is asked, and the leader's request waits for the coordinator.
      const ifs = variant.claimsAsk ? IF_LINES.toSpliced(IF_LINES.indexOf("delegation-leaders") + 1, 0, "delegation-asks") : IF_LINES;
      assert.deepEqual(
        said(before, "if"),
        ifs.filter((id) => !(variant.idleArbiter && id === "arbiter-own-turn") && !(variant.leaderGoesFirst && id === "delegation-leaders")),
        overnightText(before),
      );
      // What it looked at and found in order: a session that knows the work would take over, the delegation stands,
      // and the wait on task a's checks ends at their result.
      assert.deepEqual(
        before.lines.filter((l) => l.when === "holds").map((l) => [l.id, l.session ?? l.keys]),
        [
          ["succession-ready", second],
          ...(variant.idleArbiter ? [["arbiter-woken", ["a", "b", "c", "d", "e"]]] : []),
          ...(variant.leaderGoesFirst ? [["delegation-goes-on", ["d"]]] : []),
          ["delegation-stands", ["d"]],
          ["ci-by-result", ["a"]],
        ],
      );
      const ofDelegation = variant.claimsAsk ? "delegation-asks" : variant.leaderGoesFirst ? "delegation-goes-on" : "delegation-leaders";
      assert.deepEqual(lineOf(before, ofDelegation)?.keys, ["d"]);

      // ---- The night. No page is connected from here to the morning. The engine is stopped and started again.
      const asked = h.pageRequests.length;
      const complaint = console.error;
      console.error = () => {};
      const leaders: Array<string | null> = [];
      /** Minutes of the night, in each of which development coordination looks at the branches and their checks as its own timer does. */
      const hours = (minutes: number, until: () => boolean) =>
        night(h, minutes, async () => {
          await h.parts.development.pass();
          const leader = h.parts.teamRuns.run(run.id)?.leaderSession ?? null;
          // Who is accountable for the run, minute by minute, for as long as it runs.
          if (!ended() && leaders.at(-1) !== leader) leaders.push(leader);
          // The first leader's session ends in the middle of the night: once the second worker has taken up task e,
          // which is after the leader took the worker for task d. Or at the start of the night, before it took one.
          if (leader === leadA && (variant.leaderGoesFirst || work().e.claim)) h.agents.close(leadA);
          return until();
        });
      const ended = () => h.parts.teamRuns.run(run.id)?.state === "ended";
      let restarted = 0;
      try {
        await h.stop();
        h.advance(3 * MINUTE);
        await h.start();
        restarted = h.now();
        // The checks of task a's commit run for twenty minutes and pass: the wait ends there, not at its three hours.
        await hours(20, () => false);
        const [checks] = pushed;
        github.now(checks!, [{ ...passes(), to: Math.round((Date.now() - checks!.at) / 1000) }]);
        await hours(420, ended);
      } finally {
        console.error = complaint;
      }
      const facts = () => ({
        minutes: Math.round((h.now() - began) / MINUTE),
        led: led.map((l) => [l.by === arbiter ? "arbiter" : l.by === leadA ? "first leader" : "second leader", l.did, l.answer?.ok ?? l.answer]),
        refusals,
        offers: h.parts.db.prepare("SELECT state, reason FROM work_offers WHERE task = ? AND maker = 'designated'").all(ids.d),
        cards: h.parts.db.prepare("SELECT state FROM work_claim_requests WHERE task = ?").all(ids.d),
        arbitrations: h.parts.db.prepare("SELECT state FROM team_arbitrations WHERE run = ?").all(run.id),
        work: Object.values(work()).map((w) => [w.key, w.status, w.phase, w.waits, w.listed?.reason]),
      });
      // The whole night ran with no page connected, and the run ended by itself, completed.
      const over = h.parts.teamRuns.run(run.id);
      assert.deepEqual([h.pageRequests.slice(asked), over?.state, over?.reason], [[], "ended", "completed"], JSON.stringify(facts()));

      // What each leader read of the check in its own status, as the night went: the lines it can do something about,
      // among them that the delegation is its own alone, unless the owner let it go on, and no session's identity.
      const told = statuses.flatMap((x) => (x.status.unattended ? [{ by: x.by, lines: x.status.unattended.lines as Array<Record<string, unknown>> }] : []));
      assert.deepEqual([...new Set(told.map((t) => t.by))], [leadA, second]);
      assert.ok(told.every((t) => t.lines.every((l) => !("session" in l) && l.when !== "holds")));
      const alone = told.some((t) => t.by === leadA && t.lines.some((l) => l.id === "delegation-leaders"));
      assert.equal(alone, !variant.leaderGoesFirst);

      // ---- Morning. The owner did nothing after the delegation, and every task is done by the session named for it.
      const doer = (k: string) =>
        h.parts.db
          .prepare("SELECT session FROM work_claims WHERE task = ?")
          .all(ids[k as "a"])
          .map((c) => c.session);
      // One claim for each task, whoever restarted or took over in between.
      assert.deepEqual(["a", "b", "c", "d", "e"].map(doer), [[workA], [workA], [second], [spare], [second]]);
      assert.deepEqual(
        Object.values(work()).map((w) => `${w.key}:${w.status}`),
        DONE,
      );
      // The wait on task a ended at its checks' result, as the check said it would: long before the wait's own time.
      const waited = h.parts.db.prepare("SELECT kind, began, until, ended FROM team_waits WHERE task = ?").get(ids.a) as Record<string, number | string>;
      assert.equal(waited.kind, "ci");
      assert.ok(Number(waited.ended) < Number(waited.until) - 120 * MINUTE, JSON.stringify(waited));
      // The delegation was given before the restart and used after it, once: one request, one offer, taken.
      const rows = (sql: string, of: string) =>
        h.parts.db
          .prepare(sql)
          .all(of)
          .map((r) => Object.values(r));
      assert.deepEqual(rows("SELECT action, state, session FROM team_worker_requests WHERE run = ?", run.id), [["assign", "assigned", spare]]);
      assert.deepEqual(rows("SELECT state FROM work_offers WHERE task = ? AND maker = 'designated'", ids.d), [["accepted"]]);
      const requested = h.parts.db.prepare("SELECT created FROM team_worker_requests WHERE run = ?").get(run.id) as { created: number };
      assert.ok(granted.expires > restarted && Number(requested.created) >= restarted, "the delegation was used after the restart");
      // One leader at every moment: the first, then the session the check named, and never nobody.
      assert.deepEqual(leaders, [leadA, second]);
      // The review of task b was held after two rounds without progress, the leader of then asked the arbiter, and
      // the arbiter ruled: at its own next turn, or where it had none, once it was woken for it on one of the run's.
      const woken = h.parts.teamWakes.list({ run: run.id }).filter((w) => w.recipient === arbiter && w.sentAt !== null);
      assert.deepEqual(
        woken.map((w) => [w.state, w.causes.map((c) => c.reason)]),
        variant.idleArbiter ? [["answered", ["arbitration-asked"]]] : [],
      );
      assert.deepEqual(rows("SELECT rounds, state, how FROM team_review_holds WHERE run = ?", run.id), [[2, "ruled", "arbitration"]]);
      assert.deepEqual(rows("SELECT session, state FROM team_arbitrations WHERE run = ?", run.id), [[arbiter, "ruled"]]);
      const did = led.filter((l) => l.did !== "ask-coordinator").map((l) => [l.by, l.did, l.answer?.ok]);
      assert.deepEqual(
        did.filter(([, what]) => what !== "assign-worker"),
        [
          [second, "arbitrate", true],
          [arbiter, "rule", true],
        ],
      );
      // The worker was taken once: by the first leader, or, where it went away before it could, by the one the policy
      // named, under the same delegation, which the run's history says went on with it.
      assert.deepEqual(
        did.filter(([, what]) => what === "assign-worker"),
        [[variant.leaderGoesFirst ? second : leadA, "assign-worker", true]],
      );
      assert.deepEqual(
        rows("SELECT json_extract(detail, '$.grant') FROM team_run_events WHERE run = ? AND action = 'worker-grant-passed'", run.id),
        variant.leaderGoesFirst ? [[granted.id]] : [],
      );
      // What Search's leader asked the coordinator was recorded once and stopped nothing. Nothing gives a coordinator a
      // turn either: the request is the coordinator's to read when it next has one.
      assert.deepEqual(
        led.filter((l) => l.did === "ask-coordinator").map((l) => [l.by, l.answer?.ok, l.answer?.state]),
        [[leadA, true, "open"]],
      );
      assert.equal(count(h, "SELECT count(*) AS n FROM team_coordination_requests WHERE run = ?", run.id), 1);

      // What was done without asking: one step, the handoff, to the session the check named, inside the policy.
      const view = await owner.autonomy(run.id);
      assert.deepEqual(
        view.acts.map((a) => [a.kind, a.detail.from, a.detail.to, a.detail.chosen]),
        [["failover", leadA, second, "familiar"]],
      );
      assert.ok(view.acts.every((a) => a.at <= standing.until) && view.acts.length <= standing.actsMax);
      assert.deepEqual(h.parts.db.prepare("SELECT action FROM team_run_events WHERE run = ? AND action = 'limit'").all(run.id), []);
      assert.ok((over?.turnsUsed ?? LIMIT3) < LIMIT3, `${over?.turnsUsed} of ${LIMIT3} turns were used`);

      // The morning report says all of it, and holds every step that was done without asking.
      const report: TeamReport = await owner.read(
        `/api/v1/working-state/report?project=${encodeURIComponent(project)}&hours=${Math.ceil((h.now() - began) / 3_600_000) + 1}`,
      );
      const mine = report.runs.find((r) => r.run === run.id)!;
      assert.deepEqual([mine.state, mine.reason, mine.tasks.map((t) => `${t.key}:${t.status}`)], ["ended", "completed", DONE]);
      assert.deepEqual(
        mine.acts.map((a) => [a.kind, a.at]),
        view.acts.map((a) => [a.kind, a.at]),
      );
      assert.deepEqual(
        mine.leaders.map((l) => l.session),
        [leadA, second],
      );
      assert.deepEqual(report.forOwner, []);
      assert.match(report.text, /## Waits for you\n\nNothing\./);
      // After the night the check says the one thing that is true of the run now, in the report's own words.
      const after = await readCheck();
      assert.deepEqual([after.goesOn, said(after, "now")], ["no", ["run-ended"]]);
      return facts();
    },
    { development: { sources: [github.source()] } },
  );
}

/** What the check read before the third night says would stop the run if it happened, in its order. */
const IF_LINES = [
  "turns-run-out",
  "policy-steps",
  "workers-off",
  "reviewer-none",
  "arbiter-own-turn",
  "delegation-leaders",
  "stopped-kept",
  "coordinator-request",
];
const DONE = ["a:done", "b:done", "c:done", "d:done", "e:done"];
/** The owner's one turn limit for the third night's run. */
const LIMIT3 = 160;

test("Overnight: a third night, in which the leader goes away, a review is held and ruled on, a worker is delegated across a restart and a wait ends at its CI result, as the check before it said", async () => {
  await thirdNight();
});

test("Overnight: the third night with an arbiter that has no work of its own: the run wakes it once, as the owner allowed, and it rules on the held review", async () => {
  await thirdNight({ idleArbiter: true });
});

test("Overnight: the third night with a leader that goes away before it took a worker: the delegation goes on with the one the policy names, as the owner ticked, and that one takes the worker", async () => {
  await thirdNight({ leaderGoesFirst: true });
});

// A part that doesn't fit an unattended night yet (docs/team-overnight.md, "Limits"): the third night with one thing
// different. It fails where the run should have ended by itself, and is skipped with the reason. The check names it
// before the night. To see it fail: OVERNIGHT_NOT_YET=1 with this file and its name.
const notYet = (reason: string) => ({ skip: process.env.OVERNIGHT_NOT_YET ? false : reason });

test(
  "Overnight, not yet: a worker taken under a delegation starts without the owner where the project's claims ask",
  notYet("A delegated worker's claim is a session's own claim: under Ask it waits for the owner, the offer ends unanswered, and task d waits."),
  async () => void (await thirdNight({ claimsAsk: true })),
);
