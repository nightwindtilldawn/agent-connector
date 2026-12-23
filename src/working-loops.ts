// Loops of sessions waiting on each other (docs/adr/0007-team-coordination-loop.md, "What the leader sees";
// docs/working-state-teams.md §5).
//
// A holder that reports it is blocked may name the task it waits on (`blocked_on`). When the session holding that
// task is itself blocked on a task the first session holds, directly or through others, none of them will move: each
// waits for another. This file finds those loops from the live claims, each distinct one, within fixed bounds. It
// reads what agents reported and decides nothing: no claim, task or dependency changes because a loop exists. It is
// shown to the owner, and to the leader of a run for the loops among that run's tasks.
import { OVERSEE_LIMITS, type WaitingLoop } from "./api-types.ts";

/** A live claim, as far as a loop needs it. */
export interface WaitingClaim {
  project: string;
  /** The holder, as "<agent>:<session id>". */
  session: string;
  task: string;
  /** The task the holder says it waits on, or null. */
  blockedOn: string | null;
}

interface Wait {
  from: string;
  to: string;
  task: string;
  waitsOn: string;
}

/** How many waits one call follows at most, however the claims are arranged: past it, the loops found so far are the answer. */
const WORK = 20_000;

/**
 * The loops among these claims: each distinct way round, so two loops that share a session are both listed. A loop
 * is a ring of different sessions, each waiting on the next; it is listed once, starting from its first session by
 * key. Shortest first within a project, projects in order, then by the sessions' keys. Bounded: at most
 * OVERSEE_LIMITS.loops loops, none longer than OVERSEE_LIMITS.loopSteps sessions.
 *
 * Only these claims are read: a wait on a task none of them holds, or on a task in another project, joins no loop,
 * and a session waiting on its own other task waits on nobody else. Where a session waits on another through
 * several tasks, the loop shows the first by task id. The same claims always give the same answer.
 */
export function waitingLoops(claims: readonly WaitingClaim[]): WaitingLoop[] {
  const loops: WaitingLoop[] = [];
  let work = 0;
  const projects = [...new Set(claims.map((c) => c.project))].sort();
  for (const project of projects) {
    const mine = claims.filter((c) => c.project === project);
    const holder = new Map(mine.map((c) => [c.task, c.session]));
    // One wait from a session to each session it waits on: the first by task id.
    const waits = new Map<string, Map<string, Wait>>();
    for (const c of [...mine].sort((a, b) => (a.task < b.task ? -1 : a.task > b.task ? 1 : 0))) {
      const to = c.blockedOn === null ? undefined : holder.get(c.blockedOn);
      if (to === undefined || to === c.session) continue;
      const out = waits.get(c.session) ?? new Map<string, Wait>();
      if (!out.has(to)) out.set(to, { from: c.session, to, task: c.task, waitsOn: c.blockedOn as string });
      waits.set(c.session, out);
    }
    const next = new Map([...waits].map(([from, out]) => [from, [...out.values()].sort((a, b) => (a.to < b.to ? -1 : 1))]));
    const starts = [...next.keys()].sort();
    // Rings of exactly `length` sessions, for each length in turn, so the shortest are listed first. A ring is
    // followed only from its first session by key, through sessions after it, so each is found once.
    for (let length = 2; length <= OVERSEE_LIMITS.loopSteps; length++) {
      for (const start of starts) {
        const path: Wait[] = [];
        const on = new Set([start]);
        const follow = (session: string): boolean => {
          for (const wait of next.get(session) ?? []) {
            if (++work > WORK) return false;
            if (wait.to === start) {
              if (path.length + 1 !== length) continue;
              loops.push({ project, steps: [...path, wait].map((w) => ({ session: w.from, task: w.task, waitsOn: w.waitsOn })) });
              if (loops.length >= OVERSEE_LIMITS.loops) return false;
            } else if (wait.to > start && !on.has(wait.to) && path.length + 2 <= length) {
              path.push(wait);
              on.add(wait.to);
              const more = follow(wait.to);
              on.delete(wait.to);
              path.pop();
              if (!more) return false;
            }
          }
          return true;
        };
        if (!follow(start)) return loops;
      }
    }
  }
  return loops;
}
