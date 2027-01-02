// What storage holds of waking the project's coordinator (docs/team-autonomy.md, "Waking the coordinator"), and the
// one statement of who may be woken on whose turn. The module that decides is src/team-coordinator-wakes.ts.
import { COORDINATOR_WAKE_REASONS } from "./api-types.ts";
import type { Db } from "./db.ts";
import { ATTENDS } from "./team-coordination-schema.ts";

/** The most wake-ups of the coordinator an owner can let one run pay for. */
export const COORDINATOR_WAKES_MAX = 20;

const REASONS = COORDINATOR_WAKE_REASONS.map((r) => `'${r}'`).join(", ");

/**
 * The wake-ups of the coordinator a run has paid for: every one that left and isn't known to have failed. All the
 * causes of such a wake-up are the coordinator's, so its first says it. `w` is the row of team_wakes.
 */
export const PAID_BY = (w: string, run: string) => `
  ${w}.run = ${run} AND ${w}.state IN ('sending', 'sent', 'answered', 'unanswered', 'uncertain')
  AND json_extract(${w}.causes, '$[0].reason') IN (${REASONS})`;

/**
 * Whether a run pays for waking a session as its project's coordinator, at a time: the run hasn't ended, the
 * authority at exactly this revision stands and covers the run's workstream, its live designation is that session's,
 * and the run's newest policy stands and has a wake-up left. Every argument is an SQL expression of the query around
 * it, so none may use the names taken here (r, p, d, a, o, n, s). `wake` is the wake-up itself, which doesn't count
 * against its own run.
 */
export const PAYS = (run: string, session: string, revision: string, wake: string, at: string) => `EXISTS (
  SELECT 1 FROM team_runs r
    JOIN team_coordination p ON p.project = r.project AND p.revision = ${revision}
    JOIN work_designations d ON d.id = p.designation AND d.session = ${session}
    JOIN team_autonomy a ON a.run = r.id AND a.revision = (SELECT max(n.revision) FROM team_autonomy n WHERE n.run = r.id)
   WHERE r.id = ${run} AND r.state <> 'ended' AND ${ATTENDS("p", at, "r.leader_scope")}
     AND a.withdrawn_at IS NULL AND ${at} >= a.written_at AND ${at} < a.until
     AND (SELECT count(*) FROM team_wakes o WHERE o.id IS NOT ${wake} AND ${PAID_BY("o", "r.id")}) < a.coordinator_wakes)`;

/**
 * The binding of a coordinator's wake-up (src/team-delivery.ts): it names the run that pays, the wake-up and the
 * revision of the authority it was decided under. Nothing else of it is different, and no membership is written: the
 * coordinator takes part in no run by being woken.
 */
export interface Attending {
  attend_run: string;
  attend_wake: string;
  attend_revision: number;
}

/**
 * Whether a wake-up that waits is one for the coordinator that its run may pay for now, and under which revision.
 * Null for every other notice: an ordinary one, one whose causes aren't all the coordinator's, or one to a session
 * that doesn't coordinate.
 */
export function attendingWake(db: Db, wake: string, recipient: string, at: number): Attending | null {
  const row = db
    .prepare(
      `SELECT w.run, newest.revision FROM team_wakes w JOIN team_runs its ON its.id = w.run
         JOIN team_coordination newest ON newest.project = its.project
          AND newest.revision = (SELECT max(n.revision) FROM team_coordination n WHERE n.project = its.project)
        WHERE w.id = ?1 AND w.recipient = ?2 AND w.state = 'waiting' AND ${PAYS("w.run", "w.recipient", "newest.revision", "w.id", "?3")}
          AND EXISTS (SELECT 1 FROM team_wake_causes c WHERE c.run = w.run AND c.recipient = w.recipient AND c.state = 'waiting')
          AND NOT EXISTS (
            SELECT 1 FROM team_wake_causes c WHERE c.run = w.run AND c.recipient = w.recipient AND c.state = 'waiting' AND c.reason NOT IN (${REASONS}))`,
    )
    .get(wake, recipient, at) as { run: string; revision: number } | undefined;
  return row ? { attend_run: row.run, attend_wake: wake, attend_revision: Number(row.revision) } : null;
}

/** The same proof again, for a message already bound: its wake-up is still this one, and its run still pays. */
export function stillAttending(db: Db, b: Attending, message: string, recipient: string, at: number): boolean {
  return !!db
    .prepare(
      `SELECT 1 FROM team_wakes w WHERE w.id = ?1 AND w.run = ?2 AND w.recipient = ?3
          AND (w.message = ?4 OR (w.message IS NULL AND w.state = 'waiting')) AND ${PAYS("?2", "?3", "?5", "?1", "?6")}`,
    )
    .get(b.attend_wake, b.attend_run, recipient, message, b.attend_revision, at);
}

/**
 * A run may pay for waking the project's coordinator: a number in its policy, 0 for every policy written before.
 * Four reasons more a wake-up can have. What a delivery is bound to when its recipient takes part in no run and is
 * woken as coordinator. And the debit's own rule, which lets such a delivery be charged to the one run that pays for
 * it and to no other. `redefine` is the migrations' own rebuild of a table's CHECK (src/migrations.ts).
 */
export function teamCoordinatorWakesSchema(db: Db, redefine: (db: Db, table: string, from: string, to: string) => void) {
  db.exec(`
    ALTER TABLE team_autonomy ADD COLUMN coordinator_wakes INTEGER NOT NULL DEFAULT 0 CHECK (coordinator_wakes BETWEEN 0 AND ${COORDINATOR_WAKES_MAX});
    DROP TRIGGER team_autonomy_fixed;
    CREATE TRIGGER team_autonomy_fixed BEFORE UPDATE ON team_autonomy
      WHEN OLD.withdrawn_at IS NOT NULL OR NEW.withdrawn_at IS NULL OR NEW.run IS NOT OLD.run OR NEW.revision IS NOT OLD.revision
        OR NEW.written_at IS NOT OLD.written_at OR NEW.until IS NOT OLD.until
        OR NEW.workers IS NOT OLD.workers OR NEW.reviewers IS NOT OLD.reviewers
        OR NEW.standby IS NOT OLD.standby OR NEW.grace_ms IS NOT OLD.grace_ms OR NEW.acts_max IS NOT OLD.acts_max
        OR NEW.end_claims IS NOT OLD.end_claims OR NEW.review_rounds IS NOT OLD.review_rounds
        OR NEW.succession IS NOT OLD.succession OR NEW.scoped_handoff IS NOT OLD.scoped_handoff
        OR NEW.coordinator_wakes IS NOT OLD.coordinator_wakes
      BEGIN SELECT RAISE(ABORT, 'A policy revision is only withdrawn, once.'); END;
  `);
  // The reasons, in the list of them and in the rule that only a leader's cause names no session.
  redefine(
    db,
    "team_wake_causes",
    "'changes-requested', 'work-open', 'task-blocked', 'task-stalled', 'task-done', 'plan-decided')",
    `'changes-requested', 'work-open', 'task-blocked', 'task-stalled', 'task-done', 'plan-decided', 'coordination-answered', ${REASONS})`,
  );
  redefine(
    db,
    "team_wake_causes",
    "(recipient IS NULL) = (reason IN ('plan-requested', 'task-blocked', 'task-stalled', 'task-done', 'plan-decided'))",
    "(recipient IS NULL) = (reason IN ('plan-requested', 'task-blocked', 'task-stalled', 'task-done', 'plan-decided', 'coordination-answered'))",
  );
  db.exec(`
    ALTER TABLE team_delivery_bindings ADD COLUMN attend_run TEXT;
    ALTER TABLE team_delivery_bindings ADD COLUMN attend_wake TEXT;
    -- All three or none, and only for a message of Agent Connector's own to a session that takes part in no run.
    ALTER TABLE team_delivery_bindings ADD COLUMN attend_revision INTEGER CHECK (
      (attend_run IS NULL) = (attend_wake IS NULL) AND (attend_run IS NULL) = (attend_revision IS NULL)
      AND (attend_run IS NULL OR (run IS NULL AND single_run IS NULL AND sender IS NULL AND sender_run IS NULL)));

    DROP TRIGGER team_delivery_debit;
    CREATE TRIGGER team_delivery_debit BEFORE INSERT ON team_turns
      WHEN EXISTS (SELECT 1 FROM team_delivery_bindings WHERE message = NEW.message AND (run IS NOT NULL OR sender_run IS NOT NULL)
        AND coalesce(run, single_run) IS NOT NEW.run)
        -- The run a coordinator's wake-up is for is the only one it is charged to.
        OR EXISTS (SELECT 1 FROM team_delivery_bindings WHERE message = NEW.message AND attend_run IS NOT NULL AND attend_run IS NOT NEW.run)
        OR (EXISTS (SELECT 1 FROM team_runs r JOIN team_parallel p ON p.project = r.project WHERE r.id = NEW.run)
           AND NOT EXISTS (SELECT 1 FROM team_delivery_bindings b JOIN team_membership m ON m.session = b.recipient
             WHERE b.message = NEW.message AND b.run = NEW.run AND m.run = b.run AND m.epoch = b.recipient_epoch)
           AND NOT EXISTS (SELECT 1 FROM team_delivery_bindings b JOIN team_wakes w ON w.id = b.attend_wake AND w.run = b.attend_run AND w.recipient = b.recipient
             WHERE b.message = NEW.message AND b.attend_run = NEW.run AND (w.message = NEW.message OR (w.message IS NULL AND w.state = 'waiting'))
               AND ${PAYS("NEW.run", "b.recipient", "b.attend_revision", "b.attend_wake", "NEW.reserved_at")}))
      BEGIN SELECT RAISE(ABORT, 'A Team turn needs the original run and recipient.'); END;

    DROP VIEW team_delivery_draining;
    CREATE VIEW team_delivery_draining AS
      SELECT m.to_agent || ':' || m.to_session AS session, coalesce(b.run,b.single_run,b.attend_run) AS run, m.id AS message
      FROM agent_messages m LEFT JOIN team_delivery_bindings b ON b.message = m.id
      LEFT JOIN team_wakes w ON w.message = m.id
      WHERE m.state IN ('accepted','queued','uncertain') AND w.dismissed_at IS NULL
        AND NOT EXISTS (SELECT 1 FROM team_delivery_resolutions x WHERE x.message=m.id)
        AND NOT EXISTS (SELECT 1 FROM team_prompt_handoffs WHERE id='retained:'||m.id)
      UNION ALL
      SELECT b.recipient, coalesce(b.run,b.single_run,b.attend_run), b.message FROM team_delivery_bindings b
      JOIN team_turns t ON t.message = b.message AND t.run = coalesce(b.run,b.single_run,b.attend_run) AND t.state <> 'returned'
      LEFT JOIN team_wakes w ON w.message = b.message
      WHERE NOT EXISTS (SELECT 1 FROM agent_messages m WHERE m.id = b.message) AND w.dismissed_at IS NULL
        AND NOT EXISTS (SELECT 1 FROM team_delivery_resolutions x WHERE x.message=b.message)
        AND NOT EXISTS (SELECT 1 FROM team_prompt_handoffs WHERE id='retained:'||b.message);
  `);
}
