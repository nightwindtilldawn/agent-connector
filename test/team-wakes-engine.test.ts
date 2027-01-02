// Team, milestone 6, on the engine's own wiring (src/compose.ts). The rules a wake-up follows are in
// test/team-wakes.test.ts; here it is that each reason is joined to the thing that really happens. For every reason:
// the real event raises it, once, for the session it concerns; it is sent; the recipient's own list_tasks settles it
// when that answer shows it; and it is dropped when it no longer stands. Sessions are a test agent's: none is started.
import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { WAKE_REASONS, WORK_WAKE_REASONS, type WorkWakeReason } from "../src/api-types.ts";
import { LEADER_REASONS, wakeText } from "../src/team-wakes.ts";
import type { TurnEvidence } from "../src/turn-records.ts";
import { teamShows } from "../src/team-work.ts";
import { engine, LEAD, OTHER, REVIEWER, REVIEWER2, type Setup, task, WORKER, WORKER2 } from "./team-engine.ts";

interface Scenario {
  what: string;
  /** The session that is woken. */
  to: string;
  /** Up to the moment before the event. What it returns is given to the rest. */
  before(s: Setup): Promise<Record<string, string>>;
  /** The event itself, and the cause it must raise: the record's id and its task. */
  happens(s: Setup, c: Record<string, string>): Promise<{ subject: string; task: string | null }>;
  /** What makes it no longer stand, by an act that shows the recipient nothing. */
  undone(s: Setup, c: Record<string, string>): Promise<unknown>;
}

const one = async (s: Setup) => {
  const { run, ids } = await s.planned();
  return { run, one: ids.one, two: ids.two };
};
const held = async (s: Setup) => {
  const c = await one(s);
  return { ...c, claim: await s.accept(c.one) };
};
const proposed = async (s: Setup) => {
  const c = await held(s);
  return { ...c, proposal: await s.complete(c.one, c.claim) };
};

// Those between a run and the project's coordinator are in test/team-coordinator-wakes.test.ts.
const SCENARIOS: Record<WorkWakeReason, Scenario> = {
  "plan-requested": {
    what: "a run starts",
    to: LEAD,
    before: async () => ({}),
    async happens(s, c) {
      c.run = s.start();
      return { subject: c.run, task: null };
    },
    undone: (s, c) => s.propose(c.run),
  },
  "task-offered": {
    what: "the owner approves a plan and its first task is offered",
    to: WORKER,
    async before(s) {
      const run = s.start();
      await s.propose(run);
      return { run };
    },
    async happens(s, c) {
      s.decide(c.run, "approve");
      await s.workClaims.teamSettled();
      c.one = s.workClaims.runTasks(c.run)[0].task;
      return { subject: s.offerOf(c.one)!, task: c.one };
    },
    undone: async (s, c) => s.teamRuns.setAgent(c.one, null),
  },
  "review-ready": {
    what: "the worker proposes completion",
    to: REVIEWER,
    before: held,
    async happens(s, c) {
      c.proposal = await s.complete(c.one, c.claim);
      return { subject: c.proposal, task: c.one };
    },
    undone: async (s, c) => s.workClaims.decideProposal(c.proposal, false),
  },
  "changes-requested": {
    what: "the reviewer asks for changes",
    to: WORKER,
    async before(s) {
      const c = await proposed(s);
      return { ...c, review: await s.take(c.proposal) };
    },
    async happens(s, c) {
      await s.askForChanges(c.review);
      return { subject: c.review, task: c.one };
    },
    undone: (s, c) => s.complete(c.one, c.claim),
  },
  "work-open": {
    what: "the worker's turn ends with the task it accepted unfinished",
    to: WORKER,
    async before(s) {
      const c = await one(s);
      await s.begin(WORKER);
      return { ...c, claim: await s.accept(c.one) };
    },
    async happens(s, c) {
      await s.end(WORKER);
      return { subject: c.claim, task: c.one };
    },
    undone: (s, c) => s.complete(c.one, c.claim),
  },
  "task-blocked": {
    what: "the worker reports it is blocked",
    to: LEAD,
    before: held,
    async happens(s, c) {
      await s.call(WORKER, "report_progress", { claim: c.claim, progress: "blocked", blocker: "Waiting for a key." });
      return { subject: `${c.claim}:1`, task: c.one };
    },
    undone: (s, c) => s.call(WORKER, "report_progress", { claim: c.claim, progress: "in_progress" }),
  },
  "task-stalled": {
    what: "the worker gives the task back, and nobody is asked again",
    to: LEAD,
    before: held,
    async happens(s, c) {
      await s.call(WORKER, "release_task", { claim: c.claim, reason: "Not now." });
      const { seq } = s.db.prepare("SELECT seq FROM work_events WHERE action = 'team-held' AND task = ?").get(c.one) as { seq: number };
      return { subject: `held:${seq}`, task: c.one };
    },
    undone: (s, c) => s.workClaims.offerAgain(c.one, s.workClaims.runTasks(c.run).find((t) => t.task === c.one)?.listed?.id),
  },
  "task-done": {
    what: "a task is confirmed done and the run goes on",
    to: LEAD,
    before: proposed,
    async happens(s, c) {
      await s.confirm(c.proposal);
      return { subject: `${c.one}:${s.workingState.task(c.one)!.revision}`, task: c.one };
    },
    async undone(s, c) {
      const { schema: _s, revision, createdAt: _c, updatedAt: _u, ...done } = s.workingState.task(c.one)!;
      s.workingState.update({ ...done, status: "open" }, revision);
    },
  },
  "plan-decided": {
    what: "the owner declines a plan",
    to: LEAD,
    async before(s) {
      const run = s.start();
      await s.propose(run);
      return { run };
    },
    happens: async (s, c) => ({ subject: s.decide(c.run, "decline"), task: null }),
    undone: (s, c) => s.propose(c.run),
  },
};

for (const reason of WORK_WAKE_REASONS) {
  const { what, to, before, happens, undone } = SCENARIOS[reason];
  const recipient = LEADER_REASONS.includes(reason) ? null : to;
  /** The wake-ups that went to the recipient for this reason since `from`. */
  const went = (s: Setup, from: number) =>
    s.dispatched
      .slice(from)
      .filter((d) => d.to === to && s.teamWakes.list().some((w) => d.text.includes(wakeText(w.id)) && w.causes.some((c) => c.reason === reason)));

  test(`${reason}, when ${what}: one cause, for ${to}, sent once, and settled by that session's own read`, async () => {
    const s = await engine();
    try {
      const c = await before(s);
      await s.quiet();
      const [from, earlier] = [s.dispatched.length, s.causes(reason).length];
      const cause = { reason, ...(await happens(s, c)), recipient };
      const mine = () => s.causes(reason).slice(earlier);
      assert.deepEqual(mine(), [{ ...cause, state: "waiting" }]);
      s.workClaims.sweep();
      s.workClaims.sweep();
      await s.workClaims.teamSettled();
      assert.deepEqual(mine(), [{ ...cause, state: "waiting" }], "housekeeping raises nothing again");
      await s.tick();
      // The sessions share a folder, so one that was woken in this pass for something else has its turn first.
      if (!went(s, from).length) {
        for (const { to: other } of s.dispatched.slice(from)) await s.read(other);
        await s.tick();
      }
      assert.equal(went(s, from).length, 1);
      assert.deepEqual(mine(), [{ ...cause, state: "sent" }]);
      await s.read(OTHER);
      assert.deepEqual(mine(), [{ ...cause, state: "sent" }], "another session's read settles nothing");
      await s.read(to);
      assert.deepEqual(mine(), [{ ...cause, state: "seen" }]);
      await s.tick();
      await s.tick();
      assert.equal(went(s, from).length, 1);
    } finally {
      await s.close();
    }
  });

  test(`${reason}: a session that already read it isn't woken for it, and an answer from before the event didn't show it`, async () => {
    const s = await engine();
    try {
      const c = await before(s);
      await s.quiet();
      const [from, earlier] = [s.dispatched.length, s.causes(reason).length];
      const old = await s.read(to);
      const cause = { reason, ...(await happens(s, c)), at: 0 };
      const answer = await s.read(to);
      const run = s.teamRuns.openRun(s.project)!;
      assert.deepEqual(
        [old, answer].map((a) => teamShows(s.db)[reason](cause, to, run, a)),
        // The claim was the session's before its turn ended with it open: an earlier read showed it, and settled nothing.
        [reason === "work-open", true],
      );
      assert.deepEqual(
        s
          .causes(reason)
          .slice(earlier)
          .map((r) => r.state),
        ["seen"],
      );
      await s.tick();
      await s.tick();
      assert.deepEqual(went(s, from), []);
    } finally {
      await s.close();
    }
  });

  test(`${reason}: dropped when it no longer stands before the send`, async () => {
    const s = await engine();
    try {
      const c = await before(s);
      await s.quiet();
      const [from, earlier] = [s.dispatched.length, s.causes(reason).length];
      await happens(s, c);
      await undone(s, c);
      await s.workClaims.teamSettled();
      await s.tick();
      const [mine] = s.causes(reason).slice(earlier);
      assert.equal(mine.state, "dropped");
      assert.equal(went(s, from).filter(() => s.teamWakes.list().some((w) => w.causes.some((x) => x.subject === mine.subject))).length, 0);
    } finally {
      await s.close();
    }
  });

  test(`${reason}: not sent when it stops standing while the delivery is proved, and its turn comes back`, async () => {
    const s = await engine();
    try {
      const c = await before(s);
      await s.quiet();
      const from = s.dispatched.length;
      await happens(s, c);
      /** The wake-up that is on its way with it, between the reservation of its turn and the handoff. */
      const going = () => s.teamWakes.list().find((w) => w.state === "sending" && w.causes.some((x) => x.reason === reason));
      let stopped: string | undefined;
      s.during.proof = async () => {
        if (stopped !== undefined || !going()) return;
        stopped = going()!.id;
        await undone(s, c);
        await s.workClaims.teamSettled();
      };
      await s.tick();
      if (stopped === undefined) {
        for (const { to: other } of s.dispatched.slice(from)) await s.read(other);
        await s.tick();
      }
      assert.ok(stopped, "it was on its way");
      const { state, messageId } = s.teamWakes.wake(stopped)!;
      assert.deepEqual([state, s.messenger.journal.get(messageId!)!.state], ["refused", "failed"]);
      assert.deepEqual({ ...s.db.prepare("SELECT state FROM team_turns WHERE message = ?").get(messageId) }, { state: "returned" });
      assert.equal(s.dispatched.filter((d) => d.text.includes(wakeText(stopped!))).length, 0);
    } finally {
      await s.close();
    }
  });
}

test("the engine decides every reason, and whether a read showed it", async () => {
  const s = await engine();
  try {
    assert.deepEqual(
      WAKE_REASONS.filter((r) => !s.teamWakes.stands.has(r) || !s.teamWakes.shows.has(r)),
      [],
    );
  } finally {
    await s.close();
  }
});

test("a declined plan asks the leader for another, in the wake-up that says it was declined; an approved one says only that, gathered", async () => {
  const s = await engine();
  try {
    const run = s.start();
    await s.propose(run);
    await s.quiet();
    const declined = s.decide(run, "decline");
    await s.teamWakes.tick();
    const sent = (n: number) => s.teamWakes.list()[n].causes.map((c) => `${c.reason}:${c.subject}`);
    assert.deepEqual([s.teamWakes.list()[0].state, sent(0).sort()], ["sent", [`plan-decided:${declined}`, `plan-requested:after:${declined}`]]);
    // The answer shows the run asking for a plan, and the plan declined.
    const { run: shown } = await s.read(LEAD);
    assert.deepEqual([shown.id, shown.mayPropose, shown.plan.state], [run, true, "declined"]);
    await s.propose(run);
    await s.quiet();
    const approved = s.decide(run, "approve");
    await s.teamWakes.tick();
    const waiting = s.teamWakes.list().find((w) => w.recipient === LEAD)!;
    assert.deepEqual([waiting.state, waiting.hold], ["waiting", "grouping"]);
    await s.tick();
    assert.deepEqual(
      s.teamWakes.wake(waiting.id)!.causes.map((c) => `${c.reason}:${c.subject}`),
      [`plan-decided:${approved}`],
    );
    assert.equal(s.teamWakes.wake(waiting.id)!.state, "sent");
  } finally {
    await s.close();
  }
});

test("a reviewer named again after another is asked for its review again", async () => {
  const s = await engine();
  try {
    const c = await proposed(s);
    await s.quiet();
    const from = s.dispatched.length;
    s.teamRuns.setReviewer(c.one, REVIEWER2);
    await s.tick();
    await s.read(REVIEWER2);
    s.teamRuns.setReviewer(c.one, REVIEWER);
    await s.tick();
    assert.deepEqual(
      s.dispatched.slice(from).map((d) => d.to),
      [REVIEWER2, REVIEWER],
    );
    await s.read(REVIEWER);
    assert.deepEqual(
      s.causes("review-ready").map((r) => [r.recipient, r.state]),
      [
        [REVIEWER, "seen"],
        [REVIEWER2, "seen"],
        [REVIEWER, "seen"],
      ],
    );
  } finally {
    await s.close();
  }
});

test("a finished task the owner then edited still tells the leader it finished, and a read that shows it done settles it", async () => {
  const s = await engine();
  try {
    const c = await proposed(s);
    await s.quiet();
    await s.confirm(c.proposal);
    const { schema: _s, revision, createdAt: _c, updatedAt: _u, ...done } = s.workingState.task(c.one)!;
    s.workingState.update({ ...done, title: "One, renamed" }, revision);
    await s.tick();
    assert.deepEqual(
      s.causes("task-done").map((r) => r.state),
      ["sent"],
    );
    await s.read(LEAD);
    assert.deepEqual(
      s.causes("task-done").map((r) => r.state),
      ["seen"],
    );
  } finally {
    await s.close();
  }
});

test("the free memory reading is the one the engine is composed with: under the limit a wake-up waits", async () => {
  let free = 1000;
  const s = await engine({ freeMemoryMb: () => free });
  try {
    s.start();
    await s.teamWakes.tick();
    assert.deepEqual([s.teamWakes.list()[0].hold, s.dispatched.length], ["low-memory", 0]);
    free = 100_000;
    await s.teamWakes.tick();
    assert.deepEqual([s.teamWakes.list()[0].state, s.dispatched.length], ["sent", 1]);
  } finally {
    await s.close();
  }
});

// ---- a turn whose end was never recorded ----

const MINUTE = 60_000;
/** Four sessions in a folder of no run, each with a turn its log never ends. The limit is four sessions at work. */
const ELSEWHERE = ["test:x1", "test:x2", "test:x3", "test:x4"];
/** What src/main.ts runs every 20 seconds, for this long. */
async function passes(s: Setup, ms: number) {
  for (let over = 0; over < ms; over += 20_000) {
    s.pass(20_000);
    await s.readLogs();
    await s.turns.reconcile();
  }
}
async function unended(s: Setup) {
  for (const session of ELSEWHERE) {
    await s.moves(session, join(s.folder, "..", "elsewhere"));
    await s.begin(session);
  }
}
/** The leader's wake-up for a run's plan, after a pass: whether it went, and what holds it. */
async function first(s: Setup) {
  await s.teamWakes.tick();
  const [wake] = s.teamWakes.list();
  return [wake!.state, wake!.hold, s.dispatched.length];
}
const SENT = ["sent", null, 1];
const HELD = ["waiting", "sessions-working", 0];

test("four idle sessions of another project, whose turns have no recorded end, hold no wake-up", async () => {
  const s = await engine();
  try {
    await unended(s);
    s.start();
    assert.deepEqual(await first(s), HELD, "while their clients are in their turns");
    for (const session of ELSEWHERE) s.leaves(session);
    await passes(s, MINUTE);
    assert.equal(Number((s.db.prepare("SELECT COUNT(*) AS n FROM turn_records WHERE ended IS NULL").get() as { n: number }).n), 4, "the records stay open");
    // What an idle session's log gains is no work either.
    for (const session of ELSEWHERE) s.writesLog(session);
    await s.readLogs();
    assert.deepEqual(await first(s), SENT);
  } finally {
    await s.close();
  }
});

test("where a client says nothing of an open turn, the turn counts for 30 minutes after the last sign of life in its log or record", async () => {
  const s = await engine();
  try {
    for (const session of ELSEWHERE) s.says.set(session, "unknown");
    await unended(s);
    s.start();
    await passes(s, 20 * MINUTE);
    assert.deepEqual(await first(s), HELD, "20 minutes after they began");
    for (const session of ELSEWHERE) s.writesLog(session);
    await passes(s, 29 * MINUTE);
    assert.deepEqual(await first(s), HELD, "29 minutes after their logs last grew");
    await passes(s, 2 * MINUTE);
    assert.deepEqual(await first(s), SENT, "31 minutes after");
  } finally {
    await s.close();
  }
});

for (const [says, what] of [
  ["busy", "in the turn"],
  ["running", "there, with the turn open in its log"],
] as Array<[TurnEvidence, string]>)
  test(`four sessions whose clients are ${what} hold a wake-up however long their logs are quiet, also after a restart, and until one is done`, async () => {
    const s = await engine();
    try {
      for (const session of ELSEWHERE) s.says.set(session, says);
      await unended(s);
      s.start();
      await passes(s, 95 * MINUTE);
      assert.deepEqual(await first(s), HELD);
      await s.restart();
      assert.deepEqual(await first(s), HELD, "after a restart");
      await s.end(ELSEWHERE[0]!);
      assert.deepEqual(await first(s), SENT);
    } finally {
      await s.close();
    }
  });

test("a client's last word that it is in its turn counts for 30 minutes, also when it can't be asked after that", async () => {
  const s = await engine();
  try {
    await unended(s);
    s.start();
    await passes(s, 95 * MINUTE);
    for (const session of ELSEWHERE) s.says.set(session, "unknown");
    await passes(s, 29 * MINUTE);
    assert.deepEqual(await first(s), HELD);
    await passes(s, 2 * MINUTE);
    assert.deepEqual(await first(s), SENT);
  } finally {
    await s.close();
  }
});

test("a client that is only there is no sign of work where the log may have ended the turn", async () => {
  const s = await engine();
  try {
    for (const session of ELSEWHERE) s.says.set(session, "running");
    await unended(s);
    s.db.prepare("UPDATE turn_records SET end_unsure = 1 WHERE ended IS NULL").run();
    s.start();
    await passes(s, 29 * MINUTE);
    assert.deepEqual(await first(s), HELD);
    await passes(s, 2 * MINUTE);
    assert.deepEqual(await first(s), SENT);
  } finally {
    await s.close();
  }
});

test("a recipient with a turn that has no recorded end is woken once its client is idle, or once nothing is heard of the turn for 30 minutes", async () => {
  for (const [says, minutes] of [
    [undefined, 1],
    ["unknown", 31],
  ] as Array<[TurnEvidence | undefined, number]>) {
    const s = await engine();
    try {
      if (says) s.says.set(LEAD, says);
      await s.begin(LEAD);
      s.start();
      assert.deepEqual(await first(s), ["waiting", "busy", 0]);
      s.leaves(LEAD);
      await passes(s, minutes * MINUTE);
      assert.deepEqual(await first(s), SENT, String(says));
      // Woken, it is about to work: it counts, though its old turn is still open and doesn't.
      assert.deepEqual([s.teamWakes.list()[0]!.recipient, s.teamWakes.list()[0]!.state], [LEAD, "sent"]);
    } finally {
      await s.close();
    }
  }
});

test("another session's turn that has no recorded end holds a wake-up in its folder while its client is at work, and not once it is idle", async () => {
  const s = await engine();
  try {
    await s.begin(OTHER);
    s.start();
    await passes(s, 40 * MINUTE);
    assert.deepEqual(await first(s), ["waiting", "folder-busy", 0], "at work, and quiet for 40 minutes");
    assert.equal(s.teamWakes.list()[0]!.heldBy, OTHER);
    s.leaves(OTHER);
    await passes(s, MINUTE);
    assert.equal(s.teamWakes.list()[0]!.heldBy, null);
    assert.deepEqual(await first(s), SENT);
  } finally {
    await s.close();
  }
});

// ---- what a waiting wake-up says of itself ----

async function within(run: (s: Setup) => Promise<void>) {
  const s = await engine();
  try {
    await run(s);
  } finally {
    await s.close();
  }
}
const went = (s: Setup, session: string) => s.dispatched.filter((d) => d.to === session && d.text.includes("Agent Connector team wake-up")).length;
const waitingFor = (s: Setup, session: string) => s.teamWakes.list().find((w) => w.recipient === session && w.state === "waiting");

// docs/team.md, "Before the decision": "`folder-busy` ... `heldBy` names that session."
test("a wake-up held for a busy folder names the session that holds it, where only the client's listing says which folder that is", () =>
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
    await s.confirm(proposal);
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
test("a wake-up of a paused run says that it is paused, also when nothing in it can be done at this moment", () =>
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
test("the leader is told of a blocker a minute after it was reported, also when the clock was set back by two hours in that minute", () =>
  within(async (s) => {
    const { ids } = await s.planned([task("one")]);
    await s.quiet();
    const claim = await s.accept(ids.one!);
    await s.call(WORKER, "report_progress", { claim, progress: "blocked", blocker: "Waiting for a key only the owner has." });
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

// The same for the other times a wake-up waits by: they are over half an hour at most after the clock was found set back.
const LATER: Record<string, (s: Setup) => Promise<() => boolean>> = {
  // docs/team.md, "Unfinished work": "An item raised after a turn goes one minute after that turn ended".
  "what a turn left undone is asked for again": async (s) => {
    await s.turn(WORKER, s.read);
    await s.timers();
    assert.equal(waitingFor(s, WORKER)?.hold, "grouping");
    const before = went(s, WORKER);
    return () => went(s, WORKER) > before;
  },
  // "States and holds": "1 minute before the run's next try to that session".
  "a wake-up that was refused is tried again": async (s) => {
    s.shows.set(WORKER, { failed: "It was full." });
    await s.timers();
    assert.deepEqual([waitingFor(s, WORKER)?.hold, went(s, WORKER)], ["not-permitted", 1]);
    s.shows.delete(WORKER);
    return () => went(s, WORKER) > 1;
  },
  // "It didn't within 30 minutes".
  "a wake-up nobody took is unanswered": async (s) => {
    s.says.set(WORKER, "unknown");
    return () => s.teamWakes.list().some((w) => w.recipient === WORKER && w.state === "unanswered");
  },
};
for (const [what, before] of Object.entries(LATER))
  test(`${what} within half an hour, also when the clock is set back by two hours`, () =>
    within(async (s) => {
      const run = s.start();
      await s.propose(run, [task("one")]);
      await s.quiet();
      s.decide(run, "approve");
      await s.workClaims.teamSettled();
      await s.timers();
      assert.equal(went(s, WORKER), 1);
      const done = await before(s);
      s.setBack(2 * 60 * 60_000);
      let minutes = 0;
      for (; !done() && minutes < 180; minutes++) {
        s.pass(60_000);
        await s.timers();
      }
      assert.ok(minutes <= 32, `it took ${minutes} minutes`);
    }));
