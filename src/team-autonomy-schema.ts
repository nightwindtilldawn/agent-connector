import type { Db } from "./db.ts";

const ENGINE = `'{"kind":"engine","component":"team-autonomy"}'`;
const SYSTEM = `'{"kind":"system","component":"team-autonomy"}'`;
/** The designations the engine made for the run that just ended. */
const STANDBYS = "SELECT s.designation FROM team_autonomy_standbys s WHERE s.run = NEW.id";

/**
 * A run's autonomy policy (docs/team-autonomy.md): what the owner allowed the engine to do for the run without
 * asking, until a time the owner chose. Each change is a new revision, so every act names the exact words it was
 * allowed under. Storage holds what never changes whoever writes: a revision is only ever withdrawn, once, and the
 * record of what was done is only added to.
 */
export function teamAutonomySchema(db: Db) {
  db.exec(`
    CREATE TABLE team_autonomy (
      run TEXT NOT NULL, revision INTEGER NOT NULL CHECK (revision >= 1),
      written_at INTEGER NOT NULL, until INTEGER NOT NULL CHECK (until > written_at AND until - written_at <= 86400000),
      workers TEXT NOT NULL DEFAULT '[]' CHECK (json_type(workers) = 'array'),
      reviewers TEXT NOT NULL DEFAULT 'off' CHECK (reviewers IN ('off', 'any', 'prefer-cross-provider', 'require-cross-provider')),
      standby TEXT NOT NULL DEFAULT '[]' CHECK (json_type(standby) = 'array'),
      -- Whether the claim of a worker that is gone may be ended, so that another can be named for its task.
      end_claims INTEGER NOT NULL DEFAULT 0 CHECK (end_claims IN (0, 1)),
      grace_ms INTEGER NOT NULL CHECK (grace_ms BETWEEN 60000 AND 3600000),
      acts_max INTEGER NOT NULL CHECK (acts_max BETWEEN 1 AND 200),
      withdrawn_at INTEGER,
      PRIMARY KEY (run, revision)
    ) WITHOUT ROWID;
    CREATE TRIGGER team_autonomy_run BEFORE INSERT ON team_autonomy
      WHEN NOT EXISTS (SELECT 1 FROM team_runs WHERE id = NEW.run AND state <> 'ended')
        OR NEW.revision IS NOT (SELECT coalesce(max(revision), 0) + 1 FROM team_autonomy WHERE run = NEW.run)
      BEGIN SELECT RAISE(ABORT, 'A policy is the next revision for a run that has not ended.'); END;
    CREATE TRIGGER team_autonomy_fixed BEFORE UPDATE ON team_autonomy
      WHEN OLD.withdrawn_at IS NOT NULL OR NEW.withdrawn_at IS NULL OR NEW.run IS NOT OLD.run OR NEW.revision IS NOT OLD.revision
        OR NEW.written_at IS NOT OLD.written_at OR NEW.until IS NOT OLD.until
        OR NEW.workers IS NOT OLD.workers OR NEW.reviewers IS NOT OLD.reviewers
        OR NEW.standby IS NOT OLD.standby OR NEW.grace_ms IS NOT OLD.grace_ms OR NEW.acts_max IS NOT OLD.acts_max
        OR NEW.end_claims IS NOT OLD.end_claims
      BEGIN SELECT RAISE(ABORT, 'A policy revision is only withdrawn, once.'); END;
    CREATE TRIGGER team_autonomy_kept BEFORE DELETE ON team_autonomy
      BEGIN SELECT RAISE(ABORT, 'A policy revision is kept.'); END;
    -- A later revision takes the place of the one before it, in the statement that writes it.
    CREATE TRIGGER team_autonomy_next AFTER INSERT ON team_autonomy BEGIN
      UPDATE team_autonomy SET withdrawn_at = NEW.written_at WHERE run = NEW.run AND revision < NEW.revision AND withdrawn_at IS NULL;
    END;
    -- A worker delegation asked for longer than an hour is given for a policy's time (src/team-workers.ts), and says
    -- so here: however short the policy's remaining time made it. It ends with the policy, unless the revision that
    -- takes its place lasts as long as the delegation does.
    ALTER TABLE team_worker_grants ADD COLUMN for_policy INTEGER NOT NULL DEFAULT 0 CHECK (for_policy IN (0, 1));
    CREATE TRIGGER team_autonomy_window AFTER UPDATE OF withdrawn_at ON team_autonomy WHEN NEW.withdrawn_at IS NOT NULL BEGIN
      UPDATE team_worker_grants SET revoked = NEW.withdrawn_at
       WHERE run = NEW.run AND revoked IS NULL AND for_policy = 1
         AND NOT EXISTS (SELECT 1 FROM team_autonomy p WHERE p.run = NEW.run AND p.withdrawn_at IS NULL AND p.until >= team_worker_grants.expires);
    END;
    CREATE TABLE team_autonomy_acts (
      seq INTEGER PRIMARY KEY, run TEXT NOT NULL, revision INTEGER NOT NULL,
      -- Every act is the engine's own: no session's call is one, so there is no actor to record.
      kind TEXT NOT NULL CHECK (kind IN ('end-claim', 'replace-worker', 'offer-again', 'appoint-reviewer', 'replace-reviewer', 'failover')),
      task TEXT,
      -- What it changed: the names before and after.
      detail TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(detail)),
      -- One of the engine's fixed sentences, never an agent's text.
      reason TEXT NOT NULL CHECK (length(reason) BETWEEN 1 AND 400),
      at INTEGER NOT NULL,
      FOREIGN KEY (run, revision) REFERENCES team_autonomy(run, revision)
    );
    CREATE INDEX team_autonomy_acts_run ON team_autonomy_acts(run, seq);
    CREATE TRIGGER team_autonomy_acts_fixed BEFORE UPDATE ON team_autonomy_acts
      BEGIN SELECT RAISE(ABORT, 'What was done under a policy is only added to.'); END;
    CREATE TRIGGER team_autonomy_acts_kept BEFORE DELETE ON team_autonomy_acts
      BEGIN SELECT RAISE(ABORT, 'What was done under a policy is kept.'); END;
    -- An act is written only under the revision that stands, in its own time, for a run that goes on.
    CREATE TRIGGER team_autonomy_acts_live BEFORE INSERT ON team_autonomy_acts
      WHEN NOT EXISTS (
        SELECT 1 FROM team_autonomy p JOIN team_runs r ON r.id = p.run AND r.state = 'running'
         WHERE p.run = NEW.run AND p.revision = NEW.revision AND p.withdrawn_at IS NULL AND NEW.at >= p.written_at AND NEW.at < p.until
           AND (SELECT paused FROM team_pause WHERE id = 1) = 0
           AND (SELECT count(*) FROM team_autonomy_acts a WHERE a.run = NEW.run AND a.revision = NEW.revision) < p.acts_max)
      BEGIN SELECT RAISE(ABORT, 'No policy allows this now.'); END;
    -- A standby leads by a designation the engine made for one run, named here in the transaction that made it. Every
    -- check of what a designation reaches reads this (WorkClaims.covers, leadsProject): such a designation reaches
    -- that run's tasks and nothing else in the project.
    CREATE TABLE team_autonomy_standbys (
      designation TEXT PRIMARY KEY REFERENCES work_designations(id), run TEXT NOT NULL REFERENCES team_runs(id), made_at INTEGER NOT NULL
    ) WITHOUT ROWID;
    CREATE INDEX team_autonomy_standbys_run ON team_autonomy_standbys(run);
    CREATE TRIGGER team_autonomy_standbys_fixed BEFORE UPDATE ON team_autonomy_standbys
      BEGIN SELECT RAISE(ABORT, 'A standby''s designation is for the run it was made for.'); END;
    CREATE TRIGGER team_autonomy_standbys_kept BEFORE DELETE ON team_autonomy_standbys
      BEGIN SELECT RAISE(ABORT, 'A standby''s designation is for the run it was made for.'); END;
    -- It ends with that run, in the statement that ends the run, however that statement is made: what the owner
    -- allowed for a run leaves no role in the project behind. The owner can give the session a role of its own at any
    -- time, by their own hand. What was open under it ends first, as the engine's act and not the owner's: a request
    -- bound to one of its offers, its offers, and the reviews taken under it. The designations' own triggers, which
    -- record an owner's act, then find nothing left to end.
    CREATE TRIGGER team_autonomy_failover_ends AFTER UPDATE OF state ON team_runs WHEN NEW.state = 'ended' AND OLD.state <> 'ended' BEGIN
      INSERT INTO work_events(at, action, outcome, reason, actor, task, revision, card, offer)
        SELECT max(NEW.ended_at, o.created_at), 'claim-request-close', 'stale', 'offer-ended', ${ENGINE}, r.task, r.revision, r.id, o.id
          FROM work_claim_requests r JOIN work_offers o ON o.id = r.offer
         WHERE r.state = 'pending' AND o.state = 'pending' AND o.designation IN (${STANDBYS});
      INSERT INTO audit_log(at, actor, action, subject, outcome, reason)
        SELECT max(NEW.ended_at, o.created_at), ${SYSTEM}, 'work-claim-request-close', r.task, 'stale', 'offer-ended'
          FROM work_claim_requests r JOIN work_offers o ON o.id = r.offer
         WHERE r.state = 'pending' AND o.state = 'pending' AND o.designation IN (${STANDBYS});
      UPDATE work_claim_requests SET state = 'stale', reason = 'offer-ended',
          decided_at = (SELECT max(NEW.ended_at, o.created_at) FROM work_offers o WHERE o.id = work_claim_requests.offer)
        WHERE state = 'pending' AND offer IN (SELECT o.id FROM work_offers o WHERE o.state = 'pending' AND o.designation IN (${STANDBYS}));
      INSERT INTO work_events(at, action, outcome, reason, actor, task, revision, offer, designation)
        SELECT max(NEW.ended_at, o.created_at), 'offer-end', 'ended', 'run-ended', ${ENGINE}, o.task, o.revision, o.id, o.designation
          FROM work_offers o WHERE o.state IN ('held', 'pending') AND o.designation IN (${STANDBYS});
      INSERT INTO audit_log(at, actor, action, subject, outcome, reason)
        SELECT max(NEW.ended_at, o.created_at), ${SYSTEM}, 'work-offer-end', o.task, 'ended', 'run-ended'
          FROM work_offers o WHERE o.state IN ('held', 'pending') AND o.designation IN (${STANDBYS});
      UPDATE work_offers SET state = 'ended', reason = 'run-ended', ended_at = max(NEW.ended_at, created_at)
        WHERE state IN ('held', 'pending') AND designation IN (${STANDBYS});
      INSERT INTO work_events(at, action, outcome, reason, actor, task, revision, proposal, review, designation)
        SELECT max(NEW.ended_at, r.taken_at), 'review-end', 'ended', 'run-ended', ${ENGINE}, r.task, r.revision, r.proposal, r.id, r.designation
          FROM work_reviews r WHERE r.state = 'active' AND r.designation IN (${STANDBYS});
      INSERT INTO audit_log(at, actor, action, subject, outcome, reason)
        SELECT max(NEW.ended_at, r.taken_at), ${SYSTEM}, 'work-review-end', r.task, 'ended', 'run-ended'
          FROM work_reviews r WHERE r.state = 'active' AND r.designation IN (${STANDBYS});
      UPDATE work_reviews SET state = 'ended', reason = 'run-ended', ended_at = max(NEW.ended_at, taken_at)
        WHERE state = 'active' AND designation IN (${STANDBYS});
      INSERT INTO work_events(at, action, outcome, reason, actor, designation)
        SELECT max(NEW.ended_at, d.created_at), 'designation-end', 'ended', 'run-ended', ${ENGINE}, d.id
          FROM work_designations d WHERE d.state = 'live' AND d.id IN (${STANDBYS});
      INSERT INTO audit_log(at, actor, action, subject, outcome, reason)
        SELECT max(NEW.ended_at, d.created_at), ${SYSTEM}, 'work-designation-end', d.id, 'ended', 'run-ended'
          FROM work_designations d WHERE d.state = 'live' AND d.id IN (${STANDBYS});
      UPDATE work_designations SET state = 'ended', reason = 'removed', ended_at = max(NEW.ended_at, created_at)
       WHERE state = 'live' AND id IN (${STANDBYS});
    END;

    -- Where the ledger's events stood when a run ended. What was confirmed after that is nothing the run did
    -- (WorkClaims.doneBy): told by the order of events, so also in the same millisecond, and also where the clock
    -- went back. A run that had ended before this version is given where the events stand now.
    CREATE TABLE team_run_ends (run TEXT PRIMARY KEY, events INTEGER NOT NULL CHECK (events >= 0)) WITHOUT ROWID;
    INSERT INTO team_run_ends(run, events) SELECT id, (SELECT coalesce(max(seq), 0) FROM work_events) FROM team_runs WHERE state = 'ended';
    CREATE TRIGGER team_run_ends_once AFTER UPDATE OF state ON team_runs WHEN NEW.state = 'ended' AND OLD.state <> 'ended'
      BEGIN INSERT OR IGNORE INTO team_run_ends(run, events) VALUES (NEW.id, (SELECT coalesce(max(seq), 0) FROM work_events)); END;
    CREATE TRIGGER team_run_ends_fixed BEFORE UPDATE ON team_run_ends BEGIN SELECT RAISE(ABORT, 'Where a run ended is not changed.'); END;

    -- The agents whose sessions only the desktop app shows, written down when one registers. What an agent was
    -- stays known once it is released and once the engine has started again, whatever record names its sessions
    -- (agentsLeftBehind, src/team-runs.ts). The last table this version makes: a ledger without it is a draft's.
    CREATE TABLE desktop_only_agents (agent TEXT PRIMARY KEY) WITHOUT ROWID;
  `);
}

/**
 * Who may take over a run whose leader is gone (docs/team-autonomy.md, "Succession"): only the sessions the owner
 * listed, as before and by default, or also a session that knows the run's work. A column of the policy, as fixed as
 * the rest of a revision: an earlier revision says `listed`, which is what every policy allowed before this.
 *
 * And whether a workstream's run may be handed on at all (`scoped_handoff`). A policy written before this version has
 * none, so its standby list goes on allowing nothing for a workstream's run, as it did: such a handoff ends the
 * scoped designation of the leader it replaces, which the owner has to have said in so many words. Where it is
 * there it names the role the successor is given, the actions that role had when the owner decided, and whether the
 * handoff may end the offers and undecided reviews that are open under the leader it replaces.
 */
export function teamSuccessionSchema(db: Db) {
  db.exec(`
    ALTER TABLE team_autonomy ADD COLUMN succession TEXT NOT NULL DEFAULT 'listed' CHECK (succession IN ('listed', 'familiar'));
    ALTER TABLE team_autonomy ADD COLUMN scoped_handoff TEXT CHECK (scoped_handoff IS NULL OR CASE WHEN json_valid(scoped_handoff)
      THEN coalesce(json_type(scoped_handoff, '$.role') = 'text' AND json_type(scoped_handoff, '$.actions') = 'array'
        AND json_type(scoped_handoff, '$.endOpen') IN ('true', 'false'), 0)
      ELSE 0 END);
    DROP TRIGGER team_autonomy_fixed;
    CREATE TRIGGER team_autonomy_fixed BEFORE UPDATE ON team_autonomy
      WHEN OLD.withdrawn_at IS NOT NULL OR NEW.withdrawn_at IS NULL OR NEW.run IS NOT OLD.run OR NEW.revision IS NOT OLD.revision
        OR NEW.written_at IS NOT OLD.written_at OR NEW.until IS NOT OLD.until
        OR NEW.workers IS NOT OLD.workers OR NEW.reviewers IS NOT OLD.reviewers
        OR NEW.standby IS NOT OLD.standby OR NEW.grace_ms IS NOT OLD.grace_ms OR NEW.acts_max IS NOT OLD.acts_max
        OR NEW.end_claims IS NOT OLD.end_claims OR NEW.review_rounds IS NOT OLD.review_rounds
        OR NEW.succession IS NOT OLD.succession OR NEW.scoped_handoff IS NOT OLD.scoped_handoff
      BEGIN SELECT RAISE(ABORT, 'A policy revision is only withdrawn, once.'); END;
  `);
}

/**
 * Whether a run's leader may bring a task that is already under way into its run (docs/team-adoption.md, "By the
 * run's leader"; ADR 0011, decision 11). A column of the policy, off in every revision written before this and in
 * every one that doesn't say it.
 *
 * What a leader adopted, and what the engine left where it was for the owner, are rows of the run's own history, as
 * the owner's adoption is: `adopt-task` and `adopt-left`, the engine's by actor, with the policy revision, the
 * leader's session and the id of its request in the detail. Storage holds what never changes whoever writes: such a
 * row is written only under a revision that says the term and stands (what TeamAutonomy.standing reads, and what
 * team_autonomy_acts_live holds an act of the engine to); a request's id is used once in a run; and a task is left to
 * the owner once in a run.
 */
export function teamAdoptionSchema(db: Db) {
  db.exec(`
    ALTER TABLE team_autonomy ADD COLUMN adopts INTEGER NOT NULL DEFAULT 0 CHECK (adopts IN (0, 1));
    DROP TRIGGER team_autonomy_fixed;
    CREATE TRIGGER team_autonomy_fixed BEFORE UPDATE ON team_autonomy
      WHEN OLD.withdrawn_at IS NOT NULL OR NEW.withdrawn_at IS NULL OR NEW.run IS NOT OLD.run OR NEW.revision IS NOT OLD.revision
        OR NEW.written_at IS NOT OLD.written_at OR NEW.until IS NOT OLD.until
        OR NEW.workers IS NOT OLD.workers OR NEW.reviewers IS NOT OLD.reviewers
        OR NEW.standby IS NOT OLD.standby OR NEW.grace_ms IS NOT OLD.grace_ms OR NEW.acts_max IS NOT OLD.acts_max
        OR NEW.end_claims IS NOT OLD.end_claims OR NEW.review_rounds IS NOT OLD.review_rounds
        OR NEW.succession IS NOT OLD.succession OR NEW.scoped_handoff IS NOT OLD.scoped_handoff
        OR NEW.coordinator_wakes IS NOT OLD.coordinator_wakes
        OR NEW.adopts IS NOT OLD.adopts
      BEGIN SELECT RAISE(ABORT, 'A policy revision is only withdrawn, once.'); END;
    CREATE UNIQUE INDEX team_run_events_adoption ON team_run_events(run, json_extract(detail, '$.request'))
      WHERE actor = 'engine' AND action IN ('adopt-task', 'adopt-left');
    CREATE UNIQUE INDEX team_run_events_left ON team_run_events(run, json_extract(detail, '$.task'))
      WHERE actor = 'engine' AND action = 'adopt-left';
    CREATE TRIGGER team_run_events_adoption_live BEFORE INSERT ON team_run_events
      WHEN NEW.actor = 'engine' AND NEW.action IN ('adopt-task', 'adopt-left') AND NOT EXISTS (
        SELECT 1 FROM team_autonomy p JOIN team_runs r ON r.id = p.run AND r.state = 'running'
         WHERE p.run = NEW.run AND p.revision = json_extract(NEW.detail, '$.policy') AND p.adopts = 1
           AND p.revision = (SELECT max(revision) FROM team_autonomy q WHERE q.run = p.run)
           AND p.withdrawn_at IS NULL AND NEW.at >= p.written_at AND NEW.at < p.until
           AND (SELECT paused FROM team_pause WHERE id = 1) = 0
           AND (SELECT count(*) FROM team_autonomy_acts a WHERE a.run = p.run AND a.revision = p.revision) < p.acts_max)
      BEGIN SELECT RAISE(ABORT, 'No policy lets this run''s leader adopt a task now.'); END;
  `);
}
