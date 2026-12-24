// Audit of the wake-ups (src/team-wakes.ts, src/team-owed.ts, src/team-owes.ts, src/team-blockers.ts) at f9048d2d.
// Each test names the documented sentence it holds the engine to, and fails there. Not for the integration branch as
// it is: whoever fixes one moves its test beside the others of that file.
import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { engine, LEAD, OTHER, type Setup, task, TEAM_LEADER, WORKER, WORKER2 } from "./team-engine.ts";

async function within(run: (s: Setup) => Promise<void>, opts: Parameters<typeof engine>[0] = {}) {
  const s = await engine(opts);
  try {
    await run(s);
  } finally {
    await s.close();
  }
}
const KEY = "Waiting for a key only the owner has.";
const went = (s: Setup, session: string) => s.dispatched.filter((d) => d.to === session && d.text.includes("Agent Connector team wake-up")).length;
const waitingFor = (s: Setup, session: string) => s.teamWakes.list().find((w) => w.recipient === session && w.state === "waiting");

// docs/team.md, "A blocked worker": "A message starts a turn of its own, so the wake-up that follows one goes a minute
// later at the earliest, and only if the work is still to be done."
for (const first of ["the verdict", "the blocked report"] as const)
  test(`AUDIT a leader's answer to a blocked worker is followed by a wake-up a minute later at the earliest: ${first} came first`, () =>
    within(async (s) => {
      const { ids } = await s.planned([task("one")]);
      await s.quiet();
      const claim = await s.accept(ids.one!);
      const blocked = () => s.call(WORKER, "report_progress", { claim, progress: "blocked", blocker: KEY });
      const review = await s.take(await s.complete(ids.one!, claim));
      if (first === "the blocked report") await blocked();
      await s.askForChanges(review);
      if (first === "the verdict") await blocked();
      await s.quiet();
      const before = went(s, WORKER);
      await s.turn(LEAD, (session) => s.say(session, WORKER, "Go on without it."));
      const answered = Date.now();
      await s.timers();
      await s.timers();
      assert.ok(Date.now() - answered < 60_000);
      assert.equal(went(s, WORKER) - before, 0, "a wake-up went beside the message, which begins a turn by itself");
    }));

// The same sentence. A reply that waits until its recipient's turn is over has been answered "by a message" since the
// leader wrote it, and starts its turn only when it is handed over.
test("AUDIT a leader's reply that waits for the worker's turn to end is followed by a wake-up a minute after it was handed over", () =>
  within(async (s) => {
    (s.integrations.get("test")!.tools as string[]).push("get_replies");
    const { ids } = await s.planned([task("one")]);
    await s.quiet();
    await s.begin(WORKER);
    const claim = await s.accept(ids.one!);
    s.projects.approvePair(WORKER, LEAD);
    const asked: any = await s.call(WORKER, "send_message", { to: LEAD, text: "Which key?", reply_delivery: "pull" });
    await s.call(WORKER, "report_progress", { claim, progress: "blocked", blocker: KEY });
    await s.turn(LEAD, async (session) => {
      s.messenger.follow();
      const reply = await s.call(session, "send_message", { to: WORKER, text: "Go on without it.", reply_to: asked.id });
      assert.equal(reply.state, "retrievable", JSON.stringify(reply));
    });
    // The worker is still in its turn for two minutes more.
    for (let i = 0; i < 8; i++) {
      s.pass(15_000);
      await s.timers();
      await s.messenger.followPulls();
    }
    const replies = () => s.dispatched.filter((d) => d.to === WORKER && d.text.includes("Go on without it.")).length;
    const before = went(s, WORKER);
    assert.equal(replies(), 0, "the reply waits for the turn to end");
    await s.end(WORKER);
    await s.messenger.followPulls();
    assert.equal(replies(), 1, "now it is handed over, and begins a turn");
    const handed = Date.now();
    await s.timers();
    await s.timers();
    assert.ok(Date.now() - handed < 60_000);
    assert.equal(went(s, WORKER) - before, 0, "a wake-up went beside it");
  }));

// ADR 0007, "Wake-ups": "A cause dropped because it no longer stood told nobody, so it waits again if it comes to
// stand again."
test("AUDIT a leader is told that nobody has a task, also when the owner edits the task before that is sent and approves it as it stands", () =>
  within(async (s) => {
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

// docs/team.md, "Before the decision": "`folder-busy` ... `heldBy` names that session."
test("AUDIT a wake-up held for a busy folder names the session that holds it, where only the client's listing says which folder that is", () =>
  within(async (s) => {
    const sub = join(s.folder, "sub");
    const { ids } = await s.planned([task("zero", { agent: OTHER }), task("one", { dependencies: ["zero"] })]);
    let proposal = "";
    await s.turn(OTHER, async (session) => {
      proposal = await s.complete(ids.zero!, await s.accept(ids.zero!, session), session);
    });
    await s.quiet();
    s.opens(WORKER, sub);
    delete (s.integrations.get("test")!.sessions as { folderNow?: unknown }).folderNow;
    await s.moves(WORKER2, sub);
    await s.begin(WORKER2);
    s.workClaims.decideProposal(proposal, true);
    await s.workClaims.teamSettled();
    s.pass(61_000);
    await s.timers();
    // The leader's own turn, which hears that the first task is done, comes and goes: nobody else is at work.
    while (s.waiting.length) await s.turn(s.waiting[0]!.to, s.read);
    await s.timers();
    assert.deepEqual(s.waiting, []);
    const wake = waitingFor(s, WORKER);
    assert.deepEqual([wake?.hold, wake?.heldBy], ["folder-busy", WORKER2]);
  }));

// docs/team.md, "Before the decision": "The holds are checked in this order, and the first that applies is recorded."
test("AUDIT a wake-up of a paused run says that it is paused, also when nothing in it can be done at this moment", () =>
  within(async (s) => {
    const { run, ids } = await s.planned([task("one"), task("two")]);
    await s.accept(ids.one!);
    s.workClaims.setSettings(s.project, { mode: "ask", team: "ask", limits: { claimsPerSession: 1 } });
    s.teamRuns.pause(run);
    s.pass(61_000);
    await s.timers();
    const wake = waitingFor(s, WORKER);
    assert.deepEqual([wake?.causes.map((c) => c.task), wake?.hold], [[ids.two], "paused"]);
  }));

// docs/team.md, "States and holds": "grouping: ... the leader's gathered events under 60 seconds old", and "Known
// limits, when the computer's clock is set back", which doesn't name this.
test("AUDIT the leader is told of a blocker a minute after it was reported, also when the clock was set back by two hours in that minute", () =>
  within(async (s) => {
    const { ids } = await s.planned([task("one")]);
    await s.quiet();
    const claim = await s.accept(ids.one!);
    await s.call(WORKER, "report_progress", { claim, progress: "blocked", blocker: KEY });
    const before = went(s, LEAD);
    s.setBack(2 * 60 * 60_000);
    let minutes = 0;
    while (went(s, LEAD) === before && minutes < 180) {
      s.pass(60_000);
      minutes++;
      await s.timers();
    }
    assert.ok(minutes <= 35, `it was held for ${minutes} minutes`);
  }));

// The same sentence, and "the item is listed for the owner as stalled, and the leader is told once, unless the leader is
// the one who stalled". Whoever leads the run now is told of a blocker the same way (TeamWork.pass, tellBlocker).
for (const [when, first] of [
  ["it stalled", true],
  ["the leader was to be told of it", false],
] as const)
  test(`AUDIT a run's leader is told that a session left a task undone, also when that session led the run while ${when}`, () =>
    within(async (s) => {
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
      await leads(LEAD);
      await pass(15);
      assert.deepEqual(listed(), [["stalled", "task-offered"]], "it is still listed for the owner");
      const told = s.teamWakes.list().filter((w) => w.recipient === LEAD && w.causes.some((c) => c.reason === "task-stalled")).length;
      assert.equal(told, 1, `its leader never hears of it: ${JSON.stringify(s.causes("task-stalled"))}`);
    }));

// docs/team.md, "Causes": `task-blocked` is raised when "a holder reports a blocker the leader hasn't been told of",
// and "A blocked worker": only a wake-up that arrived, or a read that shows it, told the leader.
test("AUDIT a blocker that went with a wake-up nobody can tell of, dismissed while the worker went on, is told when it comes back", () =>
  within(async (s) => {
    const { run, ids } = await s.planned([task("one")]);
    await s.quiet();
    const claim = await s.accept(ids.one!);
    s.answers.set(LEAD, "uncertain");
    await s.call(WORKER, "report_progress", { claim, progress: "blocked", blocker: KEY });
    s.pass(61_000);
    await s.timers();
    const [wake] = s.teamWakes.list().filter((w) => w.recipient === LEAD && w.state === "uncertain");
    assert.ok(wake, JSON.stringify(s.teamWakes.list()));
    await s.call(WORKER, "report_progress", { claim, progress: "in_progress" });
    s.teamWakes.dismiss(wake.id);
    s.waiting.splice(0);
    s.answers.delete(LEAD);
    await s.call(WORKER, "report_progress", { claim, progress: "blocked", blocker: KEY });
    const before = went(s, LEAD);
    for (let i = 0; i < 5; i++) {
      s.pass(61_000);
      await s.timers();
    }
    assert.equal(s.db.prepare("SELECT count(*) AS n FROM team_blockers_tellings").get()!.n, 0, "nobody told the leader so far");
    assert.equal(went(s, LEAD) - before, 1, `listed as ${JSON.stringify(s.workClaims.runTasks(run)[0]!.listed)}; ${JSON.stringify(s.causes("task-blocked"))}`);
  }));

// docs/team.md, "Unfinished work": an item is looked at by silence only while "its session is in no turn", and "the same
// goes for a blocker its leader was told of". "Before a wake-up": a session whose client says that it is in a turn is at
// work, also without a record of that turn. The wake-ups go by that, and what is listed doesn't.
for (const [who, session] of [
  ["a worker", WORKER],
  ["a leader that was told of a blocker", LEAD],
] as const)
  test(`AUDIT ${who} whose client has it in a turn that no log tells of isn't shown to the owner as done with it while it works`, () =>
    within(async (s) => {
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
          await s.call(WORKER, "report_progress", { claim, progress: "blocked", blocker: KEY });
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
