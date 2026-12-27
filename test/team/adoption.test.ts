// Adopting work that exists already (docs/team-adoption.md), rehearsed with test agents and a real engine: a task the
// owner made before any run, held and reported on by a session, joins a run as it is. Nothing of it is made again.
import "./homes.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Script } from "./agents.ts";
import { rehearse } from "./harness.ts";
import { leader, worker } from "./scripts.ts";
import { chainIn, night, twoStreams } from "./streams.ts";
import { finish, goalToPlan, setUpTeam } from "./team.ts";

const OLD = "old-report";

test("Team adoption: a workstream's run adopts nothing from outside its workstream, and another workstream's task stays where it is", () =>
  rehearse(async (h) => {
    const { owner } = h;
    const s = await twoStreams(h);
    h.agents.script(s.leadA, leader({ plan: () => chainIn(s.search, ["a"], s.workA, s.seesA) }));
    h.agents.script(s.leadB, leader({ plan: () => chainIn(s.billing, ["x"], s.workB, s.seesB) }));
    owner.phase = "setup";
    await owner.createTasks([
      { id: "loose", title: "A task of the whole project", objective: "Nobody's yet.", project: s.project, acceptance: ["Done"], evidence: [] },
    ]);
    owner.phase = "run";
    const runA = await s.start(s.search, "Make search find a.", 30);
    const runB = await s.start(s.billing, "Bill for x.", 30);
    await h.settle();
    for (const run of [runA, runB]) {
      const { card } = await owner.plans(run.id);
      assert.ok(card);
      await owner.approvePlan(card.plan);
    }
    // As the owner read each: its revision now, and nobody holding it.
    const adopt = async (run: string, task: string) => {
      const { revision } = h.parts.db.prepare("SELECT revision FROM work_tasks WHERE id = ?").get(task) as { revision: number };
      const r = await h.workbench("POST", "/api/v1/working-state/runs", { action: "adopt-task", run, task, revision: Number(revision), claim: null });
      return [r.status, r.body.code, r.body.error];
    };
    const taskOf = (run: string) => (h.parts.db.prepare("SELECT task FROM team_run_tasks WHERE run = ?").get(run) as { task: string }).task;
    // A task of the whole project isn't in the run's workstream: the owner delegates it there first, by their own act.
    assert.deepEqual(await adopt(runA.id, "loose"), [
      409,
      "scope",
      "That task isn't delegated to the run's workstream. Delegate it there first, then adopt it.",
    ]);
    // Billing's own task is a run's task already, and not Search's to take.
    assert.deepEqual((await adopt(runA.id, taskOf(runB.id))).slice(0, 2), [409, "in-run"]);
    assert.equal((h.parts.db.prepare("SELECT count(*) AS n FROM team_run_tasks WHERE run = ?").get(runA.id) as { n: number }).n, 1);
    assert.equal(h.parts.db.prepare("SELECT 1 FROM team_run_events WHERE action = 'adopt-task'").get(), undefined, "a refusal is no part of a run's history");
  }));

test("Team adoption: a task somebody asked to hold, and a task that isn't open, are not adopted", () =>
  rehearse(async (h) => {
    const { owner } = h;
    const team = await setUpTeam(h, { firstContactApproval: false });
    const { db } = h.parts;
    owner.phase = "setup";
    const loose = (id: string) => ({ id, title: `Task ${id}`, objective: "From before the run.", project: team.project, acceptance: ["Done"], evidence: [] });
    await owner.createTasks([loose("asked-for"), loose("dropped")]);
    // A session asks to hold one, and the owner hasn't answered.
    h.agents.script(team.worker, async (turn) => {
      const view = (await turn.call("list_tasks")).result;
      const task = (view?.tasks as Array<{ id: string; request?: unknown; claim?: unknown }> | undefined)?.find((t) => t.id === "asked-for");
      if (task && !task.claim && !task.request) await turn.call("claim_task", { task: "asked-for" });
    });
    await owner.say(team.worker, "There is work for you on the board.");
    await h.settle();
    assert.equal((db.prepare("SELECT count(*) AS n FROM work_claim_requests WHERE task = 'asked-for' AND state = 'pending'").get() as { n: number }).n, 1);
    // The owner drops the other.
    const board = ((await owner.board()).tasks as Array<{ id: string; revision: number }>).find((t) => t.id === "dropped");
    assert.ok(board);
    const dropped = await h.workbench("POST", "/api/v1/working-state/tasks", {
      action: "update",
      task: { ...loose("dropped"), status: "cancelled" },
      expectedRevision: board.revision,
    });
    assert.equal(dropped.status, 200, JSON.stringify(dropped.body));

    owner.phase = "run";
    h.agents.script(team.worker, worker());
    const { run, card } = await goalToPlan(h, team);
    await owner.approvePlan(card.plan);
    const adopt = async (task: string) => {
      const { revision } = db.prepare("SELECT revision FROM work_tasks WHERE id = ?").get(task) as { revision: number };
      const r = await h.workbench("POST", "/api/v1/working-state/runs", { action: "adopt-task", run: run.id, task, revision: Number(revision), claim: null });
      return [r.status, r.body.code, r.body.error];
    };
    assert.deepEqual(await adopt("asked-for"), [
      409,
      "busy",
      "An offer of that task or a request to hold it is still open. Answer it first, then adopt the task.",
    ]);
    assert.deepEqual((await adopt("dropped")).slice(0, 2), [409, "invalid"]);
    assert.equal((db.prepare("SELECT count(*) AS n FROM team_run_tasks WHERE task IN ('asked-for', 'dropped')").get() as { n: number }).n, 0);
    assert.equal(db.prepare("SELECT 1 FROM team_run_events WHERE action = 'adopt-task'").get(), undefined);
    // The request is as it was: the owner's to answer by its own path.
    assert.equal((db.prepare("SELECT count(*) AS n FROM work_claim_requests WHERE task = 'asked-for' AND state = 'pending'").get() as { n: number }).n, 1);
  }));

test("Team adoption: a task under way joins a run as it is, with its holder, its claim and its history, and is finished there once", () =>
  rehearse(async (h) => {
    const { owner } = h;
    const team = await setUpTeam(h, { firstContactApproval: false });
    const { db } = h.parts;
    const rows = <T>(sql: string, ...args: string[]) => db.prepare(sql).all(...args) as T[];
    // What the owner read of the task goes with every try: its revision and the claim on it. Set once it is held.
    let read: Record<string, unknown> = {};
    const adopt = (body: Record<string, unknown>) => h.workbench("POST", "/api/v1/working-state/runs", { action: "adopt-task", ...read, ...body });

    // Before any run: the owner's own task, taken with the owner's approval, and reported on by its holder.
    owner.phase = "setup";
    await owner.createTasks([
      {
        id: OLD,
        title: "Finish the old report",
        objective: "The report that was begun last week.",
        project: team.project,
        acceptance: ["It names the year", "It names who wrote it"],
        evidence: [],
      },
      { id: "untouched", title: "Something else", objective: "Not for this run.", project: team.project, acceptance: ["Done"], evidence: [] },
    ]);
    let noted = false;
    const begins: Script = async (turn) => {
      const view = (await turn.call("list_tasks")).result;
      const task = (view?.tasks as Array<{ id: string; request?: unknown; claim?: { id?: string } | null }> | undefined)?.find((t) => t.id === OLD);
      if (!task) return;
      if (task.claim?.id && !noted) {
        const said = await turn.call("report_progress", { claim: task.claim.id, progress: "in_progress", note: "Half of it is written." });
        noted = said.ok && said.result?.ok === true;
      } else if (!task.claim && !task.request) await turn.call("claim_task", { task: OLD });
    };
    h.agents.script(team.worker, begins);
    await owner.say(team.worker, "There is work for you on the board.");
    await h.settle();
    const asked = ((await owner.board()).tasks as any[]).find((t) => t.id === OLD).requests[0];
    assert.ok(asked, "the session asked for the task");
    await owner.approveRequest(asked.id);
    await owner.say(team.worker, "You hold the task now.");
    await h.settle();
    assert.equal(noted, true);
    const [claim] = rows<{ id: string; session: string; state: string; notes: number }>(
      "SELECT id, session, state, notes FROM work_claims WHERE task = ?",
      OLD,
    );
    assert.deepEqual({ ...claim }, { id: claim.id, session: team.worker, state: "active", notes: 1 });
    const history = () => rows<{ seq: number; action: string }>("SELECT seq, action FROM work_events WHERE task = ? ORDER BY seq", OLD);
    const before = history();
    const revision = Number((db.prepare("SELECT revision FROM work_tasks WHERE id = ?").get(OLD) as { revision: number }).revision);
    read = { revision, claim: claim.id };

    // The run: one goal, one plan. From here the worker is the rehearsal's ordinary worker.
    owner.phase = "run";
    h.agents.script(team.worker, worker());
    const { run, card } = await goalToPlan(h, team);
    // Before the plan is approved nothing is adopted.
    const early = await adopt({ run: run.id, task: OLD, reviewer: team.reviewer });
    assert.deepEqual([early.status, early.body.code], [409, "no-plan"]);
    await owner.approvePlan(card.plan);

    // What is refused, each leaving nothing behind.
    const refused = async (body: Record<string, unknown>) => {
      const r = await adopt({ run: run.id, ...body });
      return [r.status, r.body.code];
    };
    assert.deepEqual(await refused({ task: "no-such-task" }), [409, "unknown"]);
    assert.deepEqual(await refused({ task: OLD, agent: team.leader }), [409, "busy"], "its holder keeps it");
    assert.deepEqual(await refused({ task: OLD, reviewer: team.worker }), [409, "independent-review"], "its holder doesn't review it");
    assert.deepEqual(await refused({ task: OLD, key: "a" }), [409, "invalid"], "a key of the plan's own");
    assert.deepEqual(await refused({ task: OLD, key: "Not A Key" }), [409, "invalid"]);
    // The owner adopts what they read, and nothing else: another revision, another holder or none, or neither said.
    assert.deepEqual(await refused({ task: OLD, revision: revision + 1 }), [409, "stale-revision"]);
    assert.deepEqual(await refused({ task: OLD, claim: null }), [409, "stale"], "read as held by nobody, and somebody holds it");
    assert.deepEqual(await refused({ task: OLD, claim: "another-claim" }), [409, "stale"]);
    assert.deepEqual(await refused({ task: OLD, revision: undefined }), [409, "invalid"]);
    assert.deepEqual(await refused({ task: OLD, claim: undefined }), [409, "invalid"], "no claim is said as null, never left out");
    assert.equal(rows("SELECT 1 FROM team_run_tasks WHERE task = ?", OLD).length, 0);
    assert.deepEqual(history(), before, "a refusal writes nothing about the task");

    // The owner adopts it: one act. Its holder is the session the run names for it.
    const adopted = (
      await owner.act("adopt-task", "POST", "/api/v1/working-state/runs", {
        action: "adopt-task",
        run: run.id,
        task: OLD,
        ...read,
        reviewer: team.reviewer,
      })
    ).result;
    assert.deepEqual(
      { task: adopted.task, key: adopted.key, agent: adopted.agent, reviewer: adopted.reviewer, revision: adopted.revision },
      { task: OLD, key: "adopted-1", agent: team.worker, reviewer: team.reviewer, revision },
    );
    assert.deepEqual(await refused({ task: OLD }), [409, "in-run"], "a task belongs to one run");

    await night(h, 240, async () => (await owner.runs(team.project))[0]?.state === "ended");
    const end = await finish(h, team.project);
    const stood = (await owner.runs(team.project))[0];
    assert.equal(
      end.run?.state,
      "ended",
      JSON.stringify({
        turns: [stood.turnsUsed, stood.turnLimit],
        work: stood.work.map((w) => [w.key, w.status, w.needsOwner, w.claim?.session, w.proposal?.state]),
        wakes: (await owner.wakes(stood.id)).map((w) => [w.recipient, w.state, w.hold]),
      }),
    );
    assert.equal(end.run?.reason, "completed");
    assert.deepEqual(end.ownerActions, ["start-run", "approve-plan", "adopt-task"]);
    assert.deepEqual(
      end.tasks.map((t) => `${t.id.split("-").at(-1)}:${t.status}`).sort(),
      ["a:done", "b:done", "c:done", "report:done", "untouched:open"],
      "the adopted task is finished with the plan's own, and the other task is as the owner left it",
    );

    // Nothing was made again: the same task at its id, and the one claim it had, now completed.
    assert.equal(rows("SELECT 1 FROM work_tasks WHERE json_extract(body, '$.title') = 'Finish the old report'").length, 1);
    assert.deepEqual(
      rows<{ id: string; session: string; state: string }>("SELECT id, session, state FROM work_claims WHERE task = ?", OLD).map((c) => ({ ...c })),
      [{ id: claim.id, session: team.worker, state: "completed" }],
    );
    assert.equal(rows("SELECT 1 FROM work_proposals WHERE task = ?", OLD).length, 1, "one completion proposal");
    // Its history from before the run is there, in its place, and the adoption is one line of it.
    const after = history();
    assert.deepEqual(after.slice(0, before.length), before);
    assert.equal(after.filter((e) => e.action === "adopt-task").length, 1);
    // It was completed as the run's task: by the engine, on the reviewer's verdict given after the adoption.
    const done = end.completions.find((c) => c.task === OLD);
    assert.deepEqual(
      { by: done?.by, holders: done?.holders, counting: done?.counting },
      { by: "engine", holders: [team.worker], counting: [{ session: team.reviewer, verdict: "approved" }] },
    );
    // The run's own record of it says where it came from.
    const [event] = rows<{ actor: string; detail: string }>("SELECT actor, detail FROM team_run_events WHERE run = ? AND action = 'adopt-task'", run.id);
    assert.equal(event.actor, "owner");
    assert.deepEqual(JSON.parse(event.detail).claim, claim.id);
  }));
