// Team autonomy (docs/team-autonomy.md), rehearsed with test agents and a real engine: what the owner allowed a run
// beforehand is done without asking, inside its bounds, and nothing else is.
import "./homes.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { DESKTOP_ONLY_NAMED, DESKTOP_ONLY_SESSION } from "../../src/api-types.ts";
import type { AutonomyAct } from "../../src/team-autonomy.ts";
import { agentsLeftBehind, sessionInLedger } from "../../src/team-runs.ts";
import { askBefore } from "../../src/transaction.ts";
import type { Script, ToolAnswer } from "./agents.ts";
import { deciders, SECOND, verdicts, VERDICTS, whenAsked } from "./checks.ts";
import { browserPage, type Harness, rehearse, ROUTED, STEADY } from "./harness.ts";
import { leader, reviewer, type TurnsSeen, worker } from "./scripts.ts";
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

/**
 * The owner approves the plan that waits, and the agents do what they can at once: no time passes by itself. Answers
 * how many requests the page had made when the approval returned, before the engine did anything about it: every one
 * after that is one the engine waited for.
 */
async function approveNow(h: Harness, run: { id: string }): Promise<number> {
  const { card } = await h.owner.plans(run.id);
  assert.ok(card, "the leader's plan waits for the owner");
  await h.owner.approvePlan(card.plan);
  const asked = h.pageRequests.length;
  await h.settle({ idleAdvances: 0 });
  return asked;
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

test("Team autonomy: the run's turn limit is the owner's one ceiling: the leader reads what is left, finishes inside it, and nothing moves it", () =>
  rehearse(async (h) => {
    const team = await setUpTeam(h, { firstContactApproval: false });
    const seen: TurnsSeen[] = [];
    h.agents.script(team.leader, leader({ plan: (goal) => teamPlan(goal, team), turns: (turns) => seen.push(turns) }));
    const run = await begin(h, team, { minutes: 600, reviewers: "any" }, 60);
    const end = await finish(h, team.project);
    assert.deepEqual(problems(end), []);
    assert.deepEqual(verdicts(h), VERDICTS);
    assert.deepEqual(deciders(end), ["a:engine", "b:engine", "c:engine"]);

    // The leader was told the limit and what was left of it each time it looked, and the count only went one way.
    assert.ok(seen.length >= 2, "the leader looked more than once");
    for (const turns of seen) assert.deepEqual([turns.limit, turns.left], [60, 60 - turns.used]);
    assert.deepEqual(
      seen.map((t) => t.used),
      [...seen.map((t) => t.used)].sort((a, b) => a - b),
    );
    // It finished early: the limit is the most the run may use, never a number to reach. Nobody moved it.
    assert.ok((end.run?.turnsUsed ?? 60) < 60, `${end.run?.turnsUsed} of 60 turns were used`);
    assert.equal(end.run?.turnLimit, 60);
    assert.deepEqual(runEvents(h, run.id, "limit"), []);
    const view = await h.owner.autonomy(run.id);
    // Once the run has ended the policy allows nothing more.
    assert.deepEqual([view.stands, view.why], [false, "run-ended"]);
  }));

test("Team autonomy: the leader's tool reads and changes nothing: no raise for anybody, and the owner's own change of the limit is what it reads next", () =>
  rehearse(async (h) => {
    const team = await setUpTeam(h, { firstContactApproval: false });
    // The run waits for the owner's word on its plan throughout: nothing else happens in it.
    const run = await h.owner.startRun(team.project, GOAL, team.leads, 30, { minutes: 60, reviewers: "any" });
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
    const limit = async () => (await shown(h, team)).run.turnLimit;

    const status = await ask(team.leader, { action: "status" });
    assert.equal(status?.ok, true, JSON.stringify(status));
    assert.deepEqual([status.turns.limit, status.turns.left, status.turns.limit - status.turns.used], [30, status.turns.left, status.turns.left]);
    assert.deepEqual(Object.keys(status.turns).sort(), ["left", "limit", "used"], "nothing says a raise is to be had");
    assert.deepEqual(
      [status.allowance.revision, status.allowance.appointsReviewers, status.allowance.replacesWorkers, status.allowance.failover],
      [1, true, false, false],
    );
    // Asking for more is no call the tool has, in any words, for the leader or anybody else.
    for (const tried of [
      { action: "raise-limit", turnLimit: 40, reason: "More work than planned.", request: "r-1" },
      { action: "status", turnLimit: 40 },
      { action: "set-limit", turnLimit: 40 },
    ])
      assert.deepEqual([(await ask(team.leader, tried))?.ok, (await ask(team.leader, tried))?.code], [false, "invalid"], JSON.stringify(tried));
    // A session whose identity is only named in its call isn't let as far as the question of who leads.
    assert.notEqual((await ask(team.worker, { action: "status" }))?.ok, true);
    assert.equal((await ask(team.reviewer, { action: "status" })).code, "not-leading");
    assert.equal(await limit(), 30);

    // The owner's own change of the limit is the owner's, as before, and the leader reads it the next time it looks.
    await h.owner.limitRun(run.id, 45);
    const raised = await ask(team.leader, { action: "status" });
    assert.deepEqual([raised.turns.limit, raised.turns.left], [45, 45 - raised.turns.used]);
    await h.owner.limitRun(run.id, raised.turns.used);
    assert.deepEqual((await ask(team.leader, { action: "status" })).turns.left, 0);
    // Withdrawn: with no policy anywhere the tool isn't offered at all.
    await h.owner.withdrawAutonomy(run.id, 1);
    assert.notEqual((await ask(team.leader, { action: "status" }))?.ok, true);
    assert.equal(h.parts.tools.get("team_run"), undefined);
    assert.deepEqual((await h.owner.autonomy(run.id)).acts, [], "reading is no act");
    assert.deepEqual(
      runEvents(h, run.id, "limit").map((e) => e.actor),
      ["owner", "owner"],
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
    const { work, run: listed } = await shown(h, team);
    assert.deepEqual([work("a").reservedFor, work("a").listed?.reason], [team.worker, "unassignable"]);
    // It says who leads and that this session is there, and names nobody the run would pass to.
    const { leads, ...rest } = await h.owner.autonomy(run.id);
    assert.deepEqual(rest, { run: run.id, policy: null, stands: false, why: "none", actsUsed: 0, acts: [] });
    assert.deepEqual([leads?.session, leads?.presence], [team.leader, "here"]);
    assert.equal(listed.autonomy, null, "the list of runs says that nothing was ever allowed");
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
    // The list of runs says how it stands in the policy's own numbers, and names no session.
    const { policy } = await h.owner.autonomy(run.id);
    assert.deepEqual((await shown(h, team)).run.autonomy, { why: null, revision: 1, until: policy?.until, actsUsed: 0, actsMax: policy?.actsMax });
    await wait(h, 1);
    assert.equal((await h.owner.autonomy(run.id)).acts.length, 0, "not before the owner's grace period is over");
    await wait(h, 40);

    const end = await finish(h, team.project);
    assert.deepEqual(problems(end), []);
    assert.deepEqual(verdicts(h), VERDICTS);
    const view = await h.owner.autonomy(run.id);
    // The reviewer is first in the owner's list and is never named for a task it reviews. The session the owner didn't list is never named.
    assert.deepEqual(kinds(view.acts), ["replace-worker:a", "replace-worker:b", "replace-worker:c"]);
    assert.deepEqual([...new Set(view.acts.map((a) => `${a.detail.from} -> ${a.detail.to}`))], [`${team.worker} -> ${spare}`]);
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
    // It had its grace time before its claim was ended, and isn't waited for once more. Seen in a run of real sessions:
    // meanwhile the leader asked the coordinator for another worker, and the coordinator the owner.
    const [ended, given] = view.acts.map((a) => a.at);
    assert.ok(given! - ended! < 2 * 60_000, `${(given! - ended!) / 1000} seconds later`);
    // The history of the claim names the engine and why. The owner ended nothing.
    const revoked = h.parts.db
      .prepare("SELECT json_extract(actor, '$.component') AS by, outcome, reason FROM work_events WHERE action = 'claim-end' AND outcome = 'revoked'")
      .all()
      .map((r) => ({ ...r }));
    assert.deepEqual(revoked, [{ by: "team-autonomy", outcome: "revoked", reason: "worker-gone" }]);
    assert.equal(h.owner.runActions.filter((a) => a !== "start-run" && a !== "approve-plan").length, 0);
  }));

// Found by the fourth independent review: the claim the engine had ended once stood for a grace time that a later absence never had.
test("Team autonomy: a worker that was seen again after its claim was ended has a whole grace time when it goes once more", () =>
  rehearse(async (h) => {
    const team = await setUpTeam(h, { firstContactApproval: false });
    const spare = await another(h, team, ROUTED, SECOND, "Spare worker", worker());
    const run = await h.owner.startRun(team.project, GOAL, team.leads, undefined, { minutes: 600, workers: [spare], graceMinutes: 3, endGoneClaims: true });
    await h.settle();
    h.agents.script(team.worker, async (turn) => {
      const view = (await turn.call("list_tasks")).result;
      for (const task of view.tasks) if (task.offer && task.id.endsWith("-a")) await turn.call("claim_task", { task: task.id, offer: task.offer.id });
      h.agents.close(team.worker);
    });
    // Nobody can take its place for now.
    h.agents.close(spare);
    await approveNow(h, run);
    const acts = async () => kinds((await h.owner.autonomy(run.id)).acts).filter((k) => k.endsWith(":a"));
    for (let i = 0; i < 20 && !(await acts()).length; i++) await wait(h, 1);
    assert.deepEqual(await acts(), ["end-claim:a"]);
    await wait(h, 6);
    // It is there again for a moment, takes up nothing, and goes. Now somebody could take its place.
    h.agents.script(team.worker, async () => {});
    h.agents.reopen(team.worker);
    await wait(h, 1);
    h.agents.close(team.worker);
    h.agents.reopen(spare);
    await wait(h, 2);
    assert.deepEqual(await acts(), ["end-claim:a"], "not before it was gone for the whole time again");
    await wait(h, 4);
    assert.deepEqual(await acts(), ["end-claim:a", "replace-worker:a"]);
  }));

test("Team autonomy: a worker that started its tests and went keeps its claim while they run, and loses it only once they were due", () =>
  rehearse(async (h) => {
    const team = await setUpTeam(h, { firstContactApproval: false });
    const spare = await another(h, team, ROUTED, SECOND, "Spare worker", worker());
    const run = await h.owner.startRun(team.project, GOAL, team.leads, undefined, { minutes: 600, workers: [spare], graceMinutes: 2, endGoneClaims: true });
    await h.settle();
    // Accepts task a, reports an hour's wait on its CI run, and closes its session.
    h.agents.script(team.worker, async (turn) => {
      const view = (await turn.call("list_tasks")).result;
      for (const task of view.tasks)
        if (task.offer) {
          const { claim } = (await turn.call("claim_task", { task: task.id, offer: task.offer.id })).result;
          await turn.call("report_progress", { claim, waitingOn: { kind: "ci", minutes: 60 } });
        }
      h.agents.close(team.worker);
    });
    await approveNow(h, run);
    // Far past the two minutes' grace, and still within the wait: nothing is asked of it, so nothing is taken from it.
    await wait(h, 45);
    const during = (await shown(h, team)).work("a");
    assert.deepEqual([during.claim?.state, during.claim?.session, during.waits], ["active", team.worker, "background"]);
    assert.deepEqual(kinds((await h.owner.autonomy(run.id)).acts), []);
    // Due, and it is still gone: from then on the grace time counts, and the task goes to the spare worker.
    await wait(h, 30);
    const acts = kinds((await h.owner.autonomy(run.id)).acts);
    assert.deepEqual(acts.slice(0, 2), ["end-claim:a", "replace-worker:a"]);
    const ended = h.parts.db.prepare("SELECT ended_at FROM work_claims WHERE id = ?").get(during.claim?.id ?? "") as { ended_at: number };
    assert.ok(Number(ended.ended_at) >= (during.background?.until ?? 0) + 2 * 60_000, "not before the wait was due and the grace time had passed after it");
    await wait(h, 60);
    assert.deepEqual(problems(await finish(h, team.project)), []);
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
    // What the write reads of the standby without waiting is looked up afresh first, for this decision: the
    // standby's own source is asked to look again, and only then is it read.
    const order: string[] = [];
    const source = h.parts.integrations.get(STEADY.id)?.sessions as { lookAgain?: (id: string) => Promise<void> };
    source.lookAgain = async (id) => void order.push(`look ${STEADY.id}:${id}`);
    const claims = h.parts.workClaims as unknown as { deps: { openNow: (session: string) => unknown } };
    const read = claims.deps.openNow;
    claims.deps.openNow = (session) => {
      order.push(`read ${session}`);
      return read(session);
    };
    // From the approval on no page is connected: the hand-over and the rest of the run are the engine's own doing,
    // its first pass after the approval included.
    const asked = await approveNow(h, run);
    await wait(h, 30);
    claims.deps.openNow = read;
    assert.deepEqual(order, [`look ${standby}`, `read ${standby}`]);
    assert.deepEqual(
      [h.pageRequests.slice(asked), h.parts.teamRuns.run(run.id)?.state],
      [[], "ended"],
      "the hand-over needed a page to ask the engine something",
    );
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
    assert.equal((await shown(h, team)).run.id, run.id);
    const [handed] = runEvents(h, run.id, "set-leader").slice(-1);
    assert.deepEqual([handed.actor, handed.policy, handed.replaced], ["engine", 1, true]);
    // Both designations' histories name the engine: the earlier leader's ended as replaced, the standby's was made
    // for this run and ended with it. The owner's project is left with no leader the owner didn't name.
    const history = h.parts.db
      .prepare(
        `SELECT e.action, e.reason, json_extract(e.actor, '$.component') AS component, d.session, d.state
           FROM work_events e JOIN work_designations d ON d.id = e.designation
          WHERE e.designation IN (?, ?) AND e.action IN ('designate', 'designation-end') ORDER BY e.seq`,
      )
      .all(team.leads, String(view.acts[0].detail.toDesignation))
      .map((r) => ({ ...r }));
    assert.deepEqual(history, [
      { action: "designate", reason: null, component: null, session: team.leader, state: "ended" },
      { action: "designation-end", reason: "replaced", component: "team-autonomy", session: team.leader, state: "ended" },
      { action: "designate", reason: "failover", component: "team-autonomy", session: standby, state: "ended" },
      { action: "designation-end", reason: "run-ended", component: "team-autonomy", session: standby, state: "ended" },
    ]);
    const leading = h.parts.db.prepare("SELECT count(*) AS n FROM work_designations WHERE state = 'live' AND role = 'leader-2'").get() as { n: number };
    assert.equal(Number(leading.n), 0);
  }));

test("Team autonomy: a leader that comes back while its standby is being looked up keeps its run", () =>
  rehearse(async (h) => {
    const team = await setUpTeam(h, { firstContactApproval: false });
    const standby = await another(h, team, STEADY, SECOND, "Standby leader", leader({ plan: (goal) => teamPlan(goal, team) }));
    const run = await h.owner.startRun(team.project, GOAL, team.leads, undefined, { minutes: 600, graceMinutes: 1, standby: [standby] });
    await h.settle();
    h.agents.close(team.leader);
    // The designation's own lookup of the standby is the last thing before it writes. The leader's client opens again
    // right then: what waited for it is still held, and it is there.
    const claims = h.parts.workClaims as unknown as {
      deps: { sessionNow: (principal: { agent: string; sessionId: string }, integration: string) => Promise<unknown> };
    };
    const real = claims.deps.sessionNow;
    let looked = 0;
    claims.deps.sessionNow = async (principal, integration) => {
      const answer = await real(principal, integration);
      if (`${principal.agent}:${principal.sessionId}` === standby && !looked++) h.agents.reopen(team.leader);
      return answer;
    };
    await approveNow(h, run);
    await wait(h, 30);
    assert.ok(looked > 0, "the engine got as far as designating its standby");
    const end = await finish(h, team.project);
    assert.deepEqual(problems(end), []);
    const view = await h.owner.autonomy(run.id);
    assert.deepEqual([kinds(view.acts), (await shown(h, team)).run.leaderSession], [[], team.leader]);
    assert.equal(h.parts.db.prepare("SELECT 1 FROM team_autonomy_standbys").get(), undefined);
  }));

test("Team autonomy: a standby that closes during the last look at the leader isn't given the run, and the next one is", () =>
  rehearse(async (h) => {
    const team = await setUpTeam(h, { firstContactApproval: false });
    const first = await another(h, team, STEADY, SECOND, "First standby", leader({ plan: (goal) => teamPlan(goal, team) }));
    const next = await another(h, team, STEADY, THIRD, "Next standby", leader({ plan: (goal) => teamPlan(goal, team) }));
    const run = await h.owner.startRun(team.project, GOAL, team.leads, undefined, { minutes: 600, graceMinutes: 1, standby: [first, next] });
    await h.settle();
    h.agents.close(team.leader);
    // What the engine asks the sessions' own source inside the write is counted here, and nothing of it is replaced:
    // the answer is the test agents' own, by what their eligibility goes by, as Codex's and Claude Code's is.
    const claims = h.parts.workClaims as unknown as {
      deps: {
        sessionNow: (principal: { agent: string; sessionId: string }, integration: string) => Promise<unknown>;
        openNow: (session: string) => { workspace: string | null } | false | undefined;
      };
    };
    const source = claims.deps.openNow;
    const read: string[] = [];
    claims.deps.openNow = (session) => {
      read.push(session);
      return source(session);
    };
    // The designation looks the first standby up, and it is there. The last look at the leader comes after that, and
    // the standby's client closes while it runs: the lookup that found it is the older one by the time of the write.
    const real = claims.deps.sessionNow;
    let found = 0;
    claims.deps.sessionNow = async (principal, integration) => {
      const answer = await real(principal, integration);
      if (`${principal.agent}:${principal.sessionId}` === first && !found++) h.agents.close(first);
      return answer;
    };
    await approveNow(h, run);
    await wait(h, 30);
    assert.equal(found, 1, "the engine got as far as designating its first standby");
    const view = await h.owner.autonomy(run.id);
    assert.deepEqual(kinds(view.acts), ["failover"]);
    assert.deepEqual([view.acts[0].detail.from, view.acts[0].detail.to], [team.leader, next], "the run went to the standby that was there at the write");
    assert.deepEqual(read, [first, next], "each standby was read once more, inside its designation's write");
    // The standby that closed was given nothing: no designation of it was ever made.
    assert.equal(h.parts.db.prepare("SELECT count(*) AS n FROM work_designations WHERE session = ?").get(first)?.n, 0);
    const end = await finish(h, team.project);
    assert.deepEqual(problems(end), []);

    // The owner's own designation asks for no last look, so it reads nothing more than it did.
    read.length = 0;
    h.agents.reopen(first);
    h.owner.phase = "setup";
    await h.owner.designate(team.project, first, "reviewer");
    assert.deepEqual(read, []);
  }));

test("Team autonomy: a standby whose agent can't say without waiting that it is open is not given the run", () =>
  rehearse(async (h) => {
    const team = await setUpTeam(h, { firstContactApproval: false });
    const standby = await another(h, team, STEADY, SECOND, "Standby leader", leader({ plan: (goal) => teamPlan(goal, team) }));
    const run = await h.owner.startRun(team.project, GOAL, team.leads, undefined, { minutes: 600, graceMinutes: 1, standby: [standby] });
    await h.settle();
    h.agents.close(team.leader);
    // An agent whose session source has no such reading, as one that must wait for its client to answer. The standby
    // is open and listed, and every lookup that waits finds it. That is the older look by the time of the write, and
    // nothing in the write says the session is still there: the run is handed to nobody on it.
    const claims = h.parts.workClaims as unknown as { deps: { openNow?: unknown } };
    let asked = 0;
    claims.deps.openNow = () => void asked++;
    await approveNow(h, run);
    await wait(h, 30);
    assert.ok(asked > 0, "the engine got as far as designating its standby");
    assert.deepEqual(kinds((await h.owner.autonomy(run.id)).acts), []);
    assert.equal((await shown(h, team)).run.leaderSession, team.leader);
    assert.equal(h.parts.db.prepare("SELECT count(*) AS n FROM work_designations WHERE session = ?").get(standby)?.n, 0);
    // With no reading at all it is the same: what is absent is not taken as open.
    delete claims.deps.openNow;
    await wait(h, 5);
    assert.deepEqual(kinds((await h.owner.autonomy(run.id)).acts), []);
  }));

test("Team autonomy: a policy that ends while the standby's agent is asked gives the run to nobody", () =>
  rehearse(async (h) => {
    const team = await setUpTeam(h, { firstContactApproval: false });
    const standby = await another(h, team, STEADY, SECOND, "Standby leader", leader({ plan: (goal) => teamPlan(goal, team) }));
    const run = await h.owner.startRun(team.project, GOAL, team.leads, undefined, { minutes: 600, graceMinutes: 1, standby: [standby] });
    await h.settle();
    h.agents.close(team.leader);
    // The standby is open and its agent says so, truthfully. Saying it takes time, and the policy's last minutes
    // pass in it: inside the designation's write, after the write found the policy standing.
    const claims = h.parts.workClaims as unknown as { deps: { openNow: (session: string) => unknown } };
    const answer = claims.deps.openNow;
    let asked = 0;
    claims.deps.openNow = (session) => {
      asked++;
      const open = answer(session);
      h.advance(601 * 60_000);
      return open;
    };
    await approveNow(h, run);
    await wait(h, 5);
    claims.deps.openNow = answer;
    assert.equal(asked, 1, "the engine got as far as asking the standby's agent, once, with the policy standing");
    // No act is written at a time the policy no longer stood, and nothing of the designation is left.
    const after = await h.owner.autonomy(run.id);
    assert.deepEqual([after.stands, kinds(after.acts)], [false, []]);
    assert.equal((await shown(h, team)).run.leaderSession, team.leader);
    assert.equal(h.parts.db.prepare("SELECT count(*) AS n FROM work_designations WHERE session = ?").get(standby)?.n, 0);
    assert.equal(h.parts.db.prepare("SELECT count(*) AS n FROM team_autonomy_standbys").get()?.n, 0);
  }));

/**
 * Lets ten hours and a minute pass right after one of the engine's parts did something, where `when` says so: inside
 * the transaction of an act, after the act's own check of the policy. Answers how often that happened.
 */
function timePassesAfter(h: Harness, part: object, method: string, when: (args: unknown[]) => boolean) {
  const target = part as Record<string, (...args: unknown[]) => unknown>;
  const real = target[method];
  let times = 0;
  target[method] = function (this: unknown, ...args: unknown[]) {
    const out = real.apply(this, args);
    if (when(args)) {
      times++;
      h.advance(601 * 60_000);
    }
    return out;
  };
  return () => times;
}

test("Team autonomy: a policy that ends while a worker's replacement is written leaves the task with the worker it had", () =>
  rehearse(async (h) => {
    const team = await setUpTeam(h, { firstContactApproval: false });
    const spare = await another(h, team, ROUTED, SECOND, "Spare worker", worker());
    const run = await h.owner.startRun(team.project, GOAL, team.leads, undefined, { minutes: 600, workers: [spare], graceMinutes: 2 });
    await h.settle();
    h.agents.close(team.worker);
    // The engine's own naming of the spare worker, under the policy: the policy's last minutes pass right after it.
    const written = timePassesAfter(h, h.parts.teamRuns, "setAgent", (args) => args[2] !== undefined);
    await approveNow(h, run);
    await wait(h, 5);
    assert.equal(written(), 1, "the engine got as far as naming the spare worker, once");
    const view = await h.owner.autonomy(run.id);
    // No act at a time the policy no longer stood, and the naming is undone with it.
    assert.deepEqual([kinds(view.acts), view.why, (await shown(h, team)).work("a").reservedFor], [[], "expired", team.worker]);
    assert.deepEqual(runEvents(h, run.id, "set-agent"), []);
  }));

test("Team autonomy: a policy that ends while a reviewer's naming is written leaves the proposal without one", () =>
  rehearse(async (h) => {
    const written = timePassesAfter(h, h.parts.teamRuns, "setReviewer", (args) => args[2] !== undefined);
    const { team, run } = await unreviewed(h, { reviewers: "prefer-cross-provider" });
    await wait(h, 20);
    assert.equal(written(), 1, "the engine got as far as naming a reviewer, once");
    const view = await h.owner.autonomy(run.id);
    assert.deepEqual([kinds(view.acts), view.why, (await shown(h, team)).work("a").reviewer], [[], "expired", null]);
    assert.deepEqual(runEvents(h, run.id, "set-reviewer"), []);
  }));

test("Team autonomy: a policy that ends while a gone worker's claim is ended leaves the claim as it was", () =>
  rehearse(async (h) => {
    const team = await setUpTeam(h, { firstContactApproval: false });
    const spare = await another(h, team, ROUTED, SECOND, "Spare worker", worker());
    const run = await h.owner.startRun(team.project, GOAL, team.leads, undefined, { minutes: 600, workers: [spare], graceMinutes: 2, endGoneClaims: true });
    await h.settle();
    h.agents.script(team.worker, async (turn) => {
      const view = (await turn.call("list_tasks")).result;
      for (const task of view.tasks) if (task.offer) await turn.call("claim_task", { task: task.id, offer: task.offer.id });
      h.agents.close(team.worker);
    });
    // While the engine ends the claim under the policy, its last read of what waits takes the policy's last minutes.
    let ending = false;
    const claims = h.parts.workClaims as unknown as { revokeClaim: (...args: unknown[]) => unknown };
    const revoke = claims.revokeClaim;
    claims.revokeClaim = function (this: unknown, ...args: unknown[]) {
      ending = args[1] !== undefined;
      try {
        return revoke.apply(this, args);
      } finally {
        ending = false;
      }
    };
    const read = timePassesAfter(h, h.parts.teamWakes, "list", () => ending);
    await approveNow(h, run);
    await wait(h, 10);
    assert.equal(read(), 1, "the engine got as far as ending the claim, once");
    const view = await h.owner.autonomy(run.id);
    const held = (await shown(h, team)).work("a").claim;
    assert.deepEqual([kinds(view.acts), view.why, held?.state, held?.session], [[], "expired", "active", team.worker]);
    assert.equal(h.parts.db.prepare("SELECT count(*) AS n FROM work_events WHERE action = 'claim-end' AND outcome = 'revoked'").get()?.n, 0);
  }));

test("Team autonomy: a standby leads its own run and nothing else in the project", () =>
  rehearse(async (h) => {
    // The worker's first task waits on its tests for an hour, so the run is still going when it is looked at.
    const team = await setUpTeam(h, { firstContactApproval: false, worker: { runsTests: { a: 60 } } });
    h.owner.phase = "setup";
    await h.owner.settings(team.project, { offers: "designated" });
    await h.owner.createTasks([
      { id: "elsewhere", title: "Another matter", objective: "Not this run's.", project: team.project, acceptance: ["Done"], evidence: [] },
    ]);
    h.owner.phase = "run";
    const standby = await another(h, team, STEADY, SECOND, "Standby leader", leader({ plan: (goal) => teamPlan(goal, team) }));
    const caller = (session: string) => {
      const [agent, sessionId] = session.split(":");
      return { principal: { kind: "agent-session", agent, sessionId, workspace: h.project, evidence: [], trust: "corroborated" }, integration: agent } as never;
    };
    const leads = (session: string) => h.parts.workClaims.leadsProject(caller(session), team.project);
    const covers = (task: string, grant?: string) => (h.parts.workClaims as unknown as { covers(task: string, grant?: string): boolean }).covers(task, grant);
    const run = await h.owner.startRun(team.project, GOAL, team.leads, undefined, { minutes: 600, graceMinutes: 1, standby: [standby] });
    await h.settle();
    // The leader the owner named leads the project, and its designation reaches every task of it.
    assert.deepEqual([leads(team.leader), leads(standby), covers("elsewhere", team.leads)], [true, false, true]);
    h.agents.close(team.leader);
    // The standby, once it leads, tries to offer the task that is no part of its run.
    const tried: Array<ToolAnswer["result"]> = [];
    const leading = leader({ plan: (goal) => teamPlan(goal, team) });
    h.agents.script(standby, async (turn) => {
      const view = (await turn.call("list_tasks")).result;
      const mine = (view.designations as Array<{ id: string; role: string }>).find((d) => d.role === "leader-2");
      const other = (view.tasks as Array<{ id: string; revision: number }>).find((t) => t.id === "elsewhere");
      if (mine && other && !tried.length)
        tried.push((await turn.call("assign_task", { designation: mine.id, task: other.id, revision: other.revision, to: team.worker })).result);
      await leading(turn);
    });
    await approveNow(h, run);
    for (let i = 0; i < 10 && !(await h.owner.autonomy(run.id)).acts.length; i++) await wait(h, 1);
    const [act] = (await h.owner.autonomy(run.id)).acts;
    assert.equal(act?.kind, "failover");
    const made = String(act.detail.toDesignation);
    const { db } = h.parts;
    assert.deepEqual({ ...db.prepare("SELECT designation, run FROM team_autonomy_standbys").get() }, { designation: made, run: run.id });
    // It leads the run: its designation reaches each of the run's tasks. It reaches no other task, and it doesn't lead the project.
    const tasks = (db.prepare("SELECT task FROM team_run_tasks WHERE run = ?").all(run.id) as Array<{ task: string }>).map((r) => r.task);
    assert.equal(tasks.length, 3);
    assert.deepEqual(
      tasks.map((t) => covers(t, made)),
      [true, true, true],
    );
    assert.deepEqual([covers("elsewhere", made), covers("elsewhere"), leads(standby)], [false, true, false]);
    // So is it in development coordination: it hears of the branches of its run's tasks, and of no others.
    const { branches } = h.parts.development;
    const hears = (...of: Array<string | null>) => branches.leaders(team.project, of).includes(standby);
    assert.deepEqual([hears(), hears(null), hears("elsewhere"), hears("elsewhere", tasks[0]!)], [false, false, false, true]);
    const mayCombine = (...of: Array<string | null>) => branches.leads(team.project, standby, of);
    assert.deepEqual([mayCombine(), mayCombine(...tasks), mayCombine(tasks[0]!, "elsewhere"), mayCombine(tasks[0]!, null)], [false, true, false, false]);
    await wait(h, 90);
    // The run's own three tasks were finished under the standby. The other task is as the owner left it.
    const end = await finish(h, team.project);
    assert.deepEqual(end.tasks.map((t) => `${t.id.split("-").at(-1)}:${t.status}`).sort(), ["a:done", "b:done", "c:done", "elsewhere:open"]);
    assert.equal(end.run?.state, "ended");
    assert.deepEqual(
      tried.map((a) => (a.ok ? "ok" : a.code)),
      ["scope-unavailable"],
      "its own call to offer a task outside its run is refused",
    );
    // What says whose run it was for is kept as it was written.
    assert.throws(() => db.prepare("UPDATE team_autonomy_standbys SET run = 'x'").run(), /for the run it was made for/);
    assert.throws(() => db.prepare("DELETE FROM team_autonomy_standbys").run(), /for the run it was made for/);
  }));

test("Team autonomy: a leader that also reviews keeps its run when only a review waits for it", () =>
  rehearse(async (h) => {
    // The worker's first task waits on its tests for an hour, so the run is still going all the while.
    const team = await setUpTeam(h, { firstContactApproval: false, worker: { runsTests: { a: 60 } } });
    const standby = await another(h, team, STEADY, SECOND, "Standby leader", leader({ plan: (goal) => teamPlan(goal, team) }));
    const run = await h.owner.startRun(team.project, GOAL, team.leads, undefined, { minutes: 600, graceMinutes: 1, standby: [standby] });
    await h.settle();
    await approveNow(h, run);
    // The leader is gone, and the one thing that waits for it is a review of another session's: no matter of the run's lead.
    h.agents.close(team.leader);
    const autonomy = h.parts.teamAutonomy as unknown as { deps: { wakes: { list(filter: unknown): Array<Record<string, unknown>> } } };
    const real = autonomy.deps.wakes;
    const held = (reason: string) => ({ run: run.id, recipient: team.leader, state: "waiting", hold: "closed", causes: [{ reason, task: "t" }] });
    let reason = "review-ready";
    autonomy.deps.wakes = { list: (filter) => [...real.list(filter).filter((w) => w.recipient !== team.leader), held(reason)] };
    await wait(h, 5);
    assert.deepEqual((await h.owner.autonomy(run.id)).acts, []);
    // Something of the run's lead waits for it: now the run goes to the standby.
    reason = "task-blocked";
    await wait(h, 3);
    assert.deepEqual(kinds((await h.owner.autonomy(run.id)).acts), ["failover"]);
  }));

// ---- the bounds, each tried from the side that would break it ----

type Presence = "here" | "gone" | "unknown";
/** Puts a test's own answer before the engine's on whether a session is there. `undefined` leaves the engine's. */
function presenceAs(h: Harness, answer: (session: string) => Presence | undefined | Promise<Presence | undefined>) {
  const deps = (h.parts.teamAutonomy as unknown as { deps: { presence: (session: string) => Promise<Presence> } }).deps;
  const real = deps.presence;
  deps.presence = async (session) => (await answer(session)) ?? real(session);
}

test("Team autonomy: a form opened before a withdrawal, or before the time ran out, puts nothing back", () =>
  rehearse(async (h) => {
    const team = await setUpTeam(h, { firstContactApproval: false });
    const policy = { minutes: 60, actsMax: 40, reviewers: "any" };
    const run = await h.owner.startRun(team.project, GOAL, team.leads, 30, policy);
    await h.settle();
    const path = "/api/v1/working-state/autonomy";
    // The form the owner left open: over revision 1, which stood.
    const open = { action: "set", run: run.id, revision: 1, standing: true, ...policy, actsMax: 45 };

    await h.owner.withdrawAutonomy(run.id, 1);
    const late = await h.workbench("POST", path, open);
    assert.deepEqual([late.status, late.body.code], [409, "stale"]);
    const after = await h.owner.autonomy(run.id);
    assert.deepEqual([after.stands, after.policy?.revision, after.policy?.actsMax], [false, 1, 40], "what was withdrawn stays withdrawn");
    // Nor is its end kept for a new one: with nothing standing there is no end to keep.
    const kept = await h.workbench("POST", path, { ...open, standing: false, minutes: null });
    assert.deepEqual([kept.status, kept.body.code], [400, "invalid"]);

    // Read again, the owner allows it anew: a decision over what they now see.
    const again = await h.owner.setAutonomy(run.id, 1, { minutes: 5, actsMax: 45 });
    assert.deepEqual([again.stands, again.policy.revision, again.policy.reviewers], [true, 2, "off"]);

    // The same once the time has passed with a form open over it.
    const second = { action: "set", run: run.id, revision: 2, standing: true, minutes: 60, actsMax: 50 };
    h.advance(6 * 60_000);
    const expired = await h.workbench("POST", path, second);
    assert.deepEqual([expired.status, expired.body.code], [409, "stale"]);
    assert.equal((await h.owner.autonomy(run.id)).policy?.actsMax, 45);

    // And when the time runs out inside the write itself. The owner allows it anew for five minutes and sends a
    // change two seconds before the end. What the engine takes in before the write takes three: by the time it
    // decides, the policy the form showed has ended, and that is what it goes by.
    const third = await h.owner.setAutonomy(run.id, 2, { minutes: 5, actsMax: 46 });
    assert.deepEqual([third.stands, third.policy.revision], [true, 3]);
    h.advance(5 * 60_000 - 2_000);
    // In place of what the engine asks first on this ledger, for this one write: only the time it takes.
    askBefore(h.parts.db, () => h.advance(3_000));
    const during = await h.workbench("POST", path, { action: "set", run: run.id, revision: 3, standing: true, minutes: 60, actsMax: 50 });
    askBefore(h.parts.db, () => {});
    assert.deepEqual([during.status, during.body.code], [409, "stale"]);
    const left = await h.owner.autonomy(run.id);
    assert.deepEqual([left.stands, left.policy?.revision, left.policy?.actsMax], [false, 3, 46], "a policy that ended during the write was put back");
  }));

test("Team autonomy: changing what is allowed keeps its end, and only hours the owner asks for set a new one", () =>
  rehearse(async (h) => {
    const team = await setUpTeam(h, { firstContactApproval: false });
    const run = await h.owner.startRun(team.project, GOAL, team.leads, 30, { minutes: 60, reviewers: "any" });
    await h.settle();
    const first = (await h.owner.autonomy(run.id)).policy;
    assert.ok(first);
    assert.equal(first.until - first.writtenAt, 60 * 60_000);

    // Fifty-five minutes later the owner changes one thing. The form sends no hours: five minutes are left, as before.
    h.advance(55 * 60_000);
    const changed = await h.owner.setAutonomy(run.id, 1, { minutes: null, reviewers: "prefer-cross-provider" });
    assert.deepEqual([changed.stands, changed.policy.revision, changed.policy.reviewers], [true, 2, "prefer-cross-provider"]);
    assert.equal(changed.policy.until, first.until, "a change to anything else never lengthens what was allowed");
    // And again, and again: no number of changes moves the end.
    const twice = await h.owner.setAutonomy(run.id, 2, { minutes: null, reviewers: "any" });
    assert.equal(twice.policy.until, first.until);

    // A new end is one the owner asked for, counted from when they asked.
    const renewed = await h.owner.setAutonomy(run.id, 3, { minutes: 120, reviewers: "any" });
    assert.equal(renewed.policy.until - renewed.policy.writtenAt, 120 * 60_000);
    assert.ok(renewed.policy.until > first.until);

    // A run started with a policy says for how long: there is no earlier end to keep.
    const other = await h.workbench("POST", "/api/v1/working-state/runs", {
      action: "start",
      project: team.project,
      goal: "Another goal.",
      leader: team.leads,
      turnLimit: 10,
      autonomy: { minutes: null, reviewers: "any" },
    });
    assert.deepEqual([other.status, other.body.code], [409, "invalid"], JSON.stringify(other.body));
    assert.equal((await h.owner.runs(team.project)).length, 1, "a policy that can't be written starts no run");
  }));

test("Team autonomy: a policy is the desktop owner's to write, for the revision they saw, and storage holds its time", () =>
  rehearse(async (h) => {
    const team = await setUpTeam(h, { firstContactApproval: false });
    const policy = { minutes: 60, actsMax: 40 };
    const run = await h.owner.startRun(team.project, GOAL, team.leads, 30, policy);
    await h.settle();
    const path = "/api/v1/working-state/autonomy";

    // A browser page reads the policy and can withdraw it. It can't write one, and can't start a run with one.
    const browser = await browserPage(h);
    assert.equal((await browser("GET", `${path}?run=${run.id}`)).body.policy.revision, 1);
    assert.equal((await browser("POST", path, { action: "set", run: run.id, standing: true, revision: 1, ...policy, actsMax: 200 })).status, 403);
    assert.equal((await h.owner.autonomy(run.id)).policy?.actsMax, 40);

    // Where the leader's agent is one whose sessions only the desktop app shows, a browser's read of the project's
    // runs names the leader by a stand-in, and the desktop app's names it as it is.
    const runsPath = `/api/v1/working-state/runs?project=${encodeURIComponent(team.project)}`;
    const leads = h.parts.integrations.get(STEADY.id) as { workbench?: { desktopOnly?: boolean } };
    const before = leads.workbench;
    assert.equal((await browser("GET", runsPath)).body.runs[0].leaderSession, team.leader);
    leads.workbench = { ...before, desktopOnly: true };
    try {
      const inBrowser = await browser("GET", runsPath);
      assert.equal(inBrowser.status, 200);
      assert.equal(JSON.stringify(inBrowser.body).includes(team.leader.split(":")[1]), false, "the browser was given the session's id");
      assert.match(inBrowser.body.runs[0].leaderSession, DESKTOP_ONLY_SESSION);
      assert.equal((await h.owner.runs(team.project))[0].leaderSession, team.leader);

      // The same holds for everything else a browser reads about working state, and for what an action answers:
      // the plan with who proposed it and whom it names, the wake-ups with whom they woke, the updates with who
      // wrote them, the board, the project's sessions, the report.
      const leaderId = team.leader.split(":")[1];
      const at = encodeURIComponent(team.project);
      const reads = [
        `/api/v1/working-state/plans?run=${run.id}`,
        `/api/v1/working-state/wakes?run=${run.id}`,
        `/api/v1/working-state/runs/updates?run=${run.id}`,
        `/api/v1/working-state/runs/updates?project=${at}`,
        `/api/v1/working-state/report?project=${at}`,
        `/api/v1/working-state/organization?project=${at}`,
        `/api/v1/working-state/board`,
        `${path}?run=${run.id}`,
      ];
      const named: string[] = [];
      for (const read of reads) {
        const answer = await browser("GET", read);
        assert.equal(answer.status, 200, read);
        assert.equal(JSON.stringify(answer.body).includes(leaderId), false, `the browser was given the session's id by ${read}`);
        // The desktop app's own read of the same has it where the answer names the leader at all.
        if (JSON.stringify((await h.workbench("GET", read)).body).includes(leaderId)) named.push(read.split("?")[0].split("/").at(-1) as string);
      }
      assert.deepEqual(
        [...new Set(named)].sort(),
        ["autonomy", "board", "organization", "plans", "report", "wakes"],
        "which of these answers name the leader changed: check each is still read here",
      );
      // An action's answer: the owner sets the run's limit to what it is, and is answered the run with its leader.
      const acted = await browser("POST", "/api/v1/working-state/runs", { action: "limit", run: run.id, turnLimit: 30 });
      assert.equal(acted.status, 200, JSON.stringify(acted.body));
      assert.match(acted.body.result.leaderSession, DESKTOP_ONLY_SESSION);
      // One session, one stand-in, in every answer: a page that puts two of them side by side takes it for one.
      assert.equal(acted.body.result.leaderSession, inBrowser.body.runs[0].leaderSession);
      assert.equal((await browser("GET", runsPath)).body.runs[0].leaderSession, inBrowser.body.runs[0].leaderSession);

      // Only working state is told this way, and only there is a stand-in refused when it comes back: the two go
      // together. A page of the workstreams' own, which the owner edits by name, is answered as it always was, so
      // nothing a browser sends back there can have a stand-in the engine put in.
      // The messages name the leader, so they show it: as on main, a browser reads who a message was to.
      for (const elsewhere of [`/api/v1/workbench/workstreams/activity?project=${at}`, "/api/v1/messaging/messages"]) {
        const answer = await browser("GET", elsewhere);
        assert.deepEqual([answer.status, DESKTOP_ONLY_NAMED.test(JSON.stringify(answer.body))], [200, false], elsewhere);
      }
      assert.equal(JSON.stringify((await browser("GET", "/api/v1/messaging/messages")).body).includes(leaderId), true);

      // A stand-in is no session, and nothing is stored under one. The page shows the plan with a stand-in for its
      // author. Sent back as it was shown, in a change to the plan or in anything else about working state, it is
      // refused whole, and the plan stays as it was.
      const standIn = inBrowser.body.runs[0].leaderSession as string;
      assert.equal(/^[\w-]{1,40}:[\w-]{1,128}$/.test(standIn), false, "it reads like no session's key");
      const plansBefore = JSON.stringify((await h.owner.plans(run.id)).plans);
      for (const body of [
        { action: "set-reviewer", run: run.id, task: "any", reviewer: standIn },
        { action: "propose", run: run.id, plan: { tasks: [{ key: "a", title: `Ask ${standIn} first`, agent: standIn }] } },
      ]) {
        const back = await browser("POST", "/api/v1/working-state/runs", body);
        assert.deepEqual([back.status, /only the desktop app shows/.test(back.body.error)], [400, true], JSON.stringify(back.body));
      }
      const viaPlans = await browser("POST", "/api/v1/working-state/plans", { action: "edit", run: run.id, note: `For ${standIn}.` });
      assert.equal(viaPlans.status, 400, JSON.stringify(viaPlans.body));
      assert.equal(JSON.stringify((await h.owner.plans(run.id)).plans), plansBefore);
      // The desktop app is shown no stand-in, so it has none to send back: the same words from it are only words.
      assert.notEqual((await h.workbench("POST", "/api/v1/working-state/runs", { action: "limit", run: run.id, turnLimit: 30, note: standIn })).status, 400);
    } finally {
      leads.workbench = before;
    }

    // An agent that was only the desktop app's to show and isn't registered any more still has its records. Nothing
    // says what it was, so a browser isn't told of its sessions either: here one that an earlier run's task names.
    const gone = "released-agent:11111111-0000-4000-8000-00000000000a";
    h.parts.db
      .prepare("INSERT INTO sessions(key, agent, session_id, updated_at) VALUES (?, 'released-agent', '11111111-0000-4000-8000-00000000000a', ?)")
      .run(gone, Date.now());
    h.owner.phase = "setup";
    await h.owner.createTasks([
      { id: "handed", title: `Handed over from ${gone}`, objective: "Go on.", project: team.project, acceptance: ["Done"], evidence: [] },
    ]);
    h.owner.phase = "run";
    const board = "/api/v1/working-state/board";
    assert.equal(JSON.stringify((await h.workbench("GET", board)).body).includes(gone), true);
    const browsers = JSON.stringify((await browser("GET", board)).body);
    assert.deepEqual([browsers.includes(gone), /Handed over from released-agent:~desktop-only-\d+/.test(browsers)], [false, true]);
    // The same for one the engine never read a session of: all the ledger has is that a run names it for a task.
    const named = "never-read:22222222-0000-4000-8000-00000000000b";
    const handed = h.parts.db.prepare("SELECT id, revision FROM work_tasks WHERE json_extract(body, '$.title') LIKE 'Handed over%'").get() as {
      id: string;
      revision: number;
    };
    h.parts.db
      .prepare("INSERT INTO team_run_tasks(task, run, key, position, revision, agent, created_at) VALUES (?, ?, 'handed', 0, ?, ?, ?)")
      .run(handed.id, run.id, handed.revision, named, Date.now());
    assert.equal(JSON.stringify((await h.workbench("GET", runsPath)).body).includes(named), true);
    const toBrowser = JSON.stringify((await browser("GET", runsPath)).body);
    assert.deepEqual([toBrowser.includes(named), /never-read:~desktop-only-\d+/.test(toBrowser)], [false, true]);
    // The owner takes the task from it. No task names it now, and the run's history still says who had it: that is
    // told the same way, where the run lists who was in it earlier.
    assert.equal((await h.workbench("POST", "/api/v1/working-state/runs", { action: "set-agent", task: handed.id, agent: null })).status, 200);
    assert.equal(h.parts.db.prepare("SELECT 1 FROM team_run_tasks WHERE agent = ? OR reviewer = ?").get(named, named), undefined);
    assert.equal(JSON.stringify((await h.workbench("GET", runsPath)).body.runs[0].sessions.earlier).includes(named), true);
    const earlier = JSON.stringify((await browser("GET", runsPath)).body);
    assert.deepEqual([earlier.includes(named), /never-read:~desktop-only-\d+/.test(earlier)], [false, true]);
    // The agents the engine reads and the ones registered are told as ever: the leader is named as it is again.
    assert.equal((await browser("GET", runsPath)).body.runs[0].leaderSession, team.leader);
    // What the page showed is what is decided on: a revision the owner didn't see is neither replaced nor withdrawn.
    for (const stale of [
      { action: "set", run: run.id, standing: true, revision: 0, ...policy },
      { action: "set", run: run.id, standing: true, revision: 2, ...policy },
      { action: "withdraw", run: run.id, revision: 2 },
      // The right revision, read as one that had ended: it stands.
      { action: "set", run: run.id, standing: false, revision: 1, ...policy },
    ])
      assert.equal((await h.workbench("POST", path, stale)).status, 409, JSON.stringify(stale));
    for (const invalid of [
      { action: "set", run: run.id, standing: true, revision: 1, minutes: 24 * 60 + 1 },
      // A turn ceiling is no part of a policy: the run's limit is the owner's own, set on the run.
      { action: "set", run: run.id, standing: true, revision: 1, minutes: 60, turnCeiling: 40, turnStep: 5 },
      { action: "set", run: run.id, standing: true, revision: 1, minutes: 60, workers: [team.worker, team.worker] },
      { action: "set", run: run.id, standing: true, revision: 1, minutes: 60, anything: true },
    ])
      assert.equal((await h.workbench("POST", path, invalid)).status, 400, JSON.stringify(invalid));
    assert.equal((await h.owner.autonomy(run.id)).policy?.revision, 1);

    // The leader's own identity, named in a call and not corroborated: not the leader for this.
    const [agent, sessionId] = [team.leader.slice(0, team.leader.indexOf(":")), team.leader.slice(team.leader.indexOf(":") + 1)];
    const routed = h.parts.teamAutonomy.leader(
      { principal: { kind: "agent-session", agent, sessionId, workspace: h.project, evidence: [], trust: "routing" }, integration: agent } as never,
      { action: "status", run: run.id, designation: team.leads },
    );
    assert.deepEqual([routed.ok, routed.code], [false, "not-leading"]);

    // Storage itself: an act is written only inside its policy's own time, whoever writes it.
    const act = (at: number, kind = "replace-worker") =>
      h.parts.db.prepare("INSERT INTO team_autonomy_acts(run, revision, kind, detail, reason, at) VALUES (?, 1, ?, '{}', 'x', ?)").run(run.id, kind, at);
    const written = Number((await h.owner.autonomy(run.id)).policy?.writtenAt);
    assert.throws(() => act(written - 1), /No policy allows this now/);
    assert.throws(() => act(written + 60 * 60_000), /No policy allows this now/);
    // And a raise of the turn limit is no act storage knows, inside that time or out of it.
    assert.throws(() => act(written + 1, "raise-limit"), /CHECK constraint failed/);
    assert.throws(() => h.parts.db.prepare("UPDATE team_autonomy SET until = until + 1 WHERE run = ?").run(run.id), /only withdrawn/);

    assert.equal((await browser("POST", path, { action: "withdraw", run: run.id, revision: 1 })).status, 200);
    assert.deepEqual([(await h.owner.autonomy(run.id)).stands, (await h.owner.autonomy(run.id)).why], [false, "withdrawn"]);
    assert.throws(() => act(written + 1), /No policy allows this now/);
    assert.equal((await h.owner.autonomy(run.id)).acts.length, 0);

    // Sessions only a policy names, of an agent that registers as desktop-only for a while and leaves again. What
    // the agent was is written down when it registers, so a browser is told of them no more after than before.
    const [asWorker, asStandby] = ["only-desktop:33333333-0000-4000-8000-00000000000c", "only-desktop:33333333-0000-4000-8000-00000000000d"];
    const release = h.parts.integrations.enroll({ id: "only-desktop", name: "Only the desktop app's", workbench: { desktopOnly: true } } as never);
    const next = { action: "set", run: run.id, standing: false, revision: 1, minutes: 60, workers: [asWorker], standby: [asStandby] };
    assert.equal((await h.workbench("POST", path, next)).status, 200);
    const told = async () => {
      const answer = (await browser("GET", `${path}?run=${run.id}`)).body;
      return [answer.policy.workers, answer.policy.standby, JSON.stringify(answer).includes("only-desktop:3")];
    };
    assert.deepEqual(await told(), [[], [], false]);
    const owners = (await h.owner.autonomy(run.id)).policy;
    assert.deepEqual([owners?.workers, owners?.standby], [[asWorker], [asStandby]]);
    release();
    assert.equal(h.parts.integrations.get("only-desktop"), undefined);
    assert.deepEqual(await told(), [[], [], false], "after it was released");
    // The ledger alone says so, as it will once the engine has started again.
    assert.equal(agentsLeftBehind(h.parts.db, () => false).includes("only-desktop"), true);
    assert.equal(sessionInLedger(h.parts.db)("only-desktop:named-in-a-sentence-only"), true);
  }));

test("Team autonomy: nothing is done while the run or everything is paused, and no more than the acts the owner allowed", () =>
  rehearse(async (h) => {
    const team = await setUpTeam(h, { firstContactApproval: false });
    const spare = await another(h, team, ROUTED, SECOND, "Spare worker", worker());
    const run = await h.owner.startRun(team.project, GOAL, team.leads, undefined, { minutes: 600, workers: [spare], graceMinutes: 1, actsMax: 1 });
    await h.settle();
    h.agents.close(team.worker);
    await approveNow(h, run);
    const state = async () => {
      const view = await h.owner.autonomy(run.id);
      return [view.acts.length, view.why];
    };
    await h.owner.pauseRun(run.id);
    await wait(h, 5);
    assert.deepEqual(await state(), [0, "paused"]);
    await h.owner.pauseAll();
    await h.owner.resumeRun(run.id);
    await wait(h, 5);
    assert.deepEqual(await state(), [0, "paused"]);
    await h.owner.resumeAll();
    await wait(h, 10);
    assert.deepEqual(await state(), [1, "acts-used"]);
    assert.deepEqual(kinds((await h.owner.autonomy(run.id)).acts), ["replace-worker:a"]);
    await wait(h, 30);
    assert.deepEqual(await state(), [1, "acts-used"], "what else the run stops at is the owner's to decide");
  }));

test("Team autonomy: nobody is replaced or named on what can't be told, and the grace time is of the absence itself", () =>
  rehearse(async (h) => {
    const team = await setUpTeam(h, { firstContactApproval: false });
    const spare = await another(h, team, ROUTED, SECOND, "Spare worker", worker());
    const run = await h.owner.startRun(team.project, GOAL, team.leads, undefined, { minutes: 600, workers: [spare], graceMinutes: 3 });
    await h.settle();
    h.agents.close(team.worker);
    const told: Record<string, Presence | undefined> = { [team.worker]: "unknown" };
    presenceAs(h, (session) => told[session]);
    await approveNow(h, run);
    const acts = async () => (await h.owner.autonomy(run.id)).acts.length;
    // Its integration can't be asked: the task has waited far longer than the grace time, and nobody is replaced.
    await wait(h, 10);
    assert.deepEqual([(await shown(h, team)).work("a").listed?.reason, await acts()], ["unassignable", 0]);
    // Now it answers that the session is gone. The grace time begins with that answer, not with how long the task waited.
    told[team.worker] = undefined;
    await wait(h, 2);
    assert.equal(await acts(), 0, "gone for two minutes of the owner's three");
    // It is seen again, once: whatever was counted is forgotten.
    told[team.worker] = "here";
    await wait(h, 1);
    told[team.worker] = undefined;
    await wait(h, 2);
    assert.equal(await acts(), 0, "the count began again when it was seen");
    // It can't be told of for a while, then is gone again: time nobody saw it gone through is not counted.
    told[team.worker] = "unknown";
    await wait(h, 6);
    told[team.worker] = undefined;
    await wait(h, 2);
    assert.equal(await acts(), 0, "the count began again after what couldn't be told");
    // The one the owner listed can't be told of either: it isn't named on that.
    told[spare] = "unknown";
    await wait(h, 5);
    assert.equal(await acts(), 0);
    // The worker comes back while the engine looks at who could take its place: it keeps its task.
    told[spare] = undefined;
    let looked = 0;
    presenceAs(h, (session) => {
      if (session === spare && looked++ === 0) told[team.worker] = "here";
      return undefined;
    });
    await wait(h, 1);
    assert.deepEqual([looked > 0, await acts()], [true, 0], "it was there again when the lookups were done");
    // Gone again, for the whole of the owner's time: now the spare is named.
    told[team.worker] = undefined;
    await wait(h, 2);
    assert.equal(await acts(), 0);
    await wait(h, 3);
    assert.deepEqual(kinds((await h.owner.autonomy(run.id)).acts).slice(0, 1), ["replace-worker:a"]);
  }));

test("Team autonomy: what changed while the engine looked is decided as it is then: the policy's time, and the owner's edit", () =>
  rehearse(async (h) => {
    const team = await setUpTeam(h, { firstContactApproval: false });
    const spare = await another(h, team, ROUTED, SECOND, "Spare worker", worker());
    const run = await h.owner.startRun(team.project, GOAL, team.leads, undefined, { minutes: 30, workers: [spare], graceMinutes: 1 });
    await h.settle();
    h.agents.close(team.worker);
    let during: (() => Promise<void>) | null = null;
    // The last thing the engine asks before it writes: whether the session it is about to name is there.
    presenceAs(h, async (session) => {
      if (session === spare) await during?.();
      return undefined;
    });
    await approveNow(h, run);
    const task = (await shown(h, team)).work("a");
    const acts = async () => (await h.owner.autonomy(run.id)).acts;

    // The owner edits the task while the engine looks: it isn't as they approved it, so it is theirs.
    let edited = 0;
    during = async () => {
      if (edited++) return;
      const { schema: _s, revision, createdAt: _c, updatedAt: _u, ...stored } = h.parts.workingState.task(task.task) as unknown as Record<string, unknown>;
      const r = await h.workbench("POST", "/api/v1/working-state/tasks", {
        action: "update",
        task: { ...stored, title: "Edited while the engine looked" },
        expectedRevision: revision,
      });
      refused = r.status === 200 ? null : JSON.stringify(r.body);
    };
    let refused: string | null = "The engine never got as far as its candidate.";
    await wait(h, 4);
    assert.equal(refused, null);
    const after = (await shown(h, team)).work("a");
    assert.deepEqual([after.reservedFor, after.revision !== after.approvedRevision, kinds(await acts())], [team.worker, true, []]);

    // The owner approves the edit, under a policy with a few minutes left. Those run out while the engine looks.
    during = null;
    await h.owner.setAutonomy(run.id, 1, { minutes: 5, workers: [spare], graceMinutes: 1 });
    const until = Number((await h.owner.autonomy(run.id)).policy?.until);
    let late = 0;
    during = async () => {
      late++;
      if (h.now() < until) h.advance(until - h.now() + 1);
    };
    await h.owner.act("approve-task", "POST", "/api/v1/working-state/runs", { action: "approve-task", task: task.task, revision: after.revision });
    await wait(h, 4);
    const view = await h.owner.autonomy(run.id);
    assert.ok(late > 0, "the engine got as far as its candidate again");
    assert.deepEqual([kinds(view.acts), view.why, (await shown(h, team)).work("a").reservedFor], [[], "expired", team.worker]);
  }));

test("Team autonomy: a run whose leader the owner removed stays as the owner left it", () =>
  rehearse(async (h) => {
    const team = await setUpTeam(h, { firstContactApproval: false });
    const standby = await another(h, team, STEADY, SECOND, "Standby leader", leader({ plan: (goal) => teamPlan(goal, team) }));
    // The leader never answers with a plan: the request for one waits.
    h.agents.script(team.leader, async () => {});
    const run = await h.owner.startRun(team.project, GOAL, team.leads, undefined, { minutes: 600, graceMinutes: 1, standby: [standby, team.leader] });
    await h.settle();
    await h.owner.act("remove-designation", "POST", "/api/v1/working-state/designations", { action: "remove", designation: team.leads });
    h.agents.close(team.leader);
    await wait(h, 10);
    const view = await h.owner.autonomy(run.id);
    const led = (await shown(h, team)).run;
    assert.deepEqual([view.acts.length, led.leaderSession, led.state], [0, null, "running"]);
  }));
