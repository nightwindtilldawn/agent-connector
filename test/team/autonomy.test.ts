// Team autonomy (docs/team-autonomy.md), rehearsed with test agents and a real engine: what the owner allowed a run
// beforehand is done without asking, inside its bounds, and nothing else is.
import "./homes.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import type { AutonomyAct } from "../../src/team-autonomy.ts";
import type { Script, ToolAnswer } from "./agents.ts";
import { deciders, SECOND, verdicts, VERDICTS, whenAsked } from "./checks.ts";
import { type Harness, rehearse, ROUTED, STEADY } from "./harness.ts";
import { leader, reviewer, worker } from "./scripts.ts";
import { approvePlan, finish, GOAL, problems, setUpTeam, shown, type Team, teamPlan } from "./team.ts";

const THIRD = "eeeeeeee-0000-4000-8000-000000000005";
const kinds = (acts: readonly AutonomyAct[]) => acts.map((a) => `${a.kind}${a.task ? `:${a.task.split("-").at(-1)}` : ""}`);
/** The run's history of one kind of change: who the history names for it, and what it says. */
const runEvents = (h: Harness, run: string, action: string) =>
  (
    h.parts.db.prepare("SELECT actor, detail FROM team_run_events WHERE run = ? AND action = ? ORDER BY seq").all(run, action) as Array<{
      actor: string;
      detail: string;
    }>
  ).map((e): Record<string, unknown> => ({ ...(JSON.parse(e.detail) as Record<string, unknown>), actor: e.actor }));

/** The goal with what the run may do without asking, then the plan the leader answers with, approved as shown. */
async function begin(h: Harness, team: Team, autonomy: Record<string, unknown>, turnLimit?: number) {
  const run = await h.owner.startRun(team.project, GOAL, team.leads, turnLimit, autonomy);
  await h.settle();
  const { card } = await h.owner.plans(run.id);
  assert.ok(card, "the leader's plan waits for the owner");
  await approvePlan(h, card);
  return run;
}

/** The owner approves the plan that waits, and the agents do what they can at once: no time passes by itself. */
async function approveNow(h: Harness, run: { id: string }) {
  const { card } = await h.owner.plans(run.id);
  assert.ok(card, "the leader's plan waits for the owner");
  await h.owner.approvePlan(card.plan);
  await h.settle({ idleAdvances: 0 });
}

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

/** Lets time pass in the engine, a minute at a time, with its timers run after each. */
async function wait(h: Harness, minutes: number) {
  for (let i = 0; i < minutes; i++) {
    h.advance(60_000);
    await h.settle({ idleAdvances: 0 });
  }
}

test("Team autonomy: the leader raises its run's turn limit within the owner's ceiling, with its reason on record", () =>
  rehearse(async (h) => {
    const team = await setUpTeam(h, { firstContactApproval: false });
    const reason = "The plan's tasks each need a worker's and a reviewer's turn still.";
    h.agents.script(team.leader, leader({ plan: (goal) => teamPlan(goal, team), budget: { keep: 5, add: 6, reason } }));
    const run = await begin(h, team, { minutes: 600, turnCeiling: 40, turnStep: 6 }, 6);
    const end = await finish(h, team.project);
    assert.deepEqual(problems(end), []);
    assert.deepEqual(verdicts(h), VERDICTS);
    assert.deepEqual(deciders(end), ["a:engine", "b:engine", "c:engine"]);

    const view = await h.owner.autonomy(run.id);
    assert.ok(view.acts.length >= 2, "more than one raise was needed");
    assert.deepEqual([...new Set(view.acts.map((a) => `${a.kind} by ${a.actor}: ${a.reason}`))], [`raise-limit by ${team.leader}: ${reason}`]);
    for (const act of view.acts) {
      const { from, to } = act.detail as { from: number; to: number };
      assert.ok(to > from && to - from <= 6 && to <= 40, `a raise from ${from} to ${to} is inside the owner's step and ceiling`);
    }
    assert.equal(end.run?.turnLimit, view.acts.at(-1)?.detail.to);
    // The run's own history names the engine for each, with the session whose call it was. Never the owner.
    const limits = runEvents(h, run.id, "limit");
    assert.equal(limits.length, view.acts.length);
    assert.deepEqual([...new Set(limits.map((e) => `${e.actor} ${e.by} policy ${e.policy}`))], [`engine ${team.leader} policy 1`]);
    // Once the run has ended the policy allows nothing more.
    assert.deepEqual([view.stands, view.why], [false, "run-ended"]);
  }));

test("Team autonomy: a raise is refused past the ceiling, past the step, for anybody but the leader, and once the owner withdrew the policy", () =>
  rehearse(async (h) => {
    const team = await setUpTeam(h, { firstContactApproval: false });
    // The run waits for the owner's word on its plan throughout: nothing else happens in it.
    const run = await h.owner.startRun(team.project, GOAL, team.leads, 30, { minutes: 60, turnCeiling: 40, turnStep: 5 });
    await h.settle();
    const answers: ToolAnswer["result"][] = [];
    const ask = async (session: string, args: Record<string, unknown>) => {
      h.agents.script(
        session,
        whenAsked(async (turn) => void answers.push((await turn.call("team_run", { run: run.id, designation: team.leads, ...args })).result)),
      );
      await h.owner.say(session, "Look at the run's turns.");
      await h.settle({ idleAdvances: 0 });
      return answers.at(-1);
    };
    const raise = (session: string, turnLimit: number) => ask(session, { action: "raise-limit", turnLimit, reason: "More work than planned." });
    const limit = async () => (await shown(h, team)).run.turnLimit;

    const status = await ask(team.leader, { action: "status" });
    assert.equal(status?.ok, true, JSON.stringify(status));
    assert.deepEqual([status.ok, status.turns.limit, status.turns.mayRaiseTo, status.allowance.turnCeiling], [true, 30, 35, 40]);
    assert.equal((await raise(team.leader, 36)).code, "over-ceiling", "more than the step at once");
    assert.equal((await raise(team.leader, 30)).code, "invalid", "not a raise");
    // A session whose identity is only named in its call isn't let as far as the question of who leads.
    assert.notEqual((await raise(team.worker, 32))?.ok, true);
    assert.equal((await raise(team.reviewer, 32)).code, "not-leading");
    assert.equal(await limit(), 30);
    assert.equal((await raise(team.leader, 35)).ok, true);
    assert.equal((await raise(team.leader, 40)).ok, true);
    assert.equal((await raise(team.leader, 41)).code, "over-ceiling", "past the ceiling");
    assert.equal(await limit(), 40);

    // The owner's own change of the limit is the owner's, as before. It doesn't move the ceiling.
    await h.owner.limitRun(run.id, 20);
    assert.equal((await raise(team.leader, 25)).ok, true);
    // Withdrawn: nothing is allowed any more, and with no policy anywhere the tool isn't offered at all.
    await h.owner.withdrawAutonomy(run.id, 1);
    const after = await raise(team.leader, 27);
    assert.notEqual(after?.ok, true);
    assert.equal(await limit(), 25);
    assert.deepEqual(kinds((await h.owner.autonomy(run.id)).acts), ["raise-limit", "raise-limit", "raise-limit"]);
    assert.deepEqual(
      runEvents(h, run.id, "limit").map((e) => e.actor),
      ["engine", "engine", "owner", "engine"],
    );
  }));

test("Team autonomy: with no policy the engine does nothing by itself, and the leader's tool isn't there", () =>
  rehearse(async (h) => {
    const team = await setUpTeam(h, { firstContactApproval: false });
    const spare = await another(h, team, ROUTED, SECOND, "Spare worker", worker());
    const run = await h.owner.startRun(team.project, GOAL, team.leads);
    await h.settle();
    h.agents.close(team.worker);
    await approveNow(h, run);
    await wait(h, 30);
    const { work } = await shown(h, team);
    assert.deepEqual([work("a").reservedFor, work("a").listed?.reason], [team.worker, "unassignable"]);
    assert.deepEqual(await h.owner.autonomy(run.id), { run: run.id, policy: null, stands: false, why: "none", actsUsed: 0, acts: [] });
    assert.equal(h.parts.tools.get("team_run"), undefined);
    assert.equal(Number((h.parts.db.prepare("SELECT count(*) AS n FROM work_claims WHERE session = ?").get(spare) as { n: number }).n), 0);
  }));

test("Team autonomy: a worker that is gone is replaced from the owner's list, and the run finishes without the owner", () =>
  rehearse(async (h) => {
    const team = await setUpTeam(h, { firstContactApproval: false });
    const spare = await another(h, team, ROUTED, SECOND, "Spare worker", worker({ sloppyFirst: ["b"] }));
    const outsider = await another(h, team, ROUTED, THIRD, "Not listed", worker());
    const run = await h.owner.startRun(team.project, GOAL, team.leads, undefined, { minutes: 600, workers: [team.reviewer, spare], graceMinutes: 2 });
    await h.settle();
    // The worker's client closes before the plan is approved: its offers can't be made.
    h.agents.close(team.worker);
    await approveNow(h, run);
    assert.deepEqual([(await shown(h, team)).work("a").listed?.reason, (await h.owner.autonomy(run.id)).acts.length], ["unassignable", 0]);
    await wait(h, 1);
    assert.equal((await h.owner.autonomy(run.id)).acts.length, 0, "not before the owner's grace period is over");
    await wait(h, 40);

    const end = await finish(h, team.project);
    assert.deepEqual(problems(end), []);
    assert.deepEqual(verdicts(h), VERDICTS);
    const view = await h.owner.autonomy(run.id);
    // The reviewer is first in the owner's list and is never named for a task it reviews. The session the owner didn't list is never named.
    assert.deepEqual(kinds(view.acts), ["replace-worker:a", "replace-worker:b", "replace-worker:c"]);
    assert.deepEqual([...new Set(view.acts.map((a) => `${a.actor} ${a.detail.from} -> ${a.detail.to}`))], [`engine ${team.worker} -> ${spare}`]);
    assert.ok(!end.completions.some((c) => c.holders.includes(outsider) || c.holders.includes(team.worker)));
    assert.deepEqual([...new Set(runEvents(h, run.id, "set-agent").map((e) => `${e.actor} policy ${e.policy}`))], ["engine policy 1"]);
    assert.equal(h.owner.runActions.filter((a) => a !== "start-run" && a !== "approve-plan").length, 0, "the owner did nothing after approving the plan");
  }));

test("Team autonomy: a live claim is never taken away, and a worker that comes back keeps its task", () =>
  rehearse(async (h) => {
    const team = await setUpTeam(h, { firstContactApproval: false });
    const spare = await another(h, team, ROUTED, SECOND, "Spare worker", worker());
    const run = await h.owner.startRun(team.project, GOAL, team.leads, undefined, { minutes: 600, workers: [spare], graceMinutes: 1 });
    await h.settle();
    // The worker takes task a and its client closes before it reports anything: the claim is its own while it lasts.
    h.agents.script(team.worker, async (turn) => {
      const view = (await turn.call("list_tasks")).result;
      for (const task of view.tasks) if (task.offer) await turn.call("claim_task", { task: task.id, offer: task.offer.id });
      h.agents.close(team.worker);
    });
    await approveNow(h, run);
    await wait(h, 5);
    const held = (await shown(h, team)).work("a");
    assert.deepEqual([held.claim?.state, held.reservedFor], ["active", team.worker]);
    assert.equal((await h.owner.autonomy(run.id)).acts.length, 0);
    // It comes back and does its work: nobody was named in its place.
    h.agents.script(team.worker, worker());
    h.agents.reopen(team.worker);
    await h.settle({ idleAdvances: 6 });
    const end = await finish(h, team.project);
    assert.deepEqual(problems(end), []);
    assert.equal((await h.owner.autonomy(run.id)).acts.length, 0);
  }));

test("Team autonomy: where the owner allowed it, the claim of a worker that is gone is ended and another session does the task", () =>
  rehearse(async (h) => {
    const team = await setUpTeam(h, { firstContactApproval: false });
    const spare = await another(h, team, ROUTED, SECOND, "Spare worker", worker({ sloppyFirst: ["b"] }));
    const run = await h.owner.startRun(team.project, GOAL, team.leads, undefined, { minutes: 600, workers: [spare], graceMinutes: 2, endGoneClaims: true });
    await h.settle();
    h.agents.script(team.worker, async (turn) => {
      const view = (await turn.call("list_tasks")).result;
      for (const task of view.tasks) if (task.offer) await turn.call("claim_task", { task: task.id, offer: task.offer.id });
      h.agents.close(team.worker);
    });
    await approveNow(h, run);
    assert.deepEqual([(await shown(h, team)).work("a").claim?.state, (await h.owner.autonomy(run.id)).acts.length], ["active", 0]);
    await wait(h, 60);
    const end = await finish(h, team.project);
    assert.deepEqual(problems(end), []);
    assert.deepEqual(verdicts(h), VERDICTS);
    const view = await h.owner.autonomy(run.id);
    assert.deepEqual(kinds(view.acts), ["end-claim:a", "replace-worker:a", "replace-worker:b", "replace-worker:c"]);
    // The history of the claim names the engine and why. The owner ended nothing.
    const ended = h.parts.db
      .prepare("SELECT json_extract(actor, '$.component') AS by, outcome, reason FROM work_events WHERE action = 'claim-end' AND outcome = 'revoked'")
      .all()
      .map((r) => ({ ...r }));
    assert.deepEqual(ended, [{ by: "team-autonomy", outcome: "revoked", reason: "worker-gone" }]);
    assert.equal(h.owner.runActions.filter((a) => a !== "start-run" && a !== "approve-plan").length, 0);
  }));

/** A team whose plan names no reviewer, with a second reviewer of another provider's agent. */
async function unreviewed(h: Harness, policy: Record<string, unknown>, before?: (team: Team) => void) {
  const team = await setUpTeam(h, {
    firstContactApproval: false,
    plan: (goal, sessions) => ({ ...teamPlan(goal, sessions), tasks: teamPlan(goal, sessions).tasks.map((t) => ({ ...t, reviewer: null })) }),
  });
  // The worker is the routed agent's. One reviewer is the same agent's as the worker, the other isn't.
  const same = await another(h, team, ROUTED, SECOND, "Same-provider reviewer", reviewer(), "reviewer");
  const run = await h.owner.startRun(team.project, GOAL, team.leads, undefined, { minutes: 600, graceMinutes: 1, ...policy });
  await h.settle();
  before?.(team);
  await approveNow(h, run);
  return { team, run, same };
}

test("Team autonomy: a proposal nobody is asked to review gets a reviewer the owner designated, another provider's first", () =>
  rehearse(async (h) => {
    const { team, run } = await unreviewed(h, { reviewers: "prefer-cross-provider" });
    await wait(h, 20);
    const end = await finish(h, team.project);
    assert.deepEqual(problems(end), []);
    const view = await h.owner.autonomy(run.id);
    assert.deepEqual(kinds(view.acts), ["appoint-reviewer:a", "appoint-reviewer:b", "appoint-reviewer:c"]);
    assert.deepEqual([...new Set(view.acts.map((a) => `${a.detail.to} cross ${a.detail.crossProvider}`))], [`${team.reviewer} cross true`]);
    assert.deepEqual([...new Set(end.completions.flatMap((c) => c.counting.map((v) => v.session)))], [team.reviewer]);
    assert.deepEqual([...new Set(runEvents(h, run.id, "set-reviewer").map((e) => `${e.actor} policy ${e.policy}`))], ["engine policy 1"]);
  }));

test("Team autonomy: with no reviewer of another provider, 'require' appoints nobody and 'prefer' takes the one there is", () =>
  rehearse(async (h) => {
    // The other provider's reviewer is gone before any work is proposed.
    const { team, run, same } = await unreviewed(h, { reviewers: "require-cross-provider" }, (t) => h.agents.close(t.reviewer));
    await wait(h, 10);
    assert.deepEqual([(await shown(h, team)).work("a").listed?.reason, (await h.owner.autonomy(run.id)).acts.length], ["no-reviewer", 0]);
    await h.owner.setAutonomy(run.id, 1, { minutes: 600, graceMinutes: 1, reviewers: "prefer-cross-provider" });
    await wait(h, 3);
    const [act] = (await h.owner.autonomy(run.id)).acts;
    assert.deepEqual([act.kind, act.revision, act.detail.to, act.detail.crossProvider], ["appoint-reviewer", 2, same, false]);
  }));

test("Team autonomy: a named reviewer that is gone is replaced, and what it found before stays on record", () =>
  rehearse(async (h) => {
    const team = await setUpTeam(h, { firstContactApproval: false });
    const second = await another(h, team, STEADY, SECOND, "Second reviewer", reviewer(), "reviewer");
    const run = await h.owner.startRun(team.project, GOAL, team.leads, undefined, { minutes: 600, graceMinutes: 1, reviewers: "any" });
    await h.settle();
    // The plan's reviewer reviews task a, sends task b back once, and is gone when b comes back to it.
    let sentBack = false;
    h.agents.script(team.reviewer, async (turn) => {
      await reviewer()(turn);
      if (verdicts(h).includes("b:changes-requested") && !sentBack) {
        sentBack = true;
        h.agents.close(team.reviewer);
      }
    });
    await approveNow(h, run);
    await wait(h, 30);
    const end = await finish(h, team.project);
    assert.deepEqual(problems(end), []);
    assert.deepEqual(verdicts(h), VERDICTS);
    const view = await h.owner.autonomy(run.id);
    assert.deepEqual(kinds(view.acts), ["replace-reviewer:b", "replace-reviewer:c"]);
    assert.deepEqual([...new Set(view.acts.map((a) => `${a.detail.from} -> ${a.detail.to}`))], [`${team.reviewer} -> ${second}`]);
    // The first reviewer's finding on b is still the record of why it was sent back, though its verdict completes nothing now.
    const found = h.parts.db.prepare("SELECT session, state FROM work_reviews WHERE task LIKE '%-b' ORDER BY verdict_at").all() as Array<{
      session: string;
      state: string;
    }>;
    assert.deepEqual(
      found.map((r) => `${r.session === second ? "second" : "first"}:${r.state}`),
      ["first:changes-requested", "second:approved"],
    );
  }));

test("Team autonomy: a run whose leader is gone goes to the owner's standby, with its plan, tasks and history as they were", () =>
  rehearse(async (h) => {
    const team = await setUpTeam(h, { firstContactApproval: false });
    const standby = await another(h, team, STEADY, SECOND, "Standby leader", leader({ plan: (goal) => teamPlan(goal, team) }));
    const run = await h.owner.startRun(team.project, GOAL, team.leads, undefined, { minutes: 600, graceMinutes: 1, standby: [standby] });
    await h.settle();
    h.agents.close(team.leader);
    await approveNow(h, run);
    await wait(h, 30);
    const end = await finish(h, team.project);
    assert.deepEqual(problems(end), []);
    assert.deepEqual(verdicts(h), VERDICTS);
    const view = await h.owner.autonomy(run.id);
    assert.deepEqual(kinds(view.acts), ["failover"]);
    assert.deepEqual([view.acts[0].detail.from, view.acts[0].detail.to], [team.leader, standby]);
    // The same run, the same approved plan and the same tasks: one plan was ever proposed, and one run was ever started.
    const counts = h.parts.db.prepare("SELECT (SELECT count(*) FROM team_runs) AS runs, (SELECT count(*) FROM team_plans) AS plans").get() as {
      runs: number;
      plans: number;
    };
    assert.deepEqual({ ...counts }, { runs: 1, plans: 1 });
    const led = (await shown(h, team)).run;
    assert.deepEqual([led.id, led.leaderSession], [run.id, standby]);
    const [handed] = runEvents(h, run.id, "set-leader").slice(-1);
    assert.deepEqual([handed.actor, handed.policy, handed.replaced], ["engine", 1, true]);
    // The earlier leader's designation ended, and the history names the engine for it.
    const ended = h.parts.db
      .prepare(
        "SELECT json_extract(actor, '$.kind') AS actor, json_extract(actor, '$.component') AS component FROM work_events WHERE action = 'designate' ORDER BY seq DESC LIMIT 1",
      )
      .get() as { actor: string; component: string };
    assert.deepEqual({ ...ended }, { actor: "engine", component: "team-autonomy" });
  }));
