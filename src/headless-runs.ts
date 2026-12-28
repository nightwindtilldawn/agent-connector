// Headless runs (docs/team-headless-runs.md): sessions that a command started with one prompt, with nobody at them,
// such as a review run from a script. Their logs are read like any session's. This says which sessions those are, where
// they belong and how each one's last turn ended, from what the ledger already holds:
//
//  - which: the client name in the session's own log, asked of its agent (Agent.headless). No name stands here.
//  - where: the project of its folder as every session is placed, and the workstream the Team page shows it in.
//  - what: a run whose every turn could only read is shown as a review. One that could write is a run. The access is
//    the log's own word per turn, kept as the most the session was ever given.
//  - how it ended: the session's last turn record (src/turn-records.ts). Open: `active`. Finished: `completed`.
//    Stopped, failed, out of usage, or its process gone with no end in the log: `interrupted`. Otherwise `unknown`,
//    which is never shown as success.
//
// It is a read for the owner's page and the run's report. It authorizes nothing, and nothing decides by it.
import type { HeadlessRun, HeadlessRuns, HeadlessState } from "./api-types.ts";
import { HEADLESS_SCHEMA } from "./api-types.ts";
import type { Db } from "./db.ts";
import { lastTurn } from "./turn-records.ts";

export const HEADLESS_LIMIT = 100;
/** How many of each client's newest sessions are looked at for one answer. Older ones are neither listed nor counted. */
export const HEADLESS_SCAN = 2000;

export interface HeadlessDeps {
  /** The session's agent says whether that client name is a headless one. */
  headless(agent: string, client: string | null): boolean;
  /** The project a folder is shown under. */
  projectOf(cwd: string | null): string | null;
  /**
   * The workstream each session of a project is shown in, by session key: null for one shown in none. A session not
   * in it at all is one whose place can't be read (HeadlessRuns.unplaced).
   */
  workstreams?(project: string): Map<string, string | null>;
}

const stateOf = (turn: ReturnType<typeof lastTurn>): HeadlessState => {
  if (!turn) return "unknown";
  if (turn.ended === null) return "active";
  if (turn.ended === "finished") return "completed";
  return turn.ended === "unknown" ? "unknown" : "interrupted";
};

interface Row {
  key: string;
  agent: string;
  title: string | null;
  cwd: string | null;
  /** `unknown`: the ledger had the session before it kept this, so what its earlier turns could do isn't known. */
  access: "read-only" | "write" | "unknown" | null;
  started_at: number | null;
  updated_at: number | null;
}

/** The headless runs the ledger knows, newest first: all of them, or one project's. */
export function headlessRuns(db: Db, deps: HeadlessDeps, project?: string | null, limit = HEADLESS_LIMIT, since = 0): HeadlessRuns {
  const names = (db.prepare("SELECT DISTINCT agent, client FROM sessions WHERE client IS NOT NULL").all() as Array<{ agent: string; client: string }>).filter(
    (n) => deps.headless(n.agent, n.client),
  );
  // A read of one stretch (`since`) takes every session written to in it: the time is asked for before anything is
  // cut, so no number of newer sessions elsewhere stands in the way of one that belongs. Without a stretch, the
  // newest of each client are looked at.
  const rows = names
    .flatMap(
      (n) =>
        db
          .prepare(
            `SELECT s.key, s.agent, s.title, s.cwd, a.access, s.started_at, s.updated_at FROM sessions s LEFT JOIN session_access a ON a.session = s.key
              WHERE s.agent = ? AND s.client = ? AND coalesce(s.updated_at, 0) >= ? ORDER BY s.updated_at DESC LIMIT ?`,
          )
          .all(n.agent, n.client, since, since > 0 ? -1 : HEADLESS_SCAN) as unknown as Row[],
    )
    .sort((a, b) => (b.updated_at ?? 0) - (a.updated_at ?? 0) || (a.key < b.key ? -1 : 1));
  // A folder's project is asked once: many runs share few folders.
  const folders = new Map<string | null, string | null>();
  const projectOf = (cwd: string | null) => {
    if (!folders.has(cwd)) folders.set(cwd, deps.projectOf(cwd));
    return folders.get(cwd) ?? null;
  };
  const shown = new Map<string, Map<string, string | null>>();
  const runs: HeadlessRun[] = [];
  const unplaced: string[] = [];
  let more = 0;
  for (const r of rows) {
    const at = projectOf(r.cwd);
    if (project !== undefined && at !== project) continue;
    if (runs.length >= limit) {
      more++;
      continue;
    }
    if (at && !shown.has(at)) shown.set(at, deps.workstreams?.(at) ?? new Map());
    // In a project, and its places name it nowhere, not even as being in no workstream: the Team page doesn't list
    // the session (a chat its client archived), so where it was placed can't be read. That is said, never guessed.
    if (at && deps.workstreams && !shown.get(at)?.has(r.key)) unplaced.push(r.key);
    const turn = lastTurn(db, r.key);
    const turns = (db.prepare("SELECT count(*) AS n FROM turn_records WHERE session = ?").get(r.key) as { n: number }).n;
    runs.push({
      session: r.key,
      agent: r.agent,
      title: r.title,
      project: at,
      workstream: (at && shown.get(at)?.get(r.key)) ?? null,
      // What isn't known is said as not known, and is no review: only a session every turn of which could only read is.
      access: r.access === "unknown" ? null : r.access,
      kind: r.access === "read-only" ? "review" : "run",
      state: stateOf(turn),
      ended: turn?.ended ?? null,
      turns,
      startedAt: r.started_at,
      updatedAt: r.updated_at,
      turnStartedAt: turn?.startedAt ?? null,
      turnEndedAt: turn?.endedAt ?? null,
    });
  }
  return { schema: HEADLESS_SCHEMA, runs, more, ...(unplaced.length && { unplaced }) };
}
