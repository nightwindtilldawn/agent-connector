import type { Db } from "./db.ts";

/** No standing authority. Reviewed client bindings live only in the engine that displayed them. */
export function teamWorkerSchema(db: Db) {
  db.exec(`
    CREATE TABLE team_worker_grants(
      id TEXT PRIMARY KEY, run TEXT NOT NULL, task TEXT NOT NULL, revision INTEGER NOT NULL, leader TEXT NOT NULL,
      binding TEXT NOT NULL, replacement TEXT, released INTEGER, reuse TEXT NOT NULL, choices TEXT NOT NULL,
      simultaneous INTEGER NOT NULL CHECK(simultaneous BETWEEN 1 AND 4),
      total INTEGER NOT NULL CHECK(total BETWEEN simultaneous AND 12),
      created INTEGER NOT NULL, expires INTEGER NOT NULL CHECK(expires>created), revoked INTEGER
    );
    CREATE UNIQUE INDEX team_worker_grant ON team_worker_grants(task) WHERE revoked IS NULL;
    CREATE TABLE team_worker_requests(
      id TEXT PRIMARY KEY, caller TEXT NOT NULL, request TEXT NOT NULL, transport TEXT NOT NULL, payload TEXT NOT NULL,
      run TEXT NOT NULL, task TEXT NOT NULL, revision INTEGER NOT NULL, leader TEXT NOT NULL, permission TEXT,
      action TEXT NOT NULL CHECK(action IN ('create','assign','retire','cancel','help','request-review')),
      state TEXT NOT NULL CHECK(state IN ('requested','reserved','opening','waiting','assigned','refused','quarantined','cancelled','released')),
      session TEXT, offer TEXT, created INTEGER NOT NULL, updated INTEGER NOT NULL,
      UNIQUE(caller, request), UNIQUE(caller, transport)
    );
    CREATE INDEX team_worker_offer ON team_worker_requests(offer) WHERE offer IS NOT NULL;
    CREATE TRIGGER team_worker_drained BEFORE UPDATE OF mode ON team_execution
      WHEN NEW.mode='single' AND EXISTS (
        SELECT 1 FROM team_worker_requests w JOIN team_runs r ON r.id=w.run
        WHERE r.project=NEW.project AND w.action='create' AND w.state IN ('reserved','opening','waiting','assigned','quarantined'))
      BEGIN SELECT RAISE(ABORT,'Team worker still held.'); END;
    CREATE INDEX team_worker_run ON team_worker_requests(run,updated);
    CREATE INDEX team_worker_scope ON team_worker_requests(task,action);
    CREATE UNIQUE INDEX team_worker_session ON team_worker_requests(session) WHERE action='create' AND session IS NOT NULL;
    CREATE TABLE team_worker_history(seq INTEGER PRIMARY KEY, request TEXT NOT NULL, state TEXT NOT NULL, at INTEGER NOT NULL);
    CREATE TRIGGER team_worker_begin AFTER INSERT ON team_worker_requests BEGIN
      INSERT INTO team_worker_history(request,state,at) VALUES(NEW.id,NEW.state,NEW.created);
    END;
    CREATE TRIGGER team_worker_transition AFTER UPDATE OF state ON team_worker_requests WHEN OLD.state<>NEW.state BEGIN
      INSERT INTO team_worker_history(request,state,at) VALUES(NEW.id,NEW.state,NEW.updated);
    END;
    CREATE TRIGGER team_worker_leader AFTER UPDATE OF leader,state ON team_runs WHEN OLD.leader IS NOT NEW.leader OR NEW.state='ended' BEGIN
      UPDATE team_worker_grants SET revoked=unixepoch()*1000 WHERE run=NEW.id AND revoked IS NULL;
    END;
    CREATE TRIGGER team_worker_role AFTER UPDATE OF agent,reviewer ON team_run_tasks WHEN OLD.agent IS NOT NEW.agent OR OLD.reviewer IS NOT NEW.reviewer BEGIN
      UPDATE team_worker_grants SET revoked=unixepoch()*1000 WHERE task=NEW.task AND revoked IS NULL AND NOT (released IS NOT NULL AND OLD.agent IS replacement AND NEW.agent IS NULL AND OLD.reviewer IS NEW.reviewer);
    END;
    CREATE TRIGGER team_worker_scope AFTER UPDATE ON work_task_scopes WHEN NEW.suspended=1 OR OLD.version IS NOT NEW.version BEGIN
      UPDATE team_worker_grants SET revoked=unixepoch()*1000 WHERE task=NEW.task AND revoked IS NULL;
    END;
    CREATE TRIGGER team_worker_revision AFTER UPDATE OF revision ON work_tasks WHEN OLD.revision IS NOT NEW.revision BEGIN
      UPDATE team_worker_grants SET revoked=unixepoch()*1000 WHERE task=NEW.id AND revoked IS NULL;
    END;
    CREATE TRIGGER team_worker_offers AFTER UPDATE OF offers ON work_project_settings WHEN NEW.offers<>'designated' BEGIN
      UPDATE team_worker_grants SET revoked=unixepoch()*1000 WHERE run IN (SELECT id FROM team_runs WHERE project=NEW.project) AND revoked IS NULL;
    END;
    CREATE TRIGGER team_worker_revoked AFTER UPDATE OF revoked ON team_worker_grants WHEN NEW.revoked IS NOT NULL BEGIN
      -- A reservation has not contacted a client yet. Opening may already have crossed that boundary.
      UPDATE team_worker_requests SET state='cancelled',updated=NEW.revoked WHERE permission=NEW.id AND state='reserved';
      UPDATE team_worker_requests SET state='quarantined',updated=NEW.revoked
        WHERE permission=NEW.id AND action='create' AND state IN ('opening','waiting');
    END;
  `);
}

/** The action a run's history records a created worker's model under: what was approved, what its records name, and whether they are the same. */
export const WORKER_MODEL = "worker-model";

/**
 * Worker creation through a restart (docs/team-workers.md, "After a restart"). A grant keeps, for each choice, what
 * the owner reviewed it against, so that an engine that starts again can compare before anything is created under it
 * again. That is no standing authority: a grant is still the owner's, ends when it did before, and a choice that
 * reads differently is withheld. And storage refuses to open a creation on a choice the run's own history says ran
 * another model than the one approved, whatever statement asks for it.
 *
 * A grant that is there when a ledger is upgraded was given by a version in which every start of the engine ended every
 * grant, and the upgrade is such a start. So it ends here, whatever it was for: also one for sessions the owner
 * listed, which names no choice and would otherwise read like a grant of this version that has nothing to compare.
 * The ledger's own rule for a revoked grant does the rest (what never reached a client is cancelled, a start that may
 * have is held).
 */
export function teamWorkerRecoverySchema(db: Db) {
  db.exec(`
    UPDATE team_worker_grants SET revoked = max(created, unixepoch() * 1000) WHERE revoked IS NULL;
    ALTER TABLE team_worker_grants ADD COLUMN pins TEXT NOT NULL DEFAULT '[]' CHECK (json_type(pins) = 'array');
    CREATE TRIGGER team_worker_model_held BEFORE UPDATE OF state ON team_worker_requests
      WHEN NEW.state = 'opening' AND OLD.state IS NOT 'opening' AND NEW.action = 'create' AND EXISTS (
        SELECT 1 FROM team_run_events e
         WHERE e.run = NEW.run AND e.action = '${WORKER_MODEL}' AND json_extract(e.detail, '$.same') = 0
           AND json_extract(e.detail, '$.provider') IS json_extract(NEW.payload, '$.provider')
           AND json_extract(e.detail, '$.model') IS json_extract(NEW.payload, '$.model'))
      BEGIN SELECT RAISE(ABORT, 'That choice ran another model than the one approved.'); END;
  `);
}

/**
 * A delegation the owner let go on with the leader the run's own policy names (docs/team-workers.md, "When the leader
 * changes"). `continues` is that word of the owner's, written with the grant and never changed. Any change of leader
 * still ends every grant of the run, in the statement that changes it, except one marked for that very change:
 * `passing` holds the revision of the policy the engine hands the run on under, and is set and taken back inside that
 * one transaction (TeamAutonomy.failover). So whatever else changes a leader, the owner, a coordinator or a role that
 * ends, finds nothing marked and ends the grant as before. Storage lets only a ticked grant be marked, under the
 * revision that stands, while the run is still led by the grant's leader. And it changes whose a grant is only where
 * the engine's act under that revision names both, with everything else of the grant as the owner wrote it.
 */
export function teamWorkerPassingSchema(db: Db) {
  const fixed = ["id", "run", "task", "revision", "replacement", "reuse", "choices", "pins", "simultaneous", "total", "created", "expires", "for_policy"];
  db.exec(`
    ALTER TABLE team_worker_grants ADD COLUMN continues INTEGER NOT NULL DEFAULT 0 CHECK (continues IN (0, 1));
    ALTER TABLE team_worker_grants ADD COLUMN passing INTEGER;
    DROP TRIGGER team_worker_leader;
    CREATE TRIGGER team_worker_leader AFTER UPDATE OF leader, state ON team_runs WHEN OLD.leader IS NOT NEW.leader OR NEW.state = 'ended' BEGIN
      UPDATE team_worker_grants SET revoked = unixepoch() * 1000, passing = NULL
        WHERE run = NEW.id AND revoked IS NULL AND (passing IS NULL OR NEW.state = 'ended');
    END;
    CREATE TRIGGER team_worker_passing_new BEFORE INSERT ON team_worker_grants WHEN NEW.passing IS NOT NULL
      BEGIN SELECT RAISE(ABORT, 'A delegation is handed on only by the engine.'); END;
    CREATE TRIGGER team_worker_continues_fixed BEFORE UPDATE OF continues ON team_worker_grants WHEN NEW.continues IS NOT OLD.continues
      BEGIN SELECT RAISE(ABORT, 'Whether a delegation goes on is said when it is given.'); END;
    CREATE TRIGGER team_worker_passing_held BEFORE UPDATE OF passing ON team_worker_grants
      WHEN NEW.passing IS NOT NULL AND NEW.passing IS NOT OLD.passing AND NOT (
        OLD.continues = 1 AND OLD.revoked IS NULL AND NEW.revoked IS NULL
        AND EXISTS (SELECT 1 FROM team_runs r JOIN team_autonomy p ON p.run = r.id AND p.revision = NEW.passing AND p.withdrawn_at IS NULL
                     WHERE r.id = OLD.run AND r.state = 'running' AND r.leader IS OLD.leader))
      BEGIN SELECT RAISE(ABORT, 'A delegation is handed on only where the owner allowed it.'); END;
    CREATE TRIGGER team_worker_passed BEFORE UPDATE OF leader, binding ON team_worker_grants
      WHEN (NEW.leader IS NOT OLD.leader OR NEW.binding IS NOT OLD.binding) AND NOT (
        OLD.passing IS NOT NULL AND NEW.passing IS NULL AND OLD.revoked IS NULL AND NEW.revoked IS NULL
        AND ${fixed.map((c) => `NEW.${c} IS OLD.${c}`).join(" AND ")}
        AND EXISTS (SELECT 1 FROM team_autonomy_acts a JOIN team_runs r ON r.id = a.run AND r.leader IS NEW.leader
                     WHERE a.run = OLD.run AND a.revision = OLD.passing AND a.kind = 'failover'
                       AND json_extract(a.detail, '$.fromDesignation') IS OLD.leader AND json_extract(a.detail, '$.toDesignation') IS NEW.leader))
      BEGIN SELECT RAISE(ABORT, 'A delegation is handed on only with the act that names its next leader.'); END;
  `);
}

/** A missing acknowledgement may still be an in-flight start. Never count an idle blank native session as a turn. */
export function openingWorkers(db: Db, except = "") {
  const row = db
    .prepare(`SELECT count(*) n FROM team_worker_requests WHERE id<>? AND action='create'
    AND (state='opening' OR (state='quarantined' AND session IS NULL))`)
    .get(except) as { n: number };
  return Number(row.n);
}
