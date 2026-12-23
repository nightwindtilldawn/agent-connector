// Loops of sessions waiting on each other (docs/adr/0007-team-coordination-loop.md, "What the leader sees";
// docs/working-state-teams.md §5).
//
// A holder that reports it is blocked may name the task it waits on (`blocked_on`). When the session holding that
// task is itself blocked on a task the first session holds, directly or through others, none of them will move: each
// waits for another. This file finds those loops from the live claims. It reads what agents reported and decides
// nothing: no claim, task or dependency changes because a loop exists. It is shown to the owner, and to the leader of
// a run for the loops among that run's tasks.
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

/**
 * The loops among these claims, one per group of sessions that all wait on each other, each as the shortest way
 * round from the group's first session (by key). Only these claims are read: a wait on a task none of them holds, or
 * on a task in another project, joins no loop, and a session waiting on its own other task waits on nobody else.
 * The same claims always give the same loops in the same order, at most OVERSEE_LIMITS.loops of them.
 */
export function waitingLoops(claims: readonly WaitingClaim[]): WaitingLoop[] {
  const loops: WaitingLoop[] = [];
  const projects = [...new Set(claims.map((c) => c.project))].sort();
  for (const project of projects) {
    const mine = claims.filter((c) => c.project === project);
    const holder = new Map(mine.map((c) => [c.task, c.session]));
    const waits = new Map<string, Wait[]>();
    for (const c of mine) {
      const to = c.blockedOn === null ? undefined : holder.get(c.blockedOn);
      if (to === undefined || to === c.session) continue;
      const list = waits.get(c.session) ?? [];
      list.push({ from: c.session, to, task: c.task, waitsOn: c.blockedOn as string });
      waits.set(c.session, list);
    }
    for (const list of waits.values()) list.sort((a, b) => (a.task < b.task ? -1 : a.task > b.task ? 1 : 0));
    const done = new Set<string>();
    for (const start of [...waits.keys()].sort()) {
      if (done.has(start)) continue;
      const round = shortestRound(start, waits, done);
      if (!round) continue;
      // Every session that can reach the start and be reached from it is in the same group: one loop stands for it.
      for (const session of group(start, waits)) done.add(session);
      loops.push({ project, steps: round.map((w) => ({ session: w.from, task: w.task, waitsOn: w.waitsOn })) });
      if (loops.length >= OVERSEE_LIMITS.loops) return loops;
    }
  }
  return loops;
}

/** The shortest chain of waits from `start` back to `start`, through sessions no earlier loop took, or null. */
function shortestRound(start: string, waits: Map<string, Wait[]>, done: Set<string>): Wait[] | null {
  const came = new Map<string, Wait>();
  const queue = [start];
  for (let at = 0; at < queue.length; at++) {
    for (const wait of waits.get(queue[at]) ?? []) {
      if (wait.to === start) {
        const round = [wait];
        for (let back = came.get(wait.from); back; back = came.get(back.from)) round.unshift(back);
        return round;
      }
      if (done.has(wait.to) || came.has(wait.to)) continue;
      came.set(wait.to, wait);
      queue.push(wait.to);
    }
  }
  return null;
}

/** The sessions that `start` waits on, directly or through others, and that wait on `start` the same way. */
function group(start: string, waits: Map<string, Wait[]>): Set<string> {
  const reach = (edges: Map<string, string[]>) => {
    const seen = new Set([start]);
    const queue = [start];
    for (let at = 0; at < queue.length; at++)
      for (const next of edges.get(queue[at]) ?? [])
        if (!seen.has(next)) {
          seen.add(next);
          queue.push(next);
        }
    return seen;
  };
  const forward = new Map<string, string[]>();
  const backward = new Map<string, string[]>();
  for (const [from, list] of waits)
    for (const wait of list) {
      forward.set(from, [...(forward.get(from) ?? []), wait.to]);
      backward.set(wait.to, [...(backward.get(wait.to) ?? []), from]);
    }
  const ahead = reach(forward);
  return new Set([...reach(backward)].filter((session) => ahead.has(session)));
}
