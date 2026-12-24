// AUDIT, round 2: what tonight's changes leave open, on the engine as it is composed. Each test fails, and quotes the
// sentence it holds the engine to. Nothing is fixed here.
import "./team/homes.ts";
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { engine, LEAD, REVIEWER, type Setup, task, WORKER } from "./team-engine.ts";

async function within(run: (s: Setup) => Promise<void>) {
  const s = await engine();
  try {
    await run(s);
  } finally {
    await s.close();
  }
}
const later = async (s: Setup, minutes: number) => {
  for (let i = 0; i < minutes; i++) {
    s.pass(60_000);
    await s.timers();
  }
};
/** One task, done and approved by turns that each end in the log. `before`: after the offer, before the worker's turn. */
async function done(s: Setup, before: () => unknown) {
  const { run, ids } = await s.planned([task("one")]);
  await s.quiet();
  await before();
  await s.begin(WORKER);
  const claim = await s.accept(ids.one!);
  writeFileSync(join(s.folder, "work.txt"), "x");
  await later(s, 1);
  const proposal = await s.complete(ids.one!, claim);
  await s.end(WORKER);
  await s.timers();
  await s.turn(REVIEWER, async () => void (await s.approve(await s.take(proposal))));
  await later(s, 2);
  return run;
}
const one = (s: Setup, run: string) => {
  const t = s.workClaims.runTasks(run)[0]!;
  return { status: t.status, needsOwner: t.needsOwner, listed: t.listed?.reason ?? null, waits: t.waits ?? null, found: t.found.map((f) => [f.reason, f.why]) };
};
const DONE = { status: "done", needsOwner: [], listed: null, waits: null, found: [] };

// docs/team.md, "Another session beside a turn": "Where no log tells one, ... it is work for half an hour after its last
// sign of life, the same limit as for a wake-up, so a record nobody closes doesn't count for ever." The records no longer
// count it. But the turn's own measurement goes on as long as the record is open, and says `shared` for it.
for (const session of [LEAD, REVIEWER])
  test(`AUDIT a turn of ${session} whose end its log never told, two hours before the worker's in the same folder, isn't work beside it`, () =>
    within(async (s) => {
      const run = await done(s, async () => {
        await s.begin(session);
        s.leaves(session);
        await later(s, 120);
      });
      assert.deepEqual(one(s, run), DONE);
    }));

// docs/team.md, "Another session beside a turn": "What becomes known only after the rule completed the task is a late
// change." Nothing becomes known here. The leader's client was found idle, so its turn was over before the worker's
// began, and the rule went by that. The leader's next turn clears that word (`idle_at`), and the old record then counts
// for half an hour after its last sign of life, into the worker's turn.
test("AUDIT a completed task stays as it is when a session that was found idle before the worker's turn begins its next one", () =>
  within(async (s) => {
    const run = await done(s, async () => {
      await s.begin(LEAD);
      s.leaves(LEAD);
      await later(s, 4);
      // Without this the turn's own measurement says `shared` (the test above).
      await s.restart();
      await later(s, 2);
    });
    assert.deepEqual(one(s, run), DONE);
    s.busy(LEAD);
    await later(s, 3);
    assert.deepEqual(one(s, run), DONE);
  }));
