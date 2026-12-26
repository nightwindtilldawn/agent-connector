// Part 7 of 7. This was one file, split by running time so that CI runs the parts side by side: 6 more are
// beside it (test/team-baselines.test.ts is the first), and what they share is in test/team-baselines-setup.ts.
// Team: what a turn changed that its own measurement can't show (src/team-baselines.ts), on the engine's own wiring:
// real logs, real folders and real snapshots. The rule under test is one: if a file that always needs the owner was
// changed, or any file deleted, while a task was offered or held, in a folder of its sessions, that task is never
// completed without the owner, whoever did it.
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { WORKER, OTHER, folder, setup, beside, together } from "./team-baselines-setup.ts";

const LATE = { late: true } as const;
test("a sensitive change names no session when another was at work in the same checkout, in the worker's folder or in another, unless the turn's own calls named the file; ordinary work in another folder asks nothing", async (t) => {
  for (const place of [".", "web"])
    for (const how of [{}, { quiet: true, restart: true, goesOn: true } as const, LATE])
      for (const tool of how === LATE ? [undefined, "edit billing/ledger.ts"] : [undefined]) {
        const s = await setup(folder(t, "ac-team-beside-"), { files: { "billing/ledger.ts": "one\n", "web/page.ts": "one\n" }, where: { [OTHER]: place } });
        const { claim, read } = await together(s, how, () => s.write("billing/ledger.ts", "two\n"), tool);
        await read();
        assert.equal(await s.finish(claim), "open");
        const sensitive = beside(s).filter(([reason]) => reason === "sensitive-change");
        assert.deepEqual(sensitive, [["sensitive-change", "files", tool ? WORKER : null, ["billing/ledger.ts"]]], JSON.stringify([place, how, tool]));
        await s.stop();
      }
  const s = await setup(folder(t, "ac-team-beside-"), { files: { "web/page.ts": "one\n" }, where: { [OTHER]: "web" } });
  const { claim } = await together(s, { quiet: true, restart: true, goesOn: true }, () => s.write("work.txt", "the worker's\n"));
  assert.equal(await s.finish(claim), "done", JSON.stringify(beside(s)));
  await s.stop();
});

test("a change that named the worker names nobody any more once another session's log shows that it was at work there too", async (t) => {
  const s = await setup(folder(t, "ac-team-beside-"), { files: { "billing/ledger.ts": "one\n" } });
  const { claim, read } = await together(s, { late: true }, () => s.write("billing/ledger.ts", "two\n"));
  assert.equal(await s.finish(claim), "open");
  assert.deepEqual(beside(s), [["sensitive-change", "files", WORKER, ["billing/ledger.ts"]]]);
  const shown = s.view().mark;
  await read();
  s.parts.workClaims.sweep();
  await s.settled();
  assert.deepEqual(beside(s), [
    ["unassessed", "shared-folder", WORKER, ["billing/ledger.ts"]],
    ["sensitive-change", "files", null, ["billing/ledger.ts"]],
  ]);
  assert.notEqual(s.view().mark, shown, "what the owner was shown isn't what stands");
  await s.stop();
});

test("a session whose log is read only after the rule completed a task it worked beside is a late change, once, also over a restart and with Team off meanwhile", async (t) => {
  for (const off of [false, true]) {
    const s = await setup(folder(t, "ac-team-beside-"));
    const { claim, read } = await together(s, { late: true }, () => s.write("others.txt", "the other session's\n"));
    assert.equal(await s.finish(claim), "done");
    const pass = async () => {
      s.parts.workClaims.sweep();
      await s.settled();
    };
    const { project } = s.parts.db.prepare("SELECT project FROM team_runs").get() as { project: string };
    if (off) s.parts.workClaims.setSettings(project, { team: "off" });
    await read();
    await pass();
    if (off) {
      assert.deepEqual([s.view().listed, s.view().needsOwner, beside(s)], [null, [], []], "with Team off nothing is noted");
      s.parts.workClaims.setSettings(project, { team: "ask" });
      await pass();
    }
    const late = [["late-change", "shared-folder", WORKER, ["others.txt"]]];
    assert.deepEqual([s.view().status, s.view().listed?.reason, s.view().needsOwner, beside(s)], ["done", "late-change", ["late-change"], late]);
    s.parts.workClaims.clearMark(s.view().task, s.view().mark, "late-change");
    for (const again of ["at the next pass", "after a restart"]) {
      if (again === "after a restart") {
        await s.stop();
        s.start();
        await s.settled();
      }
      await pass();
      assert.deepEqual([s.view().listed, s.view().needsOwner, beside(s)], [null, [], []], `accepted once, ${again}`);
    }
    await s.stop();
  }
});

// docs/team.md, "Another session beside a turn": "What becomes known only after the rule completed the task is a late
// change", and "What was known then is no late change, also after a restart, or once the calls can't be read any more".
// The overlap was known when the rule completed the task, and the file was the worker's own because its calls named it.
for (const [name, more] of [
  ["went on for 2,100 entries since", 2100],
  ["has no log any more", 0],
] as const)
  test(`a task the rule completed stays as it is over a restart when nothing more is known of the session beside it, and the worker ${name}`, async (t) => {
    const s = await setup(folder(t, "ac-team-beside-"));
    const { claim } = await together(s, { quiet: true, restart: true }, () => s.write("work.txt", "the worker's\n"), "edit work.txt");
    assert.equal(await s.finish(claim), "done");
    for (let i = 0; i < more; i++) s.log(WORKER, undefined, { tool: `read note-${i}` });
    await s.poll();
    s.parts.workClaims.sweep();
    await s.settled();
    assert.deepEqual([s.view().needsOwner, beside(s)], [[], []]);
    await s.stop();
    if (!more) rmSync(join(s.dataDir, "..", "logs", "worker.jsonl"));
    s.start();
    await s.settled();
    s.parts.workClaims.sweep();
    await s.settled();
    assert.deepEqual([s.view().status, s.view().needsOwner, beside(s)], ["done", [], []]);
    await s.stop();
  });
