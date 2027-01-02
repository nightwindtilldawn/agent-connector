// The readiness check for leaving a run unattended (docs/team-overnight.md), read from a real engine with test agents:
// what it names for a run as it stands, that reading it changes nothing, who may read it, what a workstream's leader
// is told of it, and that it says a cause in the words the morning report says it in. Which line each cause gives is
// tested over readers that answer what the test says (test/team-overnight.test.ts).
import "./homes.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import type { OvernightReadiness } from "../../src/api-types.ts";
import { leadersPart } from "../../src/team-overnight.ts";
import { roleTemplates } from "../../src/working-roles.ts";
import { SECOND } from "./checks.ts";
import { type Harness, rehearse, STEADY } from "./harness.ts";
import { leader, reviewer } from "./scripts.ts";
import { chainIn, night, twoStreams } from "./streams.ts";
import { GOAL, setUpTeam, shown, type Team } from "./team.ts";

const THIRD = "eeeeeeee-0000-4000-8000-000000000005";
const ARBITER = roleTemplates().find((r) => r.actions.includes("arbitrate"))!.id;
const PATH = "/api/v1/working-state/overnight";
const of = (run: string) => `${PATH}?run=${encodeURIComponent(run)}`;
const check = (h: Harness, run: string): Promise<OvernightReadiness> => h.owner.read(of(run));
const ids = (c: OvernightReadiness, when?: string) => c.lines.filter((l) => !when || l.when === when).map((l) => l.id);
const lineOf = (c: OvernightReadiness, id: string) => c.lines.find((l) => l.id === id);
const report = async (h: Harness, project: string): Promise<string> =>
  (await h.owner.read(`/api/v1/working-state/report?project=${encodeURIComponent(project)}&hours=24`)).text;

/** Every row of every table of the ledger, as text: what a read must leave exactly as it was. */
function ledger(h: Harness): Record<string, string> {
  const { db } = h.parts;
  const tables = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all() as Array<{ name: string }>).map((t) => t.name);
  return Object.fromEntries(tables.map((t) => [t, JSON.stringify(db.prepare(`SELECT * FROM "${t}"`).all())]));
}

/** The goal with what the run may do without asking, and the leader's plan, which the owner approves when the test says. */
async function begin(h: Harness, team: Team, autonomy?: Record<string, unknown>, turnLimit = 40) {
  const run = await h.owner.startRun(team.project, GOAL, team.leads, turnLimit, autonomy);
  await h.settle();
  const { card } = await h.owner.plans(run.id);
  assert.ok(card, "the leader's plan waits for the owner");
  return {
    run,
    approve: async () => {
      await h.owner.approvePlan(card.plan);
      await h.settle({ idleAdvances: 0 });
    },
  };
}

/** A browser page signed in through the app's own pairing: an owner's page, and not the desktop app. */
async function page(h: Harness) {
  const bind = "b".repeat(64);
  const { body: link } = await h.workbench("POST", "/api/v1/workbench/pair-codes");
  const paired = await fetch(`${h.url}/api/v1/workbench/pair`, {
    method: "POST",
    headers: { origin: h.url, "content-type": "application/json" },
    body: JSON.stringify({ code: link.code, bind }),
  });
  assert.equal(paired.status, 200);
  const cookie = String(paired.headers.get("set-cookie")).split(";")[0];
  return async (path: string) => {
    const res = await fetch(`${h.url}${path}`, { headers: { cookie, "x-workbench-bind": bind, origin: h.url } });
    return { status: res.status, body: (await res.json()) as Record<string, any> };
  };
}

/** One more session that is there, opened before any run. With roles, the owner designates it as part of the setup. */
async function another(h: Harness, team: Team, id: string, title: string, roles: string[] = []): Promise<string> {
  const key = h.agents.open(STEADY.id, id, { workspace: h.project, title, script: reviewer() });
  await h.tick();
  h.owner.phase = "setup";
  for (const r of roles) await h.owner.designate(team.project, key, r);
  h.owner.phase = "run";
  return key;
}

test("Unattended check: it names what stops a run as the run stands, each line only while its cause is there", () =>
  rehearse(async (h) => {
    const team = await setUpTeam(h, { firstContactApproval: false, worker: { runsTests: { a: 60 } } });
    // A second session that could lead and could stand in: the owner lists it for both.
    const standby = await another(h, team, SECOND, "Standby");
    const { run, approve } = await begin(h, team, { minutes: 600, workers: [standby], reviewers: "any", standby: [standby], reviewRounds: 2 });

    // Before the owner approved the plan, that is what stops it, and it is said first.
    let c = await check(h, run.id);
    assert.deepEqual([c.goesOn, c.first?.id, ids(c, "now")], ["no", "plan-waits", ["plan-waits"]]);
    await approve();

    // The night's own conditions, read before it: nothing stops the run now. The policy ends at its time, with three
    // tasks open. The engine has somebody to lead and to stand in, and nobody else to review or to rule.
    c = await check(h, run.id);
    const policy = (await h.owner.autonomy(run.id)).policy!;
    assert.deepEqual([c.goesOn, c.first?.id, c.first?.at, c.open, c.window], ["yes", "policy-ends", policy.until, 3, policy.until]);
    assert.deepEqual(ids(c, "now"), []);
    assert.deepEqual(ids(c, "if"), ["turns-run-out", "policy-steps", "claims-kept", "reviewer-none", "arbiter-none", "stopped-kept"]);
    assert.deepEqual(ids(c, "unknown"), []);
    assert.deepEqual(
      [lineOf(c, "succession-ready")?.session, lineOf(c, "reviewer-none")?.keys, lineOf(c, "arbiter-none")?.keys],
      [standby, ["a", "b", "c"], ["a", "b", "c"]],
    );
    const used = (await shown(h, team)).run.turnsUsed;
    assert.equal(lineOf(c, "turns-run-out")?.says, `${40 - used} of 40 turns are left. When they are used the run stops: nobody but you raises its limit.`);

    // The owner gives a third session a reviewer's role and the arbiter's: both lines are gone. In their place is what
    // is true of any arbiter under a policy that lets the run wake none: it gets no turn. Nothing else moved.
    await another(h, team, THIRD, "Third", ["reviewer", ARBITER]);
    c = await check(h, run.id);
    assert.deepEqual(ids(c, "if"), ["turns-run-out", "policy-steps", "claims-kept", "arbiter-own-turn", "stopped-kept"]);
    // And lets a gone worker's claim be ended.
    await h.owner.setAutonomy(run.id, 1, { minutes: 600, workers: [standby], reviewers: "any", standby: [standby], reviewRounds: 2, endGoneClaims: true });
    assert.deepEqual(ids(await check(h, run.id), "if"), ["turns-run-out", "policy-steps", "arbiter-own-turn", "stopped-kept"]);

    // Paused: said first, and no longer once the owner resumed it.
    await h.owner.pauseRun(run.id);
    c = await check(h, run.id);
    assert.deepEqual([c.goesOn, c.first?.id], ["no", "run-paused"]);
    await h.owner.resumeRun(run.id);
    assert.equal(lineOf(await check(h, run.id), "run-paused"), undefined);

    // Agent messaging turned off in Settings: nobody can be woken. Said until it is on again.
    await h.owner.messagingPolicy({ enabled: false });
    c = await check(h, run.id);
    assert.deepEqual([c.goesOn, c.first?.id, ids(c, "now")], ["no", "messaging-off", ["messaging-off"]]);
    await h.owner.messagingPolicy({ enabled: true });
    assert.equal(lineOf(await check(h, run.id), "messaging-off"), undefined);

    // The standby closed: nobody would pass today, and the same session can stand in for nobody.
    h.agents.close(standby);
    await h.tick();
    c = await check(h, run.id);
    assert.deepEqual(ids(c, "if"), ["turns-run-out", "policy-steps", "succession-nobody", "worker-no-replacement", "arbiter-own-turn", "stopped-kept"]);
    assert.equal(lineOf(c, "succession-ready"), undefined);

    // The policy withdrawn: nothing is done without asking, which is one line, and none of what a policy would find.
    await h.owner.withdrawAutonomy(run.id, 2);
    c = await check(h, run.id);
    assert.deepEqual([c.goesOn, c.first?.id, c.window], ["no", "policy-withdrawn", null]);
    assert.deepEqual(ids(c, "if"), ["turns-run-out"]);

    // The leader gone as well: said once, as the leader.
    h.agents.close(team.leader);
    await h.tick();
    c = await check(h, run.id);
    assert.deepEqual(ids(c, "now"), ["policy-withdrawn", "leader-gone"]);
    assert.equal(lineOf(c, "leader-gone")?.session, team.leader);
  }));

test("Unattended check: reading it changes no row of the ledger and costs no turn, whoever reads it and however often", () =>
  rehearse(async (h) => {
    const team = await setUpTeam(h, { firstContactApproval: false, worker: { runsTests: { a: 60 } } });
    const standby = await another(h, team, SECOND, "Standby", ["reviewer", ARBITER]);
    const { run, approve } = await begin(h, team, {
      minutes: 600,
      workers: [standby],
      reviewers: "any",
      standby: [standby],
      succession: "familiar",
      reviewRounds: 2,
    });
    await approve();
    const browser = await page(h);
    const turns = h.agents.trace.length;
    const asked = h.agents.queued().length;
    const before = ledger(h);
    assert.ok(Object.keys(before).length > 50 && before.team_runs!.includes(run.id), "the whole ledger is compared");

    const first = await check(h, run.id);
    for (let i = 0; i < 3; i++) await check(h, run.id);
    const seen = await browser(of(run.id));
    // The run's leader reads its part of the same check with its status: read here as that call reads it.
    const part = leadersPart((await h.parts.overnight(run.id))!);
    assert.deepEqual([seen.status, seen.body.lines.map((l: { id: string }) => l.id)], [200, ids(first)]);
    assert.ok((part.lines as unknown[]).length > 0);

    assert.deepEqual(ledger(h), before);
    assert.deepEqual(
      [h.agents.trace.length, h.agents.queued().length, (await shown(h, team)).run.turnsUsed],
      [turns, asked, h.parts.teamRuns.run(run.id)!.turnsUsed],
    );
    assert.equal(h.parts.teamRuns.run(run.id)!.turnsUsed, JSON.parse(before.team_runs!)[0].turns_used);
    // A reading allowed nothing: the policy's steps are where they were, and nobody was named for anything.
    assert.deepEqual((await h.owner.autonomy(run.id)).acts, []);
  }));

test("Unattended check: the route answers who the run's own view answers, and says so where there is nothing to answer", () =>
  rehearse(async (h) => {
    const team = await setUpTeam(h, { firstContactApproval: false });
    const { run } = await begin(h, team, { minutes: 600 });
    // Nobody without the workbench credential, as for every working-state read.
    const bare = await fetch(`${h.url}${of(run.id)}`);
    const policy = await fetch(`${h.url}/api/v1/working-state/autonomy?run=${encodeURIComponent(run.id)}`);
    assert.deepEqual([bare.status, bare.status], [policy.status, 401]);
    // A run has to be named, and to be there.
    assert.deepEqual([(await h.workbench("GET", PATH)).status, (await h.workbench("GET", of("no-such-run"))).status], [400, 404]);
    // It is a read: there is nothing to send it.
    assert.notEqual((await h.workbench("POST", PATH, { run: run.id })).status, 200);
    // An owner's browser reads it as the desktop app does.
    const browser = await page(h);
    const [app, web] = [await check(h, run.id), await browser(of(run.id))];
    assert.deepEqual([web.status, web.body.lines, web.body.goesOn], [200, app.lines, app.goesOn]);
    assert.deepEqual([(await browser(PATH)).status, (await browser(of("no-such-run"))).status], [400, 404]);
  }));

test("Unattended check: what stops a run is said in the words the morning report says it in", () =>
  rehearse(async (h) => {
    const team = await setUpTeam(h, { firstContactApproval: false, worker: { runsTests: { a: 60 } } });
    const { run, approve } = await begin(h, team, { minutes: 600 });
    // A plan that waits, and agent messaging turned off: neither is a task or a pause, and the report says both.
    await h.owner.messagingPolicy({ enabled: false });
    const before = await check(h, run.id);
    assert.deepEqual(ids(before, "now"), ["messaging-off", "plan-waits"]);
    const early = await report(h, team.project);
    assert.match(early, /## Waits for you\n\n- Project run: Messages between agents are off/);
    for (const l of before.lines.filter((x) => x.when === "now")) assert.ok(early.includes(`\n- Project run: ${l.says} ${l.can}\n`), l.says);
    await h.owner.messagingPolicy({ enabled: true });
    // The worker is gone before its first task is offered: nobody may stand in, so the task comes to the owner.
    h.agents.close(team.worker);
    await approve();
    for (let i = 0; i < 12; i++) {
      h.advance(60_000);
      await h.settle({ idleAdvances: 0 });
    }
    let c = await check(h, run.id);
    const waits = c.lines.filter((l) => l.id === "task-waits");
    assert.ok(waits.length >= 1, JSON.stringify(c.lines.map((l) => [l.when, l.id, l.says])));
    let text = await report(h, team.project);
    for (const l of waits) assert.ok(text.includes(`\n- ${l.says}\n`), l.says);

    // Paused, and then at its turn limit: the report's line is the check's line with what the owner can do.
    await h.owner.pauseRun(run.id);
    c = await check(h, run.id);
    text = await report(h, team.project);
    const paused = lineOf(c, "run-paused")!;
    assert.deepEqual([paused.says, paused.can], ["Project run: paused.", "It goes on when you resume it."]);
    assert.ok(text.includes(`\n- ${paused.says} ${paused.can}\n`));
    await h.owner.resumeRun(run.id);
    const used = h.parts.teamRuns.run(run.id)!.turnsUsed;
    await h.owner.limitRun(run.id, used);
    c = await check(h, run.id);
    text = await report(h, team.project);
    const limit = lineOf(c, "turn-limit")!;
    assert.equal(limit.says, `Project run: every turn of its limit is used (${used} of ${used}) and work is left.`);
    assert.ok(text.includes(`\n- ${limit.says} ${limit.can}\n`));
    assert.equal(lineOf(c, "turns-run-out"), undefined);

    // A policy that no longer stands.
    await h.owner.withdrawAutonomy(run.id, 1);
    c = await check(h, run.id);
    text = await report(h, team.project);
    assert.equal(lineOf(c, "policy-withdrawn")?.says, "Policy: doesn't stand (withdrawn), 0 acts used.");
    assert.ok(text.includes(`\n${lineOf(c, "policy-withdrawn")!.says}\n`));
  }));

test("Unattended check: a workstream's leader reads its own run's part with its status, and nothing of another workstream", () =>
  rehearse(async (h) => {
    const { project, search, billing, leadA, leadB, workA, workB, seesA, seesB, start, runs } = await twoStreams(h);
    // Each leader plans its workstream, and at every turn after reads its status, and tries the other run's as well.
    const statuses: Record<string, Array<Record<string, any>>> = { [leadA]: [], [leadB]: [] };
    const others: Array<Record<string, any>> = [];
    const other: Record<string, string> = {};
    const leads = (me: string, scope: string, keys: string[], works: string, sees: string) => {
      const plans = leader({ plan: () => chainIn(scope, keys, works, sees) });
      h.agents.script(me, async (turn) => {
        await plans(turn);
        const run = (await turn.call("list_tasks")).result?.run;
        if (!run || run.needsPlan) return;
        const mine = await turn.call("team_run", { action: "status", run: run.id, designation: run.designation });
        if (mine.ok) statuses[me]!.push(mine.result);
        if (other[me]) others.push((await turn.call("team_run", { action: "status", run: other[me], designation: run.designation })).result);
      });
    };
    leads(leadA, search, ["s1", "s2"], workA, seesA);
    leads(leadB, billing, ["b1", "b2"], workB, seesB);
    const runA = await start(search, "Make search find s1 and s2.", 60, { minutes: 600, reviewers: "any", reviewRounds: 2 });
    const runB = await start(billing, "Bill for b1 and b2.", 5, { minutes: 300 });
    [other[leadA], other[leadB]] = [runB.id, runA.id];
    await h.settle();
    for (const run of [runA, runB]) {
      const { card } = await h.owner.plans(run.id);
      assert.ok(card, "each leader's plan waits for the owner");
      await h.owner.approvePlan(card.plan);
    }
    await night(h, 30, async () => {
      const b = (await runs()).find((r) => r.id === runB.id)!;
      return b.turnsUsed >= b.turnLimit && statuses[leadA]!.length > 0 && statuses[leadB]!.length > 0;
    });

    // Each leader's status carries the check of its own run: its own tasks' keys, its own window, no session's name.
    const [a, b] = [statuses[leadA]!.at(-1)!, statuses[leadB]!.at(-1)!];
    assert.ok(a?.unattended && b?.unattended, JSON.stringify([a, b]).slice(0, 400));
    const [policyA, policyB] = [(await h.owner.autonomy(runA.id)).policy!, (await h.owner.autonomy(runB.id)).policy!];
    assert.deepEqual([a.unattended.window, b.unattended.window], [policyA.until, policyB.until]);
    const keysOf = (status: Record<string, any>) => [...new Set((status.unattended.lines as Array<{ keys?: string[] }>).flatMap((l) => l.keys ?? []))].sort();
    for (const status of statuses[leadA]!)
      assert.ok(
        keysOf(status).every((k) => k === "s1" || k === "s2"),
        keysOf(status).join(),
      );
    for (const status of statuses[leadB]!)
      assert.ok(
        keysOf(status).every((k) => k === "b1" || k === "b2"),
        keysOf(status).join(),
      );
    assert.ok(statuses[leadA]!.some((s) => keysOf(s).length > 0));
    for (const [mine, foreign] of [
      [statuses[leadA]!, [runB.id, billing, "Billing", leadB, workB, seesB]],
      [statuses[leadB]!, [runA.id, search, "Search", leadA, workA, seesA]],
    ] as const)
      for (const word of [...foreign, leadA, leadB, workA, workB, seesA, seesB])
        assert.ok(!JSON.stringify(mine.map((s) => s.unattended)).includes(word), `a leader's read names ${word}`);
    for (const l of a.unattended.lines)
      assert.deepEqual(
        Object.keys(l).filter((k) => !["id", "when", "says", "at", "keys"].includes(k)),
        [],
      );
    // The other workstream's run is refused whole, as it always was: no part of its check comes with a refusal.
    assert.ok(others.length >= 2);
    for (const answer of others) assert.deepEqual([answer?.ok === true, answer?.unattended], [false, undefined], JSON.stringify(answer));

    // Billing used its five turns. Its own check and the morning report say that in the same words, and Search's
    // check says nothing of it.
    const [checkA, checkB] = [await check(h, runA.id), await check(h, runB.id)];
    const limit = lineOf(checkB, "turn-limit")!;
    assert.equal(limit.says, 'Workstream "Billing": every turn of its limit is used (5 of 5) and work is left.');
    assert.ok((await report(h, project)).includes(`\n- ${limit.says} ${limit.can}\n`));
    assert.deepEqual([checkB.goesOn, checkB.first?.id, lineOf(checkA, "turn-limit")], ["no", "turn-limit", undefined]);
    assert.ok(!JSON.stringify(checkA).includes("Billing") && !JSON.stringify(checkA).includes(runB.id));
    // A workstream's run is handed on only on the owner's word for it, which Billing's policy doesn't have.
    assert.equal(lineOf(checkB, "succession-off")?.when, "if");
  }));

/** The first test's team and policy: a standby that may lead and may stand in, and a worker's claim that may not be ended. */
async function standing(h: Harness) {
  const team = await setUpTeam(h, { firstContactApproval: false, worker: { runsTests: { a: 60 } } });
  const standby = await another(h, team, SECOND, "Standby");
  return { team, standby, ...(await begin(h, team, { minutes: 600, workers: [standby], reviewers: "any", standby: [standby], reviewRounds: 2 })) };
}

test("Unattended check: a wake-up that may or may not have arrived stops the run until it is settled, and is no line once it is", () =>
  rehearse(async (h) => {
    const { team, run, approve } = await standing(h);
    // The worker's client takes its wake-up in a way nobody can tell: it may have arrived or not.
    h.agents.faults.onDispatch = (session) => (session === team.worker ? "uncertain" : "take");
    await approve();
    const wake = (await h.owner.wakes(run.id)).find((w) => w.recipient === team.worker);
    assert.deepEqual([wake?.state, wake?.settledAt], ["uncertain", null]);
    assert.equal((await shown(h, team)).work("a").claim ?? null, null, "task a is offered, and nobody holds it");

    // Nothing more is sent to that session until it reads its tasks or the owner dismisses the wake-up: said first,
    // as what stops the run now, each time it is read, and reading it changes nothing. The worker's client is one that
    // is tied to its session by its first call, which it never made: whether it has its tools isn't known either.
    const before = ledger(h);
    for (let i = 0; i < 2; i++) {
      const c = await check(h, run.id);
      const line = lineOf(c, "wake-uncertain");
      assert.deepEqual(
        [c.goesOn, c.first?.id, line?.when, line?.session, line?.keys],
        ["no", "wake-uncertain", "now", team.worker, ["a"]],
        JSON.stringify(c.lines),
      );
      assert.deepEqual([ids(c, "unknown"), lineOf(c, "session-tools-unknown")?.session], [["session-tools-unknown"], team.worker]);
    }
    assert.deepEqual(ledger(h), before);

    // Delivery works again and the owner dismisses it: what it stood for is sent again, the worker takes its task,
    // and the check has no such line. What was dismissed is history.
    h.agents.faults.onDispatch = undefined;
    await h.owner.dismissWake(wake!.id);
    await h.settle();
    assert.equal((await shown(h, team)).work("a").claim?.session, team.worker);
    const c = await check(h, run.id);
    assert.deepEqual([c.goesOn, lineOf(c, "wake-uncertain"), ids(c, "now"), ids(c, "unknown")], ["yes", undefined, [], []], JSON.stringify(c.lines));
  }));

test("Unattended check: a session whose client no longer says which tools it has is said as not determined, not as fine", () =>
  rehearse(async (h) => {
    const { team, run, approve } = await standing(h);
    await approve();
    const { teamLeadership } = h.parts;
    const equipped = async () => (await teamLeadership.equipped(teamLeadership.targetOf(run.id)!, team.leader)).state;
    assert.deepEqual([await equipped(), (await check(h, run.id)).goesOn], ["met", "yes"]);

    // The leader's relay reports nothing more, as when it isn't connected while the session stays open, and what it
    // reported goes stale. The engine itself can no longer tell whether the leader has its tools.
    h.agents.reporting(team.leader, "nothing");
    h.advance(95_000);
    await h.agents.heartbeat(true);
    assert.equal(await equipped(), "unknown");
    let c = await check(h, run.id);
    const line = lineOf(c, "session-tools-unknown");
    assert.deepEqual([c.goesOn, ids(c, "now"), line?.when, line?.session], ["unknown", [], "unknown", team.leader], JSON.stringify(c.lines));

    // It reports again: nothing is undetermined.
    h.agents.reporting(team.leader, "current");
    await h.agents.heartbeat(true);
    c = await check(h, run.id);
    assert.deepEqual([await equipped(), c.goesOn, ids(c, "unknown")], ["met", "yes", []]);
  }));

test("Unattended check: a gone worker's task that it still holds waits for the owner where its claim may not be ended, and its other tasks don't", () =>
  rehearse(async (h) => {
    const { team, standby, run, approve } = await standing(h);
    await approve();
    const board = await shown(h, team);
    assert.deepEqual(
      ["a", "b", "c"].map((k) => board.work(k).claim?.session ?? null),
      [team.worker, null, null],
    );

    // The worker's session ends while it holds task a. Read before the engine's next pass: the policy lists somebody
    // who could stand in, and doesn't allow ending a gone worker's claim. So nobody is named for task a, which stops
    // there. Tasks b and c it holds nothing of: for them another session can be named.
    h.agents.close(team.worker);
    const read = async () => {
      const c = await check(h, run.id);
      return { c, kept: lineOf(c, "claim-kept-gone"), gone: lineOf(c, "session-gone") };
    };
    let { c, kept, gone } = await read();
    assert.deepEqual([c.goesOn, c.first?.id, ids(c, "now")], ["no", "claim-kept-gone", ["claim-kept-gone"]], JSON.stringify(c.lines));
    assert.deepEqual([kept?.keys, kept?.session], [["a"], team.worker]);
    assert.deepEqual([gone?.when, gone?.keys, gone?.session], ["if", ["b", "c"], team.worker]);
    assert.doesNotMatch(JSON.stringify([kept, lineOf(c, "claims-kept")]), /name another for its tasks once/);
    assert.equal(lineOf(c, "claims-kept"), undefined, "the claim that is kept is said once, as what stops the run now");

    // A pass later a wake-up waits for the closed session as well. The task's own line is still there.
    await h.tick();
    ({ c, kept } = await read());
    assert.deepEqual([c.goesOn, kept?.when, kept?.keys], ["no", "now", ["a"]]);

    // The owner lets a gone worker's claim be ended: the task is one the engine can name another for.
    await h.owner.setAutonomy(run.id, 1, { minutes: 600, workers: [standby], reviewers: "any", standby: [standby], reviewRounds: 2, endGoneClaims: true });
    ({ c, kept, gone } = await read());
    assert.deepEqual([kept, gone?.when, gone?.keys], [undefined, "if", ["a", "b", "c"]]);

    // And with the session back, nothing is said of it being gone.
    h.agents.reopen(team.worker);
    await h.tick();
    ({ c, kept, gone } = await read());
    assert.deepEqual([kept, gone], [undefined, undefined]);
  }));
