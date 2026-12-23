// Team runs (docs/adr/0007-team-coordination-loop.md, "Runs, the turn limit and pausing"; docs/team.md).
//
// A run is the owner's goal for one project, led by one designation, with a limit on the turns agents and the engine
// may start in that project. This module holds the runs, the app-wide Pause all, and the count of turns, and offers
// the count to the messenger as a Limiter (src/messaging/limiters.ts), so a turn is reserved in the transaction that
// allows a delivery.
//
// What it never does: start a turn, send anything, read or change a task, or decide a claim. With no run and nothing
// paused, its limiter allows every delivery and writes nothing, so messaging decides exactly as it did before.
//
// Storage holds the rules whatever writes (migration 40): one run per project that hasn't ended, a run made only
// where Team and agent claims are on and under a live designation, an ended run that stays ended, a turn counted
// only for a running run while nothing is paused and never past the limit.
import { randomUUID } from "node:crypto";
import { freemem } from "node:os";
import {
  type AgentWriteMode,
  NEEDS_OWNER_REASONS,
  type NeedsOwnerReason,
  TEAM_DEFAULTS,
  TEAM_LIMITS,
  type TeamMode,
  type TeamRun,
  type TeamRunEndReason,
  type TeamRunState,
  type TeamRunTask,
} from "./api-types.ts";
import type { Db } from "./db.ts";
import type { DeliveryRequest, Limiter, LimitRefusal } from "./messaging/limiters.ts";
import { ClaimError } from "./working-errors.ts";

/** The most turns a run's limit can be set to. A bound on the setting, not a default. */
export const TURN_LIMIT_MAX = 1000;

/**
 * The actions a designation must grant one of to lead a run: making offers (increment 3), and the leader's view and
 * plans that later Team milestones add to the Leader role. Read from the designation's own recorded actions, never
 * from a role's name.
 */
const LEADING_ACTIONS: readonly string[] = ["offer", "oversee", "propose"];

/**
 * What leading a team run adds to offering, as actions a designation may or may not grant. A designation made before
 * Team grants none of them and still leads: the owner's page says what it lacks, and the owner appoints the session
 * again to give it the rest.
 */
const TEAM_LEADING_ACTIONS: readonly string[] = ["oversee"];

/** What a refused sender is told. The same words whichever project the recipient is in. */
export const TEAM_REFUSALS = {
  pausedAll: "The owner paused deliveries that agents start. Nothing was sent. Try again after the owner resumes.",
  runPaused: "The owner paused the team run in the recipient's project. Nothing was sent. Try again after the owner resumes.",
  turnLimit: "The team run in the recipient's project has used its turn limit. Nothing was sent. The owner can raise the limit.",
} as const;

export interface TeamRunsDeps {
  /** The project's settings as they stand now (src/working-claims.ts). */
  settings: (project: string) => { mode: AgentWriteMode; team: TeamMode };
  /** The project a session's folder is placed in now, by id, or null: the same placement claims decide by. */
  projectOf: (workspace: string | null) => string | null;
  /** Called after a committed change the owner's pages show. */
  onChange?: () => void;
  clock?: () => number;
}

interface RunRow {
  id: string;
  project: string;
  leader: string | null;
  leader_scope: string;
  goal: string;
  state: TeamRunState;
  reason: TeamRunEndReason | null;
  turn_limit: number;
  turns_used: number;
  started_at: number;
  paused_at: number | null;
  ended_at: number | null;
}

interface RunTaskRow {
  task: string;
  run: string;
  key: string;
  revision: number;
  agent: string | null;
  reviewer: string | null;
  needs_owner: string;
}

interface LeaderRow {
  id: string;
  project: string;
  session: string;
  scope: string;
  state: string;
  actions: string;
}

export interface TeamRunEvent {
  run: string | null;
  action: string;
  actor: "owner" | "engine";
  detail: Record<string, unknown>;
  at: number;
}

const taskOf = (r: RunTaskRow): TeamRunTask => ({
  run: r.run,
  task: r.task,
  key: r.key,
  revision: Number(r.revision),
  agent: r.agent,
  reviewer: r.reviewer,
  needsOwner: (JSON.parse(r.needs_owner) as unknown[]).filter((x): x is NeedsOwnerReason => (NEEDS_OWNER_REASONS as readonly unknown[]).includes(x)),
});

function runOf(db: Db, r: RunRow): TeamRun {
  const leader = r.leader
    ? (db.prepare("SELECT session FROM work_designations WHERE id = ? AND state = 'live'").get(r.leader) as { session: string } | undefined)
    : undefined;
  return {
    id: r.id,
    project: r.project,
    // An ended run keeps the id of the designation that last led it, as history: nothing reads authority from it.
    leader: r.leader,
    leaderSession: leader?.session ?? null,
    goal: r.goal,
    state: r.state,
    reason: r.reason,
    turnLimit: Number(r.turn_limit),
    turnsUsed: Number(r.turns_used),
    startedAt: Number(r.started_at),
    pausedAt: r.paused_at === null ? null : Number(r.paused_at),
    endedAt: r.ended_at === null ? null : Number(r.ended_at),
  };
}

/**
 * A task's place in a run, only when the Team rules apply to it now: its project's Team setting isn't off, the run
 * hasn't ended, and the task is at the revision the owner approved. Null means the rules of 12 December decide.
 * A plain read, for a caller's own transaction.
 */
export function runTaskOf(db: Db, task: string): { run: TeamRun; task: TeamRunTask } | null {
  const row = db
    .prepare(
      `SELECT rt.* FROM team_run_tasks rt
         JOIN team_runs r ON r.id = rt.run AND r.state <> 'ended'
         JOIN work_tasks t ON t.id = rt.task AND t.revision = rt.revision
         JOIN work_project_settings s ON s.project = r.project AND s.team <> 'off' AND s.mode <> 'off'
       WHERE rt.task = ?`,
    )
    .get(task) as RunTaskRow | undefined;
  if (!row) return null;
  const run = db.prepare("SELECT * FROM team_runs WHERE id = ?").get(row.run) as unknown as RunRow;
  return { run: runOf(db, run), task: taskOf(row) };
}

export class TeamRuns {
  private readonly db: Db;
  private readonly deps: TeamRunsDeps;
  private readonly clock: () => number;
  /** The messenger's limiter for the turn limit and the pauses. */
  readonly limiter: Limiter;
  /** Set when a transaction of this module's own records a change the owner's pages show. */
  private changed = false;

  constructor(db: Db, deps: TeamRunsDeps) {
    this.db = db;
    this.deps = deps;
    this.clock = deps.clock ?? Date.now;
    this.limiter = {
      id: "team",
      // A direct reply that waits for get_replies starts no turn: its requester's own running turn reads it. If it
      // goes natively later, `claim` reserves then.
      reserve: (request) => (request.delivers ? this.reserveTurn(request) : { ok: true }),
      claim: (request) => this.reserveTurn(request),
      recheck: (request) => this.recheck(request),
      settled: (message, outcome, now) => this.settleTurn(message, outcome, now),
    };
  }

  // ---- the owner's decisions ----

  /**
   * The owner starts a run: a goal in the owner's words, the one designation that leads it and a turn limit. It needs
   * the project's Team setting and agent claims on, that designation live in the project, and no other run there
   * that hasn't ended. Everything is read and written in one transaction.
   */
  start(project: unknown, input: { goal?: unknown; leader?: unknown; turnLimit?: unknown }): TeamRun {
    if (typeof project !== "string" || !project.trim() || project.length > 1024) throw new ClaimError("invalid", "A project is required.");
    const goal = typeof input?.goal === "string" ? input.goal.trim() : "";
    if (!goal || goal.length > TEAM_LIMITS.goalChars || goal.includes("\0"))
      throw new ClaimError("invalid", `Write the goal in 1 to ${TEAM_LIMITS.goalChars} characters.`);
    const turnLimit = input?.turnLimit ?? TEAM_DEFAULTS.turnLimit;
    if (!Number.isSafeInteger(turnLimit) || (turnLimit as number) < 1 || (turnLimit as number) > TURN_LIMIT_MAX)
      throw new ClaimError("invalid", `The turn limit must be a whole number from 1 to ${TURN_LIMIT_MAX}.`);
    const at = this.clock();
    return this.tx(() => {
      const settings = this.deps.settings(project);
      if (settings.mode === "off") throw new ClaimError("project-off", "Agents are Off in this project. Set it to Ask or Allow before you start a run.");
      if (settings.team === "off") throw new ClaimError("team-off", "Team is off in this project. Turn it on before you start a run.");
      const leader = this.leading(input?.leader, project);
      if (this.db.prepare("SELECT 1 FROM team_runs WHERE project = ? AND state <> 'ended'").get(project))
        throw new ClaimError("run-open", "This project already has a run that hasn't ended. Stop it before you start another.");
      const id = randomUUID();
      this.db
        .prepare(
          "INSERT INTO team_runs(id, project, leader, leader_scope, goal, state, turn_limit, turns_used, started_at) VALUES (?, ?, ?, ?, ?, 'running', ?, 0, ?)",
        )
        .run(id, project, leader.id, leader.scope, goal, turnLimit as number, at);
      this.event(id, "start", "owner", { leader: leader.id, turnLimit }, at);
      return this.must(id);
    });
  }

  /** The owner pauses one run. Its deliveries are refused for now; no running turn is touched. Pausing twice changes nothing. */
  pause(run: unknown): TeamRun {
    const at = this.clock();
    return this.tx(() => {
      const r = this.open(run);
      if (r.state === "paused") return runOf(this.db, r);
      this.db.prepare("UPDATE team_runs SET state = 'paused', paused_at = ? WHERE id = ? AND state = 'running'").run(at, r.id);
      this.event(r.id, "pause", "owner", {}, at);
      return this.must(r.id);
    });
  }

  resume(run: unknown): TeamRun {
    const at = this.clock();
    return this.tx(() => {
      const r = this.open(run);
      if (r.state === "running") return runOf(this.db, r);
      this.db.prepare("UPDATE team_runs SET state = 'running', paused_at = NULL WHERE id = ? AND state = 'paused'").run(r.id);
      this.event(r.id, "resume", "owner", {}, at);
      return this.must(r.id);
    });
  }

  /** The owner stops a run. Ended is final: stopping one that has ended changes nothing. */
  stop(run: unknown): TeamRun {
    const at = this.clock();
    return this.tx(() => {
      const r = this.known(run);
      if (r.state === "ended") return runOf(this.db, r);
      this.end(r.id, "stopped", "owner", null, at);
      return this.must(r.id);
    });
  }

  /** The owner sets a run's turn limit: never below what is already used, so a turn that was allowed stays counted. */
  setLimit(run: unknown, turnLimit: unknown): TeamRun {
    const at = this.clock();
    return this.tx(() => {
      const r = this.open(run);
      const least = Math.max(1, Number(r.turns_used));
      if (!Number.isSafeInteger(turnLimit) || (turnLimit as number) < least || (turnLimit as number) > TURN_LIMIT_MAX)
        throw new ClaimError("invalid", `The turn limit must be a whole number from ${least} to ${TURN_LIMIT_MAX}: ${r.turns_used} turns are used.`);
      if (turnLimit !== Number(r.turn_limit)) {
        this.db.prepare("UPDATE team_runs SET turn_limit = ? WHERE id = ?").run(turnLimit as number, r.id);
        this.event(r.id, "limit", "owner", { from: Number(r.turn_limit), to: turnLimit }, at);
      }
      return this.must(r.id);
    });
  }

  /** The owner names the designation that leads a run: live, in the run's project and of the scope the run was started under. */
  setLeader(run: unknown, designation: unknown): TeamRun {
    const at = this.clock();
    return this.tx(() => {
      const r = this.open(run);
      const leader = this.leading(designation, r.project);
      if (leader.scope !== r.leader_scope) throw new ClaimError("run-leader", "Choose a leader of the same part of the project this run was started for.");
      if (leader.id !== r.leader) {
        this.db.prepare("UPDATE team_runs SET leader = ? WHERE id = ?").run(leader.id, r.id);
        this.event(r.id, "set-leader", "owner", { from: r.leader, to: leader.id }, at);
      }
      return this.must(r.id);
    });
  }

  /** Pause all, for the whole app: every delivery an agent or the engine starts is refused for now, in every project. */
  pauseAll(): { paused: boolean; at: number } {
    return this.setPauseAll(true);
  }

  resumeAll(): { paused: boolean; at: number } {
    return this.setPauseAll(false);
  }

  private setPauseAll(paused: boolean) {
    const at = this.clock();
    return this.tx(() => {
      if (this.pausedAll().paused !== paused) {
        this.db.prepare("UPDATE team_pause SET paused = ?, at = ? WHERE id = 1").run(paused ? 1 : 0, at);
        this.event(null, paused ? "pause-all" : "resume-all", "owner", {}, at);
      }
      return this.pausedAll();
    });
  }

  /**
   * The owner approves one of a run's tasks as it now stands: the run records the task's current revision, so the
   * Team rules apply to it again after an edit. It clears no mark that the task needs the owner.
   */
  approveTask(task: unknown): TeamRunTask {
    const at = this.clock();
    return this.tx(() => {
      const row = typeof task === "string" ? (this.db.prepare("SELECT * FROM team_run_tasks WHERE task = ?").get(task) as RunTaskRow | undefined) : undefined;
      if (!row) throw new ClaimError("unknown", "That task isn't part of a run.");
      this.open(row.run);
      const current = this.db.prepare("SELECT revision FROM work_tasks WHERE id = ?").get(row.task) as { revision: number } | undefined;
      if (!current) throw new ClaimError("unknown", "There's no such task.");
      if (Number(current.revision) !== Number(row.revision)) {
        this.db.prepare("UPDATE team_run_tasks SET revision = ? WHERE task = ?").run(Number(current.revision), row.task);
        this.event(row.run, "approve-task", "owner", { task: row.task, from: Number(row.revision), to: Number(current.revision) }, at);
      }
      return taskOf(this.db.prepare("SELECT * FROM team_run_tasks WHERE task = ?").get(row.task) as unknown as RunTaskRow);
    });
  }

  // ---- told by the claims, inside their transaction (src/working-claims.ts) ----
  //
  // A run's end with the owner's settings decision needs no telling: storage ends the run in the statement that
  // records a decision turning Team or agent claims off, and writes its history (migration 40).

  /**
   * The owner is replacing these live designations with a new one of the same project and scope. Read before they
   * end (storage leaves a run without a leader in the statement that ends its designation); the answer hands each
   * run they led to the new designation, when it can lead.
   */
  replacing(designations: readonly string[]): (by: string, at: number) => void {
    const led = designations.flatMap(
      (d) => this.db.prepare("SELECT id, leader FROM team_runs WHERE leader = ? AND state <> 'ended'").all(d) as Array<{ id: string; leader: string }>,
    );
    return (by, at) => {
      const next = this.db.prepare("SELECT * FROM work_designations WHERE id = ? AND state = 'live'").get(by) as LeaderRow | undefined;
      for (const run of led) {
        const r = this.db.prepare("SELECT * FROM team_runs WHERE id = ?").get(run.id) as unknown as RunRow;
        if (!next || r.state === "ended" || r.leader !== null || next.project !== r.project || next.scope !== r.leader_scope || !leads(next)) continue;
        this.db.prepare("UPDATE team_runs SET leader = ? WHERE id = ?").run(next.id, r.id);
        this.event(r.id, "set-leader", "owner", { from: run.leader, to: next.id, replaced: true }, at);
      }
    };
  }

  // ---- for the milestones that follow ----

  /** Records one task of a run, at the revision the owner approved (milestone 4's approval, in its own transaction). */
  recordTask(
    run: string,
    task: { task: string; key: string; revision: number; agent?: string | null; reviewer?: string | null; needsOwner?: NeedsOwnerReason[] },
  ): void {
    this.db
      .prepare("INSERT INTO team_run_tasks(task, run, key, revision, agent, reviewer, needs_owner, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
      .run(task.task, run, task.key, task.revision, task.agent ?? null, task.reviewer ?? null, JSON.stringify(task.needsOwner ?? []), this.clock());
  }

  /** A run's tasks, as recorded: every one, whether or not the Team rules apply to it now. */
  tasks(run: string): TeamRunTask[] {
    return (this.db.prepare("SELECT * FROM team_run_tasks WHERE run = ? ORDER BY created_at, key").all(run) as unknown as RunTaskRow[]).map(taskOf);
  }

  /** runTaskOf, with this ledger. */
  runTaskOf(task: string) {
    return runTaskOf(this.db, task);
  }

  /**
   * Ends a run as completed when it has tasks and every one is done. For the transaction that completes a task
   * (milestone 5): it reads the tasks as they stand in that transaction. Returns whether it ended the run.
   */
  endIfComplete(run: string, at = this.clock()): boolean {
    return this.tx(() => {
      const r = this.db.prepare("SELECT * FROM team_runs WHERE id = ?").get(run) as RunRow | undefined;
      if (!r || r.state === "ended") return false;
      const counts = this.db
        .prepare(
          `SELECT COUNT(*) AS n, SUM(CASE WHEN json_extract(t.body, '$.status') IS 'done' THEN 1 ELSE 0 END) AS done
             FROM team_run_tasks rt LEFT JOIN work_tasks t ON t.id = rt.task WHERE rt.run = ?`,
        )
        .get(run) as { n: number; done: number | null };
      if (!Number(counts.n) || Number(counts.done ?? 0) !== Number(counts.n)) return false;
      this.end(r.id, "completed", "engine", null, at);
      return true;
    });
  }

  // ---- reading ----

  run(id: string): TeamRun | null {
    const r = this.db.prepare("SELECT * FROM team_runs WHERE id = ?").get(id) as RunRow | undefined;
    return r ? runOf(this.db, r) : null;
  }

  /** The project's run that hasn't ended, or null. */
  openRun(project: string): TeamRun | null {
    const r = this.db.prepare("SELECT * FROM team_runs WHERE project = ? AND state <> 'ended'").get(project) as RunRow | undefined;
    return r ? runOf(this.db, r) : null;
  }

  /** Runs, newest first: one project's, or every project's. */
  list(project?: string | null, limit = 50): TeamRun[] {
    const rows = (project
      ? this.db.prepare("SELECT * FROM team_runs WHERE project = ? ORDER BY started_at DESC, id LIMIT ?").all(project, limit)
      : this.db.prepare("SELECT * FROM team_runs ORDER BY started_at DESC, id LIMIT ?").all(limit)) as unknown as RunRow[];
    return rows.map((r) => runOf(this.db, r));
  }

  /**
   * The Team actions the designation leading this run doesn't grant, for the owner's page: with any, the page asks
   * the owner to appoint the session again. Empty when it grants them all, when the run has no leader, and for a run
   * that has ended. Read from the designation's own recorded actions, never from a role.
   */
  leaderLacks(run: string): string[] {
    const r = this.db.prepare("SELECT * FROM team_runs WHERE id = ?").get(run) as RunRow | undefined;
    if (!r?.leader || r.state === "ended") return [];
    const d = this.db.prepare("SELECT actions FROM work_designations WHERE id = ? AND state = 'live'").get(r.leader) as { actions: string } | undefined;
    if (!d) return [];
    let granted: unknown[] = [];
    try {
      const parsed: unknown = JSON.parse(d.actions);
      if (Array.isArray(parsed)) granted = parsed;
    } catch {
      // Unreadable actions grant nothing.
    }
    return TEAM_LEADING_ACTIONS.filter((action) => !granted.includes(action));
  }

  pausedAll(): { paused: boolean; at: number } {
    const row = this.db.prepare("SELECT paused, at FROM team_pause WHERE id = 1").get() as { paused: number; at: number };
    return { paused: Number(row.paused) === 1, at: Number(row.at) };
  }

  /** What was done to a run, oldest first; with null, each Pause all. */
  events(run: string | null, limit = 200): TeamRunEvent[] {
    const rows = (
      run === null
        ? this.db.prepare("SELECT * FROM team_run_events WHERE run IS NULL ORDER BY seq DESC LIMIT ?").all(limit)
        : this.db.prepare("SELECT * FROM team_run_events WHERE run = ? ORDER BY seq DESC LIMIT ?").all(run, limit)
    ) as Array<{ run: string | null; action: string; actor: "owner" | "engine"; detail: string; at: number }>;
    return rows.reverse().map((e) => ({ run: e.run, action: e.action, actor: e.actor, detail: JSON.parse(e.detail), at: Number(e.at) }));
  }

  // ---- the turn limit and the pauses, for the messenger ----

  /**
   * Inside the transaction that allows a delivery: reserves one turn of the run in the recipient's project, or
   * refuses. The owner's own messages are never counted or held. With nothing paused and no run that hasn't ended,
   * nothing is read past two rows and nothing is written.
   */
  private reserveTurn(request: DeliveryRequest): { ok: true } | LimitRefusal {
    if (request.from.kind === "user") return { ok: true };
    if (this.pausedAll().paused) return { ok: false, forNow: true, reason: TEAM_REFUSALS.pausedAll };
    if (!this.db.prepare("SELECT 1 FROM team_runs WHERE state <> 'ended' LIMIT 1").get()) return { ok: true };
    const project = this.deps.projectOf(request.toWorkspace);
    const run = project ? (this.db.prepare("SELECT * FROM team_runs WHERE project = ? AND state <> 'ended'").get(project) as RunRow | undefined) : undefined;
    if (!run) return { ok: true };
    // The same message asked again (a repeated decision) holds the turn it already has.
    if (this.db.prepare("SELECT 1 FROM team_turns WHERE message = ?").get(request.messageId)) return { ok: true };
    if (run.state === "paused") return { ok: false, forNow: true, reason: TEAM_REFUSALS.runPaused };
    if (Number(run.turns_used) >= Number(run.turn_limit)) return { ok: false, forNow: true, reason: TEAM_REFUSALS.turnLimit };
    // Storage counts it on the run in this statement, and refuses it past the limit.
    this.db.prepare("INSERT INTO team_turns(message, run, state, reserved_at) VALUES (?, ?, 'reserved', ?)").run(request.messageId, run.id, request.now);
    return { ok: true };
  }

  /**
   * The last look before a handoff. A pause set since the turn was reserved stops the message: it is not handed
   * over, and its turn is given back when the messenger records that. After this look the handoff runs to its end.
   */
  private recheck(request: Pick<DeliveryRequest, "messageId" | "from">): { ok: true } | { ok: false; reason: string } {
    if (request.from.kind === "user") return { ok: true };
    if (this.pausedAll().paused) return { ok: false, reason: TEAM_REFUSALS.pausedAll };
    const turn = this.db
      .prepare("SELECT r.state FROM team_turns t JOIN team_runs r ON r.id = t.run WHERE t.message = ? AND t.state = 'reserved'")
      .get(request.messageId) as { state: TeamRunState } | undefined;
    return turn?.state === "paused" ? { ok: false, reason: TEAM_REFUSALS.runPaused } : { ok: true };
  }

  /**
   * How an allowed handoff went, in the transaction that records it. Only a definite refusal gives the turn back;
   * an uncertain one keeps it. Once settled a turn isn't settled again, so a repeated call changes nothing.
   */
  private settleTurn(message: string, outcome: "queued" | "refused" | "uncertain", now: number): void {
    const state = outcome === "refused" ? "returned" : outcome === "queued" ? "used" : "uncertain";
    this.db.prepare("UPDATE team_turns SET state = ?, settled_at = ? WHERE message = ? AND state = 'reserved'").run(state, now, message);
  }

  /**
   * Settles turns whose handoff was recorded without the messenger telling (an engine that stopped between
   * reserving and recording, a message the follower settled later), from the journal's own state. It never gives a
   * turn back: only the handoff itself knows a refusal was definite. Run at start and with housekeeping.
   */
  reconcile(now = this.clock()): number {
    return this.tx(() => {
      const rows = this.db
        .prepare(
          `SELECT t.message, t.state, m.state AS journal FROM team_turns t LEFT JOIN agent_messages m ON m.id = t.message
            WHERE (t.state = 'reserved' AND (m.id IS NULL OR m.state <> 'accepted')) OR (t.state = 'uncertain' AND m.state = 'observed')`,
        )
        .all() as Array<{ message: string; state: string; journal: string | null }>;
      for (const row of rows)
        this.db
          .prepare("UPDATE team_turns SET state = ?, settled_at = ? WHERE message = ?")
          .run(row.state === "reserved" && row.journal === "uncertain" ? "uncertain" : "used", now, row.message);
      return rows.length;
    });
  }

  // ---- helpers ----

  private end(id: string, reason: TeamRunEndReason, actor: "owner" | "engine", decision: string | null, at: number) {
    this.db
      .prepare("UPDATE team_runs SET state = 'ended', reason = ?, decision = ?, ended_at = ?, paused_at = NULL WHERE id = ? AND state <> 'ended'")
      .run(reason, decision, at, id);
    this.event(id, "end", actor, { reason, ...(decision ? { decision } : {}) }, at);
  }

  /** A live designation of this project that can lead a run, or a refusal. */
  private leading(designation: unknown, project: string): LeaderRow {
    const d =
      typeof designation === "string" ? (this.db.prepare("SELECT * FROM work_designations WHERE id = ?").get(designation) as LeaderRow | undefined) : undefined;
    if (!d || d.project !== project || d.state !== "live" || !leads(d))
      throw new ClaimError("run-leader", "Choose a session that is designated as leader in this project now.");
    return d;
  }

  private known(run: unknown): RunRow {
    const r = typeof run === "string" ? (this.db.prepare("SELECT * FROM team_runs WHERE id = ?").get(run) as RunRow | undefined) : undefined;
    if (!r) throw new ClaimError("unknown", "There's no such run.");
    return r;
  }

  private open(run: unknown): RunRow {
    const r = this.known(run);
    if (r.state === "ended") throw new ClaimError("run-ended", "That run has ended. Start a new one.");
    return r;
  }

  private must(id: string): TeamRun {
    return runOf(this.db, this.db.prepare("SELECT * FROM team_runs WHERE id = ?").get(id) as unknown as RunRow);
  }

  private event(run: string | null, action: string, actor: "owner" | "engine", detail: Record<string, unknown>, at: number) {
    this.db.prepare("INSERT INTO team_run_events(run, action, actor, detail, at) VALUES (?, ?, ?, ?, ?)").run(run, action, actor, JSON.stringify(detail), at);
    this.changed = true;
  }

  /** One immediate transaction, or the caller's own when it is already in one. The pages are told after a commit. */
  private tx<T>(fn: () => T): T {
    if (this.db.isTransaction) return fn();
    this.changed = false;
    this.db.exec("BEGIN IMMEDIATE");
    let out: T;
    try {
      out = fn();
      this.db.exec("COMMIT");
    } catch (error) {
      if (this.db.isTransaction) this.db.exec("ROLLBACK");
      throw error;
    }
    if (this.changed) this.deps.onChange?.();
    return out;
  }
}

const leads = (d: { actions: string }) => (JSON.parse(d.actions) as unknown[]).some((a) => LEADING_ACTIONS.includes(a as string));

// ---- before a wake-up (milestone 6 calls this) ----

/** What the engine reads before a wake-up. */
export interface WakeReadings {
  /** Sessions in the middle of a turn now. */
  workingSessions: number;
  freeMemoryMb: number;
}

export interface WakeLimits {
  workingSessions: number;
  freeMemoryMb: number;
}

/** Free memory now, in megabytes, as the operating system reports it. */
export const freeMemoryMb = () => Math.floor(freemem() / (1024 * 1024));

/**
 * Whether a wake-up should wait: while as many sessions are working as the limit allows, or free memory is below
 * the limit. Too many sessions is said first. A reading that isn't a number holds the wake-up: the engine doesn't
 * start a turn on a guess.
 */
export function wakeHold(
  readings: WakeReadings,
  limits: WakeLimits = { workingSessions: TEAM_DEFAULTS.workingSessions, freeMemoryMb: TEAM_DEFAULTS.freeMemoryMb },
): "sessions-working" | "low-memory" | null {
  if (!Number.isFinite(readings.workingSessions) || readings.workingSessions >= limits.workingSessions) return "sessions-working";
  if (!Number.isFinite(readings.freeMemoryMb) || readings.freeMemoryMb < limits.freeMemoryMb) return "low-memory";
  return null;
}
