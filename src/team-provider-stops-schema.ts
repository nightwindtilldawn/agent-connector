import type { Db } from "./db.ts";

/**
 * Migration 64 (docs/team.md, "When a provider stops a session"; docs/team-autonomy.md, "A session that stopped").
 * Three reasons more a wake-up can wait: its session's last turn ended at a usage limit, or at its provider's error, or
 * little disk space is free. And one more term of a run's policy, off for every policy written before: that a session
 * which is there but has stopped may be replaced as one that is gone is. And a leader's own turn may raise again what is
 * wrong with a task, as it could the plan it is asked for (TeamOwed.remind): what only tells it of something is still
 * told once. `redefine` is the migrations' own rebuild of a table's CHECK (src/migrations.ts).
 */
export function teamProviderStopsSchema(db: Db, redefine: (db: Db, table: string, from: string, to: string) => void) {
  redefine(
    db,
    "team_wakes",
    "'not-ready', 'sessions-working', 'low-memory', 'billing'",
    "'not-ready', 'usage-limit', 'provider-error', 'sessions-working', 'low-memory', 'low-disk', 'billing'",
  );
  db.exec(`
    ALTER TABLE team_autonomy ADD COLUMN replaces_stopped INTEGER NOT NULL DEFAULT 0 CHECK (replaces_stopped IN (0, 1));
    DROP TRIGGER team_autonomy_fixed;
    CREATE TRIGGER team_autonomy_fixed BEFORE UPDATE ON team_autonomy
      WHEN OLD.withdrawn_at IS NOT NULL OR NEW.withdrawn_at IS NULL OR NEW.run IS NOT OLD.run OR NEW.revision IS NOT OLD.revision
        OR NEW.written_at IS NOT OLD.written_at OR NEW.until IS NOT OLD.until
        OR NEW.workers IS NOT OLD.workers OR NEW.reviewers IS NOT OLD.reviewers
        OR NEW.standby IS NOT OLD.standby OR NEW.grace_ms IS NOT OLD.grace_ms OR NEW.acts_max IS NOT OLD.acts_max
        OR NEW.end_claims IS NOT OLD.end_claims OR NEW.review_rounds IS NOT OLD.review_rounds
        OR NEW.succession IS NOT OLD.succession OR NEW.scoped_handoff IS NOT OLD.scoped_handoff
        OR NEW.coordinator_wakes IS NOT OLD.coordinator_wakes
        OR NEW.adopts IS NOT OLD.adopts OR NEW.reassignments IS NOT OLD.reassignments
        OR NEW.replaces_stopped IS NOT OLD.replaces_stopped
      BEGIN SELECT RAISE(ABORT, 'A policy revision is only withdrawn, once.'); END;
    -- As it was written first, but for the two reasons more that the leader's own turn renews.
    DROP TRIGGER team_wake_causes_renewed;
    CREATE TRIGGER team_wake_causes_renewed BEFORE UPDATE OF state ON team_wake_causes
      WHEN NEW.state = 'waiting' AND OLD.state <> 'waiting' AND NOT (
        (OLD.state = 'sent' AND EXISTS (SELECT 1 FROM team_wakes w JOIN agent_messages m ON m.id = w.message WHERE w.id = OLD.wake AND m.state = 'failed'))
        OR (OLD.state = 'sent' AND EXISTS (SELECT 1 FROM team_wakes w WHERE w.id = OLD.wake AND w.dismissed_at IS NOT NULL))
        OR (OLD.state = 'dropped' AND OLD.why = 'gone')
        OR ((OLD.recipient IS NOT NULL OR OLD.reason IN ('plan-requested', 'task-blocked', 'task-stalled'))
          AND NEW.attempt IS NOT NULL AND NEW.raised = OLD.raised + 1
          AND EXISTS (SELECT 1 FROM team_wake_attempts a WHERE a.cause = OLD.seq AND a.attempt = NEW.attempt AND a.raised = NEW.raised))
        OR (OLD.recipient IS NULL AND (SELECT leader FROM team_runs WHERE id = OLD.run) IS NOT NULL
          AND (SELECT leader FROM team_runs WHERE id = OLD.run) IS NOT OLD.leader))
      BEGIN SELECT RAISE(ABORT, 'A cause is renewed only by what its recipient itself did.'); END;
  `);
}

/** The reset that was known for a session's last stop, before it came (keepReset, src/team-provider-stops.ts): one for each session. */
export function teamProviderResetsSchema(db: Db) {
  db.exec("CREATE TABLE team_provider_resets (session TEXT PRIMARY KEY, turn INTEGER NOT NULL, reset_at INTEGER NOT NULL) WITHOUT ROWID");
}
