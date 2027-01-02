// The evaluation of the decision to reassign (docs/team-reassignment.md; ADR 0011, decision 5): what the simulation
// measured, as the tests hold it (test/team/reassignment-evaluation.ts measures; each number here is asserted there)
// and as the documentation shows it (test/team-handoffs.test.ts holds the page to this table). Nothing here runs an
// engine.
//
// What it is: one task of six parts on a real engine with test agents and a clock the rehearsal moves, the same every
// time. Three leaders that differ in one rule only: when they ask that the task goes to another session. What it is
// not: a measurement of real agents, of real work, or of a leader's judgment. The workers' paces are made up.
import "./homes.ts";

export const SCENARIOS = ["progressing", "writes-at-the-end", "faster-available", "disagreement", "quiet-with-a-wait", "stalled"] as const;
export type Scenario = (typeof SCENARIOS)[number];
export const LEADERS = ["keeps", "impatient", "patient"] as const;
export type Leader = (typeof LEADERS)[number];

/**
 * After how many looks in a row without a new part in the task's file a leader asks. It looks when a session's turn
 * ends, and when a minute has passed with nobody at work. `keeps` never asks.
 */
export const ASKS_AFTER: Record<Leader, number | null> = { keeps: null, impatient: 2, patient: 5 };
/** How long a rehearsal goes on at most, in the rehearsal's minutes. */
export const HORIZON = 40;
export const PARTS = 6;

export const SCENARIO_SAYS: Record<Scenario, string> = {
  progressing: "A capable worker writes a part in every turn.",
  "writes-at-the-end": "A capable worker works for four turns and then writes everything at once.",
  "faster-available": "The worker writes a part in every third turn. The session it could go to writes three parts in a turn.",
  disagreement: "The worker delivers everything at once, and the reviewer sends it back with the same finding every time.",
  "quiet-with-a-wait": "The worker says it waits ten minutes for its tests, is quiet meanwhile, and then finishes.",
  stalled: "The worker is there, takes its turns, and writes nothing after its first part.",
};

export interface Outcome {
  /** How the task ended within the horizon: done by the rule, with the owner, or still open. */
  end: "done" | "with the owner" | "open";
  /** The rehearsal's minutes from the plan's approval to that end. The horizon where it stayed open. */
  minutes: number;
  /** Turns the run counted in that time, every session's. A leader's requests were made without a turn of its own. */
  turns: number;
  /** Handoffs made. */
  switches: number;
  /** Requests the engine refused, with the first reason. */
  refused: number;
  why: string | null;
  /** Turns a worker had worked on parts that were in no file when the task was taken from it. */
  lostTurns: number;
}

/** The measured outcomes. Each is asserted by the rehearsal that measures it. */
export const MEASURED: Record<Scenario, Record<Leader, Outcome>> = {
  progressing: {
    keeps: { end: "done", minutes: 12, turns: 9, switches: 0, refused: 0, why: null, lostTurns: 0 },
    impatient: { end: "done", minutes: 12, turns: 9, switches: 0, refused: 0, why: null, lostTurns: 0 },
    patient: { end: "done", minutes: 12, turns: 9, switches: 0, refused: 0, why: null, lostTurns: 0 },
  },
  "writes-at-the-end": {
    keeps: { end: "done", minutes: 8, turns: 9, switches: 0, refused: 0, why: null, lostTurns: 0 },
    impatient: { end: "done", minutes: 13, turns: 10, switches: 1, refused: 0, why: null, lostTurns: 1 },
    patient: { end: "done", minutes: 14, turns: 11, switches: 1, refused: 0, why: null, lostTurns: 2 },
  },
  "faster-available": {
    keeps: { end: "done", minutes: 22, turns: 19, switches: 0, refused: 0, why: null, lostTurns: 0 },
    impatient: { end: "done", minutes: 6, turns: 7, switches: 1, refused: 0, why: null, lostTurns: 1 },
    patient: { end: "done", minutes: 7, turns: 8, switches: 1, refused: 0, why: null, lostTurns: 2 },
  },
  disagreement: {
    keeps: { end: "with the owner", minutes: 3, turns: 6, switches: 0, refused: 0, why: null, lostTurns: 0 },
    impatient: { end: "with the owner", minutes: 3, turns: 6, switches: 0, refused: 0, why: null, lostTurns: 0 },
    patient: { end: "with the owner", minutes: 3, turns: 6, switches: 0, refused: 0, why: null, lostTurns: 0 },
  },
  "quiet-with-a-wait": {
    keeps: { end: "done", minutes: 13, turns: 6, switches: 0, refused: 0, why: null, lostTurns: 0 },
    impatient: { end: "done", minutes: 13, turns: 6, switches: 0, refused: 6, why: "wait-open", lostTurns: 0 },
    patient: { end: "done", minutes: 13, turns: 6, switches: 0, refused: 2, why: "wait-open", lostTurns: 0 },
  },
  stalled: {
    keeps: { end: "open", minutes: 40, turns: 6, switches: 0, refused: 0, why: null, lostTurns: 0 },
    impatient: { end: "done", minutes: 13, turns: 10, switches: 1, refused: 0, why: null, lostTurns: 0 },
    patient: { end: "done", minutes: 14, turns: 11, switches: 1, refused: 0, why: null, lostTurns: 0 },
  },
};

const RANK: Record<Outcome["end"], number> = { done: 0, "with the owner": 1, open: 2 };

/**
 * How many of a leader's switches were unnecessary, by the one definition used here: the leader that keeps the worker
 * reached an end at least as good (done before with the owner before open) at least as early. Then every switch the
 * leader made bought nothing in this scenario.
 */
export function unnecessary(scenario: Scenario, leader: Leader): number {
  const [kept, did] = [MEASURED[scenario].keeps, MEASURED[scenario][leader]];
  if (!did.switches) return 0;
  const keptAsWell = RANK[kept.end] < RANK[did.end] || (RANK[kept.end] === RANK[did.end] && kept.minutes <= did.minutes);
  return keptAsWell ? did.switches : 0;
}

/** The table of the documentation and of the handoff, from the measured outcomes. */
export function table(): string {
  const head = ["Scenario", "Leader", "Ended", "Minutes", "Turns", "Switches", "Unnecessary", "Lost turns", "Refused"];
  const rows = SCENARIOS.flatMap((scenario) =>
    LEADERS.map((leader) => {
      const o = MEASURED[scenario][leader];
      return [
        scenario,
        leader,
        o.end === "open" ? `open after ${HORIZON}` : o.end,
        o.end === "open" ? "–" : String(o.minutes),
        String(o.turns),
        String(o.switches),
        String(unnecessary(scenario, leader)),
        String(o.lostTurns),
        o.refused ? `${o.refused} (${o.why})` : "0",
      ];
    }),
  );
  return [head, head.map(() => "---"), ...rows].map((cells) => `| ${cells.join(" | ")} |`).join("\n");
}
