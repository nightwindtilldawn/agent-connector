// The paths of test/team-one-turn.ts with the first session moving to another folder after any one of their steps, by its
// client's word and by its log's. Its changes are still measured where its turn began, or was to begin: that is the
// folder a run was charged for. So that folder is held as before, whatever became of the wake-up's delivery by then.
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { engine, LEAD, type Setup, task, WORKER, WORKER2 } from "./team-engine.ts";
import { follow, PATHS } from "./team-one-turn.ts";

const away = async (s: Setup) => {
  mkdirSync(join(s.folder, "away"), { recursive: true });
  await s.moves(WORKER, join(s.folder, "away"));
};

for (const path of PATHS)
  test(`one turn at a time in a folder, with the first session moving to another after any one step: ${path.what}`, async () => {
    for (let k = path.placedAfter ?? 0; k < path.held.length; k++)
      await follow(path, "folder", { what: "it moves to another folder", comes: (after) => after === k, does: away, sign: true });
  });

test("a message that a run is charged for in another folder doesn't let go of the one the session's turn is in", async () => {
  const s = await engine();
  try {
    for (const name of ["lead", "reviewer", "reviewer2", "other"]) {
      mkdirSync(join(s.folder, name), { recursive: true });
      await s.moves(`test:${name}`, join(s.folder, name));
    }
    const run = s.start();
    await s.propose(run, [task("one"), task("two", { agent: WORKER2, reviewer: "test:reviewer2" })]);
    await s.quiet();
    s.decide(run, "approve");
    await s.workClaims.teamSettled();
    await s.timers();
    // Its wake-up's turn reads its tasks and moves on, and its log is behind. Then its leader writes to it there.
    s.takes(WORKER);
    await s.read(WORKER);
    await away(s);
    await s.say(LEAD, WORKER);
    s.pass(1000);
    await s.timers();
    const waiting = s.teamWakes.list().find((w) => w.recipient === WORKER2 && w.state === "waiting");
    assert.deepEqual([waiting?.hold, waiting?.heldBy], ["folder-busy", WORKER]);
    const folders = s.db.prepare(
      "SELECT count(DISTINCT t.folder) AS n FROM team_turns t JOIN agent_messages m ON m.id = t.message WHERE m.to_session = 'worker'",
    );
    assert.equal(folders.get()!.n, 2, "the run is charged for both folders");
  } finally {
    await s.close();
  }
});
