// Team's opt-in execution boundary (ADR 0009). The live relationships already have
// authoritative records. A session generation tracks when their UNION changes, including
// a departure and return to the same run. It never grants a role or permission.
import type { Db } from "./db.ts";

export function teamExecutionSchema(db: Db) {
  db.exec(`
    CREATE TABLE team_execution (
      project TEXT PRIMARY KEY, mode TEXT NOT NULL CHECK(mode IN ('single','workstreams')),
      revision INTEGER NOT NULL CHECK(revision > 0)
    ) WITHOUT ROWID;
    CREATE TABLE team_target_events (
      seq INTEGER PRIMARY KEY, project TEXT NOT NULL, scope TEXT, cause TEXT NOT NULL
    );
    CREATE TRIGGER team_target_preserved BEFORE DELETE ON team_target_events
      BEGIN SELECT RAISE(ABORT,'Keep the target generations.'); END;
    CREATE INDEX team_target_scope ON team_target_events(project,scope,seq);
    CREATE TRIGGER team_execution_new AFTER INSERT ON team_execution BEGIN
      INSERT INTO team_target_events(project,scope,cause) VALUES(NEW.project,NULL,NEW.mode);
    END;
    CREATE TRIGGER team_execution_changed AFTER UPDATE OF mode ON team_execution BEGIN
      INSERT INTO team_target_events(project,scope,cause) VALUES(NEW.project,NULL,NEW.mode);
    END;
    CREATE TRIGGER team_execution_kept BEFORE DELETE ON team_execution
      BEGIN SELECT RAISE(ABORT,'Keep the execution mode and revision.'); END;
    CREATE TRIGGER team_execution_fixed BEFORE UPDATE ON team_execution
      WHEN NEW.project IS NOT OLD.project OR NEW.revision <> OLD.revision + 1
      BEGIN SELECT RAISE(ABORT,'Invalid execution revision.'); END;

    CREATE VIEW team_parallel AS SELECT project FROM team_execution WHERE mode='workstreams';
    CREATE TABLE team_membership (
      session TEXT PRIMARY KEY, run TEXT, previous TEXT, epoch INTEGER NOT NULL
    ) WITHOUT ROWID;
    -- An inactive designation also becomes stale if the session leaves and returns
    -- through a different run. Advance only the affected designations' targets.
    CREATE TRIGGER team_target_join AFTER INSERT ON team_membership BEGIN
      INSERT INTO team_target_events(project,scope,cause)
        SELECT d.project,d.scope,'joined' FROM work_designations d JOIN team_parallel p ON p.project=d.project
        WHERE d.session=NEW.session AND d.state='live';
    END;
    CREATE TRIGGER team_target_transfer AFTER UPDATE OF epoch ON team_membership BEGIN
      INSERT INTO team_target_events(project,scope,cause)
        SELECT d.project,d.scope,'participation' FROM work_designations d JOIN team_parallel p ON p.project=d.project
        WHERE d.session=NEW.session AND d.state='live';
    END;
    CREATE INDEX team_membership_run ON team_membership(run) WHERE run IS NOT NULL;
    CREATE VIEW team_participants AS
      WITH current AS (
        SELECT t.run,t.task,t.agent,t.reviewer FROM team_run_tasks t
          JOIN team_ruled_tasks g ON g.task=t.task AND g.run=t.run
      )
      SELECT r.id AS run,d.session FROM team_runs r JOIN work_designations d ON d.id=r.leader
        WHERE r.state <> 'ended'
      UNION SELECT run,agent FROM current WHERE agent IS NOT NULL
      UNION SELECT run,reviewer FROM current WHERE reviewer IS NOT NULL
      UNION SELECT t.run,c.session FROM current t JOIN work_claims c ON c.task=t.task WHERE c.state='active'
      UNION SELECT t.run,o.session FROM current t JOIN work_offers o ON o.task=t.task WHERE o.state='pending'
      UNION SELECT t.run,v.session FROM current t JOIN work_reviews v ON v.task=t.task WHERE v.state='active';

    CREATE TABLE team_prompt_handoffs (
      id TEXT PRIMARY KEY, project TEXT NOT NULL, session TEXT NOT NULL, run TEXT, scope TEXT, sent_at INTEGER NOT NULL,
      uncertain INTEGER NOT NULL DEFAULT 0, started INTEGER NOT NULL DEFAULT 0, folder TEXT, frozen INTEGER NOT NULL DEFAULT 0
    ) WITHOUT ROWID;
    CREATE INDEX team_prompt_handoffs_session ON team_prompt_handoffs(session);
    -- A reply channel can acknowledge a reserved send after Team was disabled
    -- or the originating blocker closed. Keep its opaque ID, without words or
    -- authority, separately from those frozen records until the hold is cleared.
    CREATE TABLE owner_reply_receipts (
      ref TEXT PRIMARY KEY REFERENCES team_prompt_handoffs(id) ON DELETE CASCADE,
      receipt TEXT NOT NULL
    ) WITHOUT ROWID;
    -- An owner may turn Team off with a native call still in flight. Freeze its
    -- Team records until the project is on again, including during recovery.
    CREATE VIEW team_active_handoffs AS SELECT h.*, c.receipt FROM team_prompt_handoffs h
      LEFT JOIN owner_reply_receipts c ON c.ref=h.id
      WHERE h.project='' OR EXISTS(SELECT 1 FROM work_project_settings s WHERE s.project=h.project AND s.team<>'off' AND s.mode<>'off');
    -- An old single-run blocker stops following the owner's reply when
    -- its run ends. Preserve an outstanding dispatch for manual reconciliation
    -- at that boundary. A late callback cannot change the closed record.
    CREATE TRIGGER team_close_reply AFTER UPDATE OF state ON team_runs
      WHEN NEW.state='ended' AND OLD.state<>'ended' AND NEW.project NOT IN (SELECT project FROM team_parallel)
      BEGIN
        UPDATE team_prompt_handoffs SET uncertain=1,frozen=1
          WHERE project=NEW.project AND started=0 AND id IN (
            SELECT f.ref FROM team_blockers_facts f JOIN team_blockers b ON b.id=f.blocker
              WHERE f.kind='answer' AND f.how='o' AND f.state='sent' AND b.run=NEW.id);
      END;
    -- The journal's observation ends queueing but a turn may not have reached the log.
    -- Protect the session and its checkout until the client affirms it is idle.
    CREATE TRIGGER team_prompt_observed AFTER UPDATE OF state ON agent_messages
      WHEN NEW.state='observed' AND OLD.state<>'observed'
        AND NOT EXISTS(SELECT 1 FROM team_delivery_resolutions WHERE message=NEW.id)
      BEGIN
        INSERT INTO team_prompt_handoffs(id,project,session,run,sent_at,started,folder)
          SELECT 'journal:'||NEW.id,coalesce(l.project,r.project),NEW.to_agent||':'||NEW.to_session,coalesce(b.run,b.single_run),
                 NEW.updated_at,1,coalesce(t.folder,l.folder)
          FROM (SELECT NEW.id) AS receipt
          LEFT JOIN team_membership m ON m.session=NEW.to_agent||':'||NEW.to_session
          LEFT JOIN team_delivery_bindings b ON b.message=NEW.id
          LEFT JOIN team_unbound_places l ON l.message=NEW.id
          LEFT JOIN team_runs r ON r.id=coalesce(b.run,b.single_run,m.run,m.previous)
          LEFT JOIN team_turns t ON t.run=r.id AND t.message=NEW.id
          WHERE (l.project='' OR EXISTS(SELECT 1 FROM work_project_settings s
            WHERE s.project=coalesce(l.project,r.project) AND s.team<>'off' AND s.mode<>'off'))
            AND NOT EXISTS(SELECT 1 FROM team_prompt_handoffs WHERE id='retained:'||NEW.id);
      END;
    -- An acknowledgement may arrive either side of re-enabling. The same
    -- retained hold follows the client to idle. No second journal hold appears.
    CREATE TRIGGER team_retained_status AFTER UPDATE OF state ON agent_messages
      WHEN NEW.state<>OLD.state AND EXISTS(SELECT 1 FROM team_active_handoffs WHERE id='retained:'||NEW.id)
      BEGIN
        UPDATE team_prompt_handoffs SET started=1,uncertain=0 WHERE id='retained:'||NEW.id AND NEW.state='observed';
        DELETE FROM team_prompt_handoffs WHERE id='retained:'||NEW.id AND NEW.state IN ('failed','denied','expired');
      END;
    -- The previous membership locates the owner who can reconcile a hold and
    -- tells us which project must wait to downgrade. It is never attribution.
    -- In particular, a turn record alone cannot prove its originating run.
    CREATE VIEW team_draining AS
      SELECT recipient AS session, message, NULL AS handoff, run AS origin FROM team_wakes
        WHERE state IN ('sending','sent') OR (state='uncertain' AND dismissed_at IS NULL)
      UNION ALL SELECT session, NULL, id, run FROM team_prompt_handoffs
      UNION ALL SELECT session, message, NULL, run FROM team_delivery_draining
      UNION ALL SELECT session, NULL, NULL, NULL FROM turn_records WHERE ended_at IS NULL AND idle_at IS NULL;

    CREATE VIEW team_unavailable AS
      SELECT DISTINCT d.session,m.previous,d.message,d.origin,l.project FROM team_draining d
        LEFT JOIN team_membership m ON m.session=d.session
        LEFT JOIN team_unbound_places l ON l.message=d.message WHERE m.run IS NULL;

    -- An ordinary prompt after departure has no Team debit. Keep its hold even
    -- when the journal expires, without attributing the prompt to a run.
    CREATE TRIGGER team_unbound_retention BEFORE DELETE ON agent_messages WHEN OLD.state='uncertain'
      BEGIN
        INSERT INTO team_prompt_handoffs(id,project,session,run,sent_at,uncertain,folder)
          SELECT 'retained:'||OLD.id,d.project,d.session,NULL,d.sent_at,1,l.folder
          FROM team_unresolved_deliveries d LEFT JOIN team_unbound_places l ON l.message=d.message
          WHERE d.message=OLD.id AND d.run IS NULL
            AND NOT EXISTS(SELECT 1 FROM team_prompt_handoffs WHERE id='retained:'||OLD.id)
            AND (d.project='' OR EXISTS(SELECT 1 FROM work_project_settings s WHERE s.project=d.project AND s.team<>'off' AND s.mode<>'off'));
      END;
  `);
  for (const [suffix, action] of [
    ["new", "INSERT"],
    ["change", "UPDATE"],
  ] as const) {
    db.exec(`
      -- A prompt queued before Team was turned on may still have no placement.
      -- Carry its session hold into opt-in without assigning it to this project.
      CREATE TRIGGER team_execution_pending_${suffix} AFTER ${action} ON team_execution
        WHEN NEW.mode='workstreams' BEGIN
          INSERT OR IGNORE INTO team_unbound_places(message,project)
            SELECT d.message,'' FROM team_delivery_draining d WHERE d.run IS NULL
              AND NOT EXISTS(SELECT 1 FROM team_unbound_places l WHERE l.message=d.message);
        END;
      CREATE TRIGGER team_execution_idle_${suffix} BEFORE ${action} ON team_execution
        WHEN EXISTS(SELECT 1 FROM team_runs WHERE project=NEW.project AND state <> 'ended')
          OR EXISTS(SELECT 1 FROM team_prompt_handoffs WHERE project=NEW.project)
          OR EXISTS(SELECT 1 FROM team_runs r JOIN team_wakes w ON w.run=r.id WHERE r.project=NEW.project AND w.settled_at IS NULL)
          OR EXISTS(SELECT 1 FROM team_unavailable u LEFT JOIN team_runs r ON r.id=u.previous WHERE u.project=NEW.project OR r.project=NEW.project)
        BEGIN SELECT RAISE(ABORT,'Team is still draining.'); END;
    `);
  }

  // The generation must change even if the same session is reappointed, or a run
  // starts and ends while the owner's composer is waiting for its next read.
  for (const [name, action, source, scope] of [
    ["designation", "INSERT", "work_designations", "scope"],
    ["withdrawal", "UPDATE OF state", "work_designations", "scope"],
    ["archive", "UPDATE OF state", "workstreams", "id"],
    ["start", "INSERT", "team_runs", "leader_scope"],
    ["lead", "UPDATE OF leader", "team_runs", "leader_scope"],
    ["end", "UPDATE OF state", "team_runs", "leader_scope"],
  ] as const) {
    db.exec(`
      CREATE TRIGGER team_target_${name} AFTER ${action} ON ${source}
        WHEN NEW.project IN (SELECT project FROM team_parallel)
          AND EXISTS(SELECT 1 FROM work_project_settings WHERE project=NEW.project AND team <> 'off' AND mode <> 'off')
          ${name === "end" ? "AND NEW.state = 'ended'" : ""}
        BEGIN INSERT INTO team_target_events(project,scope,cause) VALUES(NEW.project,NEW.${scope},'${name}'); END;
    `);
  }
  db.exec(`
    CREATE TRIGGER team_target_policy AFTER UPDATE OF mode,team ON work_project_settings
      WHEN (NEW.team <> OLD.team OR NEW.mode <> OLD.mode) AND (NEW.team <> 'off' OR OLD.team <> 'off')
      BEGIN
        INSERT INTO team_target_events(project,scope,cause)
          SELECT NEW.project,NULL,'policy' WHERE NEW.project IN (SELECT project FROM team_parallel);
        -- Finish record keeping at switch-off. Later observations, callbacks
        -- and retention must not write Team records for a disabled project.
        UPDATE team_prompt_handoffs SET uncertain=1 WHERE project=NEW.project AND started=0
          AND NOT EXISTS (SELECT 1 FROM owner_reply_receipts c WHERE c.ref=team_prompt_handoffs.id)
          AND (NEW.team='off' OR NEW.mode='off');
        INSERT OR IGNORE INTO team_prompt_handoffs(id,project,session,run,sent_at,uncertain,folder)
          SELECT 'retained:'||d.message,NEW.project,d.session,d.run,coalesce(t.handed_at,m.accepted_at,m.created_at),1,coalesce(t.folder,l.folder)
          FROM team_delivery_draining d JOIN agent_messages m ON m.id=d.message
          LEFT JOIN team_unbound_places l ON l.message=d.message
          LEFT JOIN team_runs r ON r.id=d.run
          LEFT JOIN team_turns t ON t.run=d.run AND t.message=d.message
          WHERE coalesce(r.project,l.project)=NEW.project AND (NEW.team='off' OR NEW.mode='off')
            AND NOT EXISTS(SELECT 1 FROM team_wakes w WHERE w.message=m.id);
        DELETE FROM team_unbound_places WHERE project=NEW.project AND (NEW.team='off' OR NEW.mode='off');
        UPDATE team_prompt_handoffs SET started=1,uncertain=0
          WHERE project=NEW.project AND NEW.team<>'off' AND NEW.mode<>'off'
          AND id IN (SELECT 'retained:'||id FROM agent_messages WHERE state='observed');
        DELETE FROM team_prompt_handoffs WHERE project=NEW.project AND NEW.team<>'off' AND NEW.mode<>'off'
          AND id IN (SELECT 'retained:'||id FROM agent_messages WHERE state IN ('failed','denied','expired'));
      END;
    CREATE TRIGGER team_run_single BEFORE INSERT ON team_runs
      WHEN NEW.project NOT IN (SELECT project FROM team_parallel)
           AND EXISTS(SELECT 1 FROM team_runs WHERE project=NEW.project AND state <> 'ended')
      BEGIN SELECT RAISE(ABORT,'UNIQUE constraint failed: team_runs.project'); END;
    CREATE TRIGGER team_run_scope BEFORE INSERT ON team_runs
      WHEN (NEW.project IN (SELECT project FROM team_parallel) AND
          (NEW.leader_scope='' OR NOT EXISTS(SELECT 1 FROM workstreams w
             LEFT JOIN team_workstream_notes n ON n.workstream=w.id
             WHERE w.id=NEW.leader_scope AND w.project=NEW.project AND w.state='active' AND coalesce(n.hidden,0)=0)))
      BEGIN SELECT RAISE(ABORT,'Invalid scope or another run is open in this project.'); END;
    CREATE TRIGGER team_run_archive BEFORE UPDATE OF state ON workstreams
      WHEN NEW.state <> 'active' AND NEW.project IN (SELECT project FROM team_parallel)
        AND EXISTS(SELECT 1 FROM team_runs WHERE project=NEW.project AND leader_scope=NEW.id AND state <> 'ended')
      BEGIN SELECT RAISE(ABORT,'Stop this workstream run before archiving it.'); END;
  `);

  // The project guard above remains authoritative in single mode. Any old open run
  // retains its original, immutable scope and still occupies the entire project.
  db.exec(`
    DROP INDEX team_runs_one_open;
    CREATE UNIQUE INDEX team_runs_one_per_scope ON team_runs(project,leader_scope) WHERE state <> 'ended';
  `);

  // Refresh the affected run only. A change of role within it (offer → claim,
  // for example) is not a second membership. SQLite serializes all writers.
  for (const [name, event, table, run] of [
    ["started", "INSERT", "team_runs", "NEW.id"],
    ["changed", "UPDATE OF leader,state", "team_runs", "NEW.id"],
    ["task", "INSERT", "team_run_tasks", "NEW.run"],
    ["named", "UPDATE OF agent,reviewer", "team_run_tasks", "NEW.run"],
    ["moved", "UPDATE OF body", "work_tasks", "(SELECT run FROM team_run_tasks WHERE task=NEW.id)"],
    ...["work_offers", "work_claims", "work_reviews"].flatMap((table) =>
      ["INSERT", "UPDATE OF state"].map((event, i) => [table + i, event, table, "(SELECT run FROM team_run_tasks WHERE task=NEW.task)"]),
    ),
  ]) {
    db.exec(`
      CREATE TRIGGER team_other_run_${name} AFTER ${event} ON ${table}
      WHEN EXISTS(SELECT 1 FROM team_parallel) AND EXISTS(
          SELECT 1 FROM team_participants p JOIN team_membership m ON p.session=m.session WHERE p.run=${run}
          AND m.run IS NOT NULL AND m.run<>p.run)
        BEGIN SELECT RAISE(ABORT,'Team session unavailable.'); END;
      CREATE TRIGGER team_participation_${name} AFTER ${event} ON ${table}
      WHEN EXISTS(SELECT 1 FROM team_parallel) AND EXISTS(
        SELECT 1 FROM team_runs WHERE id=${run} AND project IN (SELECT project FROM team_parallel))
      BEGIN
        UPDATE team_membership SET previous=run, run=NULL, epoch=epoch+1
          WHERE run=${run} AND session NOT IN (SELECT session FROM team_participants WHERE run=${run});
        SELECT RAISE(ABORT, 'Team session unavailable.') WHERE EXISTS(
          SELECT 1 FROM team_participants p WHERE p.run=${run} AND (
            EXISTS(SELECT 1 FROM team_participants other WHERE other.session=p.session AND other.run<>p.run)
            OR EXISTS(SELECT 1 FROM team_unavailable u WHERE u.session=p.session AND u.origin IS NOT p.run)
          )
        );
        INSERT INTO team_membership(session,run,epoch)
          SELECT session,run,1 FROM team_participants WHERE run=${run}
          ON CONFLICT(session) DO UPDATE SET run=excluded.run,epoch=epoch+1 WHERE team_membership.run IS NULL;
      END;
    `);
  }
}
