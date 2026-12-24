// Team rehearsal (test/team/rehearsal.test.ts): turns that meet in one folder, that take one task of many, that are
// refused for writing too often, and that end with their work not done.
import "./homes.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Script } from "./agents.ts";
import { rehearse } from "./harness.ts";
import { leader, onlooker, reviewer, workFile } from "./scripts.ts";
import { approvePlan, finish, GOAL, goalToPlan, problems, setUpTeam, shown, sideBySide, teamPlan } from "./team.ts";
import { deciders, once, verdicts, wakes } from "./checks.ts";

// Two sessions of a run share the project's folder. A verdict completes a task and offers the next while the reviewer
// is still in its turn, so the worker could be started beside it. A file the worker's own logged calls don't name (the
// test agents log none) can't then be told from the reviewer's, and its task would need the owner.
for (const [name, long] of [
  ["the next turn waits for it to end", false],
  ["a turn that never seems to end holds it for half an hour at most", true],
] as const)
  test(`Team rehearsal: the reviewer's turn is still open in the folder when the next task is offered: ${name}`, () =>
    rehearse(async (h) => {
      const team = await setUpTeam(h, { worker: { sloppyFirst: [] } });
      // The reviewer has something left to do after its verdict.
      h.agents.script(team.reviewer, async (turn) => {
        await reviewer()(turn);
        await turn.call("whoami");
      });
      const { card } = await goalToPlan(h, team);
      const beside: number[] = [];
      const open = once(h, { session: team.reviewer, tool: "whoami" }, async () => {
        await h.tick();
        const { work } = await shown(h, team);
        assert.deepEqual([work("a").completed?.by, work("b").offer?.state], ["rule", "pending"], "the reviewer's turn needn't end for either");
        beside.push(await h.agents.run({ inside: true }));
        // The owner is shown what it waits for.
        const [waiting] = (await h.owner.wakes((await shown(h, team)).run.id)).filter((w) => w.state === "waiting" && w.recipient === team.worker);
        assert.deepEqual([waiting.causes.map((c) => c.reason), waiting.hold, waiting.heldBy], [["task-offered"], "folder-busy", team.reviewer]);
        if (!long) return;
        h.advance(30 * 60_000);
        await h.tick();
        beside.push(await h.agents.run({ inside: true }));
      });
      await approvePlan(h, card);
      assert.equal(open(), true);
      assert.deepEqual(beside, long ? [0, 1] : [0], "turns started beside the reviewer's");
      if (long) {
        // Two turns at once after all: the engine can't say whose the file is, so the owner decides, and is shown it.
        const b = (await shown(h, team)).work("b");
        assert.deepEqual([b.status, b.needsOwner], ["open", ["unassessed"]]);
        assert.deepEqual(b.found, [
          {
            reason: "unassessed",
            why: "shared-folder",
            session: team.worker,
            files: [{ path: workFile(card.taskIds.b), status: "A", concern: null }],
          },
        ]);
        await h.owner.confirm(b.proposal!.id, b.proposal!.shown);
        await h.settle();
      }
      const end = await finish(h, team.project);
      assert.deepEqual(deciders(end), ["a:engine", long ? "b:owner" : "b:engine", "c:engine"]);
      assert.deepEqual([end.run?.state, end.run?.reason], ["ended", "completed"]);
      if (!long) assert.deepEqual(problems(end), []);
    }));

test("Team rehearsal: four independent tasks for one worker that takes one a turn are all done", () =>
  rehearse(async (h) => {
    const team = await setUpTeam(h, {
      plan: (goal, s) => sideBySide(goal, s.reviewer, Object.fromEntries(["p", "q", "r", "s"].map((key) => [key, s.worker]))),
    });
    const { card } = await goalToPlan(h, team);
    // As many are offered at once as the session has room for, in the plan's order.
    await h.owner.approvePlan(card.plan);
    const { work } = await shown(h, team);
    assert.deepEqual(
      ["p", "q", "r", "s"].map((key) => work(key).phase),
      ["offered", "offered", "offered", "waiting"],
    );
    // One wake-up tells of all three, and it takes one. The rest are raised again as its turns end.
    await h.settle({ idleAdvances: 6 });
    const end = await finish(h, team.project);
    assert.deepEqual(problems(end), []);
    assert.deepEqual(deciders(end).sort(), ["p:engine", "q:engine", "r:engine", "s:engine"]);
  }));

test("Team rehearsal: a worker refused for writing too often in one minute ends its turn, and still finishes its task", () =>
  rehearse(
    async (h) => {
      const team = await setUpTeam(h);
      const { card } = await goalToPlan(h, team);
      await approvePlan(h, card);
      const refused = h.agents.trace.flatMap((t) => t.calls.map((c) => c.outcome)).filter((o) => o === "not-applied: rate");
      assert.ok(refused.length > 0, "it met the limit");
      assert.deepEqual(problems(await finish(h, team.project)), []);
    },
    // Work that takes no time: one worker's eleventh write comes within a minute of its first.
    { workMs: 0 },
  ));

/** A script that only reads in its first turn. */
const readsFirst = (script: Script): Script => {
  let turns = 0;
  return (turn) => (turns++ ? script(turn) : onlooker(turn));
};

// A leader or a reviewer can see what it is asked for and end its turn without it, as a worker can: the engine went
// away under it, or it just stopped. It is asked once more, and the run goes on with the owner's two steps.
for (const [name, stops] of [
  ["the engine stopped before it could propose", true],
  ["it only read its tasks", false],
] as const)
  test(`Team rehearsal: a leader whose turn ends without the plan it was asked for is asked again (${name})`, () =>
    rehearse(async (h) => {
      const team = await setUpTeam(h);
      if (!stops) h.agents.script(team.leader, readsFirst(leader({ plan: (goal) => teamPlan(goal, team) })));
      const stopped = once(h, { session: team.leader, tool: "propose_plan" }, () => (stops ? h.stop() : undefined));
      const run = await h.owner.startRun(team.project, GOAL, team.leads);
      await h.settle();
      if (stops) {
        assert.deepEqual([stopped(), h.running], [true, false]);
        await h.start();
        assert.equal((await h.owner.plans(run.id)).needsPlan, true);
        await h.settle();
      }
      const { card } = await h.owner.plans(run.id);
      assert.ok(card, "the leader was asked again");
      assert.equal(h.agents.trace.length, 2);
      await approvePlan(h, card);
      assert.deepEqual(problems(await finish(h, team.project)), []);
    }));

for (const [name, made] of [
  ["the engine stopped before it took the review", 1],
  ["the engine stopped before its verdict", 2],
  ["it only read its tasks", null],
] as const)
  test(`Team rehearsal: a reviewer whose turn ends without a verdict is asked again (${name})`, () =>
    rehearse(async (h) => {
      const team = await setUpTeam(h, { worker: { sloppyFirst: [] } });
      if (made === null) h.agents.script(team.reviewer, readsFirst(reviewer()));
      const { card } = await goalToPlan(h, team);
      const stopped = once(h, { session: team.reviewer, turn: 1, made: made ?? 0 }, () => (made === null ? undefined : h.stop()));
      await approvePlan(h, card);
      assert.equal(stopped(), true);
      if (made !== null) {
        assert.equal(h.running, false);
        await h.start();
        const { reviews, proposal } = (await shown(h, team)).work("a");
        assert.deepEqual([reviews, proposal?.state], [[], "pending"]);
        await h.settle();
      }
      // A reviewer holds no task, so a turn of its that couldn't be measured is nobody's concern.
      assert.deepEqual(problems(await finish(h, team.project)), []);
      assert.deepEqual(verdicts(h), ["a:approved", "b:approved", "c:approved"]);
    }));

// One that never does it isn't asked for ever. The leader is told of another session; of itself only the owner is.
for (const role of ["leader", "worker", "reviewer"] as const)
  test(`Team rehearsal: a ${role} that only ever reads is asked twice, and then it is stalled`, () =>
    rehearse(async (h) => {
      const team = await setUpTeam(h);
      h.agents.script(team[role], onlooker);
      const run = await h.owner.startRun(team.project, GOAL, team.leads);
      await h.settle();
      if (role !== "leader") await approvePlan(h, (await h.owner.plans(run.id)).card!);
      assert.equal(h.agents.trace.filter((t) => t.session === team[role]).length, 2);
      const told = (await wakes(h, team, team.leader)).filter((w) => w.includes("task-stalled"));
      assert.equal(told.length, role === "leader" ? 0 : 1);
      // The owner is shown who stopped, and at what.
      const after = await shown(h, team);
      assert.equal(after.run.state, "running");
      assert.equal(after.run.planStalled?.session, role === "leader" ? team.leader : undefined);
      if (role === "leader") return;
      const { listed } = after.work("a");
      assert.deepEqual([listed?.reason, listed?.last], ["stalled", role === "worker" ? "task-offered" : "review-ready"]);
    }));
