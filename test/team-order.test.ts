// What came before what is told by the ledger's own order, never by the computer's clock (docs/adr/0007, "What a
// session was told of"). The clock can be set back or forward at any moment. That may make something wait longer once,
// or shorter; it never repeats a turn, loses an answer or hides a stall.
import "./team/homes.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { engine, LEAD, REVIEWER2, type Setup, task, type Turn, WORKER, WORKER2 } from "./team-engine.ts";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

async function within<T>(run: (s: Setup) => Promise<T>): Promise<T> {
  const s = await engine();
  try {
    return await run(s);
  } finally {
    await s.close();
  }
}
/** So many minutes by the clock that nobody sets, as src/main.ts runs them. Each delivery is a turn of its session. */
async function pass(s: Setup, minutes: number, does: Record<string, Turn> = {}) {
  const until = performance.now() + minutes * MINUTE;
  while (performance.now() < until) {
    await s.timers();
    while (s.waiting.length) {
      const { to } = s.waiting[0]!;
      await s.turn(to, does[to] ?? s.read);
      await s.timers();
    }
    s.pass(MINUTE);
  }
  await s.timers();
}
const wakesFor = (s: Setup, session: string, reason: string) =>
  s.teamWakes.list().filter((w) => w.recipient === session && w.causes.some((c) => c.reason === reason)).length;
const stalls = (s: Setup) =>
  s.db
    .prepare("SELECT session, reason, task FROM team_stalls WHERE ended_at IS NULL ORDER BY seq")
    .all()
    .map((r) => ({ ...r }));

for (const [how, back] of [
  ["as it goes", 0],
  ["set back ten minutes", 10 * MINUTE],
  ["set back ten minutes and set right again", 10 * MINUTE],
  ["set forward a day", -24 * HOUR],
] as const)
  test(`a plan that was proposed before the request is no answer to it, with the clock ${how}: a leader that only reads is asked twice, and its stall is recorded`, () =>
    within(async (s) => {
      const run = s.start();
      let planned = false;
      await pass(s, 5, {
        [LEAD]: async (session) => {
          await s.read(session);
          if (!planned) await s.propose(run);
          planned = true;
        },
      });
      const before = wakesFor(s, LEAD, "plan-requested");
      s.setBack(back);
      s.decide(run, "decline");
      await pass(s, 5);
      if (how.endsWith("again")) s.setBack(-back);
      await pass(s, 90);
      assert.equal(wakesFor(s, LEAD, "plan-requested") - before, 2);
      assert.deepEqual(stalls(s), [{ session: LEAD, reason: "plan-requested", task: null }]);
      assert.equal(s.workClaims.planStalled(run)?.session, LEAD);
    }));

test("work that was done before a session was told of the next is no progress on that, with the clock set back in between", () =>
  within(async (s) => {
    const { run, ids } = await s.planned([task("one"), task("two")]);
    // It accepts and finishes the first in one turn, and never does anything about the second.
    let done = false;
    await pass(s, 5, {
      [WORKER]: async (session) => {
        await s.read(session);
        if (!done) await s.complete(ids.one!, await s.accept(ids.one!, session), session);
        done = true;
        s.setBack(10 * MINUTE);
      },
    });
    await pass(s, 90);
    const offered = s.teamWakes.list().filter((w) => w.recipient === WORKER && w.causes.some((c) => c.reason === "task-offered" && c.task === ids.two)).length;
    assert.ok(offered <= 2, `${offered} wake-ups for one offer`);
    assert.ok(stalls(s).some((r) => r.session === WORKER && r.reason === "task-offered"));
    assert.equal(s.workClaims.runTasks(run).find((t) => t.task === ids.two)?.listed?.reason, "stalled");
  }));

for (const [who, answer] of [
  ["the owner's reply", (s: Setup) => s.say("owner", WORKER)],
  ["the owner's message", (s: Setup) => s.writes(WORKER)],
  ["the leader's message", (s: Setup) => s.turn(LEAD, () => s.say(LEAD, WORKER))],
] as const)
  test(`${who} answers a blocker that was reported before it, also with the clock set back in between`, () =>
    within(async (s) => {
      const { run, ids } = await s.planned([task("one")]);
      let claim: string | undefined;
      const does: Record<string, Turn> = {
        [WORKER]: async (session) => {
          await s.read(session);
          if (claim) return;
          claim = await s.accept(ids.one!, session);
          await s.call(session, "report_progress", { claim, progress: "blocked", blocker: "There is no key." });
        },
      };
      await pass(s, 5, does);
      s.setBack(10 * MINUTE);
      await answer(s);
      await pass(s, 5, does);
      assert.equal(s.db.prepare("SELECT count(*) AS n FROM team_blockers_facts WHERE kind = 'answer'").get()!.n, 1);
      const listed = s.workClaims.runTasks(run)[0]!.listed;
      assert.notEqual(listed?.reason, "worker-blocked", "it was answered");
      // A report after the message, dated before it, isn't answered by it.
      s.setBack(10 * MINUTE);
      await s.turn(WORKER, (session) => s.call(session, "report_progress", { claim, progress: "blocked", blocker: "The door is shut." }));
      await pass(s, 5, does);
      assert.equal(s.db.prepare("SELECT count(*) AS n FROM team_blockers_facts WHERE kind = 'answer'").get()!.n, 1);
    }));

test("the owner is shown two rounds of changes in a row by the order of the proposals, not by their times", () =>
  within(async (s) => {
    const { ids } = await s.planned([task("one", { reviewer: undefined })]);
    const claim = await s.accept(ids.one!);
    // One that nobody reviewed, one that was sent back, and with the clock set back another, dated before the first.
    await s.complete(ids.one!, claim);
    s.pass(5 * MINUTE);
    for (const back of [10 * MINUTE, 0]) {
      await s.askForChanges(await s.take(await s.complete(ids.one!, claim)));
      s.setBack(back);
    }
    const made = s.db
      .prepare("SELECT at FROM work_proposals ORDER BY rowid")
      .all()
      .map((r) => Number(r.at));
    assert.deepEqual([made.length, made[2]! < made[0]!, made[0]! < made[1]!], [3, true, true]);
    assert.equal(s.workClaims.board().tasks.find((t) => t.id === ids.one)!.reviewDisagreement, true);
  }));

// ---- a run played with the clock set anywhere ----

/** Numbers that look random and are the same every time, from a seed. */
const random = (seed: number) => () => {
  seed = (seed * 48_271) % 2_147_483_647;
  return seed / 2_147_483_647;
};
const TASKS = [task("one"), task("two", { dependencies: ["one"] }), task("three", { agent: WORKER2, reviewer: REVIEWER2 })];
type Play = { clock: string[]; end: unknown };

/**
 * One run, from the owner's start until nothing comes any more. What each session does about each item is fixed by
 * `seed`: it does it when it first sees it, only when it is asked again, or never. With `clocks`, the clock is set
 * back up to ten minutes or forward up to two hours at any point, by the numbers of that seed.
 */
async function play(s: Setup, seed: number, clocks: number | null): Promise<Play> {
  const next = random(seed);
  const odds = (p: number) => next() < p;
  const patience = new Map<string, number>();
  const plan: Record<string, { changes: boolean; blocked: boolean; answered: boolean }> = {};
  for (const item of ["plan:0", "plan:1", ...TASKS.flatMap(({ key }) => ["offer", "work:0", "work:1", "review:0", "review:1"].map((what) => `${what}:${key}`))])
    patience.set(item, odds(0.65) ? 0 : odds(0.7) ? 1 : Number.POSITIVE_INFINITY);
  for (const { key } of TASKS) plan[key] = { changes: odds(0.4), blocked: odds(0.3), answered: odds(0.7) };
  let declines = odds(0.5) ? 1 : 0;

  const jump = clocks === null ? null : random(clocks);
  const clock: string[] = [];
  /** By how much it was set back in all: a wait can last so much longer, since a session's last sign may lie that far ahead. */
  let behind = 0;
  const here = (where: string, p: number) => {
    if (!jump || jump() >= p) return;
    const ms = jump() < 0.6 ? 1000 + Math.floor(jump() * 10 * MINUTE) : -1000 - Math.floor(jump() * 2 * HOUR);
    behind += Math.max(0, ms);
    s.setBack(ms);
    clock.push(`${where}: ${ms}`);
  };

  const run = s.start();
  const one = (sql: string, ...args: string[]) => s.db.prepare(sql).get(...args) as Record<string, string> | undefined;
  const seen = new Map<string, number>();
  /** Whether it does something about this item now that it sees it once more. */
  const will = (item: string) => {
    const n = seen.get(item) ?? 0;
    seen.set(item, n + 1);
    return n >= patience.get(item)!;
  };
  const tasks = () =>
    s.workClaims.runTasks(run).map((t) => {
      const { agent, reviewer } = TASKS.find((x) => x.key === t.key)!;
      return { ...t, ...plan[t.key]!, agent, reviewer };
    });
  const reported = new Set<string>();
  const told = new Set<string>();
  /** What one session does in one turn. Returns whether it moved the run's work on. */
  const act = async (session: string) => {
    await s.read(session);
    here("in a turn", 0.3);
    let moved = false;
    if (session === LEAD) {
      const plans = s.db.prepare("SELECT state FROM team_plans WHERE run = ? ORDER BY revision").all(run) as Array<{ state: string }>;
      if (plans.every((p) => p.state === "declined") && will(`plan:${plans.length}`)) {
        await s.propose(run, TASKS);
        moved = true;
      }
      for (const t of tasks())
        if (reported.has(t.key) && !told.has(t.key) && t.answered) {
          told.add(t.key);
          here("before an answer", 0.7);
          await s.say(LEAD, t.agent!, "Take the other one.");
        }
    }
    for (const t of tasks()) {
      const offer = one("SELECT id FROM work_offers WHERE task = ? AND session = ? AND state = 'pending'", t.task, session);
      if (offer && will(`offer:${t.key}`)) {
        await s.accept(t.task, session);
        moved = true;
      }
      const claim = one("SELECT id FROM work_claims WHERE task = ? AND session = ? AND state = 'active'", t.task, session)?.id;
      const proposal = one("SELECT p.id FROM work_proposals p WHERE p.task = ? AND p.state = 'pending'", t.task)?.id;
      const round = Number(one("SELECT count(*) AS n FROM work_reviews WHERE task = ? AND state = 'changes-requested'", t.task)!.n);
      const verdict = proposal && one("SELECT state FROM work_reviews WHERE proposal = ? AND verdict_seq IS NOT NULL", proposal)?.state;
      if (claim && t.blocked && !reported.has(t.key)) {
        reported.add(t.key);
        await s.call(session, "report_progress", { claim, progress: "blocked", blocker: `There is no key for ${t.key}.` });
        moved = true;
      } else if (claim && (!t.blocked || told.has(t.key)) && (!proposal || verdict === "changes-requested") && will(`work:${round}:${t.key}`)) {
        await s.complete(t.task, claim, session);
        moved = true;
      }
      if (proposal && !verdict && t.reviewer === session && will(`review:${round}:${t.key}`)) {
        const review = await s.take(proposal, session);
        await (t.changes && round === 0 ? s.askForChanges(review, session) : s.approve(review, session));
        moved = true;
      }
    }
    return moved;
  };

  const sent = new Set<string>();
  const asked = new Map<string, number>();
  for (let quiet = 0; quiet < 40 + behind / MINUTE; ) {
    here("between passes", quiet < 3 ? 0.15 : 0);
    if (s.teamPlans.waitingFor(run)) {
      here("before the owner decides", 0.7);
      s.decide(run, declines-- > 0 ? "decline" : "approve");
    }
    for (const { proposal } of s.db
      .prepare("SELECT p.id AS proposal FROM work_proposals p JOIN work_reviews v ON v.proposal = p.id AND v.state = 'approved' WHERE p.state = 'pending'")
      .all() as Array<{ proposal: string }>)
      await s.confirm(proposal);
    await s.timers();
    while (s.waiting.length) {
      quiet = 0;
      const { to } = s.waiting[0]!;
      for (const { id } of s.waiting.filter((w) => w.to === to)) {
        assert.ok(!sent.has(id), `sent twice: ${clock.join("; ")}`);
        sent.add(id);
        const causes = one("SELECT causes FROM team_wakes WHERE message = ?", id)?.causes;
        for (const c of JSON.parse(causes ?? "[]") as Array<{ reason: string; subject: string }>) {
          const item = `${to} ${c.reason} ${c.subject}`;
          asked.set(item, (asked.get(item) ?? 0) + 1);
          // Once, and once more where nothing was done about it.
          assert.ok(asked.get(item)! <= 2, `asked ${asked.get(item)} times: ${item}; ${clock.join("; ")}`);
        }
      }
      here("before a turn", 0.15);
      await s.begin(to);
      // An item that is still there after its session moved the work on may be asked for once more.
      if (await act(to)) for (const item of asked.keys()) if (item.startsWith(`${to} `)) asked.set(item, 1);
      here("before a turn ends", 0.15);
      await s.end(to);
      here("after a turn", 0.15);
      await s.timers();
    }
    const step = quiet < 4 ? 1 : 6;
    s.pass(step * MINUTE);
    quiet += step;
  }
  await s.timers();

  const now = tasks();
  const keyOf = new Map(now.map((t) => [t.task, t.key]));
  for (const t of now) {
    const waits = TASKS.find((x) => x.key === t.key)!.dependencies.some((d) => s.workingState.task(now.find((x) => x.key === d)!.task)?.status !== "done");
    if (s.workingState.task(t.task)?.status !== "done" && !waits) assert.ok(t.listed, `${t.key} waits in silence: ${clock.join("; ")}`);
  }
  if (!now.length) assert.ok(s.workClaims.planStalled(run), `the plan waits in silence: ${clock.join("; ")}`);
  assert.equal(s.db.prepare("SELECT count(*) AS n FROM team_wake_causes WHERE state = 'waiting'").get()!.n, 0, clock.join("; "));
  return {
    clock,
    // What a turn changed can't be told where the clock was set back in it. The owner is asked to look, by design.
    end: {
      tasks: now.map((t) => [
        t.key,
        s.workingState.task(t.task)?.status,
        t.phase,
        t.listed && [t.listed.reason, t.listed.last],
        t.needsOwner.filter((r) => r !== "unassessed"),
      ]),
      stalls: stalls(s)
        .map((r) => `${r.session} ${r.reason} ${keyOf.get(String(r.task)) ?? ""}`)
        .sort(),
      plan: s.workClaims.planStalled(run)?.session ?? null,
    },
  };
}

// 26: a plan is declined, and the leader never writes another. 166: every task is blocked once, answered and done.
// 87: two are, after a declined plan, and nobody works on the third. 12: one stalls on the changes asked for, one on
// its offer. By the times alone, all but the last were asked too often or came to another end.
for (const seed of [26, 87, 166, 12])
  test(`run ${seed} comes to the same end wherever the clock is set back or forward, and nothing is asked more than once more`, async () => {
    const plain = await within((s) => play(s, 7919 * seed, null));
    const set = await within((s) => play(s, 7919 * seed, 104_729 * seed));
    assert.ok(set.clock.length > 0);
    assert.deepEqual(set.end, plain.end, set.clock.join("; "));
  });
