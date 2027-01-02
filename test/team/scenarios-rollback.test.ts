// One of the owner's 36 scenarios (test/team/scenarios.ts): a deployment is taken back with its data, so the ledger is
// an earlier one (29). Here the run has a task that is held after review rounds without progress, and a task that was
// under way before the run and was adopted into it. Both happened before the checkpoint, or both since. The ledger that
// comes back is made as src/deployment makes it, from the checkpoint and the present one, and a real engine goes on
// from it. The command that carries a restoration out has tests of its own (test/deployment-tool.test.ts).
import "./homes.ts";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, renameSync, rmSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { copyLedger, KEPT, LEDGER } from "../../src/deployment/checkpoint.ts";
import { restoredLedger } from "../../src/deployment/plan.ts";
import type { Script } from "./agents.ts";
import { SECOND, verdicts } from "./checks.ts";
import { type Harness, rehearse, ROUTED } from "./harness.ts";
import { measured } from "./scenarios-evidence.ts";
import { reviewer, worker } from "./scripts.ts";
import { night } from "./streams.ts";
import { finish, GOAL, setUpTeam, shown, type Team } from "./team.ts";

const OLD = "old-report";
const rows = (h: Harness, sql: string, ...args: string[]) =>
  h.parts.db
    .prepare(sql)
    .all(...args)
    .map((r) => ({ ...r }));

/** A careful reviewer that, while `state.insists`, sends task b back every time for a criterion the work shows met. */
const insisting = (state: { insists: boolean }): Script => {
  const fair = reviewer();
  return (turn) => {
    const about = new Map<unknown, string>();
    return fair({
      ...turn,
      call: async (tool, args = {}) => {
        const again = tool === "review_task" && args.verdict && state.insists && about.get(args.review)?.endsWith("-b");
        const findings = [{ blocking: true, criterion: 1, text: "I don't accept this line." }];
        const answer = await turn.call(tool, again ? { ...args, verdict: "changes-requested", findings, summary: "Not accepted." } : args);
        for (const t of tool === "list_tasks" ? (answer.result?.tasks ?? []) : [])
          if (t.review) for (const id of [t.review.proposal.id, t.review.mine?.id]) about.set(id, t.id);
        if (args.proposal) about.set(answer.result?.review, about.get(args.proposal) ?? "");
        return answer;
      },
    });
  };
};

/** The owner's own task, begun by a second worker before any run. */
async function underWay(h: Harness, team: Team): Promise<string> {
  const second = h.agents.open(ROUTED.id, SECOND, { workspace: h.project, title: "Second worker", script: worker({ claimsReady: true, asksFirst: [OLD] }) });
  await h.tick();
  h.owner.phase = "setup";
  const criteria = ["It names the year", "It names who wrote it"];
  await h.owner.createTasks([
    { id: OLD, title: "Finish the old report", objective: "Begun last week.", project: team.project, acceptance: criteria, evidence: [] },
  ]);
  await h.owner.say(second, "There is work for you on the board.");
  await h.settle({ idleAdvances: 0 });
  const { id } = ((await h.owner.board()).tasks as any[]).find((t) => t.id === OLD).requests[0];
  await h.owner.approveRequest(id);
  // It looks at the task, asks something and waits: the task is its own, and nothing is proposed yet.
  await h.owner.say(second, "You hold the task now.");
  await h.settle({ idleAdvances: 0 });
  h.owner.phase = "run";
  return second;
}

const claimOn = (h: Harness, task: string) =>
  rows(h, "SELECT id, session, state FROM work_claims WHERE task = ? ORDER BY acquired_at DESC LIMIT 1", task)[0] as any;
/** The owner takes the task into the run as the page shows it. */
async function adopt(h: Harness, team: Team, run: string) {
  const { revision } = rows(h, "SELECT revision FROM work_tasks WHERE id = ?", OLD)[0] as { revision: number };
  return h.workbench("POST", "/api/v1/working-state/runs", {
    action: "adopt-task",
    run,
    task: OLD,
    revision,
    claim: claimOn(h, OLD).id,
    reviewer: team.reviewer,
  });
}
/** The adoptions in the run's history. */
const adoptions = (h: Harness) => rows(h, "SELECT actor, detail FROM team_run_events WHERE action = 'adopt-task' ORDER BY seq");
const holdOnB = (h: Harness) => rows(h, "SELECT id, state, how FROM team_review_holds ORDER BY held DESC LIMIT 1")[0];
/** Task b is sent back until its rounds make no progress and it is held. */
const untilHeld = (h: Harness) => night(h, 60, async () => !!holdOnB(h));

/** Puts the checkpoint back while the engine is stopped, and starts it again: what the deployment tool does with the data. */
async function goBack(h: Harness, then: string) {
  await h.stop();
  const ledger = join(h.dataDir, LEDGER);
  const now = join(h.root, "now.db");
  await copyLedger(ledger, now);
  const work = join(h.root, "restores");
  mkdirSync(work);
  await restoredLedger(then, now, work, h.dataDir);
  for (const end of ["", "-wal", "-shm"]) rmSync(ledger + end, { force: true });
  rmSync(join(h.dataDir, KEPT), { force: true });
  renameSync(join(work, LEDGER), ledger);
  if (existsSync(join(work, KEPT))) renameSync(join(work, KEPT), join(h.dataDir, KEPT));
  await h.start();
}

for (const since of [false, true])
  test(`Scenario 29: a rollback to a checkpoint from ${since ? "before" : "after"} a review hold and an adoption: nothing is allowed that wasn't then, the hold stands, and the owner gets the run to its end`, () =>
    rehearse(async (h) => {
      const team = await setUpTeam(h, { firstContactApproval: false, worker: { sloppyFirst: [] } });
      const state = { insists: true };
      h.agents.script(team.reviewer, insisting(state));
      const second = await underWay(h, team);
      const run = await h.owner.startRun(team.project, GOAL, team.leads, 200, { minutes: 600, reviewRounds: 2 });
      await h.settle();
      await h.owner.approvePlan((await h.owner.plans(run.id)).card!.plan);
      // Turn by turn up to the first round: one change request, and no hold.
      for (let i = 0; i < 60 && !verdicts(h).includes("b:changes-requested"); i++) {
        if (!(await h.agents.run({ turns: 1 }))) h.advance(60_000);
        await h.tick();
      }
      assert.deepEqual([verdicts(h), holdOnB(h)], [["a:approved", "b:changes-requested"], undefined]);
      const both = async () => {
        const taken = await adopt(h, team, run.id);
        assert.equal(taken.status, 200, JSON.stringify(taken.body));
        await untilHeld(h);
      };
      if (!since) await both();
      const then = join(h.root, "checkpoint.db");
      await copyLedger(join(h.dataDir, LEDGER), then);
      if (since) await both();
      const hold = holdOnB(h);
      assert.equal(hold?.state, "held");
      const held = [claimOn(h, (await shown(h, team)).work("b").task).id, claimOn(h, OLD).id];
      const before = { verdicts: verdicts(h), turns: (await shown(h, team)).run.turnsUsed, adoptions: adoptions(h) };
      assert.equal(before.verdicts.length, 5, "task b was sent back four times");

      await goBack(h, then);
      // Everything waits for the owner. What the run was allowed without asking is over, and stays on record.
      assert.equal((await h.owner.runsPage(team.project)).pausedAll.paused, true);
      assert.deepEqual(rows(h, "SELECT revision, withdrawn_at IS NOT NULL AS over FROM team_autonomy"), [{ revision: 1, over: 1 }]);
      const turns = h.agents.trace.length;
      await night(h, 10);
      assert.equal(h.agents.trace.length, turns, "nobody is started until the owner goes on");
      // The turns used stay used, the hold stands, and both workers still hold what they held.
      assert.equal((await shown(h, team)).run.turnsUsed, before.turns);
      assert.deepEqual(holdOnB(h), hold);
      assert.deepEqual(
        [claimOn(h, (await shown(h, team)).work("b").task), claimOn(h, OLD)].map((c) => [c.id, c.state]),
        [
          [held[0], "active"],
          [held[1], "active"],
        ],
      );
      // The adoption is on record. The run has the task only where it had it at the checkpoint.
      assert.deepEqual(adoptions(h), before.adoptions);
      const inRun = async () => (await shown(h, team)).run.work.some((w) => w.task === OLD);
      assert.equal(await inRun(), !since);
      assert.deepEqual(verdicts(h), since ? before.verdicts.slice(0, 2) : before.verdicts);

      await h.owner.resumeAll();
      await night(h, 30);
      const b = (await shown(h, team)).work("b");
      assert.deepEqual(
        [b.status, b.listed?.reason, b.listed?.last],
        ["open", "no-progress", "with-owner"],
        "no round of it begins by itself, and the owner is told",
      );
      assert.deepEqual(verdicts(h), since ? before.verdicts.slice(0, 2) : before.verdicts);
      const page = { b: { listed: b.listed?.reason, last: b.listed?.last, can: b.can }, oldReportInTheRun: await inRun() };

      // The owner decides both, with what the page names for them.
      state.insists = false;
      if (since) {
        const again = await adopt(h, team, run.id);
        assert.equal(again.status, 200, JSON.stringify(again.body));
        assert.ok(b.can.includes("end-claim"));
        await h.owner.act("end-claim", "POST", "/api/v1/working-state/claims", { action: "revoke", claim: held[0] });
        await h.settle({ idleAdvances: 0 });
        await h.owner.offerAgain((await shown(h, team)).work("b"));
      } else {
        assert.ok(b.can.includes("clear-mark"));
        await h.owner.clearMark(b, "disagreement");
      }
      await h.owner.say(second, "Go on: it is the one from last week.");
      const over = async () => (await shown(h, team)).run.state === "ended";
      await night(h, 60, over);
      if (since) {
        // What the worker's turns since the checkpoint changed went back with the ledger, so nobody can say it is known:
        // the review approved the work, and the rule leaves the task to the owner.
        const unread = (await shown(h, team)).work("b");
        assert.deepEqual([unread.status, unread.needsOwner, unread.reviews.at(-1)?.verdict], ["open", ["unassessed"], "approved"]);
        await h.owner.confirm(unread.proposal!.id, unread.proposal!.shown);
        await night(h, 60, over);
      }
      const end = await finish(h, team.project);
      assert.deepEqual([end.run?.state, end.run?.reason], ["ended", "completed"]);
      assert.deepEqual(
        end.tasks.map((t) => t.status),
        ["done", "done", "done", "done"],
      );
      assert.equal(new Set(end.completions.map((c) => c.task)).size, end.completions.length, "each was completed once");
      assert.equal(claimOn(h, OLD).id, held[1], "by the session that had it all along, under the same claim");
      measured("What the owner was shown after the rollback", page);
    }));
