// Discovery and adoption by a run's leader (docs/team-adoption.md, "By the run's leader"), rehearsed with test agents
// and a real engine: a leader finds two tasks that were under way before its run, adopts the undisputed one as it is
// and leaves the disputed one for the owner, while the rest of the run goes on. With the term off it adopts nothing.
import "./homes.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import type { TeamReport } from "../../src/api-types.ts";
import { NOT_ADOPTED } from "../../src/team-report.ts";
import type { Script, ToolAnswer } from "./agents.ts";
import { type Harness, ROUTED, rehearse } from "./harness.ts";
import { leader, onlooker, reviewer, worker, workFile } from "./scripts.ts";
import { night } from "./streams.ts";
import { finish, GOAL, setUpTeam, shown, type Team, teamPlan } from "./team.ts";

const OLD = "old-report";
const SIDE = "side-job";
const THIRD = "eeeeeeee-0000-4000-8000-000000000005";
const CRITERIA = ["It names the year", "It names who wrote it"];

interface Seen {
  id: string;
  revision: number;
  request?: unknown;
  claim?: { id?: string; proposal?: unknown } | null;
  review?: { proposal: { id: string }; underReview?: unknown; mine?: unknown } | null;
}
const tasksOf = (answer: ToolAnswer) => (answer.result?.tasks ?? []) as Seen[];

/**
 * A session that takes one task of the board and begins it: it asks for the task, and once the owner let it have the
 * task it notes that it began. With `proposes` it then writes the work and reports the task done.
 */
function begins(task: string, proposes: boolean): Script {
  let noted = false;
  return async (turn) => {
    const seen = tasksOf(await turn.call("list_tasks")).find((t) => t.id === task);
    if (!seen) return;
    if (!seen.claim && !seen.request) return void (await turn.call("claim_task", { task }));
    const claim = seen.claim?.id;
    if (!claim || seen.claim?.proposal) return;
    if (!noted) noted = (await turn.call("report_progress", { claim, progress: "in_progress", note: "Half of it is written." })).result?.ok === true;
    if (!proposes) return;
    turn.write(workFile(task), ["# The old report", "", ...CRITERIA.map((criterion, i) => `- [x] ${i}: ${criterion}`), ""].join("\n"));
    await turn.call("report_progress", {
      claim,
      proposal: {
        revision: seen.revision,
        evidence: [{ label: "file", ref: workFile(task) }],
        report: {
          revision: seen.revision,
          criteria: CRITERIA.map((_, index) => ({ index, status: "met", evidence: [0] })),
          verification: [{ what: `Read ${workFile(task)}`, result: "passed" }],
          summary: "Done.",
        },
      },
    });
  };
}

/** A reviewer that takes up every proposal its view lets it review, and gives no verdict yet. */
const takesUp: Script = async (turn) => {
  const view = (await turn.call("list_tasks")).result;
  const designation = (view?.designations ?? []).find((d: any) => d.actions.some((a: any) => a.action === "review" && a.usable));
  if (!designation) return;
  for (const task of tasksOf({ ok: true, result: view } as ToolAnswer))
    if (task.review && !task.review.underReview && !task.review.mine)
      await turn.call("review_task", { designation: designation.id, proposal: task.review.proposal.id });
};

const rows = <T = Record<string, unknown>>(h: Harness, sql: string, ...args: Array<string | number>) => h.parts.db.prepare(sql).all(...args) as T[];
const count = (h: Harness, sql: string, ...args: Array<string | number>) => Number((h.parts.db.prepare(sql).get(...args) as { n: number }).n);
/** Everything of a task that an adoption must leave as it was. */
const kept = (h: Harness, task: string) =>
  JSON.stringify([
    rows(h, "SELECT id, session, state, basis, acquired_at, notes FROM work_claims WHERE task = ? ORDER BY id", task),
    rows(h, "SELECT id, claim, state, revision FROM work_proposals WHERE task = ? ORDER BY rowid", task),
    rows(h, "SELECT id, session, state, proposal FROM work_reviews WHERE task = ? ORDER BY id", task),
    rows(h, "SELECT revision FROM work_tasks WHERE id = ?", task),
  ]);
const history = (h: Harness, task: string) => rows<{ seq: number; action: string }>(h, "SELECT seq, action FROM work_events WHERE task = ? ORDER BY seq", task);

/**
 * Before any run: two tasks of the owner's own, each taken by a session with the owner's approval and begun. The
 * team's worker has the old report, proposed it, and the team's reviewer has taken its review up. A session that has
 * no part in the team has the side job.
 */
async function twoUnderWay(h: Harness, team: Team) {
  const { owner } = h;
  const outsider = h.agents.open(ROUTED.id, THIRD, { workspace: h.project, title: "Somebody else", script: onlooker });
  await h.tick();
  owner.phase = "setup";
  const loose = (id: string, title: string) => ({ id, title, objective: "From before the run.", project: team.project, acceptance: CRITERIA, evidence: [] });
  await owner.createTasks([loose(OLD, "Finish the old report"), loose(SIDE, "A side job")]);
  for (const [session, task] of [
    [team.worker, OLD],
    [outsider, SIDE],
  ] as const) {
    h.agents.script(session, begins(task, task === OLD));
    await owner.say(session, "There is work for you on the board.");
    await h.settle();
    const asked = ((await owner.board()).tasks as any[]).find((t) => t.id === task).requests[0];
    assert.ok(asked, `${session} asked for ${task}`);
    await owner.approveRequest(asked.id);
    await owner.say(session, "You hold the task now.");
    await h.settle();
  }
  h.agents.script(team.reviewer, takesUp);
  await owner.say(team.reviewer, "There is something to review.");
  await h.settle();
  owner.phase = "run";
  const claim = (task: string) => rows<{ id: string; session: string }>(h, "SELECT id, session FROM work_claims WHERE task = ? AND state = 'active'", task)[0];
  assert.deepEqual([claim(OLD)?.session, claim(SIDE)?.session], [team.worker, outsider]);
  assert.equal(count(h, "SELECT count(*) AS n FROM work_reviews WHERE task = ? AND state = 'active' AND session = ?", OLD, team.reviewer), 1);
  return { outsider, old: claim(OLD).id, side: claim(SIDE).id };
}

/** The owner's goal with what the run may do without asking, and the leader's plan approved. */
async function begin(h: Harness, team: Team, autonomy?: Record<string, unknown>) {
  const run = await h.owner.startRun(team.project, GOAL, team.leads, 400, autonomy);
  await h.settle();
  const { card } = await h.owner.plans(run.id);
  assert.ok(card, "the leader's plan waits for the owner");
  await h.owner.approvePlan(card.plan);
  await h.settle({ idleAdvances: 0 });
  return run;
}

/** One turn of the leader in which it makes these calls of its run's tool and nothing else, begun by the owner's own message. */
async function asks(h: Harness, team: Team, run: string, calls: ReadonlyArray<Record<string, unknown>>): Promise<Array<Record<string, any>>> {
  const itself = leader({ plan: (goal) => teamPlan(goal, team) });
  const answers: ToolAnswer[] = [];
  let done = false;
  h.agents.script(team.leader, async (turn) => {
    if (done) return itself(turn);
    done = true;
    for (const args of calls) answers.push(await turn.call("team_run", { run, designation: team.leads, ...args }));
  });
  await h.owner.say(team.leader, "Please look at what is under way.");
  await h.settle({ idleAdvances: 0 });
  h.agents.script(team.leader, itself);
  assert.equal(answers.length, calls.length, "the leader had its turn");
  return answers.map((a) => (a.ok ? (a.result as Record<string, any>) : { ok: false, code: "no-tool" }));
}
const read = (reading: Record<string, any>, task: string) => (reading.tasks as Array<Record<string, any>>).find((t) => t.task === task);
const adoptOf = (reading: Record<string, any>, task: string) => {
  const seen = read(reading, task);
  assert.ok(seen?.claim, `the leader read ${task} as under way`);
  return { action: "adopt", task, revision: seen.revision, claim: seen.claim.id, request: `adopt-${task}` };
};

test("Team discovery: a leader finds two tasks under way, adopts the undisputed one with its history intact, and leaves the disputed one for the owner while the run goes on", () =>
  rehearse(async (h) => {
    const { owner } = h;
    const team = await setUpTeam(h, { firstContactApproval: false });
    const under = await twoUnderWay(h, team);
    const before = { old: kept(h, OLD), side: kept(h, SIDE), history: history(h, OLD) };
    // Until the leader has looked, the two who began something go on as they were and take nothing new.
    h.agents.script(team.worker, onlooker);
    h.agents.script(under.outsider, onlooker);
    const run = await begin(h, team, { minutes: 600, adoption: true });
    const limits = (await owner.runs(team.project))[0];

    // The leader reads what is under way outside its run. Reading changes nothing about either task or the run.
    const [reading] = await asks(h, team, run.id, [{ action: "discover" }]);
    assert.equal(reading.ok, true, JSON.stringify(reading));
    assert.deepEqual(reading.adoption, { allowed: true, revision: 1 });
    assert.deepEqual(
      (reading.tasks as Array<Record<string, any>>).map((t) => [t.task, t.holder, t.claim?.id, t.adoptable, t.leftToOwner]),
      [
        [OLD, team.worker, under.old, true, undefined],
        [SIDE, under.outsider, under.side, false, ["holder-outside"]],
      ],
      "both tasks, with who holds each, and which of them is disputed",
    );
    assert.deepEqual(
      [read(reading, OLD)!.proposal?.revision, read(reading, OLD)!.review],
      [read(reading, OLD)!.revision, { state: "active", by: [team.reviewer] }],
    );
    assert.deepEqual([kept(h, OLD), kept(h, SIDE)], [before.old, before.side]);
    assert.equal(count(h, "SELECT count(*) AS n FROM team_run_events WHERE action IN ('adopt-task', 'adopt-left')"), 0);
    assert.equal(count(h, "SELECT count(*) AS n FROM team_run_tasks WHERE task IN (?, ?)", OLD, SIDE), 0);

    // It asks for both, one at a time. The undisputed one joins the run as it is. The other stays where it is.
    const [adopted, left] = await asks(h, team, run.id, [adoptOf(reading, OLD), adoptOf(reading, SIDE)]);
    assert.deepEqual([adopted.ok, adopted.outcome, adopted.task], [true, "adopted", OLD], JSON.stringify(adopted));
    assert.deepEqual([left.ok, left.outcome, left.reasons], [true, "left", ["holder-outside"]], JSON.stringify(left));
    assert.equal(kept(h, OLD), before.old, "its claim, its holder, its proposal and its review are as they were");
    assert.equal(kept(h, SIDE), before.side);
    assert.deepEqual(history(h, OLD).slice(0, before.history.length), before.history, "its history from before the run is there, in its place");
    assert.equal(history(h, OLD).filter((e) => e.action === "adopt-task").length, 1);
    const named = rows<{ run: string; agent: string; reviewer: string }>(h, "SELECT run, agent, reviewer FROM team_run_tasks WHERE task = ?", OLD);
    assert.deepEqual({ ...named[0] }, { run: run.id, agent: team.worker, reviewer: team.reviewer });
    assert.equal(count(h, "SELECT count(*) AS n FROM team_run_tasks WHERE task = ?", SIDE), 0);
    const now = (await owner.runs(team.project))[0];
    assert.deepEqual([now.turnLimit, now.state], [limits.turnLimit, limits.state], "the run's limit is as it was");
    assert.equal(count(h, "SELECT count(*) AS n FROM team_autonomy WHERE run = ?", run.id), 1, "and so is what the owner allowed");

    // The owner's page: who adopted what, when and under which revision, and what waits.
    const page = (await owner.autonomy(run.id)).adoptions ?? [];
    assert.deepEqual(
      page.map((a) => [a.outcome, a.task, a.title, a.session, a.revision, a.reasons, a.waits]),
      [
        ["adopted", OLD, "Finish the old report", team.leader, 1, [], false],
        ["left", SIDE, "A side job", team.leader, 1, ["holder-outside"], true],
      ],
    );
    assert.ok(page.every((a) => a.at > 0));
    // The report asks the one item of the owner.
    const report: TeamReport = await owner.read(`/api/v1/working-state/report?project=${encodeURIComponent(team.project)}&hours=12`);
    assert.deepEqual(
      report.forOwner.filter((w) => w.key === NOT_ADOPTED),
      [{ run: run.id, task: SIDE, key: NOT_ADOPTED, title: "A side job", reasons: ["holder-outside"] }],
    );
    assert.match(report.text, /## Waits for you\n\n(- .*\n)*- not adopted "A side job": holder outside\n/, "the codes are written as words in the text");

    // The engine restarts in the middle. The leader sends both requests again, and asks once more by a new one.
    await h.stop();
    await h.start();
    const events = count(h, "SELECT count(*) AS n FROM team_run_events WHERE action IN ('adopt-task', 'adopt-left')");
    const again = await asks(h, team, run.id, [adoptOf(reading, OLD), adoptOf(reading, SIDE), { ...adoptOf(reading, SIDE), request: "another" }]);
    assert.deepEqual(
      again.map((a) => [a.ok, a.repeated, a.outcome, a.code]),
      [
        [true, true, "adopted", undefined],
        [true, true, "left", undefined],
        [false, undefined, undefined, "asked-before"],
      ],
      "each request answers what was recorded, and a new one for the task that waits is refused: nothing is adopted twice, and the owner is not asked twice",
    );
    assert.equal(count(h, "SELECT count(*) AS n FROM team_run_events WHERE action IN ('adopt-task', 'adopt-left')"), events);
    assert.equal(events, 2);
    assert.equal(kept(h, OLD), before.old);

    // The rest of the run goes on: the plan's own tasks, and the adopted one, reviewed by the session that had begun.
    h.agents.script(team.worker, worker());
    h.agents.script(team.reviewer, reviewer());
    await owner.say(team.reviewer, "Please go on.");
    const waits = async () => (await shown(h, team)).run.work.find((w) => w.task === OLD);
    await night(h, 240, async () => {
      const [stood] = await owner.runs(team.project);
      const old = stood.work.find((w) => w.task === OLD);
      return stood.work.filter((w) => w.task !== OLD).every((w) => w.status === "done") && !!old?.needsOwner.length;
    });
    const old = await waits();
    const stood = (await owner.runs(team.project))[0];
    const where = JSON.stringify(stood.work.map((w) => [w.key, w.status, w.needsOwner, w.claim?.session, w.proposal?.state]));
    assert.deepEqual(
      stood.work
        .filter((w) => w.task !== OLD)
        .map((w) => `${w.key}:${w.status}`)
        .sort(),
      ["a:done", "b:done", "c:done"],
      where,
    );
    // The review that was under way before the adoption gave its verdict, and the task's completion is the owner's.
    assert.deepEqual(
      rows(h, "SELECT session, state FROM work_reviews WHERE task = ? ORDER BY id", OLD).map((r) => ({ ...r })),
      [{ session: team.reviewer, state: "approved" }],
    );
    assert.deepEqual([old?.status, old?.needsOwner], ["open", ["plan"]], where);
    assert.equal(stood.state, "running", "the run waits for the owner's word on the adopted task, and for nothing else");
    await owner.confirm(old!.proposal!.id, old!.proposal!.shown);
    await night(h, 60, async () => (await owner.runs(team.project))[0]?.state === "ended");
    const end = await finish(h, team.project);
    assert.deepEqual([end.run?.state, end.run?.reason], ["ended", "completed"]);
    // The owner's messages only gave a session its turn, as a wake-up would have. Their acts were these three.
    assert.deepEqual(
      end.ownerActions.filter((a) => a !== "message"),
      ["start-run", "approve-plan", "confirm-completion"],
    );
    assert.deepEqual(
      end.tasks.map((t) => `${t.id.split("-").at(-1)}:${t.status}`).sort(),
      ["a:done", "b:done", "c:done", "job:open", "report:done"],
      "the adopted task is finished with the plan's own, and the disputed one is as it was",
    );
    assert.equal(end.completions.find((c) => c.task === OLD)?.by, "owner", "completed by the owner, on the reviewer's verdict");
    assert.ok(
      end.completions.filter((c) => c.task !== OLD).every((c) => c.by !== "owner"),
      "and the plan's own by the project's rule, as before",
    );
    // Nothing was made again: one claim and one proposal of the old report, and the side job untouched.
    assert.deepEqual(
      rows(h, "SELECT id, session, state FROM work_claims WHERE task = ?", OLD).map((c) => ({ ...c })),
      [{ id: under.old, session: team.worker, state: "completed" }],
    );
    assert.equal(count(h, "SELECT count(*) AS n FROM work_proposals WHERE task = ?", OLD), 1);
    assert.equal(kept(h, SIDE), before.side);
    // The question ended with the run: nothing waits for the owner any more.
    assert.deepEqual(
      ((await owner.autonomy(run.id)).adoptions ?? []).map((a) => [a.outcome, a.waits]),
      [
        ["adopted", false],
        ["left", false],
      ],
    );
  }));

test("Team discovery: with the term off a leader reads what is under way and adopts nothing, until the owner allows it", () =>
  rehearse(async (h) => {
    const { owner } = h;
    const team = await setUpTeam(h, { firstContactApproval: false });
    const under = await twoUnderWay(h, team);
    const before = kept(h, OLD);
    h.agents.script(team.worker, onlooker);
    h.agents.script(under.outsider, onlooker);
    // What the owner allowed says nothing of adoption.
    const run = await begin(h, team, { minutes: 600 });
    const [reading, refused] = await asks(h, team, run.id, [
      { action: "discover" },
      { action: "adopt", task: OLD, revision: 1, claim: under.old, request: "early" },
    ]);
    assert.deepEqual(reading.adoption, { allowed: false, why: "not-allowed" });
    assert.equal(read(reading, OLD)?.adoptable, true, "it reads the task, and that nothing about it is disputed");
    assert.deepEqual([refused.ok, refused.code], [false, "not-allowed"]);
    assert.equal(kept(h, OLD), before);
    assert.equal(count(h, "SELECT count(*) AS n FROM team_run_tasks WHERE task = ?", OLD), 0);
    assert.equal(count(h, "SELECT count(*) AS n FROM team_run_events WHERE action IN ('adopt-task', 'adopt-left')"), 0);
    assert.equal((await owner.autonomy(run.id)).adoptions, undefined);
    // The owner allows it, by a new revision. The same reading's task is adopted under that revision.
    await owner.setAutonomy(run.id, 1, { minutes: 600, adoption: true });
    const [adopted] = await asks(h, team, run.id, [adoptOf(reading, OLD)]);
    assert.deepEqual([adopted.ok, adopted.outcome], [true, "adopted"], JSON.stringify(adopted));
    assert.deepEqual(
      ((await owner.autonomy(run.id)).adoptions ?? []).map((a) => [a.outcome, a.task, a.revision]),
      [["adopted", OLD, 2]],
    );
    // The owner withdraws it: nothing more is adopted, and the task that was adopted stays the run's. With no policy
    // standing in any run the leader's tool isn't offered at all, so the request never reaches the engine's check.
    await owner.withdrawAutonomy(run.id, 2);
    const [late] = await asks(h, team, run.id, [adoptOf(reading, SIDE)]);
    assert.deepEqual([late.ok, late.code], [false, "no-tool"], JSON.stringify(late));
    assert.equal(count(h, "SELECT count(*) AS n FROM team_run_tasks WHERE task = ? AND run = ?", OLD, run.id), 1);
    assert.equal(count(h, "SELECT count(*) AS n FROM team_run_events WHERE action = 'adopt-left'"), 0, "a refusal asks nothing of the owner");
    assert.equal(kept(h, OLD), before);
  }));
