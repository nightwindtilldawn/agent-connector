// Who leads when the leader is gone (docs/team-autonomy.md, "Who can lead" and "When the leader is gone"), rehearsed
// with test agents and a real engine: a run passes to another session only where the owner allowed it, only to one
// that can lead it, with everything of the run as it was, inside its workstream, and with one leader at every moment.
import "./homes.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import type { AutonomyAct } from "../../src/team-autonomy.ts";
import { bars } from "../../src/team-leadership.ts";
import type { Script, ToolAnswer } from "./agents.ts";
import { SECOND, whenAsked } from "./checks.ts";
import { type Harness, rehearse, STEADY } from "./harness.ts";
import { leader, worker } from "./scripts.ts";
import { chainIn, night, twoStreams } from "./streams.ts";
import { finish, GOAL, problems, setUpTeam, shown, sideBySide, TEAM_LEADER, type Team, type TeamSessions } from "./team.ts";

const THIRD = "eeeeeeee-0000-4000-8000-000000000005";
const kinds = (acts: readonly AutonomyAct[]) => acts.map((a) => a.kind);
const count = (h: Harness, sql: string, ...args: string[]) => Number((h.parts.db.prepare(sql).get(...args) as { n: number }).n);
/** How many designations lead in the project now: a run is led by one of them, or by nobody. */
const leading = (h: Harness, project: string) =>
  count(h, "SELECT count(*) AS n FROM work_designations WHERE project = ? AND state = 'live' AND role = ?", project, TEAM_LEADER);

async function another(h: Harness, agent: { id: string }, id: string, title: string, script: Script): Promise<string> {
  const key = h.agents.open(agent.id, id, { workspace: h.project, title, script });
  await h.tick();
  return key;
}

/** The owner approves the plan that waits, and the agents do what they can at once: no time passes by itself. */
async function approveNow(h: Harness, run: { id: string }) {
  const { card } = await h.owner.plans(run.id);
  assert.ok(card, "the leader's plan waits for the owner");
  await h.owner.approvePlan(card.plan);
  await h.settle({ idleAdvances: 0 });
}

/** Lets time pass in the engine, a minute at a time, with its timers run after each. */
async function wait(h: Harness, minutes: number) {
  for (let i = 0; i < minutes; i++) {
    h.advance(60_000);
    await h.settle({ idleAdvances: 0 });
  }
}

/**
 * The usual team with a second worker: one whose calls carry an identity the engine derives itself, as a leader's
 * must. The plan gives it task b, so it knows the run's work, and it leads as the test leader does once it is asked to.
 * The first worker's task waits on its tests for an hour, so the run is still going when it is looked at.
 */
async function staffed(h: Harness) {
  let second = "";
  const plan = (goal: string, s: Pick<TeamSessions, "worker" | "reviewer">) => sideBySide(goal, s.reviewer, { a: s.worker, b: second });
  const team = await setUpTeam(h, { firstContactApproval: false, plan, worker: { runsTests: { a: 60 } } });
  const [works, leads] = [worker(), leader({ plan: (goal) => plan(goal, team) })];
  second = await another(h, STEADY, SECOND, "Second worker", async (turn) => {
    await works(turn);
    await leads(turn);
  });
  return { team, second, plan: (goal: string) => plan(goal, team) };
}

/** The goal with what the run may do without asking, the leader's plan, and then the leader gone before the owner approves it. */
async function leaderGone(h: Harness, team: Team, autonomy: Record<string, unknown>, turnLimit?: number) {
  const run = await h.owner.startRun(team.project, GOAL, team.leads, turnLimit, { minutes: 600, ...autonomy });
  await h.settle();
  h.agents.close(team.leader);
  await approveNow(h, run);
  return run;
}

/** A wait of this reason held for a session that is gone, put before the engine's own: something of the run's lead waits for it. */
function waitsFor(h: Harness, session: string) {
  const autonomy = h.parts.teamAutonomy as unknown as { deps: { wakes: { list(filter: unknown): Array<Record<string, unknown>> } } };
  const real = autonomy.deps.wakes;
  const held = { recipient: session, state: "waiting", hold: "closed", causes: [{ reason: "task-blocked", task: "t" }] };
  autonomy.deps.wakes = { list: (filter) => [...real.list(filter).filter((w) => w.recipient !== session), { ...held, run: (filter as { run: string }).run }] };
}

test("Succession: unless the owner allows it, a run whose leader is gone passes to nobody, and what was withdrawn allows nothing", () =>
  rehearse(async (h) => {
    const { team } = await staffed(h);
    // Nobody is listed and nothing is said of who knows the work: the policy is the one every policy was before.
    const run = await leaderGone(h, team, { graceMinutes: 1 });
    await wait(h, 6);
    let view = await h.owner.autonomy(run.id);
    assert.deepEqual(
      [view.policy?.succession, kinds(view.acts), view.handoff, (await shown(h, team)).run.leaderSession],
      ["listed", [], undefined, team.leader],
    );
    // The owner allows it, and withdraws it while the grace time still runs.
    await h.owner.setAutonomy(run.id, 1, { minutes: 600, graceMinutes: 3, succession: "familiar" });
    await wait(h, 1);
    view = await h.owner.autonomy(run.id);
    assert.deepEqual([view.policy?.succession, view.handoff?.state, view.handoff?.leader], ["familiar", "grace", team.leader]);
    await h.owner.withdrawAutonomy(run.id, 2);
    await wait(h, 6);
    view = await h.owner.autonomy(run.id);
    assert.deepEqual([view.why, kinds(view.acts), view.handoff, (await shown(h, team)).run.leaderSession], ["withdrawn", [], undefined, team.leader]);
    assert.equal(leading(h, team.project), 1);
    // The word for handing a workstream's run on is for such a run alone: for the whole project's it is refused, and
    // the view offers nothing to allow it for.
    const word = { action: "set", run: run.id, revision: 2, standing: false, minutes: 600, workstreamHandoff: { role: TEAM_LEADER, endOpen: true } };
    assert.equal((await h.workbench("POST", "/api/v1/working-state/autonomy", word)).status, 400);
    view = await h.owner.autonomy(run.id);
    assert.deepEqual([view.scoped, view.policy?.workstreamHandoff, view.policy?.revision], [undefined, null, 2]);
  }));

test("Succession: where the owner allows it, the run passes to a session that knows its work and can lead it, with its plan, tasks, turns and deadline as they were", () =>
  rehearse(async (h) => {
    const { team, second } = await staffed(h);
    const run = await leaderGone(h, team, { graceMinutes: 1, succession: "familiar" }, 80);
    const before = await h.owner.autonomy(run.id);
    const used = (await shown(h, team)).run.turnsUsed;
    const tasks = () =>
      h.parts.db
        .prepare("SELECT task, agent, reviewer FROM team_run_tasks WHERE run = ? ORDER BY position")
        .all(run.id)
        .map((r) => ({ ...r }));
    const planned = tasks();
    // Who knows the work, from the run's own records: its two workers. Its reviewer is in no place, and never leads it.
    const known = h.parts.teamLeadership.familiar(run.id);
    assert.deepEqual([...known].sort(), [team.worker, second].sort());
    for (let i = 0; i < 10 && !(await h.owner.autonomy(run.id)).acts.length; i++) await wait(h, 1);
    const view = await h.owner.autonomy(run.id);
    assert.deepEqual(kinds(view.acts), ["failover"]);
    const { from, to, chosen, toDesignation } = view.acts[0].detail;
    // The first worker's calls are identified only by what they say, so it couldn't lead: the one that can was named.
    assert.deepEqual([from, to, chosen], [team.leader, second, "familiar"]);
    assert.equal(view.handoff, undefined);
    // The same run, plan and tasks, the same limit on its turns, and the same end and count for what is allowed.
    const now = (await shown(h, team)).run;
    assert.deepEqual([now.id, now.leaderSession, now.turnLimit], [run.id, second, 80]);
    assert.deepEqual(tasks(), planned);
    assert.deepEqual([count(h, "SELECT count(*) AS n FROM team_runs"), count(h, "SELECT count(*) AS n FROM team_plans"), leading(h, team.project)], [1, 1, 1]);
    assert.deepEqual([view.policy?.revision, view.policy?.until, view.actsUsed], [1, before.policy?.until, 1]);
    // The turns the run had used are still used: the count goes on from where it was, under the same limit.
    assert.ok(used > 0 && now.turnsUsed >= used && now.turnsUsed < 80, `${used} turns before, ${now.turnsUsed} after`);
    // Its designation is for this run, and the history names the engine for it.
    assert.deepEqual({ ...h.parts.db.prepare("SELECT designation, run FROM team_autonomy_standbys").get() }, { designation: toDesignation, run: run.id });
    // The leader it had is now the first that knows the run, should it pass on again.
    assert.equal(h.parts.teamLeadership.familiar(run.id)[0], team.leader);
    await wait(h, 90);
    const end = await finish(h, team.project);
    assert.deepEqual(problems(end), []);
    assert.deepEqual(end.tasks.map((t) => `${t.id.split("-").at(-1)}:${t.status}`).sort(), ["a:done", "b:done"]);
    assert.equal(end.run?.state, "ended");
  }));

test("Succession: the owner's standbys come first, in the owner's order, and one that can't lead is passed over", () =>
  rehearse(async (h) => {
    const { team, second, plan } = await staffed(h);
    const spare = await another(h, STEADY, THIRD, "Standby leader", leader({ plan }));
    // The run's reviewer is listed first: it judges the run's work, so it isn't given the run. The next listed is,
    // before the worker that knows the work.
    const run = await leaderGone(h, team, { graceMinutes: 1, standby: [team.reviewer, spare], succession: "familiar" });
    // Before anything is handed on, the owner can read whom it would pass to, in the order they are tried, with what
    // each lacks, and that its leader is gone.
    const before = await h.owner.autonomy(run.id);
    assert.deepEqual([before.leads?.session, before.leads?.presence], [team.leader, "gone"]);
    assert.deepEqual(
      before.succession?.order.map((c) => [c.session, c.listed, c.presence, c.lacks.map((l) => l.id)]),
      [
        [team.reviewer, true, "here", ["apart"]],
        [spare, true, "here", []],
        [second, false, "here", []],
        [team.worker, false, "here", ["identity"]],
      ],
    );
    for (let i = 0; i < 10 && !(await h.owner.autonomy(run.id)).acts.length; i++) await wait(h, 1);
    const view = await h.owner.autonomy(run.id);
    assert.deepEqual(
      view.acts.map((a) => [a.kind, a.detail.to, a.detail.chosen]),
      [["failover", spare, "listed"]],
    );
    assert.notEqual(second, spare);
    assert.deepEqual([(await shown(h, team)).run.leaderSession, leading(h, team.project)], [spare, 1]);
    assert.equal(count(h, "SELECT count(*) AS n FROM work_designations WHERE session = ? AND role = ?", team.reviewer, TEAM_LEADER), 0);
  }));

test("Succession: with nobody who can lead, the run keeps its one leader and says that its handoff waits, also after a restart, and no session is created", () =>
  rehearse(async (h) => {
    // The usual team: its worker's calls are identified only by what they say, and its reviewer judges the run's work.
    const team = await setUpTeam(h, { firstContactApproval: false, worker: { runsTests: { a: 60 } } });
    const sessions = () => count(h, "SELECT count(*) AS n FROM sessions");
    const run = await leaderGone(h, team, { graceMinutes: 3, standby: [team.reviewer], succession: "familiar" });
    const opened = sessions();
    const waits = async () => {
      const { handoff, acts } = await h.owner.autonomy(run.id);
      // The list of runs has the one word for it, so a page can tell a run that recovers from one whose leader is just closed.
      assert.equal((await shown(h, team)).run.handoff, handoff?.state);
      return {
        acts: kinds(acts),
        leader: (await shown(h, team)).run.leaderSession,
        leading: leading(h, team.project),
        state: handoff?.state,
        passedOver: handoff?.passedOver.map((p) => [p.session, p.listed, p.lacks.map((l) => l.id)]),
        fresh: handoff?.fresh,
      };
    };
    const held = { acts: [], leader: team.leader, leading: 1 };
    await wait(h, 1);
    assert.deepEqual(await waits(), { ...held, state: "grace", passedOver: [], fresh: "not-authorized" });
    await wait(h, 5);
    const nobody = {
      ...held,
      state: "no-successor",
      passedOver: [
        [team.reviewer, true, ["apart"]],
        [team.worker, false, ["identity"]],
      ],
      fresh: "not-authorized",
    };
    assert.deepEqual(await waits(), nobody);
    assert.equal((await h.owner.autonomy(run.id)).handoff?.passedOver[0].lacks[0].says, "It reviews this run's work.");
    // The engine stops and starts again: the grace time is counted afresh, and it comes to the same. The worker shares
    // nothing with the engine that names its session but its calls, and the new engine has seen none: so whether its
    // client has the tools can't be told now either, and it is passed over for that too.
    await h.stop();
    await h.start();
    await wait(h, 1);
    assert.equal((await waits()).state, "grace");
    await wait(h, 5);
    assert.deepEqual(await waits(), { ...nobody, passedOver: [nobody.passedOver[0], [team.worker, false, ["tools", "identity"]]] });
    assert.equal(sessions(), opened, "no session was created to lead");
    assert.equal(count(h, "SELECT count(*) AS n FROM team_autonomy_standbys"), 0);
    // The leader is there again: it keeps its run, and nothing waits.
    h.agents.reopen(team.leader);
    // Said at once, and not only after the next pass has looked: the pass before it still found that leader gone.
    const back = await h.owner.autonomy(run.id);
    assert.deepEqual([back.leads?.session, back.leads?.presence, back.handoff], [team.leader, "here", undefined]);
    await wait(h, 2);
    assert.deepEqual(await waits(), { ...held, state: undefined, passedOver: undefined, fresh: undefined });
  }));

test("Succession: one leader at every moment: two passes at once, the earlier leader's return and a restart make one handoff, and the run goes back only by another", () =>
  rehearse(async (h) => {
    const { team, second, plan } = await staffed(h);
    const run = await leaderGone(h, team, { graceMinutes: 1, succession: "familiar" });
    const acts = async () => (await h.owner.autonomy(run.id)).acts;
    // Two passes at the same moment, each time a minute has passed, until the run has been handed on.
    for (let i = 0; i < 8 && !(await acts()).length; i++) {
      h.advance(60_000);
      await Promise.all([h.parts.teamAutonomy.pass(), h.parts.teamAutonomy.pass()]);
    }
    assert.deepEqual([kinds(await acts()), (await shown(h, team)).run.leaderSession, leading(h, team.project)], [["failover"], second, 1]);
    // The earlier leader is there again. It leads nothing: what it tries under the designation it had is refused.
    const tried: Array<ToolAnswer["result"]> = [];
    h.agents.script(
      team.leader,
      whenAsked(async (turn) => {
        tried.push((await turn.call("team_run", { run: run.id, designation: team.leads, action: "status" })).result);
        tried.push((await turn.call("propose_plan", { run: run.id, designation: team.leads, plan: plan(GOAL) })).result);
      }),
    );
    h.agents.reopen(team.leader);
    await h.owner.say(team.leader, "Go on with the run.");
    await h.settle({ idleAdvances: 0 });
    assert.equal(tried.length, 2);
    for (const answer of tried) assert.notEqual(answer?.ok, true, JSON.stringify(answer));
    await wait(h, 3);
    assert.deepEqual([kinds(await acts()), (await shown(h, team)).run.leaderSession, leading(h, team.project)], [["failover"], second, 1]);
    // The engine stops and starts again: the run is led as it was, by one session.
    await h.stop();
    await h.start();
    await wait(h, 3);
    assert.deepEqual([kinds(await acts()), (await shown(h, team)).run.leaderSession, leading(h, team.project)], [["failover"], second, 1]);
    assert.equal(count(h, "SELECT count(*) AS n FROM team_plans"), 1);
    // Now the successor is gone while something of the run's lead waits for it: the run goes back to the leader it
    // had, which knows it best, by a handoff of its own.
    h.agents.script(team.leader, leader({ plan }));
    h.agents.close(second);
    waitsFor(h, second);
    for (let i = 0; i < 8 && (await acts()).length < 2; i++) await wait(h, 1);
    const [, back] = await acts();
    assert.deepEqual([back?.kind, back?.detail.from, back?.detail.to, back?.detail.chosen], ["failover", second, team.leader, "familiar"]);
    assert.deepEqual([(await shown(h, team)).run.leaderSession, leading(h, team.project)], [team.leader, 1]);
    assert.deepEqual(
      h.parts.db
        .prepare("SELECT d.session, d.state FROM team_autonomy_standbys s JOIN work_designations d ON d.id = s.designation ORDER BY s.made_at")
        .all()
        .map((r) => ({ ...r })),
      [
        { session: second, state: "ended" },
        { session: team.leader, state: "live" },
      ],
    );
  }));

test("Succession: a successor that stops meeting a requirement while it is being named isn't given the run, and the next one is", () =>
  rehearse(async (h) => {
    const { team, second, plan } = await staffed(h);
    const spare = await another(h, STEADY, THIRD, "Standby leader", leader({ plan }));
    const run = await h.owner.startRun(team.project, GOAL, team.leads, undefined, { minutes: 600, graceMinutes: 1, standby: [spare], succession: "familiar" });
    await h.settle();
    h.agents.close(team.leader);
    // The designation's own lookup of the standby is the last thing before it writes. The owner revokes the standby's
    // access right then: everything read of it before said it could lead.
    const claims = h.parts.workClaims as unknown as {
      deps: { sessionNow: (principal: { agent: string; sessionId: string }, integration: string) => Promise<unknown> };
    };
    const real = claims.deps.sessionNow;
    let looked = 0;
    claims.deps.sessionNow = async (principal, integration) => {
      const answer = await real(principal, integration);
      if (`${principal.agent}:${principal.sessionId}` === spare && !looked++) h.parts.access.revoke({ kind: "session", agent: STEADY.id, sessionId: THIRD });
      return answer;
    };
    await approveNow(h, run);
    for (let i = 0; i < 10 && !(await h.owner.autonomy(run.id)).acts.length; i++) await wait(h, 1);
    assert.equal(looked, 1, "the engine got as far as designating its standby, once");
    const view = await h.owner.autonomy(run.id);
    assert.deepEqual(
      view.acts.map((a) => [a.kind, a.detail.to, a.detail.chosen]),
      [["failover", second, "familiar"]],
    );
    assert.equal(count(h, "SELECT count(*) AS n FROM work_designations WHERE session = ?", spare), 0, "nothing was written for the standby");
    assert.deepEqual([(await shown(h, team)).run.leaderSession, leading(h, team.project)], [second, 1]);
  }));

test("Succession: a session the owner didn't list that stops knowing the run's work while it is being named isn't given the run", () =>
  rehearse(async (h) => {
    const { team, second } = await staffed(h);
    // Named as a task's worker in the plan, which is all that connects it with the run: it never claims the task.
    h.agents.script(second, async (turn) => {
      await turn.call("list_tasks");
    });
    const run = await leaderGone(h, team, { graceMinutes: 1, succession: "familiar" });
    const { task } = h.parts.db.prepare("SELECT task FROM team_run_tasks WHERE run = ? AND agent = ?").get(run.id, second) as { task: string };
    const knows = () => h.parts.teamLeadership.familiar(run.id).includes(second);
    assert.equal(knows(), true);
    // The designation's own lookup of it is under way when the owner takes the task from it.
    const claims = h.parts.workClaims as unknown as {
      deps: { sessionNow: (principal: { agent: string; sessionId: string }, integration: string) => Promise<unknown> };
    };
    const real = claims.deps.sessionNow;
    let looked = 0;
    claims.deps.sessionNow = async (principal, integration) => {
      const answer = await real(principal, integration);
      if (`${principal.agent}:${principal.sessionId}` === second && !looked++)
        assert.equal((await h.workbench("POST", "/api/v1/working-state/runs", { action: "set-agent", task, agent: null })).status, 200);
      return answer;
    };
    for (let i = 0; i < 10 && !looked; i++) await wait(h, 1);
    assert.equal(looked, 1, "the engine got as far as designating it, once");
    await wait(h, 3);
    assert.equal(knows(), false);
    const view = await h.owner.autonomy(run.id);
    // The first worker still knows the work, and can't lead for its identity. The other isn't considered any more.
    assert.deepEqual(
      [view.acts, view.handoff?.state, view.handoff?.passedOver.map((p) => [p.session, p.lacks.map((l) => l.id)])],
      [[], "no-successor", [[team.worker, ["identity"]]]],
      "the next pass finds nobody to name",
    );
    assert.equal(count(h, "SELECT count(*) AS n FROM work_designations WHERE session = ?", second), 0, "nothing was written for it");
    assert.deepEqual([(await shown(h, team)).run.leaderSession, leading(h, team.project)], [team.leader, 1]);
  }));

test("Succession: a workstream's run passes within its workstream, and nobody from another run or who judges its work is taken for it", () =>
  rehearse(async (h) => {
    const s = await twoStreams(h);
    const inSearch = () => chainIn(s.search, ["a", "b"], s.workA, s.seesA);
    const spare = await another(h, STEADY, SECOND, "Spare leader", leader({ plan: inSearch }));
    h.agents.script(s.leadA, leader({ plan: inSearch }));
    // Search's first task waits on its tests for an hour, so its run is still going when it is looked at.
    h.agents.script(s.workA, worker({ runsTests: { a: 60 } }));
    h.agents.script(s.leadB, leader({ plan: () => chainIn(s.billing, ["x", "y"], s.workB, s.seesB) }));
    // Listed for Search: Billing's leader, Search's own reviewer, and a session with no part anywhere. And the owner's
    // word that this workstream's run may be handed on, for the role its leader holds, with what is open under it.
    const runA = await s.start(s.search, "Make search find a and b.", 30, {
      minutes: 600,
      graceMinutes: 1,
      standby: [s.leadB, s.seesA, spare],
      workstreamHandoff: { role: TEAM_LEADER, endOpen: true },
    });
    const runB = await s.start(s.billing, "Bill for x and y.", 30);
    await h.settle();
    h.agents.close(s.leadA);
    for (const run of [runA, runB]) {
      const { card } = await h.owner.plans(run.id);
      assert.ok(card);
      await h.owner.approvePlan(card.plan);
    }
    // The owner pauses Billing, so its run is still open, with its leader, when Search's is handed on.
    await h.owner.act("pause-run", "POST", "/api/v1/working-state/runs", { action: "pause", run: runB.id });
    const target = { project: s.project, scope: s.search, run: runA.id };
    const lacks = async (session: string) =>
      (await h.parts.teamLeadership.eligibility(target, session)).requirements.filter((r) => r.state === "missing").map((r) => r.id);
    assert.deepEqual([await lacks(s.leadB), await lacks(s.seesA)], [["free"], ["apart"]]);
    await night(h, 30, async () => (await h.owner.autonomy(runA.id)).acts.length > 0);
    const view = await h.owner.autonomy(runA.id);
    assert.deepEqual(
      view.acts.map((a) => [a.kind, a.detail.from, a.detail.to, a.detail.chosen, a.detail.scope]),
      [["failover", s.leadA, spare, "listed", s.search]],
    );
    assert.deepEqual([await lacks(s.leadB), await lacks(s.seesA)], [["free"], ["apart"]]);
    // The successor leads Search, by a designation for Search and its run alone. Billing is led as it was.
    const made = h.parts.db.prepare("SELECT session, scope, state FROM work_designations WHERE id = ?").get(String(view.acts[0].detail.toDesignation));
    assert.deepEqual({ ...made }, { session: spare, scope: s.search, state: "live" });
    const runs = await s.runs();
    assert.deepEqual(
      [runA, runB].map((r) => runs.find((x) => x.id === r.id)?.leaderSession),
      [spare, s.leadB],
    );
    assert.equal(count(h, "SELECT count(*) AS n FROM work_designations WHERE session = ? AND state = 'live' AND scope <> ?", spare, s.search), 0);
    assert.deepEqual(kinds((await h.owner.autonomy(runB.id)).acts), []);
    // Search finishes under it. Its designation was for that run, and ends with it.
    await night(h, 90, async () => (await s.runs()).find((r) => r.id === runA.id)?.state === "ended");
    assert.equal((await s.runs()).find((r) => r.id === runA.id)?.state, "ended");
    assert.equal(count(h, "SELECT count(*) AS n FROM work_designations WHERE session = ? AND state = 'live'", spare), 0);
  }));

test("Succession: a workstream's run is handed on only on the owner's word for that run, which a standby list written before is not, and what is open under its leader ends only where the owner said so", () =>
  rehearse(async (h) => {
    const s = await twoStreams(h);
    const inSearch = () => chainIn(s.search, ["a", "b"], s.workA, s.seesA);
    const spare = await another(h, STEADY, SECOND, "Spare leader", leader({ plan: inSearch }));
    h.agents.script(s.workA, worker({ runsTests: { a: 60 } }));
    // Search has a task of its own beside the run, and the project lets a leader offer tasks. Search's leader offers
    // it under its role for Search: an offer that waits for the owner, and would end with that role.
    h.owner.phase = "setup";
    await h.owner.settings(s.project, { offers: "designated" });
    const extra = {
      id: "tidy-index",
      title: "Tidy the index",
      objective: "Search's own, beside the run.",
      project: s.project,
      acceptance: ["Done"],
      evidence: [],
    };
    await h.owner.createTasks([extra]);
    const roles = (action: string, body: Record<string, unknown>) =>
      h.owner.act(action, "POST", "/api/v1/working-state/designations", { project: s.project, ...body });
    const given = await roles("preview-delegate", {
      action: "scope-preview",
      request: { kind: "delegate", project: s.project, scope: s.search, task: extra.id },
    });
    await roles("delegate", { action: "scope-apply", token: given.result.token });
    h.owner.phase = "run";
    const leading = leader({ plan: inSearch });
    let made: ToolAnswer["result"] | undefined;
    h.agents.script(s.leadA, async (turn) => {
      const view = (await turn.call("list_tasks")).result;
      const mine = (view.designations as Array<{ id: string; role: string }>).find((d) => d.role === TEAM_LEADER);
      const other = (view.tasks as Array<{ id: string; revision: number }>).find((t) => t.id === extra.id);
      if (mine && other && !made)
        made = (await turn.call("assign_task", { designation: mine.id, task: other.id, revision: other.revision, to: s.workA })).result;
      await leading(turn);
    });
    // What a policy said before there was a word for a workstream's run: a standby that could lead, and nothing more.
    // A ledger from before holds exactly this once it is upgraded (test/ledger-upgrade-succession.test.ts).
    const listed = { graceMinutes: 1, standby: [spare] };
    const run = await s.start(s.search, "Make search find a and b.", 30, { minutes: 600, ...listed });
    await h.settle();
    h.agents.close(s.leadA);
    await approveNow(h, run);
    assert.equal(made?.ok, true, JSON.stringify(made));
    const leads = (h.parts.db.prepare("SELECT leader FROM team_runs WHERE id = ?").get(run.id) as { leader: string }).leader;
    const open = () => count(h, "SELECT count(*) AS n FROM work_offers WHERE designation = ? AND state IN ('held', 'pending')", leads);
    const offered = open();
    assert.equal(offered, 1, "an offer is open under the leader's role for the workstream");
    assert.deepEqual(
      { ...h.parts.db.prepare("SELECT succession, scoped_handoff FROM team_autonomy WHERE run = ?").get(run.id) },
      { succession: "listed", scoped_handoff: null },
    );
    const stands = async () => {
      const view = await h.owner.autonomy(run.id);
      return {
        acts: kinds(view.acts),
        waits: view.handoff?.state,
        held: view.handoff?.held,
        leader: (await s.runs()).find((r) => r.id === run.id)?.leaderSession,
        open: open(),
      };
    };
    const asItWas = { acts: [], waits: undefined, held: undefined, leader: s.leadA, open: offered };
    // The standby could lead, the leader is gone and its plan's tasks wait: nothing happens, and nothing is said to wait.
    const could = await h.parts.teamLeadership.eligibility({ project: s.project, scope: s.search, run: run.id }, spare);
    assert.deepEqual(
      could.requirements.filter((r) => bars(r, true)),
      [],
    );
    await wait(h, 6);
    assert.deepEqual(await stands(), asItWas);

    // The owner reads what a handoff would give: the role its leader holds for Search. Their word names that role and
    // says what may end. For another role, or with that left unsaid, it is refused and nothing is written.
    const read = await h.owner.autonomy(run.id);
    assert.deepEqual([read.scoped?.workstream, read.scoped?.role, read.policy?.workstreamHandoff], [s.search, TEAM_LEADER, null]);
    const word = (workstreamHandoff: unknown) => ({ action: "set", run: run.id, revision: 1, standing: true, minutes: null, ...listed, workstreamHandoff });
    const path = "/api/v1/working-state/autonomy";
    assert.equal((await h.workbench("POST", path, word({ role: "reviewer", endOpen: true }))).status, 409);
    assert.equal((await h.workbench("POST", path, word({ role: TEAM_LEADER }))).status, 400);
    assert.equal((await h.workbench("POST", path, word(true))).status, 400);
    assert.equal((await h.owner.autonomy(run.id)).policy?.revision, 1);

    // Allowed, but not to end what is open under the leader: the run waits for the owner, and says why. Nobody is
    // considered, and the offer is as it was.
    await h.owner.setAutonomy(run.id, 1, { minutes: null, ...listed, workstreamHandoff: { role: TEAM_LEADER, endOpen: false } });
    assert.deepEqual((await h.owner.autonomy(run.id)).policy?.workstreamHandoff, { role: TEAM_LEADER, actions: read.scoped?.actions, endOpen: false });
    await wait(h, 4);
    assert.deepEqual(await stands(), { ...asItWas, waits: "no-successor", held: "open-work" });
    assert.deepEqual((await h.owner.autonomy(run.id)).handoff?.passedOver, []);

    // Allowed to end that too: the run passes to the standby, inside Search, and the offer ends with the leader's role.
    await h.owner.setAutonomy(run.id, 2, { minutes: null, ...listed, workstreamHandoff: { role: TEAM_LEADER, endOpen: true } });
    for (let i = 0; i < 8 && !(await h.owner.autonomy(run.id)).acts.length; i++) await wait(h, 1);
    const view = await h.owner.autonomy(run.id);
    assert.deepEqual(
      view.acts.map((a) => [a.kind, a.revision, a.detail.to, a.detail.scope]),
      [["failover", 3, spare, s.search]],
    );
    assert.deepEqual([(await stands()).leader, open()], [spare, 0]);
  }));

test("Succession: a run is handed to nobody whose client hasn't reported the tool list as it is now, a standby the owner listed included", () =>
  rehearse(async (h) => {
    const { team, second, plan } = await staffed(h);
    // The standby's session is open and its client reports nothing, as when it isn't connected. The worker that knows
    // the work keeps the list its client first took, from before the run and what it may do without asking were there.
    const spare = h.agents.open(STEADY.id, THIRD, { workspace: h.project, title: "Standby leader", script: leader({ plan }) });
    h.agents.reporting(spare, "nothing");
    h.agents.reporting(second, "first-list");
    await h.agents.heartbeat(true);
    await h.tick();
    assert.equal((await h.parts.teamLeadership.equipped({ project: team.project, scope: "", run: null }, second)).state, "met", "its list is current for now");
    const run = await leaderGone(h, team, { graceMinutes: 1, standby: [spare], succession: "familiar" });
    await wait(h, 4);
    const waits = async () => {
      const view = await h.owner.autonomy(run.id);
      const lacks = Object.fromEntries((view.handoff?.passedOver ?? []).map((p) => [p.session, p.lacks.map((l) => `${l.id}:${l.state}`).join(" ")]));
      return { acts: kinds(view.acts), state: view.handoff?.state, leader: (await shown(h, team)).run.leaderSession, lacks };
    };
    const held = await waits();
    assert.deepEqual([held.acts, held.state, held.leader], [[], "no-successor", team.leader]);
    assert.deepEqual([held.lacks[spare], held.lacks[second]], ["tools:unknown", "tools:unknown"]);
    const says = (await h.owner.autonomy(run.id)).handoff?.passedOver.find((p) => p.session === spare)?.lacks[0].says;
    assert.match(says ?? "", /hasn't reported the tool list as it is now/);
    // The owner's reading says the same of each, and the owner may still name either by their own hand.
    const target = { project: team.project, scope: "", run: run.id };
    for (const session of [spare, second]) {
      const tools = (await h.parts.teamLeadership.eligibility(target, session)).requirements.find((r) => r.id === "tools");
      assert.equal(tools?.state, "unknown", session);
    }
    // The standby's client is connected again and lists the tools: on evidence of that, the run passes to it.
    h.agents.reporting(spare, "current");
    for (let i = 0; i < 8 && !(await h.owner.autonomy(run.id)).acts.length; i++) await wait(h, 1);
    const view = await h.owner.autonomy(run.id);
    assert.deepEqual(
      view.acts.map((a) => [a.kind, a.detail.to, a.detail.chosen]),
      [["failover", spare, "listed"]],
    );
    assert.deepEqual([(await shown(h, team)).run.leaderSession, leading(h, team.project)], [spare, 1]);
  }));

test("Succession: a client's tool list is read once more as the last thing before a run is handed on, and one out of date by then leaves the next its turn", () =>
  rehearse(async (h) => {
    const { team, second, plan } = await staffed(h);
    const spare = await another(h, STEADY, THIRD, "Standby leader", leader({ plan }));
    const run = await leaderGone(h, team, { graceMinutes: 1, standby: [spare], succession: "familiar" });
    // The standby's list is current when the engine first reads it, and no longer when it reads it again just before
    // the write: as when the tools change while the standby is being looked up.
    const leadership = h.parts.teamLeadership;
    const real = leadership.equipped.bind(leadership);
    let read = 0;
    leadership.equipped = async (target, session, known) =>
      session === spare && read++ === 1
        ? { id: "tools", state: "unknown", says: "Its client hasn't reported the tool list as it is now." }
        : real(target, session, known);
    for (let i = 0; i < 10 && !(await h.owner.autonomy(run.id)).acts.length; i++) await wait(h, 1);
    assert.equal(read >= 2, true, "read with everything else, and once more before the write");
    const view = await h.owner.autonomy(run.id);
    assert.deepEqual(
      view.acts.map((a) => [a.kind, a.detail.to, a.detail.chosen]),
      [["failover", second, "familiar"]],
    );
    assert.equal(count(h, "SELECT count(*) AS n FROM work_designations WHERE session = ?", spare), 0, "nothing was written for the standby");
    assert.deepEqual([(await shown(h, team)).run.leaderSession, leading(h, team.project)], [second, 1]);
  }));

test("Succession: a client's tool list that goes out of date while the gone leader is asked for once more hands the run to nobody on it, and leaves the next its turn", () =>
  rehearse(async (h) => {
    const { team, second, plan } = await staffed(h);
    const spare = await another(h, STEADY, THIRD, "Standby leader", leader({ plan }));
    const run = await leaderGone(h, team, { graceMinutes: 1, standby: [spare], succession: "familiar" });
    const leadership = h.parts.teamLeadership;
    const target = { project: team.project, scope: "", run: run.id };
    const real = leadership.equipped.bind(leadership);
    const autonomy = h.parts.teamAutonomy as unknown as { deps: { presence(session: string): Promise<string> } };
    const presence = autonomy.deps.presence;
    // The standby reports just before the engine's last look at its list, so the list is current then by a hair: a
    // report counts for 90 seconds (src/messaging/readiness.ts). The leader is then asked for once more, and that
    // takes the hair.
    let read = 0;
    let last = false;
    const states: string[] = [];
    leadership.equipped = async (t, session, known) => {
      if (session !== spare || ++read !== 2) return real(t, session, known);
      await h.agents.heartbeat(true);
      h.advance(89_900);
      const now = await real(t, session, known);
      states.push(now.state);
      last = true;
      return now;
    };
    autonomy.deps.presence = async (session) => {
      const said = await presence(session);
      if (session === team.leader && last) {
        last = false;
        // Every other client goes on reporting: only the standby's list goes out of date.
        h.agents.reporting(spare, "nothing");
        h.advance(200);
        await h.agents.heartbeat(true);
        states.push((await real(target, spare)).state, (await real(target, second)).state);
      }
      return said;
    };
    for (let i = 0; i < 10 && !(await h.owner.autonomy(run.id)).acts.length; i++) await wait(h, 1);
    assert.deepEqual(states, ["met", "unknown", "met"], "the standby's is current at the last look and not at the write; the next one's is");
    const view = await h.owner.autonomy(run.id);
    assert.deepEqual(
      view.acts.map((a) => [a.kind, a.detail.to, a.detail.chosen]),
      [["failover", second, "familiar"]],
    );
    assert.equal(count(h, "SELECT count(*) AS n FROM work_designations WHERE session = ?", spare), 0, "nothing was written for the standby");
    assert.deepEqual([(await shown(h, team)).run.leaderSession, leading(h, team.project)], [second, 1]);
  }));

test("Succession: with nobody else to name, a tool list from before the tools changed is refused in the write itself, the run waits for the owner with the reason, and a new list hands it on", () =>
  rehearse(async (h) => {
    const { team, plan } = await staffed(h);
    // The standby's client keeps the list it first took, from before the run and what it may do without asking.
    const spare = h.agents.open(STEADY.id, THIRD, { workspace: h.project, title: "Standby leader", script: leader({ plan }) });
    h.agents.reporting(spare, "first-list");
    await h.agents.heartbeat(true);
    await h.tick();
    const run = await leaderGone(h, team, { graceMinutes: 1, standby: [spare] });
    // Every look at its list before the write said that it was current, as when the tools change just after.
    const leadership = h.parts.teamLeadership;
    const real = leadership.equipped.bind(leadership);
    leadership.equipped = async (t, session, known) => (session === spare ? { id: "tools", state: "met", says: "" } : real(t, session, known));
    await wait(h, 6);
    const held = await h.owner.autonomy(run.id);
    assert.deepEqual([held.acts, held.handoff?.state, (await shown(h, team)).run.leaderSession], [[], "no-successor", team.leader]);
    const lacks = held.handoff?.passedOver.find((p) => p.session === spare)?.lacks ?? [];
    assert.deepEqual(
      lacks.map((l) => [l.id, l.state]),
      [["tools", "unknown"]],
    );
    assert.match(lacks[0].says, /hasn't reported the tool list as it is now/);
    assert.equal(count(h, "SELECT count(*) AS n FROM work_designations WHERE session = ?", spare), 0);
    // Its client lists the tools again: the run passes to it.
    leadership.equipped = real;
    h.agents.reporting(spare, "current");
    for (let i = 0; i < 8 && !(await h.owner.autonomy(run.id)).acts.length; i++) await wait(h, 1);
    assert.deepEqual([(await shown(h, team)).run.leaderSession, leading(h, team.project)], [spare, 1]);
  }));

test("Succession: what a waiting handoff says is of the policy it was found under, so the owner who changed that policy is shown nothing of the one before, also by a pass that ends late", () =>
  rehearse(async (h) => {
    const { team, plan } = await staffed(h);
    const spare = await another(h, STEADY, THIRD, "Standby leader", leader({ plan }));
    h.agents.reporting(spare, "nothing");
    const run = await leaderGone(h, team, { graceMinutes: 1, standby: [spare] });
    await wait(h, 4);
    const before = await h.owner.autonomy(run.id);
    assert.deepEqual([before.policy?.revision, before.handoff?.state, before.handoff?.passedOver.map((p) => p.session)], [1, "no-successor", [spare]]);
    const set = (revision: number, standby: string[]) =>
      h.parts.teamAutonomy.owner({ action: "set", run: run.id, standing: true, minutes: null, graceMinutes: 1, revision, standby, succession: "listed" });
    // The owner takes the standby back: this policy hands the run to nobody, and nobody was passed over under it.
    const after = set(1, []);
    assert.deepEqual([after.policy?.revision, after.stands, after.handoff], [2, true, undefined]);
    assert.equal((await h.owner.autonomy(run.id)).handoff, undefined);
    // Listed again, and taken back while a pass is asking about it: what that pass comes to is of the policy before.
    set(2, [spare]);
    const autonomy = h.parts.teamAutonomy as unknown as { deps: { presence(session: string): Promise<string> } };
    const presence = autonomy.deps.presence;
    let changed = 0;
    autonomy.deps.presence = async (session) => {
      const said = await presence(session);
      if (session === spare && !changed++) set(3, []);
      return said;
    };
    await h.parts.teamAutonomy.pass();
    assert.equal(changed > 0, true, "the policy changed while the pass was asking");
    const late = await h.owner.autonomy(run.id);
    assert.deepEqual([late.policy?.revision, late.handoff, late.acts], [4, undefined, []]);
    // Under a policy that lists it once more, the next pass says what it finds.
    autonomy.deps.presence = presence;
    set(4, [spare]);
    await wait(h, 4);
    const now = await h.owner.autonomy(run.id);
    assert.deepEqual([now.policy?.revision, now.handoff?.state, now.handoff?.passedOver.map((p) => p.session)], [5, "no-successor", [spare]]);
  }));

test("Succession: what the page is told holds together when the leader returns or the owner withdraws while the standbys are being asked", () =>
  rehearse(async (h) => {
    const { team, second } = await staffed(h);
    const run = await leaderGone(h, team, { graceMinutes: 30, succession: "familiar" });
    for (let i = 0; i < 8 && !(await h.owner.autonomy(run.id)).handoff; i++) await wait(h, 1);
    const before = await h.owner.autonomy(run.id);
    assert.deepEqual([before.leads?.presence, before.handoff?.state], ["gone", "grace"]);
    assert.ok(before.succession?.order.some((c) => c.session === second));
    // Something happens while the first of them is asked, which takes time.
    const autonomy = h.parts.teamAutonomy as unknown as { considered(...args: unknown[]): Promise<unknown> };
    const real = autonomy.considered.bind(autonomy);
    const during = (what: () => unknown) => {
      autonomy.considered = async (...args) => {
        const answer = await real(...args);
        autonomy.considered = real;
        await what();
        return answer;
      };
    };
    during(() => h.agents.reopen(team.leader));
    const back = await h.owner.autonomy(run.id);
    assert.deepEqual([back.leads?.presence, back.handoff], ["here", undefined]);
    during(() => h.owner.withdrawAutonomy(run.id, 1));
    const after = await h.owner.autonomy(run.id);
    assert.deepEqual([after.why, after.policy?.revision, after.succession], ["withdrawn", 1, undefined], "nobody is next in line for a run nothing passes on");
  }));

test("Leadership: the owner reads whether a session could lead, what it lacks and who could instead, and naming a leader stays the owner's", () =>
  rehearse(async (h) => {
    const { team, second } = await staffed(h);
    const read = (query: string) => h.owner.read(`/api/v1/working-state/leadership?${query}`);
    const of = (view: any) => [view.asked?.eligible, view.asked?.requirements.filter((r: any) => r.state !== "met").map((r: any) => `${r.id}:${r.state}`)];
    const project = `project=${encodeURIComponent(team.project)}`;
    // Before any run: a session that hasn't called yet can't be told, which is no verdict on it. Its client is
    // connected and has reported the tools it holds, so that much is known of it.
    await h.agents.heartbeat(true);
    assert.deepEqual(of(await read(`${project}&session=${second}`)), [false, ["identity:unknown"]]);
    const run = await h.owner.startRun(team.project, GOAL, team.leads);
    await h.settle();
    await approveNow(h, run);
    await wait(h, 2);
    const worker = await read(`run=${run.id}&session=${team.worker}`);
    assert.deepEqual([worker.project, worker.scope, worker.run], [team.project, null, run.id]);
    assert.deepEqual(of(worker), [false, ["identity:missing"]]);
    // Who could instead: the second worker, which knows the work. Not the reviewer, and not the session that leads.
    assert.deepEqual(worker.alternatives, [{ session: second, title: "Second worker", familiar: true }]);
    assert.deepEqual(of(await read(`run=${run.id}&session=${team.reviewer}`)), [false, ["apart:missing"]]);
    assert.deepEqual(of(await read(`run=${run.id}&session=${second}`)), [true, []]);
    assert.equal((await h.workbench("GET", "/api/v1/working-state/leadership?run=no-such-run")).status, 404);
    assert.equal((await h.workbench("GET", "/api/v1/working-state/leadership")).status, 400);
    // The reading refuses nothing: the owner names the worker it said couldn't lead, and the engine does as the owner says.
    h.owner.phase = "setup";
    await h.owner.designate(team.project, team.worker, TEAM_LEADER);
    h.owner.phase = "run";
    assert.equal((await shown(h, team)).run.leaderSession, team.worker);
  }));
