// Tasks that wait for each other (src/team-circles.ts; docs/team.md, "A blocked worker"), on the engine as it is
// composed: while the owner's policy stands for the run, its leader is told of a circle first, once and in one cause,
// and what its answer doesn't settle is the owner's. Without a policy every circle is the owner's at once, which
// test/team-blockers-engine.test.ts holds.
import assert from "node:assert/strict";
import { mock, test } from "node:test";
import { WorkspaceSnapshots } from "../src/workspace-snapshots.ts";
import { engine, LEAD, OTHER, REVIEWER, type Setup, task, TEAM_LEADER, type Turn, WORKER, WORKER2 } from "./team-engine.ts";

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
/** The owner's policy for a run, for ten hours or as long as is said. */
const allow = (s: Setup, run: string, more: Record<string, unknown> = {}) => {
  const { policy, why } = s.teamAutonomy.view(run);
  s.teamAutonomy.owner({
    action: "set",
    run,
    revision: policy?.revision ?? 0,
    standing: !!policy && why !== "withdrawn" && why !== "expired",
    minutes: 600,
    ...more,
  });
};
const withdraw = (s: Setup, run: string) => void s.teamAutonomy.owner({ action: "withdraw", run, revision: s.teamAutonomy.view(run).policy!.revision });
const listed = (s: Setup, run: string) => s.workClaims.runTasks(run).map((t) => [t.key, t.listed?.reason ?? null, t.listed?.last ?? null]);
const blocked = (s: Setup, session: string, claim: string, blockedOn: string, blocker = "Waits on another task.") =>
  s.call(session, "report_progress", { claim, progress: "blocked", blocker, blockedOn });
const TWO = [task("one"), task("two", { agent: WORKER2 })];
const NOBODY = [
  ["one", null, null],
  ["two", null, null],
];
const OWNERS = [
  ["one", "worker-blocked", "circular"],
  ["two", "worker-blocked", "circular"],
];
/** Both tasks held, in a run with the owner's policy, and everything raised before is read. */
async function held(s: Setup, policy: Record<string, unknown> | null = {}, plan = TWO) {
  const { run, ids } = await s.planned(plan);
  if (policy) allow(s, run, policy);
  await s.quiet();
  const claims = { one: await s.accept(ids.one!), two: await s.accept(ids.two!, WORKER2) };
  return { run, ids: ids as Record<"one" | "two", string>, claims };
}
/** The workers report that each waits for the other's task. */
async function close(s: Setup, { ids, claims }: Pick<Awaited<ReturnType<typeof held>>, "ids" | "claims">, words?: string) {
  await blocked(s, WORKER, claims.one, ids.two, words);
  await blocked(s, WORKER2, claims.two, ids.one, words);
}
/** What of the run's blockers its leader was sent a wake-up for, and how each stands. */
const told = (s: Setup) => s.causes("task-blocked").map((c) => [c.subject.startsWith("circle:"), c.state]);
const circles = (s: Setup) => (s.db.prepare("SELECT state FROM team_circles ORDER BY id").all() as Array<{ state: string }>).map((c) => c.state);
/** What of a blocker each task shows the leader that reads its tasks. */
const shown = (view: any) =>
  (view.tasks as any[]).map((t) => (t.overseen?.needsAttention ?? []).filter((x: any) => x.item === "blocker").map(({ since: _, ...x }: any) => x));
/** A worker that does its task in the turn it is given, and a reviewer that approves whatever waits for it. */
const does =
  (s: Setup, id: string, claim: string): Turn =>
  async (session) => {
    await s.read(session);
    await s.call(session, "report_progress", { claim, progress: "in_progress" });
    await s.complete(id, claim, session);
  };
const approves =
  (s: Setup, run: string): Turn =>
  async () => {
    await s.read(REVIEWER);
    for (const t of s.workClaims.runTasks(run)) if (t.proposal?.state === "pending") await s.approve(await s.take(t.proposal.id));
  };

test("under the owner's policy the leader is told of a circle once, in one cause, and its answer to one of the workers gets both tasks done", () =>
  within(async (s) => {
    const { run, ids, claims } = await held(s);
    const before = s.teamRuns.run(run)!.turnsUsed;
    await close(s, { ids, claims });
    assert.deepEqual([listed(s, run), told(s).filter(([circle]) => circle)], [NOBODY, [[true, "waiting"]]], "it is the leader's first");
    await s.restart();
    const views: unknown[] = [];
    const ran = await s.play({
      async [LEAD](session) {
        const view = await s.read(session);
        views.push(shown(view));
        assert.equal(/ waits-in-circle: /.test(view.attentionNote ?? ""), views.length === 1, "the note explains it while it stands");
        if (views.length === 1) await s.say(session, WORKER, "Do it without waiting for the other.");
      },
      [WORKER]: does(s, ids.one, claims.one),
      [WORKER2]: does(s, ids.two, claims.two),
      [REVIEWER]: approves(s, run),
    });
    const circle = [ids.one, ids.two].sort();
    const item = (session: string) => ({ id: "circle:1", item: "blocker", reason: "waits-in-circle", session, circle, next: "message-session" });
    assert.deepEqual(views[0], [[item(WORKER)], [item(WORKER2)]], "both tasks say it to the leader, by the one name");
    // The leader, the worker it wrote to, its reviewer, the other worker once the first task was done, and the reviewer again.
    assert.deepEqual(
      ran.filter((r) => r !== LEAD),
      [WORKER, REVIEWER, WORKER2, REVIEWER],
    );
    assert.deepEqual(
      s
        .causes("task-blocked")
        .filter((c) => c.state !== "dropped")
        .map((c) => c.subject),
      ["circle:1"],
      "the leader was sent nothing else of a blocker",
    );
    assert.deepEqual([circles(s), s.teamRuns.run(run)!.reason], [["over"], "completed"]);
    assert.ok(s.teamRuns.run(run)!.turnsUsed - before <= 6, `${s.teamRuns.run(run)!.turnsUsed - before} turns`);
  }));

test("without a policy a circle is the owner's at once, and is written nowhere else", () =>
  within(async (s) => {
    const { run, ids, claims } = await held(s, null);
    await close(s, { ids, claims });
    assert.deepEqual(listed(s, run), OWNERS);
    assert.deepEqual([await s.play({}), circles(s)], [[], []]);
  }));

for (const words of ["Waits on another task.", "I can't go on before the other one is done."])
  test(`the same circle again after the leader's answer is the owner's, ${words.startsWith("Waits") ? "in the same words" : "in other words"}: the leader isn't told again`, () =>
    within(async (s) => {
      const { run, ids, claims } = await held(s);
      const before = s.teamRuns.run(run)!.turnsUsed;
      await close(s, { ids, claims });
      const ran = await s.play({
        async [LEAD](session) {
          await s.read(session);
          for (const worker of [WORKER, WORKER2]) await s.say(session, worker, "Sort it out between you.");
        },
        async [WORKER](session) {
          await s.read(session);
          await blocked(s, WORKER, claims.one, ids.two, words);
        },
        async [WORKER2](session) {
          await s.read(session);
          await blocked(s, WORKER2, claims.two, ids.one, words);
        },
      });
      assert.deepEqual([ran.slice().sort(), listed(s, run)], [[LEAD, WORKER, WORKER2], OWNERS]);
      assert.deepEqual(
        told(s).filter(([, state]) => state !== "dropped"),
        [[true, "seen"]],
      );
      await s.restart();
      // Another half hour, and the leader's next word, change nothing: the circle is the owner's to break.
      for (let i = 0; i < 30; i++) {
        await s.timers();
        s.pass(60_000);
      }
      assert.deepEqual([listed(s, run), circles(s)], [OWNERS, ["over"]]);
      assert.equal(s.teamRuns.run(run)!.turnsUsed - before, 1 + 2, "the leader's turn and its two messages");
    }));

test("a leader that was told of a circle twice and ends its turns without an answer leaves it to the owner", () =>
  within(async (s) => {
    const { run, ids, claims } = await held(s);
    await close(s, { ids, claims });
    // Told once more, as of anything else a leader leaves while the owner's policy stands (TeamOwed.remind).
    assert.deepEqual(await s.play({}), [LEAD, LEAD]);
    assert.deepEqual(listed(s, run), [
      ["one", "worker-blocked", "unanswered"],
      ["two", "worker-blocked", "unanswered"],
    ]);
    // It may still answer: then it isn't the owner's any more.
    await s.say(LEAD, WORKER, "Go on without the other.");
    await s.tick();
    assert.deepEqual(listed(s, run), NOBODY);
  }));

test("a task that waits by its dependency is in the circle as well: the leader is told of it once, and answers the one worker there is", () =>
  within(async (s) => {
    const { run, ids } = await s.planned([task("one"), task("two", { agent: WORKER2, dependencies: ["one"] })]);
    allow(s, run);
    await s.quiet();
    const claim = await s.accept(ids.one!);
    await blocked(s, WORKER, claim, ids.two!);
    assert.deepEqual([listed(s, run), told(s)], [NOBODY, [[true, "waiting"]]]);
    let view: any;
    const ran = await s.play({
      async [LEAD](session) {
        view ??= await s.read(session);
        if (s.causes("task-done").length === 0) await s.say(session, WORKER, "Do it without the other, which comes after yours.");
      },
      [WORKER]: does(s, ids.one!, claim),
      [REVIEWER]: approves(s, run),
    });
    assert.deepEqual([shown(view)[0]![0].circle, shown(view)[1]], [[ids.one, ids.two].sort(), []]);
    assert.deepEqual(ran.slice(0, 3), [LEAD, WORKER, REVIEWER]);
    assert.equal(s.workClaims.runTasks(run)[0]!.status, "done");
  }));

test("a circle that closes while the policy stands is the owner's once the policy has ended: withdrawn, or past its time", async (t) => {
  for (const how of ["withdrawn", "expired"])
    await t.test(how, () =>
      within(async (s) => {
        const { run, ids, claims } = await held(s, { minutes: 30 });
        await close(s, { ids, claims });
        assert.deepEqual(listed(s, run), NOBODY);
        if (how === "withdrawn") withdraw(s, run);
        else s.pass(30 * 60_000);
        // No wake-up goes for it any more, and the next pass shows it to the owner. A new policy doesn't take it back.
        assert.deepEqual([await s.play({}), listed(s, run), circles(s)], [[], OWNERS, ["owner"]]);
        allow(s, run);
        assert.deepEqual([await s.play({}), listed(s, run)], [[], OWNERS]);
      }),
    );
});

test("a pause takes nothing from the leader: the circle is told once the runs go on", () =>
  within(async (s) => {
    const { run, ids, claims } = await held(s);
    s.teamRuns.pause(run);
    await close(s, { ids, claims });
    assert.deepEqual([await s.play({}), listed(s, run)], [[], NOBODY]);
    s.teamRuns.resume(run);
    assert.deepEqual((await s.play({}))[0], LEAD);
  }));

test("a policy that comes after the circle closed tells the leader of it, in one cause", () =>
  within(async (s) => {
    const { run, ids, claims } = await held(s, null);
    await close(s, { ids, claims });
    assert.deepEqual([await s.play({}), listed(s, run)], [[], OWNERS]);
    allow(s, run);
    assert.deepEqual([await s.play({}), told(s).filter(([circle]) => circle)], [[LEAD, LEAD], [[true, "seen"]]]);
  }));

test("a circle the leader can't break is the owner's at once, policy or not: the leader is in it, or there is none", async (t) => {
  await t.test("the leader holds one of its tasks", () =>
    within(async (s) => {
      const { run, ids } = await s.planned([task("one"), task("two", { agent: LEAD })]);
      allow(s, run);
      await s.quiet();
      const claims = [await s.accept(ids.one!), await s.accept(ids.two!, LEAD)] as const;
      await blocked(s, WORKER, claims[0], ids.two!);
      await blocked(s, LEAD, claims[1], ids.one!);
      assert.deepEqual([listed(s, run), circles(s)], [OWNERS, []]);
    }),
  );
  await t.test("the run's leader was removed", () =>
    within(async (s) => {
      const { run, ids, claims } = await held(s);
      await blocked(s, WORKER, claims.one, ids.two);
      s.workClaims.removeDesignation(s.leader);
      await blocked(s, WORKER2, claims.two, ids.one);
      assert.deepEqual([listed(s, run), circles(s)], [OWNERS, []]);
    }),
  );
});

test("what the leader was told by a circle counts against the blockers it may be told of, and is told once more only when nobody else can settle it", () =>
  within(async (s) => {
    const { run, ids, claims } = await held(s);
    await close(s, { ids, claims });
    await s.play({
      async [LEAD](session) {
        await s.read(session);
        await s.say(session, WORKER, "Go on without the other.");
      },
      async [WORKER](session) {
        await s.read(session);
        await s.call(WORKER, "report_progress", { claim: claims.one, progress: "in_progress", waitingOn: { kind: "tests", minutes: 240 } });
      },
    });
    // The other worker waits for a task somebody does now, which its leader knows: it isn't told of that by itself.
    const own = () => s.causes("task-blocked").filter((c) => !c.subject.startsWith("circle:") && c.state !== "dropped");
    assert.deepEqual([own(), circles(s)], [[], ["over"]]);
    // Nobody will ever do it once it is cancelled, so the leader is asked about this one.
    const { schema: _s, revision, createdAt: _c, updatedAt: _u, ...input } = s.workingState.task(ids.one)!;
    s.workingState.update({ ...input, status: "cancelled" }, revision);
    await s.play({});
    assert.deepEqual(
      own().map((c) => [c.task, c.state]),
      [[ids.two, "seen"]],
    );
    assert.deepEqual(listed(s, run)[1], ["two", "worker-blocked", "unanswered"]);
    // That was one blocker, told twice. It is told of one more, and a third is the owner's.
    for (const [words, last] of [
      ["Another reason.", "unanswered"],
      ["A third one.", "answered"],
    ] as const) {
      await s.call(WORKER2, "report_progress", { claim: claims.two, progress: "blocked", blocker: words });
      await s.play({});
      assert.deepEqual(listed(s, run)[1], ["two", "worker-blocked", last], words);
    }
  }));

test("a run's next leader is told of a circle that still stands", () =>
  within(async (s) => {
    const { run, ids, claims } = await held(s);
    await close(s, { ids, claims });
    assert.deepEqual(await s.play({}), [LEAD, LEAD]);
    s.teamRuns.setLeader(run, (await s.workClaims.designate(s.project, OTHER, TEAM_LEADER)).designation);
    const ran = await s.play({
      async [OTHER](session) {
        await s.read(session);
        await s.say(session, WORKER2, "Yours goes first.");
      },
    });
    assert.deepEqual([ran[0], ran.includes(WORKER2)], [OTHER, true]);
    assert.deepEqual([circles(s), listed(s, run)[0]], [["over"], ["one", null, null]]);
  }));
