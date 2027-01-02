// Team, milestone 6: what a run's worker said it is blocked on, and who is to act on it
// (docs/adr/0007-team-coordination-loop.md, "A blocked worker waits for somebody else"; docs/team.md).
//
// A worker that reported its claim blocked has nothing to do on that task until somebody else acts, so nothing asks
// it for anything (src/team-owes.ts). The run's leader is told of a blocker once. When it answered and the same
// blocker comes back, or when it was told of BLOCKERS_TOLD others already, the next one is the owner's to settle, and
// so is every one after it until the owner answers or approves another revision of the task. So blocked reports, and
// answers that change nothing, use a fixed number of turns, whatever words the reports are in.
//
// A blocker is one row (team_blockers, migration 44): the task, its revision, what was said and the task it names. What
// happened to it since is one row each (team_blockers_facts): each time the leader was told, each answer, and that it
// became the owner's to settle. All of it is written in the transaction of the event. Whether a worker waits, what the
// leader was told of and whose a blocker is are counted from those rows, so a telling or an answer that turns out never
// to have arrived takes only itself away. Reports, decisions, revisions and done tasks are WorkClaims' own
// transactions, and `follow` takes them in there. That the leader was told, or answered, storage records with the
// wake-up, the read or the message, so it counts who led the run at that moment. What is sent for the owner is recorded
// where every route hands over to a session (`ownerAnswered`). What is read now is only who leads the run, and which
// tasks wait for each other.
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
  state: "current" | "over";
  subject: string | null;
  renamed: number;
  claim: string;
  session: string;
  note: number;
  seq: number;
  at: number;
  done_before: number | null;
  circle: number;
  anew: number;
  news: number;
  first_seq: number;
}

/** What a worker waits for now. */
export interface Blocker {
  /** What the leader is told it by: "<claim>:<note>", a report that named it. The same blocker keeps its name. */
  subject: string;
  /** The task the report named, or null. */
  on: string | null;
  /** When it was reported last. */
  at: number;
  /** When it was reported first. */
  since: number;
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

const openOf = (db: Db, task: string) => db.prepare("SELECT * FROM team_blockers_waiting WHERE task = ?").get(task) as BlockerRow | undefined;

/** Whether the task's blockers at that revision are the owner's to settle now. */
const escalated = (db: Db, task: string, revision: number): boolean =>
  db.prepare("SELECT 1 FROM team_blockers_owners WHERE task = ? AND revision = ?").get(task, revision) !== undefined;

/**
 * The blockers of a task its leader was told of that were reported after the one the owner answered last: the leader's
 * allowance counts these.
 *
 * What came before what is told by the reports, which the ledger numbers, and never by the order the engine learned of
 * a telling and an answer in. The leader's client starts on a wake-up, the worker's client starts on the owner's
 * answer, and the engine hears of the two from different places in an order of its own. So a telling of the blocker
 * the owner answered, or of one before it, takes nothing from the allowance that answer began, whichever was recorded
 * first.
 */
const toldOf = (db: Db, task: string, revision: number): number[] =>
  (
    db
      .prepare(
        `SELECT DISTINCT blocker FROM team_blockers_tellings WHERE task = ?1 AND revision = ?2 AND report > (
           SELECT coalesce(max(report), 0) FROM team_blockers_facts WHERE task = ?1 AND revision = ?2 AND kind = 'answer' AND how IN ('o', 'd') AND state = 'stands')`,
      )
      .all(task, revision) as Array<{ blocker: number }>
  ).map((r) => Number(r.blocker));

/**
 * The answers to a blocker by the owner, or by a leader that had been told of it, by their ids: if it comes back, they
 * didn't settle it. A leader had been told of it if it was told of the report its answer was to, or of one before:
 * again by the reports and not by which of the two the engine recorded first.
 */
const settledOnce = (db: Db, row: BlockerRow): number[] =>
  (
    db
      .prepare(
        `SELECT a.id FROM team_blockers_facts a WHERE a.blocker = ?1 AND a.kind = 'answer' AND a.state = 'stands' AND a.report > ?2 AND (a.how <> 'm'
           OR EXISTS (SELECT 1 FROM team_blockers_tellings t WHERE t.blocker = ?1 AND t.report > ?2 AND t.report <= a.report)) ORDER BY a.id`,
      )
      .all(row.id, row.anew) as Array<{ id: number }>
  ).map((a) => Number(a.id));

const record = (db: Db, row: BlockerRow, task: string, fact: { kind: "answer" | "act"; how: string; ref: string; at: number }) =>
  db
    .prepare(
      "INSERT OR IGNORE INTO team_blockers_facts(task, revision, blocker, claim, report, note, kind, how, ref, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    )
    .run(task, row.revision, row.id, row.claim, row.seq, row.note, fact.kind, fact.how, fact.ref, fact.at);

/** Whether a session holds a task of a run whose Team rules are on and reported it blocked last. A plain read. */
export const reportedBlocked = (db: Db, session: string): boolean =>
  db.prepare("SELECT 1 FROM team_blockers b JOIN team_ruled_tasks rt ON rt.task = b.task WHERE b.state = 'current' AND b.session = ?").get(session) !==
  undefined;

/**
 * Something was handed over to a session for the owner, by whatever route: the owner's answer to each blocker it
 * reported last. `after`: the ledger's last event when it was sent, so a blocker reported after that isn't answered
 * by it, whatever the clock did in between. `follow`: it is on its way first, and its channel says what becomes of it
 * (`unsettledReplies`). One statement, which writes these rows and nothing
 * else, so it needs no transaction of WorkClaims'. Returns whether there were any.
 */
export const ownerAnswered = (db: Db, session: string, ref: string, after: number, at: number, follow: boolean): boolean =>
  Number(
    db
      .prepare(
        `INSERT OR IGNORE INTO team_blockers_facts(task, revision, blocker, claim, report, note, kind, how, ref, follow, state, at)
         SELECT b.task, b.revision, b.id, b.claim, b.seq, b.note, 'answer', 'o', ?, ?, ?, ? FROM team_blockers b JOIN team_ruled_tasks rt ON rt.task = b.task
          WHERE b.state = 'current' AND b.session = ? AND b.seq <= ?`,
      )
      // On its way ('sent') it counts for nothing.
      .run(ref, follow ? 1 : 0, follow ? "sent" : "stands", at, session, after).changes,
  ) > 0;

/**
 * The owner's replies that are on their way, with the id each one's channel gave it, while the Team rules hold for
 * their task: after that nobody asks. What becomes of one is its channel's word and nothing else (docs/adr/0007, "The
 * owner's reply"): it stands once the channel says the client started on it, and failed otherwise. Each statement below
 * asks for one that is still on its way, so what a reply became it stays, whoever says it again.
 */
export const unsettledReplies = (db: Db): Array<{ ref: string; receipt: string | null }> =>
  db.prepare("SELECT DISTINCT ref, receipt FROM team_blockers_facts WHERE follow = 1 AND task IN (SELECT task FROM team_ruled_tasks)").all() as Array<{
    ref: string;
    receipt: string | null;
  }>;
/** Its channel took it and gave it this id. Written once, so the engine that follows it need not be the one that sent it. */
export const replyReceipt = (db: Db, ref: string, receipt: string) =>
  db
    .prepare("UPDATE team_blockers_facts SET receipt = ? WHERE ref = ? AND receipt IS NULL AND state = 'sent' AND task IN (SELECT task FROM team_ruled_tasks)")
    .run(receipt, ref);
/**
 * Its channel says the client started on it: it stands, for good, and it happened now, or it came too late. Its record was written when it
 * was handed over, so it takes its place in the order of what happened, and its time, here: after what its leader was
 * told while it was on its way, as the answer by a message does, which is written when its client starts on it. All
 * of a reply's rows or none.
 */
export const replyArrived = (db: Db, ref: string, at: number) => {
  // It answers the report it was written for, if that is still what its session reported last. A session that has
  // reported again since, the same blocker or another, wasn't answered by it: then it answered nothing, as a message
  // doesn't whose client starts on it after a later report. So an answer never lands on a report, an escalation or an
  // allowance that came after it was written.
  const rows = db
    .prepare(
      `SELECT f.id, EXISTS (SELECT 1 FROM team_blockers b WHERE b.id = f.blocker AND b.state = 'current' AND b.seq = f.report) AS still
         FROM team_blockers_facts f WHERE f.ref = ? AND f.state = 'sent' AND f.task IN (SELECT task FROM team_ruled_tasks) ORDER BY f.id`,
    )
    .all(ref) as Array<{ id: number; still: number }>;
  if (!rows.length) return;
  const place = db.prepare(
    "UPDATE team_blockers_facts SET id = (SELECT max(id) + 1 FROM team_blockers_facts), at = max(at, ?), state = 'stands', follow = 0 WHERE id = ? AND state = 'sent'",
  );
  const late = db.prepare("UPDATE team_blockers_facts SET state = 'failed', follow = 0 WHERE id = ? AND state = 'sent'");
  db.exec("SAVEPOINT reply_arrived");
  try {
    for (const { id, still } of rows) {
      if (still) place.run(at, Number(id));
      else late.run(Number(id));
    }
    db.exec("RELEASE reply_arrived");
  } catch (error) {
    db.exec("ROLLBACK TO reply_arrived; RELEASE reply_arrived");
    throw error;
  }
};
/** It wasn't taken, was refused, or nobody can say that it arrived: it answered nothing. So did one that started after its session had reported again (`replyArrived`). */
export const replyFailed = (db: Db, ref: string) =>
  db
    .prepare("UPDATE team_blockers_facts SET state = 'failed', follow = 0 WHERE ref = ? AND state = 'sent' AND task IN (SELECT task FROM team_ruled_tasks)")
    .run(ref);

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
    if (!db.prepare("SELECT 1 FROM team_blockers WHERE task = ? AND claim = ? AND seq = ?").get(t.task, claim.id, last.seq)) reported(db, t, claim, last);
  } else {
    // The owner declined what the claim proposed: its worker is to go on, whatever it had reported meanwhile. Whoever
    // goes on by itself, or proposes the completion, no longer waits for what it had been blocked on.
    if (open && last?.outcome === "declined" && open.claim === claim?.id)
      record(db, open, t.task, { kind: "answer", how: "d", ref: `event:${last.seq}`, at: last.at });
    over(db, t.task);
  }
  open = openOf(db, t.task);
  if (!open) return;
  if (t.approved && Number(open.revision) !== t.revision) {
    record(db, open, t.task, { kind: "act", how: `r${t.revision}`, ref: `revision:${t.revision}:${open.seq}`, at: open.at });
    over(db, t.task);
  } else if (open.waits_on !== null) {
    const done = becameDone(db, open.waits_on)?.revision ?? null;
    // One that was done already when it was named settles nothing. If the same blocker comes back after this, that is
    // something new, and it is told again.
    if (done === null || done === (open.done_before === null ? null : Number(open.done_before))) return;
    record(db, open, t.task, { kind: "act", how: "s", ref: `done:${open.seq}`, at: open.at });
    db.prepare("UPDATE team_blockers SET state = 'over', subject = NULL, renamed = 0, anew = seq WHERE id = ?").run(open.id);
  }
}

const over = (db: Db, task: string) => db.prepare("UPDATE team_blockers SET state = 'over' WHERE task = ? AND state = 'current'").run(task);

/** The claim's report that it is blocked, which hasn't been taken in yet. */
function reported(db: Db, t: Task, claim: Claim, event: { seq: number; at: number; revision: number }): void {
  // Each such report leaves one note, so the last of them is this one's.
  const note = db
    .prepare("SELECT seq, blocker, blocked_on AS waitsOn FROM work_claim_notes WHERE claim = ? AND progress = 'blocked' ORDER BY seq DESC LIMIT 1")
    .get(claim.id) as { seq: number; blocker: string | null; waitsOn: string | null };
  const said = wordsOf(note.blocker ?? "");
  const rows = db.prepare("SELECT * FROM team_blockers WHERE task = ? AND revision = ?").all(t.task, event.revision) as unknown as BlockerRow[];
  const before = rows.find((r) => r.said === said && r.waits_on === note.waitsOn);
  const waited = before !== undefined && openOf(db, t.task)?.id === before.id;
  over(db, t.task);
  // An answer didn't settle it: the owner's, or one of a leader that had been told of it.
  const answers = before !== undefined && !waited ? settledOnce(db, before) : [];
  const back = answers.length > 0;
  const told = toldOf(db, t.task, event.revision);
  const already = escalated(db, t.task, event.revision);
  const counted = !told.includes(Number(before?.id)) && told.length >= BLOCKERS_TOLD;
  const owners = already || back || counted;
  // `ground` records which answers didn't settle it, where that is why. What is the owner's already stays so until the
  // owner's answer arrives, and an answer that arrived stays one: so one record is enough, and nothing is taken back.
  if (owners && !already)
    db.prepare(
      "INSERT OR IGNORE INTO team_blockers_facts(task, revision, claim, report, note, kind, ref, at, ground) VALUES (?, ?, ?, ?, ?, 'escalated', ?, ?, ?)",
    ).run(t.task, event.revision, claim.id, event.seq, note.seq, `event:${event.seq}`, event.at, counted ? null : JSON.stringify(answers));
  const name = `${claim.id}:${Number(note.seq)}`;
  const done = note.waitsOn === null ? null : (becameDone(db, note.waitsOn)?.revision ?? null);
  if (!before) {
    const news = !owners && rows.filter((r) => r.news).length < BLOCKERS_TOLD ? 1 : 0;
    db.prepare(
      `INSERT INTO team_blockers(run, task, revision, said, waits_on, state, subject, claim, session, note, seq, at, done_before, news, first_seq)
       VALUES (?, ?, ?, ?, ?, 'current', ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(t.run, t.task, event.revision, said, note.waitsOn, name, claim.id, claim.session, note.seq, event.seq, event.at, done, news, event.seq);
    return;
  }
  const missed = !waited && !before.renamed && missedBy(db, t.run, before.subject);
  db.prepare(
    "UPDATE team_blockers SET state = 'current', subject = ?, renamed = ?, claim = ?, session = ?, note = ?, seq = ?, at = ?, done_before = ? WHERE id = ?",
  ).run(missed ? name : (before.subject ?? name), missed ? 1 : before.renamed, claim.id, claim.session, note.seq, event.seq, event.at, done, before.id);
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

/** The session of the designation that leads a run now, or null. */
const leaderOf = (db: Db, designation: string | null): string | null =>
  (db.prepare("SELECT session FROM work_designations WHERE id = ? AND state = 'live'").get(designation) as { session: string } | undefined)?.session ?? null;

/** Whether the holder of a run's task waits for somebody else now. */
export const waitsOnBlocker = (db: Db, t: Task): boolean => Number(openOf(db, t.task)?.revision ?? 0) === t.revision;

/** Why an open blocker isn't the leader's to act on, whatever it waits for: the owner's since answers didn't settle it, or nobody else leads the run. */
function notLeaders(db: Db, t: Task, row: BlockerRow): "answered" | "no-leader" | null {
  if (escalated(db, t.task, Number(row.revision))) return "answered";
  const led = leaderOf(db, t.leader);
  return led === null || led === row.session ? "no-leader" : null;
}

/**
 * Whether a task's holder waits for another task, and the leader could act on that if the two didn't wait for each
 * other: for whose a circle is (src/team-circles.ts). Null: it waits for no other task by a blocker.
 */
export function leaderCould(db: Db, t: Task): boolean | null {
  const row = openOf(db, t.task);
  return row?.waits_on == null ? null : Number(row.revision) === t.revision && notLeaders(db, t, row) === null;
}

/** What the holder of a run's task waits for now, or null: it isn't blocked, or somebody acted on it since. */
export function blockerOf(db: Db, t: Task): Blocker | null {
  const row = openOf(db, t.task);
  if (!row || Number(row.revision) !== t.revision) return null;
  const why = Number(row.circle) ? "circular" : notLeaders(db, t, row);
  return {
    subject: row.subject as string,
    on: row.waits_on,
    at: Number(row.at),
    since: Number((db.prepare("SELECT at FROM work_events WHERE seq = ?").get(row.first_seq) as { at: number } | undefined)?.at ?? row.at),
    to: why === null ? "run-leader" : why === "no-leader" ? "nobody" : "owner",
    why,
  };
}

/**
 * Whether the leader's answer to a task's blocker is written and waits for the worker's turn to end, or for its
 * get_replies. It hasn't reached the worker, so the blocker isn't answered yet. But it comes by itself: until then
 * neither the leader nor the owner has anything to do.
 */
export const answerWaits = (db: Db, task: string): boolean =>
  db
    .prepare(
      `SELECT 1 FROM team_blockers b
         JOIN agent_messages m ON m.state = 'retrievable' AND b.seq <= (SELECT after FROM team_blockers_written WHERE message = m.id)
          AND m.to_agent || ':' || m.to_session = b.session
          AND EXISTS (SELECT 1 FROM team_blockers_written_as w WHERE w.message = m.id AND w.blocker = b.id)
        WHERE b.task = ? AND b.state = 'current'`,
    )
    .get(task) !== undefined;

/**
 * The latest blocker of a claim somebody acted on: the event that recorded the report, a name for what was done about
 * it, and when that reached the session, where it was a message, which begins a turn of its own.
 */
export function actedOn(db: Db, claim: string): { seq: number; name: string; how: string; message: number | null } | null {
  const row = db
    .prepare(
      "SELECT note || how AS name, report, how, at FROM team_blockers_facts WHERE claim = ? AND kind IN ('answer', 'act') AND state = 'stands' ORDER BY report DESC, id LIMIT 1",
    )
    .get(claim) as { name: string; report: number; how: string; at: number } | undefined;
  return row ? { seq: Number(row.report), name: row.name, how: row.how, message: row.how === "m" || row.how === "o" ? Number(row.at) : null } : null;
}

/** Who acted on what a blocked claim's holder waited for, or null while it waits: the leader or the owner, the task it named, or the task's new revision. */
export function answeredBy(db: Db, t: Task, claim: string): "run-leader" | "owner" | "task-done" | "new-revision" | null {
  const how = waitsOnBlocker(db, t) ? undefined : actedOn(db, claim)?.how;
  if (how === undefined) return null;
  return how === "m" ? "run-leader" : how === "s" ? "task-done" : how.startsWith("r") ? "new-revision" : "owner";
}

/** Whether a claim named a blocker after that event that was new, and the leader's to hear of: at most BLOCKERS_TOLD for each revision of a task are. */
export const newsOf = (db: Db, claim: string, after: number): boolean =>
  db.prepare("SELECT 1 FROM team_blockers WHERE claim = ? AND news = 1 AND first_seq > ?").get(claim, after) !== undefined;

/** The task a wake-up's cause names is what an answer of list_tasks showed: these words, waiting for that task. */
export function sameBlocker(db: Db, subject: string, shown: { blocker: string; cut: boolean; on: string | null | undefined }): boolean {
  const row = db.prepare("SELECT said, waits_on FROM team_blockers WHERE subject = ?").get(subject) as Pick<BlockerRow, "said" | "waits_on"> | undefined;
  if (!row) return false;
  const said = wordsOf(shown.blocker);
  // Undefined: it names a task the reader can't see.
  return (shown.cut ? row.said.startsWith(said) : row.said === said) && (shown.on === undefined ? row.waits_on !== null : row.waits_on === shown.on);
}

/** Whether what a claim proposed is on its way through a review: a pending proposal that no verdict that counts is against. */
export type UnderReview = (claim: string) => boolean;

/**
 * Records whether the task a blocker names waits for this one now, and that is the owner's to break. `leaders`: the
 * circle the task waits in is its leader's first (src/team-circles.ts), so its blocker is like any other. For the
 * transaction of anything that can change that.
 */
export function markCircle(db: Db, task: string, underReview: UnderReview, leaders: boolean): void {
  const row = db.prepare("SELECT id, waits_on, circle FROM team_blockers WHERE task = ? AND state = 'current'").get(task) as
    | Pick<BlockerRow, "id" | "waits_on" | "circle">
    | undefined;
  if (!row) return;
  const circle = !leaders && circleOf(db, task, underReview, row.waits_on) ? 1 : 0;
  if (circle !== Number(row.circle)) db.prepare("UPDATE team_blockers SET circle = ? WHERE id = ?").run(circle, row.id);
}

type Waits = (task: string) => Array<{ id: string; at: number }>;
/**
 * What a task waits for now: each dependency that isn't done, and the task its worker named, unless what the worker
 * proposed is on its way through a review.
 */
function waitsNow(db: Db, underReview: UnderReview): { next: Waits; open(task: string): boolean } {
  const waits = db.prepare(
    `SELECT d.value AS id, 0 AS at, NULL AS claim FROM work_tasks t, json_each(t.body, '$.dependencies') d WHERE t.id = ?1 AND json_extract(t.body, '$.status') <> 'done'
     UNION ALL SELECT b.waits_on, b.at, b.claim FROM team_blockers_waiting b WHERE b.task = ?1 AND b.waits_on IS NOT NULL`,
  );
  const notDone = db.prepare("SELECT 1 FROM work_tasks WHERE id = ? AND json_extract(body, '$.status') <> 'done'");
  const open = (id: string) => notDone.get(id) !== undefined;
  return {
    open,
    next: (id) => (waits.all(id) as Array<{ id: string; at: number; claim: string | null }>).filter((w) => open(w.id) && !(w.claim && underReview(w.claim))),
  };
}

/** Every task that waits for this one and that this one waits for, directly or through others, with itself, by their ids; none where it is in no circle. */
export function circleMembers(db: Db, task: string, underReview: UnderReview): string[] {
  const { next } = waitsNow(db, underReview);
  const from = new Map<string, string[]>();
  const reached = new Set([task]);
  for (const id of reached)
    for (const w of next(id)) {
      from.set(w.id, [...(from.get(w.id) ?? []), id]);
      reached.add(w.id);
    }
  const members = new Set([task]);
  for (const id of members) for (const before of from.get(id) ?? []) members.add(before);
  return members.size > 1 ? [...members].sort() : [];
}

/**
 * The tasks that wait for each other through this one, or null: it waits for a task (`on`, or any it waits for now)
 * that waits, directly or through others, for it. None of them goes on until somebody breaks that.
 */
export function circleOf(db: Db, task: string, underReview: UnderReview, on?: string | null): { at: number } | null {
  const { next, open } = waitsNow(db, underReview);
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
  for (const w of on === undefined ? next(task) : on !== null && open(on) ? [{ id: on, at: 0 }] : []) {
    const found = walk(w.id, Number(w.at));
    if (found) return found;
  }
  return null;
}
