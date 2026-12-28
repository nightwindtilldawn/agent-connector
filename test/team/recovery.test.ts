// Background waits and recovery (docs/team-recovery.md), rehearsed with test agents and a real engine: a holder that
// started something that finishes by itself is left alone until it is due, is woken for its task then, and none of
// that is lost when the engine restarts.
import "./homes.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import type { ToolAnswer } from "./agents.ts";
import { lines, verdicts, VERDICTS } from "./checks.ts";
import { type Harness, rehearse } from "./harness.ts";
import { worker } from "./scripts.ts";
import { finish, GOAL, goalToPlan, problems, setUpTeam, shown, sideBySide, type Team } from "./team.ts";

/** Lets time pass in the engine, a minute at a time, with its timers run after each. */
async function wait(h: Harness, minutes: number) {
  for (let i = 0; i < minutes; i++) {
    h.advance(60_000);
    await h.settle({ idleAdvances: 0 });
  }
}

/** The owner's two steps, with no time passing by itself after the second. */
async function begin(h: Harness, team: Team) {
  const { run, card } = await goalToPlan(h, team);
  await h.owner.approvePlan(card.plan);
  await h.settle({ idleAdvances: 0 });
  return run;
}

const turnsOf = (h: Harness, session: string) => h.agents.trace.filter((t) => t.session === session).length;
const waitsOf = (h: Harness) =>
  (h.parts.db.prepare("SELECT kind, how, (until - began) / 60000 AS minutes FROM team_waits ORDER BY id").all() as Array<Record<string, unknown>>).map((r) => ({
    ...r,
  }));
const stalls = (h: Harness) => Number((h.parts.db.prepare("SELECT count(*) AS n FROM team_stalls").get() as { n: number }).n);

test("Team recovery: a worker that waits on its tests is left alone, isn't a stall, and is woken for its task when they are due", () =>
  rehearse(async (h) => {
    const team = await setUpTeam(h, { firstContactApproval: false, worker: { runsTests: { a: 20 } } });
    await begin(h, team);
    // It accepted task a, started its tests, said so and ended its turn.
    const started = (await shown(h, team)).work("a");
    assert.deepEqual([started.claim?.state, started.waits, started.listed, started.background?.kind], ["active", "background", null, "tests"]);
    assert.equal(started.background && Math.round((started.background.until - h.now()) / 60_000), 20);
    const before = turnsOf(h, team.worker);

    // Most of the wait: nothing asks it for the task, nothing is listed for the owner, and the leader hears of no stall.
    await wait(h, 18);
    const during = (await shown(h, team)).work("a");
    assert.deepEqual([during.waits, during.listed, turnsOf(h, team.worker), stalls(h)], ["background", null, before, 0]);
    assert.ok(!lines(h.agents.trace).some((l) => l.includes("task-stalled")), "the leader was told of no stall");

    // Due: it is woken for the task, does it, and the run goes on to its end by itself.
    await wait(h, 40);
    const end = await finish(h, team.project);
    assert.deepEqual(problems(end), []);
    assert.deepEqual(verdicts(h), VERDICTS);
    assert.deepEqual(waitsOf(h), [{ kind: "tests", how: "reported", minutes: 20 }]);
    assert.equal(stalls(h), 0);
  }));

test("Team recovery: a wait that came due while the engine was down is asked for after the restart, once", () =>
  rehearse(async (h) => {
    const team = await setUpTeam(h, { firstContactApproval: false, worker: { runsTests: { a: 15 } } });
    await begin(h, team);
    assert.equal((await shown(h, team)).work("a").waits, "background");
    const before = turnsOf(h, team.worker);
    // The engine stops in the middle of the wait and comes back after it was due.
    await wait(h, 5);
    await h.stop();
    h.advance(30 * 60_000);
    await h.start();
    const back = (await shown(h, team)).work("a");
    assert.deepEqual([back.claim?.state, back.background?.kind], ["active", "tests"], "the wait is in the ledger, not in the engine's memory");
    await wait(h, 40);
    const end = await finish(h, team.project);
    assert.deepEqual(problems(end), []);
    assert.deepEqual(verdicts(h), VERDICTS);
    // Task a was done once, by one claim: nothing was started a second time for the restart.
    const claims = h.parts.db.prepare("SELECT count(*) AS n FROM work_claims WHERE task LIKE '%-a'").get() as { n: number };
    const proposals = h.parts.db.prepare("SELECT count(*) AS n FROM work_proposals WHERE task LIKE '%-a'").get() as { n: number };
    assert.deepEqual([Number(claims.n), Number(proposals.n)], [1, 1]);
    assert.ok(turnsOf(h, team.worker) > before);
    assert.deepEqual(waitsOf(h), [{ kind: "tests", how: "reported", minutes: 15 }]);
    // The wait was one thing to tell its holder of, and it was told of it in one delivery. Counted from the wake-ups
    // that left: each keeps what it was sent for from the moment it was handed over, whatever became of the cause
    // since. A second delivery for the same wait, after the restart or after it was asked for again, would be a second.
    const told = h.parts.db.prepare("SELECT count(*) AS causes FROM team_wake_causes WHERE subject LIKE '%:wait-%'").get() as { causes: number };
    const handed = h.parts.db
      .prepare(
        `SELECT w.id, w.recipient, json_extract(c.value, '$.subject') AS subject FROM team_wakes w, json_each(w.causes) c
          WHERE w.handed_at IS NOT NULL AND json_extract(c.value, '$.subject') LIKE '%:wait-%'`,
      )
      .all() as Array<{ id: string; recipient: string; subject: string }>;
    assert.equal(Number(told.causes), 1);
    assert.deepEqual(
      handed.map((w) => w.recipient),
      [team.worker],
      JSON.stringify(handed),
    );
  }));

test("Team recovery: a holder that never comes back from its wait is asked when it is due, then listed as stalled like any other", () =>
  rehearse(async (h) => {
    const team = await setUpTeam(h, { firstContactApproval: false });
    let turns = 0;
    // Accepts task a, reports a ten-minute wait and then does nothing at all, however often it is woken.
    h.agents.script(team.worker, async (turn) => {
      if (turns++) return;
      const view = (await turn.call("list_tasks")).result;
      const task = (view.tasks as Array<Record<string, any>>).find((t) => t.offer);
      if (!task) return;
      const { claim } = (await turn.call("claim_task", { task: task.id, offer: task.offer.id })).result;
      await turn.call("report_progress", { claim, waitingOn: { kind: "ci", minutes: 10 } });
    });
    await begin(h, team);
    await wait(h, 9);
    const during = (await shown(h, team)).work("a");
    assert.deepEqual([during.waits, during.listed, turns, stalls(h)], ["background", null, 1, 0]);
    // Due: it is woken for the task. It reads nothing and reports nothing, which from now on counts as for any holder.
    await wait(h, 3);
    assert.ok(turns >= 2, "woken when the wait was due");
    assert.notEqual((await shown(h, team)).work("a").waits, "background", "a wait that is due holds nothing back");
    await wait(h, 45);
    const after = (await shown(h, team)).work("a");
    assert.equal(after.listed?.reason, "stalled");
    assert.ok(stalls(h) >= 1);
    // The wait itself changed nothing about when its claim lapses: reporting it renewed the claim once, as any report does.
    const claim = h.parts.db.prepare("SELECT renewed_at FROM work_claims WHERE id = ?").get(after.claim?.id ?? "") as { renewed_at: number } | undefined;
    const began = h.parts.db.prepare("SELECT began FROM team_waits").get() as { began: number };
    assert.equal(Number(claim?.renewed_at), Number(began.began));
  }));

test("Team recovery: a wait is refused where its holder would have nothing to do when it ends, and from anyone but the holder", () =>
  rehearse(async (h) => {
    const team = await setUpTeam(h, { firstContactApproval: false });
    const answers: Array<ToolAnswer["result"]> = [];
    const other: Array<ToolAnswer["result"]> = [];
    let held = "";
    let turns = 0;
    h.agents.script(team.worker, async (turn) => {
      if (turns++) return;
      const view = (await turn.call("list_tasks")).result;
      const task = (view.tasks as Array<Record<string, any>>).find((t) => t.offer);
      if (!task) return;
      held = (await turn.call("claim_task", { task: task.id, offer: task.offer.id })).result.claim as string;
      const say = async (args: Record<string, unknown>) => void answers.push((await turn.call("report_progress", { claim: held, ...args })).result);
      const waitingOn = { kind: "tests", minutes: 30 };
      await say({ progress: "blocked", blocker: "The schema isn't decided." });
      // Still blocked: when the wait ended, the blocker would keep everything from it.
      await say({ waitingOn });
      await say({ progress: "in_progress", waitingOn });
      await say({ proposal: { revision: task.revision, evidence: [{ label: "file", ref: "work/a.md" }] } });
      // Its proposal waits for a review: nothing is the holder's to do, so there is nothing to wait on.
      await say({ waitingOn });
    });
    // The reviewer does nothing by itself here. Asked by the owner, it tries to report a wait on a claim that isn't its own.
    h.agents.script(team.reviewer, async (turn) => {
      if (held) other.push((await turn.call("report_progress", { claim: held, waitingOn: { kind: "ci", minutes: 5 } })).result);
    });
    await begin(h, team);
    assert.deepEqual(
      answers.map((a) => (a.ok ? "ok" : a.code)),
      ["ok", "invalid", "ok", "ok", "invalid"],
    );
    assert.match(JSON.stringify(answers[1]), /reported this task blocked/);
    assert.match(JSON.stringify(answers[4]), /waits for its review/);
    assert.deepEqual(
      waitsOf(h).map((w) => `${w.kind}:${w.how}`),
      ["tests:reported"],
    );
    await h.owner.say(team.reviewer, "Look at your tasks.");
    await h.settle({ idleAdvances: 0 });
    assert.equal(other.length >= 1 && other.every((a) => !a.ok), true, "another session's wait on the claim is refused");
    assert.equal(waitsOf(h).length, 1);
  }));

test("Team recovery: while one worker waits on its tests, work that doesn't depend on it goes on", () =>
  rehearse(async (h) => {
    const SECOND = "dddddddd-0000-4000-8000-000000000004";
    let other = "";
    const team = await setUpTeam(h, {
      firstContactApproval: false,
      worker: { runsTests: { a: 45 } },
      plan: (goal, sessions) => sideBySide(goal, sessions.reviewer, { a: sessions.worker, b: other }),
    });
    other = h.agents.open("test-routed", SECOND, { workspace: h.project, title: "Second worker", script: worker() });
    await h.tick();
    await begin(h, team);
    await wait(h, 20);
    const { work } = await shown(h, team);
    // Task b is done and reviewed while a's worker still waits. Nothing held it back.
    assert.deepEqual([work("a").waits, work("a").status, work("b").status], ["background", "open", "done"]);
    await wait(h, 50);
    assert.deepEqual(problems(await finish(h, team.project)), []);
  }));

test("Team recovery: a wait is bounded, is only a holder's own, and ends with any other report or with the claim", () =>
  rehearse(async (h) => {
    const team = await setUpTeam(h, { firstContactApproval: false });
    const answers: Array<ToolAnswer["result"]> = [];
    let step = 0;
    // A worker that accepts task a, then tries each report in turn, one a turn.
    h.agents.script(team.worker, async (turn) => {
      const view = (await turn.call("list_tasks")).result;
      const task = (view.tasks as Array<Record<string, any>>).find((t) => t.offer || (t.claim && "id" in t.claim));
      if (!task) return;
      const claim = task.claim?.id ?? (await turn.call("claim_task", { task: task.id, offer: task.offer.id })).result.claim;
      const say = async (args: Record<string, unknown>) => void answers.push((await turn.call("report_progress", { claim, ...args })).result);
      const waitingOn = { kind: "ci", minutes: 30 };
      // The second turn: one more wait, when the claim has had as many as one claim may have.
      if (step++ === 1) await say({ waitingOn });
      if (step > 1) return;
      // Fewer reports than a session's write budget takes: a session out of budget is asked for nothing for that reason first.
      await say({ waitingOn: { kind: "ci", minutes: 241 } });
      await say({ waitingOn: { kind: "a nap", minutes: 5 } });
      await say({ waitingOn, progress: "blocked", blocker: "Waiting." });
      await say({ waitingOn, proposal: { revision: task.revision, evidence: [{ label: "x", ref: "y" }] } });
      // A wait by itself is a report. Another takes its place. Any other report ends it.
      await say({ waitingOn });
      await say({ waitingOn: { kind: "build", minutes: 10, note: "The release build." } });
      await say({ note: "The build is done." });
      await say({ waitingOn: { kind: "tests", minutes: 60 } });
    });
    await begin(h, team);
    const codes = () => answers.map((a) => (a.ok ? "ok" : a.code));
    assert.deepEqual(codes(), ["invalid", "invalid", "invalid", "invalid", "ok", "ok", "ok", "ok"]);
    assert.match(String(answers[4].waitingUntil), /^\d{4}-\d\d-\d\dT/);
    assert.deepEqual(
      waitsOf(h).map((w) => `${w.kind}:${w.how}`),
      ["ci:replaced", "build:reported", "tests:null"],
    );
    const { db } = h.parts;
    const a = (await shown(h, team)).work("a");
    assert.deepEqual([a.waits, a.background?.kind], ["background", "tests"]);
    // A claim has a fixed number of waits. Three were used: with nine more on record, the next is refused in words of its own.
    const earlier = db.prepare("INSERT INTO team_waits(claim, task, kind, began, until, ended, how) VALUES (?, ?, 'other', 1, 2, 2, 'reported')");
    for (let i = 0; i < 9; i++) earlier.run(a.claim?.id ?? "", a.task);
    await h.owner.say(team.worker, "Look at your task.");
    await h.settle({ idleAdvances: 0 });
    assert.deepEqual(codes().slice(8), ["wait-limit"]);
    assert.equal(waitsOf(h).length, 12);
    // The owner ends the claim: its wait ends with it, in the same statement.
    await h.owner.act("end-claim", "POST", "/api/v1/working-state/claims", { action: "revoke", claim: a.claim?.id });
    assert.equal(waitsOf(h).find((w) => w.kind === "tests")?.how, "claim-ended");
    assert.equal((await shown(h, team)).work("a").background, undefined);
    // Storage itself: a wait is for a live claim, and is never rewritten.
    assert.throws(
      () => db.prepare("INSERT INTO team_waits(claim, task, kind, began, until) VALUES (?, ?, 'ci', 1, 2)").run(a.claim?.id ?? "", a.task),
      /live claim/,
    );
    assert.throws(() => db.prepare("UPDATE team_waits SET until = until + 1").run(), /only ends, once/);
    assert.throws(() => db.prepare("DELETE FROM team_waits").run(), /is kept/);
  }));

test("Team skills: a session with a part in a run is told its roles by list_tasks and reads them with the tool it is pointed to", () =>
  rehearse(async (h) => {
    const team = await setUpTeam(h, { firstContactApproval: false });
    const seen: Array<{ roles: unknown; note: unknown; read: any }> = [];
    h.agents.script(team.worker, async (turn) => {
      const view = (await turn.call("list_tasks")).result;
      if (!view.teamSkills) return;
      seen.push({ roles: view.teamSkills.roles, note: view.skillsNote, read: (await turn.call("team_skills", { roles: view.teamSkills.roles })).result });
    });
    await begin(h, team);
    assert.ok(seen.length >= 1, "the worker was offered a task and read its view");
    assert.deepEqual(seen[0].roles, ["working"]);
    assert.match(String(seen[0].note), /team_skills/);
    assert.deepEqual([seen[0].read.ok, seen[0].read.roles, seen[0].read.skills.map((s: { role: string }) => s.role)], [true, ["working"], ["working"]]);
  }));

test("Team recovery: outside a team run report_progress takes no wait, and with Team off everywhere its schema is what it was", () =>
  rehearse(async (h) => {
    const tool = () => h.parts.tools.list().find((t) => t.name === "report_progress");
    const properties = () => Object.keys((tool()?.inputSchema as { properties: Record<string, unknown> } | undefined)?.properties ?? {});
    assert.deepEqual(properties(), ["claim", "note", "progress", "blocker", "blockedOn", "report", "proposal"]);
    assert.doesNotMatch(String(tool()?.description), /waitingOn/);
    const team = await setUpTeam(h, { firstContactApproval: false });
    assert.ok(properties().includes("waitingOn"));
    assert.match(String(tool()?.description), /waitingOn/);
    assert.equal(GOAL.length > 0 && team.project.length > 0, true);

    // The wait itself, tried on a task of no run: the owner's own task, which a session holds with the owner's
    // approval. The tool takes the call and refuses the wait, and the report it came with is not written either.
    const { owner } = h;
    owner.phase = "setup";
    await owner.createTasks([
      { id: "loose", title: "A task of no run", objective: "Nobody's run.", project: team.project, acceptance: ["Done"], evidence: [] },
    ]);
    const tried: Array<Record<string, any>> = [];
    h.agents.script(team.worker, async (turn) => {
      const view = (await turn.call("list_tasks")).result;
      const task = (view?.tasks as Array<{ id: string; request?: unknown; claim?: { id?: string } | null }> | undefined)?.find((t) => t.id === "loose");
      if (!task) return;
      if (!task.claim && !task.request) await turn.call("claim_task", { task: "loose" });
      else if (task.claim?.id && !tried.length)
        tried.push(
          await turn.call("report_progress", { claim: task.claim.id, progress: "in_progress", note: "Started CI.", waitingOn: { kind: "ci", minutes: 30 } }),
        );
    });
    await owner.say(team.worker, "There is work for you on the board.");
    await h.settle();
    const asked = ((await owner.board()).tasks as any[]).find((t) => t.id === "loose").requests[0];
    assert.ok(asked, "the session asked for the task");
    await owner.approveRequest(asked.id);
    await owner.say(team.worker, "You hold the task now.");
    await h.settle();
    assert.equal(tried.length, 1, "the wait was tried");
    assert.deepEqual(
      [tried[0].ok, tried[0].result?.ok, tried[0].result?.code, tried[0].result?.refused],
      [true, false, "invalid", "Only a task of a team run takes waitingOn. Leave it out."],
      JSON.stringify(tried[0]).slice(0, 400),
    );
    const kept = h.parts.db.prepare("SELECT notes FROM work_claims WHERE task = 'loose'").get() as { notes: number };
    assert.equal(Number(kept.notes), 0, "the note that came with the refused wait wasn't written");
    assert.equal(Number((h.parts.db.prepare("SELECT count(*) AS n FROM team_waits").get() as { n: number }).n), 0);
  }));
