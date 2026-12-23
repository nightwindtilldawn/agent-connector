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
import { linkTurnChanges, markTurnChanges } from "./turn-records.ts";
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
/**
 * Whether two sessions work in one folder, for what each changed there: with both in a turn at once, neither turn's
 * changes can all be told apart. The wake-ups ask it too, so as not to bring that about (src/team-wakes.ts).
 */
export const sameFolder = (a: string, b: string) => slash(a) === slash(b);

export class TurnChanges {
  private db: Db;
  private engine: Engine;
  private shots: WorkspaceSnapshots;
  private since: number;
  private now: () => number;
  private open = new Map<string, Open>();
  private finishing = new Set<Promise<void>>();

  constructor(db: Db, engine: Engine, dataDir: string, since = Date.now(), now: () => number = Date.now) {
    this.db = db;
    this.engine = engine;
    this.shots = new WorkspaceSnapshots(dataDir);
    this.since = since;
    this.now = now;
  }

  /**
   * Called with each turn mark the engine reads, once the read that found it is stored (the engine's "turns"
   * event): what begins here runs on by itself, and can't be undone with a read that failed. Which marks begin and
   * end a measured turn is decided here, by these rules alone, the same whether or not turn records are kept beside
   * it (src/turn-records.ts): the records are only written on, to say where the measurement of a turn stands.
   * `begun`: this mark is the start of a turn whose record was made in that same read.
   */
  onTurn(e: TurnEvent, begun = false) {
    const at = e.at ?? this.now();
    if (at < this.since - LIVE_SLACK_MS) return; // reading history
    const key = `${e.agent}:${e.sessionId}`;
    if (e.phase === "start") {
      const prev = this.open.get(key);
      if (prev) {
        if (at - prev.turnAt < 2000) {
          // The same turn's prompt in several parts. (A record that begins at the very start being measured is
          // that turn's too: a client that names its turns can begin two in one instant.)
          this.note(key, () => markTurnChanges(this.db, key, prev.turnAt, "pending", begun && at === prev.turnAt));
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
      this.open.set(key, { cwd, turnAt: at, baselineAt: this.now(), base });
      // The record of the turn that begins at this very time, if there is one, says a measurement is under way.
      // A turn that got no baseline above, or was read as history, keeps `none`.
      this.note(key, () => markTurnChanges(this.db, key, at, "pending", begun));
      return;
    }
    const turn = this.open.get(key);
    if (!turn) return;
    this.open.delete(key);
    this.track(key, turn, this.finish(key, turn, at));
  }

  /**
   * The session's turn that began at `turnAt` ended at `endAt`, and no mark in its log said so (its process is
   * gone: src/turn-records.ts): the measurement under way for exactly that turn ends here. Any other is left alone.
   */
  end(key: string, turnAt: number, endAt: number) {
    const turn = this.open.get(key);
    if (!turn || turn.turnAt !== turnAt) return;
    this.open.delete(key);
    this.track(key, turn, this.finish(key, turn, endAt));
  }

  /**
   * Writes on a turn's record where its measurement stands. The measurement never depends on it: a note that can't
   * be written is logged, and the record keeps what it said (at most `pending` until the engine next starts, then
   * `none`, or the row itself if it covers the record's turn).
   */
  private note(key: string, write: () => void) {
    try {
      write();
    } catch (error) {
      console.log(`[changes] ${key.slice(0, 20)}: couldn't note the measurement on the turn's record (${(error as Error).message})`);
    }
  }

  /** A turn being finished in the background: logged if it fails, and waited for by settled(). */
  private track(key: string, turn: Open, work: Promise<void>) {
    const done = work
      .catch((error) => {
        console.log(`[changes] ${key.slice(0, 20)}: ${(error as Error).message}`);
        // No baseline, or the comparison failed: there will be no row for this measurement.
        this.note(key, () => markTurnChanges(this.db, key, turn.turnAt, "none"));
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
    const othersOpen = [...this.open.entries()].filter(([k, t]) => k !== key && sameFolder(t.cwd, turn.cwd)).map(([k]) => k);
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
    const insert = () =>
      this.db
        .prepare("INSERT INTO turn_changes (session, turn_at, end_at, status, note, files) VALUES (?, ?, ?, ?, ?, ?)")
        .run(key, turn.turnAt, endAt, status, note ?? null, JSON.stringify(files));
    // The row and the link to it from the record of exactly this turn are one write: a stop between them can't
    // leave the two apart. A savepoint, so it holds whether or not something else has a transaction open.
    let linked = false;
    try {
      this.db.exec("SAVEPOINT turn_changes_row");
      try {
        linkTurnChanges(this.db, key, turn.turnAt, endAt, insert().lastInsertRowid);
        this.db.exec("RELEASE turn_changes_row");
        linked = true;
      } catch (error) {
        this.db.exec("ROLLBACK TO turn_changes_row; RELEASE turn_changes_row");
        throw error;
      }
    } catch (error) {
      console.log(`[changes] ${key.slice(0, 20)}: couldn't write the row with its turn's record (${(error as Error).message})`);
    }
    // The row doesn't depend on the record: if the two couldn't be written together, it is written as it always
    // was, and the record says none.
    if (!linked) {
      insert();
      this.note(key, () => markTurnChanges(this.db, key, turn.turnAt, "none"));
    }
    if (files.length) console.log(`[changes] ${key.slice(0, 20)}: ${files.length} file(s) changed (${status})`);
    this.engine.emit("change");
    // Older snapshot data can go once no turn in this folder still needs it.
    if (![...this.open.values()].some((t) => sameFolder(t.cwd, turn.cwd))) this.shots.tidy(turn.cwd);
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
