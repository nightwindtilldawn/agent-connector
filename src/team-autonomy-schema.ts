import type { Db } from "./db.ts";

/**
 * A run's autonomy policy (docs/team-autonomy.md): what the owner allowed the run's leader and the engine to do without
 * asking, until a time the owner chose. Each change is a new revision, so every act names the exact words it was
 * allowed under. Storage holds what never changes whoever writes: a revision is only ever withdrawn, once, and the
 * record of what was done is only added to.
 */
export function teamAutonomySchema(db: Db) {
  db.exec(`
    CREATE TABLE team_autonomy (
      run TEXT NOT NULL, revision INTEGER NOT NULL CHECK (revision >= 1),
      written_at INTEGER NOT NULL, until INTEGER NOT NULL CHECK (until > written_at AND until - written_at <= 86400000),
      turn_ceiling INTEGER CHECK (turn_ceiling IS NULL OR turn_ceiling BETWEEN 1 AND 1000),
      turn_step INTEGER CHECK (turn_step IS NULL OR turn_step BETWEEN 1 AND 1000),
      workers TEXT NOT NULL DEFAULT '[]' CHECK (json_type(workers) = 'array'),
      reviewers TEXT NOT NULL DEFAULT 'off' CHECK (reviewers IN ('off', 'any', 'prefer-cross-provider', 'require-cross-provider')),
      standby TEXT NOT NULL DEFAULT '[]' CHECK (json_type(standby) = 'array'),
      -- Whether the claim of a worker that is gone may be ended, so that another can be named for its task.
      end_claims INTEGER NOT NULL DEFAULT 0 CHECK (end_claims IN (0, 1)),
      grace_ms INTEGER NOT NULL CHECK (grace_ms BETWEEN 60000 AND 3600000),
      acts_max INTEGER NOT NULL CHECK (acts_max BETWEEN 1 AND 200),
      withdrawn_at INTEGER,
      CHECK ((turn_ceiling IS NULL) = (turn_step IS NULL)),
      PRIMARY KEY (run, revision)
    ) WITHOUT ROWID;
    CREATE TRIGGER team_autonomy_run BEFORE INSERT ON team_autonomy
      WHEN NOT EXISTS (SELECT 1 FROM team_runs WHERE id = NEW.run AND state <> 'ended')
        OR NEW.revision IS NOT (SELECT coalesce(max(revision), 0) + 1 FROM team_autonomy WHERE run = NEW.run)
      BEGIN SELECT RAISE(ABORT, 'A policy is the next revision for a run that has not ended.'); END;
    CREATE TRIGGER team_autonomy_fixed BEFORE UPDATE ON team_autonomy
      WHEN OLD.withdrawn_at IS NOT NULL OR NEW.withdrawn_at IS NULL OR NEW.run IS NOT OLD.run OR NEW.revision IS NOT OLD.revision
        OR NEW.written_at IS NOT OLD.written_at OR NEW.until IS NOT OLD.until OR NEW.turn_ceiling IS NOT OLD.turn_ceiling
        OR NEW.turn_step IS NOT OLD.turn_step OR NEW.workers IS NOT OLD.workers OR NEW.reviewers IS NOT OLD.reviewers
        OR NEW.standby IS NOT OLD.standby OR NEW.grace_ms IS NOT OLD.grace_ms OR NEW.acts_max IS NOT OLD.acts_max
        OR NEW.end_claims IS NOT OLD.end_claims
      BEGIN SELECT RAISE(ABORT, 'A policy revision is only withdrawn, once.'); END;
    CREATE TRIGGER team_autonomy_kept BEFORE DELETE ON team_autonomy
      BEGIN SELECT RAISE(ABORT, 'A policy revision is kept.'); END;
    -- A later revision takes the place of the one before it, in the statement that writes it.
    CREATE TRIGGER team_autonomy_next AFTER INSERT ON team_autonomy BEGIN
      UPDATE team_autonomy SET withdrawn_at = NEW.written_at WHERE run = NEW.run AND revision < NEW.revision AND withdrawn_at IS NULL;
    END;
    -- A worker delegation longer than an hour is given for a policy's time (src/team-workers.ts). It ends with the
    -- policy, unless the revision that takes its place lasts as long as the delegation does.
    CREATE TRIGGER team_autonomy_window AFTER UPDATE OF withdrawn_at ON team_autonomy WHEN NEW.withdrawn_at IS NOT NULL BEGIN
      UPDATE team_worker_grants SET revoked = NEW.withdrawn_at
       WHERE run = NEW.run AND revoked IS NULL AND expires - created > 3600000
         AND NOT EXISTS (SELECT 1 FROM team_autonomy p WHERE p.run = NEW.run AND p.withdrawn_at IS NULL AND p.until >= team_worker_grants.expires);
    END;
    CREATE TABLE team_autonomy_acts (
      seq INTEGER PRIMARY KEY, run TEXT NOT NULL, revision INTEGER NOT NULL,
      kind TEXT NOT NULL CHECK (kind IN ('raise-limit', 'end-claim', 'replace-worker', 'appoint-reviewer', 'replace-reviewer', 'failover')),
      -- 'engine', or the session whose own call it was.
      actor TEXT NOT NULL CHECK (length(actor) BETWEEN 1 AND 200),
      task TEXT,
      -- What it changed: the names before and after, or the limits.
      detail TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(detail)),
      reason TEXT NOT NULL CHECK (length(reason) BETWEEN 1 AND 400),
      at INTEGER NOT NULL,
      -- The id a session's own call named for it: the same call again is answered from this record, and changes nothing.
      request TEXT CHECK (request IS NULL OR length(request) BETWEEN 1 AND 128),
      FOREIGN KEY (run, revision) REFERENCES team_autonomy(run, revision)
    );
    CREATE INDEX team_autonomy_acts_run ON team_autonomy_acts(run, seq);
    CREATE UNIQUE INDEX team_autonomy_acts_request ON team_autonomy_acts(run, actor, request) WHERE request IS NOT NULL;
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
    -- A standby leads by a designation the engine made for one run (a 'failover' act names it). It ends with that run,
    -- in the statement that ends the run, however that statement is made: what the owner allowed for a run leaves no
    -- role in the project behind. The owner can give the session a role of its own at any time, by their own hand.
    -- Its open offers and undecided reviews end with it, by the designations' own triggers.
    CREATE TRIGGER team_autonomy_failover_ends AFTER UPDATE OF state ON team_runs WHEN NEW.state = 'ended' AND OLD.state <> 'ended' BEGIN
      INSERT INTO work_events(at, action, outcome, reason, actor, designation)
        SELECT max(NEW.ended_at, d.created_at), 'designation-end', 'ended', 'run-ended', '{"kind":"engine","component":"team-autonomy"}', d.id
          FROM work_designations d WHERE d.state = 'live' AND d.id IN
            (SELECT json_extract(a.detail, '$.toDesignation') FROM team_autonomy_acts a WHERE a.run = NEW.id AND a.kind = 'failover');
      INSERT INTO audit_log(at, actor, action, subject, outcome, reason)
        SELECT max(NEW.ended_at, d.created_at), '{"kind":"system","component":"team-autonomy"}', 'work-designation-end', d.id, 'ended', 'run-ended'
          FROM work_designations d WHERE d.state = 'live' AND d.id IN
            (SELECT json_extract(a.detail, '$.toDesignation') FROM team_autonomy_acts a WHERE a.run = NEW.id AND a.kind = 'failover');
      UPDATE work_designations SET state = 'ended', reason = 'removed', ended_at = max(NEW.ended_at, created_at)
       WHERE state = 'live' AND id IN
         (SELECT json_extract(a.detail, '$.toDesignation') FROM team_autonomy_acts a WHERE a.run = NEW.id AND a.kind = 'failover');
    END;
  `);
}
