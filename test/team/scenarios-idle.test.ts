// Three of the owner's 36 scenarios (test/team/scenarios.ts), on a real engine: two workstreams at work at the same
// time (02), a run whose objective is reached while other work remains in the project (35), and every agent idle while
// there is something for one of them to do (36).
import "./homes.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Script } from "./agents.ts";
import { type Harness, rehearse, ROUTED, STEADY } from "./harness.ts";
import { repository } from "./repository.ts";
import { measured } from "./scenarios-evidence.ts";
import { leader, onlooker, reviewer, worker } from "./scripts.ts";
import { chainIn, night, twoStreams } from "./streams.ts";
import { finish, GOAL, problems, setUpTeam, shown, teamPlan } from "./team.ts";

const MINUTE = 60_000;
const rows = (h: Harness, sql: string, ...args: Array<string | number>) =>
  h.parts.db
    .prepare(sql)
    .all(...args)
    .map((r) => ({ ...r }));

test("Scenario 02: two workstreams, each in a worktree of its own, are at work at the same time: a worker of each is in a turn on its own task, and each run completes its own tasks alone", () =>
  rehearse(async (h) => {
    const repo = repository(h);
    const s = await twoStreams(h, h.parts.projects.contactPlacement(h.project)!.project!.id);
    // Each workstream's worker and reviewer work in its own worktree, as the engine starts no one beside a turn in the same one.
    h.owner.phase = "setup";
    const stream = async (scope: string, name: string, n: number) => {
      const workspace = repo.branch(name);
      const id = (k: number) => `${String(k).repeat(8)}-0000-4000-8000-00000000000${k}`;
      const works = h.agents.open(ROUTED.id, id(n), { workspace, title: `${name} worker`, script: worker() });
      const reviews = h.agents.open(STEADY.id, id(n + 1), { workspace, title: `${name} reviewer`, script: reviewer() });
      await h.tick();
      await s.grant(scope, reviews, "reviewer");
      return { works, reviews };
    };
    const [A, B] = [await stream(s.search, "search", 1), await stream(s.billing, "billing", 3)];
    h.owner.phase = "run";
    h.agents.script(s.leadA, leader({ plan: () => chainIn(s.search, ["a", "b"], A.works, A.reviews) }));
    h.agents.script(s.leadB, leader({ plan: () => chainIn(s.billing, ["x", "y"], B.works, B.reviews) }));
    const [runA, runB] = [await s.start(s.search, "Make search find a and b.", 30), await s.start(s.billing, "Bill for x and y.", 30)];
    await night(h, 30, async () => !!(await h.owner.plans(runA.id)).card && !!(await h.owner.plans(runB.id)).card);
    for (const run of [runA, runB]) await h.owner.approvePlan((await h.owner.plans(run.id)).card!.plan);
    // The first worker to have a turn holds its task and is still at work when the other has its own turn.
    let atOnce: string[] = [];
    h.agents.faults.beforeCall = async ({ session, turn, made }) => {
      if (atOnce.length || turn !== 1 || made !== 2 || (session !== A.works && session !== B.works)) return;
      const other = session === A.works ? B.works : A.works;
      let held: string[] = [];
      h.agents.faults.beforeCall = async (at) => {
        if (at.session === other && at.made === 2) held = rows(h, "SELECT session FROM work_claims WHERE state = 'active'").map((c) => String(c.session));
      };
      await h.tick();
      await h.agents.run({ inside: true });
      atOnce = held;
    };
    await night(h, 180, async () => (await s.runs()).every((r) => r.state === "ended"));
    assert.deepEqual(new Set(atOnce), new Set([A.works, B.works]), "both held a task, each in the middle of its turn");
    const runs = await s.runs();
    for (const [run, keys, who] of [
      [runA, ["a", "b"], A.works],
      [runB, ["x", "y"], B.works],
    ] as const) {
      const now = runs.find((r) => r.id === run.id)!;
      assert.deepEqual(
        [now.state, now.reason, now.work.map((w) => [w.key, w.status, w.claim?.session])],
        ["ended", "completed", keys.map((k) => [k, "done", who])],
      );
    }
    assert.deepEqual(h.owner.runActions, ["start-run", "start-run", "approve-plan", "approve-plan"]);
    measured("At work at the same moment", atOnce);
  }));

test("Scenario 35: a run ends as its own objective is reached, and nothing of the project's other open work is begun, claimed or sent for", () =>
  rehearse(async (h) => {
    const team = await setUpTeam(h);
    h.owner.phase = "setup";
    const other = (id: string) => ({ id, title: `Unrelated ${id}`, objective: "Not for this run.", project: team.project, acceptance: ["Done"], evidence: [] });
    await h.owner.createTasks([other("ready"), { ...other("later"), dependencies: ["ready"] }]);
    h.owner.phase = "run";
    const unrelated = () => rows(h, "SELECT id, revision, body, updated_at FROM work_tasks WHERE id IN ('ready', 'later') ORDER BY id");
    const before = unrelated();
    const run = await h.owner.startRun(team.project, GOAL, team.leads);
    await h.settle();
    await h.owner.approvePlan((await h.owner.plans(run.id)).card!.plan);
    await night(h, 120, async () => (await shown(h, team)).run.state === "ended");
    const end = await finish(h, team.project);
    assert.deepEqual([end.run?.state, end.run?.reason], ["ended", "completed"], "what is left in the project doesn't hold the run open");
    assert.deepEqual(
      (await shown(h, team)).run.work.map((w) => [w.key, w.status]),
      [
        ["a", "done"],
        ["b", "done"],
        ["c", "done"],
      ],
    );
    // For two hours after that nobody is asked for anything.
    const [turns, messages] = [h.agents.trace.length, rows(h, "SELECT count(*) AS n FROM agent_messages")];
    await night(h, 120);
    assert.deepEqual([h.agents.trace.length, rows(h, "SELECT count(*) AS n FROM agent_messages")], [turns, messages]);
    assert.deepEqual(unrelated(), before, "not a field of them changed");
    for (const table of ["work_claims", "work_offers", "work_claim_requests", "team_run_tasks"])
      assert.deepEqual(rows(h, `SELECT 1 FROM ${table} WHERE task IN ('ready', 'later')`), [], table);
    assert.deepEqual(h.owner.runActions, ["start-run", "approve-plan"]);
    measured("What remains open in the project", ["ready", "later"]);
  }));

/** Does nothing in every other turn, from its first: it reads its tasks and ends, as a session that lost its thread does. */
const everyOther = (script: Script): Script => {
  let turns = 0;
  return (turn) => (turns++ % 2 ? script(turn) : onlooker(turn));
};

test("Scenario 36: every agent ends its turn with its work still to do, each time: with nobody at work, the engine asks the right one again within minutes, and the run finishes without the owner", () =>
  rehearse(async (h) => {
    const team = await setUpTeam(h, { worker: { sloppyFirst: [] } });
    h.agents.script(team.leader, everyOther(leader({ plan: (goal) => teamPlan(goal, team) })));
    h.agents.script(team.worker, everyOther(worker()));
    h.agents.script(team.reviewer, everyOther(reviewer()));
    const run = await h.owner.startRun(team.project, GOAL, team.leads);
    await night(h, 60, async () => !!(await h.owner.plans(run.id)).card);
    await h.owner.approvePlan((await h.owner.plans(run.id)).card!.plan);
    const from = h.now();
    await night(h, 240, async () => (await shown(h, team)).run.state === "ended");
    assert.deepEqual(problems(await finish(h, team.project)), []);
    // How long nobody was at work between two turns, from the engine's own records of them.
    const turns = rows(h, "SELECT session, started_at, ended_at FROM turn_records WHERE started_at >= ? ORDER BY started_at", from) as any[];
    const idle = turns.slice(1).map((t, i) => Number(t.started_at) - Number(turns[i].ended_at));
    const nothing = h.agents.trace.filter((t) => t.calls.length === 1).length;
    assert.ok(nothing >= 6, `${nothing} turns did nothing`);
    assert.ok(Math.max(...idle) <= 5 * MINUTE, `${Math.max(...idle) / MINUTE} minutes with nobody at work`);
    measured("Nobody at work, longest", { seconds: Math.round(Math.max(...idle) / 1000), turns: turns.length, turnsThatDidNothing: nothing });
  }));
