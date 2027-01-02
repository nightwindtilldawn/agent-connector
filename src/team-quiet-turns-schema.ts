import type { Db } from "./db.ts";

/**
 * Migration 65, with the circles. One row for each time a task of a run was listed because the turn of a session it
 * waits for showed no sign of work (src/team-quiet-turns.ts). `held`: the event that listed it. A turn that goes quiet
 * a second time has the first one's: it is the same news. `sign`: the last sign of work there was then, by the clock
 * it was noted with. Any other than that ends the listing.
 */
export function teamQuietTurnsSchema(db: Db) {
  db.exec(`
    CREATE TABLE team_quiet_turns (
      seq INTEGER PRIMARY KEY, run TEXT NOT NULL, task TEXT NOT NULL, session TEXT NOT NULL, turn INTEGER NOT NULL,
      held INTEGER NOT NULL, sign REAL NOT NULL, at INTEGER NOT NULL, ended_at INTEGER
    );
    CREATE UNIQUE INDEX team_quiet_turns_open ON team_quiet_turns(task, session) WHERE ended_at IS NULL;
    CREATE INDEX team_quiet_turns_turn ON team_quiet_turns(task, turn);
    CREATE TRIGGER team_quiet_turns_fixed BEFORE UPDATE ON team_quiet_turns
      WHEN OLD.ended_at IS NOT NULL OR NEW.ended_at IS NULL OR NEW.seq IS NOT OLD.seq OR NEW.run IS NOT OLD.run OR NEW.task IS NOT OLD.task
        OR NEW.session IS NOT OLD.session OR NEW.turn IS NOT OLD.turn OR NEW.held IS NOT OLD.held OR NEW.sign IS NOT OLD.sign OR NEW.at IS NOT OLD.at
      BEGIN SELECT RAISE(ABORT, 'A quiet turn is recorded once, and ends once.'); END;
    CREATE TRIGGER team_quiet_turns_kept BEFORE DELETE ON team_quiet_turns
      BEGIN SELECT RAISE(ABORT, 'A quiet turn is kept.'); END;
  `);
}
