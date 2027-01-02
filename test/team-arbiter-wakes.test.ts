// Waking an arbiter (src/team-arbiter-wakes.ts; docs/team-autonomy.md, "Waking an arbiter"), in the engine as
// src/compose.ts composes it: the real messenger, wake-ups, runs, claims and review rounds on a ledger this version
// makes. These tests hold that nothing wakes an arbiter until the owner says so for a run, that it is woken once for
// what it was asked, on that run's turns alone and without a part in the run, that the leader is told how the request
// ended, also when nobody did anything, and that whatever is taken back stops a wake-up at every step of its way.
import "./team/homes.ts";
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { ARBITER_WAKE_TEXT } from "../src/team-wakes.ts";
import { roleTemplates } from "../src/working-roles.ts";
import { engine, type EngineOptions, LEAD, OTHER, REVIEWER, REVIEWER2, REVIEWS, type Setup, task, TEAM_LEADER, WORKER, WORKER2 } from "./team-engine.ts";

const ARBITRATES = roleTemplates().find((r) => r.actions.includes("arbitrate"))!.id;
const ARBITER = OTHER;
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
  "send_message",
];
type Mode = "single" | "workstreams";
type Answer = Record<string, any>;

interface Ground {
  s: Setup;
  run: string;
  /** The tasks by their plan's key, each held after rounds without progress. */
  ids: Record<string, string>;
  arbiter: string;
  /** The owner's policy as the next revision, with review rounds on. */
  allow: (arbiterWakes: number, more?: Record<string, unknown>) => void;
  withdraw: () => void;
  /** The leader asks the arbiter to rule on a held task. */
  ask: (key: string, who?: string) => Promise<Answer>;
  /** One call of a session's own, whatever it answers. */
  tool: (session: string, name: string, args?: Record<string, unknown>) => Promise<Answer>;
  /** What the arbiter is asked to rule on, by its own tool. */
  reads: () => Promise<Answer>;
  rules: (arbitration: string) => Promise<Answer>;
  /** The wake-ups of a session that were sent. */
  left: (session?: string) => ReturnType<Setup["teamWakes"]["list"]>;
  handed: (session?: string) => Setup["dispatched"];
  used: () => number;
  /** Everything a pass does, a minute on, so that what was gathered is due. */
  pass: (times?: number) => Promise<void>;
  /** A session's turn begins with what was delivered to it, and does this. */
  comes: (session: string, does: () => Promise<unknown>) => Promise<void>;
  /** Everybody takes what comes to them and reads their tasks, until nothing comes any more. Not these. */
  settles: (but?: string[]) => Promise<void>;
  state: (arbitration: string) => { state: string; reason: string | null };
}

/** A run with review rounds on, each of whose tasks is held for its leader, and a session the owner made arbiter. */
async function ground(
  t: TestContext,
  { mode = "single", keys = ["one"], more: others = [], ...opts }: EngineOptions & { mode?: Mode; keys?: string[]; more?: ReturnType<typeof task>[] } = {},
  arbiterWakes = 3,
): Promise<Ground> {
  const scoped = mode === "workstreams";
  const s = await engine({ ...(scoped && { scope: "Auth" }), quickLooks: true, relayTools: TOOLS, ...opts });
  t.after(() => s.close());
  // A request lapses while the policy it was made under still stands.
  s.workClaims.setSettings(s.project, { limits: { reviewLapsesAfterMs: 12 * HOUR } });
  if (scoped) s.teamRuns.setExecution(s.project, "workstreams", s.teamRuns.execution(s.project).revision);
  const begin = () => {
    if (!scoped) return s.teamRuns.start(s.project, { goal: "Ship it.", leader: s.leader, turnLimit: 200 }).id;
    const { designation, epoch } = s.teamRuns.execution(s.project).targets.find((x) => x.scope === s.scope)!;
    return s.teamRuns.start(s.project, { goal: "Ship it.", scope: s.scope, leader: designation, epoch, turnLimit: 200 }).id;
  };
  const run = begin();
  let n = 0;
  const tool: Ground["tool"] = async (session, name, args = {}) => {
    s.pass(1000);
    const call = { principal: s.principal(session), integration: "test", args, idempotencyKey: `a${++n}`, meta: undefined };
    const answer = await s.tools.get(name)!.run({ ...call, grantExpiresAt: Date.now() + 600_000, transportCurrent: () => true } as never);
    await s.workClaims.teamSettled();
    return answer as Answer;
  };
  const allow: Ground["allow"] = (wakes, more = {}) => {
    const { policy, why } = s.teamAutonomy.view(run);
    const standing = !!policy && why !== "withdrawn" && why !== "expired";
    s.teamAutonomy.owner({ action: "set", run, revision: policy?.revision ?? 0, standing, minutes: 1200, reviewRounds: 2, arbiterWakes: wakes, ...more });
  };
  allow(arbiterWakes);
  const [workers, reviewers] = [
    [WORKER, WORKER2],
    [REVIEWER, REVIEWER2],
  ];
  await s.propose(run, [...keys.map((key, i) => task(key, { agent: workers[i]!, reviewer: reviewers[i]! })), ...others]);
  s.decide(run, "approve");
  await s.workClaims.teamSettled();
  const ids = s.idsOf(run);
  // Where workstreams run independently a role is for one of them, as its tasks are.
  const named = async (session: string, role: string): Promise<string> => {
    if (!scoped) return (await s.workClaims.designate(s.project, session, role)).designation;
    const { token } = s.workClaims.previewScope({ kind: "grant", project: s.project, scope: s.scope, role, session });
    return ((await s.workClaims.applyScope(token)) as unknown as { designation: string }).designation;
  };
  for (const r of [...(scoped ? reviewers : []), ...others.map((o) => o.reviewer!)]) s.reviews.set(r, await named(r, REVIEWS));
  const arbiter = await named(ARBITER, ARBITRATES);
  // The first round shows the criterion met for the first time. The next two show nothing new: the task is held.
  for (const [i, key] of keys.entries()) {
    const claim = await s.accept(ids[key]!, workers[i]);
    for (let round = 0; round < 3; round++) await s.askForChanges(await s.take(await s.complete(ids[key]!, claim, workers[i]), reviewers[i]), reviewers[i]);
  }
  const g: Ground = {
    s,
    run,
    ids,
    arbiter,
    allow,
    withdraw: () => void s.teamAutonomy.owner({ action: "withdraw", run, revision: s.teamAutonomy.view(run).policy!.revision }),
    async ask(key, who = ARBITER) {
      const held = s.db.prepare("SELECT id FROM team_review_holds WHERE task = ? AND state = 'held'").get(ids[key]!) as { id: string } | undefined;
      assert.ok(held, `${key} is held`);
      const { leader } = s.teamRuns.run(run)!;
      const answer = await tool(LEAD, "team_run", {
        action: "arbitrate",
        run,
        designation: leader,
        task: ids[key],
        hold: held.id,
        arbiter: who,
        reason: "The same finding comes back.",
      });
      assert.equal(answer.ok, true, JSON.stringify(answer));
      return answer;
    },
    tool,
    reads: () => tool(ARBITER, "team_run", { action: "arbitrations" }),
    rules: (arbitration) =>
      tool(ARBITER, "team_run", { action: "rule", arbitration, findings: [{ finding: 0, ruling: "dismissed", evidence: "The file has the line." }] }),
    left: (session = ARBITER) => s.teamWakes.list().filter((w) => w.recipient === session && w.sentAt !== null),
    handed: (session = ARBITER) => s.dispatched.filter((d) => d.to === session),
    used: () => s.teamRuns.run(run)!.turnsUsed,
    async pass(times = 1) {
      for (let i = 0; i < times; i++) {
        s.pass(61_000);
        await s.timers();
      }
    },
    comes: (session, does) => s.turn(session, does),
    async settles(but = []) {
      const next = () => s.waiting.find((d) => !but.includes(d.to));
      for (let quiet = 0; quiet < 2; quiet++) {
        await g.pass();
        for (let d = next(); d; d = next()) {
          quiet = -1;
          await s.turn(d.to, s.read);
        }
      }
    },
    state: (arbitration) => ({ ...s.db.prepare("SELECT state, reason FROM team_arbitrations WHERE id = ?").get(arbitration) }) as never,
  };
  // What the run's own work had for its sessions is told and read, and out of the way.
  await g.settles();
  return g;
}
const causesOf = (g: Ground, reason: string) => g.s.causes().filter((c) => c.reason === reason);
const ofLeader = (g: Ground) => g.left(LEAD).filter((w) => w.causes.some((c) => c.reason === "arbitration-answered"));
const HOUR = 3600_000;

for (const mode of ["single", "workstreams"] as const)
  test(`${mode}: nothing wakes an arbiter until the owner says so for the run`, async (t) => {
    const g = await ground(t, { mode }, 0);
    const used = g.used();
    const asked = await g.ask("one");
    assert.equal(asked.wakesArbiter.wakes, false);
    assert.match(asked.wakesArbiter.why, /didn't allow this run to wake an arbiter/);
    await g.pass(3);
    assert.deepEqual([g.handed(), causesOf(g, "arbitration-asked"), g.used()], [[], [], used]);
    assert.equal("arbitration" in (await g.s.read(ARBITER)), false, "list_tasks says what it always said");
    // Nor is the leader told of the ruling by a wake-up of its own.
    assert.equal((await g.rules(asked.arbitration)).ok, true);
    await g.pass(3);
    assert.deepEqual(causesOf(g, "arbitration-answered"), []);
    // The default of a policy written without it is off as well.
    g.s.teamAutonomy.owner({ action: "set", run: g.run, revision: 1, standing: true, minutes: 60 });
    assert.equal(g.s.teamAutonomy.view(g.run).policy!.arbiterWakes, 0);
  });

for (const mode of ["single", "workstreams"] as const)
  test(`${mode}: an idle arbiter is woken once for what it was asked, on a turn of the run that asked, and the ruling wakes the leader`, async (t) => {
    const g = await ground(t, { mode });
    const used = g.used();
    const before = g.handed(LEAD).length;
    const asked = await g.ask("one");
    assert.deepEqual(asked.wakesArbiter, { wakes: true, left: 3 });
    await g.pass(3);
    const [wake] = g.left();
    assert.deepEqual([g.left().length, wake?.run, wake?.causes.map((c) => [c.reason, c.subject])], [1, g.run, [["arbitration-asked", asked.arbitration]]]);
    assert.equal(g.used(), used + 1, "one turn of the run that asked");
    assert.ok(g.handed()[0]!.text.includes(ARBITER_WAKE_TEXT.replace("{id}", wake!.id)), g.handed()[0]!.text);
    // It is bound to the run that pays, the wake-up, the policy it was decided under and the request. No part in the run is written.
    const bound = { ...g.s.db.prepare("SELECT * FROM team_delivery_bindings WHERE message = ?").get(wake!.messageId) };
    assert.deepEqual(
      [bound.run, bound.attend_run, bound.attend_wake, bound.attend_revision, bound.attend_arbitration],
      [null, g.run, wake!.id, 1, asked.arbitration],
    );
    assert.equal(g.s.db.prepare("SELECT 1 FROM team_membership WHERE session = ? AND run IS NOT NULL").get(ARBITER), undefined);
    const { now, earlier } = g.s.teamRuns.record(g.run).sessions;
    assert.equal(JSON.stringify([now, earlier]).includes(ARBITER), false, "and the run's record has it among its sessions nowhere");
    // It reads what it was asked and ends its turn. It is told once: nothing asks again, whatever it does.
    await g.comes(ARBITER, async () => {
      const read = await g.reads();
      assert.deepEqual(
        read.arbitrations.map((a: any) => a.arbitration),
        [asked.arbitration],
      );
    });
    await g.pass(40);
    assert.equal(g.handed().length, 1);
    assert.deepEqual([g.used(), g.handed(LEAD).length], [used + 1, before]);
    // It rules, and the leader is told, once.
    assert.equal((await g.rules(asked.arbitration)).ok, true);
    await g.settles([LEAD]);
    const told = ofLeader(g);
    assert.deepEqual(
      told.map((w) => w.causes.filter((c) => c.reason === "arbitration-answered").map((c) => c.subject)),
      [[asked.arbitration]],
    );
    await g.comes(LEAD, async () => {
      const { arbitration } = await g.s.read(LEAD);
      assert.deepEqual(arbitration.answered, [{ arbitration: asked.arbitration, task: g.ids.one, state: "ruled" }]);
    });
    await g.pass(3);
    assert.equal(ofLeader(g).length, 1);
  });

test("a request nobody rules on lapses by the engine's own pass, with nobody calling, and the leader is told once", async (t) => {
  const g = await ground(t);
  const asked = await g.ask("one");
  await g.pass(2);
  await g.comes(ARBITER, g.reads);
  const { lapses_at } = g.s.db.prepare("SELECT lapses_at FROM team_arbitrations WHERE id = ?").get(asked.arbitration) as { lapses_at: number };
  g.s.pass(lapses_at - Date.now() - 1000);
  await g.s.timers();
  assert.equal(g.state(asked.arbitration).state, "open", "not before its time");
  g.s.pass(1000);
  await g.s.timers();
  assert.deepEqual(g.state(asked.arbitration), { state: "ended", reason: "lapsed" });
  await g.pass(2);
  assert.equal(ofLeader(g).length, 1);
  await g.comes(LEAD, async () => {
    const { arbitration } = await g.s.read(LEAD);
    assert.deepEqual(arbitration.answered, [{ arbitration: asked.arbitration, task: g.ids.one, state: "lapsed" }]);
    assert.match(arbitration.next, /team_run with action rounds/);
  });
  await g.pass(3);
  assert.equal(ofLeader(g).length, 1);
  // The hold stands, and the leader may ask again: another request is another matter, woken for once as well.
  await g.ask("one");
  await g.pass(3);
  assert.equal(g.left().length, 2);
});

test("an engine that was stopped while a request was open writes its lapse when it is back, and tells the leader", async (t) => {
  const g = await ground(t);
  const asked = await g.ask("one");
  await g.pass(2);
  await g.comes(ARBITER, g.reads);
  await g.s.stop();
  g.s.pass(13 * HOUR);
  await g.s.restart();
  g.s.pass(1000);
  // The policy outlasts the request here, or nothing would be told under it.
  assert.equal(g.s.teamAutonomy.view(g.run).stands, true);
  await g.s.timers();
  assert.deepEqual(g.state(asked.arbitration), { state: "ended", reason: "lapsed" });
  await g.pass(2);
  assert.equal(ofLeader(g).length, 1);
});

test("a restart with a request open loses nothing and sends nothing twice", async (t) => {
  const g = await ground(t);
  await g.ask("one");
  await g.s.restart();
  await g.pass(2);
  assert.equal(g.handed().length, 1);
  await g.s.restart();
  await g.pass(3);
  assert.equal(g.handed().length, 1);
});

test("what an arbiter read in a turn it had anyway wakes it no more, and list_tasks tells it as well", async (t) => {
  const g = await ground(t);
  const used = g.used();
  g.s.busy(ARBITER);
  const asked = await g.ask("one");
  await g.pass(2);
  assert.deepEqual(g.handed(), []);
  assert.equal(g.s.teamWakes.list().find((w) => w.recipient === ARBITER)!.hold, "busy");
  const { arbitration } = await g.s.read(ARBITER);
  assert.deepEqual(arbitration.asked, [asked.arbitration]);
  assert.match(arbitration.next, /team_run with action arbitrations/);
  await g.s.end(ARBITER);
  await g.pass(3);
  assert.deepEqual([g.handed(), g.used()], [[], used]);
});

test("the owner's number is the most a run pays for, and a policy that allows more asks what is open again", async (t) => {
  const g = await ground(t, { keys: ["one", "two"] }, 1);
  await g.ask("one");
  await g.pass(2);
  await g.comes(ARBITER, g.reads);
  assert.equal(g.handed().length, 1);
  const second = await g.ask("two");
  assert.deepEqual([second.wakesArbiter.wakes, second.wakesArbiter.left], [false, 0]);
  assert.match(second.wakesArbiter.why, /used every wake-up/);
  const used = g.used();
  await g.pass(3);
  assert.deepEqual([g.handed().length, g.used()], [1, used], "the number is used up");
  assert.throws(() => g.allow(21), /limits/);
  g.allow(2);
  await g.pass(2);
  assert.equal(g.handed().length, 2);
  assert.deepEqual(
    g.left()[0]!.causes.map((c) => c.subject),
    [second.arbitration],
    "only what it wasn't told of",
  );
});

test("two requests in the same minute go in one wake-up, on one turn", async (t) => {
  const g = await ground(t, { keys: ["one", "two"] }, 1);
  const used = g.used();
  const both = [(await g.ask("one")).arbitration, (await g.ask("two")).arbitration];
  await g.pass(3);
  assert.deepEqual(
    g.left().map((w) => w.causes.map((c) => c.subject)),
    [both],
  );
  assert.equal(g.used(), used + 1);
});

test("a policy written after the request allows it: the open request is told then", async (t) => {
  const g = await ground(t, {}, 0);
  await g.ask("one");
  await g.pass(2);
  assert.deepEqual(g.handed(), []);
  g.allow(1);
  await g.pass(2);
  assert.equal(g.handed().length, 1);
});

/** Each thing that takes the ground of a wake-up away, done at the last moment before its handoff. */
const TAKEN: Record<string, (g: Ground, asked: string) => unknown> = {
  "the run's policy is withdrawn": (g) => g.withdraw(),
  "the policy is written again without it": (g) => g.allow(0),
  "the policy is written again without review rounds": (g) => g.allow(3, { reviewRounds: 0 }),
  "the arbiter's role is removed": (g) => g.s.workClaims.removeDesignation(g.arbiter),
  "the arbiter is named to review the task": (g) => g.s.db.prepare("UPDATE team_run_tasks SET reviewer = ? WHERE task = ?").run(ARBITER, g.ids.one!),
  "the leader hands the task to the owner": async (g) => {
    const held = g.s.db.prepare("SELECT id FROM team_review_holds WHERE state = 'held'").get() as { id: string };
    const { leader } = g.s.teamRuns.run(g.run)!;
    const args = { action: "escalate", run: g.run, designation: leader, task: g.ids.one, hold: held.id, reason: "The owner decides." };
    assert.equal((await g.tool(LEAD, "team_run", args)).ok, true);
  },
  "the request's time passes": (g, asked) => {
    const { lapses_at } = g.s.db.prepare("SELECT lapses_at FROM team_arbitrations WHERE id = ?").get(asked) as { lapses_at: number };
    g.s.pass(lapses_at - Date.now());
  },
  "the run is paused": (g) => g.s.teamRuns.pause(g.run),
  "everything is paused": (g) => g.s.teamRuns.pauseAll(),
  "the run ends": (g) => g.s.teamRuns.stop(g.run),
  "Team is turned off": (g) => g.s.workClaims.setSettings(g.s.project, { mode: "ask", team: "off" }),
};
for (const mode of ["single", "workstreams"] as const)
  for (const [what, take] of Object.entries(TAKEN))
    test(`${mode}: between the reservation and the handoff ${what}: nothing is handed over, and the turn is given back`, async (t) => {
      const g = await ground(t, { mode });
      const used = g.used();
      const { arbitration } = await g.ask("one");
      let once = true;
      g.s.during.proof = async () => {
        if (!once) return;
        once = false;
        assert.equal(g.used(), used + 1, "its turn was reserved by then");
        await take(g, arbitration);
      };
      await g.pass();
      assert.equal(once, false, "the send got as far as its proof");
      assert.deepEqual(g.handed(), [], "nothing was handed to the session");
      assert.equal(g.used(), used);
      assert.deepEqual(
        g.left().filter((w) => w.state !== "refused"),
        [],
      );
    });

test("a pause lets the wake-up go afterwards, and a withdrawn policy drops it until one allows it again", async (t) => {
  const g = await ground(t);
  await g.ask("one");
  g.s.teamRuns.pauseAll();
  await g.pass(2);
  assert.deepEqual(
    causesOf(g, "arbitration-asked").map((c) => c.state),
    ["waiting"],
  );
  g.withdraw();
  g.s.teamRuns.resumeAll();
  await g.pass(2);
  assert.deepEqual([g.handed(), causesOf(g, "arbitration-asked").map((c) => c.state)], [[], ["dropped"]]);
  g.allow(1);
  await g.pass(2);
  assert.equal(g.handed().length, 1);
});

test("a closed arbiter isn't woken or charged for, and one whose delivery nobody can tell of is never sent another", async (t) => {
  const g = await ground(t, { keys: ["one", "two"] });
  const used = g.used();
  await g.s.end(ARBITER, "gone");
  await g.ask("one");
  await g.pass(3);
  assert.deepEqual([g.handed(), g.used()], [[], used]);
  assert.equal(g.s.teamWakes.list().find((w) => w.recipient === ARBITER)!.hold, "closed");
  g.s.reopen(ARBITER);
  g.s.answers.set(ARBITER, "uncertain");
  await g.pass(2);
  assert.deepEqual([g.handed().length, g.used(), g.s.teamWakes.list().find((w) => w.recipient === ARBITER)!.state], [1, used + 1, "uncertain"]);
  await g.ask("two");
  await g.pass(5);
  assert.deepEqual([g.handed().length, g.used()], [1, used + 1]);
});

test("workstreams: an arbiter with a part in another run isn't woken while it has one, and its own run's work isn't held up by that", async (t) => {
  const g = await ground(t, { mode: "workstreams" });
  const { s } = g;
  const mobile = s.workstreams.apply({ action: "create", expectedRevision: s.workstreams.snapshot().revision, project: s.project, name: "Mobile" })
    .workstream as string;
  const target = () => s.teamRuns.execution(s.project).targets.find((x) => x.scope === mobile)!;
  await s.workClaims.applyScope(
    s.workClaims.previewScope({ kind: "grant", project: s.project, scope: mobile, role: TEAM_LEADER, session: ARBITER, epoch: target().epoch }).token,
  );
  const asked = await g.ask("one");
  // It begins to lead a run of its own before the wake-up goes.
  const { designation, epoch } = target();
  const other = s.teamRuns.start(s.project, { goal: "Ship that.", scope: mobile, leader: designation, epoch, turnLimit: 20 }).id;
  const used = g.used();
  await g.pass(3);
  const woken = () => g.left().filter((w) => w.causes.some((c) => c.reason === "arbitration-asked"));
  assert.deepEqual([woken(), g.used()], [[], used], "the run that asked pays for nobody who works for another");
  assert.ok(
    g.left().some((w) => w.run === other && w.causes.some((c) => c.reason === "plan-requested")),
    "its own run asked it for a plan all the same",
  );
  // Once it takes part in none it is told, on the turn of the run that asked.
  await g.comes(ARBITER, async () => {});
  s.teamRuns.stop(other);
  await g.pass(5);
  assert.deepEqual(
    woken().map((w) => [w.run, w.causes.map((c) => c.subject)]),
    [[g.run, [asked.arbitration]]],
  );
});

for (const mode of ["single", "workstreams"] as const)
  test(`${mode}: what an arbiter is asked holds up no work of its own in another project, where that one's run is its only one`, async (t) => {
    const g = await ground(t, { mode });
    const { s } = g;
    await g.ask("one");
    // Its client has it in another project from now on, where it leads the one run there is.
    const folder = `${s.folder}-other`;
    await s.moves(ARBITER, folder);
    const registered = s.projects.register(folder);
    assert.ok(registered.ok);
    s.workClaims.setSettings(registered.root, { mode: "ask", team: "ask" });
    const { designation } = await s.workClaims.designate(registered.root, ARBITER, TEAM_LEADER);
    const other = s.teamRuns.start(registered.root, { goal: "Ship that.", leader: designation, turnLimit: 20 }).id;
    const used = g.used();
    await g.pass(3);
    assert.deepEqual(
      g.left().map((w) => [w.run, w.causes.map((c) => c.reason)]),
      [[other, ["plan-requested"]]],
      "its own run woke it, and nobody is woken for a project it isn't in",
    );
    assert.equal(g.used(), used);
  });

for (const mode of ["single", "workstreams"] as const)
  test(`${mode}: an arbiter that reviews another task of the run is told of both in one wake-up, in the words for a run's own sessions`, async (t) => {
    const g = await ground(t, { mode, more: [task("three", { agent: WORKER2, reviewer: ARBITER })] });
    const { s } = g;
    const claim = await s.accept(g.ids.three!, WORKER2);
    await g.settles();
    const before = g.left().length;
    const used = g.used();
    const proposal = await s.complete(g.ids.three!, claim, WORKER2);
    const { arbitration } = await g.ask("one");
    await g.pass(3);
    const woken = g.left().slice(0, g.left().length - before);
    assert.deepEqual(
      woken.map((w) => w.causes.map((c) => [c.reason, c.subject]).sort()),
      [
        [
          ["arbitration-asked", arbitration],
          ["review-ready", proposal],
        ],
      ],
    );
    assert.equal(g.used(), used + 1);
    assert.match(g.handed().at(-1)!.text, /Call list_tasks/);
    // It counts as a wake-up of an arbiter all the same.
    assert.deepEqual(s.arbiterWakes.room(g.run), { allowed: 3, left: 2 });
  });

test("a task has one request at a time: asked again, nobody is woken twice and nothing is charged", async (t) => {
  const g = await ground(t);
  await g.ask("one");
  const { leader } = g.s.teamRuns.run(g.run)!;
  const { id } = g.s.db.prepare("SELECT id FROM team_review_holds WHERE state = 'held'").get() as { id: string };
  const again = { action: "arbitrate", run: g.run, designation: leader, task: g.ids.one, hold: id, arbiter: ARBITER, reason: "Once more." };
  assert.equal((await g.tool(LEAD, "team_run", again)).code, "no-way");
  const used = g.used();
  await g.pass(3);
  assert.equal((await g.tool(LEAD, "team_run", again)).code, "no-way");
  await g.pass(3);
  assert.deepEqual([g.handed().length, causesOf(g, "arbitration-asked").length, g.used()], [1, 1, used + 1]);
});

for (const mode of ["single", "workstreams"] as const)
  test(`${mode}: storage charges a run only for waking the session it asked, for a request that stands, and never past the owner's number`, async (t) => {
    const g = await ground(t, { mode, keys: ["one", "two"] }, 1);
    const one = await g.ask("one");
    await g.pass(2);
    const [wake] = g.left();
    const turn = (message: string) => () =>
      g.s.db
        .prepare("INSERT INTO team_turns(message, run, folder, state, reserved_at, handed_at) VALUES (?, ?, ?, 'reserved', ?, ?)")
        .run(message, g.run, g.s.folder, Date.now(), Date.now());
    const bind = (message: string, recipient: string, its: { wake: string; revision?: number; arbitration: string }) =>
      g.s.db
        .prepare(
          "INSERT INTO team_delivery_bindings(message, recipient, recipient_epoch, sender_epoch, attend_run, attend_wake, attend_revision, attend_arbitration) VALUES (?, ?, 0, 0, ?, ?, ?, ?)",
        )
        .run(message, recipient, g.run, its.wake, its.revision ?? 1, its.arbitration);
    const made = (id: string, recipient = ARBITER) =>
      g.s.db.prepare("INSERT INTO team_wakes(id, run, recipient, state, created_at) VALUES (?, ?, ?, 'waiting', ?)").run(id, g.run, recipient, Date.now());
    const refuses = (message: string, why: string) => assert.throws(turn(message), /original run and recipient/, why);
    bind("forged-1", ARBITER, { wake: wake!.id, arbitration: one.arbitration });
    refuses("forged-1", "the wake-up has its own message already");
    bind("forged-2", ARBITER, { wake: "w-000000000000", arbitration: one.arbitration });
    refuses("forged-2", "there is no such wake-up");
    made("w-000000000001");
    bind("forged-3", ARBITER, { wake: "w-000000000001", arbitration: one.arbitration });
    refuses("forged-3", "the run's one wake-up is used");
    g.allow(5);
    refuses("forged-3", "the policy it names is no longer the run's newest");
    bind("forged-4", ARBITER, { wake: "w-000000000001", revision: 2, arbitration: "no-such-request" });
    refuses("forged-4", "nobody asked that");
    made("w-000000000002", LEAD);
    bind("forged-5", LEAD, { wake: "w-000000000002", revision: 2, arbitration: one.arbitration });
    refuses("forged-5", "somebody else was asked");
    // With everything true it is charged: what refused the others is what each of them lacks.
    bind("whole", ARBITER, { wake: "w-000000000001", revision: 2, arbitration: one.arbitration });
    turn("whole")();
    // All of it or nothing: a request is named only with the run that pays.
    assert.throws(
      () =>
        g.s.db
          .prepare("INSERT INTO team_delivery_bindings(message, recipient, recipient_epoch, sender_epoch, attend_arbitration) VALUES ('half', ?, 0, 0, ?)")
          .run(ARBITER, one.arbitration),
      /CHECK/,
    );
  });

test("the arbiter's wake-up is a fixed text with its own id, and names the one call it rules by", () => {
  assert.equal(ARBITER_WAKE_TEXT.split("{id}").length, 2);
  assert.equal(
    ARBITER_WAKE_TEXT,
    "Agent Connector team wake-up {id}: a request to rule waits for this session as an arbiter. Call team_run with action arbitrations.",
  );
});
