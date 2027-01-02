// Background waits (docs/team-recovery.md): a session that holds a run's task says it started something that
// finishes by itself, such as a test run, a build or a CI check, and until about when. It then ends its turn. While
// the wait lasts nobody asks it for the task and it isn't counted as stalled. When the wait is due it is woken for
// the task, by the same rule that asks any holder for its work (src/team-owes.ts).
//
// Nothing here watches a process, a pipeline or a provider. The session says what it waits for, and the engine only
// keeps the time. A wait is a row in the ledger, so it outlasts a restart: whatever was due meanwhile is asked for at
// the first pass afterwards.
//
// One thing can make a wait due before its time: a wait on a CI check, once development coordination's own monitor
// (src/development/ci.ts) has what the checks came to. Such a wait says, when it begins, which registered branch and
// which exact commit it is on (followed), and only a result that its service says is of that branch at that commit, and
// that is new to the wait, counts (lookedAt). That is read, never watched for here, and it only says when the holder is
// asked: a result completes, approves and grants nothing. The time the holder gave stays the latest moment it is asked,
// whatever is or isn't seen, and its holder is then told in a word why no result is shown.
//
// Bounded so that a wait can't hide a session that stopped working: at most four hours each, a fixed number for one
// claim, and the claim's own lapse still applies.
import type { Db } from "./db.ts";
import { AuditLog } from "./messaging/audit.ts";

export const WAIT_KINDS = ["tests", "build", "ci", "other"] as const;
export type WaitKind = (typeof WAIT_KINDS)[number];
/** What runs somewhere else than in its session's folder: work there doesn't disturb it. Any other kind may run right there. */
const ELSEWHERE: readonly WaitKind[] = ["ci"];
export const WAIT_LIMITS = { minutes: { min: 1, max: 240 }, noteChars: 200, perClaim: 12 } as const;
/** Why the holder's work isn't asked for now, as `owes` says it (a stop that ends by itself). */
export const BACKGROUND_WAIT = "background-wait";

/** The registered branch and the exact commit a wait on a CI check is on. */
export interface Followed {
  branch: string;
  head: string;
}

export interface Wait {
  id: number;
  claim: string;
  task: string;
  kind: WaitKind;
  note: string;
  began: number;
  until: number;
  /** For a wait on a CI check whose checks the engine can follow: what it is on. Null: it is the time its holder gave. */
  on: Followed | null;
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

/**
 * Version 59: the branch and the commit a wait on a CI check is on (`followed`). A wait says that once, when it begins,
 * like everything else it says. One that says nothing of it, as every wait from before this version, is the time its
 * holder gave.
 */
export function teamWaitChecksSchema(db: Db) {
  db.exec(`
    ALTER TABLE team_waits ADD COLUMN branch TEXT;
    ALTER TABLE team_waits ADD COLUMN head TEXT CHECK ((head IS NULL) = (branch IS NULL) AND (branch IS NULL OR kind = 'ci'));
    DROP TRIGGER team_waits_fixed;
    CREATE TRIGGER team_waits_fixed BEFORE UPDATE ON team_waits
      WHEN OLD.ended IS NOT NULL OR NEW.ended IS NULL OR NEW.claim IS NOT OLD.claim OR NEW.task IS NOT OLD.task OR NEW.kind IS NOT OLD.kind
        OR NEW.note IS NOT OLD.note OR NEW.began IS NOT OLD.began OR NEW.until IS NOT OLD.until
        OR NEW.branch IS NOT OLD.branch OR NEW.head IS NOT OLD.head
      BEGIN SELECT RAISE(ABORT, 'A wait only ends, once.'); END;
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
  on: typeof r.branch === "string" && typeof r.head === "string" ? { branch: r.branch, head: r.head } : null,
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

/**
 * Begins a wait in place of whatever wait the claim had. `on`: for a wait on a CI check, the branch and commit it is on
 * (`followed`). Inside the caller's transaction.
 */
export function beginWait(
  db: Db,
  wait: { claim: string; task: string; kind: WaitKind; note: string; minutes: number; on?: Followed | null },
  at: number,
): Wait {
  endWait(db, wait.claim, "replaced", at);
  const until = at + wait.minutes * 60_000;
  const on = wait.kind === "ci" ? (wait.on ?? null) : null;
  // A wait that follows nothing is written as it always was: a ledger from before version 59 has no place for more.
  const { lastInsertRowid } = on
    ? db
        .prepare("INSERT INTO team_waits(claim, task, kind, note, began, until, branch, head) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
        .run(wait.claim, wait.task, wait.kind, wait.note, at, until, on.branch, on.head)
    : db
        .prepare("INSERT INTO team_waits(claim, task, kind, note, began, until) VALUES (?, ?, ?, ?, ?, ?)")
        .run(wait.claim, wait.task, wait.kind, wait.note, at, until);
  return { id: Number(lastInsertRowid), claim: wait.claim, task: wait.task, kind: wait.kind, note: wait.note, began: at, until, on };
}

/**
 * The open waits of a run's tasks, oldest first, each with whether its time has come. One whose time has come and
 * that is still open is overdue: its holder was asked for the task when it was due and hasn't reported on its claim
 * since. A plain read, for the readiness check (src/team-overnight.ts).
 */
export function runWaits(db: Db, run: string, now: number): Array<Wait & { overdue: boolean }> {
  if (!keeps(db)) return [];
  const rows = db
    .prepare("SELECT w.* FROM team_waits w JOIN team_run_tasks t ON t.task = w.task AND t.run = ? WHERE w.ended IS NULL ORDER BY w.id")
    .all(run) as Array<Record<string, unknown>>;
  return rows.map(waitOf).map((wait) => ({ ...wait, overdue: now >= wait.until }));
}

/**
 * Whether a session waits now on something that may run in its own folder: an open wait of its own that isn't a CI
 * check's and whose time hasn't come. What it would do there meanwhile could disturb that, and nothing here can see
 * what it touches. So the engine offers it nothing further until then (TeamWork.place, src/team-work.ts).
 */
export function waitsInFolder(db: Db, session: string, now: number): boolean {
  if (!keeps(db)) return false;
  const rows = db
    .prepare(
      "SELECT w.kind FROM team_waits w JOIN work_claims c ON c.id = w.claim AND c.state = 'active' AND c.session = ? WHERE w.ended IS NULL AND w.until > ?",
    )
    .all(session, now) as Array<{ kind: WaitKind }>;
  return rows.some((w) => !ELSEWHERE.includes(w.kind));
}

// ---- what a wait on a CI check is told by development coordination ----

/** What development coordination's monitor found of the checks a wait is on, since the wait began. Evidence, and no more. */
export interface ChecksSeen {
  /** The branch and the exact commit the wait is on, and the checks are of. */
  branch: string;
  commit: string;
  /** `no-result`: every check was cancelled or skipped, which says nothing of the commit. */
  state: "passed" | "failed" | "no-result";
  passed: number;
  failed: number;
  /** How many of the failed ones were found not to be the branch's to correct. They failed all the same. */
  excused: number;
  /** When the monitor found the last of them as it is. */
  at: number;
  /** Failed checks that are the branch's to correct, and development coordination tells the holder nothing more of them. */
  untold?: true;
}

/** What Team reads of development coordination (src/development/), and nothing more. Each is a read of what the last look left. */
export interface ChecksSource {
  /** Whether the owner lets a finding start a session's turn in this project now (DevelopmentProjects.wakes). */
  wakes(project: string): boolean;
  /** Whether another target was chosen and nobody has looked since: until then no result counts (Branches.retargeted). */
  retargeted(project: string): boolean;
  /** The project's branches as the last look found them (Branches.rows). */
  branches(
    project: string,
  ): ReadonlyArray<{ ref: string; session: string | null; source: string; task: string | null; state: string; commit_id: string; base: string | null }>;
  /**
   * What a service's checks say now of one exact commit of one branch (CiMonitor.found): only the runs their service
   * says were for that branch. A read of what is on record, which asks no service anything.
   *
   * `read`: whether the owner lets the engine read a service's checks in the project now. `unattributed`: a run of the
   * commit is on record without the branch it was for, so nothing can be said of the branch. `checks`: what the
   * branch's own runs came to, or null with none. `at`: when the last of them was found as it is. `endedAt`: when the
   * last of them ended by its service's own word, null where that isn't said.
   */
  found(
    project: string,
    commit: string,
    branch: string,
  ): {
    read: boolean;
    unattributed: boolean;
    checks: { state: string; passed: number; failed: number; pending: number; excused: number; at: number; endedAt: number | null } | null;
  };
  /** Whether failed checks of that branch's commit are ones the session isn't told of after `since` (CiMonitor.untold). */
  untold?(project: string, commit: string, branch: string, session: string, since: number): boolean;
}

/**
 * Why a wait on a CI check is shown no result, for its holder: a fixed word, and nothing of anybody else's work.
 *
 * - `not-followed`: the wait says nothing of a branch and commit. It is the time its holder gave.
 * - `waking-off`: the owner doesn't let findings start a session's turn in the project now.
 * - `target-changed`: another target was chosen, and the branches haven't been looked at since.
 * - `branch-changed`: the branch moved, or isn't the one branch registered for the task any more.
 * - `source-off`: no service's checks are read in the project now. What was read earlier is not looked at again.
 * - `unattributed`: a run of the commit doesn't say which branch it was for.
 * - `no-checks`: nothing is on record that was run for the branch at that commit.
 * - `running`: a check of it hasn't ended.
 * - `not-new`: what is on record ended, or was read, before the wait began, or doesn't say when it ended.
 *
 * Only `running` says that something still goes. With every other one the holder looks itself.
 */
export const CHECKS_UNKNOWN = [
  "not-followed",
  "waking-off",
  "target-changed",
  "branch-changed",
  "source-off",
  "unattributed",
  "no-checks",
  "running",
  "not-new",
] as const;
export type ChecksUnknown = (typeof CHECKS_UNKNOWN)[number];

/** The one branch that a session registered for a task and that is open, with a commit of its own. Null with none, and with two. */
function ownBranch(source: ChecksSource, claim: { session: string; project: string; task: string }) {
  const own = source
    .branches(claim.project)
    .filter((b) => b.source === "registered" && b.session === claim.session && b.task === claim.task && (b.state === "active" || b.state === "complete"));
  // Two of them: which one the wait is on can't be told. One at the target's commit has no checks of its own.
  return own.length === 1 && own[0]!.base !== own[0]!.commit_id ? own[0]! : null;
}

/**
 * What a wait on a CI check that begins now is on: the one branch its holder registered for the task, at the exact commit
 * the last look or its registration found it at. Null, and the wait is the time its holder gave: where the owner doesn't
 * let findings wake sessions in the project, where another target was chosen and nobody looked since, and where the
 * session registered no branch for the task, or two.
 *
 * Whether a service's checks are read is not asked here. That is asked each time the wait is looked at (`lookedAt`): a
 * wait that began while none was read says what it is on all the same, and is told a result once one is read.
 */
export function followed(source: ChecksSource, claim: { session: string; project: string; task: string }): Followed | null {
  if (!source.wakes(claim.project) || source.retargeted(claim.project)) return null;
  const branch = ownBranch(source, claim);
  return branch && { branch: branch.ref, head: branch.commit_id };
}

/**
 * The checks that still run for the branch a claim's session registered for its task, at the commit it is at, or null:
 * none does, or that can't be told by what is on record (`followed`, `lookedAt`).
 */
export function stillRunning(source: ChecksSource, claim: { session: string; project: string; task: string }): (Followed & { running: number }) | null {
  const on = followed(source, claim);
  const found = on && source.found(claim.project, on.head, on.branch);
  return found?.read && !found.unattributed && found.checks && found.checks.pending > 0 ? { ...on!, running: found.checks.pending } : null;
}

/** Whether a claim's holder ever reported a wait on it, or had one noted for it. */
export const hasWaited = (db: Db, claim: string) => db.prepare("SELECT 1 FROM team_waits WHERE claim = ? LIMIT 1").get(claim) !== undefined;

/**
 * What a holder is told with a report that names no wait, until it has reported one on that claim. A session keeps the
 * description of a tool as it was when the session began, so one that is older than its project's Team never reads there
 * that it can wait. It then says so in a note, is asked again a minute later, and its task is listed as stalled.
 */
export const IF_YOU_WAIT =
  'If you started something that finishes by itself (tests, a build, a long run) and have nothing else to do for this task until then, call report_progress again with waitingOn {"kind": "tests", "minutes": 20, "note": "what is running"} and end your turn. kind is tests, build, ci or other, and minutes is about how long it still takes. You are woken when that time has come. A note alone is no wait: you are asked again soon.';
/** What a holder is told with a report that names no wait while its branch's checks still run. */
export const CHECKS_RUNNING =
  'Checks of your branch still run at this commit. If the task leaves you nothing else to do until they end, call report_progress with waitingOn {"kind": "ci", "minutes": 30} and end your turn: you are woken when they end. There is no need to look at them meanwhile.';

/**
 * The wait that the engine notes for a holder whose turn had nothing to show while its branch's checks still run
 * (TeamOwed.raise): as if it had reported one. It is the time until it is asked all the same, should they never end.
 */
export const NOTED_WAIT = { kind: "ci", minutes: 60, note: "Noted by Agent Connector: the checks of its branch were still running." } as const;

/**
 * What the checks a wait is on came to (`seen`), or why that isn't known (`unknown`). Neither for a wait that isn't on a
 * CI check, or whose claim has ended. A result only for a wait that says which branch and commit it is on (`followed`),
 * where the owner lets findings wake sessions in the claim's project, and only while all of this is so:
 *
 * - The branch is still the one branch the claim's session has registered for the task, and still at that commit. One
 *   that moved has other checks: its holder says so with a new wait.
 * - A service's checks are read in the project now, and every run of the commit on record says which branch it was for.
 * - Runs **for that branch** are on record, and none of them runs, also where two are of the same check. What was run
 *   for another branch at the same commit is another branch's, and neither ends this wait nor holds it up. The owner's
 *   own checks name no branch and are left out.
 * - The result is new to the wait: the last check ended after the wait began, by its service's own word, and was found
 *   so after it began. When a result was looked at says nothing of when it happened: one from before the wait, or an
 *   earlier attempt's, isn't what the wait is on, however late it is first read.
 *
 * Anything else is not known, and the wait is the time its holder gave. So it can be late, and is never early. Reads
 * what is on record and asks no service anything.
 */
export function lookedAt(db: Db, source: ChecksSource | undefined, wait: Wait): { seen: ChecksSeen | null; unknown: ChecksUnknown | null } {
  const not = (unknown: ChecksUnknown | null) => ({ seen: null, unknown });
  if (wait.kind !== "ci") return not(null);
  const claim = db.prepare("SELECT session, project FROM work_claims WHERE id = ? AND task = ? AND state = 'active'").get(wait.claim, wait.task) as
    | { session: string; project: string }
    | undefined;
  if (!claim) return not(null);
  if (!wait.on || !source) return not("not-followed");
  if (!source.wakes(claim.project)) return not("waking-off");
  if (source.retargeted(claim.project)) return not("target-changed");
  const branch = ownBranch(source, { ...claim, task: wait.task });
  if (branch?.ref !== wait.on.branch || branch.commit_id !== wait.on.head) return not("branch-changed");
  const { read, unattributed, checks } = source.found(claim.project, wait.on.head, wait.on.branch);
  if (!read) return not("source-off");
  if (unattributed) return not("unattributed");
  if (!checks) return not("no-checks");
  if (checks.pending > 0) return not("running");
  // In the very moment the wait began: which came first can't be told, so it isn't taken as the later one.
  if (checks.endedAt === null || checks.endedAt <= wait.began || checks.at <= wait.began) return not("not-new");
  const state = checks.state === "passed" || checks.state === "failed" ? checks.state : "no-result";
  const counts = { passed: checks.passed, failed: checks.failed, excused: checks.excused, at: checks.at };
  const untold = counts.failed > counts.excused && !!source.untold?.(claim.project, wait.on.head, wait.on.branch, claim.session, wait.began);
  return { seen: { branch: wait.on.branch, commit: wait.on.head, state, ...counts, ...(untold && { untold }) }, unknown: null };
}

/** What the checks a wait is on came to, or null while that isn't known (`lookedAt`). */
export function seenChecks(db: Db, source: ChecksSource, wait: Wait): ChecksSeen | null {
  return lookedAt(db, source, wait).seen;
}

/**
 * Why a wait is due now, or null while it isn't. `time`: the time its holder gave has come, whatever was seen: that is
 * a question to the holder, and says nothing of what it started. `result`: before that, by what the checks came to.
 *
 * A failed check that is the branch's to correct doesn't make it due: development coordination tells the branch's
 * session of it itself, in the pass that finds it (src/development/ci.ts), and a wake-up for the wait as well would be
 * a second turn for one result. The time it gave still comes. Where it tells the session nothing more of it (`untold`:
 * the same commit failed again, or its corrections are used up), the wait is all that can.
 */
export function dueBy(wait: Wait, now: number, seen: ChecksSeen | null): "time" | "result" | null {
  if (now >= wait.until) return "time";
  return seen && (seen.failed === seen.excused || seen.untold) ? "result" : null;
}

export const RESULT_NOTED = "team-wait-result";

/**
 * Puts on record, once for each of a run's waits that came due by a result, that it did and by which: the engine's own
 * act, with the claim, the commit and what its checks came to. Ids and counts only, and never a branch's name. The
 * wake-up that follows is recorded as every wake-up is. Inside the caller's transaction.
 */
export function noteResults(db: Db, run: string, seen: (wait: Wait) => ChecksSeen | null, at: number): void {
  if (!keeps(db)) return;
  const open = db
    .prepare("SELECT w.* FROM team_waits w JOIN team_run_tasks t ON t.task = w.task AND t.run = ? WHERE w.ended IS NULL AND w.kind = 'ci' AND w.until > ?")
    .all(run, at) as Array<Record<string, unknown>>;
  for (const wait of open.map(waitOf)) {
    const found = seen(wait);
    if (!found || dueBy(wait, at, found) !== "result") continue;
    const subject = `wait:${wait.id}`;
    if (db.prepare("SELECT 1 FROM audit_log WHERE at >= ? AND action = ? AND subject = ?").get(wait.began, RESULT_NOTED, subject)) continue;
    const reason = `claim ${wait.claim}, commit ${found.commit}: ${found.passed} passed, ${found.failed} failed, ${found.excused} excused`;
    new AuditLog(db).record({ kind: "system", component: "team-waits" }, RESULT_NOTED, subject, found.state, reason, at);
  }
}
