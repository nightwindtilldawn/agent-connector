// What an agent's call is compared with (docs/adr/0007-team-coordination-loop.md; docs/working-state-claiming.md, rules
// 9 and 12): every call that changes something names what its caller read, by an id or a revision. When that changed
// before the call arrived, the call is refused and changes nothing. The same call sent again changes nothing more.
// The calls go through the agent API as a relay makes them, on the cast of team-power.test.ts.
import assert from "node:assert/strict";
import test from "node:test";
import { PLAN_SCHEMA } from "../src/api-types.ts";
import { type Cast, cast, held, passed, PLAIN } from "./team-cast.ts";
import { engine, LEAD, REVIEWER, REVIEWER2, type Setup, task, WORKER, WORKER2 } from "./team-engine.ts";

type Call = [session: string, tool: string, args: Record<string, unknown>];
const approved = { verdict: "approved", findings: [], summary: "Looked." };
const revisionOf = (s: Setup, id: string) => s.workingState.task(id)!.revision;
/** The owner edits a task, and approves it as it then stands or not. */
function edits(s: Setup, id: string, approve = true) {
  const { schema: _s, revision, createdAt: _c, updatedAt: _u, ...input } = s.workingState.task(id)!;
  s.workingState.update({ ...input, objective: "Another." }, revision);
  if (approve) s.teamRuns.approveTask(id, revisionOf(s, id));
}
const claimOn = (s: Setup, id: string) => (s.db.prepare("SELECT id FROM work_claims WHERE task = ? AND state = 'active'").get(id) as { id: string }).id;
/** A completion proposal for a task as it stands now. */
const completion = (s: Setup, id: string) => {
  const revision = revisionOf(s, id);
  return { revision, evidence: [{ label: "check", ref: "ran it" }], report: { revision, criteria: [{ index: 0, status: "met", evidence: [0] }] } };
};
const again = async (c: Cast, id: string) => (await c.say(WORKER, "report_progress", { claim: claimOn(c.s, id), proposal: completion(c.s, id) })).body;
/** The owner stops the run and starts another under the same leader. */
const another = async (c: Cast) => {
  c.s.teamRuns.stop(c.run);
  c.s.start();
  await c.s.workClaims.teamSettled();
};

/**
 * Each call with what it names of what its caller read, and what can change before it arrives. `stops`: the call is
 * refused and changes nothing. `goes`: what it names still stands, so it is taken (said why).
 *
 * By the documents: a verdict is for one proposal, which is for one revision ("the proposal made for the task's
 * approved revision"); an offer is for one revision and one session; a claim on a run's task is the named session's,
 * and "nothing can be claimed or offered in the gap" between an edit and its approval; a proposal of completion names
 * the revision read; a plan answers one run's request under the designation that leads it.
 */
interface Row {
  call(c: Cast): Call;
  stops: Record<string, (c: Cast) => unknown>;
  goes?: Record<string, (c: Cast) => unknown>;
}
const ROWS: Record<string, Row> = {
  "a verdict, by the review it names": {
    call: (c) => [REVIEWER, "review_task", { review: c.own[REVIEWER]!.review, ...approved }],
    stops: {
      "the worker proposed again": (c) => again(c, c.one),
      "the owner edited the task": (c) => edits(c.s, c.one),
      "the owner edited the task and hasn't approved it": (c) => edits(c.s, c.one, false),
      "the owner declined the proposal": (c) =>
        c.s.workClaims.decideProposal(c.s.workClaims.runTasks(c.run).find((t) => t.task === c.one)!.proposal!.id, false),
      "the owner named another reviewer": (c) => c.s.teamRuns.setReviewer(c.one, REVIEWER2),
      "the owner named another reviewer, and this one again": (c) => [REVIEWER2, REVIEWER].map((r) => c.s.teamRuns.setReviewer(c.one, r)),
      "the worker gave the task back": (c) => c.say(WORKER, "release_task", { claim: c.own[WORKER]!.claim, reason: "No." }),
      "the owner ended the claim": (c) => c.s.workClaims.revokeClaim(c.own[WORKER]!.claim),
    },
    // The task is an ordinary one then, and its proposal and review stand as the owner's own confirmation would need them.
    goes: { "the run ended and another began": another },
  },
  "taking a review, by the proposal it names": {
    call: (c) => [REVIEWER, "review_task", { designation: c.own[REVIEWER]!.designation, proposal: c.proposal }],
    stops: {
      "the worker proposed again": (c) => again(c, c.three),
      "the owner edited the task": (c) => edits(c.s, c.three),
      "the owner declined the proposal": (c) => c.s.workClaims.decideProposal(c.proposal, false),
      "the owner named another reviewer": (c) => c.s.teamRuns.setReviewer(c.three, REVIEWER2),
      "the owner ended the claim": (c) => c.s.workClaims.revokeClaim(claimOn(c.s, c.three)),
    },
    goes: { "the owner named another reviewer, and this one again": (c) => [REVIEWER2, REVIEWER].map((r) => c.s.teamRuns.setReviewer(c.three, r)) },
  },
  "accepting an offer, by the offer it names": {
    call: (c) => [WORKER2, "claim_task", { task: c.two, offer: c.own[WORKER2]!.offer }],
    stops: {
      "the owner edited the task": (c) => edits(c.s, c.two),
      "the owner edited the task and hasn't approved it": (c) => edits(c.s, c.two, false),
      "the owner named another worker": (c) => c.s.teamRuns.setAgent(c.two, WORKER),
      "the owner named another worker, and this one again": (c) => [WORKER, WORKER2].map((w) => c.s.teamRuns.setAgent(c.two, w)),
      "it declined the offer": (c) => c.say(WORKER2, "release_task", { offer: c.own[WORKER2]!.offer }),
      "the run ended and another began": another,
    },
  },
  "claiming the task the plan names it for, with no offer named": {
    call: (c) => [WORKER2, "claim_task", { task: c.four }],
    stops: { "the owner named another worker": (c) => c.s.teamRuns.setAgent(c.four, WORKER) },
    // It names no revision: a claim is on the task as it stands, and lets its holder report on that. The task is
    // reserved for this session "at any revision", so before the owner approved an edit as well: its claim is by
    // the project's ordinary rules, and nothing the approval would have to undo.
    goes: {
      "the owner edited the task": (c) => edits(c.s, c.four),
      "the owner edited the task and hasn't approved it": (c) => edits(c.s, c.four, false),
      "the run ended and another began": another,
    },
  },
  "declining an offer, by the offer it names": {
    call: (c) => [WORKER2, "release_task", { offer: c.own[WORKER2]!.offer }],
    stops: {
      "the owner edited the task": (c) => edits(c.s, c.two),
      "the owner named another worker": (c) => c.s.teamRuns.setAgent(c.two, WORKER),
      "it accepted the offer": (c) => c.say(WORKER2, "claim_task", { task: c.two, offer: c.own[WORKER2]!.offer }),
      "the run ended and another began": another,
    },
  },
  "proposing completion, by the claim and the revision it names": {
    call: (c) => [WORKER, "report_progress", { claim: c.own[WORKER]!.claim, proposal: completion(c.s, c.one) }],
    stops: {
      "the owner edited the task": (c) => edits(c.s, c.one),
      "the owner edited the task and hasn't approved it": (c) => edits(c.s, c.one, false),
      "the owner ended the claim": (c) => c.s.workClaims.revokeClaim(c.own[WORKER]!.claim),
      "the owner named another worker": (c) => [c.s.workClaims.revokeClaim(c.own[WORKER]!.claim), c.s.teamRuns.setAgent(c.one, WORKER2)],
    },
    goes: { "the run ended and another began": another },
  },
  "giving a task back, by the claim it names": {
    call: (c) => [WORKER, "release_task", { claim: c.own[WORKER]!.claim, reason: "No." }],
    stops: { "the owner ended the claim": (c) => c.s.workClaims.revokeClaim(c.own[WORKER]!.claim) },
    goes: { "the owner edited the task": (c) => edits(c.s, c.one), "the run ended and another began": another },
  },
  "a leader's offer, by the revision it names": {
    call: (c) => [LEAD, "assign_task", { designation: c.own[LEAD]!.designation, task: c.loose, revision: revisionOf(c.s, c.loose), to: REVIEWER2 }],
    stops: {
      "the owner edited the task": (c) => edits(c.s, c.loose, false),
      "another session claimed it": (c) => c.say(PLAIN, "claim_task", { task: c.loose }),
      "the owner offered it to another": (c) => c.s.workClaims.offer(c.loose, revisionOf(c.s, c.loose), PLAIN),
    },
    goes: { "the run ended and another began": another },
  },
};

/** The call as its caller would send it now, then the change, then the call. What the ledger holds before and after it, and its answer. */
async function late(row: Row, change: (c: Cast) => unknown) {
  const c = await cast("running");
  try {
    const [session, tool, args] = row.call(c);
    await change(c);
    await c.s.workClaims.teamSettled();
    const before = held(c.s);
    const answer = await c.say(session, tool, args);
    return { answer, changed: JSON.stringify(held(c.s)) !== JSON.stringify(before) };
  } finally {
    await c.close();
  }
}

for (const [what, row] of Object.entries(ROWS))
  test(`${what}: refused, and nothing changes, when what it names changed before it arrived`, async () => {
    const wrong: string[] = [];
    const sent = await late(row, () => {});
    if (!passed(sent.answer) || !sent.changed) wrong.push(`sent at once: ${JSON.stringify(sent.answer.body)}`);
    for (const [changed, change] of Object.entries(row.stops)) {
      const { answer, changed: wrote } = await late(row, change);
      // Refused by a rule, never by an error on the way.
      if (passed(answer) || answer.status !== 200 || wrote) wrong.push(`${changed}: ${wrote ? "it changed something: " : ""}${JSON.stringify(answer.body)}`);
    }
    for (const [changed, change] of Object.entries(row.goes ?? {})) {
      const { answer } = await late(row, change);
      if (!passed(answer)) wrong.push(`${changed}: ${JSON.stringify(answer.body)}`);
    }
    assert.deepEqual(wrong, []);
  });

test("a plan is refused when the request it answers is over: another run, an approved plan, a revision the owner wrote", async () => {
  const plan = (name: string) => ({ schema: PLAN_SCHEMA, workstream: { create: { name, purpose: "" } }, tasks: [task("more")] });
  const rows: Record<string, [change: (c: Cast, run: string) => unknown, goes: boolean]> = {
    nothing: [() => {}, true],
    "the run ended and another began": [(c, run) => [c.s.teamRuns.stop(run), c.s.start()], false],
    "the owner approved its earlier plan": [(c, run) => c.s.decide(run, "approve"), false],
    "the owner wrote a revision of its earlier plan": [
      (c, run) => {
        const waiting = c.s.teamPlans.waitingFor(run)!;
        c.s.teamPlans.edit(waiting.id, waiting.revision, plan("The owner's"));
      },
      false,
    ],
    // It is asked for another then.
    "the owner declined its earlier plan": [(c, run) => c.s.decide(run, "decline"), true],
  };
  for (const [what, [change, goes]] of Object.entries(rows)) {
    const c = await cast("ended");
    try {
      const run = c.s.start();
      const call = { run, designation: c.own[LEAD]!.designation, plan: plan("First") };
      assert.ok(passed(await c.say(LEAD, "propose_plan", call)), what);
      await change(c, run);
      const plans = () => JSON.stringify(c.s.db.prepare("SELECT id, run, revision, state, author FROM team_plans ORDER BY run, revision").all());
      const before = plans();
      const answer = await c.say(LEAD, "propose_plan", { ...call, plan: plan("Second") });
      assert.deepEqual([passed(answer), answer.status, plans() !== before], [goes, 200, goes], `${what}: ${JSON.stringify(answer.body)}`);
      // One plan waits at most, whichever was sent last: the earlier one of the leader's is over.
      assert.ok(c.s.teamPlans.list(c.s.teamRuns.list(c.s.project)[0]!.id).filter((p) => p.state === "proposed").length <= 1, what);
    } finally {
      await c.close();
    }
  }
  // Sent again under its request id: answered as before with nothing new, and refused once the request it answered is over.
  const c = await cast("ended");
  try {
    const run = c.s.start();
    const call = { run, designation: c.own[LEAD]!.designation, plan: plan("First") };
    const first = await c.say(LEAD, "propose_plan", call, "same");
    const again = await c.say(LEAD, "propose_plan", call, "same");
    assert.deepEqual([passed(first), again.body, c.s.teamPlans.list(run).length], [true, first.body, 1]);
    c.s.teamRuns.stop(run);
    c.s.start();
    assert.equal(passed(await c.say(LEAD, "propose_plan", call, "same")), false, "the run it named ended");
    assert.equal(c.s.db.prepare("SELECT count(*) AS n FROM team_plans").get()!.n, 2, "the cast's own plan and this one");
  } finally {
    await c.close();
  }
});

/** Each call sent twice. With a new request id: the second is `taken` as a new act, or says what there is, or is refused. */
const TWICE: Record<string, { call(c: Cast): Call; anew: "the same again" | "refused" | "a new one"; other(c: Cast): Record<string, unknown> }> = {
  "accepting an offer": { call: ROWS["accepting an offer, by the offer it names"]!.call, anew: "refused", other: (c) => ({ task: c.loose }) },
  "claiming with no offer named": {
    call: ROWS["claiming the task the plan names it for, with no offer named"]!.call,
    anew: "the same again",
    other: (c) => ({ task: c.loose }),
  },
  "declining an offer": { call: ROWS["declining an offer, by the offer it names"]!.call, anew: "refused", other: () => ({ reason: "Other words." }) },
  "taking a review": { call: ROWS["taking a review, by the proposal it names"]!.call, anew: "the same again", other: () => ({ proposal: "another" }) },
  "a verdict": { call: ROWS["a verdict, by the review it names"]!.call, anew: "refused", other: () => ({ summary: "Other words." }) },
  // Whoever reviews it is asked again: nothing tells a retry from a worker that proposes anew.
  "proposing completion": {
    call: ROWS["proposing completion, by the claim and the revision it names"]!.call,
    anew: "a new one",
    other: () => ({ note: "Other words." }),
  },
  "giving a task back": { call: ROWS["giving a task back, by the claim it names"]!.call, anew: "refused", other: () => ({ reason: "Other words." }) },
  "a leader's offer": { call: ROWS["a leader's offer, by the revision it names"]!.call, anew: "the same again", other: () => ({ to: PLAIN }) },
};

test("a call sent again under its request id is answered as before and changes nothing; under that id with other words it is refused", async () => {
  for (const [what, row] of Object.entries(TWICE)) {
    const c = await cast("running");
    try {
      const [session, tool, args] = row.call(c);
      const first = await c.say(session, tool, args, "same");
      assert.ok(passed(first), `${what}: ${JSON.stringify(first.body)}`);
      const before = held(c.s);
      const second = await c.say(session, tool, args, "same");
      assert.deepEqual(second.body, first.body, what);
      const other = await c.say(session, tool, { ...args, ...row.other(c) }, "same");
      assert.match(JSON.stringify(other.body), /"code":"request-reused"/, what);
      assert.deepEqual(held(c.s), before, what);
    } finally {
      await c.close();
    }
  }
});

test("a call sent again under a new request id acts once: it is refused, or told what there is already, and only a new proposal is a new act", async () => {
  for (const [what, row] of Object.entries(TWICE)) {
    const c = await cast("running");
    try {
      const [session, tool, args] = row.call(c);
      const first = await c.say(session, tool, args);
      assert.ok(passed(first), `${what}: ${JSON.stringify(first.body)}`);
      const before = held(c.s);
      const second = await c.say(session, tool, args);
      if (row.anew === "refused") assert.deepEqual([passed(second), second.status], [false, 200], `${what}: ${JSON.stringify(second.body)}`);
      else assert.ok(passed(second), `${what}: ${JSON.stringify(second.body)}`);
      if (row.anew === "a new one") {
        // The earlier proposal is over with its review, and one stands.
        const proposals = c.s.db.prepare("SELECT state FROM work_proposals WHERE task = ? ORDER BY at, rowid").all(c.one);
        assert.deepEqual(proposals.map((p) => p.state).slice(-2), ["superseded", "pending"], what);
        assert.notEqual(second.body.result.proposal, first.body.result.proposal, what);
      } else {
        assert.deepEqual(held(c.s), before, what);
        if (row.anew === "the same again") assert.equal(second.body.result.existing, true, what);
      }
    } finally {
      await c.close();
    }
  }
});

test("two sessions that make the same call at once: one is taken, the other is told so, whichever is sent first", async () => {
  for (const order of [
    [WORKER2, PLAIN],
    [PLAIN, WORKER2],
  ]) {
    const c = await cast("running");
    try {
      // The owner's own task, which anybody in the project may claim.
      const answers = await Promise.all(order.map((session) => c.say(session, "claim_task", { task: c.loose })));
      assert.deepEqual(answers.map((a) => a.body.result.code ?? "taken").sort(), ["claimed", "taken"], JSON.stringify(answers.map((a) => a.body)));
      assert.equal(c.s.db.prepare("SELECT count(*) AS n FROM work_claims WHERE task = ? AND state = 'active'").get(c.loose)!.n, 1);
      // And one session's own call twice at once, under two request ids: one claim.
      const both = await Promise.all([1, 2].map(() => c.say(WORKER2, "claim_task", { task: c.four })));
      assert.deepEqual(
        both.map((a) => [passed(a), a.body.result.existing ?? false]).sort(),
        [
          [true, false],
          [true, true],
        ].sort(),
      );
      assert.equal(c.s.db.prepare("SELECT count(*) AS n FROM work_claims WHERE task = ? AND state = 'active'").get(c.four)!.n, 1);
      // Two reviewers take the same proposal at once: the one the plan names has it.
      const takes = await Promise.all([REVIEWER2, REVIEWER].map((r) => c.say(r, "review_task", { designation: c.own[r]!.designation, proposal: c.proposal })));
      assert.deepEqual(takes.map(passed), [false, true]);
      // One session's acceptance of an offer, and its verdict, each twice at once: one claim and one verdict.
      const accepts = await Promise.all([1, 2].map(() => c.say(WORKER2, "claim_task", { task: c.two, offer: c.own[WORKER2]!.offer })));
      assert.equal(accepts.filter(passed).length >= 1, true);
      assert.equal(c.s.db.prepare("SELECT count(*) AS n FROM work_claims WHERE task = ?").get(c.two)!.n, 1);
      const verdicts = await Promise.all([1, 2].map(() => c.say(REVIEWER, "review_task", { review: c.own[REVIEWER]!.review, ...approved })));
      assert.equal(verdicts.filter(passed).length, 1);
      assert.equal(c.s.db.prepare("SELECT count(*) AS n FROM work_reviews WHERE task = ? AND verdict_seq IS NOT NULL").get(c.one)!.n, 1);
    } finally {
      await c.close();
    }
  }
});

test("a leader withdraws the offer it names while that is open: not one that was accepted, declined or withdrawn already", async () => {
  const ends: Record<string, [(c: Cast, offer: string) => unknown, boolean]> = {
    nothing: [() => {}, true],
    "its session accepted it": [(c, offer) => c.say(REVIEWER2, "claim_task", { task: c.loose, offer }), false],
    "its session declined it": [(c, offer) => c.say(REVIEWER2, "release_task", { offer }), false],
    "the owner edited the task": [(c) => edits(c.s, c.loose, false), false],
    "it was withdrawn": [(c, offer) => c.say(LEAD, "assign_task", { designation: c.own[LEAD]!.designation, withdraw: offer }), false],
  };
  for (const [what, [change, goes]] of Object.entries(ends)) {
    const c = await cast("running");
    try {
      const designation = c.own[LEAD]!.designation;
      const made = await c.say(LEAD, "assign_task", { designation, task: c.loose, revision: revisionOf(c.s, c.loose), to: REVIEWER2 });
      assert.ok(passed(made), JSON.stringify(made.body));
      const offer = made.body.result.offer as string;
      // A leader's first offer to a session is held until the owner lets it through.
      assert.equal((await c.s.workClaims.decideOffer(offer, true)).state, "pending");
      const changed = await change(c, offer);
      if (changed && typeof changed === "object" && "status" in changed) assert.ok(passed(changed as never), `${what}: ${JSON.stringify(changed)}`);
      const before = held(c.s);
      const answer = await c.say(LEAD, "assign_task", { designation, withdraw: offer });
      assert.deepEqual(
        [passed(answer), answer.status, JSON.stringify(held(c.s)) !== JSON.stringify(before)],
        [goes, 200, goes],
        `${what}: ${JSON.stringify(answer.body)}`,
      );
    } finally {
      await c.close();
    }
  }
});

// The run record (src/team-runs.ts, `record`) is what the owner's page reads of a run's sessions and turns. Its
// `turns`, `unfinished` and `sessions.earlier` are told by the times the records carry, and nothing the engine does
// reads them. What the clock can't change: who is in the run now, who led it, and how many turns it used.
for (const [how, step] of [
  ["set back ten minutes", -600_000],
  ["set forward a day", 86_400_000],
] as const)
  test(`with the clock ${how} after a run began, its record still names everyone in it now, and nothing is counted again`, async () => {
    const s = await engine();
    try {
      s.workClaims.setSettings(s.project, { mode: "allow", offers: "designated" });
      const { run, ids } = await s.planned([task("one", { agent: WORKER }), task("open", { agent: null, reviewer: null })]);
      const used = () => s.teamRuns.list(s.project).find((r) => r.id === run)!.turnsUsed;
      const before = used();
      s.pass(60_000);
      if (step < 0) s.setBack(-step);
      else s.pass(step);
      const ends = (session: string) =>
        s.db
          .prepare("INSERT INTO turn_records(session, started_at, ended_at, ended, closed_by) VALUES (?, ?, ?, 'error', 'log')")
          .run(session, Date.now(), Date.now() + 1000);
      const claim = (await s.call(WORKER2, "claim_task", { task: ids.open })).claim as string;
      ends(WORKER2);
      ends(WORKER);
      s.pass(5000);
      assert.deepEqual(s.teamRuns.record(run).sessions, { now: [LEAD, REVIEWER, WORKER, WORKER2], earlier: [] });
      await s.call(WORKER2, "release_task", { claim, reason: "No." });
      const record = s.teamRuns.record(run);
      assert.deepEqual(record.sessions.now, [LEAD, REVIEWER, WORKER]);
      assert.deepEqual([record.leaders.length, record.leaders[0]!.session, record.leaders[0]!.until], [1, LEAD, null]);
      assert.equal(used(), before);
      // A clock that only went forward hides nothing: the session that gave its task back, and both turns that failed.
      if (step > 0) {
        assert.deepEqual(record.sessions.earlier, [WORKER2]);
        assert.deepEqual(record.unfinished.turns.map((turn) => turn.session).sort(), [WORKER, WORKER2]);
        assert.deepEqual(
          record.turns.map((turn) => turn.session),
          [WORKER],
        );
      }
      s.teamRuns.stop(run);
      const ended = s.teamRuns.record(run);
      assert.deepEqual(ended.sessions.now, []);
      for (const session of [LEAD, REVIEWER, WORKER]) assert.ok(ended.sessions.earlier.includes(session), session);
    } finally {
      await s.close();
    }
  });
