// Nothing a session was told of waits in silence, whatever the computer's clock did meanwhile (src/team-owed.ts and
// `silentSince` in src/team-work.ts; docs/team.md, "Unfinished work"). With the clock set back in a turn, that turn can
// end before the time it was told something in it, and no recorded time then says that a turn followed.
import "./team/homes.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import type { WakeReason } from "../src/api-types.ts";
import { engine, LEAD, REVIEWER, type Setup, task, type Turn, WORKER } from "./team-engine.ts";

const MINUTE = 60_000;

/** A run up to the moment `session` is to act, and what it does in its first turn, if that isn't nothing. */
interface Silent {
  who: string;
  session: string;
  last: WakeReason;
  /** How many wake-ups it gets for it. A session that took a task itself is asked once, and a leader is told of a blocker once. */
  asked: 1 | 2;
  /** The task's place on the owner's list in the end, as reason and last; none for the leader's own plan. */
  listed: [string, string] | null;
  before(s: Setup): Promise<{ run: string; first?: Turn }>;
}
const blockedOn = async (s: Setup, claim: string) => s.call(WORKER, "report_progress", { claim, progress: "blocked", blocker: "There is no key." });
const SILENT: Silent[] = [
  {
    who: "a worker that was offered a task",
    session: WORKER,
    last: "task-offered",
    asked: 2,
    listed: ["stalled", "task-offered"],
    before: (s) => s.planned([task("one")]),
  },
  {
    who: "a worker that holds one",
    session: WORKER,
    last: "work-open",
    asked: 1,
    listed: ["stalled", "work-open"],
    async before(s) {
      const { run, ids } = await s.planned([task("one")]);
      await s.quiet();
      await s.turn(WORKER, (session) => s.accept(ids.one!, session));
      return { run };
    },
  },
  {
    who: "a named reviewer",
    session: REVIEWER,
    last: "review-ready",
    asked: 2,
    listed: ["stalled", "review-ready"],
    async before(s) {
      const { run, ids } = await s.planned([task("one")]);
      await s.quiet();
      await s.turn(WORKER, async (session) => s.complete(ids.one!, await s.accept(ids.one!, session), session));
      return { run };
    },
  },
  { who: "a leader that is to plan", session: LEAD, last: "plan-requested", asked: 2, listed: null, before: async (s) => ({ run: s.start() }) },
  {
    who: "a leader that was told of a blocker",
    session: LEAD,
    last: "task-blocked",
    asked: 1,
    listed: ["worker-blocked", "unanswered"],
    async before(s) {
      const { run, ids } = await s.planned([task("one")]);
      await s.quiet();
      await s.turn(WORKER, async (session) => blockedOn(s, await s.accept(ids.one!, session)));
      return { run };
    },
  },
];

async function within(run: (s: Setup) => Promise<void>) {
  const s = await engine();
  try {
    await run(s);
  } finally {
    await s.close();
  }
}

const listed = (s: Setup, run: string) => {
  const task = s.workClaims.runTasks(run)[0];
  return task?.listed ? [task.listed.reason, task.listed.last] : null;
};
/** Whether the owner is shown that it waits for them. */
const shown = (s: Setup, run: string) => listed(s, run) !== null || s.workClaims.planStalled(run) !== null;
const wakesFor = (s: Setup, { session, last }: Silent) => s.teamWakes.list().filter((w) => w.recipient === session && w.causes.some((c) => c.reason === last));
/** What the engine does by itself for so many minutes. Each delivery is a turn of its session, which does what `does` says. */
async function pass(s: Setup, minutes: number, does: Record<string, Turn> = {}, step = MINUTE) {
  const until = Date.now() + minutes * MINUTE;
  while (Date.now() < until) {
    await s.timers();
    while (s.waiting.length) {
      const { to } = s.waiting[0]!;
      await s.turn(to, does[to] ?? s.read);
      await s.timers();
    }
    s.pass(step);
  }
  await s.timers();
}
/** It reads its tasks, the clock is set back, and its turn ends before it had read them, by the times recorded. */
const hushed =
  (s: Setup): Turn =>
  async (session) => {
    await s.read(session);
    s.setBack(5000);
  };

for (const silent of SILENT)
  test(`${silent.who}: its turn ended before it was told, by a clock set back five seconds in it. After half an hour ${silent.asked === 2 ? "it is asked once more, and then " : ""}the owner is shown it`, () =>
    within(async (s) => {
      const { run } = await silent.before(s);
      const does = { [silent.session]: hushed(s) };
      await pass(s, 28, does);
      assert.deepEqual([wakesFor(s, silent).length, shown(s, run)], [1, false], "its turn may only be late");
      // Another engine goes by when it was told, not by its own beginning.
      await s.restart();
      await pass(s, 5, does);
      assert.deepEqual([wakesFor(s, silent).length, shown(s, run)], [silent.asked, silent.asked === 1]);
      await pass(s, 32, does);
      assert.deepEqual([wakesFor(s, silent).length, shown(s, run), listed(s, run)], [silent.asked, true, silent.listed]);
      const stalls = () => s.db.prepare("SELECT count(*) AS n FROM team_stalls").get()!.n;
      assert.equal(stalls(), silent.last === "task-blocked" ? 0 : 1);
      // Nothing more comes of it.
      await pass(s, 65, does, 5 * MINUTE);
      assert.deepEqual([wakesFor(s, silent).length, listed(s, run)], [silent.asked, silent.listed]);
      assert.equal(stalls(), silent.last === "task-blocked" ? 0 : 1);
      assert.equal(s.causes("task-stalled").length, silent.listed?.[0] === "stalled" ? 1 : 0);
    }));

test("a turn that counted as over by its silence, and is read later, raises and lists nothing a second time", () =>
  within(async (s) => {
    const { run } = await s.planned([task("one")]);
    const [offered] = SILENT;
    const from = Date.now();
    // It takes the wake-up and reads its tasks, and its log shows nothing of the turn.
    const mute = async (minutes: number) => {
      const until = Date.now() + minutes * MINUTE;
      while (Date.now() < until) {
        await s.timers();
        for (const { to } of s.waiting.splice(0)) await s.read(to);
        s.pass(MINUTE);
      }
    };
    await mute(33);
    assert.deepEqual([wakesFor(s, offered!).length, shown(s, run)], [2, false]);
    const late = async (at: number) => {
      s.writesLog(WORKER, { phase: "start", at });
      s.writesLog(WORKER, { phase: "end", at: at + 20_000 });
      await s.timers();
    };
    await late(from + 2 * MINUTE);
    await mute(4);
    assert.deepEqual([wakesFor(s, offered!).length, shown(s, run)], [2, false], "it is the turn it was asked again for");
    await mute(32);
    assert.deepEqual([wakesFor(s, offered!).length, listed(s, run)], [2, offered!.listed]);
    await late(from + 36 * MINUTE);
    await mute(35);
    assert.deepEqual([wakesFor(s, offered!).length, listed(s, run)], [2, offered!.listed]);
    assert.equal(s.db.prepare("SELECT count(*) AS n FROM team_stalls").get()!.n, 1);
  }));

test("a session that is at work, or whose log still grows, isn't silent, however long that takes: it is asked again once its turn ends", () =>
  within(async (s) => {
    const { run } = await s.planned([task("one")]);
    const [offered] = SILENT;
    await s.timers();
    for (const { to } of s.waiting.splice(0)) await s.read(to);
    for (let i = 0; i < 5; i++) {
      await pass(s, 20);
      s.writesLog(WORKER);
    }
    assert.deepEqual([wakesFor(s, offered!).length, shown(s, run)], [1, false]);
    await s.begin(WORKER);
    s.says.set(WORKER, "busy");
    for (let i = 0; i < 2; i++) await pass(s, 20);
    assert.deepEqual([wakesFor(s, offered!).length, shown(s, run)], [1, false]);
    // After an hour without a sign of work its turn may be stuck (src/team-quiet-turns.ts). That is shown, and no more.
    for (let i = 0; i < 2; i++) await pass(s, 20);
    assert.deepEqual(
      [wakesFor(s, offered!).length, listed(s, run), s.db.prepare("SELECT count(*) AS n FROM team_stalls").get()!.n],
      [1, ["turn-quiet", "task-offered"], 0],
    );
    // Its turn ends as any does, and then it is asked.
    s.says.delete(WORKER);
    await s.end(WORKER);
    await pass(s, 3);
    // It was, and only read: that is a stall like any other, and nothing of the quiet turn is left.
    assert.deepEqual([wakesFor(s, offered!).length, listed(s, run)], [2, ["stalled", "task-offered"]]);
  }));

// ---- the clock set back anywhere ----

/** Numbers that look random and are the same every time, from a seed. */
const random = (seed: number) => () => {
  seed = (seed * 48_271) % 2_147_483_647;
  return seed / 2_147_483_647;
};
/**
 * What is unfinished and nobody sees: no session at work on it, no wake-up on its way or held with a reason that is
 * shown, and nothing listed for the owner.
 */
function unseen(s: Setup, run: string): string[] {
  const wakes = s.teamWakes.list();
  const moving = (session: string | null) =>
    session !== null &&
    (wakes.some((w) => w.recipient === session && (w.state === "waiting" ? w.hold !== null : ["sending", "sent", "uncertain"].includes(w.state))) ||
      (s.db.prepare("SELECT 1 FROM turn_records WHERE session = ? AND ended IS NULL").get(session) !== undefined && s.teamWakes.left(session) === null));
  const tasks = s.workClaims.runTasks(run).filter((t) => t.phase !== "waiting" || s.workingState.task(t.task)?.status !== "done");
  if (!tasks.length) return shown(s, run) || moving(LEAD) ? [] : ["the plan"];
  return tasks.flatMap((t) => (t.listed || [WORKER, REVIEWER, LEAD].some(moving) ? [] : [t.key]));
}

/** How often each is played: with the clock set back at every point, and then each time at others. Without silentSince each kind is stuck in one of these at least. */
const PLAYED = 5;
for (const [i, silent] of SILENT.entries())
  test(`${silent.who} and never does it: with the clock set back up to a minute at any points or at every one, within 65 minutes the owner is shown it or something is under way`, async () => {
    for (let n = 0; n < PLAYED; n++)
      await within(async (s) => {
        const next = random(1000 * (i + 1) + 4 + n);
        const steps: string[] = [];
        const here = (where: string) => {
          if (n > 0 && next() < 0.5) return;
          const ms = 1000 + Math.floor(next() * 59_000);
          s.setBack(ms);
          steps.push(`${where}: ${ms}`);
        };
        const { run } = await silent.before(s);
        const until = Date.now() + 65 * MINUTE;
        here("before it is sent");
        // The housekeeping pass is made each minute. Most of those in which nothing can happen yet are left out.
        for (let idle = 1; Date.now() < until; idle++) {
          await s.timers();
          if (s.waiting.length) idle = 0;
          while (s.waiting.length) {
            const { to } = s.waiting[0]!;
            here("before its turn");
            await s.begin(to);
            here("in its turn");
            if (next() < 0.7) await s.read(to);
            here("after it read");
            await s.end(to);
            here("after its turn");
            await s.timers();
          }
          s.pass(idle === 3 ? 24 * MINUTE : MINUTE);
        }
        await s.timers();
        assert.deepEqual(unseen(s, run), [], `${steps.join("; ")}\n${JSON.stringify([s.teamWakes.list(), s.workClaims.runTasks(run)], null, 1)}`);
      });
  });
