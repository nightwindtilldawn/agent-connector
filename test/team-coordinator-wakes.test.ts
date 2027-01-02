// Waking the project's coordinator (src/team-coordinator-wakes.ts; docs/team-autonomy.md, "Waking the coordinator"),
// in the engine as src/compose.ts composes it: the real messenger, wake-ups, runs and coordination on a ledger this
// version makes. These tests hold that nothing wakes it until the owner says so for a run, that it is woken only for a
// decision of its own that waits, once, and on that run's turns alone, that a session that read a decision isn't woken
// for it, and that whatever the owner takes back stops a wake-up at every step of its way.
import "./team/homes.ts";
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import type { CoordinatorWakeups, TeamWake, WakeReason } from "../src/api-types.ts";
import { COORDINATOR_WAKE_REASONS, TEAM_DEFAULTS } from "../src/api-types.ts";
import { Billing } from "../src/billing.ts";
import { COORDINATOR_WAKE_TEXT, wakeText } from "../src/team-wakes.ts";
import { roleTemplates } from "../src/working-roles.ts";
import { engine, type EngineOptions, LEAD, OTHER, REVIEWER, type Setup, task, TEAM_LEADER, WORKER, WORKER2 } from "./team-engine.ts";

const DIRECTS = roleTemplates().find((r) => r.actions.includes("direct"))!.id;
/** The coordinator, and the leaders of two workstreams. */
const [COORD, AUTH, MOBILE] = [OTHER, LEAD, WORKER2];
const POWERS = { attention: {}, turns: {}, plans: { claimsWithoutAsking: true } };
const TOOLS = [
  "list_tasks",
  "claim_task",
  "report_progress",
  "release_task",
  "review_task",
  "propose_plan",
  "organize_sessions",
  "team_overview",
  "team_run",
  "team_coordinate",
  "send_message",
];

interface Ground {
  s: Setup;
  /** Two workstreams, each with its leader's run. */
  a: { scope: string; run: string; leader: string };
  b: { scope: string; run: string; leader: string };
  grant: (powers?: Record<string, unknown>, scope?: string[]) => number;
  allow: (run: string, coordinatorWakes: number, more?: Record<string, unknown>) => void;
  withdraw: (run: string) => void;
  ask: (of: "a" | "b", words?: string, kind?: string) => Promise<Record<string, any>>;
  /** The leader of the first workstream takes a request back. */
  takeBack: (asked: string) => Promise<Record<string, any>>;
  reading: () => Promise<Record<string, any>>;
  act: (act: string, fields?: Record<string, unknown>) => Promise<Record<string, any>>;
  wakes: () => TeamWake[];
  /** The wake-ups of the coordinator that left. */
  left: () => TeamWake[];
  used: (run: string) => number;
  /** Uses turns of a run, past the engine, until this many are left. */
  leave: (run: string, left: number) => void;
  /** Everything a pass does, a minute on, so that what was gathered is due. */
  pass: () => Promise<void>;
  /** Every delivery becomes a turn that reads its tasks, until none comes for two passes. */
  settles: () => Promise<void>;
  /** The coordinator's turn begins with what was delivered, reads its tool, and ends. */
  comes: (does?: () => Promise<unknown>) => Promise<void>;
  report: () => CoordinatorWakeups;
}

async function ground(t: TestContext, opts: EngineOptions & { turns?: number; granted?: boolean } = {}): Promise<Ground> {
  const s = await engine({ scope: "Auth", quickLooks: true, relayTools: TOOLS, ...opts });
  t.after(() => s.close());
  const turns = opts.turns ?? 10;
  s.teamRuns.setExecution(s.project, "workstreams", s.teamRuns.execution(s.project).revision);
  const target = (scope: string) => s.teamRuns.execution(s.project).targets.find((x) => x.scope === scope)!;
  const mobile = s.workstreams.apply({ action: "create", expectedRevision: s.workstreams.snapshot().revision, project: s.project, name: "Mobile" })
    .workstream as string;
  await s.workClaims.applyScope(
    s.workClaims.previewScope({ kind: "grant", project: s.project, scope: mobile, role: TEAM_LEADER, session: MOBILE, epoch: target(mobile).epoch }).token,
  );
  const begin = (scope: string) => {
    const { designation, epoch } = target(scope);
    const run = s.teamRuns.start(s.project, { goal: "Ship it.", scope, leader: designation, epoch, turnLimit: turns });
    return { scope, run: run.id, leader: designation as string };
  };
  const [a, b] = [begin(s.scope), begin(mobile)];
  const coordinator = (await s.workClaims.designate(s.project, COORD, DIRECTS)).designation;
  let n = 0;
  /** One call through a tool's own handler, with a grant that stands: a leader's and the coordinator's tools ask that too. */
  const tool = async (session: string, name: string, args: Record<string, unknown> = {}): Promise<Record<string, any>> => {
    s.pass(1000);
    const call = { principal: s.principal(session), integration: "test", args, idempotencyKey: `w${++n}`, meta: undefined };
    const answer = await s.tools.get(name)!.run({ ...call, grantExpiresAt: Date.now() + 600_000, transportCurrent: () => true } as never);
    await s.workClaims.teamSettled();
    return answer as Record<string, any>;
  };
  const done = async (session: string, name: string, args: Record<string, unknown> = {}) => {
    const answer = await tool(session, name, args);
    assert.notEqual(answer.ok, false, `${name}: ${JSON.stringify(answer)}`);
    return answer;
  };
  const g: Ground = {
    s,
    a,
    b,
    grant(powers = POWERS, scope = [a.scope, b.scope]) {
      const view = s.teamCoordination.view(s.project);
      const granted = s.teamCoordination.grant(s.project, {
        designation: view.coordinator?.designation ?? coordinator,
        objective: "Keep both moving.",
        scope,
        powers,
        minutes: 120,
        expected: view.version,
      });
      return granted.authority!.revision;
    },
    allow(run, coordinatorWakes, more = {}) {
      const { policy, why } = s.teamAutonomy.view(run);
      const standing = !!policy && why !== "withdrawn" && why !== "expired";
      s.teamAutonomy.owner({ action: "set", run, revision: policy?.revision ?? 0, standing, minutes: 600, coordinatorWakes, ...more });
    },
    withdraw: (run) => void s.teamAutonomy.owner({ action: "withdraw", run, revision: s.teamAutonomy.view(run).policy!.revision }),
    ask: (of, words = "We need four more turns.", kind = "turns") =>
      done(of === "a" ? AUTH : MOBILE, "team_run", {
        action: "ask-coordinator",
        run: g[of].run,
        designation: g[of].leader,
        kind,
        words,
        request: `q${++n}`,
      }),
    takeBack: (asked) => done(AUTH, "team_run", { action: "withdraw-request", run: a.run, designation: a.leader, asked }),
    reading: () => done(COORD, "team_coordinate"),
    act: (act, { seen, ...fields } = {}) =>
      tool(COORD, "team_coordinate", {
        act,
        request: `r${++n}`,
        reason: "It keeps the work moving.",
        seen: { authority: s.teamCoordination.view(s.project).authority!.revision, ...(seen as object) },
        ...fields,
      }),
    wakes: () => s.teamWakes.list(),
    left: () => s.teamWakes.list().filter((w) => w.recipient === COORD && w.sentAt !== null),
    used: (run) => s.teamRuns.run(run)!.turnsUsed,
    leave(run, left) {
      const member = s.db.prepare("SELECT session, epoch FROM team_membership WHERE run = ? LIMIT 1").get(run) as { session: string; epoch: number };
      const { turnLimit, turnsUsed } = s.teamRuns.run(run)!;
      for (let i = turnsUsed + 1; i <= turnLimit - left; i++) {
        const message = `turn-${run}-${i}`;
        s.db
          .prepare("INSERT INTO team_delivery_bindings(message, recipient, run, recipient_epoch, sender_epoch) VALUES (?, ?, ?, ?, 0)")
          .run(message, member.session, run, member.epoch);
        s.db
          .prepare("INSERT INTO team_turns(message, run, folder, state, reserved_at, handed_at) VALUES (?, ?, ?, 'reserved', ?, ?)")
          .run(message, run, s.folder, Date.now(), Date.now());
        // Long over: nothing of it is still on its way.
        s.db
          .prepare("INSERT INTO team_delivery_resolutions(message, run, session, resolved_at) VALUES (?, ?, ?, ?)")
          .run(message, run, member.session, Date.now());
      }
      s.coordinatorWakes.raise(run);
    },
    async pass() {
      s.pass(61_000);
      await s.timers();
    },
    async settles() {
      for (let quiet = 0; quiet < 2; quiet++) {
        await g.pass();
        for (; s.waiting.length; quiet = -1) await s.turn(s.waiting[0]!.to, s.read);
      }
    },
    comes: (does = g.reading) => s.turn(COORD, does),
    report: () => s.teamCoordination.view(s.project).wakeups!,
  };
  if (opts.granted !== false) g.grant();
  // Each run asks its leader for a plan: that is its own, and out of the way here.
  // Asked twice and with nothing done, neither is asked again.
  await g.settles();
  return g;
}
const causesOf = (g: Ground, recipient = COORD) => g.s.causes().filter((c) => c.recipient === recipient);
const told = (g: Ground) => causesOf(g).map((c) => [c.reason, c.state]);
const COORDINATES: readonly WakeReason[] = COORDINATOR_WAKE_REASONS;

test("nothing wakes the coordinator until the owner says so for a run, whatever waits for it", async (t) => {
  const g = await ground(t);
  const used = [g.used(g.a.run), g.used(g.b.run)];
  const asked = await g.ask("a");
  assert.equal(asked.wakesCoordinator.wakes, false);
  assert.match(asked.wakesCoordinator.why, /didn't allow this run to wake the coordinator/);
  await g.s.propose(g.a.run, [task("one")]);
  g.leave(g.b.run, 1);
  for (let i = 0; i < 3; i++) await g.pass();
  assert.deepEqual(causesOf(g), [], "no cause arises for a run whose owner didn't turn it on");
  assert.deepEqual(g.left(), []);
  assert.equal(g.used(g.a.run), used[0], "and nothing is charged");
  assert.equal("coordination" in (await g.s.read(COORD)), false, "list_tasks says what it always said");
  const { runs, coordinator, recent } = g.report();
  assert.deepEqual([runs, coordinator, recent], [[], 0, []]);
  // The default of a policy written without it is off as well.
  g.s.teamAutonomy.owner({ action: "set", run: g.a.run, revision: 0, standing: false, minutes: 60 });
  assert.equal(g.s.teamAutonomy.view(g.a.run).policy!.coordinatorWakes, 0);
  await g.pass();
  assert.deepEqual(causesOf(g), []);
});

test("a leader's request wakes the coordinator once, on a turn of the run that asked, and the answer wakes that leader", async (t) => {
  const g = await ground(t);
  g.allow(g.a.run, 3);
  const [a, b] = [g.used(g.a.run), g.used(g.b.run)];
  const asked = await g.ask("a");
  assert.deepEqual(asked.wakesCoordinator, { wakes: true, left: 3 });
  // It gathers for a minute first: a second request in that time goes along.
  await g.s.timers();
  assert.deepEqual(g.left(), []);
  assert.equal(g.wakes().find((w) => w.recipient === COORD)!.hold, "grouping");
  const second = await g.ask("a", "Put us before Mobile.", "order");
  await g.pass();
  const [wake] = g.left();
  assert.equal(g.left().length, 1, "two requests, one wake-up");
  assert.deepEqual(
    wake.causes.map((c) => c.reason),
    ["coordination-asked", "coordination-asked"],
  );
  assert.deepEqual([g.used(g.a.run), g.used(g.b.run)], [a + 1, b], "the run that asked pays one turn, and the other none");
  const sent = g.s.dispatched.filter((d) => d.to === COORD);
  assert.equal(sent.length, 1);
  assert.ok(sent[0].text.includes(wakeText(wake.id, true)), sent[0].text);
  assert.ok(!sent[0].text.includes("four more turns"), "no agent's words are in it");
  // It reads, answers both, and isn't woken again for either.
  await g.comes(async () => {
    const reading = await g.reading();
    assert.deepEqual(
      reading.requests.map((r: { asked: string }) => r.asked),
      [asked.asked, second.asked],
    );
    for (const r of reading.requests) assert.equal((await g.act("answer", { asked: r.asked, words: "Not now." })).ok, true);
  });
  assert.equal(g.wakes().find((w) => w.id === wake.id)!.state, "answered");
  for (let i = 0; i < 3; i++) await g.pass();
  assert.equal(g.left().length, 1);
  // The leader is told of the two answers with one wake-up, which its run pays for as for any other of its own.
  const told = g.wakes().filter((w) => w.recipient === AUTH && w.causes.some((c) => c.reason === "coordination-answered"));
  assert.equal(told.length, 1);
  assert.deepEqual(
    told[0].causes.map((c) => c.reason),
    ["coordination-answered", "coordination-answered"],
  );
  assert.equal(g.used(g.a.run), a + 2);
  await g.s.turn(AUTH, async () => {
    const { coordination } = await g.s.read(AUTH);
    assert.deepEqual(coordination.answers, [
      { asked: asked.asked, state: "answered" },
      { asked: second.asked, state: "answered" },
    ]);
    assert.match(coordination.next, /team_run/);
  });
  for (let i = 0; i < 3; i++) await g.pass();
  assert.equal(g.used(g.a.run), a + 2);
  assert.equal(g.used(g.b.run), b);
});

test("a plan an agent proposed wakes the coordinator only where its authority lets it approve that plan", async (t) => {
  const g = await ground(t, { granted: false });
  g.grant({ attention: {}, turns: {} });
  g.allow(g.a.run, 3);
  await g.s.propose(g.a.run, [task("one")]);
  await g.pass();
  assert.deepEqual(causesOf(g), [], "without the power for plans the decision is the owner's");
  // The owner gives that power: what waited is the coordinator's to decide now.
  g.grant();
  assert.deepEqual(
    causesOf(g).map((c) => c.reason),
    ["coordination-plan"],
  );
  await g.pass();
  assert.equal(g.left().length, 1);
  await g.comes(async () => {
    const reading = await g.reading();
    const [plan] = reading.plans;
    assert.equal(plan.mayDecide, true);
    const approved = await g.act("approve-plan", { plan: plan.plan, seen: { plan: plan.revision } });
    assert.equal(approved.ok, true, JSON.stringify(approved));
  });
  await g.pass();
  assert.equal(g.left().length, 1, "decided, so nothing waits");
  // A plan that gives the coordinator itself a part isn't its to approve: that waits for the owner, as before.
  g.allow(g.b.run, 3);
  const plan = { schema: "agent-plan/1", workstream: { existing: g.b.scope }, tasks: [task("two", { agent: COORD, reviewer: REVIEWER })] };
  const proposed = await g.s.ask(MOBILE, "propose_plan", {
    run: g.b.run,
    designation: g.b.leader,
    plan: { ...plan, schema: (await import("../src/api-types.ts")).PLAN_SCHEMA },
  });
  assert.notEqual(proposed.ok, false, JSON.stringify(proposed));
  for (let i = 0; i < 2; i++) await g.pass();
  assert.equal(causesOf(g).filter((c) => c.state === "waiting").length, 0);
  assert.equal(g.left().length, 1);
});

/** What keeps the coordinator from a decision for a while, and what lets it make it again. */
const KEPT: Array<[string, WakeReason, (g: Ground) => unknown, (g: Ground) => void, (g: Ground) => void]> = [
  [
    "a plan of a workstream the owner hid",
    "coordination-plan",
    (g) => g.s.propose(g.a.run, [task("one")]),
    (g) => void g.s.teamPlans.describeWorkstream(g.a.scope, { hideFromAgents: true }),
    (g) => void g.s.teamPlans.describeWorkstream(g.a.scope, { hideFromAgents: false }),
  ],
  [
    "a plan of a paused run",
    "coordination-plan",
    (g) => g.s.propose(g.a.run, [task("one")]),
    (g) => void g.s.teamRuns.pause(g.a.run),
    (g) => void g.s.teamRuns.resume(g.a.run),
  ],
  [
    "turns that only a paused run could give",
    "coordination-turns",
    (g) => g.leave(g.a.run, 2),
    (g) => void g.s.teamRuns.pause(g.b.run),
    (g) => void g.s.teamRuns.resume(g.b.run),
  ],
  [
    "a plan that names a session at work in another run",
    "coordination-plan",
    (g) => g.s.propose(g.a.run, [task("one", { agent: MOBILE })]),
    () => {},
    (g) => void g.s.teamRuns.stop(g.b.run),
  ],
  ["a request while everything is paused", "coordination-asked", (g) => g.ask("a"), (g) => void g.s.teamRuns.pauseAll(), (g) => void g.s.teamRuns.resumeAll()],
];
for (const [what, reason, arises, keeps, frees] of KEPT)
  for (const tool of ["team_coordinate", "list_tasks"])
    test(`${what} isn't settled by ${tool} naming it: it is told when it can be decided`, async (t) => {
      const g = await ground(t);
      g.allow(g.a.run, 3);
      await arises(g);
      keeps(g);
      await g.s.turn(COORD, async () => {
        if (tool === "team_coordinate") await g.reading();
        else assert.equal("coordination" in (await g.s.read(COORD)), false, "nothing it could do now");
      });
      assert.deepEqual(told(g), [[reason, "waiting"]]);
      assert.equal(g.left().length, 0);
      frees(g);
      for (let i = 0; i < 2; i++) await g.pass();
      assert.deepEqual(
        g.left().map((w) => w.causes.map((c) => c.reason)),
        [[reason]],
      );
    });

for (const [what, named] of [
  ["whose worker leads another run", { agent: MOBILE }],
  ["whose worker would review its own task", { agent: WORKER, reviewer: WORKER }],
] as const)
  test(`a plan ${what} can't be approved as it is written, so no turn is paid for it`, async (t) => {
    const g = await ground(t);
    g.allow(g.a.run, 3);
    await g.s.propose(g.a.run, [task("one", named)]);
    const before = g.used(g.a.run);
    for (let i = 0; i < 3; i++) await g.pass();
    assert.deepEqual([g.left().length, g.used(g.a.run)], [0, before]);
    // What the coordinator reads and what it may do say the same, and name nobody.
    await g.s.turn(COORD, async () => {
      const [plan] = (await g.reading()).plans;
      assert.deepEqual([plan.mayDecide, "tasks" in plan], [false, false]);
      assert.doesNotMatch(JSON.stringify(plan), new RegExp(`${MOBILE}|${WORKER}`));
      const refused = await g.act("approve-plan", { plan: plan.plan, seen: { plan: plan.revision } });
      assert.deepEqual([refused.code, refused.refused], ["plan-conflict", plan.why]);
    });
    // Its leader proposes one that can be: that is a decision.
    await g.s.propose(g.a.run, [task("one")]);
    for (let i = 0; i < 2; i++) await g.pass();
    assert.deepEqual(
      g.left().map((w) => w.causes.map((c) => c.reason)),
      [["coordination-plan"]],
    );
  });

test("a plan in a workstream the owner hid wakes nobody until it can be read", async (t) => {
  const g = await ground(t);
  g.allow(g.a.run, 3);
  await g.s.propose(g.a.run, [task("one")]);
  g.s.teamPlans.describeWorkstream(g.a.scope, { hideFromAgents: true });
  for (let i = 0; i < 3; i++) await g.pass();
  assert.equal(g.left().length, 0, "it couldn't be read, so there is nothing to decide");
  g.s.teamPlans.describeWorkstream(g.a.scope, { hideFromAgents: false });
  await g.pass();
  assert.deepEqual(
    g.left().map((w) => w.causes.map((c) => c.reason)),
    [["coordination-plan"]],
  );
  await g.comes(async () => {
    const [plan] = (await g.reading()).plans;
    assert.deepEqual(
      plan.tasks.map((t: { key: string }) => t.key),
      ["one"],
    );
  });
});

test("a run with its last two turns wakes the coordinator only while another run has turns to give", async (t) => {
  const g = await ground(t);
  g.allow(g.a.run, 5);
  g.leave(g.b.run, 0);
  g.leave(g.a.run, 2);
  await g.pass();
  assert.deepEqual(causesOf(g), [], "nobody could give one: the owner's page shows the limit, and nobody is woken");
  // The other run has turns again.
  const { turnLimit: limit } = g.s.teamRuns.run(g.b.run)!;
  g.s.teamRuns.setLimit(g.b.run, 20, { limit, revision: g.s.teamRuns.turnsRevision(g.s.project) });
  await g.pass();
  const [wake] = g.left();
  assert.deepEqual(
    wake.causes.map((c) => c.reason),
    ["coordination-turns"],
  );
  assert.equal(g.s.teamRuns.run(g.a.run)!.turnLimit - g.used(g.a.run), 1, "it cost one of the two");
  await g.comes(async () => {
    const reading = await g.reading();
    const moved = await g.act("move-turns", { from: g.b.run, to: g.a.run, turns: 4, seen: { turns: reading.turns.revision } });
    assert.equal(moved.ok, true, JSON.stringify(moved));
  });
  for (let i = 0; i < 3; i++) await g.pass();
  assert.equal(g.left().length, 1, "it has turns again, so nothing more waits");
  // At its very last turn that one pays for being told, and the run is then at its limit.
  g.leave(g.a.run, 1);
  await g.pass();
  assert.equal(g.left().length, 2);
  assert.equal(g.used(g.a.run), g.s.teamRuns.run(g.a.run)!.turnLimit);
  // With nothing left nobody is woken, and nothing goes past the limit.
  await g.comes(async () => undefined);
  await g.ask("a");
  for (let i = 0; i < 3; i++) await g.pass();
  assert.equal(g.left().length, 2);
  assert.equal(g.used(g.a.run), g.s.teamRuns.run(g.a.run)!.turnLimit);
});

const reviewed = (g: Ground, run: string) => ({
  limit: g.s.teamRuns.run(run)!.turnLimit,
  revision: g.s.teamRuns.turnsRevision(g.s.project),
});
for (const [what, gives] of [
  ["the owner raises the other run's limit", (g) => g.s.teamRuns.setLimit(g.b.run, 20, reviewed(g, g.b.run))],
  [
    "a turn of the other run is given back",
    (g) => {
      const message = g.s.db.prepare("SELECT message FROM team_turns WHERE run = ? AND state IN ('reserved', 'used') LIMIT 1").get(g.b.run)!.message;
      g.s.teamRuns.limiter.settled!(message as string, "refused", Date.now());
    },
  ],
  [
    "a run begins in a workstream the authority covers",
    (g) => {
      g.s.teamRuns.stop(g.b.run);
      const { designation, epoch } = g.s.teamRuns.execution(g.s.project).targets.find((x) => x.scope === g.b.scope)!;
      g.s.teamRuns.start(g.s.project, { goal: "More.", scope: g.b.scope, leader: designation, epoch, turnLimit: 9 });
    },
  ],
] as Array<[string, (g: Ground) => void]>)
  test(`a run that is short, with nobody to help it, is told of in the write in which ${what}`, async (t) => {
    const g = await ground(t);
    // Both are down to what they used and a little, by the owner's limits alone.
    g.s.teamRuns.setLimit(g.b.run, g.used(g.b.run), reviewed(g, g.b.run));
    g.s.teamRuns.setLimit(g.a.run, g.used(g.a.run) + 2, reviewed(g, g.a.run));
    g.allow(g.a.run, 3);
    for (let i = 0; i < 2; i++) await g.pass();
    assert.deepEqual(told(g), [], "nobody has a turn to give");
    // One that is undone leaves nothing behind.
    g.s.db.exec("BEGIN IMMEDIATE");
    gives(g);
    assert.deepEqual(told(g), [["coordination-turns", "waiting"]]);
    g.s.db.exec("ROLLBACK");
    assert.deepEqual(told(g), []);
    gives(g);
    assert.deepEqual(told(g), [["coordination-turns", "waiting"]]);
    // A new run's leader is asked for its plan as well, in the same folder: one goes after the other.
    await g.settles();
    assert.deepEqual([g.left().length, told(g)], [1, [["coordination-turns", "seen"]]]);
  });

test("a run the owner leaves its last two turns is told of while another has some", async (t) => {
  const g = await ground(t);
  g.allow(g.a.run, 3);
  g.s.teamRuns.setLimit(g.a.run, g.used(g.a.run) + 2, reviewed(g, g.a.run));
  assert.deepEqual(told(g), [["coordination-turns", "waiting"]]);
});

test("what the coordinator's own move leaves a run with is no reason to wake it", async (t) => {
  const g = await ground(t);
  g.allow(g.a.run, 5);
  g.allow(g.b.run, 5);
  await g.ask("a");
  await g.pass();
  await g.comes(async () => {
    const reading = await g.reading();
    const [asked] = reading.requests;
    const spare = g.s.teamRuns.run(g.b.run)!.turnLimit - g.used(g.b.run) - 2;
    const moved = await g.act("move-turns", { from: g.b.run, to: g.a.run, turns: spare, seen: { turns: reading.turns.revision } });
    assert.equal(moved.ok, true, JSON.stringify(moved));
    await g.act("answer", { asked: asked.asked, words: "Moved." });
  });
  assert.equal(g.s.teamRuns.run(g.b.run)!.turnLimit - g.used(g.b.run), 2);
  for (let i = 0; i < 3; i++) await g.pass();
  assert.deepEqual(
    causesOf(g).map((c) => c.reason),
    ["coordination-asked"],
  );
  assert.equal(g.left().length, 1);
});

test("a run at the most turns a run may have doesn't pay for a decision that could give it none", async (t) => {
  const g = await ground(t, { turns: 1000 });
  g.allow(g.a.run, 3);
  const used = g.s.db.prepare("SELECT turns_used AS n FROM team_runs WHERE id = ?").get(g.a.run)!.n as number;
  g.leave(g.a.run, 2);
  assert.ok(used < 998);
  for (let i = 0; i < 3; i++) await g.pass();
  assert.deepEqual(causesOf(g), []);
  assert.equal(g.used(g.a.run), 998, "its last two turns are its own");
  // Below that it can be given some, so there is something to decide.
  g.s.teamRuns.setLimit(g.a.run, 999, { limit: 1000, revision: g.s.teamRuns.turnsRevision(g.s.project) });
  assert.deepEqual(
    causesOf(g).map((c) => c.reason),
    ["coordination-turns"],
  );
});

test("a coordinator at work isn't sent a second prompt: its next answer names what came, and nobody pays for that", async (t) => {
  const g = await ground(t);
  g.allow(g.a.run, 5);
  g.allow(g.b.run, 5);
  const [a, b] = [g.used(g.a.run), g.used(g.b.run)];
  const first = await g.ask("a");
  await g.pass();
  assert.equal(g.left().length, 1);
  await g.s.begin(COORD);
  await g.reading();
  // While it works, both leaders ask. It is busy, so nothing is sent.
  const later = [await g.ask("a", "And a decision.", "decision"), await g.ask("b", "A dependency.", "dependency")].map((r) => r.asked);
  await g.pass();
  assert.equal(g.left().length, 1);
  // The answer to its own next act names both, by id.
  const answered = await g.act("answer", { asked: first.asked, words: "Done." });
  assert.equal(answered.ok, true);
  assert.deepEqual(answered.coordination.requests, later);
  for (const asked of later) await g.act("answer", { asked, words: "Done." });
  await g.s.end(COORD);
  await g.settles();
  assert.equal(g.left().length, 1, "it was told in its own turn");
  // One turn each for being told of their answers, and the one wake-up.
  assert.equal(g.used(g.b.run), b + 1);
  assert.equal(g.used(g.a.run), a + 2);
  const { withoutWake, coordinator } = g.report();
  assert.equal(coordinator, 1);
  assert.ok(withoutWake >= 2, `${withoutWake}`);
});

test("what it never read in its turn is sent after it, and list_tasks tells it as well", async (t) => {
  const g = await ground(t);
  g.allow(g.a.run, 5);
  await g.s.begin(COORD);
  const asked = await g.ask("a");
  for (let i = 0; i < 2; i++) await g.pass();
  assert.deepEqual(g.left(), []);
  assert.equal(g.wakes().find((w) => w.recipient === COORD)!.hold, "busy");
  await g.s.end(COORD);
  await g.pass();
  assert.equal(g.left().length, 1);
  await g.comes(async () => {
    const { coordination } = await g.s.read(COORD);
    assert.deepEqual(coordination.requests, [asked.asked]);
    assert.match(coordination.next, /team_coordinate/);
  });
  for (let i = 0; i < 3; i++) await g.pass();
  assert.equal(g.left().length, 1, "reading it in list_tasks settles it");
});

test("each run pays for its own: one that can't holds up nobody, and one read settles what waits in every run", async (t) => {
  const g = await ground(t);
  g.allow(g.a.run, 5);
  g.allow(g.b.run, 5);
  await g.ask("a");
  await g.ask("b");
  const [a, b] = [g.used(g.a.run), g.used(g.b.run)];
  // The run that asked first is paused. The other's wake-up goes, on its own turn.
  g.s.teamRuns.pause(g.a.run);
  await g.pass();
  assert.deepEqual(
    g.left().map((w) => w.run),
    [g.b.run],
  );
  assert.deepEqual([g.used(g.a.run), g.used(g.b.run)], [a, b + 1]);
  g.s.teamRuns.resume(g.a.run);
  // It reads everything at once: the first run pays nothing for what the second's wake-up already showed.
  await g.comes();
  for (let i = 0; i < 3; i++) await g.pass();
  assert.equal(g.left().length, 1);
  assert.deepEqual([g.used(g.a.run), g.used(g.b.run)], [a, b + 1]);
});

test("with no session left in any run, what was asked still goes as a coordinator's wake-up, on the run that asked", async (t) => {
  const g = await ground(t);
  g.allow(g.a.run, 5);
  await g.ask("a");
  // Both leaders' roles end: nobody takes part in a run now, and the request stays with its run.
  for (const { leader, scope } of [g.a, g.b])
    await g.s.workClaims.applyScope(g.s.workClaims.previewScope({ kind: "remove", project: g.s.project, scope, designation: leader }).token);
  assert.equal(g.s.db.prepare("SELECT 1 FROM team_membership WHERE run IS NOT NULL").get(), undefined);
  const before = g.used(g.a.run);
  await g.pass();
  const [wake] = g.left();
  assert.deepEqual([wake?.run, wake?.causes.map((c) => c.reason), g.used(g.a.run)], [g.a.run, ["coordination-asked"], before + 1]);
  assert.ok(g.s.dispatched.some((d) => d.to === COORD && d.text.includes(wakeText(wake!.id, true))));
});

test("the owner's number is the most a run pays for, and raising it lets what waited go", async (t) => {
  const g = await ground(t);
  g.allow(g.a.run, 1);
  await g.ask("a");
  await g.pass();
  assert.equal(g.left().length, 1);
  await g.comes();
  const more = await g.ask("a", "And this.", "decision");
  assert.deepEqual([more.wakesCoordinator.wakes, more.wakesCoordinator.left], [false, 0]);
  assert.match(more.wakesCoordinator.why, /used every wake-up/);
  for (let i = 0; i < 3; i++) await g.pass();
  assert.equal(g.left().length, 1, "the number is used up");
  // Storage holds the same, whoever writes.
  assert.throws(() => g.allow(g.a.run, 21), /limits/);
  g.allow(g.a.run, 2);
  await g.pass();
  assert.equal(g.left().length, 2);
  assert.deepEqual(
    g.report().runs.map((r) => [r.run, r.allowed, r.used, r.waiting]),
    [[g.a.run, 2, 2, 0]],
  );
});

/** Each thing that takes the ground of a wake-up away, done at the last moment before its handoff. */
const TAKEN: Record<string, (g: Ground, asked: string) => unknown> = {
  "the run's policy is withdrawn": (g) => g.withdraw(g.a.run),
  "the policy is written again without it": (g) => g.allow(g.a.run, 0),
  "the authority is withdrawn": (g) => g.s.teamCoordination.withdraw(g.s.project, g.s.teamCoordination.view(g.s.project).version),
  "the authority is replaced": (g) => g.grant(),
  "the authority no longer covers the workstream": (g) => g.grant(POWERS, [g.b.scope]),
  "the coordinator is removed": (g) => g.s.workClaims.removeDesignation(g.s.teamCoordination.view(g.s.project).coordinator!.designation),
  "the leader takes the request back": (g, asked) => g.takeBack(asked),
  "the run is paused": (g) => g.s.teamRuns.pause(g.a.run),
  "everything is paused": (g) => g.s.teamRuns.pauseAll(),
  "the run ends": (g) => g.s.teamRuns.stop(g.a.run),
  "Team is turned off": (g) => g.s.workClaims.setSettings(g.s.project, { mode: "ask", team: "off" }),
};
for (const [what, take] of Object.entries(TAKEN))
  test(`between the decision and the handoff ${what}: nothing is handed over, and the turn is given back`, async (t) => {
    const g = await ground(t);
    g.allow(g.a.run, 3);
    const used = g.used(g.a.run);
    const { asked } = await g.ask("a");
    let once = true;
    g.s.during.proof = async () => {
      if (!once) return;
      once = false;
      assert.equal(g.used(g.a.run), used + 1, "its turn was reserved by then");
      await take(g, asked);
    };
    await g.pass();
    assert.equal(once, false, "the send got as far as its proof");
    assert.deepEqual(
      g.s.dispatched.filter((d) => d.to === COORD),
      [],
      "nothing was handed to the session",
    );
    assert.equal(g.used(g.a.run), used);
    assert.deepEqual(
      g.left().filter((w) => w.state !== "refused"),
      [],
    );
  });

test("a stop that passes lets the wake-up go afterwards, and one that doesn't drops what it was for", async (t) => {
  const g = await ground(t);
  g.allow(g.a.run, 3);
  g.s.teamRuns.pauseAll();
  g.s.teamRuns.resumeAll();
  await g.ask("a");
  g.s.teamRuns.pauseAll();
  for (let i = 0; i < 2; i++) await g.pass();
  assert.deepEqual(g.left(), []);
  assert.equal(causesOf(g)[0].state, "waiting", "everything is paused: it waits");
  g.s.teamRuns.resumeAll();
  await g.pass();
  assert.equal(g.left().length, 1);
  await g.comes();
  // The owner turns it off while another waits, and on again: it is told then.
  await g.ask("a", "And this.", "decision");
  g.withdraw(g.a.run);
  for (let i = 0; i < 2; i++) await g.pass();
  assert.equal(causesOf(g).at(-1)!.state, "dropped");
  assert.equal(g.left().length, 1);
  g.allow(g.a.run, 3);
  assert.equal(causesOf(g).at(-1)!.state, "waiting");
  await g.pass();
  assert.equal(g.left().length, 2);
  // Time passes the policy: what comes after wakes nobody.
  await g.comes();
  g.s.pass(601 * 60_000);
  await g.s.timers();
  assert.equal(g.s.teamAutonomy.view(g.a.run).why, "expired");
});

test("the provider's billing setting decides for the coordinator as for anybody: until the owner allows it nothing leaves or is charged", async (t) => {
  const g = await ground(t, { providerManaged: true });
  const billing = new Billing(g.s.db);
  g.allow(g.a.run, 5);
  await g.ask("a");
  for (let i = 0; i < 3; i++) await g.pass();
  const waits = () => g.wakes().find((w) => w.recipient === COORD && w.state === "waiting");
  assert.deepEqual([waits()?.hold, g.used(g.a.run), g.left().length], ["billing", 0, 0]);
  assert.deepEqual(
    g.report().runs.map((r) => [r.used, r.waiting, r.hold]),
    [[0, 1, "billing"]],
  );
  const all = g.s.integrations.all();
  const change = {
    provider: "test",
    revision: billing.view(all).revision,
    rule: { mode: "provider", monthlyCents: 0, taskCents: 0, stopPercent: 80, sources: [] },
    acceptProviderBilling: true,
  };
  assert.equal(billing.change({ kind: "user" }, change, all), undefined);
  await g.settles();
  assert.equal(g.left().length, 1);
});

test("a coordinator whose access the owner takes away is told nothing, and no run pays", async (t) => {
  const g = await ground(t);
  g.allow(g.a.run, 5);
  await g.ask("a");
  const before = g.used(g.a.run);
  const [agent, sessionId] = COORD.split(":") as [string, string];
  g.s.access.revoke({ kind: "session", agent, sessionId });
  for (let i = 0; i < 3; i++) await g.pass();
  assert.deepEqual([g.left().length, g.used(g.a.run)], [0, before]);
});

test("storage refuses to charge a run for waking somebody who isn't its coordinator, or past what its owner allowed", async (t) => {
  const g = await ground(t);
  g.allow(g.a.run, 3);
  await g.ask("a");
  await g.pass();
  const [wake] = g.left();
  const bound = g.s.db.prepare("SELECT run, single_run, attend_run, attend_wake, attend_revision FROM team_delivery_bindings WHERE message = ?");
  assert.deepEqual({ ...bound.get(wake.messageId) }, { run: null, single_run: null, attend_run: g.a.run, attend_wake: wake.id, attend_revision: 1 });
  assert.equal(g.s.db.prepare("SELECT 1 FROM team_membership WHERE session = ? AND run IS NOT NULL").get(COORD), undefined, "being woken is no part in a run");
  const turn = (message: string, run: string) =>
    g.s.db
      .prepare("INSERT INTO team_turns(message, run, folder, state, reserved_at, handed_at) VALUES (?, ?, ?, 'reserved', ?, ?)")
      .run(message, run, g.s.folder, Date.now(), Date.now());
  // The same wake-up charged to another run, and a made-up message with and without the words of a real one.
  assert.throws(() => turn(wake.messageId!, g.b.run), /original run and recipient/);
  const bind = g.s.db.prepare(
    "INSERT INTO team_delivery_bindings(message, recipient, run, recipient_epoch, sender_epoch, attend_run, attend_wake, attend_revision) VALUES (?, ?, NULL, 0, 0, ?, ?, ?)",
  );
  bind.run("forged-1", WORKER, g.a.run, wake.id, 1);
  assert.throws(() => turn("forged-1", g.a.run), /original run and recipient/);
  bind.run("forged-2", COORD, g.a.run, wake.id, 1);
  assert.throws(() => turn("forged-2", g.a.run), /original run and recipient/, "the wake-up has its own message already");
  bind.run("forged-3", COORD, g.a.run, "w-000000000000", 1);
  assert.throws(() => turn("forged-3", g.a.run), /original run and recipient/);
  // All three columns or none, and only where nobody of a run sent it.
  assert.throws(() =>
    g.s.db
      .prepare("INSERT INTO team_delivery_bindings(message, recipient, recipient_epoch, sender_epoch, attend_run) VALUES ('half', ?, 0, 0, ?)")
      .run(COORD, g.a.run),
  );
});

test("an ordinary message to the coordinator is charged to no run, and nobody in a run reaches it unasked", async (t) => {
  const g = await ground(t);
  g.allow(g.a.run, 3);
  const [a, b] = [g.used(g.a.run), g.used(g.b.run)];
  await g.s.writes(COORD, "How is it going?");
  assert.deepEqual([g.used(g.a.run), g.used(g.b.run)], [a, b]);
  assert.equal(
    g.s.db.prepare("SELECT 1 FROM team_delivery_bindings WHERE recipient = ? AND attend_run IS NOT NULL").get(COORD),
    undefined,
    "only its wake-up names a run that pays",
  );
  // A leader's own message goes where it went before: a run's session can't write outside its run.
  g.s.projects.approvePair(AUTH, COORD);
  const refused = await g.s.ask(AUTH, "send_message", { to: COORD, text: "Can you look?" });
  assert.notEqual(refused.state, "queued", JSON.stringify(refused));
  assert.deepEqual([g.used(g.a.run), g.used(g.b.run)], [a, b]);
});

test("one that definitely didn't arrive gives its turn and its place back, and one nobody can tell of keeps both", async (t) => {
  const g = await ground(t);
  g.allow(g.a.run, 1);
  const used = g.used(g.a.run);
  g.s.answers.set(COORD, "uncertain");
  await g.ask("a");
  await g.pass();
  const [wake] = g.left().length ? g.left() : g.wakes().filter((w) => w.recipient === COORD);
  assert.equal(wake.state, "uncertain");
  assert.equal(g.used(g.a.run), used + 1);
  assert.deepEqual(
    g.report().runs.map((r) => r.used),
    [1],
  );
  assert.equal(g.report().unmeasured, 1, "what it used isn't known");
  await g.ask("a", "And this.", "decision");
  for (let i = 0; i < 3; i++) await g.pass();
  assert.equal(g.s.dispatched.filter((d) => d.to === COORD).length, 1, "never sent again, and no other while it may have arrived");
});

test("a restart between the event and the send loses nothing and sends nothing twice", async (t) => {
  const g = await ground(t);
  g.allow(g.a.run, 3);
  await g.ask("a");
  await g.s.restart();
  await g.pass();
  assert.equal(g.left().length, 1);
  await g.s.restart();
  for (let i = 0; i < 3; i++) await g.pass();
  assert.equal(g.s.dispatched.filter((d) => d.to === COORD).length, 1);
});

test("progress, notes and finished tasks never wake the coordinator", async (t) => {
  const g = await ground(t, { turns: 40 });
  g.allow(g.a.run, 5);
  await g.s.propose(g.a.run, [task("one", { agent: WORKER, reviewer: REVIEWER })]);
  await g.pass();
  await g.comes(async () => {
    const [plan] = (await g.reading()).plans;
    await g.act("approve-plan", { plan: plan.plan, seen: { plan: plan.revision } });
  });
  await g.s.workClaims.teamSettled();
  const before = g.left().length;
  const { one } = g.s.idsOf(g.a.run);
  const claim = await g.s.accept(one);
  for (const note of ["Started.", "Half done.", "Nearly."]) {
    await g.s.call(WORKER, "report_progress", { claim, note });
    await g.pass();
  }
  await g.s.call(WORKER, "report_progress", { claim, progress: "blocked", blocker: "I need the key." });
  for (let i = 0; i < 3; i++) await g.pass();
  assert.equal(g.left().length, before);
  assert.deepEqual(
    causesOf(g).filter((c) => !COORDINATES.includes(c.reason)),
    [],
  );
});

// Found with real sessions on 2 January 2027: a leader asked the coordinator about its blocked worker, and was replaced for leaving it.
test("a leader that asks the coordinator about a blocked task left nothing: it is told again, and may be replaced, only once the answer is there and no longer with the owner", async (t) => {
  const g = await ground(t, { turns: 60 });
  const { s } = g;
  g.allow(g.a.run, 9);
  await s.propose(g.a.run, [task("one", { agent: WORKER, reviewer: REVIEWER })]);
  await g.pass();
  await g.comes(async () => {
    const [plan] = (await g.reading()).plans;
    await g.act("approve-plan", { plan: plan.plan, seen: { plan: plan.revision } });
  });
  await s.workClaims.teamSettled();
  const { one } = s.idsOf(g.a.run);
  const claim = await s.accept(one!);
  await g.settles();
  /** How often the leader was told of the blocker, after so many passes in which it reads whatever reaches it. */
  const told = async (passes: number) => {
    for (let i = 0; i < passes; i++) {
      await g.pass();
      for (const w of [...s.waiting]) if (w.to === AUTH) await s.turn(AUTH, s.read);
    }
    return s.teamWakes.list().filter((w) => w.recipient === AUTH && w.sentAt !== null && w.causes.some((c) => c.reason === "task-blocked")).length;
  };
  const stalled = () => s.workClaims.leaderStalled(g.a.run) !== null;
  await s.call(WORKER, "report_progress", { claim, progress: "blocked", blocker: "May it drop old clients?" });
  for (let i = 0; i < 5 && !s.waiting.some((w) => w.to === AUTH); i++) await g.pass();
  let asked = "";
  await s.turn(AUTH, async () => {
    await s.read(AUTH);
    asked = (await g.ask("a", `Task ${one} is blocked: may it drop old clients?`, "decision")).asked;
  });
  // It is the coordinator's now, and the leader isn't told of it again.
  assert.deepEqual([await told(8), stalled()], [1, false]);
  // The coordinator can't decide it either: it asks the owner, and says so. Then it is the owner's.
  // Meanwhile it asks the owner other things too, which have nothing to do with that and stay open: found by the fourth
  // independent review, where one of another run held this leader's reminder and its replacement for good.
  let about = "";
  await g.comes(async () => {
    await g.act("escalate", { run: g.b.run, limit: 300, words: "Mobile needs more turns." });
    await g.act("escalate", { words: "May Mobile change its colours?" });
    // Other tasks, whose ids begin with this one's.
    await g.act("escalate", { words: `May ${one}-later wait? And ${one}.later, ${one}--later and ${one}_later?` });
    const { escalation, says } = await g.act("escalate", { words: "May Auth drop old clients?" });
    about = escalation;
    assert.match(says, /name this escalation/);
    await g.act("answer", { asked, words: `I asked the owner (${escalation.slice(0, 8)}).` });
  });
  assert.deepEqual([await told(20), stalled()], [1, false]);
  // The owner decides. From here on the leader has what only it can do: it is told once more, and counts as stopped after that.
  s.teamCoordination.decide(s.project, { escalation: about, decision: "close" });
  assert.equal(s.teamCoordination.view(s.project).escalations.filter((e) => e.state === "open").length, 3);
  s.pass(1000);
  await s.turn(AUTH, s.read);
  assert.equal(await told(6), 2);
  assert.equal(stalled(), true);
});

test("a question to the coordinator that nobody answers is its leader's again after an hour, and one about another task never was this one's", async (t) => {
  const g = await ground(t, { turns: 60 });
  const { s } = g;
  // The coordinator is never woken here.
  g.allow(g.a.run, 0);
  await s.propose(g.a.run, [task("one", { agent: WORKER, reviewer: REVIEWER }), task("two", { agent: WORKER, reviewer: REVIEWER })]);
  await g.comes(async () => {
    const [plan] = (await g.reading()).plans;
    await g.act("approve-plan", { plan: plan.plan, seen: { plan: plan.revision } });
  });
  await s.workClaims.teamSettled();
  const { one, two } = s.idsOf(g.a.run);
  const claim = await s.accept(one!);
  await g.settles();
  await s.call(WORKER, "report_progress", { claim, progress: "blocked", blocker: "May it drop old clients?" });
  for (let i = 0; i < 5 && !s.waiting.some((w) => w.to === AUTH); i++) await g.pass();
  const sent = () => s.teamWakes.list().filter((w) => w.recipient === AUTH && w.sentAt !== null && w.causes.some((c) => c.reason === "task-blocked")).length;
  const minutes = async (n: number) => {
    for (let i = 0; i < n; i++) {
      await g.pass();
      for (const w of [...s.waiting]) if (w.to === AUTH) await s.turn(AUTH, s.read);
    }
    return sent();
  };
  const stalled = () => s.workClaims.leaderStalled(g.a.run) !== null;
  const asks = (words: string) =>
    s.turn(AUTH, async () => {
      await s.read(AUTH);
      await g.ask("a", words, "decision");
    });
  await asks(`What about ${two}?`);
  assert.deepEqual([await minutes(6), stalled()], [2, true]);
  await asks(`Task ${one} is blocked: may it drop old clients?`);
  assert.equal(stalled(), false);
  await minutes(50);
  await s.turn(AUTH, s.read);
  await minutes(15);
  assert.equal(stalled(), false, "an hour is over, and it had no turn since");
  await s.turn(AUTH, s.read);
  assert.deepEqual([await minutes(1), stalled()], [2, true]);
});

for (const how of ["it is reported again", "it is a circle and the question names one task of it"] as const)
  test(`a question to the coordinator about a blocker stands as long as that does, also when ${how}`, async (t) => {
    const circle = how.startsWith("it is a circle");
    const g = await ground(t, { turns: 60 });
    const { s } = g;
    g.allow(g.a.run, 0);
    await s.propose(g.a.run, [task("one", { agent: WORKER, reviewer: REVIEWER }), task("two", { agent: WORKER, reviewer: REVIEWER })]);
    await g.comes(async () => {
      const [plan] = (await g.reading()).plans;
      await g.act("approve-plan", { plan: plan.plan, seen: { plan: plan.revision } });
    });
    await s.workClaims.teamSettled();
    const { one, two } = s.idsOf(g.a.run) as { one: string; two: string };
    const claims = { [one]: await s.accept(one), [two]: await s.accept(two) };
    await g.settles();
    const blocked = (of: string, on?: string) =>
      s.call(WORKER, "report_progress", { claim: claims[of], progress: "blocked", blocker: "Which comes first?", ...(on && { blockedOn: on }) });
    await blocked(one, circle ? two : undefined);
    if (circle) await blocked(two, one);
    for (let i = 0; i < 5 && !s.waiting.some((w) => w.to === AUTH); i++) await g.pass();
    await s.turn(AUTH, async () => {
      await s.read(AUTH);
      await g.ask("a", `${one} is blocked. Which comes first?`, "decision");
    });
    s.pass(1000);
    if (!circle) await s.turn(WORKER, async () => void (await blocked(one)));
    for (let i = 0; i < 10; i++) {
      await g.pass();
      for (const w of [...s.waiting]) if (w.to !== COORD) await s.turn(w.to, s.read);
    }
    const told = s.teamWakes.list().filter((w) => w.recipient === AUTH && w.sentAt !== null && w.causes.some((c) => c.reason === "task-blocked"));
    assert.deepEqual([told.length, s.workClaims.leaderStalled(g.a.run)], [1, null]);
  });

/** What the coordinator's own log says a request of it used. */
const usageOf = (g: Ground) => (key: string, at: number, input: number, cached: number, written: number, output: number) =>
  g.s.db
    .prepare(
      "INSERT INTO events(key, session, agent, model, at, input, output, reasoning, cache_read, cache_write) VALUES (?, ?, 'test', 'm', ?, ?, ?, 0, ?, ?)",
    )
    .run(key, COORD, at, input, output, cached, written);

test("the owner's view counts wake-ups and their tokens, and says what it couldn't measure", async (t) => {
  const g = await ground(t);
  g.allow(g.a.run, 5);
  const usage = usageOf(g);
  // A turn of its own before: none of it is the wake-up's.
  await g.s.turn(COORD, async () => usage("before", Date.now(), 9000, 9000, 9000, 9000));
  await g.ask("a");
  await g.pass();
  assert.deepEqual([g.report().coordinator, g.report().unmeasured], [1, 1], "its turn isn't over");
  await g.comes(async () => {
    usage("one", Date.now(), 100, 20_000, 300, 50);
    await g.reading();
    usage("two", Date.now(), 10, 21_000, 0, 70);
  });
  // And one after it, which somebody else began.
  await g.s.turn(COORD, async () => usage("after", Date.now(), 7000, 7000, 7000, 7000));
  const first = g.report();
  assert.deepEqual(first.tokens, { input: 410, cached: 41_000, output: 120 });
  assert.deepEqual([first.coordinator, first.leaders, first.unmeasured, first.hours], [1, 0, 0, 24]);
  assert.deepEqual(
    first.recent.map((w) => [w.answer, w.reasons, w.state, w.tokens]),
    [[false, ["coordination-asked"], "answered", { input: 410, cached: 41_000, output: 120 }]],
  );
  // A turn whose client reports no usage is not measured, and isn't counted as nothing.
  await g.ask("a", "And this.", "decision");
  await g.pass();
  await g.comes();
  const second = g.report();
  assert.deepEqual([second.coordinator, second.unmeasured, second.recent[0].tokens], [2, 1, null]);
  assert.deepEqual(second.tokens, first.tokens);
  // A day later the count starts again, and what the run paid for over its life stays.
  g.s.pass(25 * 3600_000);
  assert.deepEqual([g.report().coordinator, g.report().runs.map((r) => r.used)], [0, [2]]);
});

// Claude Code's log has no end for a turn: its record stays open until the session's next one, which may never come.
test("a turn whose log never says it ended is measured as soon as its client is seen idle", async (t) => {
  const g = await ground(t);
  g.allow(g.a.run, 3);
  g.s.unended.add(COORD);
  const usage = usageOf(g);
  await g.ask("a");
  await g.pass();
  await g.comes(async () => {
    usage("one", Date.now(), 100, 20_000, 300, 50);
    await g.reading();
  });
  const record = () => g.s.db.prepare("SELECT ended, idle_at FROM turn_records WHERE session = ? ORDER BY id DESC LIMIT 1").get(COORD)!;
  assert.deepEqual({ ...record() }, { ended: null, idle_at: null });
  assert.deepEqual([g.report().unmeasured, g.report().recent[0].tokens], [1, null], "nobody has seen that it is over");
  const looks = async () => {
    for (let i = 0; i < 4; i++) {
      g.s.pass(11_000);
      await g.s.timers();
    }
  };
  await looks();
  assert.equal(record().ended, null);
  assert.ok(Number(record().idle_at) > 0);
  assert.deepEqual([g.report().unmeasured, g.report().recent[0].tokens], [0, { input: 400, cached: 20_000, output: 50 }]);
  // It was at work in that turn after all: nothing is said until it is over.
  g.s.busy(COORD);
  await looks();
  assert.equal(record().idle_at, null);
  usage("two", Date.now(), 10, 21_000, 0, 70);
  assert.deepEqual([g.report().unmeasured, g.report().recent[0].tokens], [1, null]);
  g.s.leaves(COORD);
  await looks();
  assert.deepEqual([g.report().unmeasured, g.report().recent[0].tokens], [0, { input: 410, cached: 41_000, output: 120 }]);
});

test("two turns in a row, neither with an end in the log, are measured apart", async (t) => {
  const g = await ground(t);
  g.allow(g.a.run, 5);
  g.s.unended.add(COORD);
  const usage = usageOf(g);
  const began = () => Number(g.s.db.prepare("SELECT started_at FROM turn_records WHERE session = ? ORDER BY id DESC LIMIT 1").get(COORD)!.started_at);
  for (const [i, input] of [100, 400].entries()) {
    await g.ask("a", `Question ${i}.`, "decision");
    await g.pass();
    assert.equal(g.left().length, i + 1);
    await g.comes(async () => {
      // Right at its start: the same moment the turn before it is closed at.
      usage(`turn${i}`, began(), input, 0, 0, 10);
      await g.reading();
    });
    for (let n = 0; n < 4; n++) {
      g.s.pass(11_000);
      await g.s.timers();
    }
  }
  const { tokens, unmeasured, recent } = g.report();
  assert.deepEqual(
    recent.map((w) => w.tokens?.input),
    [400, 100],
  );
  assert.deepEqual([tokens, unmeasured], [{ input: 500, cached: 0, output: 20 }, 0]);
});

test("the coordinator's wake-up is a fixed text with its own id, and names the one tool it decides with", () => {
  assert.equal(COORDINATOR_WAKE_TEXT.split("{id}").length, 2);
  assert.equal(
    wakeText("w-1", true),
    "Agent Connector team wake-up w-1: a decision waits for this session as the project's coordinator. Call team_coordinate.",
  );
  assert.ok(TEAM_DEFAULTS.leaderDigestMs >= 60_000, "what it is woken for is gathered for a minute");
});
