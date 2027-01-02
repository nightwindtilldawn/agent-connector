// A turn that was under way, or over, before the engine read its folder (src/turn-changes.ts). Seen in a run of real
// sessions: a woken session's first answer came within a second of its prompt, and the engine reads the logs every two.
// So half of all turns were measured "only from partway through", and every task they were part of waited for the owner.
// Team had looked at the folder right before the message, and the turn is measured from there.
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { LONG_BEFORE_NOTE, TOGETHER_NOTE } from "../src/turn-changes.ts";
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
    const ended = Date.now();
    s.log(WORKER, "end", { at: ended });
    await s.poll();
    await s.settled();
    // (By the times in the log, however long a busy computer took to read the folder.)
    s.log(WORKER, "start", { at: ended + 2 });
    does(s);
    s.log(WORKER, "end", { at: ended + 4 });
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

// Seen in the night of real sessions: a command that a worker had left running ended twenty minutes later, and its client
// gave it a turn of three seconds for that. No message came before it, so nobody had looked at the folder since.
test("a turn that its client began by itself long after the last look, and was over at once, is measured from that look", async (t) => {
  for (const [name, does, files, held, why] of [
    ["nothing", () => {}, [], "done", []],
    ["a result", (s: Ready) => s.write("docs/result.json", "{}\n"), ["before A docs/result.json"], "done", []],
    ["billing", (s: Ready) => s.write("src/billing.ts", "paid\n"), ["before A src/billing.ts"], "open", [["sensitive-change", "files", null]]],
    ["a file gone", (s: Ready) => s.delete("old-3.txt"), ["before D old-3.txt"], "open", [["sensitive-change", "files", null]]],
    // Whatever changed since may be that one's.
    ["another session", (s: Ready) => s.log(LEAD, undefined, { used: true, at: Date.now() - 30_000 }), null, "open", [["unassessed", "not-measured", WORKER]]],
    // That was before the look.
    ["another before", (s: Ready) => s.log(LEAD, undefined, { used: true, at: Date.now() - 90_000 }), [], "done", []],
  ] as const) {
    const s = await setup(folder(t, "ac-long-before-"));
    const claim = await s.claim();
    await s.baseline();
    await s.settled();
    const { looks } = s.parts.teamBaselines as unknown as { looks: Map<string, Array<{ finished: number }>> };
    for (const its of looks.values()) for (const look of its) look.finished -= 60_000;
    does(s);
    s.log(WORKER, "start");
    await wait(2);
    s.log(WORKER, "end");
    await s.poll();
    await s.settled();
    const turn = s.parts.db
      .prepare("SELECT t.changes, c.status, c.note, c.files FROM turn_records t LEFT JOIN turn_changes c ON c.id = t.changes_id WHERE t.session = ?")
      .all(WORKER)
      .map((r) => [
        r.changes,
        r.status,
        r.note,
        r.files &&
          (JSON.parse(String(r.files)) as Array<{ status: string; path: string; before?: true }>).map(
            (f) => `${f.before ? "before " : ""}${f.status} ${f.path}`,
          ),
      ]);
    assert.deepEqual(turn, [files ? ["recorded", "complete", LONG_BEFORE_NOTE, files] : ["none", null, null, null]], name);
    assert.equal(await s.finish(claim), held, `${name}: ${JSON.stringify(s.view().found)}`);
    assert.deepEqual(s.view().found?.map((f) => [f.reason, f.why, f.session ?? null]) ?? [], why, name);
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
