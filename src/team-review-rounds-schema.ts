import type { Db } from "./db.ts";

/**
 * Whether a session had a part in a task's work or in its run, as storage reads it: it holds or held a claim on the
 * task, took a review of it, is named on it as worker or reviewer, or leads or led the run. `a` is an arbitration's row.
 */
export const TOOK_PART = (a: string) => `
  EXISTS (SELECT 1 FROM work_claims c WHERE c.task = ${a}.task AND c.session = ${a}.session)
  OR EXISTS (SELECT 1 FROM work_reviews v WHERE v.task = ${a}.task AND v.session = ${a}.session)
  OR EXISTS (SELECT 1 FROM team_run_tasks t WHERE t.task = ${a}.task AND ${a}.session IN (t.agent, t.reviewer))
  OR EXISTS (SELECT 1 FROM team_runs r JOIN work_designations d ON d.id = r.leader WHERE r.id = ${a}.run AND d.session = ${a}.session)
  OR EXISTS (
    SELECT 1 FROM team_run_events e
      JOIN work_designations d ON d.id IN (json_extract(e.detail, '$.leader'), json_extract(e.detail, '$.from'), json_extract(e.detail, '$.to'))
     WHERE e.run = ${a}.run AND e.action IN ('start', 'set-leader') AND d.session = ${a}.session)`;

/** Whether the designation an arbitration names is the arbiter's own, live, in the run's project, and grants arbitrating. */
export const MAY_ARBITRATE = (a: string) => `
  EXISTS (
    SELECT 1 FROM work_designations d JOIN team_runs r ON r.id = ${a}.run AND r.project = d.project
     WHERE d.id = ${a}.designation AND d.session = ${a}.session AND d.state = 'live'
       AND EXISTS (SELECT 1 FROM json_each(d.actions) x WHERE x.atom = 'arbitrate'))`;

/**
 * Review rounds a run's leader manages (docs/adr/0011-team-autonomy-decisions.md, decision 4; docs/team-review-rounds.md).
 * The owner's number is one more term of a run's policy. A round is a change request decided as the leader's to manage
 * when it was given, a hold is the engine's refusal of another round of the same, and an arbitration is what an
 * independent third session ruled on it. Storage holds what never changes whoever writes: a round is the leader's
 * only under the policy as it stands at that write; a hold begins by such a round and is closed once; an arbitration
 * names a session that had no part in the task or in leading its run, when it is asked and again when it rules; it is
 * ruled or ended once; and none of the three is ever deleted.
 */
export function teamReviewRoundsSchema(db: Db) {
  db.exec(`
    -- Off (0), or after how many review rounds in a row without measurable progress the engine holds a task for its leader.
    ALTER TABLE team_autonomy ADD COLUMN review_rounds INTEGER NOT NULL DEFAULT 0 CHECK (review_rounds = 0 OR review_rounds BETWEEN 2 AND 5);
    DROP TRIGGER team_autonomy_fixed;
    CREATE TRIGGER team_autonomy_fixed BEFORE UPDATE ON team_autonomy
      WHEN OLD.withdrawn_at IS NOT NULL OR NEW.withdrawn_at IS NULL OR NEW.run IS NOT OLD.run OR NEW.revision IS NOT OLD.revision
        OR NEW.written_at IS NOT OLD.written_at OR NEW.until IS NOT OLD.until
        OR NEW.workers IS NOT OLD.workers OR NEW.reviewers IS NOT OLD.reviewers
        OR NEW.standby IS NOT OLD.standby OR NEW.grace_ms IS NOT OLD.grace_ms OR NEW.acts_max IS NOT OLD.acts_max
        OR NEW.end_claims IS NOT OLD.end_claims OR NEW.review_rounds IS NOT OLD.review_rounds
      BEGIN SELECT RAISE(ABORT, 'A policy revision is only withdrawn, once.'); END;

    -- A change request that was the leader's to manage: decided in the verdict's own transaction, under the run's
    -- policy as it stood right then, and kept by the verdict's id. Two change requests in a row wait for the owner
    -- unless the second has a row here, so nothing worked out later can take the owner's stop away. A row is written
    -- only under a revision that says the number and stands: not withdrawn, in its time, with steps left, the run
    -- running and nothing paused. That is what TeamAutonomy.standing reads, and what team_autonomy_acts_live holds
    -- an act of the engine to. progress: whether the engine found measurable progress in the round
    -- (src/team-review-rounds.ts).
    CREATE TABLE team_review_rounds (
      review TEXT PRIMARY KEY, run TEXT NOT NULL, task TEXT NOT NULL, claim TEXT NOT NULL,
      policy INTEGER NOT NULL, rounds INTEGER NOT NULL CHECK (rounds BETWEEN 2 AND 5),
      progress INTEGER NOT NULL CHECK (progress IN (0, 1)), at INTEGER NOT NULL
    ) WITHOUT ROWID;
    CREATE INDEX team_review_rounds_claim ON team_review_rounds(claim, at);
    CREATE TRIGGER team_review_rounds_new BEFORE INSERT ON team_review_rounds
      WHEN NOT EXISTS (
        SELECT 1 FROM team_autonomy p JOIN team_runs r ON r.id = p.run AND r.state = 'running'
         WHERE p.run = NEW.run AND p.revision = NEW.policy AND p.review_rounds = NEW.rounds
           AND p.withdrawn_at IS NULL AND NEW.at >= p.written_at AND NEW.at < p.until
           AND (SELECT paused FROM team_pause WHERE id = 1) = 0
           AND (SELECT count(*) FROM team_autonomy_acts a WHERE a.run = p.run AND a.revision = p.revision) < p.acts_max)
      BEGIN SELECT RAISE(ABORT, 'A review round is the leader''s to manage only under the run''s policy as it stands.'); END;
    CREATE TRIGGER team_review_rounds_fixed BEFORE UPDATE ON team_review_rounds
      BEGIN SELECT RAISE(ABORT, 'What was decided of a review round is kept as it was.'); END;
    CREATE TRIGGER team_review_rounds_kept BEFORE DELETE ON team_review_rounds
      BEGIN SELECT RAISE(ABORT, 'What was decided of a review round is kept as it was.'); END;

    -- A task held for its run's leader: the verdict that made it so, under which revision of the policy, and the
    -- event that listed it. Only a round decided as the leader's, without progress, holds a task. Closed once, with who
    -- closed it and their words: an agent's, shown as such.
    CREATE TABLE team_review_holds (
      id TEXT PRIMARY KEY, run TEXT NOT NULL, task TEXT NOT NULL, claim TEXT NOT NULL,
      review TEXT NOT NULL UNIQUE,
      rounds INTEGER NOT NULL CHECK (rounds BETWEEN 2 AND 5), policy INTEGER NOT NULL,
      held INTEGER NOT NULL, at INTEGER NOT NULL,
      state TEXT NOT NULL CHECK (state IN ('held', 'resumed', 'ruled', 'escalated')),
      how TEXT CHECK (how IS NULL OR how IN ('investigated', 'changed-approach', 'arbitration', 'owner')),
      by TEXT, reason TEXT CHECK (reason IS NULL OR length(reason) BETWEEN 1 AND 400), ended_at INTEGER,
      CHECK ((state = 'held') = (how IS NULL)),
      CHECK ((state = 'held') = (ended_at IS NULL)),
      CHECK (state = 'held' OR (by IS NOT NULL AND reason IS NOT NULL))
    ) WITHOUT ROWID;
    CREATE INDEX team_review_holds_task ON team_review_holds(task, held);
    CREATE TRIGGER team_review_holds_new BEFORE INSERT ON team_review_holds
      WHEN NEW.state IS NOT 'held'
        OR NOT EXISTS (
          SELECT 1 FROM team_review_rounds d
           WHERE d.review = NEW.review AND d.run = NEW.run AND d.task = NEW.task AND d.claim = NEW.claim
             AND d.policy = NEW.policy AND d.rounds = NEW.rounds AND d.progress = 0)
      BEGIN SELECT RAISE(ABORT, 'A hold begins held, by a review round that was the leader''s to manage and made no progress.'); END;
    CREATE TRIGGER team_review_holds_fixed BEFORE UPDATE ON team_review_holds
      WHEN OLD.state <> 'held' OR NEW.state = 'held' OR NEW.id IS NOT OLD.id OR NEW.run IS NOT OLD.run OR NEW.task IS NOT OLD.task
        OR NEW.claim IS NOT OLD.claim OR NEW.review IS NOT OLD.review OR NEW.rounds IS NOT OLD.rounds OR NEW.policy IS NOT OLD.policy
        OR NEW.held IS NOT OLD.held OR NEW.at IS NOT OLD.at
      BEGIN SELECT RAISE(ABORT, 'A hold is only closed, once.'); END;
    CREATE TRIGGER team_review_holds_kept BEFORE DELETE ON team_review_holds
      BEGIN SELECT RAISE(ABORT, 'A hold is kept.'); END;

    -- What an independent third session was asked to rule on, and what it ruled. Its project and workstream are its
    -- run's (team_runs). Its why and its summary are agents' words. Its ruling: [{finding, ruling, evidence}].
    CREATE TABLE team_arbitrations (
      id TEXT PRIMARY KEY, hold TEXT NOT NULL, run TEXT NOT NULL,
      task TEXT NOT NULL, claim TEXT NOT NULL, proposal TEXT NOT NULL, review TEXT NOT NULL,
      asked_by TEXT NOT NULL, why TEXT NOT NULL CHECK (length(why) BETWEEN 1 AND 400),
      session TEXT NOT NULL, designation TEXT NOT NULL,
      state TEXT NOT NULL CHECK (state IN ('open', 'ruled', 'ended')),
      asked_at INTEGER NOT NULL, lapses_at INTEGER NOT NULL,
      ruling TEXT CHECK (ruling IS NULL OR json_type(ruling) = 'array'),
      summary TEXT CHECK (summary IS NULL OR length(summary) <= 1000),
      reason TEXT, ended_at INTEGER,
      CHECK ((state = 'open') = (ended_at IS NULL)),
      CHECK ((state = 'ruled') = (ruling IS NOT NULL)),
      CHECK ((state = 'ended') = (reason IS NOT NULL))
    ) WITHOUT ROWID;
    CREATE INDEX team_arbitrations_task ON team_arbitrations(task, asked_at);
    CREATE INDEX team_arbitrations_session ON team_arbitrations(session, state);
    -- Asked of a session that had no part in the task or in leading its run, on a hold that stands, one at a time.
    CREATE TRIGGER team_arbitrations_new BEFORE INSERT ON team_arbitrations
      WHEN NEW.state IS NOT 'open' OR NEW.session IS NEW.asked_by
        OR EXISTS (SELECT 1 FROM team_arbitrations o WHERE o.task = NEW.task AND o.state = 'open')
        OR NOT EXISTS (
          SELECT 1 FROM team_review_holds h JOIN team_runs r ON r.id = h.run
           WHERE h.id = NEW.hold AND h.state = 'held' AND h.task = NEW.task AND h.claim = NEW.claim AND h.run = NEW.run AND r.state <> 'ended')
        OR NOT ${MAY_ARBITRATE("NEW")}
        OR ${TOOK_PART("NEW")}
      BEGIN SELECT RAISE(ABORT, 'An arbitration is asked of an independent session, on a task that is held, one at a time.'); END;
    -- Its independence is read again at the write that records what it ruled.
    CREATE TRIGGER team_arbitrations_ruled BEFORE UPDATE ON team_arbitrations
      WHEN NEW.state = 'ruled' AND (NOT ${MAY_ARBITRATE("NEW")} OR ${TOOK_PART("NEW")})
      BEGIN SELECT RAISE(ABORT, 'A ruling is recorded for a session that is still independent of the task and its run.'); END;
    CREATE TRIGGER team_arbitrations_fixed BEFORE UPDATE ON team_arbitrations
      WHEN OLD.state <> 'open' OR NEW.state = 'open' OR NEW.id IS NOT OLD.id OR NEW.hold IS NOT OLD.hold OR NEW.run IS NOT OLD.run
        OR NEW.task IS NOT OLD.task OR NEW.claim IS NOT OLD.claim
        OR NEW.proposal IS NOT OLD.proposal OR NEW.review IS NOT OLD.review OR NEW.asked_by IS NOT OLD.asked_by OR NEW.why IS NOT OLD.why
        OR NEW.session IS NOT OLD.session OR NEW.designation IS NOT OLD.designation OR NEW.asked_at IS NOT OLD.asked_at
        OR NEW.lapses_at IS NOT OLD.lapses_at
      BEGIN SELECT RAISE(ABORT, 'An arbitration is only ruled or ended, once.'); END;
    CREATE TRIGGER team_arbitrations_kept BEFORE DELETE ON team_arbitrations
      BEGIN SELECT RAISE(ABORT, 'An arbitration is kept.'); END;

    -- Approval apart from judgment (docs/adr/0012-project-coordinator-and-team-conversation.md), for arbitration. A
    -- session that approved a workstream's plan is asked to arbitrate nothing there. And one that was asked to
    -- arbitrate there had a part in it: the record the approvals' own rule reads says so from then on.
    CREATE TRIGGER team_coordination_apart_team_arbitrations BEFORE INSERT ON team_arbitrations
      WHEN EXISTS (
        SELECT 1 FROM team_coordination_approvals a JOIN team_runs r ON r.id = NEW.run AND r.project = a.project AND r.leader_scope = a.workstream
         WHERE a.session = NEW.session)
      BEGIN SELECT RAISE(ABORT, 'A coordinator that approved a workstream''s plan takes no other part in that workstream.'); END;
    CREATE TRIGGER team_arbitrations_part AFTER INSERT ON team_arbitrations BEGIN
      INSERT OR IGNORE INTO team_coordination_parts(project, workstream, session, at)
        SELECT r.project, r.leader_scope, NEW.session, NEW.asked_at FROM team_runs r WHERE r.id = NEW.run AND r.leader_scope <> '';
    END;
  `);
}
