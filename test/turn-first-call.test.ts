// A turn that was under way, or over, before the engine read its folder (src/turn-changes.ts). Seen in a run of real
// sessions: a woken session's first answer came within a second of its prompt, and the engine reads the logs every two.
// So half of all turns were measured "only from partway through", and every task they were part of waited for the owner.
// Team had looked at the folder right before the message, and the turn is measured from there.
import assert from "node:assert/strict";
import { test } from "node:test";
import { folder, found, LEAD, setup, wait, WORKER } from "./team-baselines-setup.ts";

const measured = (s: Awaited<ReturnType<typeof setup>>) =>
  s.parts.db
    .prepare("SELECT c.status, c.files FROM turn_records t JOIN turn_changes c ON c.id = t.changes_id WHERE t.session = ? ORDER BY t.id DESC LIMIT 1")
    .all(WORKER)
    .map((r) => [r.status, (JSON.parse(String(r.files)) as Array<{ path: string }>).map((f) => f.path).sort()]);

test("a turn whose first call came before its folder was read is measured from right before its message, and its task is completed", async (t) => {
  for (const over of [false, true]) {
    const s = await setup(folder(t, "ac-first-call-"));
    const claim = await s.claim();
    assert.equal(await s.baseline(), true);
    s.log(WORKER, "start");
    await wait(2);
    s.write("src/first.js", "one\n");
    s.log(WORKER, undefined, { used: true });
    await wait(2);
    // It may also be over by the time it is noticed: then what the folder holds is all there is to read.
    if (!over) await s.poll();
    s.write("src/second.js", "two\n");
    await wait(2);
    s.log(WORKER, "end");
    await s.poll();
    assert.deepEqual(measured(s), [["complete", ["src/first.js", "src/second.js"]]]);
    assert.equal(await s.finish(claim), "done", JSON.stringify(s.view().found));
    await s.stop();
  }
});

test("what the owner decides is still found in that time: a sensitive file, and one that is gone", async (t) => {
  for (const what of ["src/billing.ts", "old-3.txt"]) {
    const s = await setup(folder(t, "ac-first-call-sensitive-"));
    const claim = await s.claim();
    await s.baseline();
    s.log(WORKER, "start");
    await wait(2);
    if (what === "old-3.txt") s.delete(what);
    else s.write(what, "paid\n");
    s.log(WORKER, undefined, { used: true });
    await wait(2);
    await s.poll();
    await wait(2);
    s.log(WORKER, "end");
    await s.poll();
    assert.equal(await s.finish(claim), "open");
    assert.deepEqual(
      found(s).map(([reason, why]) => [reason, why]),
      [["sensitive-change", "files"]],
      what,
    );
    await s.stop();
  }
});

test("with another session at work in the folder around the turn nothing is taken for known, and the owner is asked", async (t) => {
  const s = await setup(folder(t, "ac-first-call-beside-"));
  const claim = await s.claim();
  s.log(LEAD, "start");
  await s.poll();
  await s.baseline();
  s.log(WORKER, "start");
  await wait(2);
  s.write("src/first.js", "one\n");
  s.log(WORKER, undefined, { used: true });
  await wait(2);
  await s.poll();
  await wait(2);
  s.log(WORKER, "end");
  await s.poll();
  assert.equal(measured(s)[0]![0], "partial");
  s.log(LEAD, "end");
  await s.poll();
  assert.equal(await s.finish(claim), "open");
  assert.ok(
    found(s).some(([reason, why]) => reason === "unassessed" && why === "measured-late"),
    JSON.stringify(found(s)),
  );
  await s.stop();
});
