// Team wake-ups (docs/adr/0007-team-coordination-loop.md, "Wake-ups"; docs/team.md).
//
// A wake-up is a short fixed message from Agent Connector itself that tells one session to call list_tasks. It never
// carries a task's text, the goal or any agent's words: the recipient reads its work through its own view.
//
// Causes. Each event a session should hear of is one cause: a reason, and the record it is about. The module that
// owns the event calls arise() in the transaction that made it possible, and arise() only writes rows. A cause is
// one row for one recipient, reason and record. A repeat of it is refused, except that the recipient's own refused
// attempt renews it once per attempt. The leader's own causes name no session: they belong to whichever designation
// leads the run when the wake-up is sent, so a change of leader moves them in the statement that makes it (storage
// does that, migration 44).
//
// Sending. tick() gathers a recipient's waiting causes into its one waiting wake-up, asks the owning module whether
// each cause still stands (the `stands` registry: a reason with no predicate never sends), drops the ones that
// don't, cancels the wake-up only when none remain, and records in a fixed order why it waits. When nothing holds
// it, it goes through the messenger as any message does: every guard but the requesting sender's, every limiter
// (the run's turn and the owner's pauses), the journal, and the integration's delivery, which the billing gate
// wraps. The decision, the turn and the journal entry are one transaction, and the wake-up becomes `sending` in it.
// It is never sent twice: an engine that stops after that transaction finds it `sending` at its next start and
// records `uncertain`. Nothing here opens or starts a session.
//
// Settling. The recipient's own list_tasks call answers what is outstanding and settles every cause that arose
// before it. A wake-up nobody answers in UNANSWERED_MS is `unanswered`. A definite refusal never arrived, so its
// causes wait again, no sooner than a growing delay. An uncertain one stays outstanding, holding later ones, until
// the recipient reads its tasks or the owner dismisses it.
import { randomBytes } from "node:crypto";
import { TEAM_DEFAULTS, WAKE_REASONS, type TeamRun, type TeamWake, type WakeCause, type WakeHold, type WakeReason, type WakeState } from "./api-types.ts";
import type { Db } from "./db.ts";
import type { AgentAccess } from "./messaging/access.ts";
import type { AgentTool } from "./messaging/agent-tools.ts";
import { type Integrations, toolAllowed } from "./messaging/integration.ts";
import type { MessageState } from "./messaging/journal.ts";
import type { EngineSender, EngineSendResult } from "./messaging/messenger.ts";
import { freeMemoryMb, TEAM_REFUSALS, type TeamRuns, type WakeLimits, type WakeReadings, wakeHold } from "./team-runs.ts";
import { lastTurn } from "./turn-records.ts";
import { ClaimError } from "./working-errors.ts";

/** The whole text of a wake-up. `{id}` is the wake-up's own id; nothing else is ever put in. */
export const WAKE_TEXT = "Agent Connector team wake-up {id}: there is work waiting for this session. Call list_tasks.";
export const wakeText = (id: string) => WAKE_TEXT.replace("{id}", id);

/** A sent wake-up the recipient hasn't answered by reading its tasks is `unanswered` after this long. */
export const UNANSWERED_MS = 30 * 60_000;
/** After a definite refusal, the same causes aren't tried again before this, doubling each time up to the limit. */
export const REFUSED_RETRY_MS = 60_000;
export const REFUSED_RETRY_MAX_MS = 30 * 60_000;

/** The leader's own reasons: they follow the run, not a session. */
export const LEADER_REASONS: readonly WakeReason[] = ["plan-requested", "task-blocked", "task-stalled", "task-done", "plan-decided"];
/** The ones gathered for TEAM_DEFAULTS.leaderDigestMs before the leader is woken. */
const GROUPED: readonly WakeReason[] = ["task-blocked", "task-stalled", "task-done", "plan-decided"];
const TOOL = "list_tasks";
const NO_TURN = "team-wakes:no-turn";

/** Whether a cause still stands for this recipient now: the offer pending, the proposal reviewable, the plan needed. */
export type Stands = (cause: WakeCause, recipient: string, run: TeamRun) => boolean;

/**
 * Whether a run needs a plan from its leader. Until plans exist (milestone 4) this reads only what a run has: it
 * hasn't ended and a live designation leads it. Milestone 4 passes its own as `TeamWakesDeps.needsPlan`: no plan
 * proposed or approved.
 */
export const needsPlan = (run: TeamRun): boolean => run.state !== "ended" && run.leaderSession !== null;

/**
 * What arise() did. `repeat`: this recipient, reason and record already has its cause, and nothing but the
 * recipient's own refused attempt renews one. `standing`: it is already waiting or out. `attempt-used`: that attempt
 * already renewed it once.
 */
export type Arisen = { arisen: true; renewed: boolean } | { arisen: false; why: "run-ended" | "repeat" | "standing" | "attempt-used" };

export interface TeamWakesDeps {
  runs: TeamRuns;
  integrations: Integrations;
  access: AgentAccess;
  projectOf: (workspace: string | null) => string | null;
  /** The messenger's sender for this module (Messenger.engineSender), taken once when the engine is composed. */
  send: EngineSender;
  /** The messaging journal's state for a message, to settle a wake-up an earlier engine left `sending`. */
  messageState: (messageId: string) => MessageState | null;
  /** Whether a run needs a plan now. Milestone 4 supplies its own. */
  needsPlan?: (run: TeamRun) => boolean;
  /** Sessions working now and free memory. Default: open turn records, and the operating system's reading. */
  readings?: () => WakeReadings;
  limits?: () => WakeLimits;
  unansweredMs?: number;
  clock?: () => number;
  onChange?: () => void;
}

interface CauseRow {
  seq: number;
  run: string;
  recipient: string | null;
  reason: WakeReason;
  subject: string;
  task: string | null;
  state: "waiting" | "sent" | "seen" | "dropped";
  wake: string | null;
  leader: string | null;
  armed: number;
  raised: number;
  at: number;
}
interface WakeRow {
  id: string;
  run: string;
  recipient: string;
  state: WakeState;
  hold: WakeHold | null;
  message: string | null;
  causes: string | null;
  retry_at: number | null;
  refusals: number;
  created_at: number;
  sent_at: number | null;
  read_at: number | null;
  settled_at: number | null;
  dismissed_at: number | null;
}

/** A wake-up this read answers: none of the causes it went for arose after the read began. */
const SHOWN = "NOT EXISTS (SELECT 1 FROM team_wake_causes c WHERE c.wake = team_wakes.id AND c.state = 'sent' AND c.armed > ?)";
const OUTSTANDING = "(state IN ('sending', 'sent') OR (state = 'uncertain' AND dismissed_at IS NULL))";
const isReason = (v: unknown): v is WakeReason => (WAKE_REASONS as readonly unknown[]).includes(v);
const causeOf = (r: CauseRow): WakeCause => ({ reason: r.reason, subject: r.subject, task: r.task, at: Number(r.at) });
const text = (v: unknown, max: number) => typeof v === "string" && v.length >= 1 && v.length <= max;

/** "<agent>:<session id>", split at the first colon. */
function endpointOf(recipient: string): { agent: string; sessionId: string } | null {
  const i = recipient.indexOf(":");
  return i > 0 && i < recipient.length - 1 ? { agent: recipient.slice(0, i), sessionId: recipient.slice(i + 1) } : null;
}

/** Sessions in the middle of a turn now, by their turn records (src/turn-records.ts). */
export const openTurns = (db: Db): number => Number((db.prepare("SELECT COUNT(*) AS n FROM turn_records WHERE ended_at IS NULL").get() as { n: number }).n);

export class TeamWakes {
  private readonly db: Db;
  private readonly deps: TeamWakesDeps;
  private readonly clock: () => number;
  private readonly predicates = new Map<WakeReason, Stands>();
  /** Wake-ups this process is handing over now: their result is on its way. */
  private readonly inFlight = new Set<string>();
  /** Recipients a pass is deciding for now: a slow handoff to one session never holds up another's wake-up. */
  private readonly deciding = new Set<string>();

  /**
   * The owning modules' predicates, one per reason, each registered once when the engine is composed. Before a send,
   * every cause is asked by itself. A reason nobody registered never sends: its causes wait.
   */
  readonly stands = {
    register: (reason: WakeReason, predicate: Stands): void => {
      if (!isReason(reason)) throw new TypeError("Not a wake-up reason.");
      if (this.predicates.has(reason)) throw new Error(`Whether "${reason}" stands is already decided by another module.`);
      this.predicates.set(reason, predicate);
    },
    has: (reason: WakeReason): boolean => this.predicates.has(reason),
  };

  constructor(db: Db, deps: TeamWakesDeps) {
    this.db = db;
    this.deps = deps;
    this.clock = deps.clock ?? Date.now;
    const needs = deps.needsPlan ?? needsPlan;
    this.stands.register("plan-requested", (_cause, _recipient, run) => needs(run));
  }

  /** Joins the caller's open transaction, or runs its own. */
  private tx<T>(fn: () => T): T {
    if (this.db.isTransaction) return fn();
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const out = fn();
      this.db.exec("COMMIT");
      return out;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  private nextArmed(): number {
    return this.mark() + 1;
  }

  /** The place of the latest arising: a read settles only what arose up to the mark taken before it. */
  mark(): number {
    return Number((this.db.prepare("SELECT coalesce(MAX(armed), 0) AS n FROM team_wake_causes").get() as { n: number }).n);
  }

  /**
   * An event `recipient` should hear of, in `run`. Call it in the transaction that made the event possible: it joins
   * that transaction and only writes rows. `recipient` is "<agent>:<session id>" for the worker's and the reviewer's
   * reasons, and null for the leader's own, which go to whoever leads the run when the wake-up is sent.
   *
   * `cause.subject` is the record the event is about (this offer, this proposal, this plan, this claim's block). One
   * recipient, reason and subject is one cause for good: a repeat is refused, whatever any other session did. Only
   * `attempt` renews it: the id of the recipient's own recorded refused attempt to take the work (it tried to accept
   * the offer and had no room), passed when room returns with the offer still pending. Each attempt renews once.
   */
  arise(
    cause: { reason: WakeReason; subject: string; task?: string | null },
    recipient: string | null,
    run: string,
    opts: { attempt?: string; now?: number } = {},
  ): Arisen {
    if (!isReason(cause?.reason)) throw new TypeError("Not a wake-up reason.");
    if (!text(cause.subject, 200)) throw new TypeError("A cause names the record it is about.");
    const task = cause.task ?? null;
    if (task !== null && !text(task, 200)) throw new TypeError("A cause's task is its id.");
    const leaders = LEADER_REASONS.includes(cause.reason);
    if (leaders ? recipient !== null : typeof recipient !== "string" || !endpointOf(recipient))
      throw new TypeError(leaders ? "A leader's cause names no session: it follows the run." : "A cause names its recipient as <agent>:<session id>.");
    if (opts.attempt !== undefined && (leaders || !text(opts.attempt, 200))) throw new TypeError("An attempt is the recipient's own, by its id.");
    const now = opts.now ?? this.clock();
    return this.tx((): Arisen => {
      const live = this.db.prepare("SELECT 1 FROM team_runs WHERE id = ? AND state <> 'ended'").get(run);
      if (!live) return { arisen: false, why: "run-ended" };
      const row = this.db
        .prepare("SELECT * FROM team_wake_causes WHERE run = ? AND coalesce(recipient, '') = ? AND reason = ? AND subject = ?")
        .get(run, recipient ?? "", cause.reason, cause.subject) as CauseRow | undefined;
      if (!row) {
        this.db
          .prepare("INSERT INTO team_wake_causes(run, recipient, reason, subject, task, state, armed, first_at, at) VALUES (?, ?, ?, ?, ?, 'waiting', ?, ?, ?)")
          .run(run, recipient, cause.reason, cause.subject, task, this.nextArmed(), now, now);
        return { arisen: true, renewed: false };
      }
      if (opts.attempt === undefined) return { arisen: false, why: "repeat" };
      if (row.state === "waiting") return { arisen: false, why: "standing" };
      if (row.state === "sent" && row.wake && this.db.prepare(`SELECT 1 FROM team_wakes WHERE id = ? AND ${OUTSTANDING}`).get(row.wake))
        return { arisen: false, why: "standing" };
      if (this.db.prepare("SELECT 1 FROM team_wake_attempts WHERE cause = ? AND attempt = ?").get(row.seq, opts.attempt))
        return { arisen: false, why: "attempt-used" };
      const raised = Number(row.raised) + 1;
      this.db.prepare("INSERT INTO team_wake_attempts(cause, attempt, raised, at) VALUES (?, ?, ?, ?)").run(row.seq, opts.attempt, raised, now);
      this.db
        .prepare(
          "UPDATE team_wake_causes SET state = 'waiting', why = NULL, wake = NULL, leader = NULL, settled_at = NULL, attempt = ?, raised = ?, armed = ?, at = ? WHERE seq = ?",
        )
        .run(opts.attempt, raised, this.nextArmed(), now, row.seq);
      return { arisen: true, renewed: true };
    });
  }

  // ---- reading ----

  /** One cheap read: whether there is anything a tick could do. False wherever no project has a team run. */
  private active(): boolean {
    const row = this.db
      .prepare("SELECT EXISTS (SELECT 1 FROM team_runs WHERE state <> 'ended') OR EXISTS (SELECT 1 FROM team_wakes WHERE state IN ('sending', 'sent')) AS n")
      .get() as { n: number };
    return Number(row.n) === 1;
  }

  private wakeRow(id: string): WakeRow | undefined {
    return this.db.prepare("SELECT * FROM team_wakes WHERE id = ?").get(id) as WakeRow | undefined;
  }

  private waitingWake(recipient: string): WakeRow | undefined {
    return this.db.prepare("SELECT * FROM team_wakes WHERE recipient = ? AND state = 'waiting'").get(recipient) as WakeRow | undefined;
  }

  private outstanding(recipient: string): boolean {
    return !!this.db.prepare(`SELECT 1 FROM team_wakes WHERE recipient = ? AND ${OUTSTANDING}`).get(recipient);
  }

  /** The recipient's waiting causes in a run, oldest first: its own, and the leader's while it leads the run. */
  private waitingCauses(recipient: string, run: TeamRun): CauseRow[] {
    return this.db
      .prepare("SELECT * FROM team_wake_causes WHERE run = ? AND state = 'waiting' AND (recipient = ? OR (recipient IS NULL AND ?)) ORDER BY armed, seq")
      .all(run.id, recipient, run.leaderSession === recipient ? 1 : 0) as unknown as CauseRow[];
  }

  private view(row: WakeRow): TeamWake {
    let causes: WakeCause[] = [];
    if (row.state === "waiting") {
      const run = this.deps.runs.run(row.run);
      if (run) causes = this.waitingCauses(row.recipient, run).map(causeOf);
    } else if (row.causes) causes = JSON.parse(row.causes) as WakeCause[];
    return {
      id: row.id,
      run: row.run,
      recipient: row.recipient,
      causes,
      state: row.state,
      hold: row.hold,
      messageId: row.message,
      createdAt: Number(row.created_at),
      sentAt: row.sent_at === null ? null : Number(row.sent_at),
      settledAt: row.settled_at === null ? null : Number(row.settled_at),
    };
  }

  /** Wake-ups, newest first, each with its causes, its state and why it waits: for the owner's page only. */
  list(filter: { run?: string | null; project?: string | null } = {}, limit = 100): TeamWake[] {
    const n = Math.max(1, Math.min(500, Math.floor(Number(limit)) || 100));
    const rows = (filter.run
      ? this.db.prepare("SELECT * FROM team_wakes WHERE run = ? ORDER BY created_at DESC, id LIMIT ?").all(filter.run, n)
      : filter.project
        ? this.db
            .prepare("SELECT w.* FROM team_wakes w JOIN team_runs r ON r.id = w.run WHERE r.project = ? ORDER BY w.created_at DESC, w.id LIMIT ?")
            .all(filter.project, n)
        : this.db.prepare("SELECT * FROM team_wakes ORDER BY created_at DESC, id LIMIT ?").all(n)) as unknown as WakeRow[];
    return rows.map((r) => this.view(r));
  }

  wake(id: string): TeamWake | null {
    const row = this.wakeRow(id);
    return row ? this.view(row) : null;
  }

  /** A run's causes that wait for a leader it doesn't have now: nobody is woken for them until one is named. */
  leaderless(run: string): WakeCause[] {
    const view = this.deps.runs.run(run);
    if (!view || view.leaderSession !== null) return [];
    return (
      this.db
        .prepare("SELECT * FROM team_wake_causes WHERE run = ? AND state = 'waiting' AND recipient IS NULL ORDER BY armed, seq")
        .all(run) as unknown as CauseRow[]
    ).map(causeOf);
  }

  /**
   * Per provider, whether billing would refuse its deliveries now (Subscription Only with nothing left to use), in
   * billing's own words, or null. For the owner before a run starts and beside it after: wake-ups to such a provider
   * wait with hold `billing`. It reads what the delivery gate itself reads, and changes nothing.
   */
  billing(): Array<{ agent: string; name: string; refuses: string | null }> {
    return this.deps.integrations
      .all()
      .filter((i) => i.delivery)
      .map((i) => ({ agent: i.id, name: i.name ?? i.id, refuses: i.delivery?.nativeBlocked ?? null }));
  }

  // ---- the owner ----

  /** The owner dismisses an uncertain wake-up: it stops holding later ones. It is never sent again either way. */
  dismiss(id: string, now = this.clock()): TeamWake {
    const out = this.tx(() => {
      const row = typeof id === "string" ? this.wakeRow(id) : undefined;
      if (!row) throw new ClaimError("wake-unknown", "There is no such wake-up.");
      if (row.state !== "uncertain" || row.dismissed_at !== null) throw new ClaimError("wake-not-uncertain", "Only an uncertain wake-up can be dismissed.");
      this.db.prepare("UPDATE team_wakes SET dismissed_at = ?, settled_at = ? WHERE id = ?").run(now, now, id);
      return this.view(this.wakeRow(id)!);
    });
    this.deps.onChange?.();
    return out;
  }

  // ---- the recipient's own read ----

  /**
   * The recipient read its tasks in `project`. What was outstanding to it is answered, and every cause of its own
   * that arose up to `mark` (taken before the read) is settled: it has seen that work. A cause that arose during the
   * read keeps waiting, and a wake-up that went for such a cause isn't answered by this read. A waiting wake-up left
   * with no cause is cancelled.
   */
  seen(recipient: string, project: string, mark: number, now = this.clock()): void {
    if (mark <= 0) return;
    const changed = this.tx(() => {
      let n = 0;
      // The project's open run, and any earlier run that still has a wake-up out to this session.
      const runs = this.db
        .prepare(
          `SELECT id FROM team_runs WHERE project = ? AND (state <> 'ended' OR id IN (SELECT run FROM team_wakes WHERE recipient = ? AND ${OUTSTANDING}))`,
        )
        .all(project, recipient) as Array<{ id: string }>;
      for (const { id } of runs) {
        const run = this.deps.runs.run(id);
        if (!run) continue;
        n += Number(
          this.db
            .prepare(
              `UPDATE team_wakes SET state = 'answered', settled_at = ? WHERE run = ? AND recipient = ? AND (state = 'sent' OR (state = 'uncertain' AND dismissed_at IS NULL)) AND ${SHOWN}`,
            )
            .run(now, id, recipient, mark).changes,
        );
        n += Number(
          this.db.prepare(`UPDATE team_wakes SET read_at = ? WHERE run = ? AND recipient = ? AND state = 'sending' AND ${SHOWN}`).run(now, id, recipient, mark)
            .changes,
        );
        if (run.state === "ended") continue;
        n += Number(
          this.db
            .prepare(
              "UPDATE team_wake_causes SET state = 'seen', settled_at = ? WHERE run = ? AND recipient = ? AND state IN ('waiting', 'sent') AND armed <= ?",
            )
            .run(now, id, recipient, mark).changes,
        );
        if (run.leaderSession === recipient)
          n += Number(
            this.db
              .prepare(
                "UPDATE team_wake_causes SET state = 'seen', settled_at = ?, leader = ? WHERE run = ? AND recipient IS NULL AND state IN ('waiting', 'sent') AND armed <= ?",
              )
              .run(now, run.leader, id, mark).changes,
          );
        const waiting = this.waitingWake(recipient);
        if (waiting && waiting.run === id && !this.waitingCauses(recipient, run).length) n += this.cancel(waiting.id, now);
      }
      return n;
    });
    if (changed) this.deps.onChange?.();
  }

  /**
   * list_tasks, watched: the caller's own successful read of a project settles its wake-ups. The tool's answer is
   * untouched, and a failure to record the read never fails the call.
   */
  watching(tool: AgentTool): AgentTool {
    if (tool.name !== TOOL) throw new Error("Only list_tasks answers a wake-up.");
    return {
      ...tool,
      run: async (call) => {
        const mark = this.mark();
        const out = await tool.run(call);
        const project = (out as { project?: unknown } | null)?.project;
        if (mark > 0 && typeof project === "string") {
          try {
            this.seen(`${call.principal.agent}:${call.principal.sessionId}`, project, mark);
          } catch (error) {
            console.error("team wake-ups: a read couldn't be recorded:", (error as Error).message);
          }
        }
        return out;
      },
    };
  }

  // ---- the tick ----

  private cancel(id: string, now: number): number {
    return Number(
      this.db.prepare("UPDATE team_wakes SET state = 'cancelled', hold = NULL, settled_at = ? WHERE id = ? AND state = 'waiting'").run(now, id).changes,
    );
  }

  private hold(id: string, hold: WakeHold | null): number {
    return Number(this.db.prepare("UPDATE team_wakes SET hold = ? WHERE id = ? AND state = 'waiting' AND hold IS NOT ?").run(hold, id, hold).changes);
  }

  /**
   * Each waiting cause asked by itself. One that no longer stands is dropped. One whose reason nobody decides, or
   * whose predicate failed, keeps waiting and is never sent on a guess. Runs inside a transaction.
   */
  private standing(recipient: string, run: TeamRun, now: number): { send: CauseRow[]; kept: number } {
    const send: CauseRow[] = [];
    let kept = 0;
    for (const row of this.waitingCauses(recipient, run)) {
      const predicate = this.predicates.get(row.reason);
      let stands: boolean | null = null;
      if (predicate) {
        try {
          stands = predicate(causeOf(row), recipient, run) === true;
        } catch {
          stands = null;
        }
      }
      if (stands === true) send.push(row);
      else if (stands === null) kept++;
      else
        this.db
          .prepare("UPDATE team_wake_causes SET state = 'dropped', why = 'gone', settled_at = ?, leader = ? WHERE seq = ? AND state = 'waiting'")
          .run(now, row.recipient === null ? run.leader : null, row.seq);
    }
    return { send, kept };
  }

  /** Who has something waiting, each with the run it is in: a waiting wake-up's own run first. */
  private targets(): Array<{ recipient: string; run: string }> {
    const out = new Map<string, string>();
    for (const w of this.db.prepare("SELECT recipient, run FROM team_wakes WHERE state = 'waiting' ORDER BY created_at, id").all() as Array<{
      recipient: string;
      run: string;
    }>)
      out.set(w.recipient, w.run);
    const causes = this.db
      .prepare("SELECT run, recipient, MIN(armed) AS first FROM team_wake_causes WHERE state = 'waiting' GROUP BY run, recipient ORDER BY first")
      .all() as Array<{ run: string; recipient: string | null }>;
    for (const c of causes) {
      const recipient = c.recipient ?? this.deps.runs.run(c.run)?.leaderSession ?? null;
      if (recipient && !out.has(recipient)) out.set(recipient, c.run);
    }
    return [...out].map(([recipient, run]) => ({ recipient, run }));
  }

  /**
   * One pass: settle what an earlier engine left, time out what nobody answered, and for each recipient with
   * something waiting, decide whether its wake-up goes now. With no team run anywhere it is one read and nothing
   * else. Run from the engine's housekeeping. A recipient an earlier pass is still deciding for is left to that pass.
   */
  async tick(now = this.clock()): Promise<void> {
    if (!this.active()) return;
    let changed = this.reconcile(now) > 0;
    const limit = now - (this.deps.unansweredMs ?? UNANSWERED_MS);
    if (this.db.prepare("UPDATE team_wakes SET state = 'unanswered', settled_at = ? WHERE state = 'sent' AND sent_at <= ?").run(now, limit).changes)
      changed = true;
    const sends: Array<Promise<boolean>> = [];
    for (const target of this.targets()) {
      if (this.deciding.has(target.recipient)) continue;
      this.deciding.add(target.recipient);
      sends.push(this.consider(target.recipient, target.run, now).finally(() => this.deciding.delete(target.recipient)));
    }
    for (const result of await Promise.allSettled(sends)) {
      if (result.status === "fulfilled") changed ||= result.value;
      else console.error("team wake-ups: a wake-up couldn't be decided:", (result.reason as Error)?.message);
    }
    if (changed) this.deps.onChange?.();
  }

  /** The holds read from the ledger alone, in their order: nothing here waits for anything. */
  private earlyHold(recipient: string, run: TeamRun, send: CauseRow[], now: number): WakeHold | null {
    // Nothing that can be sent: every cause left is one nobody decides.
    if (!send.length) return "not-permitted";
    if (send.every((c) => GROUPED.includes(c.reason)) && Math.min(...send.map((c) => Number(c.at))) + TEAM_DEFAULTS.leaderDigestMs > now) return "grouping";
    if (this.outstanding(recipient)) return "outstanding";
    if (this.deps.runs.pausedAll().paused || run.state === "paused") return "paused";
    if (run.turnsUsed >= run.turnLimit) return "turn-limit";
    return null;
  }

  /** Whether the session's last turn record is open (src/turn-records.ts). */
  private turnOpen(recipient: string): boolean {
    const turn = lastTurn(this.db, recipient);
    return turn !== null && turn.endedAt === null;
  }

  private resources(): WakeHold | null {
    const readings = this.deps.readings?.() ?? { workingSessions: openTurns(this.db), freeMemoryMb: freeMemoryMb() };
    return wakeHold(readings, this.deps.limits?.());
  }

  /**
   * One recipient: its causes, then why its wake-up waits, in the order of WAKE_HOLDS, then the send. Returns whether
   * anything was written.
   */
  private async consider(recipient: string, runId: string, now: number): Promise<boolean> {
    const run = this.deps.runs.run(runId);
    if (!run || run.state === "ended") return false;
    const first = this.tx(() => {
      const before = this.db.prepare("SELECT total_changes() AS n").get() as { n: number };
      const { send, kept } = this.standing(recipient, run, now);
      let wake = this.waitingWake(recipient);
      if (!send.length && !kept) {
        if (wake) this.cancel(wake.id, now);
      } else if (!wake) {
        const id = `w-${randomBytes(6).toString("hex")}`;
        this.db.prepare("INSERT INTO team_wakes(id, run, recipient, state, created_at) VALUES (?, ?, ?, 'waiting', ?)").run(id, run.id, recipient, now);
        wake = this.waitingWake(recipient);
      }
      const after = this.db.prepare("SELECT total_changes() AS n").get() as { n: number };
      return { send, wake: send.length || kept ? wake : undefined, wrote: Number(after.n) !== Number(before.n) };
    });
    const wake = first.wake;
    if (!wake || wake.run !== run.id) return first.wrote;
    const held = (hold: WakeHold) => this.hold(wake.id, hold) > 0 || first.wrote;
    const early = this.earlyHold(recipient, run, first.send, now);
    if (early) return held(early);
    const to = endpointOf(recipient);
    const integration = to ? this.deps.integrations.get(to.agent) : undefined;
    const delivery = integration?.delivery;
    if (!to || !integration || !delivery) return held("not-permitted");
    let active: boolean | "unknown" = "unknown";
    try {
      active = (await delivery.turnActive?.(to.sessionId)) ?? "unknown";
    } catch {
      active = "unknown";
    }
    if (active === true || this.turnOpen(recipient)) return held("busy");
    let session: { workspace: string | null } | null = null;
    try {
      const eligible = await integration.sessions?.eligibility(to.sessionId);
      if (eligible?.ok) session = eligible.session;
    } catch {
      session = null;
    }
    if (!session) return held("closed");
    let available: ReturnType<typeof delivery.availability>;
    try {
      available = delivery.availability(to.sessionId, { from: { kind: "system", component: "team-wakes" }, text: wakeText(wake.id) });
    } catch {
      return held("closed");
    }
    if (!available.ok || available.needsWake) return held("closed");
    const resources = this.resources();
    if (resources) return held(resources);
    if (delivery.nativeBlocked) return held("billing");
    const principal = { kind: "agent-session" as const, agent: to.agent, sessionId: to.sessionId, workspace: null, evidence: [], trust: "routing" as const };
    if (
      !this.deps.access.check(principal, to.agent).ok ||
      !this.deps.integrations.participation(to.agent, to.sessionId).ok ||
      this.deps.projectOf(session.workspace) !== run.project ||
      !toolAllowed(integration, TOOL)
    )
      return held("not-permitted");
    // After a definite refusal the same causes wait a while: the client said no, and asking at once would only repeat it.
    if (wake.retry_at !== null && Number(wake.retry_at) > now) return held("not-permitted");
    await this.send(wake.id, recipient, to, run.id, now);
    return true;
  }

  /**
   * The send. The messenger decides in one transaction; inside it the last look runs (`before`), and once every
   * guard and limiter allowed it and the journal holds the message, the wake-up becomes `sending` with the causes
   * it goes for (`accepted`). Then the handoff, and what it gave is recorded.
   */
  private async send(id: string, recipient: string, to: { agent: string; sessionId: string }, runId: string, now: number): Promise<void> {
    let going: CauseRow[] = [];
    let leader: string | null = null;
    this.inFlight.add(id);
    let result: EngineSendResult;
    try {
      result = await this.deps.send(
        {
          key: id,
          to,
          text: wakeText(id),
          before: () => {
            const row = this.wakeRow(id);
            if (!row || row.state !== "waiting") return "team-wakes:settled";
            const run = this.deps.runs.run(runId);
            if (!run || run.state === "ended") return "team-wakes:run-ended";
            const { send, kept } = this.standing(recipient, run, now);
            if (!send.length && !kept) {
              this.cancel(id, now);
              return "team-wakes:no-cause";
            }
            // Everything the pass read before it waited for the session's client, read again here, where nothing
            // can change between the reading and the decision: the run, what is outstanding, the pauses, the
            // limit, the session's open turn, the machine, and the delay after a refusal.
            const hold =
              this.earlyHold(recipient, run, send, now) ??
              (this.turnOpen(recipient) ? "busy" : null) ??
              this.resources() ??
              (row.retry_at !== null && Number(row.retry_at) > now ? "not-permitted" : null);
            if (hold) {
              this.hold(id, hold);
              return "team-wakes:held";
            }
            going = send;
            leader = run.leader;
            return null;
          },
          accepted: (messageId) => {
            this.db
              .prepare("UPDATE team_wakes SET state = 'sending', hold = NULL, message = ?, causes = ?, sending_at = ? WHERE id = ? AND state = 'waiting'")
              .run(messageId, JSON.stringify(going.map(causeOf)), now, id);
            const sent = this.db.prepare(
              "UPDATE team_wake_causes SET state = 'sent', wake = ?, leader = ?, settled_at = ? WHERE seq = ? AND state = 'waiting'",
            );
            for (const c of going) sent.run(id, c.recipient === null ? leader : null, now, c.seq);
            // A wake-up always costs a turn of its own run. If the limiters placed the session elsewhere and
            // reserved none here, it isn't sent: this takes the message back, and the wake-up waits.
            const turn = this.db.prepare("SELECT 1 FROM team_turns WHERE message = ? AND run = ? AND state = 'reserved'").get(messageId, runId);
            return turn ? undefined : NO_TURN;
          },
        },
        now,
      );
    } catch (error) {
      // What became of it isn't known here. If it was allowed, it is `sending`, and the next pass records it from
      // the journal: uncertain unless the journal knows better. It is not sent again.
      console.error("team wake-ups: a send didn't finish:", (error as Error).message);
      return;
    } finally {
      this.inFlight.delete(id);
    }
    if ("heldBack" in result) {
      if (result.heldBack === NO_TURN) this.hold(id, "not-permitted");
      if (result.heldBack.startsWith("team-wakes:")) return;
      this.hold(id, holdOf(result));
      return;
    }
    this.tx(() => this.record(id, result.state, this.clock()));
  }

  /** What the handoff gave, written on the wake-up. A definite refusal never arrived: its causes wait again. */
  private record(id: string, state: MessageState, now: number): boolean {
    const row = this.wakeRow(id);
    if (!row || row.state !== "sending") return false;
    if (state === "failed") {
      this.db.prepare("UPDATE team_wakes SET state = 'refused', settled_at = ? WHERE id = ?").run(now, id);
      const back = this.db
        .prepare("UPDATE team_wake_causes SET state = 'waiting', wake = NULL, leader = NULL, settled_at = NULL, armed = ? WHERE wake = ? AND state = 'sent'")
        .run(this.nextArmed(), id);
      const live = this.db.prepare("SELECT 1 FROM team_runs WHERE id = ? AND state <> 'ended'").get(row.run);
      if (Number(back.changes) && live) {
        const refusals = Number(row.refusals) + 1;
        const retryAt = now + Math.min(REFUSED_RETRY_MAX_MS, REFUSED_RETRY_MS * 2 ** (refusals - 1));
        const next = this.waitingWake(row.recipient);
        if (next) this.db.prepare("UPDATE team_wakes SET refusals = ?, retry_at = ? WHERE id = ?").run(refusals, retryAt, next.id);
        else
          this.db
            .prepare(
              "INSERT INTO team_wakes(id, run, recipient, state, hold, refusals, retry_at, created_at) VALUES (?, ?, ?, 'waiting', 'not-permitted', ?, ?, ?)",
            )
            .run(`w-${randomBytes(6).toString("hex")}`, row.run, row.recipient, refusals, retryAt, now);
      }
      return true;
    }
    if (state === "uncertain" || state === "accepted") {
      this.db.prepare("UPDATE team_wakes SET state = 'uncertain' WHERE id = ?").run(id);
      return true;
    }
    if (row.read_at !== null) this.db.prepare("UPDATE team_wakes SET state = 'answered', sent_at = ?, settled_at = ? WHERE id = ?").run(now, row.read_at, id);
    else this.db.prepare("UPDATE team_wakes SET state = 'sent', sent_at = ? WHERE id = ?").run(now, id);
    return true;
  }

  /**
   * A wake-up found `sending` that this process isn't handing over: an engine stopped after the send was allowed, or
   * the handoff's result was lost. It takes what the journal knows; a message the journal still has as accepted may
   * or may not have arrived, so the wake-up is `uncertain`. It is never sent again. Run at start, and by each pass.
   */
  reconcile(now = this.clock()): number {
    const rows = (this.db.prepare("SELECT * FROM team_wakes WHERE state = 'sending'").all() as unknown as WakeRow[]).filter((r) => !this.inFlight.has(r.id));
    if (!rows.length) return 0;
    return this.tx(() => {
      let n = 0;
      for (const row of rows) if (this.record(row.id, (row.message && this.deps.messageState(row.message)) || "uncertain", now)) n++;
      return n;
    });
  }
}

/** Why the messenger held a wake-up back, as the hold the owner reads. */
function holdOf(result: { heldBack: string; reason: string }): WakeHold {
  if (result.heldBack === "unavailable" || result.heldBack === "recipient-available") return "closed";
  if (result.heldBack === "native-billing") return "billing";
  if (result.reason === TEAM_REFUSALS.pausedAll || result.reason === TEAM_REFUSALS.runPaused) return "paused";
  if (result.reason === TEAM_REFUSALS.turnLimit) return "turn-limit";
  return "not-permitted";
}
