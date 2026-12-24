// Team, question by question: what if the engine or an agent stops between any two steps? A short run (a goal, a plan,
// two tasks, one review that asks for changes, one blocker its leader answers) is played once per stop
// (test/team/stops.ts). The engine ends at one of its ledger commits, or an agent's client closes around one of its
// calls, and starts again. However that falls, the run ends completed, no message is sent twice, no turn is charged
// twice and no wake-up is lost. The owner is asked only for what that moment leaves unknown.
//
// The run has some 280 commits and 27 calls. A fixed part of them is played here. AC_STOPS=every plays each one, both
// with the engine back at once and only after the turn, which takes about half an hour.
import "./homes.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { type Stop, type Told, withStop } from "./stops.ts";

const every = process.env.AC_STOPS === "every";

/** What an agent that closes costs the owner, by the call it closes around. Any other costs nothing. */
const CLOSED: ReadonlyArray<{ calls: readonly string[]; owner: readonly string[] }> = [
  // An offer ends when its session isn't there, and the engine offers a task once.
  { calls: ["3", "3+", "4"], owner: ["a: unassignable, unassignable"] },
  { calls: ["17", "17+", "18"], owner: ["b: unassignable, unassignable"] },
  // Its leader was told of the blocker, and its turn ended without an answer.
  { calls: ["20", "20+", "21"], owner: ["b: worker-blocked"] },
  // Its answer started the worker's turn, and its own has no end: two at work in one folder.
  { calls: ["21+"], owner: ["b: unassessed, unassessed shared-folder of the worker"] },
];

const nameOf = (stop: Stop) => ("call" in stop ? `${stop.call}${stop.after ? "+" : ""}` : JSON.stringify(stop));

function check(stop: Stop, told: Told) {
  const where = `${JSON.stringify(stop)}, ${told.where}`;
  assert.deepEqual(told.wrong, [], where);
  if ("call" in stop) {
    assert.deepEqual(told.owner, CLOSED.find((c) => c.calls.includes(nameOf(stop)))?.owner ?? [], where);
    return;
  }
  // One stop costs the owner at most one act, and only one that the record allows for that moment.
  const needless = told.owner.filter((why) => !told.may.some((m) => m.test(why)));
  assert.deepEqual(needless, [], where);
  assert.ok(told.owner.length <= 1, `${where}: ${told.owner.join("; ")}`);
}

test("Team: the engine stops at any of its commits, and nothing is lost, sent twice or charged twice", async () => {
  const whole = await withStop();
  assert.deepEqual([whole.owner, whole.wrong], [[], []]);
  assert.ok(whole.commits > 200, `${whole.commits} commits`);
  const stops: Stop[] = [];
  for (let commit = every ? 1 : 5; commit <= whole.commits; commit += every ? 1 : 19)
    if (every) stops.push({ commit }, { commit, away: true });
    else stops.push({ commit, away: stops.length % 2 === 1 });
  // Something had left, and the commit that says so never came.
  for (const commit of every ? whole.sentBefore : whole.sentBefore.slice(1, 2)) stops.push({ commit, before: true });
  for (const stop of stops) check(stop, await withStop(stop));
});

test("Team: the commit that completes a task also offers the task that waited for it, so a stop right after it finds both", async () => {
  // docs/adr/0007-team-coordination-loop.md: "That transaction is the plan's approval, the completion of the task's
  // last unfinished dependency, or the end of another of that session's claims or offers."
  const whole = await withStop();
  const done = whole.tasks.findIndex((state) => state?.startsWith("a:done"));
  assert.ok(done > 1, whole.tasks.join(" | "));
  assert.deepEqual([whole.tasks[done - 1], whole.tasks[done]], ["a:open:1 b:open:0", "a:done:1 b:open:1"], "one worker, whose second task waits for its first");
  // The plan's approval is such a transaction too: the commit that makes the tasks offers the first.
  assert.equal(whole.tasks.find(Boolean), "a:open:1 b:open:0");
  for (const stop of [{ commit: done }, { commit: done, away: true }]) {
    const told = await withStop(stop);
    check(stop, told);
    assert.equal(told.tasks[done], "a:done:1 b:open:1", `what the engine that stopped left: ${JSON.stringify(stop)}`);
    assert.equal(told.tasks.length, done + 1, "it committed nothing more");
  }
});

test("Team: the engine stops right after anything reaches an agent's client, before it records that, and nothing is lost", async () => {
  // With a leader that answers its worker's blocker, and with one that only reads, so that the owner answers it.
  for (const answers of ["leader", "owner"] as const) {
    const whole = await withStop(undefined, answers);
    assert.deepEqual([whole.owner, whole.wrong], [answers === "owner" ? ["b: worker-blocked"] : [], []], answers);
    assert.ok(whole.handoffs >= 10, `${whole.handoffs} handoffs`);
    const played: string[] = [];
    for (let handoff = every ? 1 : 3; handoff <= whole.handoffs; handoff += every ? 1 : 3) {
      const told = await withStop({ handoff }, answers);
      const where = `${answers} answers, handoff ${handoff}, ${told.where}`;
      played.push(told.where);
      assert.deepEqual(told.wrong, [], where);
      // Beyond what the run costs the owner anyway, one stop costs at most one act, and only one the record allows.
      const more = [...told.owner];
      for (const usual of whole.owner) if (more.includes(usual)) more.splice(more.indexOf(usual), 1);
      assert.deepEqual(
        more.filter((why) => !told.may.some((m) => m.test(why))),
        [],
        where,
      );
      assert.ok(more.length <= 1, `${where}: ${told.owner.join("; ")}`);
    }
    // The answer itself is among them: the handoff after which a lost record would lose it.
    assert.ok(played.includes(answers === "owner" ? "after the owner's reply reached the worker" : "after a delivery reached the worker"), played.join("; "));
  }
});

test("Team: an agent's client closes around any of its calls, and the run goes on once it is opened again", async () => {
  const stops: Stop[] = [];
  if (every) for (let call = 1; call <= 27; call++) stops.push({ call }, { call, after: true });
  else stops.push({ call: 2, after: true }, { call: 4 }, { call: 6 }, { call: 9 }, { call: 20 }, { call: 24 });
  for (const stop of stops) check(stop, await withStop(stop));
});
