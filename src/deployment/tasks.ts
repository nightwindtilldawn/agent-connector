// What was decided about single tasks since the checkpoint: who does one, who reviews it, which part of the project it is
// given to, and what the owner keeps to confirm (ADR 0010, decision 12). A restoration keeps a task as it is now, but none
// of that was decided for the ledger that comes back, and it can't be compared like an amount: where one session was named
// then and another is now, nobody was allowed both times. So the task waits for the owner, by the ledger's own means. It
// gets a new revision, which no approval covers, so the engine offers it to nobody and completes it by no review until the
// owner approves it as it stands. Where another worker is named it is set aside, too: a project can let the named one begin
// without asking. And a completion that was the owner's then is theirs again.
import type { DatabaseSync } from "node:sqlite";
import { NEEDS_OWNER_REASONS } from "../api-types.ts";

interface Named {
  task: string;
  agent: string | null;
  reviewer: string | null;
  now_agent: string | null;
  now_reviewer: string | null;
  kept: number;
}
/** Names a session for a task again, where nobody is named by now. One session is never named for both. */
const [WORK, REVIEW] = [
  "UPDATE main.team_run_tasks SET agent = ?1 WHERE task = ?2 AND agent IS NULL AND ?1 IS NOT reviewer",
  "UPDATE main.team_run_tasks SET reviewer = ?1 WHERE task = ?2 AND reviewer IS NULL AND ?1 IS NOT agent",
];
const KEPT = "EXISTS (SELECT 1 FROM json_each(%.needs_owner) WHERE value IN ('plan', 'owner'))";

/** The tasks of open runs that name somebody else than then, or whose completion was the owner's then. Asked while `main` is the ledger as it was then, and `present` as it is now. */
export const namedSince = (db: DatabaseSync): Named[] =>
  db
    .prepare(
      `SELECT * FROM (
        SELECT a.task, a.agent, a.reviewer, b.agent AS now_agent, b.reviewer AS now_reviewer,
            ${KEPT.replace("%", "a")} AND NOT ${KEPT.replace("%", "b")} AS kept
          FROM main.team_run_tasks a JOIN present.team_run_tasks b ON b.task = a.task
            JOIN present.team_runs r ON r.id = b.run AND r.state <> 'ended'
            JOIN present.work_tasks t ON t.id = a.task AND json_extract(t.body, '$.status') NOT IN ('done', 'cancelled')
      ) WHERE agent IS NOT now_agent OR reviewer IS NOT now_reviewer OR kept ORDER BY task`,
    )
    .all() as unknown as Named[];

/**
 * Leaves those tasks to the owner, and the ones whose part of the project isn't given now (allowed.ts). With the ledger's
 * own rules on, which end the offers and permissions that went by the revision before.
 */
export function leaveToOwner(db: DatabaseSync, named: readonly Named[], clock: number, add: (table: string, n: number | bigint) => void): void {
  const again = new Map<string, string>();
  const aside = db.prepare("UPDATE main.work_tasks SET body = json_set(body, '$.status', 'blocked') WHERE id = ? AND json_extract(body, '$.status') = 'open'");
  for (const t of named) {
    if (t.agent !== t.now_agent) {
      // Released since: it is reserved again. Where that session has no place in this run any more, it is nobody's.
      const same = t.agent === null || (t.now_agent === null && putBack(db, WORK!, t.task, t.agent));
      if (!same) aside.run(t.task);
      again.set(t.task, "who does it");
    }
    const reviews = t.reviewer === null || t.reviewer === t.now_reviewer || (t.now_reviewer === null && putBack(db, REVIEW!, t.task, t.reviewer));
    if (!reviews || t.kept) add("team_run_tasks", keepForOwner(db, t.task));
  }
  const moved = db
    .prepare("SELECT a.task FROM main.work_task_scopes a JOIN present.work_task_scopes b ON b.task = a.task WHERE a.version > b.version")
    .all() as Array<{ task: string }>;
  for (const { task } of moved) again.set(task, "which part of the project it is given to");
  const revise = db.prepare("UPDATE main.work_tasks SET revision = revision + 1, updated_at = max(updated_at, ?) WHERE id = ? RETURNING revision");
  const history = db.prepare(
    "INSERT INTO main.work_task_history (task, revision, at, schema, body) SELECT id, revision, updated_at, schema, body FROM main.work_tasks WHERE id = ?",
  );
  const note = db.prepare("INSERT INTO main.audit_log (at, actor, action, subject, outcome, reason) VALUES (?, ?, 'task-update', ?, ?, ?)");
  for (const [task, what] of again) {
    const row = revise.get(clock, task);
    if (!row) continue;
    add("work_tasks", 1);
    history.run(task);
    note.run(
      clock,
      JSON.stringify({ kind: "system", component: "deployment" }),
      task,
      `revision ${row.revision}`,
      `A restoration: ${what} had been changed since the checkpoint.`,
    );
  }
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

function keepForOwner(db: DatabaseSync, task: string): number | bigint {
  const row = db.prepare("SELECT needs_owner FROM main.team_run_tasks WHERE task = ?").get(task);
  const marks = JSON.parse(String(row?.needs_owner ?? "[]")) as string[];
  if (!row || marks.includes("owner")) return 0;
  const next = NEEDS_OWNER_REASONS.filter((r) => r === "owner" || marks.includes(r));
  return db.prepare("UPDATE main.team_run_tasks SET needs_owner = ? WHERE task = ?").run(JSON.stringify(next), task).changes;
}
