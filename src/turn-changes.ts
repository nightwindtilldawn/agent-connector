// What each turn changed in its workspace, measured rather than inferred: a
// snapshot when the agent's log marks a turn's start, another at its end,
// compared (workspace-snapshots.ts). Works the same for every agent whose log
// the engine reads. Only turns that start while the engine runs can be
// measured; earlier ones keep the page's tool-call reconstruction.
//
// How sure a result is:
// - complete: the baseline was taken before the agent's first model call of
//   the turn, and no other session in the same folder was active meanwhile;
// - partial: the baseline came late (the engine reads logs every 2 s; a turn
//   whose first call finished before it may have changed files already), so
//   files may be missing and per-file counts may be short;
// - shared: another session in the same folder was active during the turn.
//   Files this turn's own tool calls named are attributed to it; the rest
//   are listed as changed during the turn, not attributed.
// Edits a person makes in the folder during a turn can't be told apart from
// the agent's; the page words a complete result as changes "during this turn".
import type { Db } from "./db.ts";
import type { Engine, TurnEvent } from "./engine.ts";
import { conversation } from "./queries.ts";
import { markTurnChanges } from "./turn-records.ts";
import { WorkspaceSnapshots, type FileChange } from "./workspace-snapshots.ts";

export type TurnStatus = "complete" | "partial" | "shared";
export interface StoredFile extends FileChange {
  /** Named by this turn's own tool calls (always true unless the turn is shared). */
  attributed: boolean;
}
export interface TurnChangesView {
  turnAt: number;
  endAt: number;
  status: TurnStatus;
  note?: string;
  files: StoredFile[];
}

interface Open {
  cwd: string;
  turnAt: number;
  baselineAt: number;
  base: Promise<string>;
}

/** Marks older than this before the engine started are history being read, not live turns. */
const LIVE_SLACK_MS = 30_000;

const slash = (p: string) => p.replaceAll("\\", "/").toLowerCase();

export class TurnChanges {
  private db: Db;
  private engine: Engine;
  private shots: WorkspaceSnapshots;
  private since: number;
  private open = new Map<string, Open>();
  private finishing = new Set<Promise<void>>();

  constructor(db: Db, engine: Engine, dataDir: string, since = Date.now()) {
    this.db = db;
    this.engine = engine;
    this.shots = new WorkspaceSnapshots(dataDir);
    this.since = since;
  }

  /**
   * Called with each turn mark the engine reads, for a tracker used on its own. Where turn records are kept
   * (main.ts), they decide which marks begin and end a turn, and call begin() and end() instead.
   */
  onTurn(e: TurnEvent) {
    const at = e.at ?? Date.now();
    if (at < this.since - LIVE_SLACK_MS) return; // reading history
    const key = `${e.agent}:${e.sessionId}`;
    const open = this.open.get(key);
    if (e.phase === "start") {
      if (open && at - open.turnAt < 2000) return; // the same turn's prompt in several parts
      this.begin(key, at);
    } else if (open) this.end(key, open.turnAt, at);
  }

  /** A turn of the session began at `at`: its baseline is taken. A turn read as history isn't measured. */
  begin(key: string, at: number) {
    if (at < this.since - LIVE_SLACK_MS) return;
    const prev = this.open.get(key);
    if (prev) {
      if (prev.turnAt === at) {
        markTurnChanges(this.db, key, at, "pending"); // the same turn, told again
        return;
      }
      // A new turn with no end mark for the last: the last ended here.
      this.open.delete(key);
      this.track(key, prev, this.finish(key, prev, at));
    }
    const row = this.db.prepare("SELECT cwd FROM sessions WHERE key = ?").get(key) as { cwd?: string } | undefined;
    const cwd = row?.cwd;
    if (!cwd || this.shots.skipReason(cwd)) return;
    const base = this.shots.snapshot(cwd);
    base.catch((error) => console.log(`[changes] ${key.slice(0, 20)}: no baseline (${(error as Error).message})`));
    this.open.set(key, { cwd, turnAt: at, baselineAt: Date.now(), base });
    // The turn's record (turn-records.ts) says a measurement is under way. A turn that got no baseline above,
    // or was read as history, keeps `none`: it will never have a row here.
    markTurnChanges(this.db, key, at, "pending");
  }

  /**
   * The session's turn that began at `turnAt` ended at `endAt`. A measurement is named by its session and its
   * start: an end that arrives late, after the session's next turn began, leaves that turn's measurement alone.
   */
  end(key: string, turnAt: number, endAt: number) {
    const turn = this.open.get(key);
    if (!turn || turn.turnAt !== turnAt) return;
    this.open.delete(key);
    this.track(key, turn, this.finish(key, turn, endAt));
  }

  /**
   * The session's turn that began at `turnAt` was over the instant it began (the client began another turn at the
   * same moment). It had no time to change a file: it gets no row, and its record says none.
   */
  drop(key: string, turnAt: number) {
    const turn = this.open.get(key);
    if (!turn || turn.turnAt !== turnAt) return;
    this.open.delete(key);
    turn.base.catch(() => {});
    markTurnChanges(this.db, key, turnAt, "none");
  }

  /** A turn being finished in the background: logged if it fails, and waited for by settled(). */
  private track(key: string, turn: Open, work: Promise<void>) {
    const done = work
      .catch((error) => {
        console.log(`[changes] ${key.slice(0, 20)}: ${(error as Error).message}`);
        // No baseline, or the comparison failed: this turn will have no row.
        markTurnChanges(this.db, key, turn.turnAt, "none");
      })
      .finally(() => this.finishing.delete(done));
    this.finishing.add(done);
  }

  /**
   * Resolves once nothing started so far is still running: turns being
   * finished, and the git work they queued (a tidy included). Open turns
   * aren't waited for; they finish when their end mark comes.
   */
  async settled(): Promise<void> {
    while (this.finishing.size) await Promise.all(this.finishing);
    await this.shots.settled();
  }

  private async finish(key: string, turn: Open, endAt: number) {
    const from = await turn.base;
    const to = await this.shots.snapshot(turn.cwd);
    const changed = await this.shots.diff(turn.cwd, from, to);

    // Late baseline: a model call of this turn finished before it was taken. Only calls after the turn's start
    // count: the previous turn's last reply often lands milliseconds before the next prompt (a queued or injected
    // message), and it changed nothing in this turn.
    const early = this.db.prepare("SELECT COUNT(*) AS n FROM events WHERE session = ? AND at > ? AND at < ?").get(key, turn.turnAt, turn.baselineAt) as {
      n: number;
    };
    // Other sessions in the same folder that did something during the turn.
    const others = (
      this.db
        .prepare(
          `SELECT DISTINCT s.key FROM sessions s JOIN events e ON e.session = s.key
           WHERE s.key <> ? AND lower(s.cwd) = lower(?) AND e.at BETWEEN ? AND ?`,
        )
        .all(key, turn.cwd, turn.turnAt, endAt + 2000) as Array<{ key: string }>
    ).map((r) => r.key);
    const othersOpen = [...this.open.entries()].filter(([k, t]) => k !== key && slash(t.cwd) === slash(turn.cwd)).map(([k]) => k);
    const shared = others.length > 0 || othersOpen.length > 0;

    // What this turn's own tool calls named, for attribution when the folder was shared.
    let named = "";
    if (shared) {
      const items = conversation(this.db, this.engine, key, 2000) ?? [];
      named = slash(
        items
          .filter((i) => i.tool && (i.at === undefined || (i.at >= turn.turnAt - 1000 && i.at <= endAt + 2000)))
          .map((i) => i.tool!.input ?? "")
          .join("\n"),
      );
    }
    const files: StoredFile[] = changed.map((f) => {
      const base = f.path.split("/").pop()!.toLowerCase();
      const attributed = !shared || named.includes(slash(f.path)) || (base.length > 3 && named.includes(base)) || (!!f.old && named.includes(slash(f.old)));
      return { ...f, attributed };
    });

    const status: TurnStatus = early.n > 0 ? "partial" : shared ? "shared" : "complete";
    const note =
      status === "partial"
        ? "The workspace was first read after this turn had already started working; files changed before that may be missing."
        : status === "shared"
          ? `Another session in this folder was active during this turn (${[...new Set([...others, ...othersOpen])].length}); only files this turn's own tool calls named are attributed to it.`
          : undefined;
    // The row and its turn record's link to it are one write: a stop between them can't leave a row no record names.
    // A savepoint, so it holds whether or not something else has a transaction open.
    this.db.exec("SAVEPOINT turn_changes_row");
    try {
      const row = this.db
        .prepare("INSERT INTO turn_changes (session, turn_at, end_at, status, note, files) VALUES (?, ?, ?, ?, ?, ?)")
        .run(key, turn.turnAt, endAt, status, note ?? null, JSON.stringify(files));
      markTurnChanges(this.db, key, turn.turnAt, "recorded", row.lastInsertRowid);
      this.db.exec("RELEASE turn_changes_row");
    } catch (error) {
      this.db.exec("ROLLBACK TO turn_changes_row; RELEASE turn_changes_row");
      throw error;
    }
    if (files.length) console.log(`[changes] ${key.slice(0, 20)}: ${files.length} file(s) changed (${status})`);
    this.engine.emit("change");
    // Older snapshot data can go once no turn in this folder still needs it.
    if (![...this.open.values()].some((t) => slash(t.cwd) === slash(turn.cwd))) this.shots.tidy(turn.cwd);
  }
}

/** A session's measured turns, oldest first, for the page. */
export function turnChangesOf(db: Db, key: string): TurnChangesView[] {
  return (db.prepare("SELECT turn_at, end_at, status, note, files FROM turn_changes WHERE session = ? ORDER BY turn_at").all(key) as any[]).map((r) => ({
    turnAt: r.turn_at,
    endAt: r.end_at,
    status: r.status,
    note: r.note ?? undefined,
    files: JSON.parse(r.files),
  }));
}
