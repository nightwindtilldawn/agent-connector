// The unattended night (docs/team-next-gen.md, "Acceptance"), rehearsed with test agents and a real engine. The owner
// gives one goal and approves one plan, and does nothing else. In the night that follows: tasks that depend on each
// other are done in order, a worker waits on its tests in the background, a review sends work back and gets it
// corrected, the leader paces the run inside the one turn limit the owner set, the engine is stopped and started again, a
// wake-up is cut off in the middle of its hand-over, the worker and then the reviewer go away and are replaced under
// the owner's policy. In the morning the owner reads one report.
//
// No agent is a real one, the ledger is a temporary one and no provider is called.
import "./homes.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import type { TeamReport } from "../../src/api-types.ts";
import type { Script } from "./agents.ts";
import { SECOND, verdicts, VERDICTS } from "./checks.ts";
import { type Harness, rehearse, ROUTED, type ShownRun, STEADY } from "./harness.ts";
import { leader, reviewer, type TurnsSeen, worker } from "./scripts.ts";
import { chainIn, night, twoStreams } from "./streams.ts";
import { finish, GOAL, problems, setUpTeam, shown, type Team, teamPlan } from "./team.ts";

const THIRD = "eeeeeeee-0000-4000-8000-000000000005";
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
    const credit = () => h.parts.report(team.project, hours).runs[0].tasks.map((t) => [t.key, t.status, t.worker]);
    assert.deepEqual(credit(), [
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
    assert.deepEqual(credit()[0], ["a", "open", team.worker]);
    edit("done");
    assert.deepEqual(credit(), [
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
