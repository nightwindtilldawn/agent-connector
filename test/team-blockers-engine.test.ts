// A worker that says it is blocked waits for somebody else (docs/adr/0007-team-coordination-loop.md, "A blocked worker
// waits for somebody else"; src/team-blockers.ts), on the engine as it is composed: nobody asks it for anything until
// somebody acted, its leader is told of a blocker once, and what an answer didn't settle is the owner's. Then
// generated runs, in which blocked reports and answers that change nothing use a small number of turns.
import assert from "node:assert/strict";
import { mock, test } from "node:test";
import { WorkspaceSnapshots } from "../src/workspace-snapshots.ts";
import { engine, LEAD, REVIEWER, type Setup, task, TEAM_LEADER, type Turn, WORKER, WORKER2 } from "./team-engine.ts";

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
          s.workClaims.decideProposal(proposal, true);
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
    s.workClaims.decideProposal(await s.complete(ids.two!, await s.accept(ids.two!, WORKER2), WORKER2), true);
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
    // The other one waits as well: for this one, so neither is on its way. Or for something else, which is its own to be shown for.
    await blocked(s, other, "It needs what one makes.", { blockedOn: ids.one! }, WORKER2);
    await s.play({});
    assert.deepEqual(listed(s, run), [
      ["one", "worker-blocked", "unanswered"],
      ["two", "worker-blocked", "unanswered"],
    ]);
    await blocked(s, other, KEY, {}, WORKER2);
    await s.play({});
    assert.deepEqual(listed(s, run), [
      ["one", null, null],
      ["two", "worker-blocked", "unanswered"],
    ]);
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

// ---- generated runs ----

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
