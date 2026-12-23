// Turn records: one row per turn of a session, saved when the agent's own log marks its start, so a restart no
// longer loses the turns that were open, and closed with how the turn ended (docs/adr/0007-team-coordination-loop.md).
//
// Who says a turn ended, in this order:
// - the agent's log: an end mark closes the record with the log's time and, when the log says so, the manner
//   (finished, stopped by the owner, error, usage limit). A mark read later, as history after a restart, counts
//   the same. A log that only says "ended" gives `unknown`;
// - the log again: a new turn's start with the last one still open closes the last, manner `unknown`;
// - the runtime: with no mark in the log, and the log read to its end, a record is closed `interrupted` only when
//   the session's process or thread is known to be gone (the integration's own liveness evidence, seen twice with
//   the log unmoved between). It ends when that was established, never earlier: what the session did after its
//   log's last line (a claim taken during a quiet tool call) is still inside its turn. Evidence that couldn't be
//   had changes nothing, and neither does a quiet log: there is no timer here.
// An ended record never changes (the table's trigger holds that too).
//
// Which turn a mark belongs to: the client's own turn id where its log has one (Codex), otherwise the times. A
// start inside a turn already recorded is that turn read again, never a second turn.
//
// A record holds times, the ending, and where the turn ran (task claims, branch, commit). Never a prompt or a reply.
// Records are written whatever the project's Team setting, and expire with file-change records (src/db.ts).
//
// Each record also says where the turn's measured file changes stand (src/turn-changes.ts writes it, in the
// transaction that writes the `turn_changes` row, or where it skips it): `pending` while they're being measured,
// `recorded` with the row's id, or `none` when there never will be a row. A record's start is the time
// `turn_changes.turn_at` has, and a measurement is named by its session and that start.
import { readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { TurnEnding, TurnRecord } from "./api-types.ts";
import { TURN_CHANGES_KEEP_MS, type Db } from "./db.ts";
import type { TurnEvent } from "./engine.ts";

/** Where a turn's measured file changes stand. `recorded` and `none` are final. */
export const TURN_CHANGES_STATES = ["pending", "recorded", "none"] as const;
export type TurnChangesState = (typeof TURN_CHANGES_STATES)[number];

/** A turn record as stored: the shared shape, plus where its file-change record stands. */
export interface StoredTurn extends TurnRecord {
  changes: TurnChangesState;
  /** The `turn_changes` row, once `changes` is `recorded`. */
  changesId: number | null;
}

/** One thing a mark did: a turn began (`endedAt` null) or the turn that began at `startedAt` ended. */
export interface TurnMove {
  session: string;
  startedAt: number;
  endedAt: number | null;
}

/**
 * What a session's runtime shows now. "gone": its process or thread is known to be no longer there. "busy": there
 * and in a turn. "idle": there and in no turn. "unknown": it couldn't be told.
 */
export type TurnEvidence = "busy" | "idle" | "gone" | "unknown";

export interface TurnRecordsOptions {
  /** The runtime's word on a session, by key. Without it no record is ever closed on evidence. */
  evidence?: (session: string) => TurnEvidence | Promise<TurnEvidence>;
  /** When this engine run began: older marks are history being read. */
  since?: number;
  now?: () => number;
}

/** Marks older than this before the engine started are history being read (the same slack turn-changes.ts uses). */
const LIVE_SLACK_MS = 30_000;
/** A second start mark this soon after the first is the same turn's prompt in several parts (as in turn-changes.ts). */
const SAME_TURN_MS = 2000;
/** A turn this young isn't judged by the runtime's evidence yet: the runtime may not show it. */
const EVIDENCE_GRACE_MS = 10_000;

interface Row {
  id: number;
  session: string;
  started_at: number;
  ended_at: number | null;
  ended: TurnEnding | null;
  branch: string | null;
  commit_sha: string | null;
  changes: TurnChangesState;
  changes_id: number | null;
  idle_at: number | null;
  turn_id: string | null;
}

/**
 * Every claim the session held active at any time from `from` to `to`, oldest first, by the claims' own times:
 * it reads the same for a turn read as history. All of them, however many.
 */
function claimsDuring(db: Db, session: string, from: number, to: number): Array<{ id: string; acquired_at: number }> {
  return db
    .prepare(
      `SELECT id, acquired_at FROM work_claims WHERE session = ? AND acquired_at <= ? AND (state = 'active' OR (ended_at IS NOT NULL AND ended_at >= ?))
       ORDER BY acquired_at, id`,
    )
    .all(session, to, from) as Array<{ id: string; acquired_at: number }>;
}

/** The record as readers get it. An ended turn's claims are the ones stored at its end; an open turn's are read now. */
function view(db: Db, r: Row): StoredTurn {
  const claims =
    r.ended === null
      ? claimsDuring(db, r.session, r.started_at, Number.MAX_SAFE_INTEGER).map((c) => c.id)
      : (db.prepare("SELECT claim FROM turn_record_claims WHERE turn = ? ORDER BY acquired_at, claim").all(r.id) as Array<{ claim: string }>).map(
          (c) => c.claim,
        );
  return {
    id: r.id,
    session: r.session,
    startedAt: r.started_at,
    endedAt: r.ended_at,
    ended: r.ended,
    claims,
    branch: r.branch,
    commit: r.commit_sha,
    changes: r.changes,
    changesId: r.changes_id,
  };
}

export class TurnRecords {
  private db: Db;
  private evidence?: TurnRecordsOptions["evidence"];
  private since: number;
  private now: () => number;
  /** What the last pass saw for each open record, and its log's size and time then. */
  private seen = new Map<number, { found: "gone" | "idle"; stamp: string }>();
  /** The open turns this engine run has seen alive: begun while it ran, or found busy or idle by it. */
  private watched = new Set<number>();
  private reconciling = false;

  constructor(db: Db, options: TurnRecordsOptions = {}) {
    this.db = db;
    this.evidence = options.evidence;
    this.now = options.now ?? Date.now;
    this.since = options.since ?? this.now();
    // A measurement lives in the memory of the engine that began it. One whose row was written before the engine
    // stopped is linked to that row (the two are written together, so this finds only what an older engine left).
    // The rest will never be written: they are `none`, and can never become `recorded`.
    db.exec(`
      UPDATE turn_records SET changes = 'recorded',
        changes_id = (SELECT MIN(c.id) FROM turn_changes c WHERE c.session = turn_records.session AND c.turn_at = turn_records.started_at)
        WHERE changes = 'pending' AND EXISTS (SELECT 1 FROM turn_changes c WHERE c.session = turn_records.session AND c.turn_at = turn_records.started_at);
      UPDATE turn_records SET changes = 'none' WHERE changes = 'pending';
    `);
  }

  /**
   * Called with each turn mark the engine reads, live or as history. Returns what the mark did, for the file-change
   * tracker (main.ts hands it each move): nothing for a mark read again, a turn's end, a turn's beginning, or the
   * end of the last turn and the beginning of the next.
   */
  onTurn(e: TurnEvent): TurnMove[] {
    const at = e.at ?? this.now();
    const session = `${e.agent}:${e.sessionId}`;
    const last = this.db.prepare("SELECT * FROM turn_records WHERE session = ? ORDER BY started_at DESC, id DESC LIMIT 1").get(session) as Row | undefined;
    if (e.phase === "end") {
      // Only the open turn can end, and only after it began. Anything else is a mark read again, or an end the
      // log repeats (Claude Code writes its turn's duration after the notice that the turn failed).
      if (!last || last.ended !== null || at < last.started_at) return [];
      // The client named the turn it ended: another turn's end is not the open turn's.
      if (e.turn !== undefined && last.turn_id !== null && e.turn !== last.turn_id) return [];
      return this.close(last, at, e.ended ?? "unknown", "log") ? [{ session, startedAt: last.started_at, endedAt: at }] : [];
    }
    // The client named the turn, and it is recorded: its start read again.
    if (e.turn !== undefined && this.db.prepare("SELECT 1 FROM turn_records WHERE session = ? AND turn_id = ?").get(session, e.turn)) return [];
    const moves: TurnMove[] = [];
    if (last) {
      if (at <= last.started_at) return []; // a mark read again, or history older than what is recorded
      // A start inside a turn already recorded is that turn's own (a prompt in parts), read again.
      if (last.ended_at !== null && at < last.ended_at) return [];
      if (last.ended === null) {
        // Two turn ids are two turns, however close. Without them, a second start this soon is the same prompt in parts.
        const named = e.turn !== undefined && last.turn_id !== null;
        if (!named && at - last.started_at < SAME_TURN_MS) return [];
        // A new turn with no end mark for the last: the last ended by here, and the log doesn't say how.
        if (this.close(last, at, "unknown", "next-start")) moves.push({ session, startedAt: last.started_at, endedAt: at });
      }
    }
    // The checkout is read only for a turn starting now: a turn read as history ran somewhere this computer can
    // no longer look at.
    const live = this.live(at);
    const head = live ? this.head(session) : { branch: null, commit: null };
    const added = this.db
      .prepare("INSERT INTO turn_records (session, started_at, branch, commit_sha, turn_id) VALUES (?, ?, ?, ?, ?)")
      .run(session, at, head.branch, head.commit, e.turn ?? null);
    if (live) this.watched.add(Number(added.lastInsertRowid));
    moves.push({ session, startedAt: at, endedAt: null });
    return moves;
  }

  /** Whether a mark of this time is happening now, not history being read. */
  private live(at: number): boolean {
    return at >= this.since - LIVE_SLACK_MS;
  }

  private head(session: string) {
    return checkoutHead((this.db.prepare("SELECT cwd FROM sessions WHERE key = ?").get(session) as { cwd?: string } | undefined)?.cwd);
  }

  /**
   * Ends an open turn, once. The record then names every claim held during the turn, and the branch and commit
   * the turn left its checkout on. Those are written only when the end was seen as it happened: the log's end mark
   * read live, or a process this engine run saw alive and then gone. For any other end (a mark read as history,
   * the next turn's start, a process that went while the engine was down) the checkout may have moved since,
   * perhaps under another session, so they are null. Until its end, a live turn's record shows the checkout as it
   * was at the start.
   *
   * A turn that ended longer ago than records are kept is removed instead (reading old logs for the first time:
   * its start alone couldn't say whether it would still count).
   */
  private close(turn: Row, at: number, ended: TurnEnding, by: "log" | "next-start" | "evidence"): boolean {
    this.seen.delete(turn.id);
    const watched = this.watched.delete(turn.id);
    if (at < this.now() - TURN_CHANGES_KEEP_MS) return this.db.prepare("DELETE FROM turn_records WHERE id = ? AND ended IS NULL").run(turn.id).changes > 0;
    const seen = by === "log" ? this.live(at) : by === "evidence" && watched;
    const head = seen ? this.head(turn.session) : { branch: null, commit: null };
    const closed =
      this.db
        .prepare("UPDATE turn_records SET ended = ?, ended_at = ?, closed_by = ?, branch = ?, commit_sha = ? WHERE id = ? AND ended IS NULL")
        .run(ended, at, by, head.branch, head.commit, turn.id).changes > 0;
    if (closed) {
      const link = this.db.prepare("INSERT OR IGNORE INTO turn_record_claims (turn, claim, acquired_at) VALUES (?, ?, ?)");
      for (const c of claimsDuring(this.db, turn.session, turn.started_at, at)) link.run(turn.id, c.id, c.acquired_at);
    }
    return closed;
  }

  /** The size and time of the session's log, and whether the engine has read it to there. */
  private log(session: string): { stamp: string; read: boolean } {
    const row = this.db.prepare("SELECT f.path, f.size, f.mtime FROM sessions s JOIN files f ON f.path = s.file WHERE s.key = ?").get(session) as
      | { path: string; size: number; mtime: number }
      | undefined;
    if (!row) return { stamp: "", read: true };
    const st = statSync(row.path, { throwIfNoEntry: false });
    if (!st) return { stamp: "", read: true };
    return { stamp: `${st.size}:${st.mtimeMs}`, read: st.size === row.size && st.mtimeMs === row.mtime };
  }

  /**
   * Closes the open turns whose process or thread is gone, and returns them. Run on a short interval, after the
   * engine has read the logs: a turn is closed here only when its log, read to its end, has no end mark, the
   * runtime was found gone twice in a row, and the log didn't move in between. It ends at the moment that was
   * established. `ended` is told of each closure at once, before anything else is waited for, so a turn that
   * begins meanwhile can't be taken for the one that ended.
   *
   * "busy" and "unknown" leave the record open. "idle" leaves it open too, and is remembered until the session is
   * seen busy again: a turn the runtime showed as over, whose process went later, ended some way the log didn't
   * record, so it closes `unknown`, not `interrupted`.
   */
  async reconcile(ended?: (move: TurnMove) => void): Promise<StoredTurn[]> {
    if (!this.evidence || this.reconciling) return [];
    this.reconciling = true;
    const closed: StoredTurn[] = [];
    const seen = new Map<number, { found: "gone" | "idle"; stamp: string }>();
    try {
      // A turn that began longer ago than records are kept is left to the ledger's upkeep.
      const open = this.db
        .prepare("SELECT * FROM turn_records WHERE ended IS NULL AND started_at <= ? AND started_at >= ?")
        .all(this.now() - EVIDENCE_GRACE_MS, this.now() - TURN_CHANGES_KEEP_MS) as unknown as Row[];
      for (const stale of open) {
        let found: TurnEvidence;
        try {
          found = await this.evidence(stale.session);
        } catch {
          found = "unknown";
        }
        // The wait is over: read the record again, it may have ended or been seen idle meanwhile.
        const r = this.db.prepare("SELECT * FROM turn_records WHERE id = ? AND ended IS NULL").get(stale.id) as Row | undefined;
        if (!r) continue;
        if (found === "busy" || found === "idle") this.watched.add(r.id);
        if (found === "busy" && r.idle_at !== null) this.db.prepare("UPDATE turn_records SET idle_at = NULL WHERE id = ? AND ended IS NULL").run(r.id);
        if (found !== "gone" && found !== "idle") continue;
        // The log speaks first: lines the engine hasn't read may hold the end mark.
        const log = this.log(r.session);
        if (!log.read) continue;
        seen.set(r.id, { found, stamp: log.stamp });
        const before = this.seen.get(r.id);
        if (before?.found !== found || before.stamp !== log.stamp) continue;
        const at = this.now();
        if (found === "idle") {
          this.db.prepare("UPDATE turn_records SET idle_at = ? WHERE id = ? AND ended IS NULL AND idle_at IS NULL").run(at, r.id);
          continue;
        }
        if (this.close(r, at, r.idle_at === null ? "interrupted" : "unknown", "evidence")) {
          ended?.({ session: r.session, startedAt: r.started_at, endedAt: at });
          closed.push(view(this.db, this.db.prepare("SELECT * FROM turn_records WHERE id = ?").get(r.id) as unknown as Row));
        }
      }
    } finally {
      this.seen = seen;
      this.reconciling = false;
    }
    return closed;
  }
}

/**
 * Where a turn's measured file changes stand, written by turn-changes.ts as it decides. A turn is named by its
 * session and start, the pair `turn_changes` has too. `pending` is set only on a turn still open with nothing
 * decided; `recorded` is given only to a measurement under way; `recorded` and `none` are final.
 */
export function markTurnChanges(db: Db, session: string, startedAt: number, state: TurnChangesState, changesId?: number | bigint) {
  if (state === "recorded") {
    db.prepare("UPDATE turn_records SET changes = 'recorded', changes_id = ? WHERE session = ? AND started_at = ? AND changes = 'pending'").run(
      Number(changesId),
      session,
      startedAt,
    );
  } else if (state === "pending") {
    db.prepare("UPDATE turn_records SET changes = 'pending' WHERE session = ? AND started_at = ? AND changes = 'none' AND ended IS NULL").run(
      session,
      startedAt,
    );
  } else {
    db.prepare("UPDATE turn_records SET changes = 'none' WHERE session = ? AND started_at = ? AND changes = 'pending'").run(session, startedAt);
  }
}

/** The session's most recent turn, open or ended. */
export function lastTurn(db: Db, session: string): StoredTurn | null {
  const row = db.prepare("SELECT * FROM turn_records WHERE session = ? ORDER BY started_at DESC, id DESC LIMIT 1").get(session) as Row | undefined;
  return row ? view(db, row) : null;
}

/** The session's most recent turn that has ended, or null. With `lastTurn`, it says how the turn before a running one ended. */
export function lastEndedTurn(db: Db, session: string): StoredTurn | null {
  const row = db.prepare("SELECT * FROM turn_records WHERE session = ? AND ended IS NOT NULL ORDER BY started_at DESC, id DESC LIMIT 1").get(session) as
    | Row
    | undefined;
  return row ? view(db, row) : null;
}

/**
 * Every turn of the session that overlaps the time from `from` to `to`, oldest first: one still open, one that
 * began before `from` and ended inside, one that began inside and ended after. Each says where its file-change
 * record stands. Reads only the ledger, so it can run inside a caller's transaction.
 */
export function turnsBetween(db: Db, session: string, from: number, to: number): StoredTurn[] {
  const rows = db
    .prepare("SELECT * FROM turn_records WHERE session = ? AND started_at <= ? AND (ended_at IS NULL OR ended_at >= ?) ORDER BY started_at, id")
    .all(session, to, from) as unknown as Row[];
  return rows.map((r) => view(db, r));
}

const SHA = /^[0-9a-f]{40}([0-9a-f]{24})?$/;

/**
 * The branch and commit a folder's checkout is on, read from git's own files: no git process is started and
 * nothing is written. Null for whatever can't be read (no checkout, a detached head has no branch, a ref kept
 * in a format this doesn't read).
 */
export function checkoutHead(cwd: string | null | undefined): { branch: string | null; commit: string | null } {
  const none = { branch: null, commit: null };
  if (!cwd) return none;
  try {
    let dir = resolve(cwd);
    let gitDir: string;
    for (;;) {
      const dot = join(dir, ".git");
      const st = statSync(dot, { throwIfNoEntry: false });
      if (st?.isDirectory()) {
        gitDir = dot;
        break;
      }
      if (st?.isFile()) {
        // A linked worktree: its .git is a file naming the folder git keeps for it.
        const named = /^gitdir:\s*(.+)$/m.exec(readFileSync(dot, "utf8"))?.[1];
        if (!named) return none;
        gitDir = resolve(dir, named.trim());
        break;
      }
      const up = dirname(dir);
      if (up === dir) return none;
      dir = up;
    }
    const head = readFileSync(join(gitDir, "HEAD"), "utf8").trim();
    const ref = /^ref:\s*(.+)$/.exec(head)?.[1]?.trim();
    if (!ref) return { branch: null, commit: SHA.test(head) ? head : null };
    if (!ref.startsWith("refs/") || ref.includes("..") || ref.includes("\\")) return none;
    let common = gitDir;
    try {
      common = resolve(gitDir, readFileSync(join(gitDir, "commondir"), "utf8").trim());
    } catch {
      // Not a linked worktree: its refs are in its own folder.
    }
    return { branch: ref.startsWith("refs/heads/") ? ref.slice("refs/heads/".length) : null, commit: refCommit([gitDir, common], ref) };
  } catch {
    return none;
  }
}

function refCommit(dirs: string[], ref: string): string | null {
  for (const dir of dirs) {
    try {
      const value = readFileSync(join(dir, ref), "utf8").trim();
      if (SHA.test(value)) return value;
    } catch {
      // Not a loose ref here.
    }
  }
  try {
    for (const line of readFileSync(join(dirs[dirs.length - 1], "packed-refs"), "utf8").split("\n")) {
      const [sha, name] = line.trim().split(" ");
      if (name === ref && SHA.test(sha)) return sha;
    }
  } catch {
    // No packed refs.
  }
  return null;
}
