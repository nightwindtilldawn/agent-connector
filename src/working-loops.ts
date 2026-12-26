// Loops of sessions waiting on each other (docs/adr/0007-team-coordination-loop.md, "The leader's view";
// docs/working-state-teams.md §5).
//
// A holder that reports it is blocked may name the task it waits on (`blocked_on`). When the session holding that
// task is itself blocked on a task the first session holds, directly or through others, none of them will move: each
// waits for another. This file finds those loops from the live claims, whatever their length. It reads what agents
// reported and decides nothing: no claim, task or dependency changes because a loop exists. It is shown to the
// owner, and to the leader of a run for the loops among that run's tasks.
//
// What is listed is bounded, and nothing is left out without saying so: a loop longer than a listing holds is listed
// cut short with its whole length, and when not every loop is listed the answer says so.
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

/** The loops found, and whether there are more than these. */
export interface WaitingLoops {
  loops: WaitingLoop[];
  /** The listing isn't complete: there are more loops than OVERSEE_LIMITS.loops, or this call stopped looking before it had followed every wait. */
  more: boolean;
}

interface Wait {
  from: string;
  to: string;
  task: string;
  waitsOn: string;
}

/** A group of sessions in which every one waits, directly or through others, on every other. */
interface Group {
  project: string;
  /** Its sessions, in the order of their keys. */
  sessions: string[];
  /** Each session's waits on other sessions of the group, in the order of those sessions' keys. */
  next: Map<string, Wait[]>;
}

/** How many waits the search for further loops follows at most in one call. Every group has its loop before it starts. */
const WORK = 20_000;

const order = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
const keyOf = (project: string, round: readonly Wait[]) => JSON.stringify([project, round.map((w) => w.from)]);

/**
 * The loops among these claims. A loop is a ring of different sessions, each waiting on the next; it is listed once,
 * from its first session by key.
 *
 * - **Every group of sessions that wait on each other has a loop listed**, whatever its length: the shortest through
 *   the group's first session. A group with many loops never crowds another group out.
 * - **Each other distinct loop is listed too**, so two loops that share a session are both there, shortest first,
 *   until OVERSEE_LIMITS.loops are listed or this call has looked as far as it does.
 * - **Nothing is left out silently.** A loop of more sessions than OVERSEE_LIMITS.loopSteps is listed with its first
 *   steps, marked `truncated`; `sessions` is its whole length. `more` says the listing isn't complete.
 *
 * Only these claims are read: a wait on a task none of them holds, or on a task in another project, joins no loop,
 * and a session waiting on its own other task waits on nobody else. Where a session waits on another through several
 * tasks, the loop shows the first by task id. The same claims always give the same answer, in the same order: by
 * project, then shortest first, then by the sessions' keys.
 */
export function waitingLoops(claims: readonly WaitingClaim[]): WaitingLoops {
  const groups = [...new Set(claims.map((c) => c.project))].sort().flatMap((project) =>
    groupsOf(
      project,
      claims.filter((c) => c.project === project),
    ),
  );
  const found = new Map<string, { project: string; round: Wait[] }>();
  // First each group's own loop, so no group goes unlisted because another has many loops.
  for (const group of groups.slice(0, OVERSEE_LIMITS.loops)) {
    const round = shortestRound(group);
    found.set(keyOf(group.project, round), { project: group.project, round });
  }
  // Then every other distinct loop, in the groups that have any, until the listing is full.
  const whole = groups.length <= OVERSEE_LIMITS.loops && otherRounds(groups, found);
  const loops = [...found.values()]
    .sort((a, b) => order(a.project, b.project) || a.round.length - b.round.length || order(keyOf("", a.round), keyOf("", b.round)))
    .map(
      ({ project, round }): WaitingLoop => ({
        project,
        sessions: round.length,
        steps: round.slice(0, OVERSEE_LIMITS.loopSteps).map((w) => ({ session: w.from, task: w.task, waitsOn: w.waitsOn })),
        ...(round.length > OVERSEE_LIMITS.loopSteps && { truncated: true as const }),
      }),
    );
  return { loops, more: !whole };
}

/**
 * Adds to `found` the loops it doesn't hold yet, shortest first across the groups, until OVERSEE_LIMITS.loops are
 * held. Returns whether every loop is now held: false when it stopped with a loop it couldn't add, or at the end of
 * the waits one call follows. A group whose every session waits on exactly one other of it is a single ring, which
 * `found` already holds, and isn't searched.
 */
function otherRounds(groups: readonly Group[], found: Map<string, { project: string; round: Wait[] }>): boolean {
  const search = groups.filter((g) => g.sessions.some((s) => (g.next.get(s) ?? []).length > 1));
  const longest = Math.max(0, ...search.map((g) => g.sessions.length));
  let work = 0;
  for (let length = 2; length <= longest; length++) {
    for (const group of search) {
      if (group.sessions.length < length) continue;
      // A ring is followed only from its first session by key, through sessions after it, so each is found once.
      for (const start of group.sessions) {
        const path: Wait[] = [];
        const on = new Set([start]);
        const follow = (session: string): boolean => {
          for (const wait of group.next.get(session) ?? []) {
            if (++work > WORK) return false;
            if (wait.to === start) {
              if (path.length + 1 !== length) continue;
              const round = [...path, wait];
              const key = keyOf(group.project, round);
              if (found.has(key)) continue;
              if (found.size >= OVERSEE_LIMITS.loops) return false;
              found.set(key, { project: group.project, round });
            } else if (wait.to > start && !on.has(wait.to) && path.length + 2 <= length) {
              path.push(wait);
              on.add(wait.to);
              const whole = follow(wait.to);
              on.delete(wait.to);
              path.pop();
              if (!whole) return false;
            }
          }
          return true;
        };
        if (!follow(start)) return false;
      }
    }
  }
  return true;
}

/** One project's groups of sessions that wait on each other, each of two sessions or more, in the order of their first sessions. */
function groupsOf(project: string, claims: readonly WaitingClaim[]): Group[] {
  const holder = new Map(claims.map((c) => [c.task, c.session]));
  // One wait from a session to each session it waits on: the first by task id.
  const byPair = new Map<string, Map<string, Wait>>();
  for (const c of [...claims].sort((a, b) => order(a.task, b.task))) {
    const to = c.blockedOn === null ? undefined : holder.get(c.blockedOn);
    if (to === undefined || to === c.session) continue;
    const out = byPair.get(c.session) ?? new Map<string, Wait>();
    if (!out.has(to)) out.set(to, { from: c.session, to, task: c.task, waitsOn: c.blockedOn as string });
    byPair.set(c.session, out);
  }
  const waits = new Map([...byPair].map(([from, out]) => [from, [...out.values()].sort((a, b) => order(a.to, b.to))]));
  // The groups, by Tarjan's algorithm without recursion: a ring can be as long as there are claims.
  const index = new Map<string, number>();
  const low = new Map<string, number>();
  const stack: string[] = [];
  const stacked = new Set<string>();
  const members: string[][] = [];
  const enter = (session: string) => {
    index.set(session, index.size);
    low.set(session, index.size - 1);
    stack.push(session);
    stacked.add(session);
  };
  for (const root of [...waits.keys()].sort()) {
    if (index.has(root)) continue;
    const visiting: Array<{ session: string; next: number }> = [{ session: root, next: 0 }];
    enter(root);
    while (visiting.length > 0) {
      const frame = visiting[visiting.length - 1];
      const out = waits.get(frame.session) ?? [];
      if (frame.next < out.length) {
        const to = out[frame.next++].to;
        if (!index.has(to)) {
          enter(to);
          visiting.push({ session: to, next: 0 });
        } else if (stacked.has(to)) low.set(frame.session, Math.min(low.get(frame.session) as number, index.get(to) as number));
        continue;
      }
      visiting.pop();
      const parent = visiting[visiting.length - 1];
      if (parent) low.set(parent.session, Math.min(low.get(parent.session) as number, low.get(frame.session) as number));
      if (low.get(frame.session) !== index.get(frame.session)) continue;
      const group: string[] = [];
      for (;;) {
        const session = stack.pop() as string;
        stacked.delete(session);
        group.push(session);
        if (session === frame.session) break;
      }
      if (group.length > 1) members.push(group.sort());
    }
  }
  return members
    .sort((a, b) => order(a[0], b[0]))
    .map((sessions) => {
      const own = new Set(sessions);
      return { project, sessions, next: new Map(sessions.map((s) => [s, (waits.get(s) ?? []).filter((w) => own.has(w.to))])) };
    });
}

/** The shortest ring through a group's first session. Every group has one: each of its sessions waits on it through others. */
function shortestRound(group: Group): Wait[] {
  const start = group.sessions[0];
  const came = new Map<string, Wait>();
  const queue = [start];
  for (let at = 0; at < queue.length; at++) {
    for (const wait of group.next.get(queue[at]) ?? []) {
      if (wait.to === start) {
        const round = [wait];
        for (let back = came.get(wait.from); back; back = came.get(back.from)) round.unshift(back);
        return round;
      }
      if (came.has(wait.to)) continue;
      came.set(wait.to, wait);
      queue.push(wait.to);
    }
  }
  throw new Error("A group of sessions that wait on each other has a way round.");
}
