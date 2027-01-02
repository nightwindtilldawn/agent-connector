// A session that reports turn after turn and has nothing to show for it (src/team-owed.ts, `barren`; docs/team.md,
// "Unfinished work"), on the engine as it is composed. What its turns changed is measured with git, as in a real one.
import "./team/homes.ts";
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { TEAM_DEFAULTS } from "../src/api-types.ts";
import { engine, LEAD, type Setup, task, WORKER } from "./team-engine.ts";

const MOST = TEAM_DEFAULTS.reportsOnly;
const listed = (s: Setup, run: string) => s.workClaims.runTasks(run).map((t) => [t.listed?.reason ?? null, t.listed?.last ?? null]);
const turns = (ran: string[], session: string) => ran.filter((r) => r === session).length;

/** One task held by its worker, whose turns are numbered from 1 and each do what `does` says after a note on it. */
async function working(run: (s: Setup, at: { run: string; id: string; claim: string }) => Promise<void>) {
  const s = await engine();
  try {
    const { run: id, ids } = await s.planned([task("one", { acceptance: ["It works", "It is tested"] })]);
    await s.quiet();
    let claim = "";
    await s.turn(WORKER, async () => void (claim = await s.accept(ids.one!)));
    await run(s, { run: id, id: ids.one!, claim });
  } finally {
    await s.close();
  }
}
const note = (s: Setup, claim: string, more: Record<string, unknown> = {}) =>
  s.call(WORKER, "report_progress", { claim, progress: "in_progress", note: "Still looking into it.", ...more });
const met = (s: Setup, id: string, ...criteria: number[]) => ({
  report: { revision: s.workingState.task(id)!.revision, summary: "Some of it.", criteria: criteria.map((index) => ({ index, status: "met" })) },
});

test("a worker that only reports is asked a fixed number of times, then its task is listed as stalled and the leader is told once, also over a restart", () =>
  working(async (s, { run, claim }) => {
    let n = 0;
    const reports = async () => {
      n++;
      await s.read(WORKER);
      await note(s, claim, { note: `Still looking into it, part ${n}.` });
      if (n === 2) await s.restart();
    };
    const ran = await s.play({ [WORKER]: reports });
    assert.deepEqual([turns(ran, WORKER), turns(ran, LEAD)], [MOST, 1]);
    assert.deepEqual([listed(s, run), s.causes("task-stalled").length], [[["stalled", "work-open"]], 1]);
    assert.equal(s.workingState.task(s.idsOf(run).one!)!.status, "open");
    // Nobody is asked again by itself, whatever time passes and however the engine starts.
    await s.restart();
    assert.deepEqual([await s.play({}), listed(s, run)], [[], [["stalled", "work-open"]]]);
    // Its leader writes to it, and it reports once more: that settles nothing.
    await s.say(LEAD, WORKER, "What is left?");
    assert.deepEqual(await s.play({ [WORKER]: reports }), [WORKER]);
    assert.deepEqual(listed(s, run), [["stalled", "work-open"]]);
    // A file it changed does, and it is asked to go on.
    await s.say(LEAD, WORKER, "Write it down.");
    let wrote = false;
    const once = await s.play({
      async [WORKER]() {
        await s.read(WORKER);
        if (!wrote) {
          writeFileSync(join(s.folder, "work.txt"), "half\n");
          await note(s, claim);
        }
        wrote = true;
      },
    });
    assert.deepEqual(once.slice(0, 2), [WORKER, WORKER]);
  }));

for (const [what, more, does] of [
  ["a file it changed", 0, (s: Setup, _: unknown, n: number) => void writeFileSync(join(s.folder, `part${n}.txt`), "x\n")],
  [
    "a criterion it newly reports met",
    0,
    (s: Setup, { id, claim }: { id: string; claim: string }, n: number) => note(s, claim, met(s, id, n === MOST ? 0 : 1)),
  ],
  ["a wait for something that finishes by itself", 1, (s: Setup, { claim }: { claim: string }) => note(s, claim, { waitingOn: { kind: "tests", minutes: 2 } })],
] as const)
  test(`${what} in one turn of ${MOST} is enough for a worker to be asked on, however long its task takes`, () =>
    working(async (s, at) => {
      let n = 0;
      const ran = await s.play({
        async [WORKER]() {
          n++;
          await s.read(WORKER);
          await note(s, at.claim);
          if (n % MOST === 0 && n <= 2 * MOST) await does(s, at, n);
        },
      });
      // Twice that, and only then as many turns as it has with nothing to show. The turn that is told a wait is over is one
      // that the wait has to show for itself.
      assert.equal(turns(ran, WORKER), 3 * MOST + more);
      assert.deepEqual(listed(s, at.run), [["stalled", "work-open"]]);
    }));

test("the same criterion reported met turn after turn is news once", () =>
  working(async (s, { run, id, claim }) => {
    const ran = await s.play({
      async [WORKER]() {
        await s.read(WORKER);
        await note(s, claim, met(s, id, 0));
      },
    });
    assert.deepEqual([turns(ran, WORKER), listed(s, run)], [MOST + 1, [["stalled", "work-open"]]]);
  }));

test("a last turn whose log never says that it ended is counted like the others", () =>
  working(async (s, { run, claim }) => {
    let n = 0;
    const ran = await s.play({
      async [WORKER]() {
        if (++n === MOST) s.unended.add(WORKER);
        await s.read(WORKER);
        await note(s, claim);
      },
    });
    assert.deepEqual([turns(ran, WORKER), listed(s, run)], [MOST, [["stalled", "work-open"]]]);
  }));

test("while what its last turn changed is still being measured, the task is neither asked for again nor given up on", () =>
  working(async (s, { run, claim }) => {
    // Its turns go as above, but for the last, whose measurement the test holds back.
    let n = 0;
    const last: unknown[] = [];
    await s.play({
      async [WORKER]() {
        await s.read(WORKER);
        await note(s, claim);
        if (++n !== MOST) return;
        writeFileSync(join(s.folder, "work.txt"), "half\n");
        let measured = () => {};
        const held = new Promise<void>((resolve) => void (measured = resolve));
        const diff = s.snapshots.diff.bind(s.snapshots);
        s.snapshots.diff = async (...args) => (await held, diff(...args));
        s.leaves(WORKER);
        s.marks(WORKER, "end");
        s.engine.poll();
        s.workClaims.sweep();
        last.push(
          listed(s, run),
          s.causes("work-open").map((c) => c.state),
        );
        s.snapshots.diff = diff;
        measured();
      },
    });
    assert.deepEqual(last, [[[null, null]], ["seen"]]);
    // It had changed a file, so it was asked on.
    assert.equal(n, 2 * MOST);
  }));
