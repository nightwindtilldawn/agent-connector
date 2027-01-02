// A worker delegation when its leader goes away (docs/team-workers.md, "When the leader changes"), rehearsed with test
// agents and a real engine. The owner gives the leader of a workstream's run a delegation for one task, and the leader
// is gone before it used it. Where the owner ticked it, the session the run's own policy makes the leader takes the
// worker under the same delegation. Without the tick, or where the owner names the next leader, it ends as before.
// No agent is a real one, the ledger is a temporary one and no provider is called.
import "./homes.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import type { PlanProposal } from "../../src/api-types.ts";
import type { Script, ToolAnswer } from "./agents.ts";
import { SECOND } from "./checks.ts";
import { type Harness, rehearse, STEADY } from "./harness.ts";
import { leader, worker } from "./scripts.ts";
import { chainIn, twoStreams } from "./streams.ts";
import { TEAM_LEADER } from "./team.ts";

const THIRD = "eeeeeeee-0000-4000-8000-000000000005";
const WORKERS = "/api/v1/workbench/team-workers";

/**
 * Search's run with a plan of two tasks: a, which its worker does at once, and d, which names nobody. The first leader
 * only plans. The one that leads after it takes the spare session for task d, if its delegation lets it.
 */
async function delegated(h: Harness, continues: boolean) {
  const { owner } = h;
  const s = await twoStreams(h);
  owner.phase = "setup";
  await owner.settings(s.project, { mode: "allow", acceptance: "owner-after-review", team: "ask", offers: "designated" });
  owner.phase = "run";
  const open = (id: string, title: string, script: Script) => h.agents.open(STEADY.id, id, { workspace: h.project, title, script });
  const spare = open(THIRD, "Spare worker", worker());
  const second = open(SECOND, "Second leader", async () => {});
  await h.tick();
  const plan = (): PlanProposal => {
    const chain = chainIn(s.search, ["a", "d"], s.workA, s.seesA);
    const [a, d] = chain.tasks;
    const { agent: _nobody, ...slot } = d!;
    return { ...chain, tasks: [a!, { ...(slot as (typeof chain.tasks)[number]), dependencies: [] }] };
  };
  h.agents.script(s.leadA, leader({ plan }));
  h.agents.script(s.workA, worker({ runsTests: { a: 3 } }));
  // What each session that asked was answered about the delegation, in order.
  const answers: Array<{ by: string; did: string; answer: ToolAnswer["result"] }> = [];
  const asks =
    (me: string, as?: () => string): Script =>
    async (turn) => {
      const run = (await turn.call("list_tasks")).result?.run;
      const designation = as?.() ?? run?.designation;
      if (!designation) return;
      const scope = { run: started.id, designation, task: d, revision: h.parts.workingState.task(d)!.revision };
      const note = async (did: string, args: Record<string, unknown>) => {
        const answer = (await turn.call("team_workers", { ...args, ...scope })).result;
        answers.push({ by: me, did, answer });
        return answer;
      };
      const list = await note("list", { action: "list" });
      if (list?.workers?.includes(spare)) await note("assign", { action: "assign", worker: spare, grant: list.grant, request: "take-d" });
    };
  h.agents.script(second, asks(second));
  const policy = { minutes: 600, graceMinutes: 1, standby: [second], workstreamHandoff: { role: TEAM_LEADER, endOpen: true } };
  const started = await s.start(s.search, "Make search find a and d.", 40, policy);
  await h.settle({ idleAdvances: 0 });
  const { card } = await owner.plans(started.id);
  assert.ok(card, "the leader's plan waits for the owner");
  const first = (await s.runs()).find((r) => r.id === started.id)!.leader!;
  // The leader has read that its plan is approved before the owner delegates and it goes away.
  await owner.approvePlan(card.plan);
  await h.settle({ idleAdvances: 0 });
  const d = (h.parts.db.prepare("SELECT task FROM team_run_tasks WHERE run = ? AND key = 'd'").get(started.id) as { task: string }).task;
  const view = await owner.act("view-workers", "POST", WORKERS, { action: "view", run: started.id });
  const slot = (view.tasks as Array<{ task: string; revision: number; binding: string }>).find((t) => t.task === d)!;
  await owner.act("grant-workers", "POST", WORKERS, {
    action: "grant",
    run: started.id,
    task: d,
    revision: slot.revision,
    designation: first,
    binding: slot.binding,
    replace: null,
    reuse: [spare],
    choices: [],
    minutes: 60,
    simultaneous: 1,
    total: 1,
    ...(continues && { continues: true }),
  });
  const grant = () => ({ ...h.parts.db.prepare("SELECT * FROM team_worker_grants WHERE run = ?").get(started.id) }) as Record<string, unknown>;
  const led = () => h.parts.teamRuns.run(started.id);
  /** Time passes until the run is led by another session than the first, or for ten minutes. */
  const handedOn = async () => {
    for (let i = 0; i < 10 && (led()?.leader ?? first) === first; i++) {
      h.advance(60_000);
      await h.settle({ idleAdvances: 0 });
    }
    return led()?.leader;
  };
  const passedOn = () => h.parts.db.prepare("SELECT detail FROM team_run_events WHERE run = ? AND action = 'worker-grant-passed'").all(started.id).length;
  return { s, run: started.id, spare, second, d, first, grant, led, handedOn, passedOn, answers, asks };
}

test("Delegation: where the owner ticked it, the session the policy makes the leader takes the worker under the same delegation, and the former leader is refused when it returns", () =>
  rehearse(async (h) => {
    const t = await delegated(h, true);
    const before = t.grant();
    h.agents.close(t.s.leadA);
    const next = await t.handedOn();
    assert.equal(t.led()?.leaderSession, t.second);
    // The same delegation, with its end and its bounds: only whose it is has changed, and the engine says so once.
    assert.deepEqual({ ...t.grant(), leader: before.leader, binding: before.binding }, before);
    assert.deepEqual([t.grant().leader, t.grant().revoked, t.passedOn()], [next, null, 1]);
    assert.equal((await h.owner.autonomy(t.run)).acts.filter((a) => a.kind === "failover").length, 1);
    await h.settle();
    assert.deepEqual(
      t.answers.slice(0, 2).map((a) => [a.by, a.did, a.answer?.ok, a.answer?.grant ?? a.answer?.state]),
      [
        [t.second, "list", true, before.id],
        [t.second, "assign", true, "assigned"],
      ],
    );
    assert.deepEqual(
      h.parts.db
        .prepare("SELECT session FROM work_claims WHERE task = ?")
        .all(t.d)
        .map((c) => c.session),
      [t.spare],
    );

    // The former leader is there again, and asks under the designation it had and under the one that leads now.
    for (const designation of [t.first, String(next)]) {
      const had = t.answers.length;
      h.agents.script(
        t.s.leadA,
        t.asks(t.s.leadA, () => designation),
      );
      h.agents.reopen(t.s.leadA);
      await h.owner.say(t.s.leadA, "Go on with the run.");
      await h.settle({ idleAdvances: 0 });
      const mine = t.answers.slice(had).filter((a) => a.by === t.s.leadA);
      assert.ok(mine.length && mine.every((a) => a.answer?.ok !== true), JSON.stringify(mine));
    }
    assert.equal(Number(h.parts.db.prepare("SELECT count(*) AS n FROM team_worker_requests WHERE run = ?").get(t.run)?.n), 1);
  }));

test("Delegation: without the tick it ends with its leader, also where the run's own policy names the next one", () =>
  rehearse(async (h) => {
    const t = await delegated(h, false);
    h.agents.close(t.s.leadA);
    await t.handedOn();
    assert.equal(t.led()?.leaderSession, t.second);
    assert.deepEqual([t.grant().revoked !== null, t.grant().leader, t.passedOn()], [true, t.first, 0]);
    await h.settle({ idleAdvances: 0 });
    assert.ok(t.answers.length && t.answers.every((a) => a.by === t.second && a.did === "list" && a.answer?.mode === "owner"), JSON.stringify(t.answers));
  }));

test("Delegation: a leader the owner names doesn't get it, ticked or not, and neither does anybody once the policy is withdrawn", () =>
  rehearse(async (h) => {
    const t = await delegated(h, true);
    // No policy stands: the gone leader keeps the run, and the delegation stays what it was, its own.
    await h.owner.withdrawAutonomy(t.run, 1);
    h.agents.close(t.s.leadA);
    await t.handedOn();
    assert.deepEqual([t.led()?.leader, t.grant().leader, t.grant().revoked], [t.first, t.first, null]);
    // The owner gives the role to the same session the policy would have named.
    await t.s.grant(t.s.search, t.second, TEAM_LEADER);
    assert.equal(t.led()?.leaderSession, t.second);
    assert.deepEqual([t.grant().revoked !== null, t.grant().leader, t.passedOn()], [true, t.first, 0]);
  }));
