// Whether the checks of the reassignment rehearsals see what they are for (test/team/reassignment.ts, `wrong`, and
// test/team/reassignment-faults.ts, `unfinished`). Each test plants the failure a check exists to find in a rehearsal
// that passes without it. A lost part that is written again leaves a whole file, one completion and claims in order, so
// nothing but the record of what was written can tell it.
import "./homes.ts";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { type Harness, rehearse } from "./harness.ts";
import { type Planted, scenario, unfinished } from "./reassignment-faults.ts";
import { directly, handed, play, probes, qualified, request, stamping, taskOf, wrong } from "./reassignment.ts";
import { onlooker, workFile } from "./scripts.ts";
import { night } from "./streams.ts";

/** Takes one part out of a task's file, as a write that was lost, or puts it there twice. */
const change = (part: number, to: (line: string) => string[]) => (h: Harness, task: string) => {
  const file = join(h.project, workFile(task));
  const lines = readFileSync(file, "utf8").split("\n");
  assert.ok(
    lines.some((l) => l.startsWith(`- [x] ${part}:`)),
    "the part is there to be changed",
  );
  writeFileSync(file, lines.flatMap((l) => (l.startsWith(`- [x] ${part}:`) ? to(l) : [l])).join("\n"));
};
const lose = change(0, () => []);
const twice = change(0, (l) => [l, l]);

const planted = (at: Planted) => {
  const p = probes();
  return rehearse((h) => scenario(h, p, "committed", "restart", at), qualified(p));
};

test("Reassignment, the checks: a part that is lost when the engine starts again is seen, though the successor writes it once more", () =>
  assert.rejects(planted({ afterFault: lose }), /while the fault lasts[\s\S]*is in its file 0 times/));

test("Reassignment, the checks: a part that is lost after everything was put right is seen, though the task is done", () =>
  assert.rejects(planted({ afterRecovery: lose }), /is in its file 0 times/));

test("Reassignment, the checks: a line that is in the file twice is seen", () => assert.rejects(planted({ afterRecovery: twice }), /is in its file 2 times/));

test("Reassignment, the checks: an open task that gives the owner no reason is no end, however long it was waited for", () =>
  rehearse(async (h) => {
    const team = await handed(h);
    assert.equal((await directly(h, team.leader, await request(h, team, "x", team.spare))).how, "ok");
    // The successor takes the task, writes one part, and then only looks.
    await h.settle({ idleAdvances: 0 });
    play(h, team.spare, onlooker);
    await night(h, 25, async () => {
      const now = await taskOf(h, team, "x");
      return now.status === "done" || now.needsOwner.length > 0;
    });
    const end = await taskOf(h, team, "x");
    assert.deepEqual([end.status, end.needsOwner, end.claim?.session], ["open", [], team.spare]);
    assert.match(unfinished(end, true) ?? "", /names no reason/);
    assert.match(unfinished({ ...end, needsOwner: ["unassessed"] }, false) ?? "", /no turn was cut off/);
    assert.match(unfinished({ ...end, needsOwner: ["unassessed", "disagreement"] }, true) ?? "", /disagreement/);
    assert.match(unfinished({ ...end, needsOwner: ["unassessed"], claim: null }, true) ?? "", /doesn't hold it/);
    assert.equal(unfinished({ ...end, needsOwner: ["unassessed"] }, true), null);
    // What is there is in order: an open task may have parts nobody wrote yet, and none may be missing that somebody did.
    assert.deepEqual(wrong(h, team.stamps), []);
    play(h, team.spare, stamping(team.stamps, team.refused));
  }, qualified()));
