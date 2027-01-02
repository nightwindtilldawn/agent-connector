// Randomized event sequences around a handoff (docs/team-reassignment.md; ADR 0011, decision 5): one rehearsal for a
// seed, on a real engine with real turns and real files. The seed alone decides the events and their order, so the
// same seed gives the same sequence again. After every event the invariants are read from the ledger and from the
// files (test/team/reassignment.ts, `wrong`), and the numbers nothing but the owner may move are compared.
//
// A sequence that fails says its seed and its trace in the failure itself: every event with what came of it. To see
// one again:
//
//   REASSIGNMENT_SEEDS=<seed> node --test test/team/reassignment-random.test.ts
//
// (also a list, `3,17`, or a range, `100-120`; with `REASSIGNMENT_TRACE=1` a sequence that held prints its trace
// too). The seeds in the two test files are run every time. A failure found this way gets a test of its own by name,
// with what was wrong, beside the others in docs/team-reassignment.md ("Failures found"). Seeds 1 to 30 were run when
// this was written, and none failed: the failures on record were found by the directed rehearsals.
import "./homes.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { HANDOFF_WRITE_STEPS } from "../../src/team-handoffs.ts";
import { type Harness, rehearse } from "./harness.ts";
import { counts, directly, EngineStops, handed, type Handed, leading, type Probes, probes, qualified, request, taskOf, wrong } from "./reassignment.ts";
import { night } from "./streams.ts";

/** A small generator with a seed: the same numbers for the same seed, whatever the machine. */
export function seeded(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** The events of a sequence, each with how often it is drawn against the others. */
const EVENTS = [
  ["turn", 8],
  ["minute", 2],
  ["ask", 5],
  ["ask-again", 1],
  ["ask-as-read-before", 1],
  ["stop-in-write", 1],
  ["restart", 1],
  ["session", 3],
  ["policy", 1],
  ["pause", 1],
  ["pause-all", 1],
  ["limit", 1],
  ["hour", 1],
] as const;
type Event = (typeof EVENTS)[number][0];

export const EVENTS_IN_A_SEQUENCE = 24;
const MINUTE = 60_000;
const POLICY_MINUTES = 45;
const TURN_LIMIT = 300;
const KEYS = ["x", "y"] as const;

/** One sequence. Throws with the seed and the trace where anything is wrong. */
export async function sequence(h: Harness, p: Probes, seed: number): Promise<string[]> {
  const random = seeded(seed);
  const pick = <T>(of: readonly T[]): T => of[Math.floor(random() * of.length)];
  const draw = (): Event => {
    const total = EVENTS.reduce((sum, [, weight]) => sum + weight, 0);
    let at = random() * total;
    for (const [event, weight] of EVENTS) {
      at -= weight;
      if (at < 0) return event;
    }
    return "minute";
  };
  const trace: string[] = [];
  const fail = (what: string): never => {
    throw new Error(
      [
        `Reassignment, random sequence: seed ${seed} failed at event ${trace.length}: ${what}`,
        `Again: REASSIGNMENT_SEEDS=${seed} node --test test/team/reassignment-random.test.ts`,
        "Trace:",
        ...trace.map((line, i) => `  ${String(i + 1).padStart(2)}. ${line}`),
      ].join("\n"),
    );
  };
  const policy = (team: Handed) => ({ minutes: POLICY_MINUTES, workers: [team.spare, team.other], reassignments: 2 });

  const team = await handed(h, { tasks: { x: 6, y: 6 }, policy: { minutes: POLICY_MINUTES }, turnLimit: TURN_LIMIT });
  const { run } = team;
  const name = new Map([
    [team.worker, "worker"],
    [team.spare, "spare"],
    [team.other, "other"],
    [team.leader, "leader"],
    [team.reviewer, "reviewer"],
  ]);
  const called = (session: string | null | undefined) => (session ? (name.get(session) ?? session) : "nobody");
  // What only the owner moves, as this sequence moved it.
  const owner = { limit: TURN_LIMIT, revision: 1, withdrawn: false, paused: false, pausedAll: false, limited: false };
  const gone = new Set<string>();
  let requests = 0;
  let last: Record<string, unknown> | null = null;
  const state = () => h.parts.teamRuns.run(run.id)?.state;
  const standing = () => !owner.withdrawn && (counts(h, run.id).until ?? 0) > Date.now();
  const completions = () =>
    Number(
      (
        h.parts.db
          .prepare(
            "SELECT count(*) AS n FROM (SELECT e.task FROM work_events e JOIN team_run_tasks t ON t.task = e.task WHERE t.run = ? AND e.action = 'proposal-close' AND e.outcome = 'confirmed' GROUP BY e.task HAVING count(*) > 1)",
          )
          .get(run.id) as { n: number }
      ).n,
    );

  const ask = async (more: Record<string, unknown> = {}, as?: Record<string, unknown>) => {
    const leads = leading(h, team);
    const key = pick(KEYS);
    // To a session the task doesn't name already, four times in five.
    const named = (await taskOf(h, team, key)).reservedFor;
    const others = [team.spare, team.other].filter((s) => s !== named);
    const to = pick(random() < 0.8 && others.length ? others : [team.spare, team.other]);
    const args = as ?? (await request(h, team, key, to, { request: `r-${++requests}`, designation: leads.designation, ...more }));
    last = args;
    const answer = await directly(h, leads.session, args);
    return `${String(args.request)}: ${String(args.task).split("-").at(-1)} from ${called(args.from as string)} to ${called(args.to as string)} -> ${answer.how}${answer.result?.repeated ? " (as recorded)" : ""}${answer.result?.lacks ? ` (${String(answer.result.lacks)})` : ""}`;
  };

  const events: Record<Event, () => Promise<string>> = {
    turn: async () => {
      const before = h.agents.queued().length;
      const ran = await h.agents.run({ turns: 1 });
      await h.tick();
      if (ran) return "a session takes its turn";
      h.advance(MINUTE);
      await h.tick();
      return before ? "a turn was waiting and wasn't taken: a minute passes" : "nobody has a turn to take: a minute passes";
    },
    minute: async () => {
      await night(h, 1);
      return "the work goes on until nobody has anything to do, and a minute passes";
    },
    ask: async () => `the leader asks, ${await ask()}`,
    "ask-again": async () => (last ? `the leader asks the same again, ${await ask({}, last)}` : "nothing was asked yet"),
    "ask-as-read-before": async () =>
      last ? `the leader asks by what it read before, ${await ask({}, { ...last, request: `r-${++requests}` })}` : "nothing was asked yet",
    "stop-in-write": async () => {
      const step = pick(HANDOFF_WRITE_STEPS);
      let stopped = false;
      p.at = (at) => {
        if (at !== step || stopped) return;
        stopped = true;
        throw new EngineStops(step);
      };
      const said = await ask();
      p.at = undefined;
      if (stopped) {
        await h.stop();
        await h.start();
      }
      return `the engine ${stopped ? `stops at ${step} and is started again` : `would stop at ${step}`}: ${said}`;
    },
    restart: async () => {
      await h.stop();
      await h.start();
      return "the engine is stopped and started again";
    },
    session: async () => {
      const session = pick([team.worker, team.spare, team.other]);
      if (gone.delete(session)) {
        h.agents.reopen(session);
        return `${called(session)} is there again`;
      }
      gone.add(session);
      h.agents.close(session);
      return `${called(session)} is gone`;
    },
    policy: async () => {
      if (standing()) {
        await h.owner.withdrawAutonomy(run.id, owner.revision);
        owner.withdrawn = true;
        return `the owner withdraws the policy (revision ${owner.revision})`;
      }
      await h.owner.setAutonomy(run.id, owner.revision, policy(team));
      owner.revision++;
      owner.withdrawn = false;
      return `the owner writes the policy again (revision ${owner.revision})`;
    },
    pause: async () => {
      if (owner.paused) await h.owner.resumeRun(run.id);
      else await h.owner.pauseRun(run.id);
      owner.paused = !owner.paused;
      return owner.paused ? "the owner pauses the run" : "the owner resumes the run";
    },
    "pause-all": async () => {
      if (owner.pausedAll) await h.owner.resumeAll();
      else await h.owner.pauseAll();
      owner.pausedAll = !owner.pausedAll;
      return owner.pausedAll ? "the owner pauses everything" : "the owner resumes everything";
    },
    limit: async () => {
      owner.limit = owner.limited ? TURN_LIMIT : counts(h, run.id).turnsUsed;
      owner.limited = !owner.limited;
      await h.owner.limitRun(run.id, owner.limit);
      return owner.limited ? `the owner's turn limit is used up (${owner.limit})` : "the owner raises the turn limit";
    },
    hour: async () => {
      h.advance(60 * 60_000);
      await h.tick();
      return "an hour passes at once: the policy's time is over";
    },
  };

  /** What must hold after every event, whatever it was. */
  const check = async () => {
    const bad = wrong(h, team.stamps);
    if (bad.length) fail(bad.join("; "));
    const now = counts(h, run.id);
    if (now.turnLimit !== owner.limit) fail(`the turn limit is ${now.turnLimit}, and the owner set ${owner.limit}`);
    if (now.revision !== owner.revision) fail(`the policy is at revision ${now.revision}, and the owner wrote ${owner.revision}`);
    if (completions()) fail("a task was completed twice");
    const rows = h.parts.db.prepare("SELECT policy, count(*) AS n FROM team_handoffs WHERE run = ? GROUP BY policy").all(run.id) as Array<{
      policy: number;
      n: number;
    }>;
    for (const r of rows) if (Number(r.n) > 2) fail(`${r.n} handoffs under revision ${r.policy}, which allows 2`);
  };

  try {
    for (let i = 0; i < EVENTS_IN_A_SEQUENCE && state() !== "ended"; i++) {
      const event = draw();
      trace.push(`${event}: …`);
      const said = await events[event]();
      trace[trace.length - 1] = said;
      await check();
    }
    // Everything is put right, as the owner and the sessions would, and the work goes on to its end.
    trace.push("everything is put right");
    for (const session of gone) h.agents.reopen(session);
    gone.clear();
    if (state() !== "ended") {
      if (owner.pausedAll) await h.owner.resumeAll();
      if (owner.paused) await h.owner.resumeRun(run.id);
      if (owner.limited) await h.owner.limitRun(run.id, (owner.limit = TURN_LIMIT));
      if (!standing()) {
        await h.owner.setAutonomy(run.id, owner.revision, { ...policy(team), minutes: 600 });
        owner.revision++;
        owner.withdrawn = false;
      }
      for (const session of [team.worker, team.spare, team.other]) await h.owner.say(session, "Go on.");
    }
    const settled = async () => {
      for (const key of KEYS) {
        const task = await taskOf(h, team, key);
        if (task.status !== "done" && !task.needsOwner.length) return false;
      }
      return true;
    };
    await night(h, 45, settled);
    await check();
    const ends: string[] = [];
    for (const key of KEYS) {
      const task = await taskOf(h, team, key);
      ends.push(`${key} ${task.status}${task.needsOwner.length ? ` (for the owner: ${task.needsOwner.join(", ")})` : ""} with ${called(task.reservedFor)}`);
      // Done once, or it visibly waits for the owner with what was found: never open with nobody to ask.
      if (task.status !== "done" && !task.needsOwner.length)
        fail(`${key} is neither done nor with the owner: ${JSON.stringify([task.phase, task.listed, task.waits, task.claim])}`);
    }
    trace.push(`the end: ${ends.join("; ")}`);
    return trace;
  } catch (error) {
    if (error instanceof Error && error.message.startsWith("Reassignment, random sequence")) throw error;
    return fail(error instanceof Error ? (error.stack ?? error.message) : String(error));
  }
}

/** The seeds to run: those of the file, or the ones asked for (`REASSIGNMENT_SEEDS=3,17` or `100-120`). */
export function seedsOr(fixed: readonly number[]): number[] {
  const asked = process.env.REASSIGNMENT_SEEDS?.trim();
  if (!asked) return [...fixed];
  return asked.split(",").flatMap((part) => {
    const [from, to] = part.split("-").map(Number);
    assert.ok(Number.isInteger(from) && (to === undefined || Number.isInteger(to)), `REASSIGNMENT_SEEDS: ${part}`);
    return to === undefined ? [from] : Array.from({ length: to - from + 1 }, (_, i) => from + i);
  });
}

export function randomTests(seeds: readonly number[]) {
  for (const seed of seeds)
    test(`Reassignment, random sequence, seed ${seed}: one holder at a time, nothing done twice, and every task done or with the owner`, async () => {
      const p = probes();
      const trace = await rehearse((h) => sequence(h, p, seed), qualified(p));
      // `REASSIGNMENT_TRACE=1` shows what a sequence that held did as well.
      if (process.env.REASSIGNMENT_TRACE)
        process.stderr.write(`seed ${seed}\n${trace.map((line, i) => `  ${String(i + 1).padStart(2)}. ${line}`).join("\n")}\n`);
    });
}
