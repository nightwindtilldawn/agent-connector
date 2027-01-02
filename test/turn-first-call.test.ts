// A turn that was under way, or over, before the engine read its folder (src/turn-changes.ts). Seen in a run of real
// sessions: a woken session's first answer came within a second of its prompt, and the engine reads the logs every two.
// So half of all turns were measured "only from partway through", and every task they were part of waited for the owner.
// Team had looked at the folder right before the message, and the turn is measured from there.
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { TOGETHER_NOTE } from "../src/turn-changes.ts";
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

// Seen in the second long exercise: a leader's message had waited for the end of its builder's turn. The answer to it
// was over two seconds later, before the folder had been read at its start, and the last look was from minutes before.
test("a turn that began right at the end of its session's last one and was over at once is measured together with it", async (t) => {
  for (const [second, held, files] of [
    [null, "done", []],
    ["src/quick.js", "done", ["src/quick.js"]],
    ["src/billing.ts", "open", ["src/billing.ts"]],
  ] as const) {
    const s = await setup(folder(t, "ac-right-after-"));
    const claim = await s.claim();
    await s.baseline();
    // No look from right before the second turn: the one before its session's first is older than that.
    s.turns.turnChanges.earlier = () => undefined;
    s.log(WORKER, "start");
    await s.poll();
    await s.settled();
    await wait(2);
    s.write("src/work.js", "one\n");
    s.log(WORKER, undefined, { used: true });
    await wait(2);
    s.log(WORKER, "end");
    await wait(2);
    s.log(WORKER, "start");
    if (second) s.write(second, "two\n");
    await wait(2);
    s.log(WORKER, "end");
    await s.poll();
    await s.settled();
    const turns = s.parts.db
      .prepare(
        "SELECT t.changes, c.status, c.note, c.files FROM turn_records t LEFT JOIN turn_changes c ON c.id = t.changes_id WHERE t.session = ? ORDER BY t.id",
      )
      .all(WORKER)
      .map((r) => [r.changes, r.status, r.note, (JSON.parse(String(r.files)) as Array<{ path: string; before?: true }>).map((f) => f.path).sort()]);
    const all = ["src/work.js", ...files].sort();
    assert.deepEqual(turns, [
      ["recorded", "complete", null, all],
      ["recorded", "complete", TOGETHER_NOTE, all],
    ]);
    assert.equal(await s.finish(claim), held, JSON.stringify(s.view().found));
    await s.stop();
  }
});

// Found by the fourth independent review: what the second turn undid of the first was in neither look the two were
// compared by, and a file the first had made was gone without a word.
test("a turn measured with the one before it tells also what it undid of that one's: a file deleted, renamed or put back", async (t) => {
  for (const [name, does, files, held] of [
    ["deleted", (s: Ready) => s.delete("src/made.js"), ["D src/made.js", "before M src/work.js"], "open"],
    ["renamed", (s: Ready) => (s.delete("src/made.js"), s.write("src/moved.js", MADE)), ["R src/moved.js", "before M src/work.js"], null],
    ["put back", (s: Ready) => writeFileSync(join(s.project, "src/work.js"), "zero\n"), ["M src/work.js", "before A src/made.js"], null],
    // The first turn made its copy. Over both, the original was renamed to it.
    ["copied, then deleted", (s: Ready) => s.delete("src/kept.js"), ["D src/kept.js", "before M src/work.js", "before R src/made.js"], "open"],
  ] as const) {
    const s = await setup(folder(t, "ac-right-after-undone-"), { files: { "src/work.js": "zero\n", "src/kept.js": MADE } });
    const claim = await s.claim();
    await s.baseline();
    s.turns.turnChanges.earlier = () => undefined;
    s.log(WORKER, "start");
    await s.poll();
    await s.settled();
    await wait(2);
    writeFileSync(join(s.project, "src/work.js"), "one\n");
    s.write("src/made.js", MADE);
    s.log(WORKER, undefined, { used: true });
    await wait(2);
    s.log(WORKER, "end");
    await s.poll();
    await s.settled();
    await wait(2);
    s.log(WORKER, "start");
    does(s);
    await wait(2);
    s.log(WORKER, "end");
    await s.poll();
    await s.settled();
    const row = s.parts.db.prepare("SELECT note, files FROM turn_changes WHERE session = ? ORDER BY id DESC LIMIT 1").get(WORKER) as {
      note: string;
      files: string;
    };
    const told = JSON.parse(row.files) as Array<{ path: string; status: string; before?: true }>;
    assert.deepEqual([row.note, told.map((f) => `${f.before ? "before " : ""}${f.status} ${f.path}`).sort()], [TOGETHER_NOTE, files], name);
    if (held) assert.equal(await s.finish(claim), held, JSON.stringify(s.view().found));
    await s.stop();
  }
});
type Ready = Awaited<ReturnType<typeof setup>>;
const MADE = Array.from({ length: 12 }, (_, i) => `line ${i}\n`).join("");

test("a turn right after another that somebody worked beside, or that wasn't measured in full, isn't measured with it", async (t) => {
  for (const how of ["beside", "late"] as const) {
    const s = await setup(folder(t, "ac-right-after-not-"));
    await s.claim();
    await s.baseline();
    s.turns.turnChanges.earlier = () => undefined;
    s.log(WORKER, "start");
    if (how !== "late") await s.poll();
    await s.settled();
    await wait(2);
    if (how === "beside") s.log(LEAD, undefined, { used: true });
    s.write("src/work.js", "one\n");
    await wait(2);
    s.log(WORKER, "end");
    await wait(2);
    s.log(WORKER, "start");
    await wait(2);
    s.log(WORKER, "end");
    await s.poll();
    await s.settled();
    const { changes } = s.parts.db.prepare("SELECT changes FROM turn_records WHERE session = ? ORDER BY id DESC LIMIT 1").get(WORKER) as { changes: string };
    assert.equal(changes, "none", how);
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
