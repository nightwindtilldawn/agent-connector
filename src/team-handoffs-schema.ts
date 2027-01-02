import type { Db } from "./db.ts";

/**
 * The bounds of a handoff (src/team-handoffs.ts). `max`: the most handoffs one revision of a policy can allow, a bound
 * on the setting: 0, the default, is off. `files`: the most changed files a successor is shown.
 */
export const HANDOFF_LIMITS = { max: 12, reason: 400, request: 100, files: 200 } as const;

/**
 * Migration 63 (docs/adr/0011-team-autonomy-decisions.md, decision 5; docs/team-reassignment.md). One more term of a
 * run's policy, and the record of each handoff made under it. The behaviour is off: no engine an owner starts writes
 * the term above 0 or a row here.
 *
 * A handoff is only added: no update, no delete. Storage holds what never changes whoever writes: it is recorded under
 * a revision that says the term and stands at that moment (not withdrawn, in its time, the run running, nothing paused,
 * its steps and its handoffs not used up, the run's turns not used up), to a session of that revision's list, for a
 * task of that run that names the successor and that nobody holds, and never to the session that asked, to the one it
 * comes from, to the task's reviewer, to one that reviewed the task, or back to one an earlier handoff took it from.
 * Whether a handoff is pending, taken or over is read from the task and its claims (TeamHandoffs.stateOf): no second
 * source of task state.
 */
export function teamHandoffsSchema(db: Db) {
  db.exec(`
    -- Off (0), or how many handoffs the run's leader may make under this revision.
    ALTER TABLE team_autonomy ADD COLUMN reassignments INTEGER NOT NULL DEFAULT 0 CHECK (reassignments BETWEEN 0 AND ${HANDOFF_LIMITS.max});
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
      BEGIN SELECT RAISE(ABORT, 'A policy revision is only withdrawn, once.'); END;

    -- request: the leader's own id for the act, one for a run. why: the leader's words, an agent's. events: where the
    -- ledger's events stood, so that what came after is told by their order and never by a clock.
    CREATE TABLE team_handoffs (
      id TEXT PRIMARY KEY, run TEXT NOT NULL, task TEXT NOT NULL,
      request TEXT NOT NULL CHECK (length(request) BETWEEN 1 AND ${HANDOFF_LIMITS.request}),
      policy INTEGER NOT NULL, asked_by TEXT NOT NULL, designation TEXT NOT NULL,
      from_session TEXT NOT NULL, from_claim TEXT,
      to_session TEXT NOT NULL CHECK (to_session <> from_session AND to_session <> asked_by),
      why TEXT NOT NULL CHECK (length(why) BETWEEN 1 AND ${HANDOFF_LIMITS.reason}),
      events INTEGER NOT NULL CHECK (events >= 0), at INTEGER NOT NULL,
      UNIQUE (run, request),
      FOREIGN KEY (run, policy) REFERENCES team_autonomy(run, revision)
    ) WITHOUT ROWID;
    CREATE INDEX team_handoffs_task ON team_handoffs(task, events);
    CREATE INDEX team_handoffs_run ON team_handoffs(run, policy);
    CREATE TRIGGER team_handoffs_live BEFORE INSERT ON team_handoffs
      WHEN NOT EXISTS (
          SELECT 1 FROM team_autonomy p JOIN team_runs r ON r.id = p.run AND r.state = 'running'
           WHERE p.run = NEW.run AND p.revision = NEW.policy AND p.reassignments > 0
             AND p.withdrawn_at IS NULL AND NEW.at >= p.written_at AND NEW.at < p.until
             AND (SELECT paused FROM team_pause WHERE id = 1) = 0
             AND (SELECT count(*) FROM team_autonomy_acts a WHERE a.run = p.run AND a.revision = p.revision) < p.acts_max
             AND (SELECT count(*) FROM team_handoffs h WHERE h.run = p.run AND h.policy = p.revision) < p.reassignments
             AND r.turns_used < r.turn_limit
             AND EXISTS (SELECT 1 FROM json_each(p.workers) w WHERE w.value = NEW.to_session))
        OR NOT EXISTS (
          SELECT 1 FROM team_run_tasks t
           WHERE t.task = NEW.task AND t.run = NEW.run AND t.agent = NEW.to_session AND t.reviewer IS NOT NEW.to_session)
        OR EXISTS (SELECT 1 FROM work_claims c WHERE c.task = NEW.task AND c.state = 'active')
        OR (NEW.from_claim IS NOT NULL AND NOT EXISTS (
          SELECT 1 FROM work_claims c WHERE c.id = NEW.from_claim AND c.task = NEW.task AND c.session = NEW.from_session AND c.state <> 'active'))
        OR EXISTS (SELECT 1 FROM work_reviews v WHERE v.task = NEW.task AND v.session = NEW.to_session)
        OR EXISTS (SELECT 1 FROM team_handoffs h WHERE h.task = NEW.task AND h.from_session = NEW.to_session)
      BEGIN SELECT RAISE(ABORT, 'A handoff is recorded under the run''s policy as it stands, for a task that names its successor and that nobody holds.'); END;
    CREATE TRIGGER team_handoffs_fixed BEFORE UPDATE ON team_handoffs
      BEGIN SELECT RAISE(ABORT, 'A handoff is kept as it was recorded.'); END;
    CREATE TRIGGER team_handoffs_kept BEFORE DELETE ON team_handoffs
      BEGIN SELECT RAISE(ABORT, 'A handoff is kept as it was recorded.'); END;
  `);
}
