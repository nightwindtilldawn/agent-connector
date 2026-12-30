// Proactive reassignment (docs/team-reassignment.md; ADR 0011, decision 5), rehearsed with test agents and a real
// engine that is told the behaviour is qualified, which no engine an owner starts is: the handoff itself, what the
// successor reads, and each thing that refuses one. The faults at each step are in reassignment-faults.test.ts.
import "./homes.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import type { HandoffReading } from "../../src/team-handoffs.ts";
import type { AgentTask } from "../../src/working-claims.ts";
import type { Script } from "./agents.ts";
import { once } from "./checks.ts";
import { rehearse } from "./harness.ts";
import {
  asks,
  came,
  counts,
  directly,
  FOURTH,
  handed,
  insisting,
  ledger,
  moved,
  nudge,
  play,
  qualified,
  reassign,
  request,
  stamping,
  stampsIn,
  taskOf,
  wait,
  wrong,
} from "./reassignment.ts";
import { onlooker, reviewer, workFile } from "./scripts.ts";
import { finish } from "./team.ts";

const AUTONOMY = "/api/v1/working-state/autonomy";
const runEvents = (h: Parameters<typeof ledger>[0], run: string, action: string) =>
  (
    h.parts.db.prepare("SELECT actor, detail FROM team_run_events WHERE run = ? AND action = ? ORDER BY seq").all(run, action) as Array<{
      actor: string;
      detail: string;
    }>
  ).map((e): Record<string, unknown> => ({ ...(JSON.parse(e.detail) as Record<string, unknown>), actor: e.actor }));

test("Reassignment: a task held by a worker that is there goes to another session of the owner's list in one act, and the successor goes on from its work", () =>
  rehearse(async (h) => {
    const team = await handed(h);
    // The worker took the task and wrote its first part. It is there, and its turn is over.
    const before = await taskOf(h, team, "x");
    assert.deepEqual([before.claim?.state, before.claim?.session, before.reservedFor], ["active", team.worker, team.worker]);
    assert.deepEqual(
      stampsIn(h, before.task).map((s) => [s.session, s.part]),
      [[team.worker, 0]],
    );
    const numbers = counts(h, team.run.id);
    // What its leader is told it may do, in the status it reads anyway.
    const [status] = await asks(h, team.leader, [["team_run", { action: "status", run: team.run.id, designation: team.leads }]]);
    assert.deepEqual(status.result.allowance.reassignments, { max: 2, left: 2, to: [team.spare, team.other] });

    const made = await reassign(h, team, await request(h, team, "x", team.spare, { reason: "It has made no progress for a while." }));
    assert.equal(made.how, "ok", JSON.stringify(made.result));
    assert.deepEqual(
      [made.result.from, made.result.to, made.result.claim, made.result.by, made.result.policy, made.result.reason],
      [team.worker, team.spare, before.claim?.id, team.leader, 1, "It has made no progress for a while."],
    );
    // One accountable session at every moment: the former worker's claim ended in the moment the task named the successor.
    const ended = h.parts.db.prepare("SELECT state, reason, ended_at FROM work_claims WHERE id = ?").get(before.claim?.id ?? "") as Record<string, unknown>;
    assert.deepEqual([ended.state, ended.reason, ended.ended_at], ["revoked", "reassigned", made.result.at]);
    // The history names the engine for both, under the owner's policy, with its own fixed words. The leader's words stay with the handoff.
    assert.deepEqual(
      runEvents(h, team.run.id, "set-agent").map((e) => [e.actor, e.policy, e.from, e.to]),
      [["engine", 1, team.worker, team.spare]],
    );
    assert.ok(!JSON.stringify(runEvents(h, team.run.id, "set-agent")).includes("no progress"), "an agent's words are in no engine record");
    const event = h.parts.db
      .prepare("SELECT json_extract(actor, '$.component') AS by, outcome, reason FROM work_events WHERE action = 'claim-end' AND claim = ?")
      .get(before.claim?.id ?? "") as Record<string, unknown>;
    assert.deepEqual({ ...event }, { by: "team-handoffs", outcome: "revoked", reason: "reassigned" });

    for (let minute = 0; minute < 12 && (await taskOf(h, team, "x")).status !== "done"; minute++) await wait(h, 1);
    const after = await taskOf(h, team, "x");
    assert.equal(after.status, "done", JSON.stringify([after.listed, after.needsOwner, after.claim]));
    // The files say who wrote what: the former worker's part stands, and the successor wrote the rest under its own claim.
    assert.deepEqual(
      stampsIn(h, before.task).map((s) => [s.session, s.part]),
      [
        [team.worker, 0],
        [team.spare, 1],
        [team.spare, 2],
      ],
    );
    assert.deepEqual(wrong(h, team.stamps), []);
    assert.deepEqual(moved(numbers, counts(h, team.run.id)), []);
    assert.deepEqual(team.refused, []);
    // The owner's view names the handoff, and where it stands is read from the task: taken.
    const view = await h.owner.autonomy(team.run.id);
    assert.deepEqual(
      view.reassignments?.map((m) => [m.from, m.to, m.state, m.reason, m.policy]),
      [[team.worker, team.spare, "taken", "It has made no progress for a while.", 1]],
    );
    assert.deepEqual(view.acts, [], "a leader's handoff is no act of the engine's own");
    const end = await finish(h, team.project);
    assert.deepEqual([end.run?.state, end.run?.reason], ["ended", "completed"]);
    assert.deepEqual(
      end.completions.map((c) => [c.by, c.holders]),
      [["engine", [team.spare, team.worker].sort()]],
    );
  }, qualified()));

test("Reassignment: each thing that isn't as the request says refuses it, and a refusal changes nothing", () =>
  rehearse(async (h) => {
    const team = await handed(h, { policy: { reassignments: 1 } });
    // The owner's list names more than may take this task: the engine's rules hold whatever the list says.
    const policy = await h.owner.setAutonomy(team.run.id, 1, {
      minutes: 600,
      workers: [team.spare, team.other, team.reviewer, team.leader, team.worker],
      reassignments: 1,
    });
    assert.equal(policy.policy.revision, 2);
    const base = await request(h, team, "x", team.spare);
    const as = ledger(h);
    const refused = async (how: string, args: Record<string, unknown>, lacks?: string, by = team.leader) => {
      const answer = await directly(h, by, args);
      assert.deepEqual([answer.how, answer.result?.lacks], [how, lacks], JSON.stringify(args));
      assert.equal(ledger(h), as, `${how} changed nothing`);
    };
    // Who asks: only the session that leads the run, under the designation it leads by.
    await refused("not-leading", base, undefined, team.reviewer);
    await refused("not-leading", base, undefined, team.spare);
    await refused("not-leading", { ...base, designation: "no-such-designation" });
    await refused("not-leading", { ...base, run: "no-such-run" });
    // What it asks: a task of this run, as it stands.
    await refused("unknown", { ...base, task: "no-such-task" });
    await refused("stale", { ...base, claim: "no-such-claim" });
    await refused("stale", { ...base, claim: undefined });
    await refused("stale", { ...base, from: team.spare });
    // To whom: a session of the owner's list that had no part in the task, isn't its reviewer, and is there.
    await refused("not-eligible", { ...base, to: team.worker }, "self");
    await refused("not-eligible", { ...base, to: team.leader }, "self");
    await refused("not-eligible", { ...base, to: `test-steady:${FOURTH}` }, "not-listed");
    await refused("not-eligible", { ...base, to: team.reviewer }, "reviews-it");
    h.agents.close(team.spare);
    await refused("not-eligible", base, "not-there");
    h.agents.reopen(team.spare);
    // Through the tool itself: a request that leaves something out is no request, and a session that doesn't lead is told so.
    const [incomplete, notMine] = [
      ...(await asks(h, team.leader, [["team_run", { ...base, reason: undefined }]])),
      ...(await asks(h, team.reviewer, [["team_run", base]])),
    ];
    assert.deepEqual([came(incomplete), came(notMine)], ["invalid", "not-leading"]);

    // A worker in a turn is at work: nothing is taken from it, whatever the turn is doing.
    let busy: string | undefined;
    const asked = once(h, { session: team.worker, tool: "report_progress" }, async () => {
      busy = (await directly(h, team.leader, base)).how;
    });
    await nudge(h, team.worker);
    assert.deepEqual([asked(), busy], [true, "worker-busy"]);
    assert.deepEqual(
      stampsIn(h, String(base.task)).map((s) => [s.session, s.part]),
      [
        [team.worker, 0],
        [team.worker, 1],
      ],
    );

    // As it stands now, it is made. The same request again answers what was recorded, and does nothing twice.
    const made = await directly(h, team.leader, base);
    assert.equal(made.how, "ok", JSON.stringify(made.result));
    const after = ledger(h);
    const again = await directly(h, team.leader, base);
    assert.deepEqual([again.how, again.result.repeated, again.result.handoff, again.result.state], ["ok", true, made.result.handoff, "pending"]);
    // Its id names that handoff and no other.
    assert.equal((await directly(h, team.leader, { ...base, to: team.other })).how, "request-reused");
    // The owner allowed one under this revision. Not back to the session it was taken from, either, under any number.
    const next = { ...base, request: "r-x-2", from: team.spare, claim: undefined };
    assert.equal((await directly(h, team.leader, { ...next, to: team.other })).how, "reassignments-used");
    assert.equal(ledger(h), after);
    await h.owner.setAutonomy(team.run.id, 2, { minutes: 600, workers: [team.spare, team.other, team.worker], reassignments: 2 });
    const back = await directly(h, team.leader, { ...next, to: team.worker });
    assert.deepEqual([back.how, back.result.lacks], ["not-eligible", "was-removed"]);
    assert.equal(h.parts.db.prepare("SELECT count(*) AS n FROM team_handoffs").get()?.n, 1);
    assert.deepEqual(wrong(h, team.stamps), []);
  }, qualified()));

/** A worker that takes its task, writes a part, and in its next turn says it waits on its tests. Then it is `then`. */
function waiting(then: Script): Script {
  let turns = 0;
  return async (turn) => {
    if (turns++ !== 1) return then(turn);
    const view = (await turn.call("list_tasks")).result as { tasks: AgentTask[] };
    for (const task of view.tasks)
      if (task.claim && "id" in task.claim)
        await turn.call("report_progress", {
          claim: task.claim.id,
          progress: "in_progress",
          note: "Started the tests.",
          waitingOn: { kind: "tests", minutes: 30, note: "The task's test run." },
        });
  };
}

test("Reassignment: a wait that may still write and work that waits for its review hold a handoff, and the successor reads what the session before it left", () =>
  rehearse(async (h) => {
    const team = await handed(h, { worker: (stamps, refused) => waiting(stamping(stamps, refused, { perTurn: 2 })) });
    const x = await taskOf(h, team, "x");
    const as = ledger(h);
    // It said it waits on its tests. Nothing here can see what those write, so the task stays where it is: the handoff is held.
    await nudge(h, team.worker);
    assert.equal((await taskOf(h, team, "x")).waits, "background");
    const held = await reassign(h, team, await request(h, team, "x", team.spare));
    assert.equal(held.how, "wait-open", JSON.stringify(held.result));
    // Due or not: it ends when its holder reports, never by the clock. The worker's client is closed meanwhile, so it
    // says nothing when its wait is due: a quiet worker with a wait keeps its task.
    h.agents.close(team.worker);
    await wait(h, 31);
    assert.equal((await directly(h, team.leader, await request(h, team, "x", team.spare))).how, "wait-open");
    assert.equal(JSON.parse(ledger(h)).handoffs.length, JSON.parse(as).handoffs.length);

    // It comes back, reports, writes the rest and proposes. With nobody reviewing yet, that waits for its verdict:
    // delivered work is reviewed, not handed over.
    h.agents.close(team.reviewer);
    h.agents.reopen(team.worker);
    await nudge(h, team.worker);
    const proposed = await taskOf(h, team, "x");
    assert.deepEqual([proposed.proposal?.state, proposed.waits === "background"], ["pending", false]);
    assert.equal((await directly(h, team.leader, await request(h, team, "x", team.spare))).how, "proposal-waiting");

    // The reviewer sends it back. That is a worker with work to do again, and a leader may judge that another session
    // should do it. The worker's client is closed meanwhile, so that it doesn't answer the review before its leader does.
    h.agents.close(team.worker);
    play(h, team.reviewer, insisting);
    h.agents.reopen(team.reviewer);
    await wait(h, 3);
    const sentBack = await taskOf(h, team, "x");
    assert.deepEqual([sentBack.reviews.at(-1)?.verdict, sentBack.needsOwner], ["changes-requested", []], JSON.stringify(sentBack.reviews));
    play(h, team.reviewer, reviewer());
    // The successor only looks, so that what it is shown can be read before it does anything.
    const shown: Array<AgentTask & { handoff?: HandoffReading }> = [];
    let note: unknown;
    play(h, team.spare, async (turn) => {
      const view = (await turn.call("list_tasks")).result;
      note = view.handoffNote;
      shown.push(...view.tasks);
    });
    const made = await reassign(h, team, await request(h, team, "x", team.spare, { reason: "The review found the same thing twice." }));
    assert.equal(made.how, "ok", JSON.stringify(made.result));
    await wait(h, 2);
    const mine = shown.find((t) => t.id === x.task && t.handoff);
    assert.ok(mine?.handoff, `the successor is shown the handoff with its offer: ${JSON.stringify(shown.map((t) => Object.keys(t)))}`);
    const reading = mine.handoff;
    assert.equal(typeof note, "string");
    assert.equal(reading.reason, "The review found the same thing twice.");
    // The exact changes: every turn of the former worker while it held the task, with the files it was measured to change.
    assert.deepEqual([...new Set(reading.changes.flatMap((t) => t.files.map((f) => f.path)))], [workFile(x.task)], JSON.stringify(reading.changes));
    assert.deepEqual(reading.changedSince, []);
    // The evidence: what it proposed, as it gave it, and what became of the proposal.
    assert.deepEqual(
      reading.proposals.map((p) => [p.state, (p.evidence as Array<{ ref: string }>)[0]?.ref, (p.report as { summary?: string } | null)?.summary]),
      [["stale", workFile(x.task), "Every part is there."]],
    );
    // The pending checks: what it said it had started, and how that wait ended.
    assert.deepEqual(
      reading.checks.map((c) => [c.kind, c.note, c.how]),
      [["tests", "The task's test run.", "reported"]],
    );
    // The open findings: what the last review asked for and nobody has answered.
    assert.deepEqual(reading.openFindings, [{ text: "I don't accept this part.", criterion: 2 }]);
    assert.ok(reading.notes.some((n) => n.text === "Started the tests."));
    // Nobody is named in it: who did the work before is no part of what the successor needs.
    assert.ok(!JSON.stringify(reading).includes(team.worker));
    // Nobody else is shown it: not the former worker, and not the reviewer.
    for (const other of [team.worker, team.reviewer]) {
      if (other === team.worker) h.agents.reopen(other);
      const [view] = await asks(h, other, [["list_tasks", {}]]);
      assert.ok(!JSON.stringify(view.result).includes('"handoff"'), other);
    }

    // It takes the task and answers the finding. The reviewer that sent it back is still its reviewer, and approves.
    play(h, team.spare, stamping(team.stamps, team.refused));
    await nudge(h, team.spare);
    for (let minute = 0; minute < 12 && (await taskOf(h, team, "x")).status !== "done"; minute++) await wait(h, 1);
    const done = await taskOf(h, team, "x");
    assert.deepEqual([done.status, done.reviewer, done.claim?.session], ["done", team.reviewer, team.spare], JSON.stringify([done.listed, done.needsOwner]));
    assert.deepEqual(wrong(h, team.stamps), []);
  }, qualified()));

test("Reassignment: a policy that was withdrawn, ran out, is paused, has no turns left or doesn't say the term allows none, and a refusal changes nothing", () =>
  rehearse(async (h) => {
    const team = await handed(h);
    const run = team.run.id;
    const base = await request(h, team, "x", team.spare);
    const numbers = counts(h, run);
    const refused = async (how: string, why: string) => {
      const as = ledger(h);
      const answer = await directly(h, team.leader, base);
      assert.equal(answer.how, how, `${why}: ${JSON.stringify(answer.result)}`);
      assert.equal(ledger(h), as, `${why} changed nothing`);
    };
    // The owner pauses the run, and then everything.
    await h.owner.pauseRun(run);
    await refused("not-allowed", "the run is paused");
    await h.owner.resumeRun(run);
    await h.owner.pauseAll();
    await refused("not-allowed", "everything is paused");
    await h.owner.resumeAll();
    // The run has used its turns: a successor could never be woken, and the limit is the owner's.
    await h.owner.limitRun(run, numbers.turnsUsed);
    await refused("turn-limit", "the turn limit is reached");
    await h.owner.limitRun(run, numbers.turnLimit);
    // A revision that doesn't say the term: what the page writes today.
    await h.owner.setAutonomy(run, 1, { minutes: 600, workers: [team.spare, team.other] });
    assert.equal((await h.owner.autonomy(run)).policy?.reassignments, undefined);
    await refused("not-allowed", "the policy doesn't say it");
    // Withdrawn.
    await h.owner.setAutonomy(run, 2, { minutes: 600, workers: [team.spare, team.other], reassignments: 1 });
    await h.owner.withdrawAutonomy(run, 3);
    await refused("not-allowed", "the policy was withdrawn");
    // Past its time.
    await h.owner.setAutonomy(run, 3, { minutes: 5, workers: [team.spare, team.other], reassignments: 1 });
    h.advance(5 * 60_000);
    await refused("not-allowed", "the policy ran out");
    // Storage holds the same, whoever writes: no handoff is recorded under a policy that doesn't stand.
    const x = await taskOf(h, team, "x");
    assert.throws(
      () =>
        h.parts.db
          .prepare(
            `INSERT INTO team_handoffs(id, run, task, request, policy, asked_by, designation, from_session, from_claim, to_session, why, events, at)
             VALUES ('h', ?, ?, 'r', 4, ?, ?, ?, NULL, ?, 'why', 0, ?)`,
          )
          .run(run, x.task, team.leader, team.leads, team.worker, team.spare, Date.now()),
      /recorded under the run's policy as it stands/,
    );
    // Allowed again by the owner, it is made: under the revision that stands, and none of the run's numbers moved by it.
    await h.owner.setAutonomy(run, 4, { minutes: 600, workers: [team.spare, team.other], reassignments: 1 });
    const before = counts(h, run);
    const made = await directly(h, team.leader, base);
    assert.deepEqual([made.how, made.result?.policy], ["ok", 5], JSON.stringify(made.result));
    assert.deepEqual(moved(before, counts(h, run)), []);
    await h.settle({ idleAdvances: 0 });
    assert.deepEqual(wrong(h, team.stamps), []);
  }, qualified()));

test("Reassignment: what a former worker sends after the handoff is refused and completes nothing, and a careful one writes nothing", () =>
  rehearse(async (h) => {
    const team = await handed(h);
    const x = await taskOf(h, team, "x");
    const former = x.claim?.id ?? "";
    // The successor only looks for now: the task is its own, and waits for it to take it.
    play(h, team.spare, onlooker);
    assert.equal((await directly(h, team.leader, await request(h, team, "x", team.spare))).how, "ok");
    await h.settle({ idleAdvances: 0 });
    const pending = await taskOf(h, team, "x");
    assert.deepEqual([pending.reservedFor, pending.claim?.state], [team.spare, "revoked"]);
    // The former worker's next turn: it reports on its claim as it knew it, and is told it isn't its own any more.
    await nudge(h, team.worker);
    assert.deepEqual(
      team.refused.map((r) => [r.session, r.claim]),
      [[team.worker, former]].slice(0, team.refused.length),
    );
    // Whatever it sends on that claim: a report, a wait, a proposal, a release.
    const late = await asks(h, team.worker, [
      ["report_progress", { claim: former, progress: "in_progress", note: "Still on it." }],
      ["report_progress", { claim: former, waitingOn: { kind: "tests", minutes: 10 } }],
      [
        "report_progress",
        {
          claim: former,
          proposal: {
            revision: x.revision,
            evidence: [{ label: "file", ref: workFile(x.task) }],
            report: {
              revision: x.revision,
              criteria: x.rubric.map((_, index) => ({ index, status: "met", evidence: [0] })),
              verification: [{ what: "Read it", result: "passed" }],
              summary: "Done.",
            },
          },
        },
      ],
      ["claim_task", { task: x.task }],
      ["release_task", { claim: former, reason: "Giving it back." }],
    ]);
    assert.ok(
      late.every((a) => came(a) !== "ok"),
      JSON.stringify(late.map(came)),
    );
    const after = await taskOf(h, team, "x");
    assert.deepEqual([after.reservedFor, after.status, after.proposal?.by ?? null], [team.spare, "open", null]);
    // It wrote nothing after its claim ended: the file holds what it had written before, and no more.
    assert.deepEqual(
      stampsIn(h, x.task).map((s) => [s.session, s.part]),
      [[team.worker, 0]],
    );
    // The successor takes the task and finishes it. It is completed once, by the claim that holds it.
    play(h, team.spare, stamping(team.stamps, team.refused));
    await nudge(h, team.spare);
    for (let minute = 0; minute < 15 && (await taskOf(h, team, "x")).status !== "done"; minute++) await wait(h, 1);
    assert.equal((await taskOf(h, team, "x")).status, "done");
    assert.deepEqual(wrong(h, team.stamps), []);
    assert.deepEqual(
      (await h.owner.autonomy(team.run.id)).reassignments?.map((m) => m.state),
      ["taken"],
    );
  }, qualified()));

test("Reassignment, off: an engine that isn't told it is qualified writes no policy with the term, names no such action, and refuses whatever a ledger says", () =>
  rehearse(async (h) => {
    // This harness is as src/main.ts composes the engine: nothing says the behaviour is qualified.
    const team = await handed(h, { policy: { reassignments: 0 } });
    const run = team.run.id;
    // The owner's own route refuses the term, for a new policy and for a run's first.
    const set = await h.workbench("POST", AUTONOMY, { action: "set", run, standing: true, revision: 1, minutes: 60, workers: [team.spare], reassignments: 1 });
    assert.deepEqual([set.status, set.body.code], [409, "not-qualified"]);
    const start = await h.workbench("POST", "/api/v1/working-state/runs", {
      action: "start",
      project: team.project,
      goal: "Another goal.",
      leader: team.leads,
      autonomy: { minutes: 60, workers: [team.spare], reassignments: 1 },
    });
    assert.notEqual(start.status, 200, JSON.stringify(start.body));
    assert.equal((await h.owner.autonomy(run)).policy?.revision, 1);
    assert.equal(h.parts.db.prepare("SELECT count(*) AS n FROM team_autonomy WHERE reassignments > 0").get()?.n, 0);
    // The leader's tool names neither action, and takes neither.
    const base = await request(h, team, "x", team.spare);
    const [status, tried, listed] = await asks(h, team.leader, [
      ["team_run", { action: "status", run, designation: team.leads }],
      ["team_run", base],
      ["team_run", { action: "handoffs", run, designation: team.leads }],
    ]);
    assert.equal(status.result.allowance.reassignments, undefined);
    assert.deepEqual([came(tried), came(listed)], ["invalid", "invalid"]);
    const tool = h.parts.tools.list().find((t) => t.name === "team_run");
    assert.ok(tool && !JSON.stringify(tool).includes("reassign"), "the tool's description and schema say nothing of it");
    // And the part itself, asked straight: refused before it reads anything.
    const as = ledger(h);
    assert.equal((await directly(h, team.leader, base)).how, "not-qualified");
    assert.equal(ledger(h), as);
    // A ledger that says the term all the same, written by something that isn't this engine: it allows nothing here.
    h.parts.db
      .prepare(
        `INSERT INTO team_autonomy(run, revision, written_at, until, workers, reviewers, standby, succession, scoped_handoff, end_claims, grace_ms, acts_max, review_rounds, reassignments)
         SELECT run, 2, ?, until, workers, reviewers, standby, succession, scoped_handoff, end_claims, grace_ms, acts_max, review_rounds, 3 FROM team_autonomy WHERE run = ?`,
      )
      .run(Date.now(), run);
    assert.equal((await h.owner.autonomy(run)).policy?.reassignments, 3);
    const [told] = await asks(h, team.leader, [["team_run", { action: "status", run, designation: team.leads }]]);
    assert.deepEqual([told.result.allowance.revision, told.result.allowance.reassignments], [2, undefined]);
    const still = ledger(h);
    assert.equal((await directly(h, team.leader, base)).how, "not-qualified");
    assert.equal(ledger(h), still);
  }));
