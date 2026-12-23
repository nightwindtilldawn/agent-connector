// What a session owes its run now has one answer (docs/adr/0007-team-coordination-loop.md, "One answer to what a
// session owes"; src/team-owes.ts), on the engine as it is composed: a wake-up is sent only for something the tool it
// asks for would let the session do right then, only work that was let through counts as progress, and the owner's
// list says the same. First the cases a review found, then generated histories.
import assert from "node:assert/strict";
import { test } from "node:test";
import { engine, REVIEWER, REVIEWER2, type Setup, task, WORKER } from "./team-engine.ts";

async function within(run: (s: Setup) => Promise<void>, opts: Parameters<typeof engine>[0] = {}) {
  const s = await engine(opts);
  try {
    await run(s);
  } finally {
    await s.close();
  }
}
const listed = (s: Setup, run: string) => s.workClaims.runTasks(run).map((t) => [t.key, t.listed?.reason ?? null, t.listed?.last ?? null]);
/** What each session was sent a wake-up for, in the order they went. */
const sent = (s: Setup, session: string) =>
  s.teamWakes
    .list()
    .filter((w) => w.recipient === session && w.messageId)
    .reverse()
    .map((w) => w.causes.map((c) => c.reason).sort());

test("a report the engine refused is no progress: a worker that sends nothing else is asked twice and listed as stalled", () =>
  within(async (s) => {
    const { run, ids } = await s.planned([task("one")]);
    let claim = "";
    let refused = 0;
    const ran = await s.play({
      async [WORKER]() {
        if (!claim) {
          claim = await s.accept(ids.one!);
          return;
        }
        // Blocked, without saying on what.
        const answer = await s.ask(WORKER, "report_progress", { claim, progress: "blocked" });
        assert.equal(answer.ok, false);
        refused++;
      },
    });
    assert.deepEqual([ran.filter((r) => r === WORKER).length, refused], [2, 1]);
    assert.deepEqual(sent(s, WORKER), [["task-offered"], ["work-open"]]);
    assert.deepEqual(listed(s, run), [["one", "stalled", "work-open"]]);
    assert.equal(s.teamRuns.run(run)!.turnLimit - s.teamRuns.run(run)!.turnsUsed > 5, true, "the run's turns are left for work");
  }));

test("a verdict that doesn't count is no progress either", () =>
  within(async (s) => {
    s.workClaims.setSettings(s.project, { mode: "ask", team: "ask", reviewTrust: "corroborated" });
    s.trust.set(REVIEWER, "routing");
    const plan = [task("one"), task("two", { agent: REVIEWER, reviewer: REVIEWER2 })];
    const { run, ids } = await s.planned(plan);
    await s.quiet();
    await s.turn(REVIEWER, () => s.accept(ids.two!, REVIEWER));
    await s.turn(WORKER, async () => s.complete(ids.one!, await s.accept(ids.one!)));
    let given = 0;
    const ran = await s.play({
      async [REVIEWER](session) {
        const { tasks } = await s.read(session);
        const open = tasks.find((t: any) => t.review && !t.review.myVerdict);
        if (!open || given++) return;
        await s.approve(await s.take(open.review.proposal.id));
      },
    });
    assert.deepEqual([given, ran.filter((r) => r === REVIEWER).length], [1, 1], "its claim was raised with the review, and the verdict bought no further turn");
    assert.deepEqual(listed(s, run)[1], ["two", "stalled", "work-open"]);
  }));

test("a reviewer whose role is taken away before its wake-up goes is sent nothing, and the owner is shown the task", () =>
  within(async (s) => {
    const { run, ids } = await s.planned([task("one")]);
    await s.quiet();
    await s.complete(ids.one!, await s.accept(ids.one!));
    assert.deepEqual(
      s.causes("review-ready").map((c) => [c.recipient, c.state]),
      [[REVIEWER, "waiting"]],
    );
    s.workClaims.removeDesignation(s.reviews.get(REVIEWER)!);
    const before = s.dispatched.length;
    await s.play({});
    assert.deepEqual(
      s.dispatched.slice(before).filter((d) => d.to === REVIEWER),
      [],
    );
    assert.equal(
      (await s.read(REVIEWER)).tasks.some((t: any) => t.review),
      false,
      "its list_tasks shows no review",
    );
    assert.deepEqual(listed(s, run), [["one", "reviewer-cannot-review", "needs-role"]]);
  }));

test("a role taken away while the delivery is being proved is seen at the last look", () =>
  within(async (s) => {
    const { ids } = await s.planned([task("one")]);
    await s.quiet();
    await s.complete(ids.one!, await s.accept(ids.one!));
    const before = s.dispatched.length;
    s.during.proof = () => {
      s.during.proof = undefined;
      s.workClaims.removeDesignation(s.reviews.get(REVIEWER)!);
    };
    await s.play({});
    assert.equal(s.during.proof, undefined, "the delivery was being proved");
    assert.deepEqual(
      s.dispatched.slice(before).filter((d) => d.to === REVIEWER),
      [],
    );
  }));

test("changes asked for and then approved by the same reviewer wake the worker for nothing", () =>
  within(async (s) => {
    // The owner completes this one, so the approved proposal stays pending on a live claim.
    const { run, ids } = await s.planned([task("one", { ownerOnly: true })]);
    await s.quiet();
    const proposal = await s.complete(ids.one!, await s.accept(ids.one!));
    await s.askForChanges(await s.take(proposal));
    await s.approve(await s.take(proposal));
    const [t] = s.workClaims.runTasks(run);
    assert.deepEqual([t!.proposal?.state, t!.claim?.state, t!.reviews.map((r) => r.verdict)], ["pending", "active", ["changes-requested", "approved"]]);
    const before = s.dispatched.length;
    await s.play({});
    assert.deepEqual(
      s.dispatched.slice(before).filter((d) => d.to === WORKER),
      [],
    );
  }));

test("changes asked for by a reviewer the owner has replaced since wake nobody: the proposal waits for the new one", () =>
  within(async (s) => {
    const { ids } = await s.planned([task("one")]);
    await s.quiet();
    await s.askForChanges(await s.take(await s.complete(ids.one!, await s.accept(ids.one!))));
    s.teamRuns.setReviewer(ids.one!, REVIEWER2);
    const before = s.dispatched.length;
    await s.tick();
    assert.deepEqual(
      s.dispatched.slice(before).map((d) => d.to),
      [REVIEWER2],
    );
    // Nor does the worker's own read show it anything to do.
    assert.deepEqual(
      s.workClaims.owes(s.teamRuns.openRun(s.project)!.id).map((o) => [o.reason, o.session, o.stop]),
      [["review-ready", REVIEWER2, null]],
    );
  }));

test("an offer whose session has no room any more waits for room: neither sent nor over", () =>
  within(async (s) => {
    const { run, ids } = await s.planned([task("one"), task("two")]);
    await s.quiet();
    await s.accept(ids.one!);
    const [offer] = s.workClaims.owes(run, ids.two!);
    assert.deepEqual([offer!.reason, offer!.stop], ["task-offered", null]);
    s.workClaims.setSettings(s.project, { mode: "ask", team: "ask", limits: { claimsPerSession: 1 } });
    assert.deepEqual(s.workClaims.owes(run, ids.two!)[0]!.stop, { why: "session-cap", how: "later" });
    assert.deepEqual((await s.ask(WORKER, "claim_task", { task: ids.two, offer: offer!.record })).code, "session-cap");
    s.workClaims.setSettings(s.project, { mode: "ask", team: "ask", limits: { claimsPerSession: 2 } });
    await s.tick();
    assert.deepEqual(sent(s, WORKER).at(-1), ["task-offered"]);
  }));

test("a worker whose claim has every note it may can't propose: it isn't woken, and the owner is shown the task", () =>
  within(async (s) => {
    s.workClaims.setSettings(s.project, { mode: "ask", team: "ask", limits: { notesPerClaim: 2 } });
    const { run, ids } = await s.planned([task("one")]);
    await s.quiet();
    const before = s.dispatched.length;
    await s.turn(WORKER, async () => {
      const claim = await s.accept(ids.one!);
      for (const note of ["Half of it.", "Most of it."]) await s.call(WORKER, "report_progress", { claim, note });
    });
    const ran = await s.play({});
    assert.deepEqual([ran.filter((r) => r === WORKER), s.dispatched.slice(before).filter((d) => d.to === WORKER)], [[], []]);
    assert.deepEqual(listed(s, run), [["one", "worker-cannot-report", "note-cap"]]);
    assert.equal(s.workClaims.runTasks(run)[0]!.can.includes("end-claim"), true);
  }));

test("a session that has used up its writes for the minute is asked once they are back", () =>
  within(async (s) => {
    s.workClaims.setSettings(s.project, { mode: "ask", team: "ask", limits: { writesPerMinute: 3 } });
    const { run, ids } = await s.planned([task("one")]);
    await s.quiet();
    const claim = await s.accept(ids.one!);
    for (const note of ["Half of it.", "Most of it."]) await s.call(WORKER, "report_progress", { claim, note });
    const stop = () => s.workClaims.owes(run).map((o) => [o.reason, o.stop]);
    assert.deepEqual(stop(), [["work-open", { why: "rate", how: "later" }]]);
    assert.equal((await s.ask(WORKER, "report_progress", { claim, note: "All of it." })).code, "rate");
    s.pass(61_000);
    assert.deepEqual(stop(), [["work-open", null]]);
  }));
