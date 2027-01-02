// What a wake-up is for can be found in what list_tasks then answers to the session it woke (docs/team.md, "Causes"):
// which task, what of it, whose, and what a leader may do about it. The wake-up's own text is fixed and says nothing.
// For every reason, and every way the reason comes about that the answer has to tell apart: the part of the answer
// that names it isn't there before, is there from the event on, also when it is read again, and goes with it.
import "./team/homes.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { WORK_WAKE_REASONS, type WorkWakeReason } from "../src/api-types.ts";
import { engine, LEAD, OTHER, REVIEWER, REVIEWER2, REVIEWS, type Setup, task, WORKER, WORKER2 } from "./team-engine.ts";

type Known = Record<string, string>;
interface Way {
  reason: WorkWakeReason;
  what: string;
  to: string;
  before(s: Setup): Promise<Known>;
  happens(s: Setup, c: Known): Promise<unknown>;
  /** What the answer names it with, once it happened. */
  shows(c: Known): unknown;
  /** The item moves, or somebody settles it. */
  settled(s: Setup, c: Known): Promise<unknown>;
  /** What is there then, where that isn't what was there before. */
  after?(c: Known): unknown;
}

/** The part of an answer that names what each reason is about, for the one task. */
const PARTS: Record<WorkWakeReason, (answer: any, task: any) => unknown> = {
  "plan-requested": ({ run }) => (run?.mayPropose ? run.id : null),
  "plan-decided": ({ run }) => run?.plan ?? null,
  "task-offered": (_a, t) => t?.offer?.id ?? null,
  "review-ready": (_a, t) => (t?.review && !t.review.myVerdict ? [t.review.proposal.id, t.review.dueAgain ?? false] : null),
  "changes-requested": (_a, t) => {
    const verdicts = t?.claim?.proposal?.verdicts.map((v: any) => v.verdict) ?? [];
    return verdicts.length ? [t.claim.id, ...verdicts, t.claim.blockerAnsweredBy ?? null] : null;
  },
  "work-open": (_a, t) => (t?.claim?.id && !t.claim.proposal ? [t.claim.id, t.claim.progress, t.claim.blockerAnsweredBy ?? null] : null),
  "task-blocked": (_a, t) => t?.overseen?.needsAttention?.map(({ since: _s, ...item }: any) => item) ?? null,
  "task-stalled": (_a, t) => t?.overseen?.needsAttention?.map(({ since: _s, ...item }: any) => item) ?? null,
  "task-done": (_a, t) => (t?.status === "done" ? t.id : null),
};

const planned = async (s: Setup, more: Parameters<typeof task>[1] = {}): Promise<Known> => {
  const { run, ids } = await s.planned([task("one", more), task("two", { dependencies: ["one"] })]);
  return { run, one: ids.one!, two: ids.two! };
};
const held = async (s: Setup): Promise<Known> => {
  const c = await planned(s);
  return { ...c, claim: await s.accept(c.one!) };
};
const proposed = async (s: Setup): Promise<Known> => {
  const c = await held(s);
  return { ...c, proposal: await s.complete(c.one!, c.claim!) };
};
const sentBack = async (s: Setup): Promise<Known> => {
  const c = await proposed(s);
  const review = await s.take(c.proposal!);
  await s.askForChanges(review);
  return { ...c, review };
};
const blocks = (s: Setup, c: Known, blocker = "There is no key.") => s.call(WORKER, "report_progress", { claim: c.claim, progress: "blocked", blocker });
const goesOn = (s: Setup, c: Known) => s.call(WORKER, "report_progress", { claim: c.claim, progress: "in_progress" });
const blocked =
  (from: (s: Setup) => Promise<Known>) =>
  async (s: Setup): Promise<Known> => {
    const c = await from(s);
    await blocks(s, c);
    return c;
  };
/** Everybody reads what comes and does nothing, until the engine asks no more. */
const silence = async (s: Setup) => {
  for (const session of [WORKER, REVIEWER]) {
    await s.begin(session);
    await s.end(session);
  }
  await s.play({ [LEAD]: async () => {} });
};
const heldAs = (s: Setup, c: Known) =>
  `held:${(s.db.prepare("SELECT max(seq) AS seq FROM work_events WHERE action = 'team-held' AND task = ?").get(c.one!) as { seq: number }).seq}`;
const stalls = (item: string, session: string, before: Way["before"], settled: Way["settled"]): Way => ({
  reason: "task-stalled",
  what: `${session} left its ${item} undone turn after turn`,
  to: LEAD,
  before,
  async happens(s, c) {
    await silence(s);
    c.held = heldAs(s, c);
  },
  shows: (c) => [{ id: c.held, item, reason: "stalled", session, next: "message-session" }],
  settled,
});
const listed = (what: string, reason: string, before: Way["before"], happens: Way["happens"], settled: Way["settled"], next = "owner-decides"): Way => ({
  reason: "task-stalled",
  what,
  to: LEAD,
  before,
  async happens(s, c) {
    await happens(s, c);
    s.workClaims.sweep();
    await s.workClaims.teamSettled();
    c.held = heldAs(s, c);
  },
  shows: (c) => [{ id: c.held, item: "task", reason, next }],
  settled,
});
const offerAgain: Way["settled"] = async (s, c) => s.workClaims.offerAgain(c.one!, c.held!);

const WAYS: Way[] = [
  {
    reason: "plan-requested",
    what: "a run starts",
    to: LEAD,
    before: async () => ({}),
    happens: async (s, c) => (c.run = s.start()),
    shows: (c) => c.run,
    async settled(s, c) {
      await s.propose(c.run!);
      s.decide(c.run!, "approve");
    },
  },
  {
    reason: "plan-decided",
    what: "the owner declines a plan",
    to: LEAD,
    async before(s) {
      const run = s.start();
      await s.propose(run);
      return { run };
    },
    happens: async (s, c) => s.decide(c.run!, "decline"),
    shows: () => ({ revision: 1, state: "declined" }),
    settled: (s, c) => s.propose(c.run!),
    after: () => ({ revision: 2, state: "proposed" }),
  },
  {
    reason: "task-offered",
    what: "a plan's task is offered",
    to: WORKER,
    async before(s) {
      const run = s.start();
      await s.propose(run);
      return { run };
    },
    async happens(s, c) {
      s.decide(c.run!, "approve");
      await s.workClaims.teamSettled();
      c.one = s.idsOf(c.run!).one!;
      c.offer = s.offerOf(c.one)!;
    },
    shows: (c) => c.offer,
    settled: (s, c) => s.accept(c.one!),
  },
  {
    reason: "review-ready",
    what: "a completion is proposed",
    to: REVIEWER,
    before: held,
    happens: async (s, c) => (c.proposal = await s.complete(c.one!, c.claim!)),
    shows: (c) => [c.proposal, false],
    settled: async (s, c) => s.approve(await s.take(c.proposal!)),
  },
  {
    reason: "review-ready",
    what: "the owner names it for a proposal that waits",
    to: REVIEWER2,
    before: proposed,
    happens: async (s, c) => s.teamRuns.setReviewer(c.one!, REVIEWER2),
    shows: (c) => [c.proposal, false],
    settled: async (s, c) => s.approve(await s.take(c.proposal!, REVIEWER2), REVIEWER2),
  },
  {
    reason: "changes-requested",
    what: "a review asks for changes",
    to: WORKER,
    before: async (s) => {
      const c = await proposed(s);
      return { ...c, review: await s.take(c.proposal!) };
    },
    happens: (s, c) => s.askForChanges(c.review!),
    shows: (c) => [c.claim, "changes-requested", null],
    settled: (s, c) => s.complete(c.one!, c.claim!),
  },
  {
    reason: "changes-requested",
    what: "the owner answers what kept it from the changes",
    to: WORKER,
    before: blocked(sentBack),
    happens: (s) => s.say("owner", WORKER, "Here is one."),
    shows: (c) => [c.claim, "changes-requested", "owner"],
    settled: goesOn,
    after: (c) => [c.claim, "changes-requested", null],
  },
  {
    reason: "work-open",
    what: "it took a task",
    to: WORKER,
    before: (s) => planned(s),
    happens: async (s, c) => (c.claim = await s.accept(c.one!)),
    shows: (c) => [c.claim, "in_progress", null],
    settled: (s, c) => s.complete(c.one!, c.claim!),
  },
  ...(
    [
      ["run-leader", "the leader answers its blocker", (s) => s.say(LEAD, WORKER, "Here is one.")],
      ["owner", "the owner answers its blocker", (s) => s.say("owner", WORKER, "Here is one.")],
      [
        "new-revision",
        "the owner approves another revision of the task it is blocked on",
        async (s, c) => {
          const { schema: _s, revision, createdAt: _c, updatedAt: _u, ...body } = s.workingState.task(c.one!)!;
          const { revision: next } = s.workingState.update({ ...body, objective: "Do it without a key." }, revision) as { revision: number };
          s.teamRuns.approveTask(c.one!, next);
        },
      ],
    ] as Array<[string, string, Way["happens"]]>
  ).map(
    ([by, what, happens]): Way => ({
      reason: "work-open",
      what,
      to: WORKER,
      before: blocked(held),
      happens,
      shows: (c) => [c.claim, "blocked", by],
      settled: goesOn,
      after: (c) => [c.claim, "in_progress", null],
    }),
  ),
  {
    reason: "work-open",
    what: "the task it was blocked on is done",
    to: WORKER,
    async before(s) {
      const { run, ids } = await s.planned([task("one"), task("two")]);
      const c = { run, one: ids.one!, two: ids.two!, claim: await s.accept(ids.one!), other: await s.accept(ids.two!) };
      await s.call(WORKER, "report_progress", { claim: c.claim, progress: "blocked", blocker: "Two first.", blockedOn: c.two });
      return { ...c, proposal: await s.complete(c.two, c.other) };
    },
    happens: (s, c) => s.confirm(c.proposal!),
    shows: (c) => [c.claim, "blocked", "task-done"],
    settled: goesOn,
    after: (c) => [c.claim, "in_progress", null],
  },
  ...([goesOn, (s) => s.say(LEAD, WORKER, "Here is one.")] as Array<Way["settled"]>).map(
    (settled, i): Way => ({
      reason: "task-blocked",
      what: `a holder reports a blocker, until ${i ? "the leader answers it" : "it goes on"}`,
      to: LEAD,
      before: held,
      happens: blocks,
      shows: (c) => [{ id: `${c.claim}:1`, item: "blocker", reason: "blocked", session: WORKER, next: "message-session" }],
      settled,
    }),
  ),
  stalls(
    "offer",
    WORKER,
    (s) => planned(s),
    (s, c) => s.accept(c.one!),
  ),
  stalls("work", WORKER, held, (s, c) => s.complete(c.one!, c.claim!)),
  stalls("changes", WORKER, sentBack, (s, c) => s.complete(c.one!, c.claim!)),
  stalls("review", REVIEWER, proposed, async (s, c) => s.approve(await s.take(c.proposal!))),
  listed("a worker gives its task back", "claim-released", held, (s, c) => s.call(WORKER, "release_task", { claim: c.claim, reason: "Not now." }), offerAgain),
  listed(
    "a worker declines its offer",
    "offer-declined",
    (s) => planned(s),
    (s, c) => s.call(WORKER, "release_task", { offer: s.offerOf(c.one!) }),
    offerAgain,
  ),
  listed(
    "the owner releases a task, so that nobody is named for it",
    "stalled",
    (s) => planned(s),
    async (s, c) => s.teamRuns.setAgent(c.one!, null),
    async (s, c) => s.teamRuns.setAgent(c.one!, WORKER2),
  ),
  {
    reason: "task-done",
    what: "a task is confirmed done",
    to: LEAD,
    before: proposed,
    happens: (s, c) => s.confirm(c.proposal!),
    shows: (c) => c.one,
    async settled(s, c) {
      const { schema: _s, revision, createdAt: _c, updatedAt: _u, ...done } = s.workingState.task(c.one!)!;
      s.workingState.update({ ...done, status: "open" }, revision);
    },
  },
];

test("every reason a run's own session is woken for is looked at here", () => {
  assert.deepEqual(new Set(WAYS.map((w) => w.reason)), new Set(WORK_WAKE_REASONS));
});

for (const { reason, what, to, before, happens, shows, settled, after } of WAYS)
  test(`${reason}, when ${what}: the answer to ${to} names it from then on, and no longer once it is settled`, async () => {
    const s = await engine();
    try {
      const c = await before(s);
      const part = async () => {
        const answer = await s.read(to);
        return PARTS[reason](
          answer,
          answer.tasks.find((t: any) => t.id === c.one),
        );
      };
      const earlier = await part();
      await happens(s, c);
      const named = shows(c);
      assert.deepEqual(await part(), named);
      assert.notDeepEqual(earlier, named, "it wasn't there before");
      assert.deepEqual(await part(), named, "a read doesn't take it away");
      assert.ok(s.causes(reason).length > 0 || reason === "work-open", "it is a cause");
      await settled(s, c);
      await s.workClaims.teamSettled();
      assert.deepEqual(await part(), after ? after(c) : ["task-stalled", "task-blocked"].includes(reason) ? null : earlier);
    } finally {
      await s.close();
    }
  });

// ---- what a leader may do about it, and who is told ----

const within = async (run: (s: Setup) => Promise<void>) => {
  const s = await engine();
  try {
    await run(s);
  } finally {
    await s.close();
  }
};
const attention = async (s: Setup, id: string, session = LEAD) =>
  (await s.read(session)).tasks.find((t: any) => t.id === id)?.overseen?.needsAttention?.map(({ id: _i, since: _s, ...item }: any) => item) ?? null;

test("a reviewer that did nothing twice: the leader is woken for it once, finds which review it is and whose, and its message gets the review done", () =>
  within(async (s) => {
    const { ids } = await s.planned([task("one"), task("two", { reviewer: REVIEWER2 })]);
    for (const id of [ids.one!, ids.two!]) await s.complete(id, await s.accept(id));
    const told: unknown[] = [];
    const wokenFor = () => s.teamWakes.list().filter((w) => w.recipient === LEAD && w.causes.some((c) => c.reason === "task-stalled")).length;
    await s.play({
      // The other one reviews as it should.
      [REVIEWER2]: async (session) => {
        const { review } = (await s.read(session)).tasks.find((t: any) => t.id === ids.two);
        if (review) await s.approve(await s.take(review.proposal.id, session), session);
      },
      [LEAD]: async () => told.push(await Promise.all([ids.one!, ids.two!].map((id) => attention(s, id)))),
    });
    const stalled = { item: "review", reason: "stalled", session: REVIEWER, next: "message-session" };
    assert.deepEqual([told.at(-1), wokenFor()], [[[stalled], null], 1]);
    await s.say(LEAD, REVIEWER, "Please review task one.");
    await s.play({
      [REVIEWER]: async (session) => {
        const { review } = (await s.read(session)).tasks.find((t: any) => t.id === ids.one);
        if (review && !review.myVerdict) await s.approve(await s.take(review.proposal.id));
      },
    });
    const { reviews } = s.workClaims.runTasks(s.teamRuns.openRun(s.project)!.id).find((t) => t.task === ids.one)!;
    assert.deepEqual([reviews.map((r) => r.verdict), await attention(s, ids.one!), wokenFor()], [["approved"], null, 1]);
  }));

test("a leader whose own read showed it a stall isn't woken for it", () =>
  within(async (s) => {
    const { ids } = await s.planned([task("one")]);
    const claim = await s.accept(ids.one!);
    await s.quiet();
    await s.call(WORKER, "release_task", { claim, reason: "Not now." });
    await s.read(LEAD);
    const sent = s.dispatched.length;
    await s.tick();
    await s.tick();
    assert.deepEqual([s.causes("task-stalled").map((c) => c.state), s.dispatched.length - sent], [["seen"], 0]);
  }));

test("a leader that could review the task isn't told whose the work is, and nothing it can't do is offered to it", () =>
  within(async (s) => {
    const { ids } = await s.planned([task("one"), task("two")]);
    const [one, two] = [await s.accept(ids.one!), await s.accept(ids.two!)];
    await blocks(s, { claim: two });
    await s.complete(ids.one!, one);
    await silence(s);
    const [review, blocker] = [
      { item: "review", reason: "stalled", session: REVIEWER, next: "message-session" },
      { item: "blocker", reason: "blocked", session: WORKER, next: "message-session" },
    ];
    assert.deepEqual([await attention(s, ids.one!), await attention(s, ids.two!)], [[review], [blocker]]);
    await s.workClaims.designate(s.project, LEAD, REVIEWS);
    const { session: _w, ...unnamed } = { ...blocker, next: "owner-decides" };
    assert.deepEqual([await attention(s, ids.one!), await attention(s, ids.two!)], [[review], [unnamed]]);
    assert.ok(!JSON.stringify((await s.read(LEAD)).tasks.map((t: any) => t.overseen)).includes(WORKER));
  }));

test("a leader is told to write to a session, or to offer a task that names nobody, only while the engine lets it", () =>
  within(async (s) => {
    const { ids } = await s.planned([task("one"), task("two")]);
    await blocks(s, { claim: await s.accept(ids.two!) });
    s.teamRuns.setAgent(ids.one!, null);
    s.workClaims.sweep();
    await s.workClaims.teamSettled();
    const next = async () => [(await attention(s, ids.one!))[0].next, (await attention(s, ids.two!))[0].next];
    assert.deepEqual(await next(), ["owner-decides", "message-session"], "only the owner offers tasks, unless they say otherwise");
    s.workClaims.setSettings(s.project, { mode: "ask", team: "ask", offers: "designated" });
    s.messaging.policy.update({ enabled: false });
    assert.deepEqual(await next(), ["offer-task", "owner-decides"]);
    s.messaging.policy.update({ enabled: true });
    assert.deepEqual(await next(), ["offer-task", "message-session"]);
    s.projects.approvePair(LEAD, WORKER2);
    const { revision } = s.workingState.task(ids.one!)!;
    await s.call(LEAD, "assign_task", { designation: s.leader, task: ids.one, revision, to: WORKER2 });
    assert.equal(await attention(s, ids.one!), null);
  }));

test("nobody but the run's leader is told, a leader that stalled itself isn't, and with Team off nothing of it is there", () =>
  within(async (s) => {
    const { ids } = await s.planned([task("one"), task("two", { agent: LEAD, reviewer: REVIEWER2 })]);
    const NEW = /needsAttention|attentionNote|blockerAnsweredBy/;
    await blocks(s, { claim: await s.accept(ids.one!) });
    await s.begin(LEAD);
    await s.end(LEAD);
    await s.play({});
    assert.deepEqual(s.workClaims.runTasks(s.teamRuns.openRun(s.project)!.id).find((t) => t.task === ids.two)!.listed?.reason, "stalled");
    const answer = await s.read(LEAD);
    assert.deepEqual([(await attention(s, ids.one!))?.length, await attention(s, ids.two!)], [1, null]);
    assert.match(answer.attentionNote, /Agent Connector's own word/);
    for (const session of [WORKER, REVIEWER, REVIEWER2, OTHER]) assert.doesNotMatch(JSON.stringify(await s.read(session)), NEW, session);
    await s.say("owner", WORKER);
    assert.match(JSON.stringify(await s.read(WORKER)), /"blockerAnsweredBy":"owner"/);
    for (const session of [LEAD, REVIEWER, OTHER]) assert.doesNotMatch(JSON.stringify(await s.read(session)), NEW, session);
    s.workClaims.setSettings(s.project, { mode: "ask", team: "off" });
    for (const session of [LEAD, WORKER]) assert.doesNotMatch(JSON.stringify(await s.read(session)), NEW, session);
  }));

// ---- a leader without the leader's view ----

for (const { reason, what, before, happens, shows, settled } of WAYS.filter((w) => w.to === LEAD))
  test(`${reason}, when ${what}: a leader whose identity isn't corroborated finds it in its answer, or isn't woken, and the owner is told that it wasn't`, () =>
    within(async (s) => {
      const c = await before(s);
      await s.quiet();
      s.trust.set(LEAD, "routing");
      await s.read(LEAD);
      const from = s.dispatched.length;
      const woken = () => s.dispatched.slice(from).filter((d) => d.to === LEAD && d.text.includes("team wake-up")).length;
      const taskOf = async () => (await s.read(LEAD)).tasks.find((t: any) => t.id === c.one);
      const listing = () => s.workClaims.runTasks(s.teamRuns.openRun(s.project)!.id).find((t) => t.task === c.one)?.listed;
      await happens(s, c);
      for (let i = 0; i < 3; i++) await s.tick();
      if (reason !== "task-stalled") {
        assert.equal(woken(), 1);
        // The task's status says that it is blocked, as to every session.
        if (reason === "task-blocked") assert.equal((await taskOf()).status, "blocked");
        else assert.deepEqual(PARTS[reason](await s.read(LEAD), await taskOf()), shows(c));
        return;
      }
      assert.deepEqual([woken(), (await taskOf()).overseen], [0, undefined], "its answer can't name it");
      assert.deepEqual([listing()?.id, listing()?.leaderUntold], [c.held, "identity"]);
      // A call of its own by which its identity is corroborated: from then it is told, once.
      s.trust.delete(LEAD);
      await s.ask(LEAD, "claim_task", { task: "none" });
      for (let i = 0; i < 3; i++) await s.tick();
      assert.deepEqual([woken(), listing()?.leaderUntold], [1, undefined]);
      const named = (await taskOf()).overseen.needsAttention.map(({ since: _s, ...item }: any) => item);
      assert.deepEqual(named, shows(c));
      for (let i = 0; i < 3; i++) await s.tick();
      assert.equal(woken(), 1);
      await settled(s, c);
    }));

test("a leader whose identity is corroborated by the very read that names what it wasn't told isn't woken for that", () =>
  within(async (s) => {
    const { ids } = await s.planned([task("one")]);
    const claim = await s.accept(ids.one!);
    await s.quiet();
    s.trust.set(LEAD, "routing");
    await s.read(LEAD);
    await s.call(WORKER, "release_task", { claim, reason: "Not now." });
    await s.tick();
    const from = s.dispatched.length;
    s.trust.delete(LEAD);
    assert.equal((await attention(s, ids.one!)).length, 1);
    for (let i = 0; i < 3; i++) await s.tick();
    assert.deepEqual([s.dispatched.length - from, s.causes("task-stalled").map((x) => x.state)], [0, ["seen"]]);
  }));

test("a leader whose role doesn't reach a task isn't woken for what only the leader's view names of it, and is once it does", () =>
  within(async (s) => {
    const { ids } = await s.planned([task("one")]);
    const claim = await s.accept(ids.one!);
    await s.quiet();
    await s.call(WORKER, "release_task", { claim, reason: "Not now." });
    s.db.prepare("UPDATE work_task_scopes SET suspended = 1, scope = (SELECT id FROM workstreams LIMIT 1), identity = 'another folder'").run();
    const from = s.dispatched.length;
    for (let i = 0; i < 2; i++) await s.tick();
    const listing = () => s.workClaims.runTasks(s.teamRuns.openRun(s.project)!.id).find((t) => t.task === ids.one)?.listed;
    assert.deepEqual([await attention(s, ids.one!), s.dispatched.length - from, listing()?.leaderUntold], [null, 0, "role"]);
    s.db.prepare("UPDATE work_task_scopes SET suspended = 0, scope = '', identity = NULL").run();
    for (let i = 0; i < 3; i++) await s.tick();
    assert.deepEqual([(await attention(s, ids.one!))?.length, s.dispatched.length - from, listing()?.leaderUntold], [1, 1, undefined]);
  }));
