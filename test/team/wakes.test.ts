// Team rehearsal (test/team/rehearsal.test.ts): wake-ups that are lost, held back by a pause or by the turn limit, and
// a worker whose process ends.
import "./homes.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { TEAM_REFUSALS } from "../../src/team-runs.ts";
import { AgentGone } from "./agents.ts";
import { rehearse } from "./harness.ts";
import { courier } from "./scripts.ts";
import { approvePlan, finish, goalToPlan, problems, setUpTeam, shown } from "./team.ts";
import { deciders, once, VERDICTS, verdicts, wakes, whenAsked } from "./checks.ts";

test("Team rehearsal: a worker whose process ends mid-turn goes on once it is opened again, at no step for the owner", () =>
  rehearse(async (h) => {
    const team = await setUpTeam(h);
    const { card } = await goalToPlan(h, team);
    const ended = once(h, { session: team.worker, turn: 2, made: 2 }, async () => {
      // The engine's timers go on during a turn. Every 20 seconds it looks at the open turns, and finds this one at work.
      await h.tick();
      throw new AgentGone();
    });
    await approvePlan(h, card);
    assert.equal(ended(), true);
    // The engine was there throughout, so what the cut-off turn changed is measured when it is found interrupted.
    const cut = h.parts.db.prepare("SELECT ended, changes FROM turn_records WHERE session = ? ORDER BY id DESC LIMIT 1").get(team.worker);
    assert.deepEqual({ ...cut }, { ended: "interrupted", changes: "recorded" });
    assert.equal((await shown(h, team)).work("b").claim?.state, "active");
    h.agents.reopen(team.worker);
    await h.settle();
    assert.equal((await wakes(h, team, team.worker))[2], "work-open answered");
    assert.deepEqual(problems(await finish(h, team.project)), []);
  }));

test("Team rehearsal: a worker whose process ends before the engine saw it at work goes on all the same, and the owner decides on its task", () =>
  rehearse(async (h) => {
    const team = await setUpTeam(h);
    const { card } = await goalToPlan(h, team);
    const ended = once(h, { session: team.worker, turn: 2, made: 2 }, () => {
      throw new AgentGone();
    });
    await approvePlan(h, card);
    assert.equal(ended(), true);
    // Nothing says the turn was still open when its first snapshot had been taken: what it changed isn't known.
    const cut = h.parts.db.prepare("SELECT ended, changes FROM turn_records WHERE session = ? ORDER BY id DESC LIMIT 1").get(team.worker);
    assert.deepEqual({ ...cut }, { ended: "interrupted", changes: "none" });
    assert.equal((await shown(h, team)).work("b").claim?.state, "active");
    h.agents.reopen(team.worker);
    await h.settle();
    assert.equal((await wakes(h, team, team.worker))[2], "work-open answered");
    // Its next turn finishes the task and the reviewer approves it. The engine completes nothing by itself.
    const { run, work } = await shown(h, team);
    const b = work("b");
    assert.deepEqual([run.state, b.status, b.reviews.at(-1)?.verdict, b.needsOwner], ["running", "open", "approved", ["unassessed"]]);
    assert.deepEqual(b.found, [{ reason: "unassessed", why: "not-measured", session: team.worker, files: [] }]);
    assert.deepEqual([work("a").completed?.by, work("c").phase], ["rule", "waiting"]);
    await h.owner.confirm(b.proposal!.id, b.proposal!.shown);
    await h.settle();
    assert.deepEqual(deciders(await finish(h, team.project)), ["a:engine", "b:owner", "c:engine"]);
  }));

for (const [name, arrived, dismissed] of [
  ["the session has it", true, false],
  ["it never arrived, and the owner writes to the session", false, false],
  ["it never arrived, and the owner dismisses it", false, true],
] as const)
  test(`Team rehearsal: the engine stops right after a wake-up was sent, and never sends it again (${name})`, () =>
    rehearse(async (h) => {
      const team = await setUpTeam(h);
      const { card } = await goalToPlan(h, team);
      // The engine ends inside the hand-over of the worker's second wake-up, for task b, and never hears how it went.
      const handed: string[] = [];
      h.agents.faults.onDispatch = async (session, message) => {
        if (session !== team.worker || handed.push(message.id) !== 2) return "take";
        await h.stop();
        return arrived ? "take" : "refuse";
      };
      const complaint = console.error;
      console.error = () => {};
      try {
        await approvePlan(h, card);
      } finally {
        console.error = complaint;
      }
      assert.deepEqual([h.running, handed.length], [false, 2]);
      assert.deepEqual(h.agents.queued(), arrived ? [team.worker] : []);

      await h.start();
      assert.deepEqual(await wakes(h, team, team.worker), ["task-offered answered", "task-offered uncertain"]);
      await h.settle();
      if (!arrived) {
        // It stays unsure, as the owner is shown, and nothing is sent again until the owner acts on it.
        assert.deepEqual(await wakes(h, team, team.worker), ["task-offered answered", "task-offered uncertain"]);
        assert.equal(handed.length, 2);
        assert.equal((await shown(h, team)).work("b").offer?.state, "pending");
        const [lost] = (await h.owner.wakes((await shown(h, team)).run.id)).filter((w) => w.state === "uncertain");
        await (dismissed ? h.owner.dismissWake(lost.id) : h.owner.say(team.worker, "Look at your tasks."));
        await h.settle();
      }
      // Dismissed, it stays as it was, and a new one goes for the offer that still stands.
      const [, second, third] = await wakes(h, team, team.worker);
      assert.deepEqual(
        [second, third],
        dismissed ? ["task-offered uncertain", "task-offered answered"] : ["task-offered answered", "changes-requested answered"],
      );
      assert.equal(new Set(handed).size, handed.length, "no message was handed over twice");
      const end = await finish(h, team.project);
      if (arrived) assert.deepEqual(problems(end), []);
      assert.deepEqual([end.run?.state, end.run?.reason], ["ended", "completed"]);
      assert.deepEqual(deciders(end), ["a:engine", "b:engine", "c:engine"]);
      assert.deepEqual(verdicts(h), VERDICTS);
    }));

for (const [name, everything] of [
  ["one run", false],
  ["everything", true],
] as const)
  test(`Team rehearsal: paused, nothing is sent; resumed, the run goes on (${name})`, () =>
    rehearse(async (h) => {
      const team = await setUpTeam(h, { firstContactApproval: false });
      const { run, card } = await goalToPlan(h, team);
      const answers: Array<{ state: string; reason?: string }> = [];
      h.agents.script(team.leader, whenAsked(courier([team.reviewer], answers)));
      // The owner pauses while the worker is in the middle of task a.
      const paused = once(h, { session: team.worker, turn: 1, made: 2 }, () => (everything ? h.owner.pauseAll() : h.owner.pauseRun(run.id)));
      await approvePlan(h, card);
      assert.equal(paused(), true);
      const isPaused = async () => {
        const page = await h.owner.runsPage(team.project);
        return everything ? page.pausedAll.paused : page.runs[0].state === "paused";
      };
      assert.equal(await isPaused(), true);
      // The running turn wasn't touched, and what it recorded counts.
      const at = await shown(h, team);
      assert.equal(at.work("a").proposal?.state, "pending");
      const record = h.parts.db.prepare("SELECT ended, changes FROM turn_records WHERE session = ?").get(team.worker);
      assert.deepEqual({ ...record }, { ended: "finished", changes: "recorded" });
      // The reviewer's wake-up waits, and says why.
      assert.deepEqual(await wakes(h, team, team.reviewer), ["review-ready paused"]);

      // The owner's own message still starts a turn. What that session then sends to another is refused.
      const ask = async () => {
        await h.owner.say(team.leader, "Ask the reviewer to look at its tasks.");
        await h.settle();
        return answers.at(-1)!;
      };
      const refused = everything ? TEAM_REFUSALS.pausedAll : TEAM_REFUSALS.runPaused;
      const first = await ask();
      assert.deepEqual([first.state, first.reason], ["denied", refused]);
      await h.stop();
      await h.start();
      assert.equal(await isPaused(), true, "a restart resumes nothing");
      const second = await ask();
      assert.deepEqual([second.state, second.reason], ["denied", refused]);
      assert.deepEqual(await wakes(h, team, team.reviewer), ["review-ready paused"]);
      assert.equal((await shown(h, team)).run.turnsUsed, at.run.turnsUsed);
      assert.ok(!h.agents.trace.some((t) => t.session === team.reviewer), "nothing reached the reviewer");

      await (everything ? h.owner.resumeAll() : h.owner.resumeRun(run.id));
      await h.settle();
      const end = await finish(h, team.project);
      const [pause, resume] = everything ? ["pause-all", "resume-all"] : ["pause", "resume"];
      assert.deepEqual(end.ownerActions, ["start-run", "approve-plan", pause, "message", "message", resume]);
      assert.deepEqual([end.run?.state, end.run?.reason, end.run?.turnsUsed], ["ended", "completed", end.turnsFromDeliveries]);
      assert.deepEqual(deciders(end), ["a:engine", "b:engine", "c:engine"]);
    }));

test("Team rehearsal: at the turn limit nothing more is sent, and a raised limit lets the run finish", () =>
  rehearse(async (h) => {
    const team = await setUpTeam(h, { firstContactApproval: false });
    const { run, card } = await goalToPlan(h, team, { turnLimit: 3 });
    const answers: Array<{ state: string; reason?: string }> = [];
    h.agents.script(team.leader, whenAsked(courier([team.worker], answers)));
    // One turn asked for the plan. Two are left: the leader hears of the decision, and the worker does task a.
    await approvePlan(h, card);
    const at = await shown(h, team);
    assert.deepEqual([at.run.state, at.run.turnsUsed, at.run.turnLimit], ["running", 3, 3], "the run doesn't end");
    assert.equal(at.work("a").proposal?.state, "pending");
    assert.deepEqual(await wakes(h, team, team.reviewer), ["review-ready turn-limit"]);
    // The owner's own messages aren't counted or held. What a session sends another is.
    await h.owner.say(team.reviewer, "Look at your tasks.");
    await h.owner.say(team.leader, "Tell the worker to go on.");
    await h.settle();
    assert.deepEqual([answers.at(-1)?.state, answers.at(-1)?.reason], ["denied", TEAM_REFUSALS.turnLimit]);
    const later = await shown(h, team);
    // The reviewer approved task a. Completing it needs no delivery, and neither does offering the next.
    assert.deepEqual([later.run.turnsUsed, later.work("a").completed?.by, later.work("b").phase], [3, "rule", "offered"]);
    assert.deepEqual((await wakes(h, team, team.worker)).at(-1), "task-offered turn-limit");

    await h.owner.limitRun(run.id, 30);
    await h.settle();
    const end = await finish(h, team.project);
    assert.deepEqual([end.run?.state, end.run?.reason, end.run?.turnLimit], ["ended", "completed", 30]);
    assert.equal(end.run?.turnsUsed, end.turnsFromDeliveries);
    assert.deepEqual(deciders(end), ["a:engine", "b:engine", "c:engine"]);
  }));
