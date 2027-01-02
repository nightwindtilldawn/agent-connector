// A turn the engine was started again in, or right after, is assessed like any other (src/team-baselines.ts,
// takeUpTurns). Seen in a long exercise with real sessions: the engine's process was ended while four builders worked or
// had just finished, and every one of their tasks waited for the owner, in a night nobody was there.
// Real engines, ledgers, snapshots and logs in temporary folders. `killed` ends one without letting it finish anything.
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { RESTARTED_NOTE } from "../src/turn-changes.ts";
import { folder, git, OTHER, setup, WORKER, wait } from "./team-baselines-setup.ts";

type World = Awaited<ReturnType<typeof setup>>;

/** The engine's process is gone: nothing it had under way is written any more. Then the next one starts. */
async function killed(s: World, meanwhile: () => void = () => {}) {
  const { db, teamBaselines } = s.parts;
  const { turnChanges } = s.turns;
  db.close();
  // What it had begun of its git work ends by itself: two processes never write one store here.
  await Promise.allSettled([teamBaselines.settled(), turnChanges.settled()]);
  await wait(5);
  meanwhile();
  s.start();
}
const found = (s: World) => s.view().found.map((f) => [f.reason, f.why, ...f.files.map((x) => `${x.status} ${x.path}`)]);
/** The worker's measured turns, as the page is given them. */
const measured = (s: World) =>
  (s.parts.db.prepare("SELECT status, note, files FROM turn_changes WHERE session = ? ORDER BY id").all(WORKER) as Array<Record<string, string | null>>).map(
    (r) => [r.status, r.note, (JSON.parse(r.files!) as Array<{ status: string; path: string }>).map((f) => `${f.status} ${f.path}`)],
  );

test("a turn that goes on over the engine's end is compared and measured from before it began, and its task completes", async (t) => {
  for (const times of [1, 2]) {
    const s = await setup(folder(t, "ac-team-over-"));
    const claim = await s.claim();
    await s.baseline();
    s.log(WORKER, "start");
    await s.poll();
    s.write("before.txt", "one\n");
    for (let i = 0; i < times; i++) {
      await killed(s, () => s.write(`down-${i}.txt`, "two\n"));
      await s.poll();
      await s.turns.reconcile();
      s.write(`after-${i}.txt`, "three\n");
    }
    s.log(WORKER, "end");
    await s.poll();
    await s.turns.reconcile();
    await s.settled();
    assert.deepEqual(s.checks(), [{ state: "complete", files: "[]" }]);
    const all = Array.from({ length: times }, (_, i) => [`A after-${i}.txt`, `A down-${i}.txt`]).flat();
    assert.deepEqual(measured(s), [["complete", RESTARTED_NOTE, [...all.slice().sort(), "A before.txt"].sort()]]);
    assert.equal(await s.finish(claim), "done", JSON.stringify(found(s)));
    await s.stop();
  }
});

test("a turn that had ended and was still being compared when the engine went is taken up, and so is one that ended meanwhile", async (t) => {
  for (const ended of ["before", "meanwhile"] as const) {
    const s = await setup(folder(t, "ac-team-closing-"));
    const claim = await s.claim();
    await s.baseline();
    s.log(WORKER, "start");
    await s.poll();
    s.write("work.txt", "one\n");
    const end = () => s.log(WORKER, "end");
    if (ended === "before") {
      end();
      // Its end is read and on record, and nothing waits for what comes of it.
      s.parts.engine.poll();
      assert.deepEqual(
        s.checks().map((c) => c.state),
        ["under-way"],
      );
    }
    await killed(s, ended === "before" ? undefined : end);
    await s.poll();
    await s.turns.reconcile();
    await s.settled();
    assert.deepEqual(s.checks(), [{ state: "complete", files: "[]" }], ended);
    assert.deepEqual(measured(s), [["complete", RESTARTED_NOTE, ["A work.txt"]]], ended);
    assert.equal(await s.finish(claim), "done", `${ended}: ${JSON.stringify(found(s))}`);
    await s.stop();
  }
});

test("a whole turn while no engine ran is compared with the last look from before it", async (t) => {
  const s = await setup(folder(t, "ac-team-down-"));
  const claim = await s.claim();
  await s.baseline();
  await killed(s, () => {
    s.log(WORKER, "start");
    s.write("work.txt", "one\n");
    s.log(WORKER, "end");
  });
  await s.poll();
  await s.turns.reconcile();
  await s.settled();
  assert.deepEqual(measured(s), [["complete", RESTARTED_NOTE, ["A work.txt"]]]);
  assert.equal(await s.finish(claim), "done", JSON.stringify(found(s)));
  await s.stop();
});

test("what is the owner's stays the owner's over a restart: done before it, while no engine ran, after it, and also where it was put back", async (t) => {
  for (const when of ["before", "down", "after", "seen and put back"] as const) {
    const s = await setup(folder(t, "ac-team-over-owner-"), { files: { "src/billing.ts": "1\n" } });
    const claim = await s.claim();
    await s.baseline();
    s.log(WORKER, "start");
    await s.poll();
    const change = () => {
      s.delete("old-3.txt");
      s.write("src/billing.ts", "2\n");
    };
    if (when === "before") change();
    if (when === "seen and put back") {
      change();
      // Something has the folder looked at while the turn goes on.
      await s.baseline();
      s.write("old-3.txt", "old 3\n");
      rmSync(join(s.project, "src/billing.ts"));
      s.write("src/billing.ts", "1\n");
    }
    await killed(s, when === "down" ? change : undefined);
    await s.poll();
    await s.turns.reconcile();
    if (when === "after") change();
    s.log(WORKER, "end");
    await s.poll();
    await s.turns.reconcile();
    assert.equal(await s.finish(claim), "open", when);
    const files = new Set(found(s).flatMap(([reason, , ...its]) => (reason === "sensitive-change" ? its : [])));
    assert.ok(files.has("D old-3.txt") && files.has("M src/billing.ts"), `${when}: ${JSON.stringify(found(s))}`);
    assert.ok(!found(s).some(([reason]) => reason === "unassessed"), `${when}: ${JSON.stringify(found(s))}`);
    await s.stop();
  }
});

test("nobody guesses: a check of an engine that wrote none of it down, of another turn by now, or beside another session's work isn't taken up as if it were whole", async (t) => {
  for (const how of ["nothing written", "another turn", "another session"] as const) {
    const s = await setup(folder(t, "ac-team-over-lost-"), { second: how === "another session" });
    const claim = await s.claim();
    await s.baseline();
    if (how === "another session") {
      s.log(OTHER, "start");
      await s.poll();
    }
    s.log(WORKER, "start");
    await s.poll();
    if (how === "nothing written") s.parts.db.exec("UPDATE team_turn_checks SET goes_on = NULL");
    if (how === "another turn") s.parts.db.exec("UPDATE team_turn_checks SET goes_on = json_set(goes_on, '$.started', 1)");
    await killed(s);
    s.log(WORKER, "end");
    await s.poll();
    await s.turns.reconcile();
    assert.equal(await s.finish(claim), "open", how);
    assert.deepEqual(found(s), [["unassessed", "not-measured"]], how);
    await s.stop();
  }
});

test("a branch a turn went to over a restart is judged by where git's record stood before the turn", async (t) => {
  const s = await setup(folder(t, "ac-team-over-branch-"), { repository: "project" });
  const on = (...args: string[]) => git(s.project, ...args);
  on("add", "-A");
  on("commit", "-qm", "first");
  on("switch", "-qc", "one");
  s.write("src/one.js", "one\n");
  on("add", "-A");
  on("commit", "-qm", "one");
  const claim = await s.claim();
  await s.baseline();
  s.log(WORKER, "start");
  await s.poll();
  await killed(s, () => on("switch", "-qc", "two", "-"));
  on("reset", "-q", "--hard");
  s.write("src/two.js", "two\n");
  on("add", "-A");
  on("commit", "-qm", "two");
  s.log(WORKER, "end");
  await s.poll();
  await s.turns.reconcile();
  assert.equal(await s.finish(claim), "done", JSON.stringify(found(s)));
  await s.stop();
});
