import type { Db } from "./db.ts";

/**
 * Migration 64. One row for each circle that was a run's leader's to break: its tasks in order, and the revision each
 * was at. `over`: it was broken. `owner`: it stood when the leader could no longer be the one to break it. Neither is
 * ever the leader's again.
 */
export function teamCirclesSchema(db: Db) {
  const started = "('observed', 'retrieved')";
  // As a blocker's own tellings are recorded (team_blockers_delivered and team_blockers_shown, version 44), for each
  // blocker in the circle that waits for another of its tasks at that moment.
  const blockers = "JOIN team_blockers_waiting b ON b.run = k.run AND b.task IN (SELECT value FROM json_each(k.tasks))";
  const inside = "b.waits_on IN (SELECT value FROM json_each(k.tasks)) AND b.task IN (SELECT task FROM team_ruled_tasks)";
  db.exec(`
    CREATE TABLE team_circles (
      id INTEGER PRIMARY KEY, run TEXT NOT NULL,
      tasks TEXT NOT NULL CHECK (json_type(tasks) = 'array' AND json_array_length(tasks) > 1),
      revisions TEXT NOT NULL CHECK (json_type(revisions) = 'array' AND json_array_length(revisions) = json_array_length(tasks)),
      state TEXT NOT NULL DEFAULT 'run-leader' CHECK (state IN ('run-leader', 'over', 'owner')),
      at INTEGER NOT NULL, ended_at INTEGER,
      CHECK ((state = 'run-leader') = (ended_at IS NULL))
    );
    CREATE UNIQUE INDEX team_circles_one ON team_circles(run, tasks, revisions);
    CREATE INDEX team_circles_open ON team_circles(run) WHERE state = 'run-leader';
    CREATE TRIGGER team_circles_once BEFORE UPDATE ON team_circles
      WHEN OLD.state <> 'run-leader' OR NEW.state = 'run-leader' OR NEW.id IS NOT OLD.id OR NEW.run IS NOT OLD.run OR NEW.tasks IS NOT OLD.tasks
        OR NEW.revisions IS NOT OLD.revisions OR NEW.at IS NOT OLD.at
      BEGIN SELECT RAISE(ABORT, 'A circle is its leader''s once.'); END;
    CREATE TRIGGER team_circles_kept BEFORE DELETE ON team_circles
      BEGIN SELECT RAISE(ABORT, 'A circle is kept.'); END;
    CREATE TRIGGER team_circles_delivered AFTER UPDATE OF state ON agent_messages
      WHEN NEW.state IN ${started} AND OLD.state NOT IN ${started} AND EXISTS (SELECT 1 FROM team_wakes WHERE message = NEW.id) BEGIN
      INSERT OR IGNORE INTO team_blockers_facts(task, revision, blocker, claim, report, note, kind, ref, at)
        SELECT b.task, b.revision, b.id, b.claim, b.seq, b.note, 'told', 'circle:' || k.id || ':wake:' || w.id, NEW.updated_at
          FROM team_wakes w JOIN team_circles k ON k.run = w.run ${blockers}
         WHERE w.message = NEW.id AND ${inside}
           AND 'circle:' || k.id IN (SELECT json_extract(c.value, '$.subject') FROM json_each(w.causes) c WHERE json_extract(c.value, '$.reason') = 'task-blocked');
    END;
    CREATE TRIGGER team_circles_shown AFTER UPDATE OF state ON team_wake_causes
      WHEN NEW.reason = 'task-blocked' AND NEW.state = 'seen' AND OLD.state <> 'seen' BEGIN
      INSERT OR IGNORE INTO team_blockers_facts(task, revision, blocker, claim, report, note, kind, ref, at)
        SELECT b.task, b.revision, b.id, b.claim, b.seq, b.note, 'told', 'circle:' || k.id || ':read:' || NEW.seq || ':' || NEW.armed, NEW.settled_at
          FROM team_circles k ${blockers}
         WHERE k.run = NEW.run AND 'circle:' || k.id = NEW.subject AND ${inside};
    END;
  `);
}
