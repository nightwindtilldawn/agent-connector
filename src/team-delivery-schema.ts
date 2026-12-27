// The message owns its binding. There is no second delivery queue or source of truth for settlement.
import type { Db } from "./db.ts";

export function teamDeliverySchema(db: Db): void {
  db.exec(`
    CREATE TABLE team_delivery_bindings (
      message TEXT PRIMARY KEY, recipient TEXT NOT NULL, run TEXT, recipient_epoch INTEGER NOT NULL,
      sender TEXT, sender_run TEXT, sender_epoch INTEGER NOT NULL, single_run TEXT
    ) WITHOUT ROWID;
    CREATE TRIGGER team_delivery_fixed BEFORE UPDATE ON team_delivery_bindings
      BEGIN SELECT RAISE(ABORT, 'A delivery never changes its original run.'); END;
    CREATE TRIGGER team_delivery_kept BEFORE DELETE ON team_delivery_bindings
      WHEN EXISTS (SELECT 1 FROM agent_messages WHERE id = OLD.message)
      BEGIN SELECT RAISE(ABORT, 'A delivery binding stays with its message.'); END;
    -- Historical single-mode turns may span several projects. A scoped debit only belongs to its bound run.
    CREATE TRIGGER team_delivery_debit BEFORE INSERT ON team_turns
      WHEN EXISTS (SELECT 1 FROM team_delivery_bindings WHERE message = NEW.message AND (run IS NOT NULL OR sender_run IS NOT NULL)
        AND coalesce(run, single_run) IS NOT NEW.run)
        OR (EXISTS (SELECT 1 FROM team_runs r JOIN team_parallel p ON p.project = r.project WHERE r.id = NEW.run)
           AND NOT EXISTS (SELECT 1 FROM team_delivery_bindings b JOIN team_membership m ON m.session = b.recipient
             WHERE b.message = NEW.message AND b.run = NEW.run AND m.run = b.run AND m.epoch = b.recipient_epoch))
      BEGIN SELECT RAISE(ABORT, 'A Team turn needs the original run and recipient.'); END;
    CREATE INDEX team_delivery_recipient ON team_delivery_bindings(recipient);
    -- Wake history outlives the journal. Keep its scoped attribution through retention, including a
    -- departure and return to the same run. Older and single-mode wake-ups have no scoped generation.
    ALTER TABLE team_wakes ADD COLUMN recipient_epoch INTEGER;
    CREATE TRIGGER team_wake_generation_fixed BEFORE UPDATE OF recipient_epoch ON team_wakes
      WHEN OLD.message IS NOT NULL OR NEW.state <> 'sending'
      BEGIN SELECT RAISE(ABORT, 'A sent wake-up keeps its original recipient generation.'); END;
    -- A missing receipt after queuing leaves a used turn. An interruption can leave a reserved turn.
    -- The journal decides uncertainty in both cases, and the hold survives metadata retention.
    CREATE TRIGGER team_delivery_cleanup AFTER DELETE ON agent_messages
      WHEN (OLD.state NOT IN ('accepted','queued','uncertain')
        OR NOT EXISTS (SELECT 1 FROM team_turns WHERE message = OLD.id AND state <> 'returned'))
        AND NOT EXISTS (SELECT 1 FROM team_prompt_handoffs WHERE id='retained:'||OLD.id AND started=0)
      BEGIN DELETE FROM team_delivery_bindings WHERE message = OLD.id; END;

    -- A first-time candidate need not have any membership history. Remember only
    -- its verified placement to protect the checkout and locate the owner. This
    -- never grants a role, attributes the prompt to a run or creates a debit.
    CREATE TABLE team_unbound_places (
      message TEXT PRIMARY KEY, project TEXT NOT NULL, folder TEXT
    ) WITHOUT ROWID;
    -- Earlier journals did not store a verified project. A single historical
    -- debit can locate it. Otherwise the empty project denotes an unplaced hold.
    -- Do not infer ownership from a session's current folder or change charges.
    INSERT INTO team_unbound_places(message,project,folder)
      SELECT m.id,CASE WHEN count(DISTINCT r.project)=1 THEN min(r.project) ELSE '' END,
        CASE WHEN count(DISTINCT t.folder)=1 THEN min(t.folder) END
      FROM agent_messages m LEFT JOIN team_turns t ON t.message=m.id AND t.state<>'returned'
      LEFT JOIN team_runs r ON r.id=t.run
      WHERE m.state IN ('accepted','queued','uncertain') GROUP BY m.id;
    CREATE TRIGGER team_unbound_cleanup AFTER DELETE ON agent_messages
      BEGIN DELETE FROM team_unbound_places WHERE message=OLD.id; END;

    -- Keep this separate from the debit. The owner can confirm a prompt has drained
    -- without changing the journal, crediting back the turn or retrying a delivery.
    CREATE TABLE team_delivery_resolutions (
      message TEXT PRIMARY KEY, run TEXT, session TEXT NOT NULL, resolved_at INTEGER NOT NULL
    ) WITHOUT ROWID;
    -- Called by the membership guard, including for legacy and owner traffic already waiting in a native queue.
    -- A read is not proof that a queued prompt was taken. A dismissed uncertain wake no longer holds a session.
    CREATE VIEW team_delivery_draining AS
      SELECT m.to_agent || ':' || m.to_session AS session, coalesce(b.run,b.single_run) AS run, m.id AS message
      FROM agent_messages m LEFT JOIN team_delivery_bindings b ON b.message = m.id
      LEFT JOIN team_wakes w ON w.message = m.id
      WHERE m.state IN ('accepted','queued','uncertain') AND w.dismissed_at IS NULL
        AND NOT EXISTS (SELECT 1 FROM team_delivery_resolutions x WHERE x.message=m.id)
        AND NOT EXISTS (SELECT 1 FROM team_prompt_handoffs WHERE id='retained:'||m.id)
      UNION ALL
      SELECT b.recipient, coalesce(b.run,b.single_run), b.message FROM team_delivery_bindings b
      JOIN team_turns t ON t.message = b.message AND t.run = coalesce(b.run,b.single_run) AND t.state <> 'returned'
      LEFT JOIN team_wakes w ON w.message = b.message
      WHERE NOT EXISTS (SELECT 1 FROM agent_messages m WHERE m.id = b.message) AND w.dismissed_at IS NULL
        AND NOT EXISTS (SELECT 1 FROM team_delivery_resolutions x WHERE x.message=b.message)
        AND NOT EXISTS (SELECT 1 FROM team_prompt_handoffs WHERE id='retained:'||b.message);

    CREATE VIEW team_unresolved_deliveries AS
      SELECT 'delivery:'||d.message AS id,d.message,d.session,d.run,r.project,coalesce(t.handed_at,t.reserved_at) AS sent_at
      FROM team_delivery_draining d JOIN team_turns t ON t.message=d.message AND t.run=d.run
      JOIN team_runs r ON r.id=d.run LEFT JOIN agent_messages m ON m.id=d.message
      WHERE (m.id IS NULL OR m.state='uncertain') AND t.state IN ('uncertain','used')
        AND NOT EXISTS(SELECT 1 FROM team_wakes w WHERE w.message=d.message)
      UNION ALL
      SELECT 'delivery:'||d.message,d.message,d.session,NULL,coalesce(l.project,r.project),coalesce(m.accepted_at,m.created_at)
      FROM team_delivery_draining d JOIN agent_messages m ON m.id=d.message
      LEFT JOIN team_unbound_places l ON l.message=d.message
      LEFT JOIN team_membership p ON p.session=d.session
      LEFT JOIN team_runs r ON r.id=coalesce(p.run,p.previous)
      WHERE d.run IS NULL AND m.state='uncertain' AND coalesce(l.project,r.project) IS NOT NULL
        AND NOT EXISTS(SELECT 1 FROM team_wakes w WHERE w.message=d.message);
  `);
}

export function deliveryDraining(db: Db, session: string): boolean {
  return !!db.prepare("SELECT 1 FROM team_delivery_draining WHERE session = ? LIMIT 1").get(session);
}
