// What storage holds of waking an arbiter (docs/team-autonomy.md, "Waking an arbiter"), and the one statement of who
// may be woken for an arbitration on whose turn. The module that decides is src/team-arbiter-wakes.ts. It follows the
// coordinator's (src/team-coordinator-wakes-schema.ts): the same binding, the same count over the whole run, the same
// proof at the reservation and at the handoff.
import type { Db } from "./db.ts";
import { type Attending, PAYS } from "./team-coordinator-wakes-schema.ts";
import { MAY_ARBITRATE, TOOK_PART } from "./team-review-rounds-schema.ts";

/** The most wake-ups of arbiters an owner can let one run pay for. */
export const ARBITER_WAKES_MAX = 20;

/**
 * The wake-ups of arbiters a run has paid for: every one that left and isn't known to have failed. One that told its
 * session of work of its own as well counts all the same. `w` is the row of team_wakes.
 */
export const PAID_BY_ARBITER = (w: string, run: string) => `
  ${w}.run = ${run} AND ${w}.state IN ('sending', 'sent', 'answered', 'unanswered', 'uncertain')
  AND EXISTS (SELECT 1 FROM json_each(${w}.causes) y WHERE json_extract(y.value, '$.reason') = 'arbitration-asked')`;

/**
 * Whether a run pays for waking a session for one arbitration, at a time: the run hasn't ended, the request is open, of
 * this run and of this session, before its time and on a hold that stands, the session may still arbitrate there and
 * had no part in the task or in leading the run, and the run's newest policy is exactly this revision, stands, lets
 * its leader manage review rounds and has such a wake-up left. Every argument is an SQL expression of the query around
 * it, so none may use the names taken here (q, r, h, a, n, o, x, y, and c, d, e, t, v in what is asked of the
 * session). `wake` is the wake-up itself, which doesn't count against its own run.
 */
const PAYS_ARBITER = (run: string, session: string, arbitration: string, revision: string, wake: string, at: string) => `EXISTS (
  SELECT 1 FROM team_arbitrations q
    JOIN team_runs r ON r.id = q.run AND r.state <> 'ended'
    JOIN team_review_holds h ON h.id = q.hold AND h.state = 'held'
    JOIN team_autonomy a ON a.run = r.id AND a.revision = ${revision} AND a.revision = (SELECT max(n.revision) FROM team_autonomy n WHERE n.run = r.id)
   WHERE q.id = ${arbitration} AND q.run = ${run} AND q.session = ${session} AND q.state = 'open' AND ${at} < q.lapses_at
     AND ${MAY_ARBITRATE("q")} AND NOT (${TOOK_PART("q")})
     AND a.withdrawn_at IS NULL AND ${at} >= a.written_at AND ${at} < a.until AND a.review_rounds > 0
     AND (SELECT count(*) FROM team_autonomy_acts x WHERE x.run = a.run AND x.revision = a.revision) < a.acts_max
     AND (SELECT count(*) FROM team_wakes o WHERE o.id IS NOT ${wake} AND ${PAID_BY_ARBITER("o", "r.id")}) < a.arbiter_wakes)`;

/** The binding of an arbiter's wake-up: as a coordinator's, with the request it goes for. Its revision is the policy's. */
export interface Arbitrating extends Attending {
  attend_arbitration: string;
}

/**
 * Whether a wake-up that waits is one for an arbiter that its run may pay for now, for which request (the one that
 * waited longest) and under which revision of the policy. Null for every other notice. Where workstreams run
 * independently the session takes part in no run, so the wake-up may have nothing else in it.
 */
export function arbitratingWake(db: Db, wake: string, recipient: string, at: number): Arbitrating | null {
  const row = db
    .prepare(
      `SELECT w.run, newest.revision, c.subject FROM team_wakes w JOIN team_runs its ON its.id = w.run
         JOIN team_autonomy newest ON newest.run = w.run AND newest.revision = (SELECT max(l.revision) FROM team_autonomy l WHERE l.run = w.run)
         JOIN team_wake_causes c ON c.run = w.run AND c.recipient = w.recipient AND c.state = 'waiting' AND c.reason = 'arbitration-asked'
        WHERE w.id = ?1 AND w.recipient = ?2 AND w.state = 'waiting' AND ${PAYS_ARBITER("w.run", "w.recipient", "c.subject", "newest.revision", "w.id", "?3")}
          AND (its.project NOT IN (SELECT project FROM team_parallel) OR NOT EXISTS (
            SELECT 1 FROM team_wake_causes g WHERE g.run = w.run AND g.recipient = w.recipient AND g.state = 'waiting' AND g.reason <> 'arbitration-asked'))
        ORDER BY c.armed, c.seq LIMIT 1`,
    )
    .get(wake, recipient, at) as { run: string; revision: number; subject: string } | undefined;
  return row ? { attend_run: row.run, attend_wake: wake, attend_revision: Number(row.revision), attend_arbitration: row.subject } : null;
}

/** The same proof again, for a message already bound: its wake-up is still this one, and its run still pays for this request. */
export function stillArbitrating(db: Db, b: Arbitrating, message: string, recipient: string, at: number): boolean {
  return !!db
    .prepare(
      `SELECT 1 FROM team_wakes w WHERE w.id = ?1 AND w.run = ?2 AND w.recipient = ?3
          AND (w.message = ?4 OR (w.message IS NULL AND w.state = 'waiting')) AND ${PAYS_ARBITER("?2", "?3", "?7", "?5", "?1", "?6")}`,
    )
    .get(b.attend_wake, b.attend_run, recipient, message, b.attend_revision, at, b.attend_arbitration);
}

/**
 * A run may pay for waking an arbiter its leader asked: a number in its policy, 0 for every policy written before. Two
 * reasons more a wake-up can have. The request a delivery is bound to, beside the run that pays. And the debit's own
 * rule: a delivery bound to a request is charged only while that request stands, to the run that made it, whether or
 * not the project's workstreams run independently. `redefine` is the migrations' own rebuild of a table's CHECK
 * (src/migrations.ts).
 */
export function teamArbiterWakesSchema(db: Db, redefine: (db: Db, table: string, from: string, to: string) => void) {
  db.exec(`
    ALTER TABLE team_autonomy ADD COLUMN arbiter_wakes INTEGER NOT NULL DEFAULT 0 CHECK (arbiter_wakes BETWEEN 0 AND ${ARBITER_WAKES_MAX});
    DROP TRIGGER team_autonomy_fixed;
    CREATE TRIGGER team_autonomy_fixed BEFORE UPDATE ON team_autonomy
      WHEN OLD.withdrawn_at IS NOT NULL OR NEW.withdrawn_at IS NULL OR NEW.run IS NOT OLD.run OR NEW.revision IS NOT OLD.revision
        OR NEW.written_at IS NOT OLD.written_at OR NEW.until IS NOT OLD.until
        OR NEW.workers IS NOT OLD.workers OR NEW.reviewers IS NOT OLD.reviewers
        OR NEW.standby IS NOT OLD.standby OR NEW.grace_ms IS NOT OLD.grace_ms OR NEW.acts_max IS NOT OLD.acts_max
        OR NEW.end_claims IS NOT OLD.end_claims OR NEW.review_rounds IS NOT OLD.review_rounds
        OR NEW.succession IS NOT OLD.succession OR NEW.scoped_handoff IS NOT OLD.scoped_handoff
        OR NEW.coordinator_wakes IS NOT OLD.coordinator_wakes OR NEW.arbiter_wakes IS NOT OLD.arbiter_wakes
        OR NEW.adopts IS NOT OLD.adopts OR NEW.reassignments IS NOT OLD.reassignments OR NEW.replaces_stopped IS NOT OLD.replaces_stopped
      BEGIN SELECT RAISE(ABORT, 'A policy revision is only withdrawn, once.'); END;
  `);
  // The reasons, in the list of them and in the rule that only a leader's cause names no session.
  redefine(
    db,
    "team_wake_causes",
    "'coordination-plan', 'coordination-turns')",
    "'coordination-plan', 'coordination-turns', 'arbitration-asked', 'arbitration-answered')",
  );
  redefine(db, "team_wake_causes", "'plan-decided', 'coordination-answered'))", "'plan-decided', 'coordination-answered', 'arbitration-answered'))");
  db.exec(`
    -- The request an arbiter's wake-up goes for. Then attend_revision is the run's policy's, and not the coordinator's authority's.
    ALTER TABLE team_delivery_bindings ADD COLUMN attend_arbitration TEXT CHECK (attend_arbitration IS NULL OR attend_run IS NOT NULL);

    DROP TRIGGER team_delivery_debit;
    CREATE TRIGGER team_delivery_debit BEFORE INSERT ON team_turns
      WHEN EXISTS (SELECT 1 FROM team_delivery_bindings WHERE message = NEW.message AND (run IS NOT NULL OR sender_run IS NOT NULL)
        AND coalesce(run, single_run) IS NOT NEW.run)
        -- The run a coordinator's or an arbiter's wake-up is for is the only one it is charged to.
        OR EXISTS (SELECT 1 FROM team_delivery_bindings WHERE message = NEW.message AND attend_run IS NOT NULL AND attend_run IS NOT NEW.run)
        -- An arbiter's is charged only while the request it names stands, in either way a project runs.
        OR EXISTS (SELECT 1 FROM team_delivery_bindings b WHERE b.message = NEW.message AND b.attend_arbitration IS NOT NULL
           AND NOT EXISTS (SELECT 1 FROM team_wakes w WHERE w.id = b.attend_wake AND w.run = b.attend_run AND w.recipient = b.recipient
             AND (w.message = NEW.message OR (w.message IS NULL AND w.state = 'waiting'))
             AND ${PAYS_ARBITER("NEW.run", "b.recipient", "b.attend_arbitration", "b.attend_revision", "b.attend_wake", "NEW.reserved_at")}))
        OR (EXISTS (SELECT 1 FROM team_runs r JOIN team_parallel p ON p.project = r.project WHERE r.id = NEW.run)
           AND NOT EXISTS (SELECT 1 FROM team_delivery_bindings b JOIN team_membership m ON m.session = b.recipient
             WHERE b.message = NEW.message AND b.run = NEW.run AND m.run = b.run AND m.epoch = b.recipient_epoch)
           AND NOT EXISTS (SELECT 1 FROM team_delivery_bindings b WHERE b.message = NEW.message AND b.attend_run = NEW.run AND b.attend_arbitration IS NOT NULL)
           AND NOT EXISTS (SELECT 1 FROM team_delivery_bindings b JOIN team_wakes w ON w.id = b.attend_wake AND w.run = b.attend_run AND w.recipient = b.recipient
             WHERE b.message = NEW.message AND b.attend_run = NEW.run AND (w.message = NEW.message OR (w.message IS NULL AND w.state = 'waiting'))
               AND ${PAYS("NEW.run", "b.recipient", "b.attend_revision", "b.attend_wake", "NEW.reserved_at")}))
      BEGIN SELECT RAISE(ABORT, 'A Team turn needs the original run and recipient.'); END;
  `);
}
