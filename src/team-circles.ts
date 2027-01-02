// Tasks that wait for each other, and who is to break that (docs/team.md, "A blocked worker").
//
// A circle is a set of tasks in which each waits for every other, directly or through others: by a dependency, or by
// the task its worker named as its blocker (src/team-blockers.ts, circleMembers). None of them goes on by itself. It is
// the owner's from the moment it closes, unless the owner's policy stands for the run. Then the run's leader is told of
// it first, once, and a message of the leader's to one of its workers is an answer like any other.
//
// So that the same tasks can't wait for each other, be answered and wait again without end, a circle is known by its
// tasks at their revisions and by nothing its workers say. It is the leader's once. Broken and closed again, left over
// from a policy that has ended, or one the leader can't be told of, it is the owner's. A telling of a circle is
// recorded as a telling of each blocker in it, so it counts against the number of blockers of a task the leader is
// told of before the owner has them all.
import type { Db } from "./db.ts";
import { circleMembers, markCircle, type UnderReview } from "./team-blockers.ts";

const kept = new WeakSet<Db>();
/** Whether this ledger has a place for circles. One opened at an earlier version has none: every circle in it is the owner's. */
function keeps(db: Db): boolean {
  if (kept.has(db)) return true;
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'team_circles'").get()) return false;
  kept.add(db);
  return true;
}

/** A circle that is its run's leader's to break. */
export interface Circle {
  id: number;
  run: string;
  tasks: string[];
  at: number;
}
interface CircleRow {
  id: number;
  run: string;
  tasks: string;
  revisions: string;
  state: "run-leader" | "over" | "owner";
  at: number;
}
const circle = (r: CircleRow): Circle => ({ id: Number(r.id), run: r.run, tasks: JSON.parse(r.tasks) as string[], at: Number(r.at) });

const SUBJECT = "circle:";
/** What the leader's one cause for a circle names, and its list_tasks with it. */
export const circleSubject = (c: Pick<Circle, "id">): string => `${SUBJECT}${c.id}`;
export const isCircle = (subject: string): boolean => subject.startsWith(SUBJECT);

/** Whether the owner's policy stands for a run: its newest revision wasn't withdrawn and its time hasn't passed. A pause takes nothing from it. */
export const policyStands = (db: Db, run: string, now: number): boolean =>
  db
    .prepare(
      "SELECT 1 FROM team_autonomy p WHERE p.run = ?1 AND p.withdrawn_at IS NULL AND p.until > ?2 AND p.revision = (SELECT max(revision) FROM team_autonomy WHERE run = ?1)",
    )
    .get(run, now) !== undefined;

/** As it is recorded, and still closed as the ledger stands: an answer breaks a circle in its own statement, and that is taken in a moment later. */
const standing = (db: Db, c: Circle): boolean => {
  const now = circleMembers(db, c.tasks[0]!, () => false);
  return c.tasks.every((t) => now.includes(t));
};
const open = (db: Db, task: string): CircleRow[] =>
  keeps(db)
    ? (db
        .prepare("SELECT k.* FROM team_circles k WHERE k.state = 'run-leader' AND EXISTS (SELECT 1 FROM json_each(k.tasks) WHERE value = ?) ORDER BY k.id")
        .all(task) as unknown as CircleRow[])
    : [];

/** The circle a task waits in that is its leader's to break now, or null. A plain read. */
export const leadersCircle = (db: Db, task: string): Circle | null =>
  open(db, task)
    .map(circle)
    .find((c) => standing(db, c)) ?? null;
/** The same, by what its cause names. */
export function circleNamed(db: Db, subject: string): Circle | null {
  const row = keeps(db)
    ? (db.prepare("SELECT * FROM team_circles WHERE state = 'run-leader' AND id = ?").get(Number(subject.slice(SUBJECT.length))) as CircleRow | undefined)
    : undefined;
  return row && standing(db, circle(row)) ? circle(row) : null;
}

/** Whether the leader was told of what a task's worker reported last by the circle the task was in then, and by nothing else. */
export const toldByCircle = (db: Db, task: string): boolean =>
  db
    .prepare(
      `SELECT 1 FROM team_blockers_waiting b JOIN team_blockers_facts f ON f.blocker = b.id AND f.report = b.seq AND f.kind = 'told'
        WHERE b.task = ? AND f.ref LIKE '${SUBJECT}%'`,
    )
    .get(task) !== undefined;

/**
 * Whether a circle of these tasks can be the leader's to break: the run and the revision of each task, and whether the
 * leader could be told of it now, which is asked only of one it hasn't had yet. Null: it is the owner's.
 */
export type Leaders = (tasks: readonly string[]) => { run: string; revisions: number[]; told: () => boolean } | null;

/**
 * Takes in whether a task waits in a circle now and whose that is, for it and for every other task in the circle. For
 * the transaction of anything that can change that, and safe to ask again.
 */
export function followCircle(db: Db, task: string, underReview: UnderReview, leaders: Leaders, at: number): void {
  const members = circleMembers(db, task, underReview);
  const may = members.length && keeps(db) ? leaders(members) : null;
  const [tasks, revisions] = [JSON.stringify(members), JSON.stringify(may?.revisions ?? null)];
  // What it was in before, and isn't any more as it was, or not as the leader's.
  for (const c of open(db, task))
    if (!may || c.tasks !== tasks || c.revisions !== revisions)
      db.prepare("UPDATE team_circles SET state = ?, ended_at = max(at, ?) WHERE id = ?").run(!may && c.tasks === tasks ? "owner" : "over", at, c.id);
  let leads = false;
  if (may) {
    const had = db.prepare("SELECT state FROM team_circles WHERE run = ? AND tasks = ? AND revisions = ?").get(may.run, tasks, revisions) as
      | Pick<CircleRow, "state">
      | undefined;
    leads = had ? had.state === "run-leader" : may.told();
    if (!had && leads) db.prepare("INSERT INTO team_circles(run, tasks, revisions, at) VALUES (?, ?, ?, ?)").run(may.run, tasks, revisions, at);
  }
  for (const member of new Set([task, ...members])) markCircle(db, member, underReview, leads);
}
