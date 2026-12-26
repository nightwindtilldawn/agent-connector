// A turn of another session that nothing ended, beside a worker's in the same folder (src/team-beside.ts), on the engine as
// it is composed: over once its session has left it, and what the rule went by when it completed a task is no news later.
// The rule by itself is in test/team-beside.test.ts, the folders and logs in test/team-baselines.test.ts.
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

const measured = (s: Setup) =>
  s.db
    .prepare("SELECT status FROM turn_changes WHERE session = ?")
    .all(WORKER)
    .map((r) => r.status);

// docs/team.md, "Another session beside a turn": "Where no log tells one, ... it is work for half an hour after its last
// sign of life, the same limit as for a wake-up, so a record nobody closes doesn't count for ever."
for (const session of [LEAD, REVIEWER])
  test(`a turn of ${session} whose end its log never told, two hours before the worker's in the same folder, isn't work beside it, though it is still being measured`, () =>
    within(async (s) => {
      const run = await done(s, async () => {
        await s.begin(session);
        s.leaves(session);
        await later(s, 120);
      });
      assert.deepEqual(one(s, run), DONE);
      assert.deepEqual(measured(s), ["shared"], "what every project's page shows stays as it is");
    }));

// The same section: "A turn that was over before this one began stays over."
test("a turn that its session had left before the worker's began stays over when that session begins its next one before the task is decided", () =>
  within(async (s) => {
    const { run, ids } = await s.planned([task("one")]);
    await s.quiet();
    await s.begin(REVIEWER);
    s.leaves(REVIEWER);
    await later(s, 4);
    await s.begin(WORKER);
    const claim = await s.accept(ids.one!);
    writeFileSync(join(s.folder, "work.txt"), "x");
    await later(s, 1);
    const proposal = await s.complete(ids.one!, claim);
    await s.end(WORKER);
    await s.timers();
    // Its client says that it is at work, some time before its log says that a turn began.
    s.busy(REVIEWER);
    await later(s, 2);
    await s.turn(REVIEWER, async () => void (await s.approve(await s.take(proposal))));
    await later(s, 2);
    assert.deepEqual(one(s, run), DONE);
  }));

// The same section: "What becomes known only after the rule completed the task is a late change", and nothing else is.
for (const restarted of [false, true])
  test(`a completed task stays as it is when a session that had left its turn before the worker's begins its next one${restarted ? ", also where the engine was restarted in that turn" : ""}`, () =>
    within(async (s) => {
      const run = await done(s, async () => {
        await s.begin(LEAD);
        s.leaves(LEAD);
        await later(s, 4);
        if (restarted) await s.restart();
        await later(s, 2);
      });
      assert.deepEqual(one(s, run), DONE);
      s.busy(LEAD);
      await later(s, 3);
      assert.deepEqual(one(s, run), DONE, "its client says it is at work again");
      await s.begin(LEAD);
      await later(s, 3);
      assert.deepEqual(one(s, run), DONE, "its log has the next turn");
      await s.restart();
      await later(s, 3);
      assert.deepEqual(one(s, run), DONE, "after a restart");
    }));

test("a completed task is a late change once the log shows that a turn its session seemed to have left went on into the worker's", () =>
  within(async (s) => {
    let worked = 0;
    const run = await done(s, async () => {
      await s.begin(LEAD);
      s.leaves(LEAD);
      await later(s, 4);
      worked = Date.now();
    });
    assert.deepEqual(one(s, run), DONE);
    s.writesLog(LEAD, { phase: "end", at: worked + 30_000 });
    await s.readLogs();
    await later(s, 3);
    assert.deepEqual(one(s, run), { ...DONE, needsOwner: ["late-change"], listed: "late-change", found: [["late-change", "shared-folder"]] });
  }));
