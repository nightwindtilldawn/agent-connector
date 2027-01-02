// Team, milestone M8 (docs/adr/0007-team-coordination-loop.md): the rehearsal. Test agents (test/team/agents.ts) work
// through a real engine (test/team/harness.ts) with no live agent, no provider request and no wall-clock wait.
//
// The whole of it is the first test here: one goal and one approval are all the owner does, and the engine's own
// wake-ups start every turn. To run it alone, by name:
//
//   node --test --test-name-pattern="one goal and one approval" test/team/rehearsal.test.ts
//
// Then the same with the engine away for a while. Its other variants are in files of their own, so that they run side
// by side: owner-decides, wakes, sessions, turns, restarts and restarts-in-turns. harness.test.ts tests the test agents.
import "./homes.ts";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { RESTARTED_NOTE } from "../../src/turn-changes.ts";
import { eventCommits } from "../team-commits.ts";
import { rehearse } from "./harness.ts";
import { account, approvePlan, finish, GOAL, goalToPlan, openTeamSessions, problems, setUpTeam, shown } from "./team.ts";
import { deciders, lines, once, VERDICTS, verdicts, wakes } from "./checks.ts";

test("Team rehearsal: one goal and one approval lead to three dependent tasks implemented, reviewed and completed", (t) =>
  rehearse(async (h) => {
    const team = await setUpTeam(h);
    // By the ledger's commits: the clock here stands still, so times can't tell two transactions apart.
    const commits = eventCommits(h.parts.db);
    await h.handsOff(async () => {
      const { card } = await goalToPlan(h, team);
      await approvePlan(h, card);
    });
    const end = await finish(h, team.project);
    commits.stop();
    assert.deepEqual(problems(end), []);
    assert.deepEqual(end.ownerActions, ["start-run", "approve-plan"]);
    assert.equal(end.tasks.length, 3);
    // Task b really was sent back once: its reviewer asked for changes before it approved.
    assert.deepEqual(verdicts(h), VERDICTS);
    // Every turn was started by a delivery the engine made, and none was left waiting or unsure.
    assert.ok(h.agents.trace.every((t) => t.woken.every((via) => via === "delivery") && t.ended === "finished"));
    assert.deepEqual([end.turns, end.turnsFromDeliveries, end.run?.turnsUsed], [12, 12, 12]);
    const rows = (sql: string) =>
      h.parts.db
        .prepare(sql)
        .all()
        .map((r) => Object.values(r).join(" "));
    assert.deepEqual(rows("SELECT DISTINCT state FROM agent_messages"), ["observed"]);
    // Who was woken, and for what. The last task's end ends the run, so the leader isn't told of it.
    assert.deepEqual(await wakes(h, team, team.leader), ["plan-requested answered", "plan-decided answered", "task-done answered", "task-done answered"]);
    assert.deepEqual(await wakes(h, team, team.worker), [
      "task-offered answered",
      "task-offered answered",
      "changes-requested answered",
      "task-offered answered",
    ]);
    assert.deepEqual(await wakes(h, team, team.reviewer), Array(4).fill("review-ready answered"));
    // The worker's view shows the offer, and accepting it makes the claim at once, under Ask, at routing trust.
    const accepts = "test-routed [delivery] list_tasks=answered claim_task=active report_progress=ok report_progress=ok -> finished";
    assert.equal(lines(h.agents.trace).filter((l) => l === accepts).length, 3);
    assert.deepEqual(rows("SELECT DISTINCT maker, state FROM work_offers"), ["plan accepted"]);
    assert.deepEqual(rows("SELECT DISTINCT basis, state FROM work_claims"), ["plan-offer completed"]);
    // What the engine did to the tasks by itself, whole: each completion offers the next task in its own transaction.
    const own = h.parts.db
      .prepare(
        "SELECT seq, action, outcome, json_extract(actor, '$.component') AS by FROM work_events WHERE json_extract(actor, '$.kind') = 'engine' ORDER BY seq",
      )
      .all() as Array<{ seq: number; action: string; outcome: string; by: string }>;
    const completes = ["proposal-close confirmed team-rule", "claim-end completed team-rule"];
    assert.deepEqual(
      own.map((e) => `${e.action} ${e.outcome} ${e.by}`),
      ["offer pending team", ...completes, "offer pending team", ...completes, "offer pending team", ...completes],
    );
    // A stop right after a completion's commit finds the next task offered: no commit falls between the two.
    for (const offer of [3, 6]) {
      assert.ok(commits.together(own[offer - 2].seq, own[offer].seq), `the completion before event ${own[offer].seq} and its offer`);
      assert.ok(!commits.together(own[offer].seq, own[offer + 1].seq), "and the watch tells two transactions apart");
    }
    // The same in words, printed with the result: what the owner can read as the proof.
    const told = await account(h, team);
    const task = (key: string, given: string) =>
      `Task ${key}: worker test-routed:bbbbbbbb; reviewer test-steady:cccccccc; verdicts ${given}; completed by the project's rule.`;
    assert.deepEqual(told, [
      `Goal: "${GOAL}"`,
      "The owner acted 2 times: start-run, approve-plan.",
      "12 of 30 turns used. 12 turns ran, and 12 wake-ups were answered.",
      task("a", "approved"),
      task("b", "changes-requested, then approved"),
      task("c", "approved"),
      "The run ended: completed.",
    ]);
    for (const line of told) t.diagnostic(line);
  }));

test("Team rehearsal: an engine stopped and started again after every step loses nothing and asks the owner for nothing", () =>
  rehearse(async (h) => {
    const team = await setUpTeam(h);
    let restarts = 0;
    const stepwise = async () => {
      for (let idle = 0; idle < 3; restarts++) {
        const ran = await h.agents.run();
        await h.tick();
        await h.stop();
        await h.start();
        if (ran || h.agents.queued().length) idle = 0;
        else {
          idle++;
          h.advance(61_000);
        }
      }
    };
    const run = await h.owner.startRun(team.project, GOAL, team.leads);
    await stepwise();
    await h.owner.approvePlan((await h.owner.plans(run.id)).card!.plan);
    await stepwise();
    assert.ok(restarts > 12, `${restarts} restarts`);
    assert.deepEqual(problems(await finish(h, team.project)), []);
    assert.deepEqual(verdicts(h), VERDICTS);
  }));

// What a turn changed is measured over a stop of the engine too: from before the turn, which the earlier engine wrote
// down, to the first look after it. So nothing waits for the owner (test/team-baselines-restart.test.ts has where that
// isn't known). It was found with real sessions on 2 January 2027: one restart left five approved tasks to the owner.
for (const [name, back] of [
  ["is back before the turn's next call", true],
  ["is away until the turn is over", false],
] as const)
  test(`Team rehearsal: the engine stops mid-turn and the run goes on after a restart (it ${name})`, () =>
    rehearse(async (h) => {
      const team = await setUpTeam(h);
      const { card } = await goalToPlan(h, team);
      // The worker's second turn does task b: the engine stops after it accepted the offer.
      const stopped = once(h, { session: team.worker, turn: 2, made: 2 }, async () => {
        await h.stop();
        if (back) await h.start();
      });
      await approvePlan(h, card);
      assert.equal(stopped(), true);
      assert.equal(h.running, back);
      if (!back) {
        assert.deepEqual(
          h.agents.trace.at(-1)!.calls.map((c) => c.outcome.split(":")[0]),
          ["answered", "active", "refused", "refused"],
        );
        await h.start();
        // Its claim stands, and its turn ended with it unfinished.
        assert.equal((await shown(h, team)).work("b").claim?.state, "active");
        await h.settle();
        assert.equal((await wakes(h, team, team.worker))[2], "work-open answered");
      }
      const b = (await shown(h, team)).work("b");
      assert.deepEqual([b.status, b.reviews.at(-1)?.verdict, b.needsOwner, b.found], ["done", "approved", [], []]);
      // The turn is closed from the agent's own log. What it changed is on record, all of it its own, and says that the engine was away.
      const turn = h.parts.db
        .prepare(
          `SELECT t.ended, t.changes, c.status, c.note, c.files FROM turn_records t JOIN turn_changes c ON c.id = t.changes_id
            WHERE t.session = ? ORDER BY t.id LIMIT 1 OFFSET 1`,
        )
        .get(team.worker) as Record<string, string>;
      assert.deepEqual([turn.ended, turn.changes, turn.status, turn.note], ["finished", "recorded", "complete", RESTARTED_NOTE]);
      const files = (JSON.parse(turn.files!) as Array<{ status: string; path: string; attributed: boolean }>).map((f) => [
        f.status,
        /-b\.md$/.test(f.path),
        f.attributed,
      ]);
      assert.deepEqual(files, [["A", true, true]]);

      const end = await finish(h, team.project);
      assert.deepEqual(problems(end), []);
      assert.deepEqual(deciders(end), ["a:engine", "b:engine", "c:engine"]);
      assert.deepEqual(end.ownerActions, ["start-run", "approve-plan"]);
      assert.deepEqual([end.run?.state, end.run?.reason], ["ended", "completed"]);
    }));

test("Team rehearsal: opened again in the middle, by another harness on the same folder, the run is completed by the rule", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "ac-team-again-"));
  try {
    const { team, now } = await rehearse(
      async (h) => {
        const team = await setUpTeam(h);
        const { card } = await goalToPlan(h, team);
        await h.owner.approvePlan(card.plan);
        // Until task b was corrected, at the end of the worker's third turn: what a session was sent and hasn't begun
        // would go with its client.
        for (let i = 0; h.agents.trace.filter((t) => t.session === team.worker && t.ended).length < 3; i++) {
          assert.ok(i < 100, "the worker gets to its third turn");
          await h.tick();
          if (!(await h.agents.run({ turns: 1 }))) h.advance(61_000);
        }
        assert.deepEqual(h.agents.queued(), []);
        assert.equal((await shown(h, team)).run.state, "running");
        return { team, now: h.now() };
      },
      { dataDir },
    );
    await rehearse(
      async (h) => {
        await openTeamSessions(h);
        await h.settle({ idleAdvances: 6 });
        const end = await finish(h, team.project);
        assert.deepEqual([end.run?.state, end.run?.reason, end.ownerActions], ["ended", "completed", []]);
        assert.deepEqual(deciders(end), ["a:engine", "b:engine", "c:engine"]);
        assert.deepEqual(verdicts(h), VERDICTS);
        const { run } = await shown(h, team);
        assert.deepEqual(
          run.work.map((w) => [w.needsOwner, w.found]),
          Array(3).fill([[], []]),
        );
        // Its turns are numbered on, so none is taken for one the engine knows.
        assert.deepEqual(
          h.agents.trace.filter((t) => t.session === team.worker).map((t) => t.turn),
          [4],
        );
      },
      { dataDir, start: now + 60_000 },
    );
  } finally {
    rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});
