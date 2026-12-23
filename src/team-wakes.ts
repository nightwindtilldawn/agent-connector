// Team wake-ups (docs/adr/0007-team-coordination-loop.md, "Wake-ups"; docs/team.md).
//
// A wake-up is a short fixed message from Agent Connector itself that tells one session to call list_tasks. It never
// carries a task's text, the goal or any agent's words: the recipient reads its work through its own view.
//
// Causes. Each event a session should hear of is one cause: a reason, and the record it is about. The module that
// owns the event calls arise() in the transaction that made it possible, and arise() only writes rows. A cause is
// one row for one recipient, reason and record. A repeat of it is refused, except that what the recipient itself did
// renews it, once each: an attempt that was refused, or a turn that ended with the work unfinished (src/team-owed.ts
// decides that). One dropped because it no longer stood told nobody, and waits again if it comes to stand again. The
// leader's own causes name no session: they belong to whichever designation leads the run when the wake-up is sent,
// so a change of leader moves them in the statement that makes it (storage does that, migration 44).
//
// Sending. tick() gathers a recipient's waiting causes, asks the owning module whether each still stands (the
// `stands` registry: a reason with no predicate never sends), and drops the ones that don't. A recipient has one
// waiting wake-up. When it has work in more than one run, that wake-up is for a run it can be woken for now, so work it
// can't be woken for never holds up work it can; with none, it says why it waits, in a fixed order. It is cancelled
// only when no cause remains anywhere. It goes through the messenger as any message does: every guard but the
// requesting sender's, every limiter (the run's turn and the owner's pauses), the journal, and the integration's
// delivery, which the billing gate wraps. The decision, the turn and the journal entry are one transaction, and the
// wake-up becomes `sending` in it. Right before the handoff, after any wait for billing, everything that allowed it is
// read again (look()): what was withdrawn meanwhile stops it, and it is recorded as refused, never as uncertain. It
// is never sent twice: an engine that stops after that transaction finds it `sending` at its next start and records
// `uncertain`. Nothing here opens or starts a session.
//
// Settling. While a wake-up is outstanding it follows its message in the journal, which may learn later that the
// message was refused, that nobody can tell, or that it arrived after all. The recipient's own list_tasks call answers
// it, also during the handoff. That call settles a cause only if its answer showed the cause's record (the `shows`
// registry: a reason with no predicate is not shown). A wake-up nobody answers in UNANSWERED_MS, or in the turn that
// took it, is `unanswered`. A definite refusal, whenever it is learned, means it never arrived, so its causes wait
// again, no sooner than a growing delay. An uncertain one stays outstanding, holding later ones, until the recipient
// reads its tasks or the owner dismisses it, and then what still stands of it waits again.
import { randomBytes } from "node:crypto";
import {
  type AgentWriteMode,
  type SessionReadiness,
  TEAM_DEFAULTS,
  type TeamMode,
  type TeamRun,
  type TeamWake,
  WAKE_REASONS,
  type WakeCause,
  type WakeHold,
  type WakeReason,
  type WakeState,
} from "./api-types.ts";
import type { Db } from "./db.ts";
import type { AgentAccess } from "./messaging/access.ts";
import type { AgentTool } from "./messaging/agent-tools.ts";
import { type Integrations, toolAllowed } from "./messaging/integration.ts";
import type { MessageState } from "./messaging/journal.ts";
import type { ReadinessSubject } from "./messaging/readiness.ts";
import type { EngineSender, EngineSendResult } from "./messaging/messenger.ts";
import type { ToldCause } from "./team-work.ts";
import { sameFolder } from "./turn-changes.ts";
import { freeMemoryMb, TEAM_REFUSALS, type TeamRuns, type WakeLimits, type WakeReadings, wakeHold } from "./team-runs.ts";
import { lastTurn } from "./turn-records.ts";
import { ClaimError } from "./working-errors.ts";

/** The whole text of a wake-up. `{id}` is the wake-up's own id; nothing else is ever put in. */
export const WAKE_TEXT = "Agent Connector team wake-up {id}: there is work waiting for this session. Call list_tasks.";
export const wakeText = (id: string) => WAKE_TEXT.replace("{id}", id);

/** A sent wake-up the recipient hasn't answered by reading its tasks is `unanswered` after this long. */
export const UNANSWERED_MS = 30 * 60_000;
/** Another session's turn in the recipient's folder holds a wake-up no longer than this, from when nothing else did. */
export const FOLDER_BUSY_MS = 30 * 60_000;
/** After a definite refusal, the same causes aren't tried again before this, doubling each time up to the limit. */
export const REFUSED_RETRY_MS = 60_000;
export const REFUSED_RETRY_MAX_MS = 30 * 60_000;

/** The leader's own reasons: they follow the run, not a session. */
export const LEADER_REASONS: readonly WakeReason[] = ["plan-requested", "task-blocked", "task-stalled", "task-done", "plan-decided"];
/** The ones gathered for TEAM_DEFAULTS.leaderDigestMs before the leader is woken. */
const GROUPED: readonly WakeReason[] = ["task-blocked", "task-stalled", "task-done", "plan-decided"];
const TOOL = "list_tasks";
const NO_TURN = "team-wakes:no-turn";

/**
 * Whether a cause still stands for this recipient now: for one that asks for something, whether the tool it asks for
 * would let the session do it at this moment (teamStands, src/team-work.ts). Null: not at this moment, or it can't be
 * told, and it isn't over. That cause keeps waiting and is asked about again; only `false` ends it.
 */
export type Stands = (cause: WakeCause, recipient: string, run: TeamRun) => boolean | null;
/**
 * Whether this very list_tasks answer showed its caller what the cause is about: the offer itself, the proposal
 * itself, the run that needs a plan. `answer` is the tool's whole answer, for the run's own project.
 */
export type Shows = (cause: WakeCause, recipient: string, run: TeamRun, answer: Readonly<Record<string, unknown>>) => boolean;

/**
 * What arise() did. `repeat`: this recipient, reason and record already has its cause, and nothing but what the
 * recipient itself did renews one. `standing`: it is already waiting or out. `attempt-used`: that act already renewed
 * it once.
 */
export type Arisen = { arisen: true; renewed: boolean } | { arisen: false; why: "run-ended" | "repeat" | "standing" | "attempt-used" };

export interface TeamWakesDeps {
  runs: TeamRuns;
  integrations: Integrations;
  access: AgentAccess;
  projectOf: (workspace: string | null) => string | null;
  /** The messenger's sender for this module (Messenger.engineSender), taken once when the engine is composed. */
  send: EngineSender;
  /** The project's settings as they stand now (src/working-claims.ts): nothing goes where Team or agents are off. */
  settings: (project: string) => { mode: AgentWriteMode; team: TeamMode };
  /** Sessions in the middle of a turn now. Default: open turn records. */
  workingSessions?: () => number;
  /** Free memory now, in megabytes. Default: the operating system's own reading (src/team-runs.ts). */
  freeMemoryMb?: () => number;
  /**
   * What is known now about sessions' tools (readinessOf, src/messaging/readiness.ts). A session known not to have
   * list_tasks isn't woken. Without this, or where it says "unknown", the wake-up goes.
   */
  readiness?: (sessions: ReadinessSubject[]) => Promise<Map<string, SessionReadiness>>;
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
  why: "gone" | "run-ended" | null;
  wake: string | null;
  leader: string | null;
  armed: number;
  raised: number;
  at: number;
  settled_at: number | null;
  not_before: number | null;
}
interface WakeRow {
  id: string;
  run: string;
  recipient: string;
  state: WakeState;
  hold: WakeHold | null;
  message: string | null;
  causes: string | null;
  created_at: number;
  sent_at: number | null;
  settled_at: number | null;
  dismissed_at: number | null;
  folder_since: number | null;
}

/** A run with work for one recipient: the causes that may be sent now, and why it waits (null: it can go). */
interface Candidate {
  run: TeamRun;
  send: CauseRow[];
  hold: WakeHold | null;
}

/** A wake-up this read answers: none of the causes it went for arose after the read began. */
const SINCE = "NOT EXISTS (SELECT 1 FROM team_wake_causes c WHERE c.wake = team_wakes.id AND c.state = 'sent' AND c.armed > ?)";
const OUTSTANDING = "(state IN ('sending', 'sent') OR (state = 'uncertain' AND dismissed_at IS NULL))";
/** The journal's words for a message its recipient's client has. */
const ARRIVED: readonly (MessageState | null)[] = ["queued", "observed"];
const NOT_NOW = "What the team wake-up needs can't be done or can't be read at this moment, so it wasn't handed over. It is tried again.";
const WITHDRAWN = "The team wake-up was withdrawn before it was handed over: what it was for, or the session's right to it, no longer stands.";
const isReason = (v: unknown): v is WakeReason => (WAKE_REASONS as readonly unknown[]).includes(v);
const causeOf = (r: CauseRow): WakeCause => ({ reason: r.reason, subject: r.subject, task: r.task, at: Number(r.at) });
/** The name of a session's own turn, as what it did that raises a cause: `turn` is the turn record's id. */
export const turnAct = (session: string, turn: number | "") => `turn:${session}:${turn}`;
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
  private readonly showing = new Map<WakeReason, Shows>();
  /**
   * Wake-ups this process is handing over now: their result is on its way. `read` is the recipient's latest read
   * since the last look, so since nothing but the handoff itself was left. It is only kept here, until the result is
   * recorded: an engine that stops can't tell the next one whether the message had left before the read.
   */
  private readonly inFlight = new Map<string, { read: number | null }>();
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

  /**
   * The same modules' word on whether a list_tasks answer showed a cause's record, one per reason. Only then does
   * that read settle the cause. A reason nobody registered is never shown: its cause still gets its wake-up.
   */
  readonly shows = {
    register: (reason: WakeReason, predicate: Shows): void => {
      if (!isReason(reason)) throw new TypeError("Not a wake-up reason.");
      if (this.showing.has(reason)) throw new Error(`Whether an answer shows "${reason}" is already decided by another module.`);
      this.showing.set(reason, predicate);
    },
    has: (reason: WakeReason): boolean => this.showing.has(reason),
  };

  constructor(db: Db, deps: TeamWakesDeps) {
    this.db = db;
    this.deps = deps;
    this.clock = deps.clock ?? Date.now;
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
   * `attempt` renews one the recipient was told of: the id of something the recipient itself did, each once. That is
   * its own refused attempt to take the work (it tried to accept the offer and had no room), passed when room returns
   * with the offer still pending; or its turn that ended with this unfinished (turnAct), also for the plan its leader
   * is asked for. A cause dropped because it no longer stood told nobody: it waits again if it arises again.
   *
   * `notBefore`: a wake-up with nothing else in it isn't sent before this time. One that goes for something else
   * takes it along.
   */
  arise(
    cause: { reason: WakeReason; subject: string; task?: string | null },
    recipient: string | null,
    run: string,
    opts: { attempt?: string; now?: number; notBefore?: number } = {},
  ): Arisen {
    if (!isReason(cause?.reason)) throw new TypeError("Not a wake-up reason.");
    if (!text(cause.subject, 200)) throw new TypeError("A cause names the record it is about.");
    const task = cause.task ?? null;
    if (task !== null && !text(task, 200)) throw new TypeError("A cause's task is its id.");
    const leaders = LEADER_REASONS.includes(cause.reason);
    if (leaders ? recipient !== null : typeof recipient !== "string" || !endpointOf(recipient))
      throw new TypeError(leaders ? "A leader's cause names no session: it follows the run." : "A cause names its recipient as <agent>:<session id>.");
    if (opts.attempt !== undefined && ((leaders && cause.reason !== "plan-requested") || !text(opts.attempt, 200)))
      throw new TypeError("An attempt is the recipient's own, by its id.");
    const now = opts.now ?? this.clock();
    const later = opts.notBefore ?? null;
    return this.tx((): Arisen => {
      const live = this.db.prepare("SELECT 1 FROM team_runs WHERE id = ? AND state <> 'ended'").get(run);
      if (!live) return { arisen: false, why: "run-ended" };
      const row = this.db
        .prepare("SELECT * FROM team_wake_causes WHERE run = ? AND coalesce(recipient, '') = ? AND reason = ? AND subject = ?")
        .get(run, recipient ?? "", cause.reason, cause.subject) as CauseRow | undefined;
      const attempted = this.db.prepare("INSERT INTO team_wake_attempts(cause, attempt, raised, at) VALUES (?, ?, ?, ?)");
      if (!row) {
        const { lastInsertRowid } = this.db
          .prepare(
            "INSERT INTO team_wake_causes(run, recipient, reason, subject, task, state, armed, first_at, at, not_before) VALUES (?, ?, ?, ?, ?, 'waiting', ?, ?, ?, ?)",
          )
          .run(run, recipient, cause.reason, cause.subject, task, this.nextArmed(), now, now, later);
        if (opts.attempt !== undefined) attempted.run(lastInsertRowid, opts.attempt, 1, now);
        return { arisen: true, renewed: false };
      }
      if (row.state === "dropped" && row.why === "gone" && opts.attempt === undefined) {
        this.db
          .prepare(
            "UPDATE team_wake_causes SET state = 'waiting', why = NULL, wake = NULL, leader = NULL, settled_at = NULL, armed = ?, at = ?, not_before = ? WHERE seq = ?",
          )
          .run(this.nextArmed(), now, later, row.seq);
        return { arisen: true, renewed: true };
      }
      if (opts.attempt === undefined) return { arisen: false, why: "repeat" };
      if (row.state === "waiting") return { arisen: false, why: "standing" };
      if (row.state === "sent" && row.wake && this.db.prepare(`SELECT 1 FROM team_wakes WHERE id = ? AND ${OUTSTANDING}`).get(row.wake))
        return { arisen: false, why: "standing" };
      if (this.db.prepare("SELECT 1 FROM team_wake_attempts WHERE cause = ? AND attempt = ?").get(row.seq, opts.attempt))
        return { arisen: false, why: "attempt-used" };
      const raised = Number(row.raised) + 1;
      attempted.run(row.seq, opts.attempt, raised, now);
      this.db
        .prepare(
          "UPDATE team_wake_causes SET state = 'waiting', why = NULL, wake = NULL, leader = NULL, settled_at = NULL, attempt = ?, raised = ?, armed = ?, at = ?, not_before = ? WHERE seq = ?",
        )
        .run(opts.attempt, raised, this.nextArmed(), now, later, row.seq);
      return { arisen: true, renewed: true };
    });
  }

  /**
   * What `session` was last told of one record in a run, for the module that decides whether to tell it once more
   * (src/team-owed.ts), or null when nothing about it ever arose. `record` is the subject, or its part before ":"
   * where the subject names the event as well; null for the plan a leader is asked for, whatever asked last. Joins the
   * caller's transaction.
   */
  told(about: { reason: WakeReason; record: string | null }, session: string, run: string): ToldCause | null {
    const row = this.db
      .prepare(
        `SELECT * FROM team_wake_causes WHERE run = ? AND reason = ? AND coalesce(recipient, ?) = ?
           AND (? IS NULL OR subject = ? OR substr(subject, 1, length(?) + 1) = ? || ':') ORDER BY armed DESC, seq DESC LIMIT 1`,
      )
      .get(run, about.reason, session, session, about.record, about.record, about.record, about.record) as CauseRow | undefined;
    if (!row) return null;
    const act = turnAct(session, "");
    const turns = (
      this.db.prepare("SELECT attempt FROM team_wake_attempts WHERE cause = ? AND substr(attempt, 1, length(?)) = ?").all(row.seq, act, act) as Array<{
        attempt: string;
      }>
    ).map((a) => Number(a.attempt.slice(act.length)));
    const out = row.state === "sent" && row.wake !== null && !!this.db.prepare(`SELECT 1 FROM team_wakes WHERE id = ? AND ${OUTSTANDING}`).get(row.wake);
    return {
      subject: row.subject,
      state: row.state === "waiting" || out ? "coming" : row.state === "dropped" ? "withdrawn" : "told",
      at: Number(row.settled_at ?? row.at),
      turn: turns.length ? Math.max(...turns) : null,
    };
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
      heldBy: row.hold === "folder-busy" ? this.folderTaken(row.recipient, this.clock()) : null,
      messageId: row.message,
      createdAt: Number(row.created_at),
      sentAt: row.sent_at === null ? null : Number(row.sent_at),
      settledAt: row.settled_at === null ? null : Number(row.settled_at),
    };
  }

  /**
   * Wake-ups, newest first, each with its causes, its state and why it waits: for the owner's page only. Every one
   * that isn't finished is in it, whatever its age, since it waits or holds others: waiting, being sent, sent, or
   * uncertain until the owner dismisses it. `limit` counts the finished ones. Of one run or project, it also has what
   * another run sent to a session that this one's wake-up waits behind (hold `outstanding`).
   */
  list(filter: { run?: string | null; project?: string | null } = {}, limit = 100): TeamWake[] {
    const n = Math.max(1, Math.min(500, Math.floor(Number(limit)) || 100));
    const [asked, of] = filter.run
      ? [[filter.run], (w: string) => `${w}.run = ?`]
      : filter.project
        ? [[filter.project], (w: string) => `(SELECT r.project FROM team_runs r WHERE r.id = ${w}.run) = ?`]
        : [[], () => "1"];
    const open = this.db
      .prepare(
        `SELECT w.* FROM team_wakes w WHERE w.settled_at IS NULL AND (${of("w")} OR (w.state <> 'waiting'
           AND EXISTS (SELECT 1 FROM team_wakes behind WHERE behind.recipient = w.recipient AND behind.state = 'waiting' AND ${of("behind")})))`,
      )
      .all(...asked, ...asked) as unknown as WakeRow[];
    const finished = this.db
      .prepare(`SELECT w.* FROM team_wakes w WHERE w.settled_at IS NOT NULL AND ${of("w")} ORDER BY w.created_at DESC, w.id LIMIT ?`)
      .all(...asked, n) as unknown as WakeRow[];
    return [...open, ...finished].sort((a, b) => Number(b.created_at) - Number(a.created_at) || (a.id < b.id ? -1 : 1)).map((r) => this.view(r));
  }

  wake(id: string): TeamWake | null {
    const row = this.wakeRow(id);
    return row ? this.view(row) : null;
  }

  /**
   * A run's waiting causes that no wake-up waits with now, each with who it is for: null for a leader's cause while the
   * run has no leader. The others are for a session whose one waiting wake-up is for another run, or haven't had a
   * pass yet. For the owner's page, so nothing waits unseen.
   */
  unsent(run: string): Array<{ recipient: string | null; cause: WakeCause }> {
    const view = this.deps.runs.run(run);
    if (!view) return [];
    const rows = this.db.prepare("SELECT * FROM team_wake_causes WHERE run = ? AND state = 'waiting' ORDER BY armed, seq").all(run) as unknown as CauseRow[];
    return rows
      .map((row) => ({ recipient: row.recipient ?? view.leaderSession, cause: causeOf(row) }))
      .filter(({ recipient }) => recipient === null || this.waitingWake(recipient)?.run !== run);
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

  /**
   * The owner dismisses an uncertain wake-up: it stops holding later ones, and isn't sent again itself. Nobody can
   * tell whether its recipient ever heard of what it was for, so each of its causes that isn't over and nobody has
   * read waits again, for another wake-up: once, since a wake-up is dismissed once.
   */
  dismiss(id: string, now = this.clock()): TeamWake {
    const out = this.tx(() => {
      const row = typeof id === "string" ? this.wakeRow(id) : undefined;
      if (!row) throw new ClaimError("wake-unknown", "There is no such wake-up.");
      if (row.state !== "uncertain" || row.dismissed_at !== null) throw new ClaimError("wake-not-uncertain", "Only an uncertain wake-up can be dismissed.");
      this.db.prepare("UPDATE team_wakes SET dismissed_at = ?, settled_at = ? WHERE id = ?").run(now, now, id);
      const run = this.deps.runs.run(row.run);
      if (run && run.state !== "ended") this.again(id, (c) => this.asked(c, c.recipient ?? run.leaderSession ?? row.recipient, run) !== false);
      return this.view(this.wakeRow(id)!);
    });
    this.deps.onChange?.();
    return out;
  }

  // ---- the recipient's own read ----

  /**
   * The recipient read its tasks, in a project with Team on: with it off, nothing here is read or written. Whatever
   * its answer showed, the session is awake and reading, so what was outstanding to it is answered, for whichever run
   * it went; for one still being handed over, the read is kept until the handoff answers. A wake-up that went for a
   * cause that arose after `mark` (taken before the read) isn't answered.
   *
   * A cause is settled only if this very answer showed it, by its reason's `shows` predicate. The answer is for one
   * project, so it shows nothing of a run elsewhere. A cause that arose after `mark` keeps waiting. A waiting wake-up
   * left with no cause is cancelled.
   */
  seen(recipient: string, answer: Readonly<Record<string, unknown>>, mark: number, now = this.clock()): void {
    const project = answer.project;
    if (mark <= 0 || typeof project !== "string" || !this.on(project)) return;
    const changed = this.tx(() => {
      let n = 0;
      const sending = this.db.prepare("SELECT * FROM team_wakes WHERE recipient = ? AND state = 'sending'").all(recipient) as unknown as WakeRow[];
      for (const row of sending) {
        const flight = this.inFlight.get(row.id);
        // Its handoff is over and its result was lost: what the journal says of it is recorded first.
        if (!flight) n += this.record(row, this.journal(row), now, null) ? 1 : 0;
        else if (this.db.prepare(`SELECT 1 FROM team_wakes WHERE id = ? AND ${SINCE}`).get(row.id, mark)) flight.read = now;
      }
      n += Number(
        this.db
          .prepare(
            `UPDATE team_wakes SET state = 'answered', settled_at = ? WHERE recipient = ? AND (state = 'sent' OR (state = 'uncertain' AND dismissed_at IS NULL)) AND ${SINCE}`,
          )
          .run(now, recipient, mark).changes,
      );
      const open = this.db.prepare("SELECT id FROM team_runs WHERE project = ? AND state <> 'ended'").all(project) as Array<{ id: string }>;
      for (const { id } of open) {
        const run = this.deps.runs.run(id);
        if (!run) continue;
        const rows = this.db
          .prepare(
            "SELECT * FROM team_wake_causes WHERE run = ? AND state IN ('waiting', 'sent') AND armed <= ? AND (recipient = ? OR (recipient IS NULL AND ?)) ORDER BY armed, seq",
          )
          .all(id, mark, recipient, run.leaderSession === recipient ? 1 : 0) as unknown as CauseRow[];
        const settle = this.db.prepare("UPDATE team_wake_causes SET state = 'seen', settled_at = ?, leader = ? WHERE seq = ?");
        for (const row of rows)
          if (this.shown(row, recipient, run, answer)) n += Number(settle.run(now, row.recipient === null ? run.leader : null, row.seq).changes);
      }
      const waiting = this.waitingWake(recipient);
      const run = waiting && this.deps.runs.run(waiting.run);
      if (waiting && run && !this.waitingCauses(recipient, run).length) n += this.cancel(waiting.id, now);
      return n;
    });
    if (changed) this.deps.onChange?.();
  }

  /** Whether the project's Team setting, and agents there, are on now. */
  private on(project: string): boolean {
    const settings = this.deps.settings(project);
    return settings.team !== "off" && settings.mode !== "off";
  }

  private journal(row: WakeRow): MessageState | null {
    const message = this.db.prepare("SELECT state FROM agent_messages WHERE id = ?").get(row.message) as { state: MessageState } | undefined;
    return message?.state ?? null;
  }

  private shown(row: CauseRow, recipient: string, run: TeamRun, answer: Readonly<Record<string, unknown>>): boolean {
    try {
      return this.showing.get(row.reason)?.(causeOf(row), recipient, run, answer) === true;
    } catch {
      return false;
    }
  }

  /**
   * list_tasks, watched: the caller's own successful read of a project answers its wake-ups. The tool's answer is
   * untouched, and a failure to record the read never fails the call.
   */
  watching(tool: AgentTool): AgentTool {
    if (tool.name !== TOOL) throw new Error("Only list_tasks answers a wake-up.");
    return {
      ...tool,
      run: async (call) => {
        const mark = this.mark();
        const out = await tool.run(call);
        if (mark > 0 && typeof (out as { project?: unknown } | null)?.project === "string") {
          try {
            this.seen(`${call.principal.agent}:${call.principal.sessionId}`, out as Record<string, unknown>, mark);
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

  /** The owning module's word on one cause: null when nobody decides its reason, it isn't for this moment, or that can't be told. */
  private asked(row: CauseRow, recipient: string, run: TeamRun): boolean | null {
    const predicate = this.predicates.get(row.reason);
    if (!predicate) return null;
    try {
      return predicate(causeOf(row), recipient, run) ?? null;
    } catch {
      return null;
    }
  }

  private drop(row: CauseRow, run: TeamRun, now: number): void {
    this.db
      .prepare("UPDATE team_wake_causes SET state = 'dropped', why = 'gone', settled_at = ?, leader = ? WHERE seq = ? AND state IN ('waiting', 'sent')")
      .run(now, row.recipient === null ? run.leader : null, row.seq);
  }

  /**
   * Each waiting cause asked by itself. One that no longer stands is dropped. One that can't be acted on at this
   * moment, whose reason nobody decides, or whose predicate failed, keeps waiting and is never sent on a guess. Runs
   * inside a transaction.
   */
  private standing(recipient: string, run: TeamRun, now: number): { send: CauseRow[]; kept: number } {
    const send: CauseRow[] = [];
    let kept = 0;
    for (const row of this.waitingCauses(recipient, run)) {
      const stands = this.asked(row, recipient, run);
      if (stands === true) send.push(row);
      else if (stands === null) kept++;
      else this.drop(row, run, now);
    }
    return { send, kept };
  }

  /** Every session with something waiting: causes of its own, a run it leads with a leader's cause, or a waiting wake-up. */
  private recipients(): string[] {
    const out = new Set<string>();
    for (const c of this.db
      .prepare("SELECT run, recipient, MIN(armed) AS first FROM team_wake_causes WHERE state = 'waiting' GROUP BY run, recipient ORDER BY first")
      .all() as Array<{ run: string; recipient: string | null }>) {
      const recipient = c.recipient ?? this.deps.runs.run(c.run)?.leaderSession ?? null;
      if (recipient) out.add(recipient);
    }
    for (const w of this.db.prepare("SELECT recipient FROM team_wakes WHERE state = 'waiting' ORDER BY created_at, id").all() as Array<{ recipient: string }>)
      out.add(w.recipient);
    return [...out];
  }

  /** The runs with something waiting for this recipient, the one whose cause has waited longest first. */
  private runsFor(recipient: string): TeamRun[] {
    const rows = this.db
      .prepare(
        "SELECT run, MIN(armed) AS first FROM team_wake_causes WHERE state = 'waiting' AND (recipient = ? OR recipient IS NULL) GROUP BY run ORDER BY first",
      )
      .all(recipient) as Array<{ run: string }>;
    return rows
      .map(({ run }) => this.deps.runs.run(run))
      .filter((run): run is TeamRun => run !== null && run.state !== "ended")
      .map((run) => ({ run, first: this.waitingCauses(recipient, run)[0]?.armed }))
      .filter((r): r is { run: TeamRun; first: number } => r.first !== undefined)
      .sort((a, b) => Number(a.first) - Number(b.first))
      .map((r) => r.run);
  }

  /**
   * One pass: follow what is outstanding in the journal, time out what nobody answered, and for each recipient with
   * something waiting, decide whether its wake-up goes now. With no team run anywhere it is one read and nothing
   * else. Run from the engine's housekeeping. A recipient an earlier pass is still deciding for is left to that pass.
   */
  async tick(now = this.clock()): Promise<void> {
    if (!this.active()) return;
    let changed = this.reconcile(now) > 0;
    const limit = now - (this.deps.unansweredMs ?? UNANSWERED_MS);
    // Nobody read its tasks in time, or the turn that took the message is over without it.
    const over = `EXISTS (SELECT 1 FROM agent_messages m WHERE m.id = team_wakes.message AND m.state = 'observed')
      AND EXISTS (SELECT 1 FROM turn_records t WHERE t.session = team_wakes.recipient AND t.started_at >= team_wakes.sending_at AND t.ended_at IS NOT NULL)
      AND NOT EXISTS (SELECT 1 FROM turn_records t WHERE t.session = team_wakes.recipient AND t.ended_at IS NULL)`;
    if (
      this.db.prepare(`UPDATE team_wakes SET state = 'unanswered', settled_at = ? WHERE state = 'sent' AND (sent_at <= ? OR (${over}))`).run(now, limit).changes
    )
      changed = true;
    const sends: Array<Promise<boolean>> = [];
    for (const recipient of this.recipients()) {
      if (this.deciding.has(recipient)) continue;
      this.deciding.add(recipient);
      sends.push(this.consider(recipient, now).finally(() => this.deciding.delete(recipient)));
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
    // Each cause has a time from which it can be sent. The first of them that comes takes the others along.
    if (Math.min(...send.map((c) => Number(c.not_before ?? (GROUPED.includes(c.reason) ? Number(c.at) + TEAM_DEFAULTS.leaderDigestMs : 0)))) > now)
      return "grouping";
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

  /**
   * Sessions a wake-up went to that may be about to work: outstanding, and its session hasn't begun a turn since. One
   * whose turn is open is counted as working, so it isn't counted here as well. Only for as long as an answer may
   * take: an uncertain wake-up can stay outstanding for good, and that must not use up the limit for every session.
   */
  private awaited(now: number): string[] {
    const rows = this.db
      .prepare(
        `SELECT recipient FROM team_wakes WHERE ${OUTSTANDING} AND coalesce(sent_at, sending_at) > ?
           AND NOT EXISTS (SELECT 1 FROM turn_records t WHERE t.session = team_wakes.recipient AND (t.ended_at IS NULL OR t.started_at >= team_wakes.sending_at))`,
      )
      .all(now - (this.deps.unansweredMs ?? UNANSWERED_MS)) as Array<{ recipient: string }>;
    return rows.map((r) => r.recipient);
  }

  /** Where a session works, as its own log says. */
  private folderOf(session: string): string | null {
    return (this.db.prepare("SELECT cwd FROM sessions WHERE key = ?").get(session) as { cwd: string | null } | undefined)?.cwd ?? null;
  }

  /**
   * Another session that has its turn in the recipient's folder now, or was sent a wake-up there and is about to: two
   * turns in one folder leave changes nobody can attribute. The folder is what the measurement of a turn's changes
   * reads and compares (src/turn-changes.ts). Null with none, or where no folder is known for the recipient.
   */
  private folderTaken(recipient: string, now: number): string | null {
    const folder = this.folderOf(recipient);
    if (folder === null) return null;
    const open = (this.db.prepare("SELECT session FROM turn_records WHERE ended_at IS NULL ORDER BY started_at, id").all() as Array<{ session: string }>).map(
      (t) => t.session,
    );
    const there = (key: string) => {
      const other = key === recipient ? null : this.folderOf(key);
      return other !== null && sameFolder(other, folder);
    };
    return [...open, ...this.awaited(now)].find(there) ?? null;
  }

  /**
   * Whether that holds this wake-up, asked only when nothing else does. It holds it for FOLDER_BUSY_MS from the first
   * time, and never again: a turn that was never closed, or a very long one, can't starve a run.
   */
  private folderHolds(id: string, recipient: string, now: number): boolean {
    if (this.folderTaken(recipient, now) === null) return false;
    const since = this.wakeRow(id)?.folder_since ?? null;
    if (since === null) this.db.prepare("UPDATE team_wakes SET folder_since = ? WHERE id = ? AND folder_since IS NULL").run(now, id);
    return since === null || now - Number(since) < FOLDER_BUSY_MS;
  }

  /**
   * The machine's own holds. Read again in the transaction that allows a send, where every wake-up allowed before it,
   * in this pass or an earlier one, is already recorded: so wake-ups decided together can't pass the limit together.
   */
  private resources(now: number): WakeHold | null {
    const working = this.deps.workingSessions ? this.deps.workingSessions() : openTurns(this.db);
    const readings: WakeReadings = {
      workingSessions: working + this.awaited(now).length,
      freeMemoryMb: (this.deps.freeMemoryMb ?? freeMemoryMb)(),
    };
    return wakeHold(readings, this.deps.limits?.());
  }

  /**
   * What the session may be sent for this run, from what stands now and nothing awaited: Team and agents on in the run's
   * project, its access, its place among the sessions that take part, its own project (`project`, undefined when it
   * can't be told) being the run's, and an integration that offers list_tasks.
   */
  private permitted(to: { agent: string; sessionId: string }, project: string | null | undefined, run: TeamRun): boolean {
    if (project !== run.project || !this.on(run.project)) return false;
    const principal = { kind: "agent-session" as const, ...to, workspace: null, evidence: [], trust: "routing" as const };
    return (
      this.deps.access.check(principal, to.agent).ok &&
      this.deps.integrations.participation(to.agent, to.sessionId).ok &&
      toolAllowed(this.deps.integrations.get(to.agent), TOOL)
    );
  }

  /**
   * After definite refusals the same run's causes wait a while: the client said no, and asking at once would only
   * repeat it. Read from this run's own latest wake-ups to the session, so it never holds another run's.
   */
  private retrying(recipient: string, run: string, now: number): boolean {
    const sent = this.db
      .prepare(
        "SELECT state, settled_at FROM team_wakes WHERE run = ? AND recipient = ? AND message IS NOT NULL ORDER BY sending_at DESC, settled_at DESC LIMIT 16",
      )
      .all(run, recipient) as Array<{ state: WakeState; settled_at: number | null }>;
    const refusals = sent.findIndex((w) => w.state !== "refused");
    const n = refusals < 0 ? sent.length : refusals;
    return n > 0 && Number(sent[0]!.settled_at) + Math.min(REFUSED_RETRY_MAX_MS, REFUSED_RETRY_MS * 2 ** (n - 1)) > now;
  }

  /**
   * Whether this session's client is known not to have list_tasks: its relay started and never connected, it hasn't
   * listed the tools, or its list doesn't have this one. Only a known no holds a wake-up. For many clients nothing can
   * be known before their first call (docs/mcp-readiness.md), and "unknown" sends.
   */
  private async toolless(to: { agent: string; sessionId: string }, workspace: string | null): Promise<boolean> {
    try {
      const known = await this.deps.readiness?.([{ ...to, workspace, listed: true }]);
      const now = known?.get(`${to.agent}:${to.sessionId}`);
      if (!now) return false;
      return now.connected.state === false || now.advertised.state === false || (now.advertised.state === true && !now.advertised.tools?.includes(TOOL));
    } catch {
      return false;
    }
  }

  /**
   * What holds every wake-up to this session now, whatever its run: busy, closed, a client without the tools, the
   * machine, billing. Otherwise the session's folder. This is the only part of a decision that waits for the session's client.
   */
  private async sessionNow(
    recipient: string,
    id: string,
    now: number,
  ): Promise<{ hold: WakeHold } | { to: { agent: string; sessionId: string }; workspace: string | null }> {
    const to = endpointOf(recipient);
    const integration = to ? this.deps.integrations.get(to.agent) : undefined;
    const delivery = integration?.delivery;
    if (!to || !integration || !delivery) return { hold: "not-permitted" };
    let active: boolean | "unknown" = "unknown";
    try {
      active = (await delivery.turnActive?.(to.sessionId)) ?? "unknown";
    } catch {
      active = "unknown";
    }
    if (active === true || this.turnOpen(recipient)) return { hold: "busy" };
    let session: { workspace: string | null } | null = null;
    try {
      const eligible = await integration.sessions?.eligibility(to.sessionId);
      if (eligible?.ok) session = eligible.session;
    } catch {
      session = null;
    }
    if (!session) return { hold: "closed" };
    try {
      const available = delivery.availability(to.sessionId, { from: { kind: "system", component: "team-wakes" }, text: wakeText(id) });
      if (!available.ok || available.needsWake) return { hold: "closed" };
    } catch {
      return { hold: "closed" };
    }
    if (await this.toolless(to, session.workspace)) return { hold: "not-ready" };
    const resources = this.resources(now);
    if (resources) return { hold: resources };
    if (delivery.nativeBlocked) return { hold: "billing" };
    return { to, workspace: session.workspace };
  }

  /**
   * One recipient: its causes in every run, then why each run's wake-up waits, in the order of WAKE_HOLDS. The one that
   * has waited longest among those that can go is sent. With none, its waiting wake-up stays with its run and says
   * why. Returns whether anything was written.
   */
  private async consider(recipient: string, now: number): Promise<boolean> {
    const first = this.tx(() => {
      const before = this.writes();
      const found: Candidate[] = [];
      for (const run of this.runsFor(recipient)) {
        const { send, kept } = this.standing(recipient, run, now);
        if (send.length || kept) found.push({ run, send, hold: this.earlyHold(recipient, run, send, now) });
      }
      let wake = this.waitingWake(recipient);
      const [oldest] = found;
      if (!oldest) {
        if (wake) this.cancel(wake.id, now);
        wake = undefined;
      } else if (!wake) wake = this.waitFor(recipient, oldest.run.id, null, now);
      return { found, wake, wrote: this.writes() !== before };
    });
    const { found, wake } = first;
    if (!wake) return first.wrote;
    let session: Awaited<ReturnType<TeamWakes["sessionNow"]>> | null = null;
    if (found.some((c) => c.hold === null)) {
      session = await this.sessionNow(recipient, wake.id, now);
      for (const c of found.filter((c) => c.hold === null)) {
        if ("hold" in session) c.hold = session.hold;
        else if (!this.permitted(session.to, this.deps.projectOf(session.workspace), c.run) || this.retrying(recipient, c.run.id, now))
          c.hold = "not-permitted";
      }
      if (found.some((c) => c.hold === null) && this.folderHolds(wake.id, recipient, now)) for (const c of found) c.hold ??= "folder-busy";
    }
    const next = found.find((c) => c.hold === null);
    const shown = next ?? found.find((c) => c.run.id === wake.run) ?? found[0]!;
    const moved = this.place(wake.id, shown.run.id, shown.hold);
    if (!next || !session || "hold" in session) return moved || first.wrote;
    await this.send(wake.id, recipient, session.to, session.workspace, next.run.id, now);
    return true;
  }

  private writes(): number {
    return Number((this.db.prepare("SELECT total_changes() AS n").get() as { n: number }).n);
  }

  /** A new waiting wake-up for a recipient that has none. */
  private waitFor(recipient: string, run: string, hold: WakeHold | null, now: number, folderSince: number | null = null): WakeRow {
    const id = `w-${randomBytes(6).toString("hex")}`;
    this.db
      .prepare("INSERT INTO team_wakes(id, run, recipient, state, hold, created_at, folder_since) VALUES (?, ?, ?, 'waiting', ?, ?, ?)")
      .run(id, run, recipient, hold, now, folderSince);
    return this.wakeRow(id)!;
  }

  /**
   * Gives a recipient's waiting wake-up to one of its runs, with why it waits. A run that ended meanwhile gets
   * nothing, and a wake-up that stopped waiting meanwhile isn't touched: the next pass reads it all again.
   */
  private place(id: string, run: string, hold: WakeHold | null): boolean {
    return (
      Number(
        this.db
          .prepare(
            `UPDATE team_wakes SET run = ?, hold = ? WHERE id = ? AND state = 'waiting' AND (run IS NOT ? OR hold IS NOT ?)
               AND EXISTS (SELECT 1 FROM team_runs r WHERE r.id = ? AND r.state <> 'ended')`,
          )
          .run(run, hold, id, run, hold, run).changes,
      ) > 0
    );
  }

  /**
   * The send. The messenger decides in one transaction; inside it the last look runs (`before`), and once every
   * guard and limiter allowed it and the journal holds the message, the wake-up becomes `sending` with the causes
   * it goes for (`accepted`). Then the handoff, and what it gave is recorded.
   */
  private async send(
    id: string,
    recipient: string,
    to: { agent: string; sessionId: string },
    workspace: string | null,
    runId: string,
    now: number,
  ): Promise<void> {
    let going: CauseRow[] = [];
    let leader: string | null = null;
    const flight: { read: number | null } = { read: null };
    this.inFlight.set(id, flight);
    let result: EngineSendResult;
    try {
      result = await this.deps.send(
        {
          key: id,
          to,
          text: wakeText(id),
          before: () => {
            const row = this.wakeRow(id);
            if (!row || row.state !== "waiting" || row.run !== runId) return "team-wakes:settled";
            const run = this.deps.runs.run(runId);
            if (!run || run.state === "ended") return "team-wakes:run-ended";
            const { send, kept } = this.standing(recipient, run, now);
            if (!send.length && !kept) {
              this.cancel(id, now);
              return "team-wakes:no-cause";
            }
            // Everything the pass read before it waited for the session's client, read again here, where nothing
            // can change between the reading and the decision: the run, what is outstanding, the pauses, the
            // limit, the session's open turn, the machine, its right to be sent this, the delay after a refusal, and
            // its folder, where a wake-up allowed before it in this very pass counts.
            const hold =
              this.earlyHold(recipient, run, send, now) ??
              (this.turnOpen(recipient) ? "busy" : null) ??
              this.resources(now) ??
              (!this.permitted(to, this.deps.projectOf(workspace), run) || this.retrying(recipient, runId, now) ? "not-permitted" : null) ??
              (this.folderHolds(id, recipient, now) ? "folder-busy" : null);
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
          lastLook: ({ projectNow }) => {
            // The message hasn't left yet, whatever the session read so far: only a read from here on answers it.
            flight.read = null;
            return this.look(id, recipient, to, projectNow(), runId);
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
    this.tx(() => {
      const row = this.wakeRow(id);
      return row ? this.record(row, result.state, this.clock(), flight.read) : false;
    });
  }

  /**
   * The last look, right before the handoff and after any wait for billing, with nothing awaited from here to it. The
   * messenger has just asked its own switch, guards and the recipient's access again, and the limiters are asked next.
   * Here: the run hasn't ended, Team and agents are on in its project, the session is still in that project (`project`,
   * placed again for this look), may still be sent for it and hasn't begun a turn, no other has in its folder, and
   * each cause still stands. A session that has left is refused here, before the limiters could reserve a turn of
   * another project's run. A cause that went away leaves the wake-up, which goes for the rest, and so does one that
   * can't be acted on at this moment or can't be told, which waits again. A leader's cause goes only to the designation
   * it was sent to: without it, it stays with the run for the next leader. With nothing left that stands, the wake-up
   * isn't handed over. A string is the reason it stops.
   */
  private look(id: string, recipient: string, to: { agent: string; sessionId: string }, project: string | null | undefined, runId: string): string | undefined {
    return this.tx(() => {
      const row = this.wakeRow(id);
      const run = this.deps.runs.run(runId);
      if (!row || row.state !== "sending" || !run || run.state === "ended") return WITHDRAWN;
      if (project === undefined) return NOT_NOW;
      if (!this.permitted(to, project, run)) return WITHDRAWN;
      if (this.turnOpen(recipient)) return "The session began a turn before the team wake-up was handed over.";
      if (this.folderHolds(id, recipient, this.clock())) return "Another session began its turn in the same folder before the team wake-up was handed over.";
      const going = this.db.prepare("SELECT * FROM team_wake_causes WHERE wake = ? AND state = 'sent' ORDER BY armed, seq").all(id) as unknown as CauseRow[];
      const left: CauseRow[] = [];
      const later: number[] = [];
      for (const cause of going) {
        if (cause.recipient === null && (cause.leader !== run.leader || run.leaderSession !== recipient)) continue;
        const stands = this.asked(cause, recipient, run);
        if (stands === false) {
          this.drop(cause, run, this.clock());
          continue;
        }
        if (stands) left.push(cause);
        else later.push(cause.seq);
      }
      if (!left.length) return later.length ? NOT_NOW : WITHDRAWN;
      if (left.length < (JSON.parse(row.causes!) as unknown[]).length)
        this.db.prepare("UPDATE team_wakes SET causes = ? WHERE id = ?").run(JSON.stringify(left.map(causeOf)), id);
      if (later.length) this.again(id, (c) => later.includes(c.seq));
      return undefined;
    });
  }

  /**
   * What the journal says of an outstanding wake-up's message, written on the wake-up. `null`: the journal no longer
   * has it. A definite refusal, whenever it is learned, means it never arrived: its causes wait again. `read`: when the
   * recipient read its tasks during the handoff this process just finished. It answers the wake-up whether the client
   * queued it or nobody can tell. Runs inside a transaction.
   */
  private record(row: WakeRow, journal: MessageState | null, now: number, read: number | null): boolean {
    const arrived = ARRIVED.includes(journal);
    if (journal === "failed") {
      this.db.prepare("UPDATE team_wakes SET state = 'refused', settled_at = ? WHERE id = ?").run(now, row.id);
      this.back(row, now);
      return true;
    }
    if (row.state === "sending") {
      if (read !== null)
        this.db.prepare("UPDATE team_wakes SET state = 'answered', sent_at = ?, settled_at = ? WHERE id = ?").run(arrived ? now : null, read, row.id);
      else if (arrived) this.db.prepare("UPDATE team_wakes SET state = 'sent', sent_at = ? WHERE id = ?").run(now, row.id);
      else this.db.prepare("UPDATE team_wakes SET state = 'uncertain' WHERE id = ?").run(row.id);
      return true;
    }
    if (row.state === "sent" && journal === "uncertain") {
      this.db.prepare("UPDATE team_wakes SET state = 'uncertain' WHERE id = ?").run(row.id);
      return true;
    }
    // It arrived after all: from now it has its time to be answered.
    if (row.state === "uncertain" && arrived) {
      this.db.prepare("UPDATE team_wakes SET state = 'sent', sent_at = ? WHERE id = ?").run(now, row.id);
      return true;
    }
    return false;
  }

  /** The causes a wake-up went for and nobody has seen wait again: all of them, or those `which` says. Returns how many. */
  private again(wake: string, which: (cause: CauseRow) => boolean = () => true): number {
    const armed = this.nextArmed();
    const wait = this.db.prepare("UPDATE team_wake_causes SET state = 'waiting', wake = NULL, leader = NULL, settled_at = NULL, armed = ? WHERE seq = ?");
    const rows = this.db.prepare("SELECT * FROM team_wake_causes WHERE wake = ? AND state = 'sent' ORDER BY armed, seq").all(wake) as unknown as CauseRow[];
    return rows.filter(which).reduce((n, c) => n + Number(wait.run(armed, c.seq).changes), 0);
  }

  /** A wake-up's message definitely never arrived: what it went for waits again, in a wake-up of its own. */
  private back(row: WakeRow, now: number): boolean {
    const run = this.deps.runs.run(row.run);
    if (!run || run.state === "ended") return false;
    const back = this.again(row.id);
    if (back && !this.waitingWake(row.recipient) && this.waitingCauses(row.recipient, run).length)
      this.waitFor(row.recipient, run.id, "not-permitted", now, row.folder_since);
    return back > 0;
  }

  /**
   * Every outstanding wake-up follows its message in the journal until it settles. One found `sending` that this
   * process isn't handing over was left by an engine that stopped after the send was allowed, or its handoff's result
   * was lost: a message the journal still has as accepted may or may not have arrived, so it is `uncertain`. A wake-up
   * already settled stays as it is, but if the journal learns only then that its message definitely failed, the causes
   * nobody has seen wait again. Nothing is sent again here. Run at start, and by each pass.
   */
  reconcile(now = this.clock()): number {
    const outstanding = (
      this.db
        .prepare(
          `SELECT w.*, m.state AS journal FROM team_wakes w LEFT JOIN agent_messages m ON m.id = w.message WHERE ${OUTSTANDING.replaceAll("state", "w.state").replaceAll("dismissed_at", "w.dismissed_at")}`,
        )
        .all() as unknown as Array<WakeRow & { journal: MessageState | null }>
    ).filter((r) => !this.inFlight.has(r.id));
    const failed = this.db
      .prepare(
        `SELECT DISTINCT w.* FROM team_wake_causes c JOIN team_wakes w ON w.id = c.wake JOIN agent_messages m ON m.id = w.message
          WHERE c.state = 'sent' AND m.state = 'failed' AND w.settled_at IS NOT NULL`,
      )
      .all() as unknown as WakeRow[];
    if (!outstanding.length && !failed.length) return 0;
    return this.tx(() => {
      let n = 0;
      for (const row of outstanding) if (this.record(row, row.journal, now, null)) n++;
      for (const row of failed) if (this.back(row, now)) n++;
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
