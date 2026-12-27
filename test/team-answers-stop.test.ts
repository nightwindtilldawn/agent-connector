// An answer to a blocker counts once the session's client has started on it, however that becomes known (docs/adr/0007,
// "A blocked worker waits for somebody else"). The engine can stop after a session's client has the answer and before
// anything records that. With the client and not started, it is no answer yet. The next engine learns from the client
// that it started, and the answer counts then, once.
import "./team/homes.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { engine, LEAD, type Setup, task, WORKER } from "./team-engine.ts";

async function within(run: (s: Setup) => Promise<void>) {
  const s = await engine();
  try {
    await run(s);
  } finally {
    await s.close();
  }
}
/** A worker that reported its task blocked, and a leader that was told and ended its turn without an answer. */
async function blocked(s: Setup) {
  const { run, ids } = await s.planned([task("one")]);
  await s.quiet();
  const claim = await s.accept(ids.one!, WORKER);
  await s.turn(WORKER, (session) => s.call(session, "report_progress", { claim, progress: "blocked", blocker: "There is no key." }));
  await s.quiet();
  return { run, claim };
}
const answers = (s: Setup) =>
  (
    s.db.prepare("SELECT how, state, ref FROM team_blockers_facts WHERE kind = 'answer' ORDER BY id").all() as Array<{
      how: string;
      state: string;
      ref: string;
    }>
  ).map((f) => `${f.how} ${f.state} ${f.ref.split(":")[0]}`);
/** The engine ends right after the next handoff: the client has what was sent, and nothing after that is written. */
function stopsAfterHandoff(s: Setup) {
  s.during.handoff = () => {
    s.during.handoff = undefined;
    queueMicrotask(() => s.db.close());
  };
}
async function restarted(s: Setup) {
  await s.stop().catch(() => {});
  await s.restart();
  await s.timers();
}

/** The owner's message, of which nobody could tell whether it arrived. The owner sends it again. */
async function sendsAgain(s: Setup) {
  const before = s.during.handoff;
  s.during.handoff = undefined;
  s.answers.set(WORKER, "uncertain");
  const { id } = await s.writes(WORKER);
  s.answers.delete(WORKER);
  s.during.handoff = before;
  await s.messenger.sendAgain(id!, "again-1");
}
for (const [who, send, how] of [
  ["the owner's message", (s: Setup) => s.writes(WORKER), ["o stands message"]],
  ["the owner's message, sent again,", sendsAgain, ["o stands message", "o stands message"]],
  ["the leader's message", (s: Setup) => s.say(LEAD, WORKER), ["m stands message"]],
] as const)
  test(`${who} that its client had when the engine stopped answers the blocker once the client starts on it, after the restart, once`, () =>
    within(async (s) => {
      const { run } = await blocked(s);
      stopsAfterHandoff(s);
      await send(s).catch(() => {});
      assert.equal(s.waiting.filter((w) => w.to === WORKER).length, how.length, "its client has it");
      await restarted(s);
      assert.deepEqual(answers(s), [], "with its client and not started: no answer yet");
      // Its client starts on it, and the next pass hears so.
      await s.turn(WORKER, s.read);
      await restarted(s);
      assert.deepEqual(answers(s), how);
      // Nothing counts it a second time: another pass, another turn, another restart.
      await s.turn(WORKER, s.read);
      await restarted(s);
      assert.deepEqual(answers(s), how);
      assert.equal(s.db.prepare("SELECT count(*) AS n FROM team_blockers_facts WHERE follow = 1").get()!.n, 0);
      assert.notEqual(s.workClaims.runTasks(run)[0]!.listed?.reason, "worker-blocked");
    }));

test("the owner's reply that its channel didn't take, or refused later, answers nothing", () =>
  within(async (s) => {
    await blocked(s);
    await s.end(WORKER, "gone");
    await s.integrations.get("test")!.replies!.send("worker", "Go on.");
    assert.deepEqual(answers(s), ["o failed reply"]);
    s.reopen(WORKER);
    s.during.queued = true;
    const { id } = await s.say("owner", WORKER);
    assert.deepEqual(answers(s), ["o failed reply", "o sent reply"]);
    s.replied.set(id, "refused");
    await s.timers();
    assert.deepEqual(answers(s), ["o failed reply", "o failed reply"]);
  }));

test("the owner's message of which nobody can tell whether it arrived answers nothing, and neither does one that failed", () =>
  within(async (s) => {
    await blocked(s);
    s.answers.set(WORKER, "uncertain");
    const unsure = await s.writes(WORKER, "And this.");
    s.answers.delete(WORKER);
    assert.deepEqual([unsure.state, answers(s)], ["uncertain", []]);
    for (let i = 0; i < 3; i++) await s.tick();
    assert.deepEqual(answers(s), []);
    // Its client refuses it after all: it never was an answer, and there is nothing to take away.
    s.db.prepare("UPDATE agent_messages SET state = 'failed' WHERE id = ?").run(unsure.id!);
    assert.deepEqual(answers(s), []);
    // One whose client starts on it is an answer, and stays one whatever is written of its message afterwards.
    await s.writes(WORKER);
    assert.deepEqual(answers(s), ["o stands message"]);
    assert.throws(() => s.db.prepare("UPDATE team_blockers_facts SET state = 'failed' WHERE kind = 'answer'").run(), /What arrived stays so/);
  }));

// The owner's reply is recorded before it is handed over. Until its delivery says what became of it, anything can come
// in between. Whatever does: one that wasn't taken, or was refused later, never counts, and once the Team rules no
// longer hold for the task nothing of Team's is written for it.
const teamRows = (s: Setup) =>
  JSON.stringify(
    (s.db.prepare("SELECT name FROM sqlite_schema WHERE type = 'table' AND name LIKE 'team_%' ORDER BY name").all() as Array<{ name: string }>).map(
      ({ name }) => [name, s.db.prepare(`SELECT * FROM ${name} ORDER BY 1, 2`).all()],
    ),
  );
type Blocked = Awaited<ReturnType<typeof blocked>> & { task: string };
/** The owner's reply, held on its way: recorded, and its channel hasn't answered the engine. */
async function onItsWay(s: Setup) {
  let answer!: (took: "taken" | "closed") => void;
  const reached = new Promise<void>((there) => {
    s.during.reply = () => {
      s.during.reply = undefined;
      there();
      return new Promise((resolve) => (answer = resolve));
    };
  });
  const sent = s.integrations.get("test")!.replies!.send("worker", "Go on.") as Promise<{ id: string } | { error: string }>;
  await reached;
  return { answer, sent };
}
for (const finish of ["callback", "restart"] as const)
  test("local owner dispatch held across single-run Stop until " + finish, () =>
    within(async (s) => {
      const { run } = await blocked(s);
      const { answer, sent } = await onItsWay(s);
      s.teamRuns.stop(run);
      const id = s.db.prepare("SELECT id FROM team_prompt_handoffs WHERE session=? AND frozen=1 AND uncertain=1").get(WORKER)!.id;
      await assert.rejects(s.teamRuns.resolveHandoff(s.project, id), { code: "stale" });
      assert.equal(s.teamRuns.execution(s.project).unresolved, undefined);
      assert.throws(() => s.teamRuns.setExecution(s.project, "workstreams", 0), { code: "run-open" });
      if (finish === "callback") {
        answer("closed");
        await sent;
        await s.timers();
      } else {
        // Simulate a process ending without a callback. Only the ledger survives.
        await restarted(s);
      }
      assert.equal(s.teamRuns.execution(s.project).unresolved?.[0]?.id, id);
      await s.teamRuns.resolveHandoff(s.project, id);
      assert.equal(s.teamRuns.setExecution(s.project, "workstreams", 0).mode, "workstreams");
    }),
  );

const count = (s: Setup, sql: string, ...values: string[]) => Number(s.db.prepare(`SELECT count(*) AS n FROM ${sql}`).get(...values)!.n);
/** What an answer would change: the wake-ups sent to the worker, the run's turns, what the worker waits for, what is the owner's. */
const counted = (s: Setup, run: string) => [
  count(s, "team_wakes WHERE recipient = ?", WORKER),
  s.teamRuns.run(run)!.turnsUsed,
  count(s, "team_blockers_waiting"),
  count(s, "team_blockers_facts WHERE kind = 'escalated'"),
];
/**
 * `ends`: the Team rules no longer hold for the task after it, and the engine's own closing pass has run. `acts`:
 * somebody else acted on the blocker in between, so what happens then isn't the reply's doing. `over`: its session
 * reported again or went on, so the report the reply was written for is no longer its last, and a reply that starts
 * after that came too late: it answers nothing.
 */
const BETWEEN: Array<[string, (s: Setup, c: Blocked) => unknown, { ends?: boolean; acts?: boolean; over?: boolean }?]> = [
  ["nothing", () => undefined],
  ["a housekeeping pass", (s) => s.tick()],
  ["a board read", (s) => s.workClaims.board(true)],
  ["a pass and an hour", (s) => s.timers().then(() => s.pass(60 * 60_000))],
  [
    "the blocker reported again",
    (s, c) => s.call(WORKER, "report_progress", { claim: c.claim, progress: "blocked", blocker: "The door is shut." }),
    { acts: true, over: true },
  ],
  ["work reported", (s, c) => s.call(WORKER, "report_progress", { claim: c.claim, progress: "in_progress" }), { acts: true, over: true }],
  ["the task proposed as done", (s, c) => s.complete(c.task, c.claim, WORKER), { acts: true, over: true }],
  [
    "the task edited",
    (s, c) => {
      const { schema: _s, revision, createdAt: _c, updatedAt: _u, ...input } = s.workingState.task(c.task)!;
      s.workingState.update({ ...input, objective: "Do it another way." }, revision);
    },
  ],
  ["a second reply", (s) => s.say("owner", WORKER), { acts: true }],
  ["the leader's answer", (s) => s.say(LEAD, WORKER), { acts: true }],
  ["Team switched off", (s) => s.workClaims.setSettings(s.project, { mode: "ask", team: "off" }), { ends: true }],
  ["the run stopped", (s, c) => s.teamRuns.stop(c.run), { ends: true }],
];
for (const outcome of ["started", "not taken", "refused"] as const)
  for (const [what, between, { ends = false, acts = false, over = false } = {}] of BETWEEN)
    test(`the owner's reply on its way, ${what} in between, then ${outcome}`, () =>
      within(async (s) => {
        const c = await blocked(s);
        const task = (s.db.prepare("SELECT task FROM team_blockers WHERE state = 'current'").get() as { task: string }).task;
        const was = counted(s, c.run);
        const { answer, sent } = await onItsWay(s);
        const fact = () => s.db.prepare("SELECT state, follow FROM team_blockers_facts WHERE kind = 'answer' ORDER BY id LIMIT 1").get();
        assert.deepEqual({ ...fact() }, { state: "sent", follow: 1 });

        await between(s, { ...c, task });
        if (ends) await s.timers();
        await s.workClaims.teamSettled();
        // While it is on its way it counts for nothing, however long that takes: nobody is woken for it, no turn is
        // used, the worker waits as before, and nothing is the owner's or no longer the owner's by it.
        if (!ends && !acts) {
          for (let i = 0; i < 3; i++) await s.tick();
          assert.deepEqual(counted(s, c.run), was);
        }
        // A blocker that comes back meanwhile wasn't answered: it isn't the owner's for that.
        assert.equal(count(s, "team_blockers_facts WHERE kind = 'escalated'"), 0);
        assert.deepEqual({ ...fact() }, { state: "sent", follow: 1 });
        const ruled = Boolean(s.db.prepare("SELECT 1 FROM team_ruled_tasks WHERE task = ?").get(task));
        assert.equal(ruled, !ends);
        const before = teamRows(s);

        // Its channel has it now: the client starts on it at once, or it waits and is refused.
        s.during.queued = outcome === "refused";
        answer(outcome === "not taken" ? "closed" : "taken");
        const reply = await sent;
        s.during.queued = false;
        if ("id" in reply && outcome === "refused") {
          if (ruled) assert.deepEqual({ ...fact() }, { state: "sent", follow: 1 });
          s.replied.set(reply.id, "refused");
        }
        s.workClaims.sweep();
        await s.workClaims.teamSettled();
        if (ruled) assert.deepEqual({ ...fact() }, { state: outcome === "started" && !over ? "stands" : "failed", follow: 0 });
        else assert.equal(teamRows(s), before, "left as recorded");
      }));

/** A reply its channel has, and its client hasn't picked up. */
async function queued(s: Setup) {
  s.during.queued = true;
  const { id } = await s.say("owner", WORKER);
  s.during.queued = false;
  return id as string;
}
for (const order of ["before", "after"] as const)
  test("local owner dispatch queued " + order + " Stop prevents reconciliation through restart until refused or started", () =>
    within(async (s) => {
      const { run } = await blocked(s);
      const { answer, sent } = await onItsWay(s);
      if (order === "after") s.teamRuns.stop(run);
      s.during.queued = true;
      answer("taken");
      const reply = await sent;
      s.during.queued = false;
      assert.ok("id" in reply);
      if (order === "before") s.teamRuns.stop(run);
      await s.timers();
      const id = s.db.prepare("SELECT id FROM team_prompt_handoffs WHERE session=? AND frozen=1").get(WORKER)!.id;
      for (const status of ["waiting", "taken", "unreadable"] as const) {
        s.replied.set(reply.id, status);
        if (status === "taken") await restarted(s);
        await assert.rejects(s.teamRuns.resolveHandoff(s.project, id), { code: "stale" });
        assert.equal(s.teamRuns.execution(s.project).unresolved, undefined);
        assert.throws(() => s.teamRuns.setExecution(s.project, "workstreams", 0), { code: "run-open" });
      }
      s.replied.set(reply.id, order === "before" ? "refused" : "started");
      assert.equal(s.teamRuns.execution(s.project).unresolved?.[0]?.id, id);
      await s.teamRuns.resolveHandoff(s.project, id);
      assert.equal(s.teamRuns.setExecution(s.project, "workstreams", 0).mode, "workstreams");
    }),
  );
const passes = async (s: Setup, times = 3) => {
  for (let i = 0; i < times; i++) await s.tick();
};

// What becomes of a reply that is on its way, by each thing that can happen to it (docs/adr/0007, "The owner's reply").
// Only its channel's word that the client started on it makes it stand, and what it became it stays.
const EVENTS: Array<[string, (s: Setup) => unknown, "sent" | "stands" | "failed"]> = [
  ["its handoff hasn't returned", (s) => onItsWay(s), "sent"],
  [
    "its handoff returns no id",
    async (s) => {
      const { answer, sent } = await onItsWay(s);
      answer("closed");
      await sent;
    },
    "failed",
  ],
  ["its channel says it waits", (s) => queued(s), "sent"],
  ["its channel says it was taken", async (s) => s.replied.set(await queued(s), "taken"), "sent"],
  ["its channel says the client started on it", async (s) => s.replied.set(await queued(s), "started"), "stands"],
  ["its channel says it was refused", async (s) => s.replied.set(await queued(s), "refused"), "failed"],
  ["its channel can't be read", async (s) => s.replied.set(await queued(s), "unreadable"), "sent"],
  ["its channel doesn't know it", async (s) => s.replied.delete(await queued(s)), "failed"],
  [
    "it was taken, and then refused",
    async (s) => {
      const id = await queued(s);
      s.replied.set(id, "taken");
      await s.tick();
      s.replied.set(id, "refused");
    },
    "failed",
  ],
  [
    "the client started on it, and then its channel says refused",
    async (s) => {
      const id = await queued(s);
      s.replied.set(id, "started");
      await s.tick();
      s.replied.set(id, "refused");
    },
    "stands",
  ],
  [
    "it was refused, and then its channel says started",
    async (s) => {
      const id = await queued(s);
      s.replied.set(id, "refused");
      await s.tick();
      s.replied.set(id, "started");
    },
    "failed",
  ],
  [
    "its delivery answers twice, with an id and then without",
    (s) => {
      const told = s.workClaims.replying(WORKER)!;
      s.replied.set("twice", "started");
      told("twice");
      told(undefined);
    },
    "stands",
  ],
  [
    "its delivery answers twice, without an id and then with one",
    (s) => {
      const told = s.workClaims.replying(WORKER)!;
      s.replied.set("twice", "started");
      told(undefined);
      told("twice");
    },
    "failed",
  ],
  [
    "a pass comes before its delivery answers",
    async (s) => {
      const told = s.workClaims.replying(WORKER)!;
      s.replied.set("late", "started");
      await s.tick();
      told("late");
    },
    "stands",
  ],
];
for (const [what, event, becomes] of EVENTS)
  test(`the owner's reply on its way, and ${what}: ${becomes}`, () =>
    within(async (s) => {
      const { run } = await blocked(s);
      const was = counted(s, run);
      const fact = () => ({ ...s.db.prepare("SELECT state, follow FROM team_blockers_facts WHERE kind = 'answer' ORDER BY id LIMIT 1").get() });
      await event(s);
      await s.workClaims.teamSettled();
      // Before any pass it counts for nothing unless it stands already.
      if (fact().state !== "stands") assert.deepEqual(counted(s, run), was);
      await passes(s);
      assert.deepEqual(fact(), { state: becomes, follow: becomes === "sent" ? 1 : 0 });
      const now = counted(s, run);
      // One that stands is what the worker is woken for, once it no longer waits. Any other wakes nobody, uses no
      // turn, leaves the worker waiting and makes nothing the owner's.
      if (becomes === "stands") assert.deepEqual([now[0]! > was[0]!, now[1]! > was[1]!, now[2], now[3]], [true, true, 0, 0]);
      else assert.deepEqual(now, was);
    }));

// An engine that stops while a reply is on its way (round 13). The id its channel gave it is in the ledger, so the
// next engine asks the channel as the first would have.
for (const [word, becomes] of [
  ["refused", "failed"],
  ["started", "stands"],
  ["waiting", "sent"],
] as const)
  test(`a reply that waited when the engine stopped, of which its channel says ${word} meanwhile: ${becomes} after the restart`, () =>
    within(async (s) => {
      const { run } = await blocked(s);
      // One turn is left, as with two of three used.
      s.teamRuns.setLimit(run, s.teamRuns.run(run)!.turnsUsed + 1);
      const was = counted(s, run);
      const id = await queued(s);
      await s.stop();
      s.replied.set(id, word);
      await s.restart();
      await passes(s, 4);
      assert.deepEqual([answers(s), counted(s, run)], [[`o ${becomes} reply`], becomes === "stands" ? [was[0]! + 1, was[1]! + 1, 0, 0] : was]);
    }));

test("the engine stopped between the record of a reply and the id its channel gave it: it didn't arrive", () =>
  within(async (s) => {
    const { run } = await blocked(s);
    const was = counted(s, run);
    stopsAfterHandoff(s);
    await s.say("owner", WORKER).catch(() => {});
    assert.equal(s.waiting.filter((w) => w.to === WORKER).length, 1, "its client has it");
    await restarted(s);
    await passes(s, 2);
    assert.deepEqual([answers(s), counted(s, run)], [["o failed reply"], was]);
    assert.equal(s.db.prepare("SELECT receipt FROM team_blockers_facts WHERE kind = 'answer'").get()!.receipt, null);
  }));

test("the owner's reply still being handed over when the engine stopped didn't arrive", () =>
  within(async (s) => {
    await blocked(s);
    s.during.reply = () => new Promise(() => {});
    void s.integrations.get("test")!.replies!.send("worker", "Go on.");
    for (let i = 0; i < 100; i++) await Promise.resolve();
    await restarted(s);
    s.workClaims.sweep();
    assert.deepEqual(answers(s), ["o failed reply"]);
    assert.equal(count(s, "team_blockers_facts WHERE follow = 1"), 0);
  }));

test("a reply that is waiting or only taken uses no turn, and the one the client started on uses the last", () =>
  within(async (s) => {
    const { run } = await blocked(s);
    s.teamRuns.setLimit(run, s.teamRuns.run(run)!.turnsUsed + 1);
    const was = counted(s, run);
    const { answer, sent } = await onItsWay(s);
    await passes(s);
    assert.deepEqual(counted(s, run), was, "nobody is woken for an answer that hasn't arrived");
    answer("closed");
    await sent;
    const id = await queued(s);
    await passes(s);
    s.replied.set(id, "taken");
    await passes(s);
    assert.deepEqual([answers(s), counted(s, run)], [["o failed reply", "o sent reply"], was]);
    s.replied.set(id, "started");
    await passes(s);
    assert.deepEqual(
      [answers(s), counted(s, run)],
      [
        ["o failed reply", "o stands reply"],
        [was[0]! + 1, was[1]! + 1, 0, 0],
      ],
    );
  }));

test("a reply that was taken and then refused, with the blocker reported again before a pass saw it: it isn't the owner's, and the leader's answer unblocks the worker", () =>
  within(async (s) => {
    const { claim } = await blocked(s);
    const now = () => [count(s, "team_blockers_facts WHERE kind = 'escalated'"), count(s, "team_blockers_owners"), count(s, "team_blockers_waiting")];
    const id = await queued(s);
    s.replied.set(id, "taken");
    await s.tick();
    assert.deepEqual(answers(s), ["o sent reply"]);
    s.replied.set(id, "refused");
    await s.call(WORKER, "report_progress", { claim, progress: "in_progress" });
    await s.call(WORKER, "report_progress", { claim, progress: "blocked", blocker: "There is no key." });
    assert.deepEqual(now(), [0, 0, 1]);
    await passes(s, 4);
    assert.deepEqual([answers(s), now()], [["o failed reply"], [0, 0, 1]]);
    await s.say(LEAD, WORKER);
    assert.deepEqual(now(), [0, 0, 0]);
  }));

test("two replies, the first refused and the second started: the blocker is answered once", () =>
  within(async (s) => {
    const { run } = await blocked(s);
    const was = counted(s, run);
    const [first, second] = [await queued(s), await queued(s)];
    s.replied.set(first, "refused");
    s.replied.set(second, "started");
    await passes(s);
    assert.deepEqual(
      [answers(s), counted(s, run)],
      [
        ["o failed reply", "o stands reply"],
        [was[0]! + 1, was[1]! + 1, 0, 0],
      ],
    );
  }));

test("a blocker reported again while the owner's reply is on its way isn't the owner's for that, and a refused reply leaves it so", () =>
  within(async (s) => {
    const { run, claim } = await blocked(s);
    const { answer, sent } = await onItsWay(s);
    await s.call(WORKER, "report_progress", { claim, progress: "in_progress" });
    await s.call(WORKER, "report_progress", { claim, progress: "blocked", blocker: "There is no key." });
    await s.tick();
    assert.deepEqual(
      [count(s, "team_blockers_facts WHERE kind = 'escalated'"), count(s, "team_blockers_owners"), count(s, "team_blockers_waiting")],
      [0, 0, 1],
    );
    answer("closed");
    await sent;
    await s.tick();
    assert.deepEqual(
      [count(s, "team_blockers_facts WHERE kind = 'escalated'"), count(s, "team_blockers_owners"), count(s, "team_blockers_waiting")],
      [0, 0, 1],
    );
    assert.equal(s.teamRuns.run(run)!.state, "running");
  }));

// The channel says the client started on the reply, and no pass has read that yet (round 14). The worker's own report
// reads the channel's word first, so a blocker that comes back then came back after an answer.
for (const [word, owners] of [
  ["started", true],
  ["taken", false],
  ["refused", false],
] as const)
  test(`the worker repeats its blocker while its channel says ${word} of the owner's reply and no pass has read it: ${owners ? "the blocker is the owner's" : "it isn't the owner's"}`, () =>
    within(async (s) => {
      const { run, claim } = await blocked(s);
      s.teamRuns.setLimit(run, s.teamRuns.run(run)!.turnsUsed + 2);
      const now = () => [count(s, "team_blockers_facts WHERE kind = 'escalated'"), count(s, "team_blockers_owners"), count(s, "team_blockers_waiting")];
      const id = await queued(s);
      s.replied.set(id, "taken");
      if (word !== "taken") s.replied.set(id, word);
      await s.call(WORKER, "report_progress", { claim, progress: "in_progress" });
      await s.call(WORKER, "report_progress", { claim, progress: "blocked", blocker: "There is no key." });
      const fate = word === "started" ? "stands" : word === "refused" ? "failed" : "sent";
      assert.deepEqual([answers(s), now()], [[`o ${fate} reply`], owners ? [1, 1, 1] : [0, 0, 1]], "in the call that reports it");
      const turns = s.teamRuns.run(run)!.turnsUsed;
      await passes(s, 4);
      await restarted(s);
      await passes(s, 4);
      assert.deepEqual([answers(s), now()], [[`o ${fate} reply`], owners ? [1, 1, 1] : [0, 0, 1]]);
      assert.equal(s.teamRuns.run(run)!.turnsUsed, turns, "nobody is woken meanwhile");
      await s.say(LEAD, WORKER);
      assert.deepEqual(
        now(),
        owners ? [1, 1, 1] : [0, 0, 0],
        owners ? "the leader's answer doesn't unblock the worker" : "the leader's answer unblocks the worker",
      );
      await passes(s, 4);
      // The leader's message is a turn. An answer that unblocks the worker wakes it, which is one more.
      assert.equal(s.teamRuns.run(run)!.turnsUsed, turns + (owners ? 1 : 2));
    }));

test("what a reply's delivery says is taken once: a second word, with another id, changes nothing", () =>
  within(async (s) => {
    await blocked(s);
    const told = s.workClaims.replying(WORKER)!;
    s.replied.set("first", "waiting");
    s.replied.set("second", "started");
    told("first");
    told("second");
    await passes(s, 2);
    assert.deepEqual(
      s.db
        .prepare("SELECT state, receipt FROM team_blockers_facts WHERE kind = 'answer'")
        .all()
        .map((f) => ({ ...f })),
      [{ state: "sent", receipt: "first" }],
    );
  }));
