// What the Team page says of a run's turns and of a limit the owner is typing (docs/team.md, "The Team page"). Pure
// functions: the engine counts the turns, holds the limit and refuses what is outside it (src/team-runs.ts, `setLimit`).
import type { TeamPageData } from "./team-contract.ts";
import type { RunMeter } from "./team-view.ts";

/** The most the engine takes (`TURN_LIMIT_MAX` in src/team-runs.ts). */
export const LIMIT_MAX = 1000;
/** What the dialog adds in one press. */
export const LIMIT_ADDS = [10, 30, 50, 100] as const;
/** From this many turns left on, the page says it in words. */
const NEAR = 3;
/** The parts the meter is drawn in, at most: one for each turn while they can still be told apart. */
const PARTS = 30;

const turns = (n: number) => `${n} ${n === 1 ? "turn" : "turns"}`;
const grouped = (n: number) => n.toLocaleString("en-US");

export interface TurnsLeft {
  left: number;
  parts: number;
  /** How near the limit is, in words; null while there is room, and once the run has ended. */
  says: string | null;
  tone: "info" | "warning" | "danger";
}

export function turnsLeft(meter: RunMeter, open: boolean): TurnsLeft {
  const left = Math.max(0, meter.limit - meter.used);
  const parts = Math.min(PARTS, meter.limit);
  if (!open || left > NEAR) return { left, parts, says: null, tone: "info" };
  if (left > 0) return { left, parts, says: `${turns(left)} left. At the limit, agent messages and wake-ups are held until you raise it.`, tone: "warning" };
  // An agent's message is refused then, and a wake-up waits (docs/team.md, "Every way a turn begins").
  return {
    left,
    parts,
    says: "No turns left. Agent messages and wake-ups are held: messages are refused and wake-ups wait until you raise the limit. Work in progress can finish.",
    tone: "danger",
  };
}

/** What uses a turn and what doesn't. Wake-ups are left out for an engine that doesn't answer them. */
export function turnCosts(data: Pick<TeamPageData, "wakes">): Array<{ what: string; turns: 0 | 1 }> {
  const wakes = data.wakes !== null;
  return [
    { what: "An agent's message, delivered", turns: 1 },
    ...(wakes ? [{ what: "A wake-up, delivered", turns: 1 as const }] : []),
    { what: "Your message to the leader", turns: 0 },
    ...(wakes ? [{ what: "A queued wake-up, until it is delivered", turns: 0 as const }] : []),
    { what: "A reply that waits to be read", turns: 0 },
  ];
}

export interface LimitDraft {
  /** The number that would be saved, or null where what is typed can't be. */
  wanted: number | null;
  /** What saving it leaves, or why it can't be saved. */
  says: string;
}

/**
 * What a limit typed in the dialog was reviewed over: the run, the limit it had and, where turns move between a
 * project's runs, the version of the project's turns. What is typed is kept only while this stays the same, so the
 * edit that is sent names the limit and the version the owner typed it over, never a newer one.
 */
export const limitReviewed = (run: { id: string; turnLimit: number } | null, turnsRevision: number | undefined) =>
  `${run?.id}:${run?.turnLimit}:${turnsRevision ?? ""}`;

/** The lowest limit the engine takes: a turn that was used stays counted. */
export const leastLimit = (used: number) => Math.max(1, used);

export function limitDraft(typed: string, used: number): LimitDraft {
  const least = leastLimit(used);
  const no = (says: string) => ({ wanted: null, says });
  if (!/^\d+$/.test(typed.trim())) return no(`Enter a whole number from ${least} to ${grouped(LIMIT_MAX)}.`);
  const wanted = Number(typed);
  if (wanted > LIMIT_MAX) return no(`A run can have ${grouped(LIMIT_MAX)} turns at most.`);
  if (wanted < used) return no(`${turns(used)} ${used === 1 ? "is" : "are"} already used. Choose ${least} or more.`);
  if (wanted < least) return no(`Enter a whole number from ${least} to ${grouped(LIMIT_MAX)}.`);
  if (wanted === used) return { wanted, says: "No turns would be left, so agent messages and wake-ups would be held." };
  return { wanted, says: `${used} used · ${wanted - used} remaining` };
}

/** The number a step or one of the adds makes of what is typed, within the range. What isn't a number counts as the limit that stands. */
export function stepLimit(typed: string, by: number, used: number, stands: number): string {
  const from = /^\d+$/.test(typed.trim()) ? Number(typed) : stands;
  return String(Math.min(LIMIT_MAX, Math.max(leastLimit(used), from + by)));
}
