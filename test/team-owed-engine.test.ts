// What a session still owes its run when its turn ends (docs/adr/0007-team-coordination-loop.md, "Unfinished work is
// raised again only after progress"; src/team-owed.ts), on the engine as it is composed. In each test a session gets a
// turn only when Agent Connector itself delivers it a wake-up, but for the few turns a test begins by hand. For each
// role, a session that only reads, one cut off at every step of its work, and one that does a step a turn.
import "./team/homes.ts";
import assert from "node:assert/strict";
import { once } from "node:events";
import { test } from "node:test";
import { Requests } from "../src/requests.ts";
import { startServer } from "../src/server.ts";
import type { NeedsOwnerReason, WakeReason } from "../src/api-types.ts";
import { engine, LEAD, OTHER, REVIEWER, type Setup, task, TEAM_LEADER, type Turn, WORKER, WORKER2 } from "./team-engine.ts";
import { freePort, WORKBENCH_INSTANCE, WORKBENCH_KEY, wb } from "./workbench-client.ts";

/** A session's next step in its work, or null with nothing left to do. */
type Step = (session: string) => Promise<string | null>;

const steps = (s: Setup, plan = [task("one")], reported = new Set<string>()): Record<string, Step> => ({
  async [LEAD](session) {
    const { run } = await s.read(session);
    if (!run?.mayPropose || run.plan?.state === "proposed") return null;
    await s.propose(run.id, plan);
    return "propose";
  },
  async [WORKER](session) {
    const { tasks } = await s.read(session);
    const sentBack = (t: any) => t.claim.proposal?.verdicts.at(-1)?.verdict === "changes-requested";
    const mine = tasks.find((t: any) => t.claim?.id && (!t.claim.proposal || sentBack(t)));
    if (mine && !reported.has(mine.claim.id)) {
      reported.add(mine.claim.id);
      await s.call(session, "report_progress", { claim: mine.claim.id, note: "Half of it." });
      return "report";
    }
    if (mine) {
      await s.complete(mine.id, mine.claim.id, session);
      return "propose";
    }
    const offered = tasks.find((t: any) => t.offer);
    if (!offered) return null;
    await s.accept(offered.id, session);
    return "accept";
  },
  async [REVIEWER](session) {
    const { tasks } = await s.read(session);
    const open = tasks.find((t: any) => t.review && !t.review.myVerdict);
    if (!open) return null;
    if (!open.review.mine) {
      await s.take(open.review.proposal.id, session);
      return "take";
    }
    await s.approve(open.review.mine.id, session);
    return "verdict";
  },
});
/** Turns that do all there is to do, a set number of steps of it, or one. */
const all =
  (step: Step): Turn =>
  async (session) => {
    while (await step(session));
  };
const some =
  (step: Step, n: number): Turn =>
  async (session) => {
    for (let i = 0; i < n; i++) await step(session);
  };
const allOf = (roles: Record<string, Step>) => Object.fromEntries(Object.entries(roles).map(([session, step]) => [session, all(step)]));
const turnsOf = (ran: string[], session: string) => ran.filter((r) => r === session).length;
const reasons = (s: Setup, session: string) =>
  s.teamWakes
    .list()
    .filter((w) => w.recipient === session && w.messageId)
    .reverse()
    .map((w) => w.causes.map((c) => c.reason).sort());

/** The owner approves whatever plan waits, whenever the leader has proposed one. */
const approving = (s: Setup, step: Step): Step => {
  return async (session) => {
    const did = await step(session);
    if (did === "propose") s.decide(s.teamRuns.openRun(s.project)!.id, "approve");
    return did;
  };
};
const rolesOf = (s: Setup, plan = [task("one")]) => {
  const roles = steps(s, plan);
  return { ...roles, [LEAD]: approving(s, roles[LEAD]!) };
};
const finished = (s: Setup, run: string) => [s.teamRuns.run(run)!.state, s.teamRuns.run(run)!.reason];
/**
 * A turn that held the task and was cut off can't be measured in full, so the task is the owner's to accept once a
 * review approved it. The owner does, and nothing else.
 */
const accepted = async (s: Setup, run: string, turns: Record<string, Turn>) => {
  for (const t of s.workClaims.runTasks(run)) {
    if (!t.needsOwner.length) continue;
    assert.deepEqual([t.needsOwner, t.reviews.at(-1)?.verdict], [["unassessed"], "approved"]);
    s.workClaims.clearMark(t.task, t.mark, "unassessed");
  }
  await s.play(turns);
};
const listed = (s: Setup, run: string) => s.workClaims.runTasks(run).map((t) => [t.key, t.listed?.reason ?? null, t.listed?.last ?? null]);

async function within(opts: Parameters<typeof engine>[0], run: (s: Setup) => Promise<void>) {
  const s = await engine(opts);
  try {
    await run(s);
  } finally {
    await s.close();
  }
}

test("four independent tasks for one worker that takes one a turn are all done, with the project's default limits and no nudge", () =>
  within({}, async (s) => {
    const { run } = await s.planned(["a", "b", "c", "d"].map((key) => task(key)));
    const roles = rolesOf(s);
    /** Accepts one offer, reports on it, and proposes it. */
    const one = some(roles[WORKER]!, 3);
    const ran = await s.play({ ...allOf(roles), [WORKER]: one });
    assert.deepEqual(finished(s, run), ["ended", "completed"], JSON.stringify(s.workClaims.runTasks(run).map((t) => [t.key, t.phase, t.listed, t.found])));
    assert.equal(turnsOf(ran, WORKER), 4);
    assert.deepEqual(s.causes("task-stalled"), []);
  }));

test("a worker that does nothing is woken twice for its offer, then the task is listed for the owner and the leader is told once", () =>
  within({}, async (s) => {
    const { run, ids } = await s.planned([task("one")]);
    const ran = await s.play({});
    assert.equal(turnsOf(ran, WORKER), 2);
    assert.deepEqual(reasons(s, WORKER), [["task-offered"], ["task-offered"]]);
    assert.deepEqual(listed(s, run), [["one", "stalled", "task-offered"]]);
    assert.equal(s.causes("task-stalled").length, 1);
    assert.equal(
      reasons(s, LEAD)
        .flat()
        .filter((r) => r === "task-stalled").length,
      1,
    );
    assert.deepEqual(await s.play({}), [], "nothing more comes of it by itself");
    // The owner has it work after all: what it left is raised for it again, and the task is no longer listed.
    const roles = rolesOf(s);
    await s.turn(WORKER, some(roles[WORKER]!, 2));
    assert.equal(s.workClaims.runTasks(run)[0]!.claim?.state, "active");
    const more = await s.play(allOf(roles));
    assert.deepEqual([turnsOf(more, WORKER), finished(s, run)], [1, ["ended", "completed"]]);
    assert.equal(s.workingState.task(ids.one!)!.status, "done");
  }));

test("a turn that only a late copy of the log held counts by its own time: over before its session was told, it raises nothing; after it, the task is asked for again", () =>
  within({}, async (s) => {
    await s.planned([task("one")]);
    const late = (from: number) =>
      s.db
        .prepare("INSERT INTO turn_records(session, started_at, ended_at, ended, closed_by, end_timed, late) VALUES (?, ?, ?, 'unknown', 'next-start', 0, 1)")
        .run(WORKER, from, from + 1000);
    const before = Date.now() - 60_000;
    // Told of its offer by its own look at its tasks. No turn of it has ended since.
    await s.read(WORKER);
    assert.equal(turnsOf(await s.play({}), WORKER), 0);
    late(before);
    assert.deepEqual(await s.play({}), []);
    late(Date.now() - 2000);
    assert.equal((await s.play({}))[0], WORKER);
    assert.deepEqual(reasons(s, WORKER)[0], ["task-offered"]);
  }));

test("a session that stalls on one item and works on another is asked for the stalled one again", () =>
  within({}, async (s) => {
    const { run } = await s.planned([task("one"), task("two")]);
    await s.play({});
    assert.deepEqual(listed(s, run), [
      ["one", "stalled", "task-offered"],
      ["two", "stalled", "task-offered"],
    ]);
    assert.equal(reasons(s, LEAD).filter((r) => r.includes("task-stalled")).length, 1, "both in one wake-up");
    const roles = rolesOf(s);
    await s.turn(WORKER, some(roles[WORKER]!, 3));
    await s.timers();
    assert.deepEqual(listed(s, run), [
      ["one", null, null],
      ["two", null, null],
    ]);
    await s.play(allOf(roles));
    assert.deepEqual(finished(s, run), ["ended", "completed"]);
  }));

// ---- each role: reads and ends, cut off at each step, a step a turn ----

const ROLES: Array<{ role: string; session: string; steps: number; last: WakeReason }> = [
  { role: "leader", session: LEAD, steps: 1, last: "plan-requested" },
  { role: "worker", session: WORKER, steps: 3, last: "task-offered" },
  { role: "named reviewer", session: REVIEWER, steps: 2, last: "review-ready" },
];
/** A run up to the moment it is this session's turn to act, with the others doing all they can. */
const upTo = async (s: Setup, session: string) => {
  const roles = rolesOf(s);
  const run = s.start();
  if (session !== LEAD) {
    await s.propose(run, [task("one")]);
    s.decide(run, "approve");
    await s.workClaims.teamSettled();
    // The leader reads what it is told; nothing here asks it for more.
  }
  return { run, roles };
};

for (const { role, session, steps: count, last } of ROLES) {
  test(`${role}: reads and ends its turn, every time: two turns, then listed, and nothing loops`, () =>
    within({}, async (s) => {
      const { run, roles } = await upTo(s, session);
      const others = Object.fromEntries(Object.entries(allOf(roles)).filter(([who]) => who !== session));
      const ran = await s.play(others);
      const mine = reasons(s, session).filter((r) => r.includes(last));
      assert.equal(mine.length, 2, ran.join(" "));
      const stalled = s.workClaims.planStalled(run);
      if (session === LEAD) {
        assert.equal(stalled?.session, LEAD);
        assert.deepEqual(s.causes("task-stalled"), [], "the leader isn't told of itself");
      } else {
        assert.equal(stalled, null);
        assert.deepEqual(listed(s, run), [["one", "stalled", last]]);
        assert.equal(s.causes("task-stalled").length, 1);
      }
      assert.deepEqual(await s.play(others), []);
      assert.equal(s.teamRuns.run(run)!.state, "running");
    }));

  // Before it reads its tasks, after reading them, and after each step of its work.
  for (let step = -1; step <= count; step++)
    for (const gone of [false, true])
      test(`${role}: cut off by an engine stop ${step < 0 ? "before it reads its tasks" : `after ${step} of ${count} steps`}, ${gone ? "its process gone" : "its turn over"} meanwhile: asked again until the run is finished`, () =>
        within({}, async (s) => {
          const { run, roles } = await upTo(s, session);
          let cut = false;
          const turns = {
            ...allOf(roles),
            async [session](who: string) {
              if (cut) return all(roles[session]!)(who);
              cut = true;
              if (step === 0) await s.read(who);
              await some(roles[session]!, step)(who);
              await s.stop();
              await s.end(who, gone ? "gone" : "ended");
              await s.restart();
              // The person opens it again once the engine has seen that its process went.
              for (let i = 0; i < 3; i++) {
                s.pass(20_000);
                await s.timers();
              }
              s.reopen(who);
            },
          };
          await s.play(turns);
          assert.ok(cut);
          if (session === WORKER) await accepted(s, run, turns);
          assert.deepEqual(finished(s, run), ["ended", "completed"], JSON.stringify([s.teamWakes.list(), s.workClaims.runTasks(run)]));
          assert.deepEqual(s.causes("task-stalled"), []);
        }));

  test(`${role}: one step a turn: every turn brings the next, to the end`, () =>
    within({}, async (s) => {
      const { run, roles } = await upTo(s, session);
      const ran = await s.play({ ...allOf(roles), [session]: roles[session]! });
      assert.deepEqual(finished(s, run), ["ended", "completed"]);
      assert.ok(turnsOf(ran, session) >= count, ran.join(" "));
      assert.deepEqual(s.causes("task-stalled"), []);
      if (session === WORKER) assert.deepEqual(reasons(s, WORKER), [["task-offered"], ["work-open"], ["work-open"]]);
    }));
}

// ---- a turn whose end was never recorded ----

const HALF_AN_HOUR = 30 * 60_000;
/** Long enough for a turn of which nothing is heard to count as over, and for whatever comes of that. */
async function longPlay(s: Setup, does: Record<string, Turn>) {
  const ran: string[] = [];
  for (let i = 0; i < 4; i++) {
    ran.push(...(await s.play(does)));
    s.pass(HALF_AN_HOUR);
  }
  return ran;
}
/** Everything that was raised for a session or listed because of it. */
const raisedFor = (s: Setup, session: string) => [
  s.db.prepare("SELECT reason, subject, state, raised FROM team_wake_causes WHERE recipient = ? OR recipient IS NULL ORDER BY seq").all(session),
  s.db.prepare("SELECT session, reason, subject, turn, ended_at FROM team_stalls ORDER BY seq").all(),
  s.teamWakes.list().length,
];

for (const { role, session, last } of ROLES)
  for (const [says, what, how] of [
    [undefined, "its client is idle", "ended"],
    ["unknown", "nothing is heard of it", "gone"],
  ] as const)
    test(`${role}: reads, and its log never says that its turn ended, while ${what}: two turns, then listed, and ${how === "gone" ? "its process going" : "an end read later"} raises and lists nothing again`, () =>
      within({}, async (s) => {
        const { run, roles } = await upTo(s, session);
        const others = Object.fromEntries(Object.entries(allOf(roles)).filter(([who]) => who !== session));
        s.unended.add(session);
        if (says) s.says.set(session, says);
        const ran = await longPlay(s, others);
        const mine = reasons(s, session).filter((r) => r.includes(last));
        assert.equal(mine.length, 2, ran.join(" "));
        if (session === LEAD) assert.equal(s.workClaims.planStalled(run)?.session, LEAD);
        else {
          assert.deepEqual(listed(s, run), [["one", "stalled", last]]);
          assert.equal(s.causes("task-stalled").length, 1);
        }
        const record = () =>
          ({ ...s.db.prepare("SELECT ended, closed_by AS by FROM turn_records WHERE session = ? ORDER BY id DESC LIMIT 1").get(session) }) as Record<
            string,
            string | null
          >;
        assert.deepEqual(record(), { ended: null, by: null }, "the turn is given no ending it hasn't got");
        const before = raisedFor(s, session);
        // Something is written beside its log with no turn: that is no other turn of it.
        s.writesLog(session);
        assert.deepEqual(await longPlay(s, others), []);
        assert.deepEqual(raisedFor(s, session), before);
        s.says.delete(session);
        await s.end(session, how);
        assert.deepEqual(await longPlay(s, others), []);
        assert.deepEqual(record(), how === "gone" ? { ended: "interrupted", by: "evidence" } : { ended: "unknown", by: "log" });
        assert.deepEqual(raisedFor(s, session), before);
        assert.equal(s.teamRuns.run(run)!.state, "running");
      }));

for (const how of ["ended", "gone"] as const)
  test(`the end of a turn that already counted as over, read before what it left is sent (${how === "gone" ? "its process went" : "its log says so"}), raises nothing a second time`, () =>
    within({}, async (s) => {
      const { ids } = await s.planned([task("one")]);
      await s.quiet();
      await s.begin(WORKER);
      await s.accept(ids.one!);
      s.leaves(WORKER);
      for (let i = 0; i < 4 && !s.causes("work-open").length; i++) {
        s.pass(12_000);
        await s.timers();
      }
      assert.deepEqual(
        s.causes("work-open").map((c) => c.state),
        ["waiting"],
      );
      await s.end(WORKER, how);
      s.reopen(WORKER);
      const ran = await s.play({});
      assert.equal(turnsOf(ran, WORKER), 1, "asked once for what it left, and then it is listed, as after any turn");
      assert.equal(reasons(s, WORKER).filter((r) => r.includes("work-open")).length, 1);
      assert.equal(s.db.prepare("SELECT count(*) AS n FROM team_stalls").get()!.n, 1);
    }));

for (const worked of [false, true])
  test(`a turn that counted as over and went on: ${worked ? "it moved the work on since it was asked, so it is asked again" : "it did nothing since it was asked again, so its task is listed"}, by its own end`, () =>
    within({}, async (s) => {
      const { run, ids } = await s.planned([task("one")]);
      await s.quiet();
      s.says.set(WORKER, "unknown");
      await s.begin(WORKER);
      const claim = await s.accept(ids.one!);
      s.leaves(WORKER);
      // A long call within the turn, of which nothing is written: it is asked while that runs.
      for (let i = 0; i < 40; i++) {
        s.pass(60_000);
        await s.timers();
      }
      assert.equal(s.waiting.filter((w) => w.to === WORKER).length, 1);
      // The message reaches it within the same turn, which goes on and then ends.
      s.takes(WORKER);
      await s.read(WORKER);
      if (worked) await s.call(WORKER, "report_progress", { claim, note: "Half of it." });
      await s.end(WORKER);
      assert.equal(s.db.prepare("SELECT count(*) AS n FROM turn_records WHERE session = ?").get(WORKER)!.n, 1);
      const sentTo = () => reasons(s, WORKER).filter((r) => r.includes("work-open")).length;
      await s.timers();
      s.pass(61_000);
      await s.timers();
      assert.deepEqual([sentTo(), listed(s, run)], worked ? [2, [["one", null, null]]] : [1, [["one", "stalled", "work-open"]]]);
    }));

test("a turn that never read its tasks is over when its record is: what it was woken for is raised again at once, not after half an hour", () =>
  within({}, async (s) => {
    await s.planned([task("one")]);
    const at = Date.now();
    const ran = await s.play({ [WORKER]: async () => {} });
    assert.equal(turnsOf(ran, WORKER), 2);
    const states = s.teamWakes.list().filter((w) => w.recipient === WORKER);
    assert.deepEqual(
      states.map((w) => w.state),
      ["unanswered", "unanswered"],
    );
    assert.ok(states.every((w) => w.settledAt! - at < 10 * 60_000));
  }));

test("what a turn left is raised a minute after it ended, so a worker that had used up its writes isn't refused again", () =>
  within({}, async (s) => {
    const { run, ids } = await s.planned([task("one")]);
    const roles = rolesOf(s);
    let ended = 0;
    let turns = 0;
    await s.play({
      ...allOf(roles),
      async [WORKER](session) {
        if (turns++) return all(roles[WORKER]!)(session);
        const claim = await s.accept(ids.one!, session);
        for (let i = 0; i < 9; i++) await s.call(session, "report_progress", { claim, note: `Part ${i}.` });
        await assert.rejects(s.complete(ids.one!, claim, session), /"code":"rate"/);
        ended = Date.now();
      },
    });
    const again = s.teamWakes.list().find((w) => w.causes.some((c) => c.reason === "work-open"))!;
    assert.ok(again.sentAt! - ended >= 60_000, String(again.sentAt! - ended));
    assert.deepEqual([turns, finished(s, run)], [2, ["ended", "completed"]]);
  }));

// Seen with real sessions on 2 January 2027: a worker started a run of 20 minutes and said so in a note, since its
// session was older than its project's Team and knew of no field for a wait. Its task was listed as stalled.
test("a worker that says in a note that something runs is told how to report a wait, and then isn't asked before its time", () =>
  within({}, async (s) => {
    const { run, ids } = await s.planned([task("one")]);
    const roles = rolesOf(s);
    const says: Array<string | undefined> = [];
    const turns: number[] = [];
    const report = async (session: string, args: Record<string, unknown>) => void says.push((await s.call(session, "report_progress", args)).ifYouWait);
    const turnsDo = {
      ...allOf(roles),
      async [WORKER](session: string) {
        turns.push(Date.now());
        if (turns.length > 1) {
          // It looks once it is woken. It knows by now how to wait, and isn't told again.
          const { tasks } = await s.read(session);
          const { id: claim } = tasks.find((t: any) => t.claim?.id).claim;
          if (turns.length === 2) return report(session, { claim, note: "It is over." });
          return s.complete(ids.one!, claim, session);
        }
        const claim = await s.accept(ids.one!, session);
        await report(session, { claim, note: "A run of 20 minutes is going." });
        await report(session, { claim, waitingOn: { kind: "tests", minutes: 20 } });
      },
    };
    await s.play(turnsDo);
    assert.equal(turns.length, 1, "nobody asks it meanwhile");
    s.pass(15 * 60_000);
    await s.play(turnsDo);
    assert.match(says[0]!, /waitingOn \{"kind": "tests"/);
    assert.deepEqual([says.length, says[1], says[2]], [3, undefined, undefined]);
    assert.ok(turns[1]! - turns[0]! >= 20 * 60_000, `asked after ${(turns[1]! - turns[0]!) / 60_000} minutes`);
    assert.deepEqual([s.causes("task-stalled"), finished(s, run)], [[], ["ended", "completed"]]);
  }));

test("a new event goes at its usual time and takes what is owed with it", () =>
  within({}, async (s) => {
    const { ids } = await s.planned([task("mine"), task("first", { agent: OTHER }), task("next", { dependencies: ["first"] })]);
    const proposal = await s.complete(ids.first!, await s.accept(ids.first!, OTHER), OTHER);
    await s.quiet();
    await s.turn(WORKER, (session) => s.accept(ids.mine!, session));
    await s.timers();
    const newest = () => {
      const w = s.teamWakes.list().find((x) => x.recipient === WORKER)!;
      return [w.state, w.hold, w.causes.map((c) => [c.reason, c.task])];
    };
    assert.deepEqual(newest(), ["waiting", "grouping", [["work-open", ids.mine]]]);
    await s.confirm(proposal);
    await s.workClaims.teamSettled();
    await s.teamWakes.tick();
    assert.deepEqual(newest(), [
      "sent",
      null,
      [
        ["work-open", ids.mine],
        ["task-offered", ids.next],
      ],
    ]);
  }));

test("a proposal sent back is unfinished work of its worker, under that reason", () =>
  within({}, async (s) => {
    const { run } = await s.planned([task("one")]);
    const roles = rolesOf(s);
    let sentBack = false;
    const ran = await s.play({
      ...allOf(roles),
      [WORKER]: (session) => (sentBack ? s.read(session) : all(roles[WORKER]!)(session)),
      async [REVIEWER](session) {
        const { tasks } = await s.read(session);
        const open = tasks.find((t: any) => t.review && !t.review.myVerdict);
        if (!open) return;
        await s.askForChanges(await s.take(open.review.proposal.id));
        sentBack = true;
      },
    });
    assert.deepEqual([turnsOf(ran, WORKER), turnsOf(ran, REVIEWER)], [3, 1]);
    assert.deepEqual(reasons(s, WORKER), [["task-offered"], ["changes-requested"], ["changes-requested"]]);
    assert.deepEqual(listed(s, run), [["one", "stalled", "changes-requested"]]);
  }));

test("a claim reported blocked is the leader's to hear of, its worker isn't asked to go on, and the owner is shown what the leader leaves", () =>
  within({}, async (s) => {
    const { run } = await s.planned([task("one")]);
    const roles = rolesOf(s);
    const ran = await s.play({
      ...allOf(roles),
      async [WORKER](session) {
        await roles[WORKER]!(session);
        const { tasks } = await s.read(session);
        await s.call(session, "report_progress", { claim: tasks[0].claim.id, progress: "blocked", blocker: "Waiting for a key." });
      },
    });
    assert.equal(turnsOf(ran, WORKER), 1);
    assert.deepEqual([s.causes("work-open"), s.causes("task-stalled"), listed(s, run)], [[], [], [["one", "worker-blocked", "unanswered"]]]);
  }));

for (const what of ["the run", "everything"] as const)
  test(`nothing is raised or listed while ${what} is paused; it is once that is over`, () =>
    within({}, async (s) => {
      const { run } = await s.planned([task("one")]);
      await s.quiet();
      await s.turn(WORKER, async (session) => {
        await s.read(session);
        if (what === "the run") s.teamRuns.pause(run);
        else s.teamRuns.pauseAll();
      });
      const from = s.dispatched.length;
      await s.play({});
      const offered = () => s.causes("task-offered").map((c) => c.state);
      assert.deepEqual([s.dispatched.length, offered(), listed(s, run)], [from, ["seen"], [["one", null, null]]]);
      if (what === "the run") s.teamRuns.resume(run);
      else s.teamRuns.resumeAll();
      await s.timers();
      assert.deepEqual([s.dispatched.slice(from).map((d) => d.to), offered()], [[WORKER], ["sent"]]);
    }));

test("nothing is raised for a task whose next step is the owner's or that isn't at the revision the owner approved", () =>
  within({}, async (s) => {
    const { run, ids } = await s.planned([task("one"), task("two")]);
    await s.quiet();
    await s.turn(WORKER, async (session) => {
      await s.read(session);
      await s.accept(ids.one!, session);
      await s.accept(ids.two!, session);
      s.db.prepare(`UPDATE team_run_tasks SET needs_owner = '["disagreement"]' WHERE task = ?`).run(ids.one!);
      const { schema: _s, revision, createdAt: _c, updatedAt: _u, ...body } = s.workingState.task(ids.two!)!;
      s.workingState.update({ ...body, title: "Two, renamed" }, revision);
    });
    assert.deepEqual(await s.play({}), []);
    assert.deepEqual([s.causes("work-open"), s.causes("task-stalled")], [[], []]);
    // The owner clears the mark: the claim is work the session still owes.
    s.workClaims.clearMark(ids.one, s.workClaims.runTasks(run)[0]!.mark, "disagreement");
    await s.timers();
    assert.deepEqual(
      s.causes("work-open").map((c) => [c.task, c.recipient]),
      [[ids.one, WORKER]],
    );
  }));

const marked = (s: Setup, id: string, reason: NeedsOwnerReason) =>
  s.db.prepare("UPDATE team_run_tasks SET needs_owner = ? WHERE task = ?").run(JSON.stringify([reason]), id);

test("a task the plan leaves to the owner is still its worker's to do and its reviewer's to review: each is asked again after a cut-off turn, and then it waits for the owner", () =>
  within({}, async (s) => {
    const { run, ids } = await s.planned([task("one", { ownerOnly: true })]);
    const roles = rolesOf(s);
    const cut = new Set<string>();
    /** The first turn of each does one step of its work, and the engine stops while it runs. */
    const cutOnce =
      (session: string): Turn =>
      async (who) => {
        if (cut.has(session)) return all(roles[session]!)(who);
        cut.add(session);
        await roles[session]!(who);
        await s.stop();
        await s.end(who);
        await s.restart();
      };
    const ran = await s.play({ ...allOf(roles), [WORKER]: cutOnce(WORKER), [REVIEWER]: cutOnce(REVIEWER) });
    assert.deepEqual([turnsOf(ran, WORKER), turnsOf(ran, REVIEWER)], [2, 2], ran.join(" "));
    assert.deepEqual(
      [reasons(s, WORKER), reasons(s, REVIEWER)],
      [
        [["task-offered"], ["work-open"]],
        [["review-ready"], ["review-ready"]],
      ],
    );
    // The turn that was cut off held the task too. It is compared over the restart, so only the plan keeps it for the owner.
    const [view] = s.workClaims.runTasks(run);
    assert.deepEqual([view!.needsOwner, view!.reviews.at(-1)?.verdict, view!.listed], [["plan"], "approved", null]);
    assert.deepEqual([s.teamRuns.run(run)!.state, s.causes("task-stalled")], ["running", []]);
    assert.deepEqual(await s.play(allOf(roles)), [], "nobody owes it anything: it waits for the owner");
    await s.confirm(view!.proposal!.id);
    await s.workClaims.teamSettled();
    assert.deepEqual([s.workingState.task(ids.one!)!.status, finished(s, run)], ["done", ["ended", "completed"]]);
  }));

for (const reason of ["plan", "owner", "sensitive-change", "unassessed", "disagreement", "unassignable"] as const) {
  // A task its own worker holds is no longer one that couldn't be offered: that mark ends with the claim, and the work goes on.
  const owners = reason === "disagreement";
  test(`a task marked ${reason}: ${owners ? "nothing is raised, since the next step is the owner's" : "its worker's claim, and then its reviewer's proposal, are raised once more, then listed"}`, () =>
    within({}, async (s) => {
      const { run, ids } = await s.planned([task("one")]);
      await s.quiet();
      let claim = "";
      await s.turn(WORKER, async (session) => {
        claim = await s.accept(ids.one!, session);
      });
      marked(s, ids.one!, reason);
      const claimed = await s.play({});
      assert.deepEqual(s.workClaims.runTasks(run)[0]!.needsOwner, reason === "unassignable" ? [] : [reason]);
      assert.deepEqual([turnsOf(claimed, WORKER), listed(s, run)], owners ? [0, [["one", null, null]]] : [1, [["one", "stalled", "work-open"]]]);
      await s.turn(WORKER, (session) => s.complete(ids.one!, claim, session));
      await s.turn(REVIEWER, s.read);
      const proposed = await s.play({});
      assert.deepEqual([turnsOf(proposed, REVIEWER), listed(s, run)], owners ? [0, [["one", null, null]]] : [1, [["one", "stalled", "review-ready"]]]);
      assert.equal(s.causes("task-stalled").length, owners ? 0 : 2);
    }));
}

test("a stalled task the owner then edits or sets aside is listed once, for that, and nobody hears of it again; approved and offered again, it is asked for anew", () =>
  within({}, async (s) => {
    const { run, ids } = await s.planned([task("one"), task("two"), task("three")]);
    await s.play({});
    assert.deepEqual(
      listed(s, run),
      ["one", "two", "three"].map((key) => [key, "stalled", "task-offered"]),
    );
    const views = () => s.workClaims.runTasks(run);
    // What a stall shows is an event of its own, as every other entry the engine recorded.
    assert.ok(views().every((t) => /^held:\d+$/.test(t.listed!.id!)));
    const edit = (id: string, change: object) => {
      const { schema: _s, revision, createdAt: _c, updatedAt: _u, ...body } = s.workingState.task(id)!;
      s.workingState.update({ ...body, ...change }, revision);
    };
    edit(ids.one!, { title: "One, renamed" });
    edit(ids.two!, { status: "cancelled" });
    const told = s.causes("task-stalled").length;
    const shown = () => views().map((t) => [t.key, t.listed?.reason ?? null, t.listed?.last ?? null, t.listed?.id === null]);
    const others = [
      ["two", "task-cancelled", null, true],
      ["three", "stalled", "task-offered", false],
    ];
    assert.deepEqual(shown(), [["one", "task-edited", null, true], ...others], "at once");
    const from = s.dispatched.length;
    await s.play({});
    assert.deepEqual(
      [shown(), s.causes("task-stalled").length, s.dispatched.length - from],
      [
        // Its offer ended with the edit, so the housekeeping pass records that nobody has it: the same entry, by its cause.
        [["one", "stalled", "task-edited", false], ...others],
        told,
        0,
      ],
    );
    // The owner approves the edited task and offers it again: its worker is asked as for any offer.
    s.teamRuns.approveTask(ids.one!, s.workingState.task(ids.one!)!.revision);
    await s.workClaims.teamSettled();
    const [one] = views();
    assert.deepEqual([one!.listed?.reason, one!.can.includes("offer-again")], ["offer-ended", true]);
    await s.workClaims.offerAgain(ids.one!, one!.listed!.id);
    const ran = await s.play(allOf(rolesOf(s)));
    assert.ok(turnsOf(ran, WORKER) >= 1, ran.join(" "));
    assert.deepEqual(
      views().map((t) => [t.key, t.status]),
      [
        ["one", "done"],
        ["two", "cancelled"],
        ["three", "done"],
      ],
    );
  }));

test("a stalled reviewer is listed as stalled; once it gave a verdict that doesn't count, as that, never as both", () =>
  within({}, async (s) => {
    const { run } = await s.planned([task("one")]);
    const roles = rolesOf(s);
    await s.play({ ...allOf(roles), [REVIEWER]: s.read });
    assert.deepEqual(listed(s, run), [["one", "stalled", "review-ready"]]);
    s.trust.set(REVIEWER, "routing");
    await s.turn(REVIEWER, some(roles[REVIEWER]!, 2));
    await s.play(allOf(roles));
    assert.deepEqual(listed(s, run), [["one", "advisory-review", null]]);
    assert.equal(s.causes("task-stalled").length, 1);
  }));

test("a proposal the owner declined leaves its worker with a claim to finish: it is told", () =>
  within({}, async (s) => {
    const { run, ids } = await s.planned([task("one")]);
    const roles = rolesOf(s);
    await s.quiet();
    let proposal = "";
    await s.turn(WORKER, async (session) => {
      await s.read(session);
      proposal = await s.complete(ids.one!, await s.accept(ids.one!, session));
    });
    s.workClaims.decideProposal(proposal, false);
    await s.timers();
    s.pass(60_000);
    await s.timers();
    assert.deepEqual(
      s.causes("work-open").map((c) => [c.recipient, c.state]),
      [[WORKER, "sent"]],
    );
    await s.play(allOf(roles));
    assert.deepEqual(finished(s, run), ["ended", "completed"]);
  }));

test("with nobody doing anything the run stops by itself: each session is woken a fixed number of times, whatever time passes", () =>
  within({}, async (s) => {
    const { run } = await s.planned([task("one"), task("two"), task("three", { agent: OTHER })]);
    const ran = await s.play({});
    assert.deepEqual([turnsOf(ran, WORKER), turnsOf(ran, OTHER), turnsOf(ran, REVIEWER)], [2, 2, 0]);
    assert.ok(turnsOf(ran, LEAD) <= 3, ran.join(" "));
    for (let i = 0; i < 5; i++) {
      s.pass(60 * 60_000);
      assert.deepEqual(await s.play({}), []);
    }
    assert.equal(s.teamRuns.run(run)!.state, "running");
  }));

test("showing the workstream a run is led for again asks its leader for the plan again", () =>
  within({ scope: "Payroll" }, async (s) => {
    const run = s.start();
    await s.play({});
    assert.equal(s.workClaims.planStalled(run)?.session, LEAD);
    const asked = reasons(s, LEAD).length;
    s.teamPlans.describeWorkstream(s.scope, { hideFromAgents: true });
    assert.deepEqual([await s.play({}), s.workClaims.planStalled(run)], [[], null], "no plan can be asked for now");
    s.teamPlans.describeWorkstream(s.scope, { hideFromAgents: false });
    const roles = rolesOf(s);
    const ran = await s.play({ [LEAD]: roles[LEAD]! });
    assert.equal(reasons(s, LEAD)[asked]!.includes("plan-requested"), true, ran.join(" "));
    assert.equal(s.teamPlans.list(run)[0]!.state, "approved");
    // Showing one that wasn't hidden is no event.
    const before = s.causes("plan-requested").length;
    s.teamPlans.describeWorkstream(s.scope, { purpose: "Salaries.", hideFromAgents: false });
    assert.equal(s.causes("plan-requested").length, before);
  }));

test("a stalled worker that leads the run by then isn't woken for its own stall, which is the owner's to see", () =>
  within({}, async (s) => {
    const { run } = await s.planned([task("one")]);
    await s.play({});
    assert.deepEqual(listed(s, run), [["one", "stalled", "task-offered"]]);
    const before = reasons(s, WORKER).length;
    s.leader = (await s.workClaims.designate(s.project, WORKER, TEAM_LEADER)).designation;
    s.teamRuns.setLeader(run, s.leader);
    await s.play({});
    assert.deepEqual(
      reasons(s, WORKER)
        .slice(before)
        .flat()
        .filter((r) => r === "task-stalled"),
      [],
    );
    assert.deepEqual(listed(s, run), [["one", "stalled", "task-offered"]]);
  }));

test("a reply in the app's own reply box answers what a blocked worker waits for", () =>
  within({}, async (s) => {
    const port = await freePort();
    const server = startServer({
      ...s,
      externalShutdown: true,
      requests: new Requests(),
      webDir: s.dataDir,
      port,
      workbenchKey: WORKBENCH_KEY,
      instance: WORKBENCH_INSTANCE,
    });
    await once(server, "listening");
    try {
      const { run, ids } = await s.planned([task("one")]);
      await s.quiet();
      const claim = await s.accept(ids.one!);
      await s.call(WORKER, "report_progress", { claim, progress: "blocked", blocker: "No key." });
      const owed = () =>
        s.workClaims
          .owes(run)
          .filter((o) => o.session === WORKER)
          .map((o) => o.reason);
      assert.deepEqual(owed(), []);
      s.pass(1000);
      const answer = await fetch(
        `http://127.0.0.1:${port}/api/sessions/${encodeURIComponent(WORKER)}/reply`,
        wb({ method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text: "Here it is." }) }),
      );
      assert.equal(answer.status, 200, await answer.text());
      assert.deepEqual(owed(), ["work-open"]);
    } finally {
      server.close();
      server.closeAllConnections();
    }
  }));

test("the owner's page is told of a stall: the task with what was asked, the run whose leader wrote no plan, and the session a wake-up waits for", () =>
  within({}, async (s) => {
    const port = await freePort();
    const server = startServer({
      ...s,
      externalShutdown: true,
      requests: new Requests(),
      webDir: s.dataDir,
      port,
      workbenchKey: WORKBENCH_KEY,
      instance: WORKBENCH_INSTANCE,
    });
    await once(server, "listening");
    const get = async (path: string) => (await (await fetch(`http://127.0.0.1:${port}/api/v1/working-state/${path}`, wb())).json()) as any;
    const shown = async () => (await get(`runs?project=${encodeURIComponent(s.project)}`)).runs[0];
    try {
      const run = s.start();
      assert.equal((await shown()).planStalled, null);
      await s.play({});
      const { planStalled } = await shown();
      assert.deepEqual([planStalled.session, typeof planStalled.at], [LEAD, "number"]);
      // Another turn of its own, with a plan: the entry ends.
      await s.turn(LEAD, () => s.propose(run, [task("one")]));
      s.decide(run, "approve");
      await s.timers();
      assert.equal((await shown()).planStalled, null);
      await s.begin(OTHER);
      s.pass(61_000);
      await s.timers();
      const held = (await get(`wakes?run=${run}`)).wakes.filter((w: any) => w.state === "waiting");
      assert.ok(held.length > 0 && held.every((w: any) => w.hold === "folder-busy" && w.heldBy === OTHER), JSON.stringify(held));
      await s.end(OTHER);
      await s.play({});
      const { work } = await shown();
      assert.deepEqual([work[0].phase, work[0].listed.reason, work[0].listed.last], ["offered", "stalled", "task-offered"]);
    } finally {
      server.closeAllConnections();
      await new Promise<void>((done) => server.close(() => done()));
    }
  }));

test("storage: a stall is recorded once while it lasts, ends once, and is kept", () =>
  within({}, async (s) => {
    await s.planned([task("one")]);
    await s.play({});
    const row = s.db.prepare("SELECT * FROM team_stalls").get() as Record<string, string | number | null>;
    assert.deepEqual([row.session, row.reason, row.ended_at], [WORKER, "task-offered", null]);
    const again = () =>
      s.db
        .prepare("INSERT INTO team_stalls(run, session, reason, subject, task, held, turn, at) VALUES (?, ?, ?, ?, ?, 1, 1, 1)")
        .run(row.run!, row.session!, row.reason!, row.subject!, row.task!);
    assert.throws(again, /UNIQUE/);
    assert.throws(() => s.db.prepare("UPDATE team_stalls SET subject = 'x', ended_at = 1").run(), /recorded once/);
    s.db.prepare("UPDATE team_stalls SET ended_at = 1").run();
    assert.throws(() => s.db.prepare("UPDATE team_stalls SET ended_at = 2").run(), /ends once/);
    assert.throws(() => s.db.prepare("DELETE FROM team_stalls").run(), /is kept/);
    again();
  }));

// ---- the leader hears of what was left undone, and nobody is listed while at work ----

// ADR 0007, "Wake-ups": "A cause dropped because it no longer stood told nobody, so it waits again if it comes to
// stand again."
test("a leader is told that nobody has a task, also when the owner edits the task before that is sent and approves it as it stands", () =>
  within({}, async (s) => {
    const { run, ids } = await s.planned([task("one"), task("two", { agent: WORKER2 })]);
    await s.quiet();
    const claim = await s.accept(ids.one!);
    await s.quiet();
    s.workClaims.revokeClaim(claim);
    await s.workClaims.teamSettled();
    assert.deepEqual(
      s.causes("task-stalled").map((c) => c.state),
      ["waiting"],
    );
    const { schema: _s, revision, createdAt: _c, updatedAt: _u, ...body } = s.workingState.task(ids.one!)!;
    s.workingState.update({ ...body, title: "One, renamed" }, revision);
    s.pass(61_000);
    await s.timers();
    s.teamRuns.approveTask(ids.one!, s.workingState.task(ids.one!)!.revision);
    await s.workClaims.teamSettled();
    for (let i = 0; i < 5; i++) {
      s.pass(61_000);
      await s.timers();
    }
    const listed = s.workClaims.runTasks(run)[0]!.listed;
    assert.ok(listed, "it is still listed for the owner");
    assert.deepEqual(
      s.causes("task-stalled").map((c) => c.state),
      ["sent"],
      `listed as ${JSON.stringify(listed)}, and its leader never hears of it`,
    );
  }));

// The same sentence, and "the item is listed for the owner as stalled, and the leader is told once, unless the leader is
// the one who stalled". Whoever leads the run now is told of a blocker the same way (TeamWork.pass, tellBlocker).
for (const [when, first] of [
  ["it stalled", true],
  ["the leader was to be told of it", false],
] as const)
  test(`a run's leader is told that a session left a task undone, also when that session led the run while ${when}`, () =>
    within({}, async (s) => {
      const { run } = await s.planned([task("one")]);
      const leads = async (session: string) => s.teamRuns.setLeader(run, (await s.workClaims.designate(s.project, session, TEAM_LEADER)).designation);
      const pass = async (times: number, until = () => false) => {
        for (let i = 0; i < times && !until(); i++) {
          s.pass(20_000);
          await s.timers();
          while (s.waiting.length) await s.turn(s.waiting[0]!.to, s.read);
        }
      };
      const listed = () => s.workClaims.runTasks(run).map((t) => [t.listed?.reason, t.listed?.last]);
      if (first) await leads(WORKER);
      await pass(60, () => listed()[0]![0] !== undefined);
      assert.deepEqual(listed(), [["stalled", "task-offered"]]);
      if (!first) await leads(WORKER);
      await pass(6);
      const before = s.teamWakes.list().filter((w) => w.recipient === LEAD && w.causes.some((c) => c.reason === "task-stalled")).length;
      assert.equal(before, 0, "its leader wasn't told yet");
      const itself = s.teamWakes.list().filter((w) => w.recipient === WORKER && w.causes.some((c) => c.reason === "task-stalled"));
      assert.deepEqual(itself, [], "the one that left it isn't told of it, though it leads the run now");
      if (first) assert.deepEqual(s.causes("task-stalled"), []);
      await leads(LEAD);
      await pass(15);
      assert.deepEqual(listed(), [["stalled", "task-offered"]], "it is still listed for the owner");
      const told = s.teamWakes.list().filter((w) => w.recipient === LEAD && w.causes.some((c) => c.reason === "task-stalled")).length;
      assert.equal(told, 1, `its leader never hears of it: ${JSON.stringify(s.causes("task-stalled"))}`);
    }));

// docs/team.md, "Unfinished work": an item is looked at by silence only while "its session is in no turn", and "the same
// goes for a blocker its leader was told of". "Before a wake-up": a session whose client says that it is in a turn is at
// work, also without a record of that turn. The wake-ups go by that, and what is listed doesn't.
for (const [who, session] of [
  ["a worker", WORKER],
  ["a leader that was told of a blocker", LEAD],
] as const)
  test(`${who} whose client has it in a turn that no log tells of isn't shown to the owner as done with it while it works`, () =>
    within({}, async (s) => {
      const { run, ids } = await s.planned([task("one")]);
      /** Everybody reads what comes and ends its turn, until something waits for this session. */
      const next = async () => {
        for (let i = 0; i < 40 && !s.waiting.some((w) => w.to === session); i++) {
          while (s.waiting.length) await s.turn(s.waiting[0]!.to, s.read);
          s.pass(20_000);
          await s.timers();
        }
        assert.ok(s.waiting.some((w) => w.to === session));
      };
      if (session === LEAD) {
        await s.quiet();
        await s.turn(WORKER, async () => {
          const claim = await s.accept(ids.one!);
          await s.call(WORKER, "report_progress", { claim, progress: "blocked", blocker: "Waiting for a key only the owner has." });
        });
      } else {
        await next();
        await s.turn(session, s.read);
      }
      await next();
      // This turn reads its tasks and then works for three quarters of an hour, and its log says nothing of it.
      s.takes(session);
      await s.read(session);
      const listed: unknown[] = [];
      for (let i = 0; i < 45 * 3 && !listed.length; i++) {
        s.pass(20_000);
        await s.timers();
        const [one] = s.workClaims.runTasks(run);
        if (one!.listed) listed.push(one!.listed.reason, one!.listed.last);
      }
      // What the wake-ups say of the same session a minute later: another's waits for the turn it is in.
      for (let i = 0; i < 4; i++) {
        s.pass(20_000);
        await s.timers();
      }
      const held = s.teamWakes.list().find((w) => w.state === "waiting" && w.hold === "folder-busy");
      assert.deepEqual(
        listed,
        [],
        `its client has had it in the turn all the time; the wake-up to ${held?.recipient ?? "nobody"} waits for ${held?.heldBy ?? "nobody"}`,
      );
    }));
