// A turn that may be stuck (docs/team.md, "Unfinished work").
//
// A session in a turn is left alone: it isn't woken, and nothing it has to do is raised or listed until the turn ends.
// A turn ends by its log or its client's word. A client that says it is in the turn, and a session that waits on a
// question nobody sees or on a tool that hangs, would keep a task of the run in that state without end. So once a turn
// has shown no sign of work for TEAM_DEFAULTS.quietTurnMs, the tasks that wait for its session are listed: for the
// owner, and once for the run's leader.
//
// That is all it does. Nothing is ended, interrupted or sent to the session, and nobody is named in its place: it may
// still be working. The listing is over with the next sign of work, when the turn ends, or when the session has nothing
// more to do for the task. A sign of work is the turn's beginning, something new in the session's log or in a file
// beside it, a call to Agent Connector, and a message it sent. Its client's word is none: that is what is in doubt. A
// session that said it waits for something it started (src/team-waits.ts) is given the same time from when that is due.
import { TEAM_DEFAULTS } from "./api-types.ts";
import type { Db } from "./db.ts";
import type { Owed } from "./team-owes.ts";
import type { TeamWorkHost } from "./team-work.ts";

const kept = new WeakSet<Db>();
/** Whether this ledger has a place for quiet turns. One opened at an earlier version has none, and nothing is listed by them. */
function keeps(db: Db): boolean {
  if (kept.has(db)) return true;
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'team_quiet_turns'").get()) return false;
  kept.add(db);
  return true;
}

interface Row {
  seq: number;
  run: string;
  task: string;
  session: string;
  turn: number;
  held: number;
  sign: number;
  at: number;
}

/** What a session has to do for a task of the run, and isn't kept from for good. */
const does = (owed: readonly Owed[], of: { task: string; session: string }) =>
  owed.find((o) => o.task === of.task && o.session === of.session && o.stop?.how !== "no");

/**
 * The session's last turn while it is open and its client wasn't found idle, with the last sign of work in it, or null.
 * `since`: one with a sign of work later than that is of no interest, and is null as well. Nearly every turn is, by its
 * log alone: the ledger's own records are looked through only for the others.
 */
function openTurn(db: Db, session: string, since = Number.POSITIVE_INFINITY): { turn: number; sign: number } | null {
  const row = db
    .prepare(
      `SELECT t.id AS turn, t.ended IS NULL AND t.idle_at IS NULL AS open, max(t.started_at,
                coalesce((SELECT updated_at FROM sessions WHERE key = ?1), 0),
                coalesce((SELECT max(f.mtime) FROM session_files o JOIN files f ON f.path = o.path WHERE o.session = ?1), 0),
                coalesce((SELECT seen_at FROM team_sightings WHERE session = ?1), 0)) AS sign
         FROM turn_records t WHERE t.session = ?1 ORDER BY t.late, t.id DESC LIMIT 1`,
    )
    .get(session) as { turn: number; open: number; sign: number } | undefined;
  if (!row?.open || Number(row.sign) > since) return null;
  const made = db
    .prepare(
      `SELECT max(coalesce((SELECT max(at) FROM work_events WHERE json_extract(actor, '$.session') = ?1), 0),
                  coalesce((SELECT max(created_at) FROM agent_messages WHERE from_agent || ':' || from_session = ?1), 0)) AS at`,
    )
    .get(session) as { at: number };
  const sign = Math.max(Number(row.sign), Number(made.at));
  return sign > since ? null : { turn: Number(row.turn), sign };
}
/** Whether it waits for something it started that isn't due yet, or wasn't at `since`. */
const waits = (db: Db, session: string, since: number): boolean =>
  db
    .prepare("SELECT 1 FROM team_waits w JOIN work_claims c ON c.id = w.claim WHERE c.session = ? AND c.state = 'active' AND w.ended IS NULL AND w.until > ?")
    .get(session, since) !== undefined;

const rows = (db: Db, by: { run: string } | { task: string }): Row[] =>
  (keeps(db)
    ? "run" in by
      ? db.prepare("SELECT * FROM team_quiet_turns WHERE run = ? AND ended_at IS NULL ORDER BY seq").all(by.run)
      : db.prepare("SELECT * FROM team_quiet_turns WHERE task = ? AND ended_at IS NULL ORDER BY seq").all(by.task)
    : []) as unknown as Row[];
const same = (db: Db, r: Row): boolean => {
  const open = openTurn(db, r.session);
  return open?.turn === Number(r.turn) && open.sign === Number(r.sign);
};

/**
 * The sessions whose turn may be stuck while a task of a run waits for them, each with what it has to do. As the ledger
 * stands: a sign of work ends it here at once, and is recorded at the next pass.
 */
export const quietTurns = (db: Db, task: string, owed: readonly Owed[]): Array<Pick<Row, "session" | "held" | "at"> & { reason: Owed["reason"] }> =>
  rows(db, { task }).flatMap((r) => {
    const item = does(owed, r);
    return item && same(db, r) ? [{ session: r.session, held: Number(r.held), at: Number(r.at), reason: item.reason }] : [];
  });

/**
 * One pass over a run, inside its transaction: what is over is ended, and the tasks that wait for a session whose turn
 * went quiet are listed, unless they are already. Returns what stands.
 *
 * `held` records that a task was listed for the owner, and names that event (TeamWork.held).
 */
export function followQuietTurns(
  host: Pick<TeamWorkHost, "db" | "causes" | "touched">,
  run: string,
  owed: readonly Owed[],
  held: (task: string, reason: string, at: number) => string,
  at: number,
): Array<Pick<Row, "session" | "task" | "held">> {
  const { db, causes } = host;
  if (!keeps(db)) return [];
  // A turn its session has left is over, and what it left is raised again or listed as any other (src/team-owed.ts).
  let changed = false;
  const over = (r: Row) => !does(owed, r) || !same(db, r) || !!causes?.left?.(r.session, at);
  const standing = rows(db, { run }).filter((r) => {
    if (!over(r)) return true;
    db.prepare("UPDATE team_quiet_turns SET ended_at = ? WHERE seq = ?").run(at, r.seq);
    changed = true;
    return false;
  });
  for (const o of owed) {
    const { task, session } = o;
    if (task === null || !does([o], { task, session }) || standing.some((r) => r.task === task && r.session === session)) continue;
    const since = at - TEAM_DEFAULTS.quietTurnMs;
    const turn = openTurn(db, session, since);
    if (!turn || causes?.left?.(session, at) || waits(db, session, since)) continue;
    // Listed for the owner already, for this session or for what the engine could do no more with.
    const listed = db
      .prepare(
        "SELECT 1 FROM team_task_work WHERE task = ?1 AND listed IS NOT NULL UNION ALL SELECT 1 FROM team_stalls WHERE task = ?1 AND session = ?2 AND ended_at IS NULL",
      )
      .get(task, session);
    if (listed) continue;
    const before = db.prepare("SELECT held FROM team_quiet_turns WHERE task = ? AND session = ? AND turn = ? LIMIT 1").get(task, session, turn.turn) as
      | { held: number }
      | undefined;
    const named = before?.held ?? Number(held(task, "turn-quiet", at).slice("held:".length));
    db.prepare("INSERT INTO team_quiet_turns(run, task, session, turn, held, sign, at) VALUES (?, ?, ?, ?, ?, ?, ?)").run(
      run,
      task,
      session,
      turn.turn,
      named,
      turn.sign,
      at,
    );
    changed = true;
  }
  if (changed) host.touched();
  return rows(db, { run });
}
