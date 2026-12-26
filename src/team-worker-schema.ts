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

/** A missing acknowledgement may still be an in-flight start. Never count an idle blank native session as a turn. */
export function openingWorkers(db: Db, except = "") {
  const row = db
    .prepare(`SELECT count(*) n FROM team_worker_requests WHERE id<>? AND action='create'
    AND (state='opening' OR (state='quarantined' AND session IS NULL))`)
    .get(except) as { n: number };
  return Number(row.n);
}
