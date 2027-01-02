// A worker that says it is blocked waits for somebody else (docs/adr/0007-team-coordination-loop.md, "A blocked worker
// waits for somebody else"; src/team-blockers.ts), on the engine as it is composed: nobody asks it for anything until
// somebody acted, its leader is told of a blocker once, and what an answer didn't settle is the owner's. Then
// generated runs, in which blocked reports and answers that change nothing use a small number of turns.
import assert from "node:assert/strict";
import { mkdirSync, renameSync } from "node:fs";
import { join } from "node:path";
import { mock, test } from "node:test";
import { WorkspaceSnapshots } from "../src/workspace-snapshots.ts";
import { engine, LEAD, OTHER, REVIEWER, REVIEWER2, type Setup, task, TEAM_LEADER, type Turn, WORKER, WORKER2 } from "./team-engine.ts";

// Nobody writes a file here, so git isn't asked about the empty folder (see test/team-owes-histories.test.ts).
mock.method(WorkspaceSnapshots.prototype, "snapshot", async () => "4b825dc642cb6eb9a060e54bf8d69288fbee4904");
for (const reads of ["changed", "paths", "diff"] as const) mock.method(WorkspaceSnapshots.prototype, reads, async () => []);
for (const writes of ["keep", "tidy"] as const) mock.method(WorkspaceSnapshots.prototype, writes, () => {});

async function within(run: (s: Setup) => Promise<void>, opts: Parameters<typeof engine>[0] = {}) {
  const s = await engine(opts);
  try {
    await run(s);
  } finally {
    await s.close();
  }
}
const KEY = "Waiting for a key only the owner has.";
const turnsOf = (ran: string[], session: string) => ran.filter((r) => r === session).length;
const listed = (s: Setup, run: string) => s.workClaims.runTasks(run).map((t) => [t.key, t.listed?.reason ?? null, t.listed?.last ?? null]);
const blocked = (s: Setup, claim: string, blocker = KEY, more: { blockedOn?: string } = {}, session = WORKER) =>
  s.call(session, "report_progress", { claim, progress: "blocked", blocker, ...more });
/** What each wake-up of a session was for, in the order they went. */
const sent = (s: Setup, session: string) =>
  s.teamWakes
    .list()
    .filter((w) => w.recipient === session && w.messageId)
    .reverse()
    .map((w) => w.causes.map((c) => c.reason).sort());
/** The first task's claim, held by its worker, after its reviewer asked for changes or not. Whatever that raised is over. */
async function held(s: Setup, sentBack: boolean, plan = [task("one")]) {
  const { run, ids } = await s.planned(plan);
  await s.quiet();
  const claim = await s.accept(ids.one!);
  if (sentBack) await s.askForChanges(await s.take(await s.complete(ids.one!, claim)));
  await s.quiet();
  return { run, ids, claim };
}
/** What of the run the worker is asked for now. */
const asked = (s: Setup, run: string, session = WORKER) =>
  s.workClaims
    .owes(run)
    .filter((o) => o.session === session)
    .map((o) => o.reason);

test("after a change request, a worker that waits for something only the owner has: its leader answers, nothing changes, and the owner is asked", () =>
  within(async (s) => {
    const { run, claim } = await held(s, true);
    const from = s.teamRuns.run(run)!.turnsUsed;
    await blocked(s, claim);
    const ran = await s.play({
      async [WORKER](session) {
        await s.read(session);
        await blocked(s, claim);
      },
      async [LEAD](session) {
        await s.read(session);
        await s.say(session, WORKER, "Go on without it.");
      },
    });
    // The leader hears of it once and answers; the worker says the same again; then it is the owner's.
    assert.deepEqual(ran, [LEAD, WORKER]);
    assert.equal(s.teamRuns.run(run)!.turnsUsed - from, 2);
    assert.deepEqual(listed(s, run), [["one", "worker-blocked", "answered"]]);
    assert.deepEqual([asked(s, run), s.causes("task-blocked").length], [[], 1]);
  }));

for (const sentBack of [false, true])
  test(`a blocked worker is asked for nothing until somebody acts, and then once more: ${sentBack ? "changes were asked for" : "nothing is proposed yet"}`, async (t) => {
    const reason = sentBack ? "changes-requested" : "work-open";
    const plan = [task("one"), task("two", { agent: WORKER2 })];
    const acts: Record<string, { act: (s: Setup, ids: Record<string, string>) => unknown; on?: boolean; message?: boolean }> = {
      "its leader answers": { act: (s) => s.say(LEAD, WORKER), message: true },
      "the owner answers through the app": { act: (s) => s.say("owner", WORKER), message: true },
      "the owner changes the task": {
        act: (s, ids) => {
          const { schema: _s, revision, createdAt: _c, updatedAt: _u, ...input } = s.workingState.task(ids.one!)!;
          s.workingState.update({ ...input, objective: "Do it without the key." }, revision);
          s.teamRuns.approveTask(ids.one!, s.workingState.task(ids.one!)!.revision);
        },
      },
      "the task it named is done": {
        on: true,
        act: async (s, ids) => {
          const proposal = await s.complete(ids.two!, await s.accept(ids.two!, WORKER2), WORKER2);
          await s.confirm(proposal);
        },
      },
    };
    for (const [what, { act, on, message }] of Object.entries(acts))
      await t.test(what, () =>
        within(async (s) => {
          const { run, ids, claim } = await held(s, sentBack, plan);
          // A task's new revision ends a proposal for the one before: what is left is the work.
          const owed = what === "the owner changes the task" ? "work-open" : reason;
          await blocked(s, claim, KEY, on ? { blockedOn: ids.two! } : {});
          await s.quiet();
          const before = s.dispatched.length;
          for (let i = 0; i < 3; i++) await s.timers();
          assert.deepEqual([asked(s, run), s.dispatched.slice(before).filter((d) => d.to === WORKER)], [[], []], "it waits");

          await act(s, ids);
          assert.deepEqual(asked(s, run), [owed]);
          const asks = sent(s, WORKER).length;
          // It reads its tasks and does nothing: it is told, and asked once more. A message begins the first of those turns itself.
          const ran = await s.play({});
          assert.deepEqual(sent(s, WORKER).slice(asks), message ? [[owed]] : [[owed], [owed]]);
          assert.equal(turnsOf(ran, WORKER), 2);
          assert.deepEqual(listed(s, run)[0], ["one", "stalled", owed]);
        }),
      );
  });

test("a task that was done already when it was named settles nothing", () =>
  within(async (s) => {
    const { run, ids, claim } = await held(s, false, [task("one"), task("two", { agent: WORKER2 })]);
    await s.confirm(await s.complete(ids.two!, await s.accept(ids.two!, WORKER2), WORKER2));
    await blocked(s, claim, "It doesn't work here.", { blockedOn: ids.two! });
    assert.deepEqual(asked(s, run), []);
  }));

test("a proposal the owner declines leaves the worker its claim to finish, whatever it had said of being blocked", () =>
  within(async (s) => {
    const { run, ids, claim } = await held(s, false);
    const proposal = await s.complete(ids.one!, claim);
    await blocked(s, claim);
    s.workClaims.decideProposal(proposal, false);
    assert.deepEqual(asked(s, run), ["work-open"]);
  }));

test("the leader hears of each blocker once, however often and however it is said again, and of no third one", () =>
  within(async (s) => {
    const { run, claim } = await held(s, false);
    const told = () => s.causes("task-blocked").map((c) => [c.subject, c.state]);
    await blocked(s, claim);
    await blocked(s, claim, " waiting for a KEY, only the owner has!");
    await s.call(WORKER, "report_progress", { claim, progress: "in_progress" });
    assert.deepEqual(asked(s, run), ["work-open"], "it says it goes on by itself");
    await blocked(s, claim);
    assert.deepEqual(told(), [[`${claim}:1`, "waiting"]]);
    await s.tick();
    assert.deepEqual(sent(s, LEAD).at(-1), ["task-blocked"]);
    await s.read(LEAD);
    // Another blocker is news. The one before it isn't what the worker waits for any more.
    await blocked(s, claim, "The test server is down.");
    assert.deepEqual(told(), [
      [`${claim}:1`, "seen"],
      [`${claim}:5`, "waiting"],
    ]);
    await s.quiet();
    // A third one is the owner's, and so is whatever comes after it.
    await blocked(s, claim, "The disk is full.");
    assert.deepEqual([told().length, listed(s, run)], [2, [["one", "worker-blocked", "answered"]]]);
    await blocked(s, claim);
    await s.say(LEAD, WORKER);
    assert.deepEqual([told().length, asked(s, run), listed(s, run)], [2, [], [["one", "worker-blocked", "answered"]]]);
    // The owner's word counts: the worker is asked again. And a task that was changed begins anew.
    await s.say("owner", WORKER);
    assert.deepEqual([asked(s, run), listed(s, run)], [["work-open"], [["one", null, null]]]);
  }));

test("a blocker told to nobody before the worker named another is told when it comes back", () =>
  within(async (s) => {
    const { claim } = await held(s, false);
    await blocked(s, claim);
    await blocked(s, claim, "The test server is down.");
    await s.tick();
    assert.deepEqual(
      s.causes("task-blocked").map((c) => [c.subject, c.state]),
      [
        [`${claim}:1`, "dropped"],
        [`${claim}:2`, "sent"],
      ],
    );
    await s.read(LEAD);
    await blocked(s, claim);
    await s.tick();
    assert.deepEqual(
      s.causes("task-blocked").map((c) => [c.subject, c.state]),
      [
        [`${claim}:1`, "sent"],
        [`${claim}:2`, "seen"],
      ],
    );
  }));

test("a blocker the leader leaves unanswered is the owner's to see once its turn is over, unless the task it waits for is still on its way", () =>
  within(async (s) => {
    const plan = [task("one"), task("two", { agent: WORKER2 })];
    const { run, ids, claim } = await held(s, false, plan);
    await blocked(s, claim, "It needs what two makes.", { blockedOn: ids.two! });
    let other = "";
    await s.turn(WORKER2, async (session) => {
      other = await s.accept(ids.two!, session);
    });
    const ran = await s.play({ [WORKER2]: (session) => s.call(session, "report_progress", { claim: other, note: "Half of it." }) }, 4).catch((error) => error);
    assert.match(String(ran), /more than 4 turns/, "the other one goes on for as long as its worker does");
    assert.deepEqual([sent(s, LEAD).at(-1), listed(s, run)[0]], [["task-blocked"], ["one", null, null]]);
    // The other one waits as well: for this one, so neither is on its way, and the owner is shown both at once. Or for
    // something else, which is its own to be shown for.
    await blocked(s, other, "It needs what one makes.", { blockedOn: ids.one! }, WORKER2);
    const both = [
      ["one", "worker-blocked", "circular"],
      ["two", "worker-blocked", "circular"],
    ];
    assert.deepEqual(listed(s, run), both);
    assert.equal(turnsOf(await s.play({}), LEAD), 0, "its leader isn't woken for either");
    assert.deepEqual(listed(s, run), both);
    await blocked(s, other, KEY, {}, WORKER2);
    await s.play({});
    assert.deepEqual(listed(s, run), [
      ["one", null, null],
      ["two", "worker-blocked", "unanswered"],
    ]);
  }));

for (const [says, what, minutes] of [
  [undefined, "once its client is idle", 1],
  ["unknown", "once nothing is heard of it for half an hour", 32],
] as const)
  test(`a blocker whose leader leaves it unanswered in a turn with no recorded end is the owner's to see ${what}`, () =>
    within(async (s) => {
      const { run, claim } = await held(s, false);
      s.unended.add(LEAD);
      if (says) s.says.set(LEAD, says);
      await blocked(s, claim);
      await s.tick();
      assert.deepEqual(sent(s, LEAD).at(-1), ["task-blocked"]);
      const shown: unknown[] = [];
      await s.begin(LEAD);
      await s.read(LEAD);
      shown.push(listed(s, run));
      s.leaves(LEAD);
      for (let i = 0; i < minutes * 3; i++) {
        s.pass(20_000);
        await s.timers();
      }
      shown.push(listed(s, run));
      assert.deepEqual(shown, [[["one", null, null]], [["one", "worker-blocked", "unanswered"]]]);
      assert.equal(s.db.prepare("SELECT ended FROM turn_records WHERE session = ? ORDER BY id DESC LIMIT 1").get(LEAD)!.ended, null);
      // The end is read later: it is shown as it was, and nobody hears of it again.
      const causes = s.causes();
      await s.end(LEAD);
      await s.play({});
      assert.deepEqual([listed(s, run), s.causes()], [[["one", "worker-blocked", "unanswered"]], causes]);
      // Its leader answers after all: then it isn't the owner's any more.
      await s.say(LEAD, WORKER, "Go on without it.");
      assert.deepEqual(listed(s, run), [["one", null, null]]);
    }));

test("a leader blocked on a task of its own is told nothing it said itself: that is the owner's at once, and so is a blocker in a run nobody leads", () =>
  within(async (s) => {
    const { run, ids } = await s.planned([task("one", { agent: LEAD }), task("two")]);
    await s.quiet();
    await blocked(s, await s.accept(ids.one!, LEAD), KEY, {}, LEAD);
    assert.deepEqual([listed(s, run)[0], s.causes("task-blocked")], [["one", "worker-blocked", "no-leader"], []]);
    s.workClaims.removeDesignation(s.leader);
    const claim = await s.accept(ids.two!);
    await blocked(s, claim);
    await s.play({});
    assert.deepEqual(listed(s, run)[1], ["two", "worker-blocked", "no-leader"]);
    // Whoever leads it next is told.
    const { designation } = await s.workClaims.designate(s.project, REVIEWER, TEAM_LEADER);
    s.teamRuns.setLeader(run, designation);
    await s.play({}, 4);
    assert.equal(
      sent(s, REVIEWER).some((reasons) => reasons.includes("task-blocked")),
      true,
    );
  }));

/** The leader's causes for blockers, in the order they were first raised: the note that named each, and what became of it. */
const told = (s: Setup) => s.causes("task-blocked").map((c) => [Number(c.subject.split(":")[1]), c.state]);
/** Another session leads the run from now on. */
async function leads(s: Setup, run: string, session: string) {
  s.leader = (await s.workClaims.designate(s.project, session, TEAM_LEADER)).designation;
  s.teamRuns.setLeader(run, s.leader);
}
/** The owner edits a task and, unless told otherwise, approves it as it then stands. */
function revise(s: Setup, id: string, objective: string, approve = true) {
  const { schema: _s, revision, createdAt: _c, updatedAt: _u, ...input } = s.workingState.task(id)!;
  s.workingState.update({ ...input, objective }, revision);
  if (approve) s.teamRuns.approveTask(id, s.workingState.task(id)!.revision);
}
const [A, B, C, D, E] = ["No key.", "The test server is down.", "The disk is full.", "No access.", "It can't be reached."] as const;

test("a leader that read another blocker of the task hasn't been told of this one: it is, when it comes back", () =>
  within(async (s) => {
    const { run, claim } = await held(s, false);
    await blocked(s, claim, A);
    await blocked(s, claim, B);
    await s.turn(LEAD, s.read);
    assert.deepEqual(told(s), [
      [1, "waiting"],
      [2, "seen"],
    ]);
    await blocked(s, claim, A);
    const from = s.dispatched.length;
    await s.tick();
    assert.deepEqual([s.dispatched.slice(from).map((d) => d.to), told(s)[0]], [[LEAD], [1, "sent"]]);
    await s.play({});
    assert.deepEqual(listed(s, run), [["one", "worker-blocked", "unanswered"]]);
  }));

test("a wake-up that went for one blocker and was answered by a read of another told the leader nothing of the first, which it hears of once more", () =>
  within(async (s) => {
    const { run, claim } = await held(s, false);
    const leads = () => sent(s, LEAD).filter((reasons) => reasons.includes("task-blocked")).length;
    for (let i = 1; i <= 3; i++) {
      await blocked(s, claim, A);
      await s.tick();
      // Meanwhile the worker names another, and that is what the leader reads.
      await blocked(s, claim, B);
      await s.turn(LEAD, s.read);
      await s.timers();
      assert.equal(leads(), Math.min(i, 2), "however often this happens");
    }
    await blocked(s, claim, A);
    await s.play({});
    assert.deepEqual([leads(), listed(s, run)], [2, [["one", "worker-blocked", "unanswered"]]]);
  }));

test("what became the owner's stays the owner's, whoever leads the run", () =>
  within(async (s) => {
    const { run, claim } = await held(s, false);
    await blocked(s, claim, A);
    await s.quiet();
    await s.say(LEAD, WORKER);
    assert.deepEqual(asked(s, run), ["work-open"]);
    await blocked(s, claim, A);
    const owners = [["one", "worker-blocked", "answered"]];
    assert.deepEqual(listed(s, run), owners);
    await leads(s, run, OTHER);
    await s.play({});
    assert.deepEqual([listed(s, run), sent(s, OTHER).flat().includes("task-blocked")], [owners, false], "the next leader hears nothing of it");
    await s.say(OTHER, WORKER);
    assert.deepEqual([listed(s, run), asked(s, run)], [owners, []], "and its message settles nothing");
    // Nor does another worker: it is the task at this revision that is the owner's.
    s.workClaims.revokeClaim(claim);
    await s.workClaims.offerAgain(s.idsOf(run).one!, s.workClaims.runTasks(run)[0]!.listed!.id);
    await s.workClaims.teamSettled();
    await blocked(s, await s.accept(s.idsOf(run).one!), D);
    assert.deepEqual(listed(s, run), owners);
    await s.say("owner", WORKER);
    assert.deepEqual([listed(s, run), asked(s, run)], [[["one", null, null]], ["work-open"]]);
  }));

test("an answer is one of the session that led the run when it came, whoever leads it later", () =>
  within(async (s) => {
    const { run, claim } = await held(s, false);
    await blocked(s, claim, A);
    await s.quiet();
    await s.say(LEAD, WORKER);
    await leads(s, run, OTHER);
    assert.deepEqual(asked(s, run), ["work-open"], "it was answered");
    await blocked(s, claim, A);
    assert.deepEqual(listed(s, run), [["one", "worker-blocked", "answered"]]);
    // And one of a session that no longer leads it, or doesn't yet, is none.
    revise(s, s.idsOf(run).one!, "Do it without the key.");
    await blocked(s, claim, A);
    await s.say(LEAD, WORKER);
    assert.deepEqual(asked(s, run), []);
    await leads(s, run, LEAD);
    assert.deepEqual(asked(s, run), []);
  }));

for (const [what, plan, waits] of [
  ["depends on it", [task("one"), task("two", { agent: WORKER2, dependencies: ["one"] })], ["two"]],
  [
    "depends on it through another",
    [task("one"), task("two", { agent: WORKER2, dependencies: ["one"] }), task("three", { agent: WORKER2, dependencies: ["two"] })],
    ["three", "two"],
  ],
] as const)
  test(`a worker that waits for a task that ${what} is the owner's at once, and so is every task between them`, () =>
    within(async (s) => {
      const { run, ids, claim } = await held(s, false, [...plan]);
      await blocked(s, claim, A, { blockedOn: ids[waits[0]]! });
      const all = plan.map((t) => [t.key, ...(t.key === "one" ? ["worker-blocked", "circular"] : ["waits-in-circle", null])]);
      assert.deepEqual(listed(s, run), all);
      assert.deepEqual(await s.play({}), [], "nobody is woken for it");
      await leads(s, run, OTHER);
      await s.play({});
      assert.deepEqual([listed(s, run), sent(s, OTHER).flat().includes("task-blocked")], [all, false], "whoever leads the run");
      for (const t of s.workClaims.runTasks(run)) assert.equal(t.can.includes("edit-task"), true, "the owner can take the dependency away");
      // Once the worker waits for something else, the other tasks only wait for it.
      await blocked(s, claim, B);
      assert.deepEqual(
        listed(s, run),
        plan.map((t) => [t.key, null, null]),
      );
      await s.tick();
      assert.deepEqual(sent(s, OTHER).at(-1), ["task-blocked"]);
    }));

test("tasks whose workers wait for each other are the owner's from the report that closed the circle, and the leader's again once it is broken", () =>
  within(async (s) => {
    const { run, ids, claim } = await held(s, false, [task("one"), task("two", { agent: WORKER2 }), task("three", { agent: REVIEWER2 })]);
    const [two, three] = [await s.accept(ids.two!, WORKER2), await s.accept(ids.three!, REVIEWER2)];
    await blocked(s, claim, A, { blockedOn: ids.two! });
    await blocked(s, two, B, { blockedOn: ids.three! }, WORKER2);
    await s.quiet();
    assert.deepEqual(listed(s, run), [
      ["one", null, null],
      ["two", null, null],
      ["three", null, null],
    ]);
    await blocked(s, three, C, { blockedOn: ids.one! }, REVIEWER2);
    const all = ["one", "two", "three"].map((key) => [key, "worker-blocked", "circular"]);
    assert.deepEqual(listed(s, run), all);
    await s.play({});
    assert.deepEqual([listed(s, run), told(s).length], [all, 2], "the leader isn't told of the third");
    await s.call(REVIEWER2, "report_progress", { claim: three, progress: "in_progress" });
    assert.deepEqual(
      listed(s, run).map((t) => t[1]),
      [null, null, null],
    );
  }));

test("blockers the leader never heard of use up nothing: it is told of the last, and of one more", () =>
  within(async (s) => {
    const { run, claim } = await held(s, false);
    for (const blocker of [A, B, C]) await blocked(s, claim, blocker);
    assert.deepEqual(listed(s, run), [["one", null, null]]);
    await s.quiet();
    assert.deepEqual(told(s), [
      [1, "dropped"],
      [2, "dropped"],
      [3, "seen"],
    ]);
    await blocked(s, claim, D);
    assert.deepEqual([listed(s, run), told(s).at(-1)], [[["one", null, null]], [4, "waiting"]]);
    await s.quiet();
    await blocked(s, claim, E);
    assert.deepEqual([listed(s, run), told(s).length], [[["one", "worker-blocked", "answered"]], 4]);
  }));

test("another approved revision begins anew, also where nothing was open when it came", () =>
  within(async (s) => {
    const { run, ids, claim } = await held(s, false);
    for (const blocker of [A, B, C]) {
      await blocked(s, claim, blocker);
      await s.quiet();
    }
    assert.deepEqual(listed(s, run), [["one", "worker-blocked", "answered"]]);
    await s.call(WORKER, "report_progress", { claim, progress: "in_progress" });
    revise(s, ids.one!, "Do it another way.");
    await blocked(s, claim, D);
    assert.deepEqual([listed(s, run), told(s).at(-1)![1]], [[["one", null, null]], "waiting"]);
    // Reported while an edit waits for approval, it is a blocker of that revision: told once the owner approves it.
    revise(s, ids.one!, "Do it a third way.", false);
    await blocked(s, claim, A);
    const before = told(s).length;
    assert.deepEqual(listed(s, run)[0]![1], "task-edited");
    s.teamRuns.approveTask(ids.one!, s.workingState.task(ids.one!)!.revision);
    assert.deepEqual([listed(s, run), told(s).length], [[["one", null, null]], before + 1]);
  }));

test("the owner's answer ends what made the task's blockers the owner's: the leader is told of a new one, and not of what the owner answered", () =>
  within(async (s) => {
    const { run, claim } = await held(s, false);
    for (const blocker of [A, B, C]) {
      await blocked(s, claim, blocker);
      await s.quiet();
    }
    await s.say("owner", WORKER);
    await blocked(s, claim, D);
    assert.deepEqual([listed(s, run), told(s).at(-1)![1]], [[["one", null, null]], "waiting"]);
    await blocked(s, claim, C);
    assert.deepEqual([listed(s, run), told(s).length], [[["one", "worker-blocked", "answered"]], 3]);
  }));

test("a message of the leader's that is held for the owner's approval is no answer yet, and is one once it is approved", () =>
  within(async (s) => {
    const { run, claim } = await held(s, false);
    await blocked(s, claim, A);
    await s.quiet();
    await s.call(LEAD, "send_message", { to: WORKER, text: "Go on without it." });
    const { id: message } = s.messenger.journal.held()[0]!;
    assert.equal(s.messenger.journal.get(message)!.state, "held");
    await s.timers();
    assert.deepEqual(asked(s, run), []);
    await s.messenger.approve(message);
    await s.play({}, 4);
    assert.equal(s.messenger.journal.get(message)!.state, "observed");
    assert.deepEqual(asked(s, run), ["work-open"]);
  }));

test("a message its client never started on was no answer", () =>
  within(async (s) => {
    const { run, claim } = await held(s, false);
    await blocked(s, claim, A);
    await s.quiet();
    s.during.queued = true;
    await s.say(LEAD, WORKER);
    s.during.queued = false;
    assert.deepEqual(asked(s, run), [], "with the worker's client, and not started: no answer yet");
    const { id } = s.messenger.journal.inFlight().find((m) => m.to.sessionId === WORKER.slice("test:".length))!;
    s.messenger.journal.setState(id, "failed");
    assert.deepEqual(asked(s, run), []);
    // Nor did it settle anything: the leader's next answer is the first.
    await s.say(LEAD, WORKER);
    assert.deepEqual([asked(s, run), listed(s, run)], [["work-open"], [["one", null, null]]]);
  }));

/** The last message to the worker, as its client reports it afterwards. */
const fate = (s: Setup, id: string, state: "failed" | "observed") => {
  if (s.replied.has(id)) s.replied.set(id, state === "failed" ? "refused" : "started");
  else s.messenger.journal.setState(id, state);
  s.workClaims.sweep();
};
const lastTo = (s: Setup, session = WORKER) =>
  (s.db.prepare("SELECT id FROM agent_messages WHERE to_session = ? ORDER BY rowid DESC LIMIT 1").get(session.slice("test:".length)) as { id: string }).id;

/** What the owner or the leader sends, which the worker's client hasn't picked up: it is no answer until the client started on it. */
const queued = async (s: Setup, send: () => Promise<{ id?: string | null }>) => {
  s.during.queued = true;
  const { id } = await send();
  s.during.queued = false;
  return id as string;
};
for (const [route, send] of [
  ["the app's reply box", (s: Setup) => queued(s, () => s.say("owner", WORKER))],
  ["messaging", (s: Setup) => queued(s, () => s.writes(WORKER))],
] as const)
  test(`what the owner sends through ${route} is the owner's answer, and leaves the blocker the owner's if it never arrived`, () =>
    within(async (s) => {
      const { run, claim } = await held(s, false);
      await blocked(s, claim, A);
      await s.quiet();
      await s.say(LEAD, WORKER);
      await blocked(s, claim, A);
      const owners = [["one", "worker-blocked", "answered"]];
      assert.deepEqual(listed(s, run), owners);
      const id = await send(s);
      // Either counts only once its client started on it.
      assert.deepEqual([asked(s, run), listed(s, run)], [[], owners]);
      fate(s, id, "failed");
      assert.deepEqual([asked(s, run), listed(s, run)], [[], owners]);
      await s.say(LEAD, WORKER);
      assert.deepEqual([asked(s, run), listed(s, run)], [[], owners], "and no message of the leader's is an answer to it");
      fate(s, await send(s), "observed");
      assert.deepEqual([asked(s, run), listed(s, run)], [["work-open"], [["one", null, null]]]);
    }));

// Codex round 18, blocking 3: the reply's record is written when it is handed over, and kept that place and time when
// its client started on it. So what the leader was told meanwhile counted against the allowance the answer began anew,
// and the worker was asked again as if the answer had been there since the handoff.
for (const [route, send] of [
  ["the app's reply box", (s: Setup) => queued(s, () => s.say("owner", WORKER))],
  ["messaging", (s: Setup) => queued(s, () => s.writes(WORKER))],
] as const)
  test(`the owner's answer through ${route} happens when its client starts on it: what the leader was told before that came before it`, () =>
    within(async (s) => {
      const { run, claim } = await held(s, false);
      const tellings = () =>
        s.db
          .prepare("SELECT id FROM team_blockers_tellings ORDER BY id")
          .all()
          .map((t) => Number(t.id));
      await blocked(s, claim, A);
      await s.turn(LEAD, s.read);
      await blocked(s, claim, B);
      const id = await send(s);
      // The leader sees B while the owner's answer is with the worker's client.
      await s.turn(LEAD, s.read);
      assert.equal(tellings().length, 2);
      s.pass(75_000);
      const at = Date.now();
      fate(s, id, "observed");
      const answer = s.db.prepare("SELECT id, at, state FROM team_blockers_facts WHERE kind = 'answer' AND how = 'o'").get()!;
      assert.deepEqual([answer.state, Number(answer.at), Number(answer.id) > tellings().at(-1)!], ["stands", at, true]);
      assert.deepEqual(asked(s, run), ["work-open"]);
      // So the allowance begins after B: C is the leader's to hear of, and D is not the owner's yet, also after a restart.
      await s.restart();
      await blocked(s, claim, C);
      await s.turn(LEAD, s.read);
      await blocked(s, claim, D);
      assert.deepEqual([listed(s, run), s.db.prepare("SELECT count(*) AS n FROM team_blockers_owners").get()!.n], [[["one", null, null]], 0]);
      await s.say(LEAD, WORKER);
      assert.deepEqual(asked(s, run), ["work-open"]);
    }));

// Codex round 19, blocking 1: a reply that started late was placed after an escalation made meanwhile and ended it,
// and began the leader's allowance anew, though it was written for an earlier report.
for (const [route, send] of [
  ["the app's reply box", (s: Setup) => queued(s, () => s.say("owner", WORKER))],
  ["messaging", (s: Setup) => queued(s, () => s.writes(WORKER))],
] as const) {
  const moved = (s: Setup, run: string) => [
    Number(s.db.prepare("SELECT count(*) AS n FROM team_wakes WHERE recipient = ?").get(LEAD)!.n),
    s.teamRuns.run(run)!.turnsUsed,
  ];
  const owners = [["one", "worker-blocked", "answered"]];
  test(`the owner's answer through ${route} that its client starts on after the worker reported another blocker answers nothing: what became the owner's meanwhile stays so`, () =>
    within(async (s) => {
      const { run, claim } = await held(s, false);
      await blocked(s, claim, A);
      await s.turn(LEAD, s.read);
      await blocked(s, claim, B);
      await s.turn(LEAD, s.read);
      const id = await send(s);
      await blocked(s, claim, C);
      assert.deepEqual(listed(s, run), owners, "the third one, after its leader was told of two");
      for (let i = 0; i < 2; i++) await s.tick();
      const was = moved(s, run);
      fate(s, id, "observed");
      await s.restart();
      for (let i = 0; i < 3; i++) await s.tick();
      assert.deepEqual([listed(s, run), asked(s, run), moved(s, run)], [owners, [], was]);
      // It is still the owner's: its leader's message is no answer to it, also after another restart.
      await s.say(LEAD, WORKER);
      await s.restart();
      assert.deepEqual([listed(s, run), asked(s, run)], [owners, []]);
      assert.deepEqual(
        s.db
          .prepare("SELECT state FROM team_blockers_facts WHERE kind = 'answer' ORDER BY id")
          .all()
          .map((f) => f.state),
        route === "messaging" ? [] : ["failed"],
      );
    }));
  test(`the owner's answer through ${route} that was written for one blocker and started on after the next doesn't begin the leader's allowance anew`, () =>
    within(async (s) => {
      const { run, claim } = await held(s, false);
      await blocked(s, claim, A);
      await s.turn(LEAD, s.read);
      const id = await send(s);
      await blocked(s, claim, B);
      await s.turn(LEAD, s.read);
      fate(s, id, "observed");
      await s.restart();
      // B still waits, and isn't the owner's by any answer: its leader saw it and said nothing.
      assert.deepEqual([listed(s, run), asked(s, run)], [[["one", "worker-blocked", "unanswered"]], []]);
      await blocked(s, claim, C);
      assert.deepEqual(listed(s, run), owners, "the third one: the answer that came too late began nothing anew");
    }));
}

// Codex round 19, blocking 2: a wake-up counted as having told the leader while it was only with the leader's client.
// An escalation made by that count stayed when the client then refused the wake-up.
for (const learned of ["before the next blocker is reported", "by the next report itself, with no pass in between"] as const)
  test(`a wake-up its leader's client refuses never told the leader, learned ${learned}: the next blocker is still its leader's`, () =>
    within(async (s) => {
      const { run, claim } = await held(s, false);
      await blocked(s, claim, A);
      await s.turn(LEAD, s.read);
      await blocked(s, claim, B);
      await s.tick();
      const wake = lastTo(s, LEAD);
      assert.deepEqual([sent(s, LEAD).at(-1), s.messenger.journal.get(wake)?.state], [["task-blocked"], "queued"]);
      // Its client refuses it. That is on record at once, or only where the client wrote it.
      s.shows.set(LEAD, { failed: "Its client refused it." });
      if (learned.startsWith("before")) await s.timers();
      await blocked(s, claim, C);
      s.shows.delete(LEAD);
      assert.equal(s.messenger.journal.get(wake)?.state, "failed");
      assert.deepEqual([listed(s, run), Number(s.db.prepare("SELECT count(*) AS n FROM team_blockers_owners").get()!.n)], [[["one", null, null]], 0]);
      await s.restart();
      for (let i = 0; i < 2; i++) await s.tick();
      await s.say(LEAD, WORKER);
      assert.deepEqual([asked(s, run), listed(s, run)], [["work-open"], [["one", null, null]]]);
    }));

test("a wake-up its leader's client started on told the leader, also when only the next report learns of it: the third blocker is the owner's", () =>
  within(async (s) => {
    const { run, claim } = await held(s, false);
    await blocked(s, claim, A);
    await s.turn(LEAD, s.read);
    await blocked(s, claim, B);
    await s.tick();
    s.starts(lastTo(s, LEAD));
    await blocked(s, claim, C);
    assert.deepEqual(listed(s, run), [["one", "worker-blocked", "answered"]]);
  }));

// Codex round 20: the leader's client starts on the wake-up for a blocker and the worker's client on the owner's answer
// to it, and the engine hears of the two from different places. Which it recorded first decided whether the telling
// took from the allowance the answer began. Whose a blocker is goes by the reports, so the order makes no difference.
for (const [route, send] of [
  ["the app's reply box", (s: Setup) => queued(s, () => s.say("owner", WORKER))],
  ["messaging", (s: Setup) => queued(s, () => s.writes(WORKER))],
] as const)
  for (const first of ["the owner's answer", "the leader's wake-up", "both by the worker's next report"] as const)
    test(`the owner's answer through ${route} and the leader's wake-up for the same blocker, both started on, ${first} heard of first: the telling takes nothing from the allowance`, () =>
      within(async (s) => {
        const { run, claim } = await held(s, false);
        await blocked(s, claim, A);
        const id = await send(s);
        await s.tick();
        const wake = lastTo(s, LEAD);
        assert.deepEqual([sent(s, LEAD).at(-1), s.messenger.journal.get(wake)?.state], [["task-blocked"], "queued"]);
        // Both clients have started. Nothing has asked yet.
        s.starts(wake);
        if (s.replied.has(id)) s.replied.set(id, "started");
        else s.starts(id);
        const [leader, worker] = [LEAD, WORKER].map((session) => ({ agent: "test", sessionId: session.slice("test:".length) }));
        if (first === "the owner's answer") {
          s.workClaims.sweep();
          s.messenger.follow(Date.now(), worker);
          s.messenger.follow(Date.now(), leader);
        } else if (first === "the leader's wake-up") {
          s.messenger.follow(Date.now(), leader);
          s.messenger.follow(Date.now(), worker);
          s.workClaims.sweep();
        }
        await blocked(s, claim, B);
        assert.deepEqual(
          s.db
            .prepare("SELECT kind FROM team_blockers_facts WHERE kind IN ('told', 'answer') AND state = 'stands' ORDER BY kind")
            .all()
            .map((f) => f.kind),
          ["answer", "told"],
        );
        await s.turn(LEAD, s.read);
        await blocked(s, claim, C);
        // The second since the owner's answer, not the third: it is still its leader's, and the leader's answer counts.
        assert.equal(Number(s.db.prepare("SELECT count(*) AS n FROM team_blockers_facts WHERE kind = 'escalated'").get()!.n), 0);
        await s.restart();
        await s.say(LEAD, WORKER);
        await s.restart();
        for (let i = 0; i < 3; i++) await s.tick();
        assert.deepEqual([asked(s, run).includes("work-open"), listed(s, run)], [true, [["one", null, null]]]);
      }));

for (const first of ["the leader's answer", "the leader's wake-up"] as const)
  test(`the leader's answer and its wake-up for the same blocker, both started on, ${first} heard of first: it was told of what it answered, and what comes back is the owner's`, () =>
    within(async (s) => {
      const { run, claim } = await held(s, false);
      await blocked(s, claim, A);
      await s.tick();
      const wake = lastTo(s, LEAD);
      const id = await queued(s, () => s.say(LEAD, WORKER));
      s.starts(wake);
      s.starts(id);
      const [leader, worker] = [LEAD, WORKER].map((session) => ({ agent: "test", sessionId: session.slice("test:".length) }));
      for (const to of first === "the leader's answer" ? [worker, leader] : [leader, worker]) s.messenger.follow(Date.now(), to);
      await blocked(s, claim, A);
      assert.deepEqual(listed(s, run), [["one", "worker-blocked", "answered"]]);
    }));

// Codex round 21: whether a message was its run's leader's answer was asked when the engine heard that its client had
// started on it. The owner replacing the leader in between changed the answer, one way or the other. It is fixed when
// the message is written.
for (const heard of ["before the leader is replaced", "after the leader is replaced", "by a restart after the leader is replaced"] as const) {
  test(`a leader's answer its worker's client started on is its answer, heard of ${heard}: what comes back is the owner's`, () =>
    within(async (s) => {
      const { run, claim } = await held(s, false);
      await blocked(s, claim, A);
      await s.turn(LEAD, s.read);
      const id = await queued(s, () => s.say(LEAD, WORKER));
      s.starts(id);
      if (heard.startsWith("before")) s.messenger.follow();
      await leads(s, run, OTHER);
      if (heard.startsWith("after")) s.messenger.follow();
      if (heard.startsWith("by a restart")) await s.restart();
      await blocked(s, claim, A);
      const owners = [["one", "worker-blocked", "answered"]];
      assert.deepEqual(listed(s, run), owners);
      // The leader that came after it doesn't settle what is the owner's.
      await s.say(OTHER, WORKER);
      await s.restart();
      for (let i = 0; i < 3; i++) await s.tick();
      assert.deepEqual([listed(s, run), asked(s, run)], [owners, []]);
      assert.deepEqual(
        s.db
          .prepare("SELECT how, ref FROM team_blockers_facts WHERE kind = 'answer' ORDER BY id")
          .all()
          .map((f) => ({ ...f })),
        [{ how: "m", ref: `message:${id}` }],
      );
    }));
  test(`a message from a session that didn't lead the run when it wrote it is no leader's answer, heard of ${heard.replace("replaced", "appointed").replace("the leader", "its sender")}`, () =>
    within(async (s) => {
      const { run, claim } = await held(s, false);
      await blocked(s, claim, A);
      await s.turn(LEAD, s.read);
      const id = await queued(s, () => s.say(OTHER, WORKER));
      s.starts(id);
      if (heard.startsWith("before")) s.messenger.follow();
      await leads(s, run, OTHER);
      if (heard.startsWith("after")) s.messenger.follow();
      if (heard.startsWith("by a restart")) await s.restart();
      await blocked(s, claim, A);
      assert.deepEqual(
        [Number(s.db.prepare("SELECT count(*) AS n FROM team_blockers_facts WHERE kind IN ('answer', 'escalated')").get()!.n), asked(s, run)],
        [0, []],
      );
      // It is still its leader's, and the answer of the one that leads now counts.
      await s.say(OTHER, WORKER);
      assert.deepEqual([asked(s, run), listed(s, run)], [["work-open"], [["one", null, null]]]);
    }));
}

test("a leader's message written while the blocker was the owner's is no answer, also when the owner's answer is heard of first", () =>
  within(async (s) => {
    const { run, claim } = await held(s, false);
    await blocked(s, claim, A);
    await s.turn(LEAD, s.read);
    await s.say(LEAD, WORKER);
    await blocked(s, claim, A);
    assert.deepEqual(listed(s, run), [["one", "worker-blocked", "answered"]]);
    const late = await queued(s, () => s.say(LEAD, WORKER));
    await s.say("owner", WORKER);
    assert.deepEqual(listed(s, run), [["one", null, null]]);
    fate(s, late, "observed");
    for (let i = 0; i < 2; i++) await s.tick();
    assert.deepEqual(
      s.db
        .prepare("SELECT how FROM team_blockers_facts WHERE kind = 'answer' ORDER BY id")
        .all()
        .map((f) => f.how),
      ["m", "o"],
    );
  }));

// Codex round 22, blocking 1: whether a blocker waits in a circle is kept with it and worked out at the engine's pass.
// The owner's answer to the other worker breaks the circle at once, and a leader's message written before the next
// pass was recorded as written into a circle: it never counted.
for (const pass of ["a housekeeping pass", "no pass", "the owner's answer not heard of yet and no pass"] as const)
  test(`a leader's answer written after the owner broke the circle counts, with ${pass} in between: what comes back is the owner's`, () =>
    within(async (s) => {
      const { run, ids, claim } = await held(s, false, [task("one"), task("two", { agent: WORKER2 })]);
      const two = await s.accept(ids.two!, WORKER2);
      await blocked(s, claim, A, { blockedOn: ids.two! });
      await s.turn(LEAD, s.read);
      await blocked(s, two, B, { blockedOn: ids.one! }, WORKER2);
      assert.deepEqual(listed(s, run)[0], ["one", "worker-blocked", "circular"]);
      // The owner answers the other worker: it waits no longer, so nothing waits in a circle.
      // The journal hears of that at its own pass over the messages, which works nothing out anew.
      s.starts(await queued(s, () => s.writes(WORKER2)));
      if (!pass.startsWith("the owner's answer not heard")) s.messenger.follow();
      if (pass === "a housekeeping pass") await s.tick();
      const id = await queued(s, () => s.say(LEAD, WORKER));
      await s.tick();
      s.starts(id);
      await s.restart();
      await blocked(s, claim, A, { blockedOn: ids.two! });
      assert.deepEqual(
        [
          s.db
            .prepare("SELECT how FROM team_blockers_facts WHERE kind = 'answer' AND ref = ?")
            .all(`message:${id}`)
            .map((f) => f.how),
          Number(s.db.prepare("SELECT count(*) AS n FROM team_blockers_facts WHERE kind = 'escalated'").get()!.n),
        ],
        [["m"], 1],
      );
    }));

// Codex round 22, blocking 2: a wake-up tells the leader by the causes it went for, and the owner replacing the leader
// makes those wait again for the next one. A start the engine heard of after that told nobody, and the third blocker
// wasn't the owner's.
for (const heard of ["before the leader is replaced", "after the leader is replaced", "by a restart after the leader is replaced"] as const)
  test(`a wake-up its leader's client started on told the leader, heard of ${heard}: the third blocker is the owner's`, () =>
    within(async (s) => {
      const { run, claim } = await held(s, false);
      await blocked(s, claim, A);
      await s.turn(LEAD, s.read);
      await blocked(s, claim, B);
      await s.tick();
      const wake = lastTo(s, LEAD);
      assert.deepEqual([sent(s, LEAD).at(-1), s.messenger.journal.get(wake)?.state], [["task-blocked"], "queued"]);
      s.starts(wake);
      if (heard.startsWith("before")) s.messenger.follow();
      await leads(s, run, OTHER);
      if (heard.startsWith("after")) s.messenger.follow();
      if (heard.startsWith("by a restart")) await s.restart();
      await blocked(s, claim, C);
      const owners = [["one", "worker-blocked", "answered"]];
      assert.deepEqual([Number(s.db.prepare("SELECT count(DISTINCT blocker) AS n FROM team_blockers_tellings").get()!.n), listed(s, run)], [2, owners]);
      await s.say(OTHER, WORKER);
      await s.restart();
      for (let i = 0; i < 3; i++) await s.tick();
      assert.deepEqual([listed(s, run), asked(s, run)], [owners, []]);
    }));

// Codex round 23. The engine learns that a client started on something at its pass, and a change to the ledger made in
// between was judged without it: a worker's report asked only the leader of the moment, and the owner taking a claim
// away asked nobody. Every change to the ledger now asks first about all that is on its way in the run.
for (const started of ["before the leader is replaced", "after the leader is replaced"] as const)
  test(`a wake-up the leader of the time started on ${started} told it, with no pass before the next report: the third blocker is the owner's`, () =>
    within(async (s) => {
      const { run, claim } = await held(s, false);
      await blocked(s, claim, A);
      await s.turn(LEAD, s.read);
      await blocked(s, claim, B);
      await s.tick();
      const wake = lastTo(s, LEAD);
      assert.deepEqual([sent(s, LEAD).at(-1), s.messenger.journal.get(wake)?.state], [["task-blocked"], "queued"]);
      if (started.startsWith("before")) s.starts(wake);
      await leads(s, run, OTHER);
      if (started.startsWith("after")) s.starts(wake);
      await blocked(s, claim, C);
      const owners = [["one", "worker-blocked", "answered"]];
      assert.deepEqual([Number(s.db.prepare("SELECT count(DISTINCT blocker) AS n FROM team_blockers_tellings").get()!.n), listed(s, run)], [2, owners]);
      await s.say(OTHER, WORKER);
      await s.restart();
      for (let i = 0; i < 3; i++) await s.tick();
      assert.deepEqual([listed(s, run), asked(s, run)], [owners, []]);
    }));

for (const [route, send] of [
  ["the app's reply box", (s: Setup) => queued(s, () => s.say("owner", WORKER))],
  ["messaging", (s: Setup) => queued(s, () => s.writes(WORKER))],
] as const)
  test(`the owner's answer through ${route} that its client started on stands when the owner takes the claim away before any pass: the same blocker from the next holder is the owner's`, () =>
    within(async (s) => {
      const { run, claim } = await held(s, false);
      await blocked(s, claim, A);
      const id = await send(s);
      if (s.replied.has(id)) s.replied.set(id, "started");
      else s.starts(id);
      mock.timers.tick(20_000);
      s.workClaims.revokeClaim(claim);
      assert.deepEqual(
        s.db
          .prepare("SELECT how, state FROM team_blockers_facts WHERE kind = 'answer' ORDER BY id")
          .all()
          .map((f) => ({ ...f })),
        [{ how: "o", state: "stands" }],
      );
      await s.workClaims.offerAgain(s.idsOf(run).one!, s.workClaims.runTasks(run)[0]!.listed!.id);
      await s.workClaims.teamSettled();
      await blocked(s, await s.accept(s.idsOf(run).one!), A);
      const owners = [["one", "worker-blocked", "answered"]];
      assert.deepEqual(listed(s, run), owners);
      await s.restart();
      await s.say(LEAD, WORKER);
      for (let i = 0; i < 3; i++) await s.tick();
      assert.deepEqual([listed(s, run), asked(s, run)], [owners, []]);
    }));

// Codex round 24. The owner's acts on a run, on a plan and on a task begin transactions of their own, and those advanced
// the run's tasks without asking first: a claim that had ended by then (its session's access revoked) had its blocker
// closed, and what its client had started on came too late. Every such transaction asks first now (src/transaction.ts).
const answers = (s: Setup) =>
  s.db
    .prepare("SELECT how, state FROM team_blockers_facts WHERE kind = 'answer' ORDER BY id")
    .all()
    .map((f) => ({ ...f }));
const noAccess = (s: Setup, session: string) => s.access.revoke({ kind: "session", agent: session.split(":")[0]!, sessionId: session.split(":")[1]! });
const ACTS = [
  ["names another session for the task", (s: Setup, task: string) => void s.teamRuns.setAgent(task, WORKER2)],
  ["names another reviewer", (s: Setup, task: string) => void s.teamRuns.setReviewer(task, REVIEWER2)],
  ["edits the task", (s: Setup, task: string) => revise(s, task, "Another way.", false)],
] as const;

for (const [route, send] of [
  ["the app's reply box", (s: Setup) => queued(s, () => s.say("owner", WORKER))],
  ["messaging", (s: Setup) => queued(s, () => s.writes(WORKER))],
] as const)
  for (const [act, acts] of ACTS)
    for (const pass of [false, true])
      test(`the owner's answer through ${route} that its client started on stands when its session loses access and the owner ${act}, ${pass ? "after a pass" : "before any pass"}`, () =>
        within(async (s) => {
          const { run, claim } = await held(s, false);
          const one = s.idsOf(run).one!;
          await blocked(s, claim, A);
          const id = await send(s);
          if (s.replied.has(id)) s.replied.set(id, "started");
          else s.starts(id);
          mock.timers.tick(20_000);
          if (pass) await s.tick();
          noAccess(s, WORKER);
          acts(s, one);
          assert.deepEqual(answers(s), [{ how: "o", state: "stands" }]);
          if (act.startsWith("edits")) return;
          if (!act.includes("session")) s.teamRuns.setAgent(one, WORKER2);
          await s.workClaims.teamSettled();
          await blocked(s, await s.accept(one, WORKER2), A, {}, WORKER2);
          const owners = [["one", "worker-blocked", "answered"]];
          assert.deepEqual(listed(s, run), owners);
          await s.restart();
          await s.say(LEAD, WORKER2);
          for (let i = 0; i < 3; i++) await s.tick();
          assert.deepEqual([listed(s, run), asked(s, run)], [owners, []]);
        }));

for (const pass of [false, true])
  test(`a wake-up the leader started on told it when the worker loses access and the owner names another, ${pass ? "after a pass" : "before any pass"}: the third blocker is the owner's`, () =>
    within(async (s) => {
      const { run, claim } = await held(s, false);
      const one = s.idsOf(run).one!;
      await blocked(s, claim, A);
      await s.turn(LEAD, s.read);
      await blocked(s, claim, B);
      await s.tick();
      const wake = lastTo(s, LEAD);
      assert.deepEqual([sent(s, LEAD).at(-1), s.messenger.journal.get(wake)?.state], [["task-blocked"], "queued"]);
      s.starts(wake);
      if (pass) s.messenger.follow();
      noAccess(s, WORKER);
      s.teamRuns.setAgent(one, WORKER2);
      await s.workClaims.teamSettled();
      await blocked(s, await s.accept(one, WORKER2), C, {}, WORKER2);
      const owners = [["one", "worker-blocked", "answered"]];
      assert.deepEqual([Number(s.db.prepare("SELECT count(DISTINCT blocker) AS n FROM team_blockers_tellings").get()!.n), listed(s, run)], [2, owners]);
      await s.restart();
      for (let i = 0; i < 3; i++) await s.tick();
      assert.deepEqual([listed(s, run), asked(s, run)], [owners, []]);
    }));

// Codex round 25. The last look before a wake-up is handed over is several transactions: the wake-up's causes, then each
// limiter, which reserves its turn. The run's limiter asked what was on its way, the look at the causes didn't: an
// owner's answer whose start was heard in between was recorded, and the wake-up it had made needless still went, with
// the run's last turn. One decision is asked for once, at its start.
for (const [route, send] of [
  ["the app's reply box", (s: Setup) => queued(s, () => s.say("owner", WORKER))],
  ["messaging", (s: Setup) => queued(s, () => s.writes(WORKER))],
] as const)
  test(`a wake-up for a blocker the owner answered through ${route} isn't handed over when the start is heard while its delivery is proved: its turn comes back`, () =>
    within(async (s) => {
      const { claim } = await held(s, false);
      await blocked(s, claim, A);
      const id = await send(s);
      const going = () => s.teamWakes.list().find((w) => w.state === "sending" && w.causes.some((x) => x.reason === "task-blocked"));
      let stopped: string | undefined;
      s.during.proof = async () => {
        if (stopped !== undefined || !going()) return;
        stopped = going()!.id;
        if (s.replied.has(id)) s.replied.set(id, "started");
        else s.starts(id);
      };
      await s.tick();
      assert.ok(stopped, "it was on its way");
      const { state, messageId } = s.teamWakes.wake(stopped)!;
      assert.deepEqual(
        [answers(s), state, s.messenger.journal.get(messageId!)!.state, { ...s.db.prepare("SELECT state FROM team_turns WHERE message = ?").get(messageId!) }],
        [[{ how: "o", state: "stands" }], "refused", "failed", { state: "returned" }],
      );
    }));

test("a recorded answer keeps its place and time, and so does a reply once it stands", () =>
  within(async (s) => {
    const { claim } = await held(s, false);
    await blocked(s, claim, A);
    const id = await queued(s, () => s.say("owner", WORKER));
    const change = (set: string) => () => s.db.prepare(`UPDATE team_blockers_facts SET ${set} WHERE kind = 'answer'`).run();
    // On its way it can't be moved by itself, nor back, nor to a place that is taken.
    assert.throws(change("id = id + 100"), /never changes/);
    assert.throws(change("at = at + 1"), /never changes/);
    assert.throws(change("state = 'stands', id = id, at = at"), /never changes/);
    assert.throws(change("state = 'stands', at = at - 1, id = (SELECT max(id) + 1 FROM team_blockers_facts)"), /never changes/);
    fate(s, id, "observed");
    assert.throws(change("id = id + 100"), /never changes/);
    assert.throws(change("at = at + 1"), /never changes/);
  }));

test("a blocker is answered once the client started on one of the messages, whichever of the others fails, and in whatever order", () =>
  within(async (s) => {
    const { run, claim } = await held(s, false);
    await blocked(s, claim, A);
    await s.quiet();
    const ids: string[] = [];
    for (let i = 0; i < 2; i++) {
      await queued(s, () => s.say(LEAD, WORKER));
      ids.push(lastTo(s));
    }
    fate(s, ids[0]!, "failed");
    assert.deepEqual(asked(s, run), [], "neither has started");
    fate(s, ids[1]!, "observed");
    assert.deepEqual([asked(s, run), listed(s, run)], [["work-open"], [["one", null, null]]]);
    await blocked(s, claim, A);
    const owners = [["one", "worker-blocked", "answered"]];
    assert.deepEqual(listed(s, run), owners, "the one that started settled nothing");
    // Two of the owner's messages with the client: it is the owner's until one of them has started.
    const both = [await queued(s, () => s.writes(WORKER)), await queued(s, () => s.writes(WORKER))];
    fate(s, both[1]!, "failed");
    assert.deepEqual([asked(s, run), listed(s, run)], [[], owners], "none has started");
    fate(s, both[0]!, "observed");
    assert.deepEqual([asked(s, run), listed(s, run)], [["work-open"], [["one", null, null]]]);
    // What started is an answer for good, whatever is written of its message afterwards.
    s.messenger.journal.setState(both[0]!, "failed");
    assert.deepEqual([asked(s, run), listed(s, run)], [["work-open"], [["one", null, null]]]);
  }));

test("a wake-up that definitely failed told the leader nothing: it uses up none of what it is told", () =>
  within(async (s) => {
    const { run, claim } = await held(s, false);
    for (const [i, words] of [A, B].entries()) {
      await blocked(s, claim, words);
      await s.tick();
      const wake = s.teamWakes.list().find((w) => w.recipient === LEAD && w.state === "sent" && w.causes.some((c) => c.reason === "task-blocked"));
      assert.ok(wake, `the wake-up for blocker ${i + 1}`);
      s.messenger.journal.setState(wake.messageId!, "failed");
      await s.teamWakes.tick();
      assert.equal(told(s)[i]![1], "waiting");
      mock.timers.tick(40 * 60_000);
    }
    await blocked(s, claim, C);
    assert.deepEqual([listed(s, run), told(s).at(-1)![1]], [[["one", null, null]], "waiting"]);
    // And an answer to what it was never told of settles nothing.
    await s.say(LEAD, WORKER);
    await blocked(s, claim, C);
    assert.deepEqual(listed(s, run), [["one", null, null]]);
  }));

test("a wake-up that is with the leader's client and not started has told nobody: what comes back after the leader's answer isn't the owner's, whatever becomes of the wake-up", () =>
  within(async (s) => {
    const { run, claim } = await held(s, false);
    await blocked(s, claim, A);
    await s.tick();
    assert.deepEqual([sent(s, LEAD).at(-1), s.messenger.journal.get(lastTo(s, LEAD))?.state], [["task-blocked"], "queued"]);
    await s.say(LEAD, WORKER);
    assert.deepEqual(asked(s, run), ["work-open"]);
    await blocked(s, claim, A);
    assert.deepEqual([listed(s, run), s.db.prepare("SELECT count(*) AS n FROM team_blockers_tellings").get()!.n], [[["one", null, null]], 0]);
  }));

for (const [how, tell] of [
  [
    "a wake-up its client started on, whether or not it read its tasks then",
    async (s: Setup) => {
      await s.tick();
      // The client has started on it, and no pass has asked: the worker's next report does.
      s.starts(lastTo(s, LEAD));
    },
  ],
  ["its own read, before any wake-up went", (s: Setup) => s.read(LEAD)],
] as const)
  test(`the leader is told of a blocker by ${how}: what comes back after its answer is the owner's`, () =>
    within(async (s) => {
      const { run, claim } = await held(s, false);
      await blocked(s, claim, A);
      await tell(s);
      await s.say(LEAD, WORKER);
      assert.deepEqual(asked(s, run), ["work-open"]);
      await blocked(s, claim, A);
      assert.deepEqual(listed(s, run), [["one", "worker-blocked", "answered"]]);
    }));

test("a proposal the owner declines is the owner's answer: the leader is told of the next blocker", () =>
  within(async (s) => {
    const { run, ids, claim } = await held(s, false);
    await blocked(s, claim, A);
    await s.quiet();
    await s.say(LEAD, WORKER);
    await blocked(s, claim, A);
    assert.deepEqual(listed(s, run), [["one", "worker-blocked", "answered"]]);
    const proposal = await s.complete(ids.one!, claim);
    await blocked(s, claim, A);
    s.workClaims.decideProposal(proposal, false);
    assert.deepEqual([asked(s, run), listed(s, run)], [["work-open"], [["one", null, null]]]);
    await blocked(s, claim, B);
    assert.deepEqual([listed(s, run), told(s).at(-1)![1]], [[["one", null, null]], "waiting"]);
  }));

test("a leader that answers before it was told of a blocker is told of it when it comes back", () =>
  within(async (s) => {
    const { run, claim } = await held(s, false);
    await blocked(s, claim, A);
    await s.say(LEAD, WORKER);
    assert.deepEqual(asked(s, run), ["work-open"]);
    await blocked(s, claim, A);
    assert.deepEqual([asked(s, run), listed(s, run), told(s)], [[], [["one", null, null]], [[1, "waiting"]]]);
    await s.quiet();
    await s.say(LEAD, WORKER);
    await blocked(s, claim, A);
    assert.deepEqual(listed(s, run), [["one", "worker-blocked", "answered"]]);
  }));

// An answer is to what its session had reported when it was written. So where the worker says the same again before its
// client starts on the leader's message, the message answers neither report. It still begins a turn of the worker's, and
// that is all that comes of it by itself: the worker isn't woken for the task and the leader isn't told a second time.
for (const goesOn of [true, false])
  test(`a worker that says it is blocked on the same thing after its leader's message was written and before its client starts on it ${goesOn ? "goes on once it reads the message" : "and then says nothing is the owner's to see, until somebody answers what it said last"}`, () =>
    within(async (s) => {
      const { run, claim } = await held(s, false);
      await blocked(s, claim, A);
      await s.turn(LEAD, s.read);
      const id = await queued(s, () => s.say(LEAD, WORKER, "Go on without it."));
      await blocked(s, claim, A);
      await s.restart();
      assert.deepEqual([asked(s, run), listed(s, run), told(s).length], [[], [["one", "worker-blocked", "unanswered"]], 1]);
      s.starts(id);
      await s.turn(WORKER, async (session) => {
        await s.read(session);
        if (goesOn) await s.call(session, "report_progress", { claim, progress: "in_progress" });
      });
      assert.equal(s.messenger.journal.get(id)!.state, "observed");
      if (goesOn) return assert.deepEqual([asked(s, run), listed(s, run)], [["work-open"], [["one", null, null]]]);
      const ran = await s.play({});
      assert.deepEqual([ran, asked(s, run), listed(s, run), told(s).length], [[], [], [["one", "worker-blocked", "unanswered"]], 1]);
      await s.say(LEAD, WORKER, "Go on without it.");
      assert.deepEqual([asked(s, run), listed(s, run)], [["work-open"], [["one", null, null]]]);
    }));

test("a blocker that comes back though the task it named is done is something new: its leader is told of it again", () =>
  within(async (s) => {
    const { run, ids, claim } = await held(s, false, [task("one"), task("two", { agent: WORKER2 })]);
    const other = await s.accept(ids.two!, WORKER2);
    await blocked(s, claim, A, { blockedOn: ids.two! });
    await s.quiet();
    await s.confirm(await s.complete(ids.two!, other, WORKER2));
    assert.deepEqual(asked(s, run), ["work-open"]);
    await blocked(s, claim, A, { blockedOn: ids.two! });
    assert.deepEqual(
      told(s).map((c) => c[1]),
      ["seen", "waiting"],
    );
  }));

test("a task whose proposal is under review is on its way, whatever its worker says it waits for", () =>
  within(async (s) => {
    const { run, ids, claim } = await held(s, false, [task("one"), task("two", { agent: WORKER2 })]);
    const other = await s.accept(ids.two!, WORKER2);
    const proposal = await s.complete(ids.two!, other, WORKER2);
    await blocked(s, other, B, { blockedOn: ids.one! }, WORKER2);
    await blocked(s, claim, A, { blockedOn: ids.two! });
    assert.deepEqual(listed(s, run), [
      ["one", null, null],
      ["two", null, null],
    ]);
    await s.askForChanges(await s.take(proposal));
    assert.deepEqual(listed(s, run), [
      ["one", "worker-blocked", "circular"],
      ["two", "worker-blocked", "circular"],
    ]);
  }));

test("a verdict of a reviewer the owner replaced no longer counts: the task is on its way through the new review", () =>
  within(async (s) => {
    const { run, ids, claim } = await held(s, false, [task("one"), task("two", { agent: WORKER2 })]);
    const other = await s.accept(ids.two!, WORKER2);
    await s.askForChanges(await s.take(await s.complete(ids.two!, other, WORKER2)));
    await blocked(s, other, B, { blockedOn: ids.one! }, WORKER2);
    await blocked(s, claim, A, { blockedOn: ids.two! });
    const circle = [
      ["one", "worker-blocked", "circular"],
      ["two", "worker-blocked", "circular"],
    ];
    assert.deepEqual(listed(s, run), circle);
    s.teamRuns.setReviewer(ids.two!, REVIEWER2);
    assert.deepEqual(listed(s, run), [
      ["one", null, null],
      ["two", null, null],
    ]);
    s.workClaims.sweep();
    assert.deepEqual(
      told(s).map((c) => c[1]),
      ["waiting", "waiting"],
      "and the leader is told of both",
    );
  }));

test("a message of the leader's answers nothing that is the owner's because the tasks wait for each other", () =>
  within(async (s) => {
    const { run, ids, claim } = await held(s, false, [task("one"), task("two", { agent: WORKER2, dependencies: ["one"] })]);
    await blocked(s, claim, A, { blockedOn: ids.two! });
    const circle = [
      ["one", "worker-blocked", "circular"],
      ["two", "waits-in-circle", null],
    ];
    assert.deepEqual(listed(s, run), circle);
    const from = s.dispatched.length;
    await s.say(LEAD, WORKER);
    await s.tick();
    const after = s.dispatched.slice(from).filter((d) => d.to === WORKER).length;
    assert.deepEqual([listed(s, run), asked(s, run), after], [circle, [], 1], "its message, and no wake-up after it");
    await s.say("owner", WORKER);
    assert.deepEqual(asked(s, run), ["work-open"]);
  }));

test("a wake-up that failed after nobody had answered it for long told the leader nothing either", () =>
  within(async (s) => {
    const { run, claim } = await held(s, false);
    for (const [i, words] of [A, B].entries()) {
      await blocked(s, claim, words);
      await s.tick();
      const wake = () => s.teamWakes.list().find((w) => w.recipient === LEAD && w.causes.some((c) => c.reason === "task-blocked"))!;
      const { messageId } = wake();
      mock.timers.tick(31 * 60_000);
      await s.teamWakes.tick();
      assert.equal(wake().state, "unanswered");
      s.messenger.journal.setState(messageId!, "failed");
      assert.equal(told(s)[i]![1], "sent", "and no pass has looked at it since");
    }
    await blocked(s, claim, C);
    assert.deepEqual([listed(s, run), told(s).at(-1)![1]], [[["one", null, null]], "waiting"]);
  }));

test("owner receipt policy preserves Off and records only the uncharged handoff for an unblocked session in Ask", async () => {
  const s = await engine({ scope: "Payroll" });
  try {
    const rows = () => {
      const tables = s.db.prepare("SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all() as Array<{
        name: string;
      }>;
      return new Map(tables.map(({ name }) => [name, JSON.stringify(s.db.prepare(`SELECT * FROM "${name}"`).all())]));
    };
    const writes = () => Number((s.db.prepare("SELECT total_changes() AS n").get() as { n: number }).n);
    /** The tables a reply changed, and how many rows it wrote. */
    const reply = async () => {
      const [before, from] = [rows(), writes()];
      await s.say("owner", WORKER);
      const after = rows();
      return [[...after.keys()].filter((name) => after.get(name) !== before.get(name)), writes() - from] as const;
    };
    const { replying } = s.integrations;
    assert.ok(replying);
    for (const team of ["ask", "off"] as const) {
      s.workClaims.setSettings(s.project, { team });
      s.integrations.replying = undefined;
      const without = await reply();
      s.integrations.replying = replying;
      const actual = await reply();
      if (team === "off") {
        assert.deepEqual(actual, without, "Team Off");
      } else {
        assert.deepEqual(
          actual,
          [[...without[0], "team_prompt_handoffs", "owner_reply_receipts"].sort(), without[1] + 3],
          "reserve, attach the receipt and follow delivery",
        );
        assert.deepEqual(
          s.db
            .prepare("SELECT project,session,run,started,uncertain,typeof(receipt) AS receipt FROM team_active_handoffs")
            .all()
            .map((row) => ({ ...row })),
          [{ project: s.project, session: WORKER, run: null, started: 1, uncertain: 1, receipt: "text" }],
        );
        assert.deepEqual(s.db.prepare("SELECT * FROM team_turns").all(), []);
      }
    }
    // Another folder took the project's place, which any claims transaction would answer by ending the scoped role.
    renameSync(s.folder, `${s.folder}-before`);
    mkdirSync(s.folder);
    s.integrations.replying = undefined;
    const without = await reply();
    s.integrations.replying = replying;
    assert.deepEqual(await reply(), without);
    assert.deepEqual(
      s.db
        .prepare("SELECT state FROM work_designations WHERE id = ?")
        .all(s.leader)
        .map((d) => ({ ...d })),
      [{ state: "live" }],
    );
  } finally {
    await s.close();
  }
});

test("what is recorded of a blocker keeps to its task and its words, and nothing takes it away", () =>
  within(async (s) => {
    const { run, ids, claim } = await held(s, false);
    await blocked(s, claim, A);
    await s.say("owner", WORKER);
    for (const [sql, refusal] of [
      ["DELETE FROM team_blockers", /is kept/],
      ["DELETE FROM team_blockers_facts", /is kept/],
      ["UPDATE team_blockers_facts SET kind = 'told', how = NULL", /never changes/],
      ["UPDATE team_blockers SET said = 'another'", /the same words/],
      ["UPDATE team_blockers SET task = 'another'", /the same task/],
      [
        `INSERT INTO team_blockers(run, task, revision, said, state, subject, claim, session, note, seq, at, first_seq)
         VALUES ('${run}', '${ids.one}', 1, 'x', 'current', 'x', 'x', 'x', 1, 1, 1, 1)`,
        /UNIQUE/,
      ],
      [
        `INSERT INTO team_blockers(run, task, revision, said, state, subject, claim, session, note, seq, at, first_seq)
         VALUES ('${run}', 'another', 1, 'x', 'current', 'x', 'x', 'x', 1, 1, 1, 1)`,
        /the Team rules hold for/,
      ],
    ] as const)
      assert.throws(() => s.db.exec(sql), refusal);
  }));

test("a report of blocked after blocked is no progress on anything else the session has", () =>
  within(async (s) => {
    const { run, ids } = await s.planned([task("one"), task("two")]);
    let first = "";
    const ran = await s.play({
      // It takes both, and from then on only says of the first what it said before, in whatever way.
      async [WORKER](session) {
        await s.read(session);
        if (!first) {
          first = await s.accept(ids.one!);
          await s.accept(ids.two!);
        }
        await blocked(s, first);
        await s.call(session, "report_progress", { claim: first, progress: "in_progress", note: "Looked again." });
        await blocked(s, first);
      },
    });
    assert.equal(turnsOf(ran, WORKER), 2, "the turn that took them, the one that asks for the second, and none after what said nothing new");
    assert.deepEqual(listed(s, run)[1], ["two", "stalled", "work-open"]);
  }));

test("only the first two blockers of a task are progress on anything else the session has, however many it thinks of", () =>
  within(async (s) => {
    const { run, ids } = await s.planned([task("one"), task("two")]);
    let first = "";
    let turn = 0;
    const ran = await s.play({
      async [WORKER](session) {
        await s.read(session);
        if (!first) {
          first = await s.accept(ids.one!);
          await s.accept(ids.two!);
        }
        await blocked(s, first, [A, B, C, D, E][turn++]);
      },
    });
    assert.equal(turnsOf(ran, WORKER), 3);
    assert.deepEqual(listed(s, run)[1], ["two", "stalled", "work-open"]);
  }));

// ---- generated runs ----

/**
 * The rules of docs/team.md, "A blocked worker", said a second time and in the simplest way: one entry for each task at
 * the revision it was reported at, kept by the test from what it did itself and from what really reached the leader.
 */
interface Fact {
  what: "told" | "answer" | "owner's";
  /** The message, reply or wake-up it is, which can still fail: then this is as if it had never been, and nothing else. */
  id: string;
  stands: boolean;
  key?: string;
  report?: number;
  owner?: boolean;
}
interface Entry {
  facts: Fact[];
  /** From which fact on a blocker counts as new: the task it named was done then. */
  anew: Map<string, number>;
}
interface Waits {
  key: string;
  entry: Entry;
  revision: number;
  on: string | null;
  /** Which of all the reports it was made by last. */
  report: number;
  doneBefore: boolean;
}
/** The owner's last answer that stands: what was the owner's before it no longer is, and the leader is told again. */
const ownerAt = (e: Entry) => e.facts.findLastIndex((f) => f.what === "answer" && f.owner && f.stands);
const isOwners = (e: Entry) => e.facts.some((f, i) => f.what === "owner's" && i > ownerAt(e));
/**
 * What the leader was told of that was reported after the report the owner answered last. By the reports, never by
 * which of a telling and an answer was heard of first: the model hears of them in an order of its own (`arrivals`).
 */
const toldSince = (e: Entry) => {
  const answered = Math.max(0, ...e.facts.filter((f) => f.what === "answer" && f.owner && f.stands).map((f) => f.report ?? 0));
  return new Set(e.facts.filter((f) => f.what === "told" && f.stands && (f.report ?? 0) > answered).map((f) => f.key));
};
/** Whether an answer didn't settle it if it comes back: the owner's, or a leader's that was told of that report or one before. */
const settled = (e: Entry, key: string) => {
  const mine = e.facts.slice(e.anew.get(key) ?? 0).filter((f) => f.key === key && f.stands);
  return mine.some((f) => f.what === "answer" && (f.owner || mine.some((t) => t.what === "told" && (t.report ?? 0) <= (f.report ?? 0))));
};

test("in generated histories every open blocker is on its way to the leader, waits for the leader's answer, or is on the owner's list", async () => {
  const seen = new Map<string, number>();
  const saw = (what: string) => seen.set(what, (seen.get(what) ?? 0) + 1);
  const words = [A, B, C, D];
  for (let seed = 1; seed <= RUNS; seed++) {
    const { next, pick } = seeded(seed + 1000);
    const s = await engine();
    const acted: string[] = [];
    try {
      const plan = [task("one"), task("two", { agent: WORKER2 }), task("three", { agent: REVIEWER2 }), task("last", { agent: OTHER, dependencies: ["one"] })];
      const { run, ids } = await s.planned(plan);
      await s.quiet();
      const holders: Record<string, string> = { one: WORKER, two: WORKER2, three: REVIEWER2 };
      const keys = Object.keys(holders);
      const claims: Record<string, string> = {};
      for (const key of keys) claims[key] = await s.accept(ids[key]!, holders[key]);
      await s.quiet();
      let leader: string = LEAD;
      const entries = new Map<string, Entry>();
      /** What each worker reported last, and what of that no answer stands for. */
      const current = new Map<string, Waits>();
      const open = {
        get(key: string): Waits | undefined {
          const w = current.get(key);
          return w?.entry.facts.some((f) => f.what === "answer" && f.stands && f.key === w.key && f.report === w.report) ? undefined : w;
        },
      };
      let reports = 0;
      /** When each blocker was really told to a session that led the run then, and when each session's last turn ended. */
      let told: Array<{ who: string; at: number; id: string }> = [];
      /** What was sent to a worker or the leader and can still fail. */
      const fates: string[] = [];
      const over = new Map<string, number>();
      const revisionOf = (key: string) => s.workingState.task(ids[key]!)!.revision;
      const approved = (key: string) => s.workClaims.runTasks(run).find((t) => t.key === key)!.approvedRevision;
      const done = (key: string) => s.workingState.task(ids[key]!)!.status === "done";
      const tell = (key: string, w: Waits, id: string) => {
        w.entry.facts.push({ what: "told", id, stands: true, key: w.key, report: w.report });
        told.push({ who: `${leader} ${key} ${w.revision} ${w.key}`, at: Date.now(), id });
      };
      const fails = (id: string) => {
        for (const e of entries.values()) for (const f of e.facts) if (f.id === id) f.stands = false;
        told = told.filter((t) => t.id !== id);
      };
      // A wake-up that is handed over tells the leader of each open blocker it goes for.
      s.during.handoff = (session) => {
        const wake = s.teamWakes.list().find((w) => w.recipient === session && w.state === "sending");
        if (session !== leader || !wake) return;
        for (const c of wake.causes) {
          const key = keys.find((k) => ids[k] === c.task);
          const w = key && open.get(key);
          if (c.reason !== "task-blocked") continue;
          assert.ok(w, `seed ${seed}: the leader is woken for a blocker nobody waits on: ${acted.join(", ")}`);
          assert.ok(!isOwners(w.entry), `seed ${seed}: the leader is woken for what is the owner's: ${acted.join(", ")}`);
          // It tells the leader once the leader's client starts on it, of what its worker reports last then.
          if (wake.messageId) going.push({ message: wake.messageId, wake: wake.id, key, name: w.key, entry: w.entry });
        }
      };
      /** Wake-ups for a blocker that were handed to the leader's client and haven't been started on. */
      const going: Array<{ message: string; wake: string; key: string; name: string; entry: Entry }> = [];
      const starts = () => {
        for (const g of going.splice(0)) {
          const state = s.messenger.journal.get(g.message)?.state;
          if (state === "queued" || state === "uncertain" || state === "accepted") going.push(g);
          const w = current.get(g.key);
          if (state !== "observed" || !w || w.entry !== g.entry || w.key !== g.name) continue;
          tell(g.key, w, g.wake);
          saw("the leader is told");
        }
      };
      const reads = async () => {
        const { tasks } = await s.read(leader);
        for (const t of tasks) {
          const key = keys.find((k) => ids[k] === t.id);
          const w = key && open.get(key);
          if (!w || t.overseen?.progress !== "blocked") continue;
          assert.equal(JSON.stringify([t.overseen.agentReported.blocker.toLowerCase(), t.overseen.blockedOn ?? null]), w.key);
          // Only what it is still to be told of can be told by a read: not what is the owner's.
          if (!isOwners(w.entry) && approved(key) === w.revision && !circular(key, w)) tell(key, w, "read");
        }
      };
      /** Whether the task its worker waits for waits, through others, for this one. */
      const circular = (key: string, w = open.get(key)): boolean => {
        const passed = new Set<string>();
        const from = [w?.on ?? null];
        for (let at = from.pop(); at !== undefined; at = from.pop()) {
          if (at === null || passed.has(at) || done(at)) continue;
          if (at === key) return true;
          passed.add(at);
          from.push(...(plan.find((t) => t.key === at)!.dependencies ?? []), open.get(at)?.on ?? null);
        }
        return false;
      };
      /** A message to a task's holder, by one of the routes there are. Null when it didn't go: a session may write to another only so often. */
      const says = async (from: string, key: string): Promise<string | null> => {
        if (from === "owner" && next() < 0.6) return (await s.say("owner", holders[key]!)).id!;
        // A message is with its recipient's client first. When that starts on it, or refuses it, is its fate.
        s.during.queued = true;
        if (from === "owner") await s.writes(holders[key]!);
        else await s.say(from, holders[key]!).catch(() => {});
        s.during.queued = false;
        const last = s.db
          .prepare("SELECT id, state, created_at FROM agent_messages WHERE from_principal NOT LIKE '%system%' ORDER BY rowid DESC LIMIT 1")
          .get() as { id: string; state: string; created_at: number } | undefined;
        return last?.created_at === Date.now() && last.state === "queued" ? last.id : null;
      };
      /** Messages with their recipients' clients: none is an answer until its client started on it. */
      const pending = new Map<string, { key: string; owner: boolean; leaders: boolean; reports: number }>();
      /**
       * Its client started on it. It answers what its worker reported last before it was written: the owner's
       * whatever that is, a leader's if its sender led the run and the blocker was the leader's to answer when it
       * was written. Who leads now, and whose the blocker is now, makes no difference.
       */
      const arrive = (id: string) => {
        const p = pending.get(id);
        if (!p) return;
        pending.delete(id);
        const w = current.get(p.key);
        if (w && w.report <= p.reports && (p.owner || p.leaders))
          w.entry.facts.push({ what: "answer", id, stands: true, owner: p.owner, key: w.key, report: w.report });
      };
      /** What the journal has heard since: a turn of the recipient took the message, and a pass or its own report asked. */
      const arrivals = () => {
        // The engine hears of the leader's wake-ups and of the answers in an order of its own. The model takes either
        // order, by the history's own dice: whose a blocker is must not depend on it.
        const answered = () => {
          for (const id of [...pending.keys()]) if (s.messenger.journal.get(id)?.state === "observed") arrive(id);
        };
        const order = next() < 0.5 ? [starts, answered] : [answered, starts];
        saw(order[0] === starts ? "tellings heard first" : "answers heard first");
        for (const hear of order) hear();
      };
      const answers = (key: string, id: string | null, owner: boolean) => {
        if (id === null) return;
        if (!s.replied.has(id)) {
          fates.push(id);
          const w = current.get(key);
          pending.set(id, { key, owner, leaders: !owner && w !== undefined && !isOwners(w.entry) && !circular(key, w), reports });
          return;
        }
        // A reply from the app that its client started on at once: it has its fate.
        const w = current.get(key);
        if (w) w.entry.facts.push({ what: "answer", id, stands: true, owner, key: w.key, report: w.report });
      };

      for (let step = 0; step < 24 && s.teamRuns.run(run)!.state !== "ended"; step++) {
        const key = pick(keys);
        const acts: Record<string, () => unknown> = {
          report: async () => {
            if (done(key)) return;
            const on = next() < 0.45 ? pick([...keys, "last"].filter((k) => k !== key)) : null;
            const text = pick(words);
            await blocked(s, claims[key]!, pick([text, text.toUpperCase()]), on ? { blockedOn: ids[on]! } : {}, holders[key]);
            // The report first hears what became of the messages on their way to its session.
            arrivals();
            const revision = revisionOf(key);
            const id = `${key}@${revision}`;
            const entry: Entry = entries.get(id) ?? { facts: [], anew: new Map() };
            entries.set(id, entry);
            const name = JSON.stringify([text.toLowerCase(), on ? ids[on] : null]);
            const w = open.get(key);
            const back = settled(entry, name) && !(w?.entry === entry && w.key === name);
            const heard = toldSince(entry);
            if (!isOwners(entry) && (back || (!heard.has(name) && heard.size >= 2))) entry.facts.push({ what: "owner's", id: "", stands: true });
            current.set(key, { key: name, entry, revision, on, report: ++reports, doneBefore: on !== null && done(on) });
          },
          "go on": async () => {
            if (done(key)) return;
            await s.call(holders[key]!, "report_progress", { claim: claims[key]!, progress: "in_progress" });
            arrivals();
            current.delete(key);
          },
          note: () => !done(key) && s.call(holders[key]!, "report_progress", { claim: claims[key]!, note: `Step ${step}.` }),
          "refused report": () => !done(key) && s.ask(holders[key]!, "report_progress", { claim: claims[key]!, progress: "blocked" }),
          "the leader reads": async () => {
            await s.turn(leader, reads);
            over.set(leader, Date.now());
          },
          "the leader answers": async () => {
            answers(key, await says(leader, key), false);
          },
          "the owner answers": async () => {
            answers(key, await says("owner", key), true);
          },
          "a fate is known": () => {
            const id = fates.splice(Math.floor(next() * fates.length), 1)[0];
            if (id === undefined) return;
            const journal = s.messenger.journal.get(id)?.state;
            if (journal !== undefined && journal !== "queued" && journal !== "uncertain") return;
            const failed = next() < 0.6;
            fate(s, id, failed ? "failed" : "observed");
            if (failed) pending.delete(id);
            else arrive(id);
            saw(failed ? "an answer that failed" : "an answer that arrived");
          },
          "a wake-up failed": async () => {
            const wake = s.teamWakes
              .list()
              .find(
                (w) =>
                  w.recipient === leader &&
                  ["sent", "answered", "unanswered"].includes(w.state) &&
                  w.messageId &&
                  s.messenger.journal.get(w.messageId!)?.state === "queued",
              );
            if (!wake) return;
            s.messenger.journal.setState(wake.messageId!, "failed");
            fails(wake.id);
            await s.teamWakes.tick();
            saw("a wake-up that failed");
          },
          "another leader": async () => {
            leader = leader === LEAD ? REVIEWER : LEAD;
            await leads(s, run, leader);
          },
          "the owner edits": () => !done(key) && revise(s, ids[key]!, `Do it in ${step} steps.`, next() < 0.6),
          "the owner approves": () => s.teamRuns.approveTask(ids[key]!, revisionOf(key)),
          "it is done": () => {
            if (key === "one" || done(key) || next() < 0.5) return;
            const { schema: _s, revision, createdAt: _c, updatedAt: _u, ...input } = s.workingState.task(ids[key]!)!;
            s.workingState.update({ ...input, status: "done", evidence: [{ label: "seen", ref: "by the owner" }] }, revision);
            current.delete(key);
          },
          "a minute goes by": () => {},
        };
        const name = pick([
          ...Object.keys(acts),
          "report",
          "report",
          "report",
          "report",
          "the leader reads",
          "the leader answers",
          "the owner answers",
          "a fate is known",
          "a fate is known",
          "a wake-up failed",
          "a wake-up failed",
          "a wake-up failed",
          "a minute goes by",
        ]);
        acted.push(`${name} ${key}`);
        await acts[name]!();
        await s.workClaims.teamSettled();
        arrivals();
        // An approved revision ends what was reported at an earlier one.
        for (const k of keys) {
          const w = open.get(k);
          if (!w) continue;
          if (approved(k) === revisionOf(k) && w.revision !== approved(k)) current.delete(k);
          else if (w.on !== null && done(w.on) && !w.doneBefore) {
            // What it waited for is there. If the same comes back, it is told as something new.
            w.entry.anew.set(w.key, w.entry.facts.length);
            current.delete(k);
          }
        }
        const long = next() < 0.5;
        if (long) {
          s.pass(61_000);
          await s.timers();
          // Most deliveries to the leader get their turn, which reads or doesn't.
          for (const to of new Set(s.waiting.map((w) => w.to))) {
            if (next() < 0.2) continue;
            await s.turn(to, async () => {
              if (to === leader && next() < 0.8) await reads();
              else if (to !== leader) await s.read(to);
            });
            over.set(to, Date.now());
          }
          await s.timers();
          arrivals();
        } else {
          s.workClaims.sweep();
          await s.workClaims.teamSettled();
        }
        if (s.teamRuns.run(run)!.state === "ended") break;

        const at = `seed ${seed}: ${acted.join(", ")}`;
        const tasks = s.workClaims.runTasks(run);
        const owed = s.workClaims.owes(run);
        for (const key of keys) {
          const t = tasks.find((v) => v.key === key)!;
          if (t.revision !== t.approvedRevision || done(key)) continue;
          const w = open.get(key);
          const mine = owed.filter((o) => o.task === t.task && o.session === holders[key]);
          if (!w) {
            assert.equal(t.listed?.reason === "worker-blocked", false, `${at}: ${key} is listed as blocked, and isn't`);
            assert.equal(mine.length, 1, `${at}: nobody asks ${key}'s worker to go on`);
            continue;
          }
          assert.deepEqual(mine, [], `${at}: ${key}'s worker waits for somebody else`);
          const last = t.listed?.reason === "worker-blocked" ? t.listed.last : null;
          const coming = s.db
            .prepare(
              `SELECT 1 FROM team_blockers_waiting b JOIN team_wake_causes c ON c.subject = b.subject AND c.reason = 'task-blocked' LEFT JOIN team_wakes w ON w.id = c.wake
                WHERE b.task = ? AND (c.state = 'waiting' OR (c.state = 'sent' AND w.state IN ('sending', 'sent', 'uncertain')))`,
            )
            .get(t.task);
          const when = told.findLast((t) => t.who === `${leader} ${key} ${w.revision} ${w.key}`)?.at;
          const where = `${at}: ${key} waits on ${w.key}`;
          if (circular(key)) {
            assert.equal(last, "circular", `${where}, which waits for it`);
            saw("circular");
          } else if (isOwners(w.entry)) {
            assert.equal(last, "answered", `${where}: that is the owner's`);
            saw("the owner's");
          } else {
            assert.ok(last === null || last === "unanswered", `${where}: it isn't the owner's yet (${last})`);
            assert.ok(coming || when !== undefined || last, `${where}: the leader never heard of it, and nobody will`);
            // Told, and its turns are over: only a task that goes on by itself is waited for.
            const waited = w.on !== null && !done(w.on);
            if (!coming && (over.get(leader) ?? 0) >= (when ?? 0) && !waited) assert.equal(last, "unanswered", `${where}: nobody will act on it`);
            saw(coming ? "due to the leader" : last ? "unanswered" : "told, and waiting");
          }
        }
        // A task that depends on one that waits for it is shown as well.
        const waits = tasks.find((t) => t.key === "last")!;
        const one = open.get("one");
        const around = !!one && approved("one") === revisionOf("one") && circular("one") && reaches(open, "one", "last");
        if (revisionOf("one") === approved("one")) assert.equal(waits.listed?.reason === "waits-in-circle", around, `${at}: the task that depends on it`);
        if (around) saw("a dependency in the circle");
      }
    } finally {
      await s.close();
    }
  }
  if (process.env.TEAM_HISTORIES) console.log(Object.fromEntries([...seen].sort()));
  if (RUNS >= 12)
    for (const kind of [
      "circular",
      "the owner's",
      "due to the leader",
      "unanswered",
      "told, and waiting",
      "the leader is told",
      "a dependency in the circle",
      "an answer that failed",
      "an answer that arrived",
      "a wake-up that failed",
    ])
      assert.ok(seen.has(kind), `the histories reach: ${kind} (${[...seen.keys()].join("; ")})`);
});
/** Whether a task waits, by what the workers named, for another. */
function reaches(open: { get(key: string): Waits | undefined }, from: string, to: string): boolean {
  const passed = new Set<string>();
  for (let at = open.get(from)?.on ?? null; at !== null && !passed.has(at); at = open.get(at)?.on ?? null) {
    if (at === to) return true;
    passed.add(at);
  }
  return false;
}

function seeded(seed: number) {
  let x = seed * 2654435761 + 1;
  const next = () => {
    x = (Math.imul(x ^ (x >>> 15), 2246822519) + 0x6d2b79f5) | 0;
    return ((x ^ (x >>> 13)) >>> 0) / 4294967296;
  };
  return { next, pick: <T>(list: readonly T[]): T => list[Math.floor(next() * list.length)]! };
}
/** How many generated runs one run of this test makes. More are made by hand. */
const RUNS = Number(process.env.TEAM_HISTORIES ?? 12);
/**
 * The most turns such a run may use, whatever its limit: the task taken, proposed and sent back (at most 5), then for
 * each of two blockers its leader's turn, the turn its answer begins and the worker's own wake-ups, and the leader's
 * turns for what stalled.
 */
const MOST = 16;

test("in generated runs, with any mix of blocked reports and answers that change nothing, a run uses a small number of turns, whatever its limit", async () => {
  const used: number[] = [];
  for (let seed = 1; seed <= RUNS; seed++) {
    const { next, pick } = seeded(seed);
    const s = await engine();
    try {
      const run = s.start();
      s.teamRuns.setLimit(run, 100);
      await s.propose(run, [task("one")]);
      s.decide(run, "approve");
      await s.workClaims.teamSettled();
      const id = s.idsOf(run).one!;
      const early = next() < 0.5;
      const did: string[] = [];
      const words = [KEY, KEY.toUpperCase(), "The test server is down.", "No access.", `Another reason ${seed}.`];
      /** One turn of the worker: it never gets anywhere, and says so in any number of ways. */
      const worker: Turn = async (session) => {
        await s.read(session);
        const claim = s.workClaims.runTasks(run)[0]!.claim;
        const live = claim?.state === "active" ? claim.id : s.offerOf(id) ? await s.accept(id) : null;
        if (!live) return;
        if (!early && !s.workClaims.runTasks(run)[0]!.proposal) return void (await s.complete(id, live));
        for (let i = 1 + Math.floor(next() * 4); i > 0; i--) {
          const kind = pick(["blocked", "blocked", "blocked", "note", "in_progress", "refused", "again"]);
          did.push(kind);
          if (kind === "note") await s.ask(session, "report_progress", { claim: live, note: `Looked ${did.length}.` });
          else if (kind === "in_progress") await s.ask(session, "report_progress", { claim: live, progress: "in_progress" });
          else if (kind === "refused") await s.ask(session, "report_progress", { claim: live, progress: "blocked" });
          else await s.ask(session, "report_progress", { claim: live, progress: "blocked", blocker: kind === "again" ? KEY : pick(words) });
        }
        // It ends each turn blocked, or as if it went on.
        if (next() < 0.8) await s.ask(session, "report_progress", { claim: live, progress: "blocked", blocker: pick(words) });
        else
          await s
            .ask(session, "report_progress", { claim: live, progress: "blocked", blocker: KEY })
            .then(() => s.ask(session, "report_progress", { claim: live, progress: "in_progress" }));
      };
      const leader: Turn = async (session) => {
        await s.read(session);
        for (let i = Math.floor(next() * 3); i > 0; i--) {
          did.push("answer");
          await s.say(session, WORKER, pick(["Go on.", "Try again.", "Do it without."])).catch(() => {});
        }
      };
      const reviewer: Turn = async (session) => {
        const { tasks } = await s.read(session);
        const open = tasks.find((t: any) => t.review && !t.review.myVerdict);
        if (open) await s.askForChanges(open.review.mine?.id ?? (await s.take(open.review.proposal.id)));
      };
      await s.play({ [WORKER]: worker, [LEAD]: leader, [REVIEWER]: reviewer }, 101);
      const { turnsUsed } = s.teamRuns.run(run)!;
      used.push(turnsUsed);
      assert.ok(turnsUsed <= MOST, `seed ${seed}: ${turnsUsed} turns: ${did.join(", ")}`);
      const [t] = s.workClaims.runTasks(run);
      assert.ok(t!.listed, `seed ${seed}: nothing goes on, and the owner isn't shown it: ${did.join(", ")}`);
    } finally {
      await s.close();
    }
  }
  if (process.env.TEAM_HISTORIES) console.log(used.sort((a, b) => a - b).join(" "));
});

// ---- what goes beside an answer, and what nobody was told of ----

const went = (s: Setup, session: string) => s.dispatched.filter((d) => d.to === session && d.text.includes("Agent Connector team wake-up")).length;

// docs/team.md, "A blocked worker": "A message starts a turn of its own, so the wake-up that follows one goes a minute
// later at the earliest, and only if the work is still to be done."
for (const first of ["the verdict", "the blocked report"] as const)
  test(`a leader's answer to a blocked worker is followed by a wake-up a minute later at the earliest: ${first} came first`, () =>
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

// The same sentence. A reply that waits until its recipient's turn is over starts a turn only when it is handed over.
// Until then the blocker isn't answered, and it is nobody's to act on either: the answer comes by itself.
for (const told of [false, true])
  test(`a leader's reply that waits for the worker's turn to end is followed by a wake-up a minute after it was handed over${told ? ", and the owner isn't shown the blocker meanwhile" : ", and the leader isn't told of the blocker meanwhile"}`, () =>
    within(async (s) => {
      (s.integrations.get("test")!.tools as string[]).push("get_replies");
      const { run, ids } = await s.planned([task("one")]);
      await s.quiet();
      await s.begin(WORKER);
      const claim = await s.accept(ids.one!);
      s.projects.approvePair(WORKER, LEAD);
      const asked: any = await s.call(WORKER, "send_message", { to: LEAD, text: "Which key?", reply_delivery: "pull" });
      await s.call(WORKER, "report_progress", { claim, progress: "blocked", blocker: KEY });
      // The worker is in its turn, so its leader is woken only in another folder.
      mkdirSync(join(s.folder, "lead"), { recursive: true });
      await s.moves(LEAD, join(s.folder, "lead"));
      if (told) {
        s.pass(61_000);
        await s.timers();
        assert.deepEqual(sent(s, LEAD).at(-1), ["task-blocked"]);
      }
      const heard = went(s, LEAD);
      const cause = () => JSON.stringify(s.db.prepare("SELECT * FROM team_wake_causes WHERE reason = 'task-blocked'").all());
      await s.turn(LEAD, async (session) => {
        s.messenger.follow();
        const reply = await s.call(session, "send_message", { to: WORKER, text: "Go on without it.", reply_to: asked.id });
        assert.equal(reply.state, "retrievable", JSON.stringify(reply));
      });
      // The worker is still in its turn for two minutes more.
      let rests = "";
      for (let i = 0; i < 8; i++) {
        s.pass(15_000);
        await s.timers();
        await s.messenger.followPulls();
        assert.deepEqual([listed(s, run)[0]![1], went(s, LEAD) - heard], [null, 0]);
        // Nor is it raised and dropped again, pass after pass.
        if (i === 0) rests = cause();
        assert.equal(cause(), rests);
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

// docs/team.md, "Causes": `task-blocked` is raised when "a holder reports a blocker the leader hasn't been told of",
// and "A blocked worker": only a wake-up that arrived, or a read that shows it, told the leader.
test("a blocker that went with a wake-up nobody can tell of, dismissed while the worker went on, is told when it comes back", () =>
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
    assert.equal(s.db.prepare("SELECT count(*) AS n FROM team_blockers_tellings").get()!.n, 0, "nobody told the leader so far");
    const before = went(s, LEAD);
    for (let i = 0; i < 5; i++) {
      s.pass(61_000);
      await s.timers();
    }
    assert.equal(went(s, LEAD) - before, 1, `listed as ${JSON.stringify(s.workClaims.runTasks(run)[0]!.listed)}; ${JSON.stringify(s.causes("task-blocked"))}`);
  }));
