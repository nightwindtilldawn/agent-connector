// What was decided about single tasks since the checkpoint: who does one, who reviews it, which part of the project it is
// given to, and what the owner keeps to confirm (ADR 0010, decision 12). A restoration keeps a task as it is now, but none
// of that was decided for the ledger that comes back, and it can't be compared like an amount: where one session was named
// then and another is now, nobody was allowed both times. So the task waits for the owner, by the ledger's own means. It
// gets a new revision, which no approval covers, so the engine offers it to nobody and completes it by no review until the
// owner approves it as it stands. A completion that was the owner's then is theirs again.
//
// A project can let sessions begin without asking. There a task is free for all of them unless it is one session's: by an
// offer, by its name in a run, or because it has begun. That can have ended since, and what came since goes with the
// restoration, as a task's place in a run does that took it since. Where somebody could begin a task afterwards who
// couldn't then, or can't now, it is set aside until the owner opens it. In the other projects nobody begins without them.
import type { DatabaseSync } from "node:sqlite";
import { NEEDS_OWNER_REASONS } from "../api-types.ts";

export type Add = (table: string, n: number | bigint) => void;
interface Named {
  task: string;
  agent: string | null;
  reviewer: string | null;
  now_agent: string | null;
  now_reviewer: string | null;
  kept: number;
}
/** Which session alone may begin a task next, and which has begun it. Null: any, and none. */
export interface Whose {
  next: string | null;
  holder: string | null;
}
export interface Decided {
  named: Named[];
  whose: ReadonlyMap<string, Whose>;
}
/** Names a session for a task again, where nobody is named by now. One session is never named for both. */
const [WORK, REVIEW] = [
  "UPDATE main.team_run_tasks SET agent = ?1 WHERE task = ?2 AND agent IS NULL AND ?1 IS NOT reviewer",
  "UPDATE main.team_run_tasks SET reviewer = ?1 WHERE task = ?2 AND reviewer IS NULL AND ?1 IS NOT agent",
];
const KEPT = "EXISTS (SELECT 1 FROM json_each(%.needs_owner) WHERE value IN ('plan', 'owner'))";

type Schema = "main" | "present";
const has = (db: DatabaseSync, schema: Schema, ...tables: string[]) =>
  tables.every((t) => db.prepare(`SELECT 1 FROM ${schema}.sqlite_schema WHERE type = 'table' AND name = ?`).get(t));

/**
 * Whose each task is, as the application reads it (`reservedFor` in working-offers.ts, and `runTaskOf` in team-runs.ts,
 * which says when a run's name counts). A ledger of an earlier version can have no place for one of these.
 */
export function whose(db: DatabaseSync, schema: Schema): Map<string, Whose> {
  const from = (tables: string[], sql: string) => (has(db, schema, ...tables) ? `(${sql})` : "NULL");
  const offered = from(["work_offers"], `SELECT o.session FROM ${schema}.work_offers o WHERE o.task = t.id AND o.state = 'pending'`);
  const named = from(
    ["team_run_tasks", "team_runs"],
    `SELECT n.agent FROM ${schema}.team_run_tasks n JOIN ${schema}.team_runs r ON r.id = n.run AND r.state <> 'ended' AND r.project IS json_extract(t.body, '$.project')
      JOIN ${schema}.work_project_settings s ON s.project = r.project AND s.team <> 'off' AND s.mode <> 'off' WHERE n.task = t.id`,
  );
  const holds = from(["work_claims"], `SELECT c.session FROM ${schema}.work_claims c WHERE c.task = t.id AND c.state = 'active'`);
  const rows = db.prepare(`SELECT t.id, coalesce(${offered}, ${named}) AS next, ${holds} AS holder FROM ${schema}.work_tasks t ORDER BY t.id`).all();
  return new Map((rows as unknown as Array<{ id: string } & Whose>).map(({ id, next, holder }) => [id, { next, holder }]));
}
/** Whether a session could begin the task after it that couldn't before, or could once the one that had it is gone. */
export const opened = (before: Whose | undefined, after: Whose): boolean =>
  !!before &&
  ((before.next !== null && before.next !== after.next) || (before.holder !== null && before.holder !== after.holder && before.holder !== after.next));

/**
 * Asked while `main` is the ledger as it was then, and `present` as it is now: the tasks of open runs that name somebody
 * else than then, or whose completion was the owner's then, and whose each task was.
 */
export const decidedThen = (db: DatabaseSync): Decided => ({
  named: !["main", "present"].every((schema) => has(db, schema as Schema, "team_run_tasks", "team_runs"))
    ? []
    : (db
        .prepare(
          `SELECT * FROM (
        SELECT a.task, a.agent, a.reviewer, b.agent AS now_agent, b.reviewer AS now_reviewer,
            ${KEPT.replace("%", "a")} AND NOT ${KEPT.replace("%", "b")} AS kept
          FROM main.team_run_tasks a JOIN present.team_run_tasks b ON b.task = a.task
            JOIN present.team_runs r ON r.id = b.run AND r.state <> 'ended'
            JOIN present.work_tasks t ON t.id = a.task AND json_extract(t.body, '$.status') NOT IN ('done', 'cancelled')
      ) WHERE agent IS NOT now_agent OR reviewer IS NOT now_reviewer OR kept ORDER BY task`,
        )
        .all() as unknown as Named[]),
  whose: whose(db, "main"),
});

/** Sets an open task aside where its project lets sessions begin without asking, and says in it why. Whether it did so. */
export function setsAside(db: DatabaseSync, why: string): (task: string) => boolean {
  const aside = db.prepare(
    `UPDATE main.work_tasks SET body = json_set(body, '$.status', 'blocked', '$.blocker', ?) WHERE id = ? AND json_extract(body, '$.status') = 'open'
      AND json_extract(body, '$.project') IN (SELECT project FROM main.work_project_settings WHERE mode = 'allow')`,
  );
  return (task) => !!aside.run(`${why} Open it again when it may be begun.`, task).changes;
}

/** Gives each of these tasks its next revision, once in its history, and why on record. */
export function revise(db: DatabaseSync, tasks: ReadonlyMap<string, string>, clock: number, add: Add): void {
  const next = db.prepare("UPDATE main.work_tasks SET revision = revision + 1, updated_at = max(updated_at, ?) WHERE id = ? RETURNING revision");
  const history = db.prepare(
    "INSERT INTO main.work_task_history (task, revision, at, schema, body) SELECT id, revision, updated_at, schema, body FROM main.work_tasks WHERE id = ?",
  );
  const note = db.prepare("INSERT INTO main.audit_log (at, actor, action, subject, outcome, reason) VALUES (?, ?, 'task-update', ?, ?, ?)");
  for (const [task, why] of tasks) {
    const row = next.get(clock, task);
    if (!row) continue;
    add("work_tasks", 1);
    history.run(task);
    note.run(clock, JSON.stringify({ kind: "system", component: "deployment" }), task, `revision ${row.revision}`, why);
  }
}

/**
 * Leaves those tasks to the owner, and the ones whose part of the project isn't given now (allowed.ts). With the ledger's
 * own rules on, which end the offers and permissions that went by the revision before.
 */
export function leaveToOwner(db: DatabaseSync, then: Decided, clock: number, add: Add): void {
  const again = new Map<string, string>();
  const aside = setsAside(db, "Who may do this has changed since the checkpoint that Agent Connector went back to.");
  for (const t of then.named) {
    if (t.agent !== t.now_agent) {
      // Released since: it is reserved again, unless that session has no place in this run any more.
      if (t.now_agent === null) putBack(db, WORK!, t.task, t.agent!);
      again.set(t.task, "A restoration: who does it had been changed since the checkpoint.");
    }
    const reviews = t.reviewer === null || t.reviewer === t.now_reviewer || (t.now_reviewer === null && putBack(db, REVIEW!, t.task, t.reviewer));
    if (!reviews || t.kept) add("team_run_tasks", keepForOwner(db, t.task));
  }
  const given = ["main", "present"].every((schema) => has(db, schema as Schema, "work_task_scopes", "work_delegations"));
  const moved = (
    given ? db.prepare("SELECT a.task FROM main.work_task_scopes a JOIN present.work_task_scopes b ON b.task = a.task WHERE a.version > b.version").all() : []
  ) as Array<{ task: string }>;
  for (const { task } of moved) again.set(task, "A restoration: which part of the project it is given to had been changed since the checkpoint.");
  // None of those in `again` has an offer left that its next revision would end: naming another session for a task, or
  // giving it to another part of the project, has ended them.
  const now = whose(db, "present");
  for (const [task, after] of whose(db, "main"))
    if ((opened(then.whose.get(task), after) || opened(now.get(task), after)) && aside(task))
      again.set(task, "A restoration: who could begin it or had begun it had changed since the checkpoint.");
  revise(db, again, clock, add);
  if (!moved.length) return;
  const delegated = db.prepare(
    `INSERT INTO main.work_delegations (generation, version, task, revision, project, scope, reason, at)
      SELECT s.generation, s.version, t.id, t.revision, json_extract(t.body, '$.project'), s.scope, 'restoration', ?
        FROM main.work_task_scopes s JOIN main.work_tasks t ON t.id = s.task WHERE s.task = ?`,
  );
  for (const { task } of moved) delegated.run(clock, task);
}

/** As the owner would. False where the ledger's own rules don't let that session take part there now. */
function putBack(db: DatabaseSync, how: string, task: string, session: string): boolean {
  try {
    return !!db.prepare(how).run(session, task).changes;
  } catch (error) {
    if (((error as { errcode?: number }).errcode ?? 0) % 256 !== 19) throw error;
    return false;
  }
}

/** Leaves the completion of a run's task to the owner. */
export function keepForOwner(db: DatabaseSync, task: string): number | bigint {
  const row = db.prepare("SELECT needs_owner FROM main.team_run_tasks WHERE task = ?").get(task);
  const marks = JSON.parse(String(row?.needs_owner ?? "[]")) as string[];
  if (!row || marks.includes("owner")) return 0;
  const next = NEEDS_OWNER_REASONS.filter((r) => r === "owner" || marks.includes(r));
  return db.prepare("UPDATE main.team_run_tasks SET needs_owner = ? WHERE task = ?").run(JSON.stringify(next), task).changes;
}
