// Team, milestone 6: what a run's worker said it is blocked on, and who is to act on it
// (docs/adr/0007-team-coordination-loop.md, "A blocked worker waits for somebody else"; docs/team.md).
//
// A worker that reported its claim blocked has nothing to do on that task until somebody else acts, so nothing asks
// it for anything (src/team-owes.ts). The run's leader is told of a blocker once. When it answered and the same
// blocker comes back, or when it was told of BLOCKERS_TOLD others already, the next one is the owner's to settle, and
// so is every one after it until the owner answers or approves another revision of the task. So blocked reports, and
// answers that change nothing, use a fixed number of turns, whatever words the reports are in.
//
// A blocker is one row (team_blockers, migration 44): the task, its revision, what was said and the task it names. The
// row is written in the transaction of each event and never worked out again from what happened before. A report, a
// decision on a proposal, another revision and a task that is done are WorkClaims' own transactions, and `follow`
// takes them in there. That the leader was told, and that a message answered, storage records itself with the wake-up,
// the read or the message that did it: so it counts who led the run at that moment, whoever leads it later. What is
// read now is only who leads the run, and which tasks wait for each other.
import type { Db } from "./db.ts";
import { becameDone } from "./working-state.ts";

/**
 * How many different blockers of a task its leader is told of, until the owner answers one or approves another
 * revision. Two, as with change requests: what two answers didn't settle is the owner's.
 */
const BLOCKERS_TOLD = 2;

/** A run's task at the revision the owner approved, or at a later one that waits for approval. */
interface Task {
  task: string;
  run: string;
  revision: number;
  approved: boolean;
  /** The designation that leads the run now, or null. */
  leader: string | null;
}
interface Claim {
  id: string;
  session: string;
}

interface BlockerRow {
  id: number;
  revision: number;
  said: string;
  waits_on: string | null;
  state: "open" | "answered" | "ended";
  subject: string | null;
  renamed: number;
  claim: string;
  session: string;
  note: number;
  seq: number;
  at: number;
  done_before: number | null;
  told_at: number | null;
  counted: number;
  escalated: number;
  news: number;
  answered_once: number;
}

/** What a worker waits for now. */
export interface Blocker {
  /** What the leader is told it by: "<claim>:<note>", a report that named it. The same blocker keeps its name. */
  subject: string;
  /** The task the report named, or null. */
  on: string | null;
  /** When it was reported last. */
  at: number;
  /**
   * Who is to act on it. `owner`: the leader answered and it came back, or was told of others before (`answered`), or
   * the task it names waits for this one (`circular`). `nobody`: the run has no leader but the worker itself.
   */
  to: "run-leader" | "owner" | "nobody";
  /** Why it isn't the leader's, as the owner's list says it. */
  why: "answered" | "circular" | "no-leader" | null;
}

/** One blocker, however it is spaced, cased or punctuated. */
export const wordsOf = (blocker: string) =>
  blocker
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();

const openOf = (db: Db, task: string) => db.prepare("SELECT * FROM team_blockers WHERE task = ? AND state = 'open'").get(task) as BlockerRow | undefined;

/**
 * Takes in what happened to a run's task since: a report that opens a blocker or takes the place of one, the claim that
 * ended, the owner's word on what it proposed, another approved revision, or the task it waited for being done. For
 * the transaction of the event, and safe to ask again: it writes only what isn't written yet. `claim`: the one that
 * is active, if any.
 */
export function followBlockers(db: Db, t: Task, claim: Claim | null): void {
  // The last thing the claim said of its own progress. A refused call is recorded as well, and said nothing.
  const last = claim
    ? (db
        .prepare(
          `SELECT seq, at, outcome, revision FROM work_events WHERE task = ?1 AND claim = ?2 AND (
             (action = 'report' AND outcome IN ('in_progress', 'blocked')) OR (action = 'propose' AND outcome = 'pending')
             OR (action = 'proposal-close' AND outcome = 'declined' AND json_extract(actor, '$.kind') = 'owner')) ORDER BY seq DESC LIMIT 1`,
        )
        .get(t.task, claim.id) as { seq: number; at: number; outcome: string; revision: number } | undefined)
    : undefined;
  let open = openOf(db, t.task);
  if (claim && last?.outcome === "blocked") {
    if (!db.prepare("SELECT 1 FROM team_blockers WHERE task = ? AND claim = ? AND seq = ?").get(t.task, claim.id, last.seq)) reported(db, t, claim, last, open);
  } else if (open) {
    // The owner declined what the claim proposed: its worker is to go on, whatever it had reported meanwhile. Whoever
    // goes on by itself, or proposes the completion, no longer waits for what it had been blocked on.
    if (last?.outcome === "declined" && open.claim === claim?.id) {
      acted(db, open, "d");
      db.prepare("UPDATE team_blockers SET escalated = 0, counted = 0, answered_once = max(answered_once, id = ?) WHERE task = ? AND revision = ?").run(
        open.id,
        t.task,
        open.revision,
      );
    } else ended(db, open);
  }
  open = openOf(db, t.task);
  if (!open) return;
  if (t.approved && Number(open.revision) !== t.revision) acted(db, open, `r${t.revision}`);
  else if (open.waits_on !== null) {
    const done = becameDone(db, open.waits_on)?.revision ?? null;
    // One that was done already when it was named settles nothing. If the same blocker comes back after this, that is
    // something new, and it is told again.
    if (done === null || done === (open.done_before === null ? null : Number(open.done_before))) return;
    acted(db, open, "s");
    db.prepare("UPDATE team_blockers SET subject = NULL, renamed = 0, told_at = NULL, answered_once = 0 WHERE id = ?").run(open.id);
  }
}

/** The claim's report that it is blocked, which hasn't been taken in yet. */
function reported(db: Db, t: Task, claim: Claim, event: { seq: number; at: number; revision: number }, open: BlockerRow | undefined): void {
  // Each such report leaves one note, so the last of them is this one's.
  const note = db
    .prepare("SELECT seq, blocker, blocked_on AS waitsOn FROM work_claim_notes WHERE claim = ? AND progress = 'blocked' ORDER BY seq DESC LIMIT 1")
    .get(claim.id) as { seq: number; blocker: string | null; waitsOn: string | null };
  const said = wordsOf(note.blocker ?? "");
  const rows = db.prepare("SELECT * FROM team_blockers WHERE task = ? AND revision = ?").all(t.task, event.revision) as unknown as BlockerRow[];
  const before = rows.find((r) => r.said === said && r.waits_on === note.waitsOn);
  if (open && open.id !== before?.id) ended(db, open);
  // An answer didn't settle it: the owner's, or one of a leader that had been told of it.
  const back = !!before?.answered_once && before.state !== "open";
  const used = rows.filter((r) => r.counted).length;
  const owners = rows.some((r) => r.escalated) || back || (!before?.counted && used >= BLOCKERS_TOLD) ? 1 : 0;
  const name = `${claim.id}:${Number(note.seq)}`;
  const done = note.waitsOn === null ? null : (becameDone(db, note.waitsOn)?.revision ?? null);
  if (!before) {
    const news = !owners && rows.filter((r) => r.news).length < BLOCKERS_TOLD ? 1 : 0;
    db.prepare(
      `INSERT INTO team_blockers(run, task, revision, said, waits_on, state, subject, claim, session, note, seq, at, done_before, escalated, news, first_at)
       VALUES (?, ?, ?, ?, ?, 'open', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(t.run, t.task, event.revision, said, note.waitsOn, name, claim.id, claim.session, note.seq, event.seq, event.at, done, owners, news, event.at);
    return;
  }
  const missed = before.state !== "open" && !before.renamed && missedBy(db, t.run, before.subject);
  db.prepare(
    `UPDATE team_blockers SET state = 'open', subject = ?, renamed = ?, claim = ?, session = ?, note = ?, seq = ?, at = ?, done_before = ?, escalated = ?${
      before.claim === claim.id ? "" : ", act = NULL, act_seq = NULL, act_at = NULL, answer = NULL"
    } WHERE id = ?`,
  ).run(
    missed ? name : (before.subject ?? name),
    missed ? 1 : before.renamed,
    claim.id,
    claim.session,
    note.seq,
    event.seq,
    event.at,
    done,
    owners || before.escalated,
    before.id,
  );
}

/**
 * Whether a wake-up went to the leader for a blocker and the read that answered it showed another, reported meanwhile.
 * Then the leader hasn't seen this one, and hears of it once more by another name.
 */
const missedBy = (db: Db, run: string, subject: string | null): boolean =>
  db
    .prepare(
      `SELECT 1 FROM team_wake_causes c JOIN team_wakes w ON w.id = c.wake
        WHERE c.run = ? AND c.reason = 'task-blocked' AND c.subject = ? AND c.state = 'sent' AND w.state = 'answered'`,
    )
    .get(run, subject) !== undefined;

const ended = (db: Db, row: BlockerRow) => db.prepare("UPDATE team_blockers SET state = 'ended' WHERE id = ?").run(row.id);

/** Somebody acted on it, in a way that is no message: its worker is asked again, for that. */
const acted = (db: Db, row: BlockerRow, how: string) =>
  db.prepare("UPDATE team_blockers SET state = 'answered', act = note || ?, act_seq = seq, act_at = NULL, answer = NULL WHERE id = ?").run(how, row.id);

/** The session of the designation that leads a run now, or null. */
const leaderOf = (db: Db, designation: string | null): string | null =>
  (db.prepare("SELECT session FROM work_designations WHERE id = ? AND state = 'live'").get(designation) as { session: string } | undefined)?.session ?? null;

/** Whether the holder of a run's task waits for somebody else now. */
export const waitsOnBlocker = (db: Db, t: Task): boolean => Number(openOf(db, t.task)?.revision ?? 0) === t.revision;

/** What the holder of a run's task waits for now, or null: it isn't blocked, or somebody acted on it since. */
export function blockerOf(db: Db, t: Task): Blocker | null {
  const row = openOf(db, t.task);
  if (!row || Number(row.revision) !== t.revision) return null;
  const led = leaderOf(db, t.leader);
  const why = circleOf(db, t.task, row.waits_on)
    ? "circular"
    : db.prepare("SELECT 1 FROM team_blockers WHERE task = ? AND revision = ? AND escalated = 1").get(t.task, row.revision)
      ? "answered"
      : led === null || led === row.session
        ? "no-leader"
        : null;
  return {
    subject: row.subject as string,
    on: row.waits_on,
    at: Number(row.at),
    to: why === null ? "run-leader" : why === "no-leader" ? "nobody" : "owner",
    why,
  };
}

/**
 * The latest blocker of a claim somebody acted on: the event that recorded the report, a name for what was done about
 * it, and when that reached the session, where it was a message, which begins a turn of its own.
 */
export function actedOn(db: Db, claim: string): { seq: number; name: string; message: number | null } | null {
  const row = db.prepare("SELECT act, act_seq, act_at FROM team_blockers WHERE claim = ? AND act IS NOT NULL ORDER BY act_seq DESC LIMIT 1").get(claim) as
    | { act: string; act_seq: number; act_at: number | null }
    | undefined;
  return row ? { seq: Number(row.act_seq), name: row.act, message: row.act_at === null ? null : Number(row.act_at) } : null;
}

/** Whether a claim named a blocker since then that was new, and the leader's to hear of: at most BLOCKERS_TOLD for each revision of a task are. */
export const newsOf = (db: Db, claim: string, since: number): boolean =>
  db.prepare("SELECT 1 FROM team_blockers WHERE claim = ? AND news = 1 AND first_at >= ?").get(claim, since) !== undefined;

/** The task a wake-up's cause names is what an answer of list_tasks showed: these words, waiting for that task. */
export function sameBlocker(db: Db, subject: string, shown: { blocker: string; cut: boolean; on: string | null | undefined }): boolean {
  const row = db.prepare("SELECT said, waits_on FROM team_blockers WHERE subject = ?").get(subject) as Pick<BlockerRow, "said" | "waits_on"> | undefined;
  if (!row) return false;
  const said = wordsOf(shown.blocker);
  // Undefined: it names a task the reader can't see.
  return (shown.cut ? row.said.startsWith(said) : row.said === said) && (shown.on === undefined ? row.waits_on !== null : row.waits_on === shown.on);
}

/**
 * The tasks that wait for each other through this one, or null: it waits for a task (`on`, or any it waits for now)
 * that waits, directly or through others, for it. None of them goes on until somebody breaks that. A task waits for
 * each dependency that isn't done, and for the task its worker named, unless what the worker proposed is on its way
 * through a review.
 */
export function circleOf(db: Db, task: string, on?: string | null): { at: number } | null {
  const waits = db.prepare(
    `SELECT d.value AS id, 0 AS at FROM work_tasks t, json_each(t.body, '$.dependencies') d WHERE t.id = ?1 AND json_extract(t.body, '$.status') <> 'done'
     UNION ALL SELECT b.waits_on, b.at FROM team_blockers b
      WHERE b.task = ?1 AND b.state = 'open' AND b.waits_on IS NOT NULL AND NOT EXISTS (SELECT 1 FROM work_proposals p WHERE p.claim = b.claim AND p.state = 'pending'
        AND NOT EXISTS (SELECT 1 FROM work_reviews v WHERE v.proposal = p.id AND v.state = 'changes-requested'))`,
  );
  const open = db.prepare("SELECT 1 FROM work_tasks WHERE id = ? AND json_extract(body, '$.status') <> 'done'");
  const next = (id: string) => (waits.all(id) as Array<{ id: string; at: number }>).filter((w) => open.get(w.id));
  const seen = new Set<string>();
  const walk = (id: string, at: number): { at: number } | null => {
    if (id === task) return { at };
    if (seen.has(id)) return null;
    seen.add(id);
    for (const w of next(id)) {
      const found = walk(w.id, Math.max(at, Number(w.at)));
      if (found) return found;
    }
    return null;
  };
  for (const w of on === undefined ? next(task) : on !== null && open.get(on) ? [{ id: on, at: 0 }] : []) {
    const found = walk(w.id, Number(w.at));
    if (found) return found;
  }
  return null;
}
