// Team, milestone 6: what a run's worker said it is blocked on, and whether anybody has acted on it
// (docs/adr/0007-team-coordination-loop.md, "A blocked worker waits for somebody else"; docs/team.md).
//
// A worker that reported its claim blocked has nothing to do on that task until somebody else acts, so nothing asks
// it for anything (src/team-owes.ts). The run's leader is told of a blocker once. When it answered and the same
// blocker comes back, or when it was told of BLOCKERS_TOLD others already, the next one is the owner's to settle and
// not the leader's again. So blocked reports, and answers that change nothing, use a fixed number of turns, whatever
// words the reports are in.
//
// Everything here is read from the ledger each time: the claim's reports in the order it recorded them, the messages
// that reached the session, the task's revisions, and the task a report named. Nothing is stored for it.
import type { Db } from "./db.ts";
import { becameDone } from "./working-state.ts";

/**
 * How many different blockers of one claim its leader is told of, until the task is changed or the task a report
 * named is done. Two, as with change requests: what two answers didn't settle is the owner's.
 */
const BLOCKERS_TOLD = 2;
/** A message its recipient has, or gets without anybody's decision. */
const REACHED = ["accepted", "queued", "observed", "uncertain", "retrievable", "retrieved"];

/** The claim asked about, with the revision the owner approved its task at. */
export interface Holding {
  id: string;
  session: string;
  revision: number;
}
/** The same, with the session that leads the run now, if any. */
interface Led extends Holding {
  leader: string | null;
}

/** What a worker waits for now. */
export interface Blocker {
  /** What the leader is told it by: "<claim>:<note>", the report that first named it. The same blocker keeps its name. */
  subject: string;
  /** The task the report named, or null. */
  on: string | null;
  /** When it was reported. */
  at: number;
  /**
   * Who is to act on it. `owner`: the leader answered and it came back, or was told of others before. `nobody`: the
   * run has no leader but the worker itself.
   */
  to: "run-leader" | "owner" | "nobody";
}

export interface Blockers {
  /** What the worker waits for now, or null: it isn't blocked, it proposed its completion since, or somebody acted. */
  now: Blocker | null;
  /**
   * The latest blocker somebody acted on: the event that recorded the report, a name for what was done about it, and
   * when, where that was a message, which begins a turn of its own.
   */
  answered: { seq: number; name: string; message: number | null } | null;
  /** The claim's reports in order, and which of them told the run something: a blocker reported again didn't. */
  reports: Array<{ at: number; blocked: boolean; news: boolean }>;
}

/** What of a claim's events is read. A refused call is recorded as well, and left no note. */
const COUNTED = "('report', 'note'), ('report', 'in_progress'), ('report', 'blocked'), ('propose', 'pending'), ('proposal-close', 'declined')";
interface Row {
  seq: number;
  at: number;
  action: "report" | "propose" | "proposal-close";
  outcome: string;
  revision: number;
  owner: number;
  note: number | null;
  blocker: string | null;
  waitsOn: string | null;
}

/** One blocker, however it is spaced, cased or punctuated. */
const keyOf = (row: Row) =>
  JSON.stringify([
    row.waitsOn,
    String(row.blocker ?? "")
      .toLowerCase()
      .replace(/[^\p{L}\p{N}]+/gu, " ")
      .trim(),
  ]);

/** What the holder of a run's task has said it is blocked on, and what came of it. */
export function blockersOf(db: Db, run: string, claim: Holding): Blockers {
  const leader = db.prepare("SELECT d.session FROM team_runs r JOIN work_designations d ON d.id = r.leader AND d.state = 'live' WHERE r.id = ?").get(run) as
    | { session: string }
    | undefined;
  const of: Led = { ...claim, leader: leader?.session ?? null };
  // Each report writes one note and one event, so the claim's nth report is its nth note.
  const rows = db
    .prepare(
      `SELECT e.*, n.seq AS note, n.blocker, n.blocked_on AS waitsOn FROM (
         SELECT seq, at, action, outcome, revision, json_extract(actor, '$.kind') = 'owner' AS owner,
           row_number() OVER (PARTITION BY action ORDER BY seq) AS nth
         FROM work_events WHERE claim = ?1 AND (action, outcome) IN (VALUES ${COUNTED})
       ) e LEFT JOIN work_claim_notes n ON e.action = 'report' AND n.claim = ?1 AND n.seq = e.nth ORDER BY e.seq`,
    )
    .all(of.id) as unknown as Row[];
  const reports: Blockers["reports"] = [];
  if (!rows.some((r) => r.outcome === "blocked")) return { now: null, answered: null, reports: rows.filter((r) => r.action === "report").map(told) };

  /** The blockers since the task last changed: each by its first note, and whether an answer came after it. */
  const stretch = new Map<string, { note: number; answered: boolean }>();
  let owners = false;
  let open: (Row & { first: number }) | null = null;
  let answered: Blockers["answered"] = null;
  /** What somebody did about the open blocker before then, if anything. What leaves the others behind it begins a new stretch. */
  const settle = (until: { at: number; revision: number; declined?: boolean }): boolean => {
    if (!open) return false;
    const reached = (from: string | null) => message(db, of.session, from, (open as Row).at, until.at);
    const leader = owners || of.leader === of.session ? null : of.leader;
    const [changed, done] = [until.revision !== Number(open.revision), open.waitsOn !== null && doneBetween(db, open.waitsOn, open.at, until.at)];
    const [said, heard] = changed || done || until.declined ? [null, null] : [reached(null), leader === null ? null : reached(leader)];
    const how = changed ? `r${until.revision}` : done ? "s" : until.declined ? "d" : said !== null ? "o" : heard !== null ? "m" : null;
    if (how === null) return false;
    if (changed || done) {
      stretch.clear();
      owners = false;
    } else for (const b of stretch.values()) b.answered = true;
    answered = { seq: Number(open.seq), name: `${open.note}${how}`, message: said ?? heard };
    return true;
  };
  for (const row of rows) {
    if (row.action === "proposal-close") {
      // The owner declined what the claim proposed: its worker is to go on, whatever it had reported meanwhile.
      if (Number(row.owner) && settle({ at: Number(row.at), revision: Number(row.revision), declined: true })) open = null;
      continue;
    }
    if (row.action === "report" && row.outcome === "note") {
      reports.push(told(row));
      continue;
    }
    settle({ at: Number(row.at), revision: Number(row.revision) });
    open = null;
    // Whoever proposes the completion waits for its review, and no longer for what it had been blocked on.
    if (row.action === "propose") continue;
    if (row.outcome !== "blocked") {
      reports.push(told(row));
      continue;
    }
    const key = keyOf(row);
    const before = stretch.get(key);
    owners ||= before ? before.answered : stretch.size >= BLOCKERS_TOLD;
    if (!before) stretch.set(key, { note: Number(row.note), answered: false });
    reports.push({ at: Number(row.at), blocked: true, news: !before && !owners });
    open = { ...row, first: before?.note ?? Number(row.note) };
  }
  if (!open || settle({ at: Number.MAX_SAFE_INTEGER, revision: of.revision })) return { now: null, answered, reports };
  const { first, waitsOn, at } = open as Row & { first: number };
  const led = of.leader !== null && of.leader !== of.session;
  return {
    now: { subject: `${of.id}:${first}`, on: waitsOn, at: Number(at), to: owners ? "owner" : led ? "run-leader" : "nobody" },
    answered,
    reports,
  };
}

const told = (row: Row) => ({ at: Number(row.at), blocked: false, news: true });

/** When a message of that session, or of the owner (null), came to a session in that time, or null. */
function message(db: Db, to: string, from: string | null, since: number, until: number): number | null {
  const { at } = db
    .prepare(
      `SELECT min(created_at) AS at FROM agent_messages WHERE to_agent = ?1 AND to_session = ?2 AND created_at >= ?3 AND created_at < ?4
         AND state IN (SELECT value FROM json_each(?5))
         AND CASE WHEN ?6 IS NULL THEN json_extract(from_principal, '$.kind') = 'user' ELSE from_agent || ':' || from_session = ?6 END`,
    )
    .get(...endpoint(to), since, until, JSON.stringify(REACHED), from) as { at: number | null };
  return at === null ? null : Number(at);
}
const endpoint = (session: string): [agent: string, id: string] => [session.slice(0, session.indexOf(":")), session.slice(session.indexOf(":") + 1)];

/** Whether a task is done now, and became so in that time. One that was done already when it was named settles nothing. */
function doneBetween(db: Db, task: string, from: number, until: number): boolean {
  const done = becameDone(db, task);
  return done !== null && done.at >= from && done.at <= until;
}
