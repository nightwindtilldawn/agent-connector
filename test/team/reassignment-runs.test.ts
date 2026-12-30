// Proactive reassignment (docs/team-reassignment.md), rehearsed across what a handoff must leave alone: two requests
// at once, a task that waits for somebody's decision, another run and another workstream, and a former worker that
// writes without asking, where only the files can tell.
import "./homes.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { PLAN_SCHEMA, type PlanProposal } from "../../src/api-types.ts";
import type { HandoffReading } from "../../src/team-handoffs.ts";
import type { AgentTask } from "../../src/working-claims.ts";
import { SECOND } from "./checks.ts";
import { type Harness, rehearse, ROUTED } from "./harness.ts";
import {
  counts,
  directly,
  handed,
  type Handed,
  insisting,
  ledger,
  nudge,
  play,
  qualified,
  request,
  type Stamp,
  stamping,
  stampsIn,
  taskOf,
  wait,
  wrong,
} from "./reassignment.ts";
import { leader, onlooker } from "./scripts.ts";
import { twoStreams } from "./streams.ts";

test("Reassignment: two requests for one task at once make one handoff, and one request sent twice at once is made once", () =>
  rehearse(async (h) => {
    const team = await handed(h);
    const base = await request(h, team, "x", team.spare);
    const answers = await Promise.all([
      directly(h, team.leader, { ...base, request: "r-1" }),
      directly(h, team.leader, { ...base, request: "r-1" }),
      directly(h, team.leader, { ...base, request: "r-2", to: team.other }),
    ]);
    // Whichever came first was made. The other successor's request found the task no longer as it was read.
    assert.deepEqual(answers.map((a) => a.how).sort(), ["ok", "ok", "stale"], JSON.stringify(answers.map((a) => a.result)));
    assert.deepEqual(
      answers
        .filter((a) => a.how === "ok")
        .map((a) => a.result.repeated === true)
        .sort(),
      [false, true],
    );
    assert.equal(new Set(answers.filter((a) => a.how === "ok").map((a) => a.result.handoff)).size, 1);
    const rows = h.parts.db.prepare("SELECT request, to_session FROM team_handoffs").all();
    assert.deepEqual(
      rows.map((r) => ({ ...r })),
      [{ request: "r-1", to_session: team.spare }],
    );
    // One change of worker in the run's history, one offer, and one session named.
    assert.equal(h.parts.db.prepare("SELECT count(*) AS n FROM team_run_events WHERE run = ? AND action = 'set-agent'").get(team.run.id)?.n, 1);
    assert.equal((await taskOf(h, team, "x")).reservedFor, team.spare);
    await h.settle({ idleAdvances: 0 });
    assert.deepEqual(wrong(h, team.stamps), []);
  }, qualified()));

for (const [name, policy, code] of [
  ["marked for the owner after two change requests in a row", {}, "needs-owner"],
  ["held for its leader after review rounds without progress", { reviewRounds: 2 }, "held"],
] as const)
  test(`Reassignment: a task ${name} isn't handed over: that decision comes first`, () =>
    rehearse(async (h) => {
      // The worker writes everything at once and proposes. The reviewer sends it back with the same finding every time.
      const team = await handed(h, { policy, worker: (stamps, refused) => stamping(stamps, refused, { perTurn: 3 }), reviewer: insisting });
      await wait(h, 8);
      const x = await taskOf(h, team, "x");
      assert.equal(x.reviews.filter((v) => v.verdict === "changes-requested").length >= 1, true, JSON.stringify(x.reviews));
      const holds = Number(h.parts.db.prepare("SELECT count(*) AS n FROM team_review_holds WHERE state = 'held'").get()?.n);
      assert.deepEqual([x.needsOwner.includes("disagreement"), holds], code === "needs-owner" ? [true, 0] : [false, 1], JSON.stringify(x.needsOwner));
      const as = ledger(h);
      const answer = await directly(h, team.leader, await request(h, team, "x", team.spare));
      assert.equal(answer.how, code, JSON.stringify(answer.result));
      assert.equal(ledger(h), as, "nothing changed");
      assert.deepEqual(wrong(h, team.stamps), []);
    }, qualified()));

/** A plan for a workstream that is there: one task of so many parts. */
const stepsIn = (scope: string, key: string, steps: number, agent: string, by: string): PlanProposal => ({
  schema: PLAN_SCHEMA,
  workstream: { existing: scope },
  tasks: [
    {
      key,
      title: `Task ${key}`,
      objective: `Write ${key}, a part at a time.`,
      acceptance: Array.from({ length: steps }, (_, i) => `${key} has part ${i + 1}`),
      dependencies: [],
      agent,
      reviewer: by,
    },
  ],
});

/** Everything of one run that a handoff in another must leave as it was. */
const ofRun = (h: Harness, run: string) => {
  const { db } = h.parts;
  const rows = (sql: string) => db.prepare(sql).all(run);
  return JSON.stringify({
    run: rows("SELECT state, turn_limit, turns_used, leader FROM team_runs WHERE id = ?"),
    tasks: rows("SELECT task, agent, reviewer FROM team_run_tasks WHERE run = ? ORDER BY task"),
    claims: rows(
      "SELECT c.id, c.session, c.state, c.reason, c.ended_at FROM work_claims c JOIN team_run_tasks t ON t.task = c.task WHERE t.run = ? ORDER BY c.id",
    ),
    offers: rows("SELECT o.id, o.session, o.state FROM work_offers o JOIN team_run_tasks t ON t.task = o.task WHERE t.run = ? ORDER BY o.id"),
    policy: rows("SELECT revision, until, withdrawn_at, reassignments FROM team_autonomy WHERE run = ? ORDER BY revision"),
    handoffs: rows("SELECT id FROM team_handoffs WHERE run = ?"),
    events: rows("SELECT count(*) AS n FROM team_run_events WHERE run = ?"),
  });
};

test("Reassignment: a leader moves only its own run's tasks, a session with work in another run takes none, and nothing in the other run or workstream changes", () =>
  rehearse(async (h) => {
    const s = await twoStreams(h);
    const stamps: Stamp[] = [];
    const refused: Handed["refused"] = [];
    const spare = h.agents.open(ROUTED.id, SECOND, { workspace: h.project, title: "Spare worker", script: stamping(stamps, refused) });
    await h.tick();
    h.agents.script(s.leadA, leader({ plan: () => stepsIn(s.search, "x", 3, s.workA, s.seesA) }));
    h.agents.script(s.leadB, leader({ plan: () => stepsIn(s.billing, "y", 3, s.workB, s.seesB) }));
    // Each worker takes its task, writes its first part, and then only looks: both are there, and neither goes on.
    const once = (session: string) => {
      const works = stamping(stamps, refused);
      let turns = 0;
      h.agents.script(session, (turn) => (turns++ ? onlooker(turn) : works(turn)));
    };
    once(s.workA);
    once(s.workB);
    const allowed = { minutes: 600, reassignments: 2 };
    const a = await s.start(s.search, "Do x.", 100, { ...allowed, workers: [spare, s.workB] });
    const b = await s.start(s.billing, "Do y.", 100, { ...allowed, workers: [spare] });
    await h.settle();
    for (const run of [a, b]) {
      const { card } = await h.owner.plans(run.id);
      assert.ok(card, "each leader's plan waits for the owner");
      await h.owner.approvePlan(card.plan);
    }
    await h.settle({ idleAdvances: 0 });
    const shown = async (run: string) => (await s.runs()).find((r) => r.id === run)!;
    const [x, y] = [(await shown(a.id)).work[0], (await shown(b.id)).work[0]];
    assert.deepEqual([x.claim?.session, x.claim?.state, y.claim?.session, y.claim?.state], [s.workA, "active", s.workB, "active"]);
    const leads = (run: string) => h.parts.teamRuns.run(run)?.leader ?? "";
    const forX = {
      action: "reassign",
      run: a.id,
      designation: leads(a.id),
      task: x.task,
      from: s.workA,
      claim: x.claim?.id,
      to: spare,
      reason: "It stopped.",
      request: "r-1",
    };
    const forY = {
      action: "reassign",
      run: b.id,
      designation: leads(b.id),
      task: y.task,
      from: s.workB,
      claim: y.claim?.id,
      to: spare,
      reason: "It stopped.",
      request: "r-1",
    };

    const as = ledger(h);
    // Another run's task isn't one of this run's, whoever asks under whichever name.
    assert.equal((await directly(h, s.leadA, { ...forY, run: a.id, designation: leads(a.id) })).how, "unknown");
    assert.equal((await directly(h, s.leadA, forY)).how, "not-leading");
    assert.equal((await directly(h, s.leadA, { ...forY, designation: leads(a.id) })).how, "not-leading");
    // A session that works in another run is given nothing here, though the owner's list for this run names it: the
    // owner's own path for naming a worker refuses it, inside the same write, and the claim it would have ended stands.
    const taken = await directly(h, s.leadA, { ...forX, to: s.workB });
    assert.notEqual(taken.how, "ok", JSON.stringify(taken.result));
    assert.equal(ledger(h), as, "none of the refusals changed anything");

    // Its own task goes to the spare session. The other run is as it was, to the row: tasks, claims, offers, policy, turns, history.
    const [other, numbers] = [ofRun(h, b.id), counts(h, a.id)];
    const made = await directly(h, s.leadA, forX);
    assert.equal(made.how, "ok", JSON.stringify(made.result));
    assert.equal(ofRun(h, b.id), other);
    assert.equal(counts(h, a.id).turnsUsed, numbers.turnsUsed, "the act itself is no turn");
    // The same id in the other run is that run's own: it isn't the receipt of this one. And the spare session now
    // works in the first run, so the second run's leader can't have it.
    const second = await directly(h, s.leadB, forY);
    assert.notEqual(second.how, "ok", JSON.stringify(second.result));
    assert.equal(second.result?.repeated, undefined);
    assert.equal(ofRun(h, b.id), other);
    // The successor does the work. Every turn it is woken for counts in the run it works in, and none in the other.
    for (let minute = 0; minute < 15 && (await shown(a.id)).work[0].status !== "done"; minute++) await wait(h, 1);
    assert.equal((await shown(a.id)).work[0].status, "done");
    assert.ok(counts(h, a.id).turnsUsed > numbers.turnsUsed);
    const countedIn = (session: string) =>
      h.parts.db
        .prepare("SELECT DISTINCT t.run FROM team_turns t JOIN team_wakes w ON w.message = t.message WHERE w.recipient = ? ORDER BY t.run")
        .all(session)
        .map((r) => r.run);
    assert.deepEqual([countedIn(spare), countedIn(s.workA), countedIn(s.workB)], [[a.id], [a.id], [b.id]]);
    assert.deepEqual(JSON.parse(ofRun(h, b.id)).claims, JSON.parse(other).claims);
    assert.deepEqual(JSON.parse(ofRun(h, b.id)).tasks, JSON.parse(other).tasks);
    assert.deepEqual(wrong(h, stamps), []);
  }, qualified()));

test("Reassignment: a former worker that writes without asking is told apart by the files: the successor is shown what changed since, and the task isn't completed over it unseen", () =>
  rehearse(async (h) => {
    // A session that goes on with what it held, whatever its view says: it writes the task's file as it last knew it.
    const team = await handed(h, { worker: (stamps, refused) => stamping(stamps, refused, { rogue: true }) });
    const x = await taskOf(h, team, "x");
    assert.equal((await directly(h, team.leader, await request(h, team, "x", team.spare))).how, "ok");
    // The successor takes the task and writes its first part.
    await h.settle({ idleAdvances: 0 });
    const afterFirst = stampsIn(h, x.task).map((s) => [s.session, s.part]);
    assert.deepEqual(afterFirst, [
      [team.worker, 0],
      [team.spare, 1],
    ]);
    // The former worker's next turn. Its claim is over and its view shows it no task, and it writes all the same:
    // the file is its old copy again, and the successor's part is gone from it.
    play(h, team.spare, onlooker);
    await nudge(h, team.worker);
    assert.deepEqual(
      stampsIn(h, x.task).map((s) => [s.session, s.part]),
      [[team.worker, 0]],
      "the late write is in the file: no claim check stops a process from writing",
    );
    // Every line still in the file was written under a claim that held then: what the ledger can check is in order.
    // What it can't check is what is no longer there. The rehearsal knows it: exactly one write is lost, the
    // successor's, and nothing else is wrong. The engine tells it by the measurement of the late turn.
    const lost = team.stamps.filter((s) => s.session === team.spare);
    assert.deepEqual(
      lost.map((s) => s.part),
      [1],
    );
    assert.deepEqual(
      wrong(h, team.stamps).map((w) => /is in its file 0 times$/.test(w)),
      [true],
      "the check of the files sees the loss",
    );
    assert.deepEqual(wrong(h, team.stamps, lost), []);
    const seen: Array<AgentTask & { handoff?: HandoffReading }> = [];
    play(h, team.spare, async (turn) => void seen.push(...((await turn.call("list_tasks")).result.tasks as AgentTask[])));
    await wait(h, 2);
    await nudge(h, team.spare);
    const reading = seen.findLast((t) => t.id === x.task)?.handoff;
    assert.ok(reading, "the successor still reads the handoff while it holds the task");
    assert.deepEqual(
      [...new Set(reading.changedSince.flatMap((t) => t.files.map((f) => f.path)))],
      [`work/${x.task}.md`],
      JSON.stringify(reading.changedSince),
    );

    // The successor goes on from the file as it is, writes what is missing again and proposes. The reviewer approves
    // what it reads. The engine's own look at the folder then finds changes that aren't the holder's own.
    play(h, team.spare, stamping(team.stamps, team.refused));
    for (let minute = 0; minute < 15; minute++) {
      if (minute < 2) await nudge(h, team.spare);
      await wait(h, 1);
      const now = await taskOf(h, team, "x");
      if (now.status === "done" || now.needsOwner.length) break;
    }
    const end = await taskOf(h, team, "x");
    // What the successor lost to the late write: it wrote its first part twice.
    assert.equal(team.stamps.filter((s) => s.session === team.spare && s.part === 1).length, 2);
    // The reviewer approved what it read, and the rule doesn't complete the task: the former worker changed the
    // task's file after the task was no longer its own, and that waits for the owner, with its name and the file.
    assert.deepEqual(
      [end.status, end.needsOwner, end.reviews.at(-1)?.verdict],
      ["open", ["unassessed"], "approved"],
      JSON.stringify([end.found, end.listed, end.waits]),
    );
    const late = end.found.filter((f) => f.session === team.worker);
    assert.deepEqual(
      late.map((f) => [f.reason, f.why, f.files.map((file) => file.path)]),
      [["unassessed", "shared-folder", [`work/${x.task}.md`]]],
      JSON.stringify(end.found),
    );
    // The file is whole again by the successor's own work, and every line in it was written under the claim of its time.
    assert.deepEqual(
      stampsIn(h, x.task).map((s) => [s.session, s.part]),
      [
        [team.worker, 0],
        [team.spare, 1],
        [team.spare, 2],
      ],
    );
    // With the one loss taken into account, nothing else is wrong. Without it, the check says both what is gone and
    // that it was done again.
    assert.deepEqual(wrong(h, team.stamps, lost), []);
    assert.equal(wrong(h, team.stamps).length, 2, JSON.stringify(wrong(h, team.stamps)));
  }, qualified()));
