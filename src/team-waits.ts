// Background waits (docs/team-recovery.md): a session that holds a run's task says it started something that
// finishes by itself, such as a test run, a build or a CI check, and until about when. It then ends its turn. While
// the wait lasts nobody asks it for the task and it isn't counted as stalled. When the wait is due it is woken for
// the task, by the same rule that asks any holder for its work (src/team-owes.ts).
//
// Nothing here watches a process, a pipeline or a provider. The session says what it waits for, and the engine only
// keeps the time. A wait is a row in the ledger, so it outlasts a restart: whatever was due meanwhile is asked for at
// the first pass afterwards.
//
// Bounded so that a wait can't hide a session that stopped working: at most four hours each, a fixed number for one
// claim, and the claim's own lapse still applies.
import type { Db } from "./db.ts";

export const WAIT_KINDS = ["tests", "build", "ci", "other"] as const;
export type WaitKind = (typeof WAIT_KINDS)[number];
export const WAIT_LIMITS = { minutes: { min: 1, max: 240 }, noteChars: 200, perClaim: 12 } as const;
/** Why the holder's work isn't asked for now, as `owes` says it (a stop that ends by itself). */
export const BACKGROUND_WAIT = "background-wait";

export interface Wait {
  id: number;
  claim: string;
  task: string;
  kind: WaitKind;
  note: string;
  began: number;
  until: number;
}

export function teamWaitsSchema(db: Db) {
  db.exec(`
    CREATE TABLE team_waits (
      id INTEGER PRIMARY KEY, claim TEXT NOT NULL, task TEXT NOT NULL,
      kind TEXT NOT NULL CHECK (kind IN ('tests', 'build', 'ci', 'other')),
      note TEXT NOT NULL DEFAULT '' CHECK (length(note) <= 200),
      began INTEGER NOT NULL,
      until INTEGER NOT NULL CHECK (until > began AND until - began <= 14400000),
      -- 'reported': its session reported on the claim again. 'replaced': it reported another wait. 'claim-ended'.
      ended INTEGER, how TEXT CHECK (how IS NULL OR how IN ('reported', 'replaced', 'claim-ended')),
      CHECK ((ended IS NULL) = (how IS NULL))
    );
    CREATE UNIQUE INDEX team_waits_open ON team_waits(claim) WHERE ended IS NULL;
    CREATE INDEX team_waits_claim ON team_waits(claim, id);
    CREATE TRIGGER team_waits_live BEFORE INSERT ON team_waits
      WHEN NOT EXISTS (SELECT 1 FROM work_claims c WHERE c.id = NEW.claim AND c.task = NEW.task AND c.state = 'active')
        OR (SELECT count(*) FROM team_waits w WHERE w.claim = NEW.claim) >= ${WAIT_LIMITS.perClaim}
      BEGIN SELECT RAISE(ABORT, 'A wait is for a live claim, and a claim has a fixed number of them.'); END;
    CREATE TRIGGER team_waits_fixed BEFORE UPDATE ON team_waits
      WHEN OLD.ended IS NOT NULL OR NEW.ended IS NULL OR NEW.claim IS NOT OLD.claim OR NEW.task IS NOT OLD.task OR NEW.kind IS NOT OLD.kind
        OR NEW.note IS NOT OLD.note OR NEW.began IS NOT OLD.began OR NEW.until IS NOT OLD.until
      BEGIN SELECT RAISE(ABORT, 'A wait only ends, once.'); END;
    CREATE TRIGGER team_waits_kept BEFORE DELETE ON team_waits
      BEGIN SELECT RAISE(ABORT, 'A wait is kept.'); END;
    -- A claim that ends takes its wait with it, in the statement that ends it, however that is made.
    CREATE TRIGGER team_waits_claim_ended AFTER UPDATE OF state ON work_claims WHEN OLD.state = 'active' AND NEW.state <> 'active' BEGIN
      UPDATE team_waits SET ended = max(coalesce(NEW.ended_at, began), began), how = 'claim-ended' WHERE claim = NEW.id AND ended IS NULL;
    END;
  `);
}

const waitOf = (r: Record<string, unknown>): Wait => ({
  id: Number(r.id),
  claim: String(r.claim),
  task: String(r.task),
  kind: r.kind as WaitKind,
  note: String(r.note),
  began: Number(r.began),
  until: Number(r.until),
});

const kept = new WeakSet<Db>();
/**
 * Whether this ledger keeps waits. One that was opened at an earlier version than they came with has none: it reads
 * as none, and nothing is ended in it. Once the table is there it stays, so only that answer is remembered.
 */
function keeps(db: Db): boolean {
  if (kept.has(db)) return true;
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'team_waits'").get()) return false;
  kept.add(db);
  return true;
}

/** The wait a claim's session reported and hasn't reported past, due or not. */
export function openWait(db: Db, claim: string): Wait | null {
  if (!keeps(db)) return null;
  const row = db.prepare("SELECT * FROM team_waits WHERE claim = ? AND ended IS NULL").get(claim) as Record<string, unknown> | undefined;
  return row ? waitOf(row) : null;
}

/** How many waits a claim has had, for the limit. */
export function waitsOf(db: Db, claim: string): number {
  if (!keeps(db)) return 0;
  return Number((db.prepare("SELECT count(*) AS n FROM team_waits WHERE claim = ?").get(claim) as { n: number }).n);
}

/** Ends a claim's open wait, if it has one. Inside the caller's transaction. */
export function endWait(db: Db, claim: string, how: "reported" | "replaced", at: number): void {
  if (!keeps(db)) return;
  db.prepare("UPDATE team_waits SET ended = max(?, began), how = ? WHERE claim = ? AND ended IS NULL").run(at, how, claim);
}

/** Begins a wait in place of whatever wait the claim had. Inside the caller's transaction. */
export function beginWait(db: Db, wait: { claim: string; task: string; kind: WaitKind; note: string; minutes: number }, at: number): Wait {
  endWait(db, wait.claim, "replaced", at);
  const until = at + wait.minutes * 60_000;
  const { lastInsertRowid } = db
    .prepare("INSERT INTO team_waits(claim, task, kind, note, began, until) VALUES (?, ?, ?, ?, ?, ?)")
    .run(wait.claim, wait.task, wait.kind, wait.note, at, until);
  return { id: Number(lastInsertRowid), claim: wait.claim, task: wait.task, kind: wait.kind, note: wait.note, began: at, until };
}
