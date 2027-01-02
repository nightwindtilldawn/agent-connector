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

/** Another session's turn that a turn was held against. `over`: it was known to be over before the turn began. */
export interface Judged {
  turn: number;
  other: number;
  over: boolean;
}

const OTHER = `SELECT o.id, o.session, o.folder, o.started_at AS began, o.ended_at AS ended, o.closed_by, o.idle_at,
              CASE WHEN o.closed_by IS NOT 'log' THEN max(o.started_at,
                coalesce((SELECT max(e.at) FROM events e WHERE e.session = o.session AND e.at >= o.started_at AND (o.ended_at IS NULL OR e.at <= o.ended_at)), 0),
                CASE WHEN o.ended_at IS NULL THEN max(
                  coalesce((SELECT s.updated_at FROM sessions s WHERE s.key = o.session), 0),
                  coalesce((SELECT max(f.mtime) FROM session_files p JOIN files f ON f.path = p.path WHERE p.session = o.session), 0)) ELSE 0 END) END AS signs
         FROM turn_records o`;

/**
 * When another session's turn was over, as far as that is known. A turn is work until the end its log tells. Where no
 * log tells one, whether the record is still open or something else closed it, it is work for half an hour after the
 * last sign of life, as for a wake-up (`TeamWakes.openTurns`): a record that nobody closes counts for no longer.
 */
function overAt(o: Other, by: BesideKnows, when: BesideWhen): number {
  if (o.closed_by === "log") return o.ended!;
  if (o.ended === null && when !== "later" && by.left) {
    const left = by.left(o.session);
    return left?.turn === o.id ? left.at : Number.POSITIVE_INFINITY;
  }
  return Math.min(o.ended ?? Number.POSITIVE_INFINITY, o.idle_at ?? Number(o.signs) + SIGN_OF_LIFE_MS);
}

/**
 * The other sessions' turns in the time of a turn, each with whether it was over before that began, and the sessions
 * found at work. `known`: what was said of some of them before, by their records. One that was at work isn't said
 * again. One that was over stays over, whatever its session does next, unless its own log shows that it went on: by
 * its end, or by a model call of it in the turn's time. Without `known` it is what was found right when the turn
 * ended (`left_turns`). `from`: asked of a longer time, from then to the turn's end. Nothing was said of that before.
 */
function heldAgainst(db: Db, turn: number, by: BesideKnows, when: BesideWhen, known?: ReadonlyMap<number, boolean>, from?: number) {
  const found = new Map<string, Set<string> | null>();
  const its = db
    .prepare(
      `SELECT t.session, t.started_at AS began, coalesce(t.ended_at, 9e15) AS ended, k.left_turns AS left
         FROM turn_records t LEFT JOIN team_turn_checks k ON k.turn = t.id WHERE t.id = ?`,
    )
    .get(turn) as { session: string; began: number; ended: number; left: string | null } | undefined;
  if (!its) return { others: [], found };
  if (from !== undefined) [its.began, its.left] = [Math.min(from, its.began), null];
  const before = known ?? new Map((JSON.parse(its.left ?? "[]") as number[]).map((id) => [id, true]));
  const went = db.prepare("SELECT 1 FROM events WHERE session = ?1 AND at BETWEEN max(?2, ?3) AND min(?4, coalesce(?5, 9e15)) LIMIT 1");
  const wasOver = (o: Other) =>
    before.get(o.id) ? o.closed_by !== "log" && !went.get(o.session, its.began, o.began, its.ended, o.ended) : overAt(o, by, when) <= its.began;
  const others = (
    db.prepare(`${OTHER} WHERE o.session <> $session AND o.started_at < $ended AND (o.ended_at IS NULL OR o.ended_at > $began) ORDER BY o.id`).all({
      $session: its.session,
      $began: its.began,
      $ended: its.ended,
    }) as unknown as Other[]
  )
    .filter((o) => before.get(o.id) !== false)
    .map((o) => ({ ...o, over: wasOver(o) }));
  const add = (session: string, folders: readonly string[]) => {
    const known = found.get(session);
    if (known === null) return;
    // One turn of which no folder is known can have been anywhere, also where another of the session's wasn't.
    found.set(session, folders.length ? new Set([...(known ?? []), ...folders]) : null);
  };
  const now = (session: string) => by.foldersOf?.(session) ?? [];
  for (const o of others)
    if (!o.over) add(o.session, [...(o.folder ? [o.folder] : []), ...(when === "end" || (when === "decision" && o.ended === null) ? now(o.session) : [])]);
  if (when === "later") return { others, found };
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
  return { others, found };
}

/** Every other session that was at work during a turn, or since `from` before it, by its turn records and by its model calls. */
export function workedBeside(db: Db, turn: number, by: BesideKnows = {}, when: BesideWhen = "decision", from?: number): Beside[] {
  return [...heldAgainst(db, turn, by, when, undefined, from).found].map(([session, folders]) => ({ session, folders: folders && [...folders] }));
}

/**
 * Every turn of another session in the time of a turn, and whether it was over before that began. A session whose
 * model calls say that it was at work all the same wasn't. The looks note it when a turn ends (`left_turns`), and the
 * completion by the rule notes it for each turn it judged: what is known then is no news later.
 */
export function judgedBeside(db: Db, turn: number, by: BesideKnows = {}, when: BesideWhen = "decision"): Judged[] {
  const { others, found } = heldAgainst(db, turn, by, when);
  return others.map((o) => ({ turn, other: o.id, over: o.over && !found.has(o.session) }));
}

/** Who else may have changed what a turn's folder shows. */
export interface Others {
  /** Another session was at work in the very folder the turn ran in, which is the one its changes are measured in. */
  folder: boolean;
  /** Another session may have changed this file, by its path from the repository's root: it was at work in a checkout the file is in. */
  may(path: string): boolean;
}

/**
 * What is known by now of the sessions at work beside a turn: by its measurement, by the looks at its folder, and by the
 * records. `known`: the turns a completed task was judged against (`Judged`, by their records). Then only what wasn't
 * known at that time counts, and the measurement and the looks were.
 */
export function othersBeside(db: Db, turn: number, by: BesideKnows = {}, when: BesideWhen = "decision", known?: ReadonlyMap<number, boolean>): Others {
  const its = db
    .prepare(
      `SELECT t.folder, c.status, k.alone, k.counted FROM turn_records t LEFT JOIN turn_changes c ON c.id = t.changes_id
         LEFT JOIN team_turn_checks k ON k.turn = t.id WHERE t.id = ?`,
    )
    .get(turn) as { folder: string | null; status: string | null; alone: number | null; counted: string | null } | undefined;
  const at = its?.folder ?? null;
  const { others, found } = heldAgainst(db, turn, by, when, known);
  // Where either of the two isn't known, they may have been in one.
  const there = [...found.values()].some((folders) => folders === null || at === null || [...folders].some((f) => sameFolder(f, at)));
  // The measurement counts every turn that was still being measured in its folder. One that was over by its record,
  // though nothing ended it, is no work beside this one, and neither is one that has an earlier end by now.
  const left = (id: number | null) => {
    if (id === null) return false;
    const o = others.find((o) => o.id === id);
    if (o) return o.over;
    return !!db.prepare("SELECT 1 FROM turn_records o JOIN turn_records t ON t.id = ? WHERE o.id = ? AND o.ended_at <= t.started_at").get(turn, id);
  };
  const counted = its?.counted ? (JSON.parse(its.counted) as Array<number | null>) : [];
  const shared = !known && its?.status === "shared" && !(counted.length > 0 && counted.every(left));
  const folder = shared || there;
  if (folder || (!known && its?.alone === 0)) return { folder, may: () => true };
  const reach = [...found.values()].flatMap((folders) => [...(folders ?? [])].flatMap((f) => by.reaches?.(f, at!) ?? []));
  return { folder, may: (path) => reach.some((can) => can() || can(path)) };
}
