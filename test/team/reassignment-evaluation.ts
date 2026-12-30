// The evaluation of the decision to reassign (docs/team-reassignment.md; ADR 0011, decision 5), measured: one task of
// six parts on a real engine, with test agents that write real files and a clock the rehearsal moves, the same every
// time. Three leaders that differ in one rule. Each looks at the task's file when a session's turn ends and when a
// minute has passed with nobody at work. `keeps` never asks that the task goes to another session, `impatient` asks
// when it has looked twice in a row without finding a new part, `patient` when it has looked five times. A leader that
// asked, refused or not, counts from nothing again. Each scenario gives the first worker a pace, a reviewer and what
// the session it could go to would do.
//
// The numbers are in test/team/reassignment-evaluation-results.ts, and each rehearsal here asserts its own. They say
// what these made-up workers did under these three rules. They say nothing of real agents.
import "./homes.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import type { AgentTask } from "../../src/working-claims.ts";
import type { Script } from "./agents.ts";
import { type Harness, rehearse } from "./harness.ts";
import { counts, directly, handed, type Handed, insisting, play, qualified, request, type Stamp, stamping, stampsIn, taskOf, wrong } from "./reassignment.ts";
import { ASKS_AFTER, HORIZON, type Leader, MEASURED, type Outcome, PARTS, type Scenario, SCENARIOS } from "./reassignment-evaluation-results.ts";
import { onlooker } from "./scripts.ts";

const MINUTE = 60_000;
type Workers = (stamps: Stamp[], refused: Handed["refused"], unwritten: Map<string, number>) => Script;

/** A worker that, in its second turn, says it waits so many minutes for its tests. Otherwise it is `then`. */
function waiting(minutes: number, then: Script): Script {
  let turns = 0;
  return async (turn) => {
    if (turns++ !== 1) return then(turn);
    const view = (await turn.call("list_tasks")).result as { tasks: AgentTask[] };
    for (const task of view.tasks)
      if (task.claim && "id" in task.claim)
        await turn.call("report_progress", {
          claim: task.claim.id,
          progress: "in_progress",
          note: "Started the tests.",
          waitingOn: { kind: "tests", minutes, note: "The task's test run." },
        });
  };
}

/** A worker that does its first turn of work and then only looks. */
function stalls(works: Script): Script {
  let turns = 0;
  return (turn) => (turns++ ? onlooker(turn) : works(turn));
}

/** The first worker of each scenario, the session the task could go to, and the reviewer where it isn't a careful one. */
const CAST: Record<Scenario, { worker: Workers; successor?: Workers; reviewer?: Script }> = {
  progressing: { worker: (s, r, unwritten) => stamping(s, r, { unwritten }) },
  "writes-at-the-end": { worker: (s, r, unwritten) => stamping(s, r, { unwritten, pace: (turn) => (turn === 0 ? 1 : turn < 5 ? 0 : PARTS) }) },
  "faster-available": {
    worker: (s, r, unwritten) => stamping(s, r, { unwritten, pace: (turn) => (turn % 3 === 0 ? 1 : 0) }),
    successor: (s, r, unwritten) => stamping(s, r, { unwritten, perTurn: 3 }),
  },
  disagreement: { worker: (s, r, unwritten) => stamping(s, r, { unwritten, perTurn: PARTS }), reviewer: insisting },
  "quiet-with-a-wait": { worker: (s, r, unwritten) => waiting(10, stamping(s, r, { unwritten, perTurn: 3 })) },
  stalled: { worker: (s, r, unwritten) => stalls(stamping(s, r, { unwritten })) },
};

/** One scenario under one leader, measured. */
export async function measure(h: Harness, scenario: Scenario, leader: Leader): Promise<Outcome> {
  const cast = CAST[scenario];
  const unwritten = new Map<string, number>();
  const team = await handed(h, { tasks: { x: PARTS }, worker: (s, r) => cast.worker(s, r, unwritten), ...(cast.reviewer && { reviewer: cast.reviewer }) });
  const successor = cast.successor ?? ((s, r, u) => stamping(s, r, { unwritten: u }));
  for (const session of [team.spare, team.other]) play(h, session, successor(team.stamps, team.refused, unwritten));
  const x = await taskOf(h, team, "x");
  const began = Number((h.parts.db.prepare("SELECT min(acquired_at) AS at FROM work_claims WHERE task = ?").get(x.task) as { at: number }).at);
  const after = ASKS_AFTER[leader];
  const out: Outcome = { end: "open", minutes: HORIZON, turns: 0, switches: 0, refused: 0, why: null, lostTurns: 0 };
  let requests = 0;
  let quiet = 0;
  let parts = stampsIn(h, x.task).length;
  const had = new Set<string>([team.worker]);
  const minutes = () => Math.round((Date.now() - began) / MINUTE);

  while (minutes() < HORIZON) {
    // One turn of whoever has one. With nobody at work a minute passes, and the leader looks before the engine wakes
    // anybody again.
    const ran = await h.agents.run({ turns: 1 });
    if (ran) await h.tick();
    else h.advance(MINUTE);
    const task = await taskOf(h, team, "x");
    if (task.status === "done" || task.needsOwner.length) {
      out.end = task.status === "done" ? "done" : "with the owner";
      out.minutes = minutes();
      break;
    }
    // The leader's one rule: so many looks in a row without a new part in the task's file.
    const now = stampsIn(h, x.task).length;
    quiet = now > parts ? 0 : quiet + 1;
    parts = Math.max(parts, now);
    const to = [team.spare, team.other].find((s) => !had.has(s));
    if (after !== null && quiet >= after && to) {
      quiet = 0;
      const answer = await directly(h, team.leader, await request(h, team, "x", to, { request: `r-${++requests}` }));
      if (answer.how === "ok") {
        out.switches++;
        out.lostTurns += unwritten.get(String(task.reservedFor)) ?? 0;
        had.add(to);
      } else {
        out.refused++;
        out.why ??= answer.how;
      }
    }
    if (!ran) await h.tick();
  }
  out.turns = counts(h, team.run.id).turnsUsed;
  assert.deepEqual(wrong(h, team.stamps), [], "the invariants of a handoff hold in the evaluation's runs too");
  return out;
}

/** One rehearsal for each scenario under this leader, each held to the number on record. */
export function evaluationTests(leader: Leader, scenarios: readonly Scenario[] = SCENARIOS) {
  for (const scenario of scenarios)
    test(`Reassignment, evaluated: ${scenario} under a leader that ${leader === "keeps" ? "keeps the worker" : `is ${leader}`}`, async () => {
      const measured = await rehearse((h) => measure(h, scenario, leader), qualified());
      assert.deepEqual(measured, MEASURED[scenario][leader], `measured for ${scenario} under ${leader}: ${JSON.stringify(measured)}`);
    });
}
