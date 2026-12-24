// Team: whether another session was at work beside a turn, so that nobody can say which of the two changed a file
// (docs/adr/0007-team-coordination-loop.md, "The change assessment" and "One turn at a time in a folder"; docs/team.md).
// The change assessment asks it for each turn, both for the files that count as the turn's own and for the session a
// finding names (src/team-work.ts), and the looks at a folder ask it when a turn ends (src/team-baselines.ts). It is
// answered here alone.
//
// A turn's own measurement says it too (`shared`, src/turn-changes.ts), but only by what the engine knew when the turn
// ended: which turns it had seen begin itself, where each session was by then, and which model calls had been read. It
// is what every project's page shows, and stays as it is. The turn records know more, and can know it later: a turn
// from before an engine restart, one whose session has moved on since, and one whose log was read only afterwards.
import type { Db } from "./db.ts";
import { SIGN_OF_LIFE_MS } from "./team-wakes.ts";
import { sameFolder } from "./turn-changes.ts";

/** What is asked beside the ledger. Without any of it the ledger's own word stands. */
export interface BesideKnows {
  /** A session's open turn that it is no longer at work in, and since when (`TeamWakes.left`). */
  left?(session: string): { turn: number; at: number } | null;
  /** The folders a session may be at work in now (`TeamFolders.foldersOf`). */
  foldersOf?(session: string): string[];
  /** What a session at work in one folder may have changed of what a turn in another shows (`TeamFolders.reaches`). Without it only the same folder counts. */
  reaches?(from: string, folder: string): (path?: string) => boolean;
}

/**
 * When it is asked. `end`: the turn ends now, so where a session is now is where it was. `decision`: a while later, so
 * that holds only for a session still in the same turn. `later`: after the task was completed. Then only what the turn
 * records say of themselves counts, not where a session is or what its client says by now.
 */
export type BesideWhen = "end" | "decision" | "later";

/** Another session that was at work while a turn went on, with the folders it may have been in. Null: none is known. */
export interface Beside {
  session: string;
  folders: string[] | null;
}

/** How far from its turn's marks a model call in a session's log is still that turn's. */
const EDGE_MS = 2_000;

interface Other {
  id: number;
  session: string;
  folder: string | null;
  began: number;
  ended: number | null;
  closed_by: string | null;
  idle_at: number | null;
  signs: number | null;
}

/**
 * Every other session that was at work during a turn, by its turn records and by its model calls. A turn is work until
 * the end its log tells. Where no log tells one, whether the record is still open or something else closed it, it is
 * work for half an hour after the last sign of life, as for a wake-up (`TeamWakes.openTurns`): a record that nobody
 * closes counts for no longer.
 */
export function workedBeside(db: Db, turn: number, by: BesideKnows = {}, when: BesideWhen = "decision"): Beside[] {
  const its = db.prepare("SELECT session, started_at AS began, coalesce(ended_at, 9e15) AS ended FROM turn_records WHERE id = ?").get(turn) as
    | { session: string; began: number; ended: number }
    | undefined;
  if (!its) return [];
  const others = db
    .prepare(
      `SELECT o.id, o.session, o.folder, o.started_at AS began, o.ended_at AS ended, o.closed_by, o.idle_at,
              CASE WHEN o.closed_by IS NOT 'log' THEN max(o.started_at,
                coalesce((SELECT max(e.at) FROM events e WHERE e.session = o.session AND e.at >= o.started_at AND (o.ended_at IS NULL OR e.at <= o.ended_at)), 0),
                CASE WHEN o.ended_at IS NULL THEN max(
                  coalesce((SELECT s.updated_at FROM sessions s WHERE s.key = o.session), 0),
                  coalesce((SELECT max(f.mtime) FROM session_files p JOIN files f ON f.path = p.path WHERE p.session = o.session), 0)) ELSE 0 END) END AS signs
         FROM turn_records o WHERE o.session <> $session AND o.started_at < $ended AND (o.ended_at IS NULL OR o.ended_at > $began) ORDER BY o.id`,
    )
    .all({ $session: its.session, $began: its.began, $ended: its.ended }) as unknown as Other[];
  const over = (o: Other): number => {
    if (o.closed_by === "log") return o.ended!;
    if (o.ended === null && when !== "later" && by.left) {
      const left = by.left(o.session);
      return left?.turn === o.id ? left.at : Number.POSITIVE_INFINITY;
    }
    return Math.min(o.ended ?? Number.POSITIVE_INFINITY, o.idle_at ?? Number(o.signs) + SIGN_OF_LIFE_MS);
  };
  const found = new Map<string, Set<string> | null>();
  const add = (session: string, folders: readonly string[]) => {
    const known = found.get(session);
    if (known === null) return;
    // One turn of which no folder is known can have been anywhere, also where another of the session's wasn't.
    found.set(session, folders.length ? new Set([...(known ?? []), ...folders]) : null);
  };
  const now = (session: string) => by.foldersOf?.(session) ?? [];
  for (const o of others) {
    if (over(o) <= its.began) continue;
    add(o.session, [...(o.folder ? [o.folder] : []), ...(when === "end" || (when === "decision" && o.ended === null) ? now(o.session) : [])]);
  }
  if (when === "later") return listed(found);
  // A model call in that time is work too, also where no record of a turn holds it.
  const called = db.prepare("SELECT DISTINCT session FROM events WHERE at BETWEEN ? AND ? AND session <> ?").all(its.began, its.ended, its.session) as Array<{
    session: string;
  }>;
  const near = db.prepare(
    "SELECT folder FROM turn_records WHERE session = ? AND folder IS NOT NULL AND started_at <= ? AND (ended_at IS NULL OR ended_at >= ?) ORDER BY id DESC LIMIT 1",
  );
  const logged = db.prepare("SELECT cwd FROM sessions WHERE key = ?");
  for (const { session } of called) {
    if (found.has(session)) continue;
    const turn = (near.get(session, its.ended + EDGE_MS, its.began - EDGE_MS) as { folder: string } | undefined)?.folder;
    const last = (logged.get(session) as { cwd: string | null } | undefined)?.cwd;
    add(session, [...(turn ? [turn] : last ? [last] : []), ...(when === "end" ? now(session) : [])]);
  }
  return listed(found);
}

const listed = (found: ReadonlyMap<string, ReadonlySet<string> | null>): Beside[] =>
  [...found].map(([session, folders]) => ({ session, folders: folders && [...folders] }));

/** Who else may have changed what a turn's folder shows. */
export interface Others {
  /** Another session was at work in the very folder the turn ran in, which is the one its changes are measured in. */
  folder: boolean;
  /** Another session may have changed this file, by its path from the repository's root: it was at work in a checkout the file is in. */
  may(path: string): boolean;
}

/** What is known by now of the sessions at work beside a turn: by its measurement, by the looks at its folder, and by the records. */
export function othersBeside(db: Db, turn: number, by: BesideKnows = {}, when: BesideWhen = "decision"): Others {
  const known = db
    .prepare(
      `SELECT t.folder, c.status, k.alone FROM turn_records t LEFT JOIN turn_changes c ON c.id = t.changes_id LEFT JOIN team_turn_checks k ON k.turn = t.id
        WHERE t.id = ?`,
    )
    .get(turn) as { folder: string | null; status: string | null; alone: number | null } | undefined;
  const its = known?.folder ?? null;
  const beside = workedBeside(db, turn, by, when);
  // Where either of the two isn't known, they may have been in one.
  const there = beside.some((o) => o.folders === null || its === null || o.folders.some((f) => sameFolder(f, its)));
  const folder = known?.status === "shared" || there;
  if (folder || known?.alone === 0) return { folder, may: () => true };
  const reach = beside.flatMap((o) => (o.folders ?? []).flatMap((f) => by.reaches?.(f, its!) ?? []));
  return { folder, may: (path) => reach.some((can) => can() || can(path)) };
}
