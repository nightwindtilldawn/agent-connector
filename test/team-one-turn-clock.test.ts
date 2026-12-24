// The paths of test/team-one-turn.ts with the computer's clock set back between their steps, also before the wake-up is
// sent. Times can't be compared then: a turn looks older than the wake-up that started it, and an old one newer. No
// second session is let in because of that. Where it can't be told that the turn is over, the hold goes on for a while.
import assert from "node:assert/strict";
import { test } from "node:test";
import { REVIEWER2, WORKER, WORKER2, engine, task } from "./team-engine.ts";
import { type Between, follow, PATHS } from "./team-one-turn.ts";

// Three milliseconds more, since every step here is on a whole second: two turns that end at the very same time in one
// log, without ids, are one mark read twice to the turn records (docs/team.md, "The log's order says what came first").
const FIVE_SECONDS = 5003;

const back = (what: string, ms: number, comes: Between["comes"], restart = false): Between => ({
  what: `the clock is set back ${what}`,
  comes,
  clock: true,
  async does(s) {
    s.setsBack(ms);
    if (restart) await s.restart();
  },
});

for (const path of PATHS) {
  test(`one turn at a time in a folder, with the clock set back 10 minutes between any two steps: ${path.what}`, async () => {
    for (let k = -1; k < path.held.length; k++)
      await follow(
        path,
        "folder",
        back("10 minutes", 10 * 60_000, (after) => after === k),
      );
  });
  test(`one turn at a time in a folder, with the clock set back 5 seconds between every other two steps: ${path.what}`, async () => {
    for (const odd of [0, 1])
      await follow(
        path,
        "folder",
        back("5 seconds", FIVE_SECONDS, (after) => Math.abs(after) % 2 === odd),
      );
  });
  for (const rule of ["working sessions", "the session itself"] as const)
    if (rule !== "the session itself" || !path.unwoken)
      test(`${rule}, by the same evidence, with the clock set back and a restart between all steps: ${path.what}`, () =>
        follow(
          path,
          rule,
          back("5 seconds, with a restart", FIVE_SECONDS, () => true, true),
        ));
}

test("a folder is held for half an hour at most by a clock nobody sets, however often the computer's is set back", async () => {
  const s = await engine();
  try {
    const run = s.start();
    await s.propose(run, [task("one"), task("two", { agent: WORKER2, reviewer: REVIEWER2 })]);
    await s.quiet();
    s.decide(run, "approve");
    await s.workClaims.teamSettled();
    await s.timers();
    await s.begin(WORKER);
    await s.timers();
    const waiting = () => s.teamWakes.list().find((w) => w.recipient === WORKER2 && w.state === "waiting");
    assert.deepEqual([waiting()?.hold, waiting()?.heldBy], ["folder-busy", WORKER]);
    // Its client has it in that turn all the time.
    for (let minutes = 5; minutes <= 25; minutes += 5) {
      s.pass(5 * 60_000);
      s.setsBack(4 * 60_000);
      await s.timers();
      assert.equal(waiting()?.hold, "folder-busy", `after ${minutes} minutes`);
    }
    s.pass(5 * 60_000);
    await s.timers();
    assert.equal(waiting(), undefined);
    assert.equal(s.dispatched.filter((d) => d.to === WORKER2).length, 1);
  } finally {
    await s.close();
  }
});

test("a read of the tasks holds the folder though an earlier one, from before the clock was set back, looks newer", async () => {
  const s = await engine();
  try {
    const run = s.start();
    await s.propose(run, [task("one"), task("two", { agent: WORKER2, reviewer: REVIEWER2 })]);
    await s.quiet();
    s.decide(run, "approve");
    await s.workClaims.teamSettled();
    await s.timers();
    // Its wake-up is answered and its turn over, while the run is paused.
    s.teamRuns.pause(run);
    await s.turn(WORKER, s.read);
    await s.timers();
    s.setsBack(10 * 60_000);
    await s.timers();
    // Then the owner writes to it.
    await s.say("owner", WORKER);
    s.takes(WORKER);
    await s.read(WORKER);
    s.teamRuns.resume(run);
    s.pass(1000);
    await s.timers();
    const [wake] = s.teamWakes.list().filter((w) => w.recipient === WORKER2 && w.state !== "cancelled");
    assert.deepEqual([wake?.state, wake?.hold, wake?.heldBy], ["waiting", "folder-busy", WORKER]);
  } finally {
    await s.close();
  }
});

test("an engine that restarts long after the clock was set back still knows which times say nothing", async () => {
  const s = await engine();
  try {
    const run = s.start();
    await s.propose(run, [task("one"), task("two", { agent: WORKER2, reviewer: REVIEWER2 })]);
    await s.quiet();
    await s.turn(WORKER, s.read);
    await s.timers();
    s.setsBack(10 * 60_000);
    await s.timers();
    // The owner writes to it. Neither its client nor its log tells of the turn. By its time, the read is from before the
    // recorded turn ended.
    s.says.set(WORKER, "unknown");
    await s.say("owner", WORKER);
    s.takes(WORKER);
    await s.read(WORKER);
    // The clock is past all that was noted before it was set back.
    s.pass(12 * 60_000);
    await s.restart();
    s.decide(run, "approve");
    await s.workClaims.teamSettled();
    await s.timers();
    const [wake] = s.teamWakes.list().filter((w) => w.recipient === WORKER2);
    assert.deepEqual([wake?.state, wake?.hold, wake?.heldBy], ["waiting", "folder-busy", WORKER]);
  } finally {
    await s.close();
  }
});
