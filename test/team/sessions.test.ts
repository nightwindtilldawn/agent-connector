// Team rehearsal (test/team/rehearsal.test.ts): what goes on between a run's sessions. Two that wait on each other, a
// worker that is blocked for good, and a leader that is replaced.
import "./homes.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Script } from "./agents.ts";
import { rehearse, ROUTED, STEADY } from "./harness.ts";
import { courier, leader, stuck, worker } from "./scripts.ts";
import { approvePlan, finish, goalToPlan, problems, setUpTeam, shown, sideBySide, TEAM_LEADER, teamPlan } from "./team.ts";
import { deciders, once, SECOND, wakes } from "./checks.ts";

test("Team rehearsal: two sessions blocking each other are shown to the leader and the owner", () =>
  rehearse(async (h) => {
    const second = `${ROUTED.id}:${SECOND}`;
    const team = await setUpTeam(h, {
      firstContactApproval: false,
      worker: { blockedOn: { x: "y" } },
      plan: (goal, s) => sideBySide(goal, s.reviewer, { x: s.worker, y: second }),
    });
    h.agents.open(ROUTED.id, SECOND, { workspace: h.project, title: "Second", script: worker({ blockedOn: { y: "x" } }) });
    await h.tick();
    // The leader writes to the sessions of a loop only when its own view shows one: look at the board just before.
    let board: any;
    const forOwner = async () => (await shown(h, team)).run.work.map((t) => [t.key, t.listed?.reason, t.listed?.last]);
    let listed: unknown;
    const wrote = once(h, { session: team.leader, tool: "send_message" }, async () => {
      board = await h.owner.board();
      listed = await forOwner();
    });
    const { card } = await goalToPlan(h, team);
    const [x, y] = [card.taskIds.x, card.taskIds.y];
    await approvePlan(h, card);
    assert.equal(wrote(), true, "the leader was shown the loop");
    assert.deepEqual(board.waitingLoops, [
      {
        project: team.project,
        sessions: 2,
        steps: [
          { session: team.worker, task: x, waitsOn: y },
          { session: second, task: y, waitsOn: x },
        ],
      },
    ]);
    // Neither task goes on until somebody breaks the loop, so both are the owner's at once.
    assert.deepEqual(listed, [
      ["x", "worker-blocked", "circular"],
      ["y", "worker-blocked", "circular"],
    ]);
    // The loop changed nothing by itself: both claims stood.
    assert.deepEqual(
      (board.tasks as any[]).map((t) => [t.id, t.claim?.progress]).sort(),
      [
        [x, "blocked"],
        [y, "blocked"],
      ].sort(),
    );
    // No wake-up went to the leader for it: it read its tasks because the plan was decided, and its view showed the loop.
    assert.deepEqual(await wakes(h, team, team.leader), ["plan-requested answered", "plan-decided answered"]);
    // Its two messages got both going, and were counted like any delivery. Nothing is left for the owner.
    assert.deepEqual((await h.owner.board()).waitingLoops ?? [], []);
    assert.deepEqual(await forOwner(), [
      ["x", undefined, undefined],
      ["y", undefined, undefined],
    ]);
    const end = await finish(h, team.project);
    assert.deepEqual(problems(end), []);
  }));

// A worker that can't go on asks its leader, and then the owner. However long it stays blocked, and in whatever words,
// it uses a few turns and no more. One word of the owner's gets it going, and the run ends by itself.
for (const { name, says, answer, turns, told, last } of [
  { name: "and its leader never answers", says: ["No access."], turns: 1, told: [], last: "unanswered" },
  { name: "its leader answers, and it says the same again", says: ["No access.", "  no  ACCESS!"], answer: "Try again.", turns: 2, told: [], last: "answered" },
  {
    name: "its leader answers every time, and it always names another reason",
    says: ["No access.", "No disk.", "No time.", "No idea."],
    answer: "Try again.",
    turns: 3,
    told: ["task-blocked answered"],
    last: "answered",
  },
])
  test(`Team rehearsal: a worker is blocked for good, ${name}: a few turns, and it is the owner's`, () =>
    rehearse(async (h) => {
      const team = await setUpTeam(h, { firstContactApproval: false });
      h.agents.script(team.leader, leader({ plan: (goal) => teamPlan(goal, team), answer }));
      let said = 0;
      h.agents.script(
        team.worker,
        stuck(() => says[said++ % says.length]),
      );
      const { card } = await goalToPlan(h, team);
      await approvePlan(h, card);
      const seen = async () => {
        const { run, work } = await shown(h, team);
        const { listed, phase, needsOwner } = work("a");
        return {
          turns: h.agents.trace.filter((t) => t.session === team.worker).length,
          leader: await wakes(h, team, team.leader),
          used: run.turnsUsed,
          a: [listed?.reason, listed?.last, phase, ...needsOwner],
          b: work("b").phase,
        };
      };
      const then = await seen();
      assert.deepEqual(then, {
        turns,
        // It is told of the first blocker in the same turn as that its plan was approved.
        leader: ["plan-requested answered", "plan-decided+task-blocked answered", ...told],
        used: 2 + told.length + turns,
        a: ["worker-blocked", last, "claimed"],
        b: "waiting",
      });
      // Another half hour changes nothing.
      await h.settle({ idleAdvances: 30 });
      assert.deepEqual(await seen(), then);

      h.agents.script(team.worker, worker({ sloppyFirst: ["b"] }));
      await h.owner.say(team.worker, "You have access now.");
      await h.settle({ idleAdvances: 6 });
      const end = await finish(h, team.project);
      assert.deepEqual(end.ownerActions, ["start-run", "approve-plan", "message"]);
      assert.deepEqual(deciders(end), ["a:engine", "b:engine", "c:engine"]);
      assert.deepEqual([end.run?.state, end.run?.reason], ["ended", "completed"]);
    }));

// The owner is asked before two agents first write to each other, as in the product, for a quarter of an hour.
for (const expires of [false, true])
  test(`Team rehearsal: a leader's answer that waits for the owner's approval is no answer to a blocked worker (the owner ${expires ? "never sees it, and writes" : "lets it go"})`, () =>
    rehearse(async (h) => {
      const team = await setUpTeam(h);
      h.agents.script(team.leader, leader({ plan: (goal) => teamPlan(goal, team), answer: "You have access now." }));
      h.agents.script(
        team.worker,
        stuck(() => "No access."),
      );
      const { card } = await goalToPlan(h, team);
      await approvePlan(h, card);
      const held = await h.owner.held();
      assert.equal(held.length, 1, "the leader's answer waits for the owner");
      const waits = async () => {
        const { listed } = (await shown(h, team)).work("a");
        assert.deepEqual([listed?.reason, listed?.last], ["worker-blocked", "unanswered"]);
        assert.equal(h.agents.trace.filter((t) => t.session === team.worker).length, 1, "the worker isn't asked again for an answer it never got");
      };
      await waits();
      if (expires) {
        await h.settle({ idleAdvances: 15 });
        assert.deepEqual(await h.owner.held(), []);
        await waits();
      }

      h.agents.script(team.worker, worker({ sloppyFirst: ["b"] }));
      await (expires ? h.owner.say(team.worker, "You have access now.") : h.owner.approveMessage(held[0]));
      await h.settle({ idleAdvances: 6 });
      const end = await finish(h, team.project);
      assert.deepEqual(end.ownerActions, ["start-run", "approve-plan", expires ? "message" : "approve-message"]);
      assert.deepEqual(deciders(end), ["a:engine", "b:engine", "c:engine"]);
      assert.deepEqual([end.run?.state, end.run?.reason], ["ended", "completed"]);
    }));

/** The session that takes over as leader. */
const NEXT = "eeeeeeee-0000-4000-8000-000000000005";

test("Team rehearsal: a leader replaced halfway leads the rest of the run", () =>
  rehearse(async (h) => {
    // Task c is reported blocked, so the rest of the run needs its leader.
    const team = await setUpTeam(h, { firstContactApproval: false, worker: { sloppyFirst: ["b"], blockedOn: { c: "a" } } });
    const answers: Array<{ state: string; reason?: string }> = [];
    // The next leader writes to the worker when its own view shows a blocked task.
    const next = h.agents.open(STEADY.id, NEXT, {
      workspace: h.project,
      title: "Next leader",
      script: async (turn) => {
        const { result } = await turn.call("list_tasks");
        if ((result.tasks as any[]).some((t) => t.overseen?.progress === "blocked")) await courier([team.worker], answers)(turn);
      },
    });
    await h.tick();
    const { card } = await goalToPlan(h, team);
    // The owner replaces the leader while task b is being done.
    const replaced = once(h, { session: team.worker, turn: 2, made: 2 }, async () => {
      await h.owner.designate(team.project, next, TEAM_LEADER);
    });
    await approvePlan(h, card);
    assert.equal(replaced(), true);
    const { run } = await shown(h, team);
    assert.deepEqual([run.leaderSession, run.leaderLacks], [next, []]);
    // Its approved plan stands, so nobody is asked for another. The blocked task was the new leader's to hear of.
    const [before, after] = [await wakes(h, team, team.leader), await wakes(h, team, next)];
    assert.ok(![...before.slice(1), ...after].some((w) => w.includes("plan-requested")), "no second plan is asked for");
    assert.ok(!before.some((w) => w.includes("task-blocked")));
    assert.equal(after.filter((w) => w.includes("task-blocked")).length, 1);
    assert.deepEqual(
      answers.map((a) => a.state),
      ["queued"],
    );
    const end = await finish(h, team.project);
    assert.deepEqual(end.ownerActions, ["start-run", "approve-plan", `designate-${TEAM_LEADER}`]);
    assert.deepEqual(deciders(end), ["a:engine", "b:engine", "c:engine"]);
    assert.deepEqual([end.run?.state, end.run?.reason, end.turnsFromOwner], ["ended", "completed", 0]);
  }));

test("Team rehearsal: a leader replaced while its plan waits: the plan is stale, and the next leader is asked for its own", () =>
  rehearse(async (h) => {
    const team = await setUpTeam(h);
    // Each session's own view of the run, from its last turn.
    const sees = new Map<string, any>();
    const looks =
      (script: Script): Script =>
      async (turn) => {
        await script(turn);
        sees.set(turn.session.key, (await turn.call("list_tasks")).result.run ?? null);
      };
    const plans = leader({ plan: (goal) => teamPlan(goal, team) });
    h.agents.script(team.leader, looks(plans));
    const next = h.agents.open(STEADY.id, NEXT, { workspace: h.project, title: "Next leader", script: looks(plans) });
    await h.tick();
    const { run, card } = await goalToPlan(h, team);
    assert.deepEqual([sees.get(team.leader)?.id, sees.get(team.leader)?.plan.state], [run.id, "proposed"]);

    const leads = await h.owner.designate(team.project, next, TEAM_LEADER);
    const now = await h.owner.plans(run.id);
    assert.deepEqual([now.needsPlan, now.card, now.plans.map((p) => p.state)], [true, null, ["stale"]]);
    await assert.rejects(h.owner.approvePlan(card.plan), /plan-stale/);
    assert.deepEqual((await h.owner.board()).tasks, [], "nothing was created");

    await h.settle();
    // It is asked once: the request the stale plan left stands, and the run's first one is over.
    assert.deepEqual(await wakes(h, team, next), ["plan-requested answered"]);
    assert.deepEqual([sees.get(next)?.id, sees.get(next)?.designation, sees.get(next)?.plan.state], [run.id, leads, "proposed"]);
    // The first leader is shown no run any more.
    await h.owner.say(team.leader, "Look again.");
    await h.settle();
    assert.equal(sees.get(team.leader), null);

    await approvePlan(h, (await h.owner.plans(run.id)).card!);
    const end = await finish(h, team.project);
    assert.deepEqual([end.run?.state, end.run?.reason, end.tasks.length], ["ended", "completed", 3]);
    assert.deepEqual(end.ownerActions, ["start-run", `designate-${TEAM_LEADER}`, "message", "approve-plan"]);
  }));
