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
import { statfsSync } from "node:fs";
import { freemem } from "node:os";
import {
  type AgentWriteMode,
  type GoalBy,
  NEEDS_OWNER_REASONS,
  type NeedsOwnerReason,
  TEAM_DEFAULTS,
  TEAM_LIMITS,
  type TeamMode,
  type TeamRun,
  type TeamRunEndReason,
  type TeamRunLeader,
  type TeamRunRecord,
  type TeamRunState,
  type TeamRunTask,
} from "./api-types.ts";
import type { Db } from "./db.ts";
import {
  checkoutHeld,
  promptActivity,
  executionMode,
  executionPolicy,
  executionError,
  assertParticipant,
  requireTarget,
  targetEpoch,
  type ExecutionTarget,
} from "./team-execution.ts";
import { askFirst } from "./transaction.ts";
import type { DeliveryRequest, LastLookRequest, Limiter, LimitRefusal } from "./messaging/limiters.ts";
import { boundDelivery, captureDelivery, deliveryBinding, placementRefusal, validateDelivery } from "./team-delivery.ts";
import { AuditLog } from "./messaging/audit.ts";
import { under } from "./messaging/git-project.ts";
import type { Whereabouts } from "./messaging/projects.ts";
import { lastTurn, unfinishedTurns } from "./turn-records.ts";
import type { DesignationRow } from "./working-claims.ts";
import { grantedActions } from "./working-roles.ts";
import { ClaimError } from "./working-errors.ts";

/** The most turns a run's limit can be set to. A bound on the setting, not a default. */
export const TURN_LIMIT_MAX = 1000;

/**
 * What allowed an act the owner didn't make themselves: the revision of the run's autonomy policy, and the reason
 * recorded with it (src/team-autonomy.ts). An act with it is the engine's in every history, never the owner's.
 */
export interface Allowed {
  policy: number;
  reason: string;
  /**
   * Set when what allowed it is the project coordinator's authority and not a run's own policy
   * (src/team-coordination.ts): the id of the coordinator's request. `policy` is then that authority's revision, and
   * `reason` one of the engine's fixed sentences still: the coordinator's own words stay with its act.
   */
  coordination?: string;
}

/**
 * The leader a task is adopted for under its run's policy (src/team-adoption.ts): what allowed it, the session that
 * asked under which designation, and its request, by which the same request sent again is known.
 */
export interface AdoptedBy extends Allowed {
  session: string;
  designation: string;
  request: string;
  hash: string;
}

/** What the owner reviewed when changing a limit: the limit it was, and the project's turns revision the page showed. */
export interface TurnsSeen {
  limit: number;
  revision: number;
}

const STALE_TURNS = "The turn limits of this project changed since you opened this. Nothing changed. Review them again.";

/** The actor of such an act, in the working state's history and in the audit log. */
const AUTONOMY = { kind: "engine", component: "team-autonomy" } as const;
const AUTONOMY_PRINCIPAL = { kind: "system", component: "team-autonomy" } as const;

/** The most turns that didn't finish listed of one run in one answer. The rest are counted. */
const UNFINISHED_SHOWN = 20;

/**
 * The action a designation must grant to lead a run: proposing its plan. A leader appointed before Team existed
 * can offer and can't propose, so it can't lead a run until the owner appoints it again. Read from the
 * designation's own recorded actions, never from a role's name.
 */
const LEADING_ACTION = "propose";
/** The tool a leader proposes its run's plan with. */
const PLAN_TOOL = "propose_plan";
/** A session as the working state names it: "<agent>:<session id>". */
const SESSION_NAME = /^[\w-]{1,40}:[\w-]{1,128}$/;
// The key of a task the owner adopts: the shape and length of a plan's own keys (src/team-plans.ts).
const ADOPTED_KEY = /^[a-z0-9][a-z0-9._-]*$/;
const ADOPTED_KEY_LIMIT = 40;

/**
 * What leading a team run adds to offering. A run started now is led only by a designation that grants proposing, and
 * the Team leader role grants both. A ledger can hold a run whose leader was named before that was asked for: the
 * owner's page says what it lacks, and the owner appoints the session again to give it the rest.
 */
const TEAM_LEADING_ACTIONS: readonly string[] = ["oversee", "propose"];

/** What a refused sender is told. The same words whichever project the recipient is in. */
export const TEAM_REFUSALS = {
  pausedAll: "The owner paused deliveries that agents start. Nothing was sent. Try again after the owner resumes.",
  runPaused: "The owner paused the team run in the recipient's project. Nothing was sent. Try again after the owner resumes.",
  turnLimit: "The team run in the recipient's project has used its turn limit. Nothing was sent. The owner can raise the limit.",
  unplaced: "The recipient's project couldn't be read just now, so the message couldn't be counted. Nothing was sent. Try again shortly.",
  recipientMoved: "The recipient is in another project now than when this message was allowed. Nothing was sent.",
  senderMoved: "The sending session is in another project now than when this message was allowed. Nothing was sent.",
  senderUnplaced: "The sending session's project couldn't be read just now. Nothing was sent. Try again shortly.",
  textExpired: "The reply waited past the time its text is kept. Nothing was sent.",
} as const;

export interface TeamRunsDeps {
  /** Until this process hears back from the reply channel, an idle client is not proof of an empty dispatch queue. */
  replyPending?: (ref: string) => boolean;
  integrations?: import("./messaging/integration.ts").Integrations;
  checkout?: import("./team-execution.ts").CheckoutReader;
  /** The same fresh project instance check used for a workstream grant. */
  scopeIdentity?: (project: string) => string | null;

  /** The project's settings as they stand now (src/working-claims.ts). */
  settings: (project: string) => { mode: AgentWriteMode; team: TeamMode };
  /**
   * Inside the transaction in which the owner changed or cleared the reviewer a run's task names, after the new
   * name and the review cutoff (the number of the change's event in work_events) are recorded: what follows from it (milestone 5 ends the reviews the change ends).
   * A throw undoes the change.
   */
  reviewerChanged?: (change: { run: string; task: string; from: string | null; to: string | null; cutoff: number; delegated?: true }) => void;
  /** The same for the session named to do the task: no cutoff moves. */
  agentChanged?: (change: { run: string; task: string; from: string | null; to: string | null; delegated?: true }) => void;
  /**
   * Inside the transaction of an owner's act that goes by what stands on a task now (adopting it): claims, requests
   * and offers that are due are settled first, so none that has lapsed is read as standing.
   */
  settle?: () => void;
  /**
   * Inside the transaction of an owner's act after which the engine may have something to do for the run's tasks: a
   * task approved as it stands, another leader named. Milestone 5 does it there. A throw undoes the act.
   */
  acted?: (run: string) => void;
  /** Inside the transaction that counted a turn on a run, after it. It is the messenger's own, so it only writes rows. */
  counted?: (run: string) => void;
  /**
   * Inside the transaction in which a run of the project came to have other turns left than before, by anything but a
   * turn counted on it: a limit was set, turns were moved, a run began, a turn was given back. Another run that is short
   * may be helped now. `except`: the runs whoever did it has just decided about. It only writes rows.
   */
  turnsLeft?: (project: string, except: readonly string[]) => void;
  /** Inside the owner's approval of a task as it now stands, before `acted`: what stood on it unsaid is said. */
  approved?: (task: string) => void;
  /**
   * The tool a call of an agent's sessions would be let through to, or null: the dispatcher's own reading of what the
   * agent's client is given (src/messaging/agent-api.ts). Left out, nobody is held to it: propose_plan itself decides.
   */
  offered?: (agent: string, tool: string) => unknown;
  /** Every agent the engine knows, by id, for the page to say beforehand whose sessions can't plan. */
  agents?: () => string[];
  /**
   * Why the plan a run needs can't be asked of its leader now, by the one answer the wake-ups read (`WorkClaims.owes`),
   * or null: it can, it needs none now, or what refuses it passes by itself.
   */
  planRefused?: (run: string) => string | null;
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
  review_cutoff: number | null;
  needs_owner: string;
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
  reviewCutoff: r.review_cutoff === null ? null : Number(r.review_cutoff),
  needsOwner: (JSON.parse(r.needs_owner) as unknown[]).filter((x): x is NeedsOwnerReason => (NEEDS_OWNER_REASONS as readonly unknown[]).includes(x)),
});

/** The designation of this id when it is live and a leader's of any kind, appointed to offer before Team or since; null for any other. */
function leaderOf(db: Db, designation: string): DesignationRow | null {
  const d = db.prepare("SELECT * FROM work_designations WHERE id = ? AND state = 'live'").get(designation) as DesignationRow | undefined;
  return d && (grants(d, "offer") || leads(d)) ? d : null;
}

function turnsSeen(seen: unknown): TurnsSeen {
  const s = seen as Partial<TurnsSeen> | null | undefined;
  if (!s || typeof s !== "object" || !Number.isSafeInteger(s.limit) || !Number.isSafeInteger(s.revision))
    throw new ClaimError("invalid", "Name the limit you reviewed and the turns revision you were shown: { limit: number, revision: number }.");
  return { limit: s.limit as number, revision: s.revision as number };
}

const grants = (d: DesignationRow, action: string) => !!grantedActions(d)?.includes(action);
/** Whether a leader's designation can lead a run. */
const leads = (d: DesignationRow) => grants(d, LEADING_ACTION);

function runOf(db: Db, r: RunRow): TeamRun {
  const leader = r.leader ? leaderOf(db, r.leader) : null;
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

/** A task as one of a run's tasks, as one read found it. */
export interface RunTask {
  run: TeamRun;
  /** What the run records of the task: the sessions named for it, the approved revision, the review cutoff, the owner's reasons. */
  task: TeamRunTask;
  /** Whether the task is now at the revision the owner approved (`task.revision`). False after an edit, until the owner approves the task as it stands. */
  approved: boolean;
}

/**
 * For a **restriction** (a task reserved for its named worker, a proposal reserved for its named reviewer): the task
 * as one of a run's tasks, at any revision (docs/adr/0007-team-coordination-loop.md, "What changes, and only inside a
 * run", conditions 1, 2 and 4). It answers while the run hasn't ended, the task is still in the run's own project,
 * and that project's Team setting and agent claims aren't off. An edit doesn't lift a restriction, so an edited task
 * is answered with `approved: false`. Null means the rules of 12 December decide.
 *
 * What the engine does by itself asks `approvedRunTaskOf` instead. Every condition is read here, from the task and
 * the run as they stand: the stored link alone decides nothing. A plain read, for a caller's own transaction.
 */
export function runTaskOf(db: Db, task: string): RunTask | null {
  const row = db
    .prepare(
      `SELECT rt.*, t.revision AS current_revision FROM team_run_tasks rt
         JOIN team_runs r ON r.id = rt.run AND r.state <> 'ended'
         JOIN work_tasks t ON t.id = rt.task AND json_extract(t.body, '$.project') IS r.project
         JOIN work_project_settings s ON s.project = r.project AND s.team <> 'off' AND s.mode <> 'off'
       WHERE rt.task = ?`,
    )
    .get(task) as (RunTaskRow & { current_revision: number }) | undefined;
  if (!row) return null;
  const run = db.prepare("SELECT * FROM team_runs WHERE id = ?").get(row.run) as unknown as RunRow;
  return { run: runOf(db, run), task: taskOf(row), approved: Number(row.current_revision) === Number(row.revision) };
}

/**
 * For **what the engine does by itself** (an offer, a completion by the rule, a wake-up): the same answer, only when
 * the task is also at the revision the owner approved (condition 3 as well). Null means the engine does nothing for
 * the task by itself; it doesn't mean the task is free (`runTaskOf`).
 */
export function approvedRunTaskOf(db: Db, task: string): RunTask | null {
  const found = runTaskOf(db, task);
  return found?.approved ? found : null;
}

/**
 * The name of the workstream a run is led for when the owner hid it from agents, or null: also for a run led for the
 * whole project (''), whose leader can plan a workstream of its own. A leader of a hidden workstream can't be shown
 * the one thing its plan must name, so while it is hidden no plan is asked of it. Each reader asks this, so what the
 * owner is refused, what the leader is told and what the engine asks for agree. A plain read.
 */
export function hiddenScope(db: Db, scope: string): string | null {
  if (!scope) return null;
  const row = db.prepare("SELECT w.name FROM workstreams w JOIN team_workstream_notes n ON n.workstream = w.id AND n.hidden = 1 WHERE w.id = ?").get(scope) as
    | { name: string }
    | undefined;
  return row?.name ?? null;
}

/**
 * Whether a designation can plan a run: it is live and grants proposing. A run that was open before plans existed can
 * be led by one that doesn't: it is shown no plan request, its proposal is refused, and so none is asked of it.
 */
export function mayPlan(db: Db, designation: string): boolean {
  const d = leaderOf(db, designation);
  return !!d && leads(d);
}

/** What a message "for the session that leads this project" names: the project, and the run it was written in (null: outside a run). */
export interface Leading {
  project: string;
  run: string | null;
}

/** Why a message that was meant for a project's leader isn't delivered: what the route answers, and with which status. */
export interface LeadingRefusal {
  status: 400 | 409;
  code: "invalid" | "team-off" | "not-leading" | "run-changed";
  error: string;
}

/**
 * The condition the Team room puts on a message it sends (docs/team.md, "The Team room"): "this is for the session
 * that leads `project`, in `run` or outside a run". Null when `session` is where that project's Team messages go at
 * this moment, by `messagesTo`; else what the message is refused with. It only narrows what is delivered: whoever may
 * send the message may send it without the condition, and a condition that holds gives nothing more.
 *
 * `leading` is whatever the request held. Exactly `{ project, run }` is read, a project as the ledger names one and a
 * run's id or null: anything else is refused as invalid, never guessed at. Without Team in this engine, and with
 * Team off in the project, nobody leads it: refused.
 *
 * With `designation` as a third part the message is for the session as it leads under that designation
 * (`leaderNow`). A designation is never used again, so a leader that was replaced and appointed again, in the same
 * run, is not who a message written before was for (docs/adr/0012-project-coordinator-and-team-conversation.md, "At
 * delivery"). The Team page always names it.
 *
 * This is the ledger's answer only: who leads. Whether that session is still open in the project, in a folder that is
 * verified, on the channel the message was taken for, the ledger doesn't say. The reply route asks that beside this,
 * on arrival and at the channel's last step (`TeamRecipients.holdNow`, src/team-recipient.ts).
 */
export function leadingRefusal(
  runs: (Pick<TeamRuns, "messagesTo"> & Partial<Pick<TeamRuns, "matchesTarget" | "leaderNow">>) | undefined,
  leading: unknown,
  session: string,
): LeadingRefusal | null {
  const named = leading !== null && typeof leading === "object" && !Array.isArray(leading) ? (leading as Record<string, unknown>) : null;
  const { project, run } = named ?? {};
  if (
    named &&
    Object.keys(named).length === 6 &&
    ["project", "scope", "run", "session", "designation", "epoch"].every((k) => Object.hasOwn(named, k)) &&
    typeof project === "string" &&
    project.trim() &&
    project.length <= 1024 &&
    (named.scope === null || typeof named.scope === "string") &&
    (run === null || typeof run === "string") &&
    typeof named.session === "string" &&
    typeof named.designation === "string" &&
    Number.isSafeInteger(named.epoch)
  ) {
    return runs?.matchesTarget?.(named as unknown as ExecutionTarget, session)
      ? null
      : { status: 409, code: "not-leading", error: "The workstream, run or leader changed. Nothing was sent." };
  }
  // With a designation the message is for the session as it led under that one: appointed again, it leads under another.
  const pinned = !!named && Object.hasOwn(named, "designation");
  const designation = named?.designation;
  if (
    !named ||
    Object.keys(named).length !== (pinned ? 3 : 2) ||
    !Object.hasOwn(named, "project") ||
    !Object.hasOwn(named, "run") ||
    typeof project !== "string" ||
    !project.trim() ||
    project.length > 1024 ||
    (run !== null && (typeof run !== "string" || !run || run.length > 200)) ||
    (pinned && (typeof designation !== "string" || !designation || designation.length > 200))
  )
    return {
      status: 400,
      code: "invalid",
      error:
        "`leading` must be exactly a project and a run, and may name the leader's designation: { project: string, run: string or null, designation?: string }.",
    };
  const now = (pinned ? runs?.leaderNow?.(project) : runs?.messagesTo(project)) ?? null;
  if (!now) return { status: 409, code: "team-off", error: "Team is off in this project, so nobody leads it. Nothing was sent." };
  if (now.session !== session) return { status: 409, code: "not-leading", error: "That session no longer leads this project's team. Nothing was sent." };
  if (pinned && (now as { designation?: string | null }).designation !== designation)
    return {
      status: 409,
      code: "not-leading",
      error: "That session was appointed again since this was written. Nothing was sent. Confirm the recipient again.",
    };
  if (now.run !== run)
    return {
      status: 409,
      code: "run-changed",
      error: run === null ? "A run has started since this was written. Nothing was sent." : "The run this was written in is no longer open. Nothing was sent.",
    };
  return null;
}

export class TeamRuns {
  private readonly db: Db;
  private readonly deps: TeamRunsDeps;
  private readonly audit: AuditLog;
  private readonly clock: () => number;
  /** The messenger's limiter for the turn limit and the pauses. */
  readonly limiter: Limiter;
  /** Set when a transaction of this module's own records a change the owner's pages show. */
  private changed = false;

  constructor(db: Db, deps: TeamRunsDeps) {
    this.db = db;
    this.deps = deps;
    this.audit = new AuditLog(db);
    this.clock = deps.clock ?? Date.now;
    this.limiter = {
      id: "team",
      capture: (intent) => captureDelivery(db, intent),
      validate: (request) => validateDelivery(db, request),
      bound: (message) => boundDelivery(db, message),
      // A direct reply that waits for get_replies starts no turn: its requester's own running turn reads it. If it
      // goes natively later, `claim` reserves then.
      reserve: (request) => (request.delivers ? this.admit(request) : (validateDelivery(db, request) ?? { ok: true })),
      claim: (request) => this.admit(request),
      // The last look runs outside the messenger's transaction: its read and its reservation are one of its own.
      recheck: (request) =>
        this.tx(() => {
          const answer = this.admit(request);
          // It leaves now: a turn that began while it waited isn't the one it starts (src/team-wakes.ts, turnOf).
          if (answer.ok) this.db.prepare("UPDATE team_turns SET handed_at = ? WHERE message = ? AND state = 'reserved'").run(this.clock(), request.messageId);
          return answer;
        }),
      settled: (message, outcome, now) => this.settleTurn(message, outcome, now),
    };
  }

  // ---- the owner's decisions ----

  execution(project: string) {
    const policy = executionPolicy(this.db, project);
    const targets: ExecutionTarget[] = [];
    if (policy.mode === "workstreams") {
      const scopes = this.db.prepare("SELECT id FROM workstreams WHERE project=? AND state='active' ORDER BY position,id").all(project);
      for (const scope of ["", ...scopes.map((s) => String(s.id))]) targets.push(this.target(project, scope));
    }
    const unresolved = this.unresolved(project);
    return { ...policy, targets, ...(unresolved.length && { unresolved }) };
  }

  private unresolved(project: string) {
    return (
      this.db
        .prepare(`SELECT id,session,run,sent_at AS sentAt,project='' AS unplaced FROM team_active_handoffs h WHERE uncertain=1 AND
        NOT EXISTS(SELECT 1 FROM agent_messages m WHERE h.id LIKE 'retained:%' AND m.id=substr(h.id,10) AND m.state IN ('accepted','queued')) AND
        (project=? OR (project='' AND (EXISTS(SELECT 1 FROM work_designations d WHERE d.session=h.session AND d.project=? AND d.state='live')
          OR EXISTS(SELECT 1 FROM team_parallel WHERE project=?))))
        UNION ALL SELECT id,session,run,sent_at,project='' FROM team_unresolved_deliveries
          WHERE project=? OR (project='' AND EXISTS(SELECT 1 FROM team_parallel WHERE project=?)) ORDER BY sentAt`)
        .all(project, project, project, project, project)
        // Apply the same live veto to the view and both resolution checks, including
        // the one inside the final transaction. Only durable receipts survive restart.
        .filter((row) => !this.deps.replyPending?.(String(row.id)) && !this.deliveryPending(String(row.id), String(row.session)))
    );
  }

  /** A client can reconnect with the submission still in progress after the journal became uncertain. */
  private deliveryPending(id: string, session: string): boolean {
    if (!id.startsWith("delivery:") && !id.startsWith("retained:")) return false;
    const split = session.indexOf(":");
    const delivery = this.deps.integrations?.get(session.slice(0, split))?.delivery;
    try {
      return delivery?.pendingActive?.(session.slice(split + 1), id.slice(id.indexOf(":") + 1), this.clock()) === true;
    } catch {
      return false; // No positive evidence. The owner's ordinary checks still apply.
    }
  }

  async resolveHandoff(project: unknown, id: unknown) {
    if (typeof project !== "string" || typeof id !== "string") throw new ClaimError("invalid", "Choose the unresolved handoff.");
    const held = this.unresolved(project).find((h) => h.id === id);
    const stale = () => new ClaimError("stale", "Refresh the handoff and verify that the session has stopped.");
    if (!held) throw stale();
    const session = String(held.session);
    if (this.deps.integrations && (await promptActivity(this.deps.integrations, session, Number(held.sentAt))) === "busy") throw stale();
    return this.tx(() => {
      // Recheck after the client read. A late receipt, open turn or racing
      // resolution must not apply an owner's confirmation to a new prompt.
      if (
        !this.unresolved(project).some((h) => h.id === id && h.session === session) ||
        this.db.prepare("SELECT 1 FROM turn_records WHERE session=? AND ended_at IS NULL AND idle_at IS NULL").get(session)
      )
        throw stale();
      // One owner decision covers both the switch-off snapshot and any
      // surviving journal row or debit, even if metadata expires later.
      if (id.startsWith("retained:"))
        this.db
          .prepare(`INSERT INTO team_delivery_resolutions(message,run,session,resolved_at)
        SELECT ?,run,session,? FROM team_prompt_handoffs WHERE id=? AND uncertain=1`)
          .run(id.slice("retained:".length), this.clock(), id);
      const resolved = id.startsWith("delivery:")
        ? this.db
            .prepare(`INSERT INTO team_delivery_resolutions(message,run,session,resolved_at)
          SELECT message,run,session,? FROM team_unresolved_deliveries WHERE id=? AND (project=? OR project='')`)
            .run(this.clock(), id, project)
        : this.db.prepare("DELETE FROM team_prompt_handoffs WHERE id=? AND uncertain=1").run(id);
      if (!resolved.changes) throw stale();
      this.audit.record({ kind: "user" }, "work-resolve-handoff", id, "resolved", null, this.clock());
      this.changed = true;
      return { id };
    });
  }

  private target(project: string, scope: string): ExecutionTarget {
    const run = this.db.prepare("SELECT id,leader FROM team_runs WHERE project=? AND leader_scope=? AND state<>'ended'").get(project, scope);
    const d = run
      ? typeof run.leader === "string"
        ? leaderOf(this.db, run.leader)
        : null
      : (
          this.db
            .prepare("SELECT * FROM work_designations WHERE project=? AND scope=? AND state='live' ORDER BY created_at,id")
            .all(project, scope) as unknown as DesignationRow[]
        ).find((d) => leads(d) || grants(d, "offer"));
    const participant = d && this.db.prepare("SELECT run FROM team_membership WHERE session=?").get(d.session)?.run;
    const valid =
      d && (!participant || participant === run?.id) && (!scope || !this.deps.scopeIdentity || d.scope_identity === this.deps.scopeIdentity(project));
    // A dormant designation may share a session. Only a conditional handoff to
    // that exact dormant scope can pass its own last look. Ordinary prompts,
    // other scopes and the previous run must finish before the session is reused.
    const draining =
      valid &&
      !run &&
      this.db
        .prepare(`SELECT 1 FROM team_draining d
        LEFT JOIN team_prompt_handoffs h ON h.id=d.handoff
        WHERE d.session=? AND (h.project IS NOT ? OR h.run IS NOT NULL OR h.scope IS NOT ?) LIMIT 1`)
        .get(d.session, project, scope);
    return {
      project,
      scope: scope || null,
      run: run ? String(run.id) : null,
      designation: valid ? d.id : null,
      session: valid && !draining ? d.session : null,
      epoch: targetEpoch(this.db, project, scope),
    };
  }

  matchesTarget(expected: ExecutionTarget, session: string): boolean {
    const { project, scope } = expected;
    const settings = this.deps.settings(project);
    if (settings.team === "off" || settings.mode === "off" || executionMode(this.db, project) !== "workstreams" || session !== expected.session) return false;
    if (scope !== null && (!scope || !this.db.prepare("SELECT 1 FROM workstreams WHERE id=? AND project=? AND state='active'").get(scope, project)))
      return false;
    const current = this.target(project, scope ?? "");
    return current.session === session && current.run === expected.run && current.designation === expected.designation && current.epoch === expected.epoch;
  }

  setExecution(project: unknown, mode: unknown, revision: unknown) {
    if (typeof project !== "string" || !project.trim() || project.length > 1024 || (mode !== "single" && mode !== "workstreams"))
      throw new ClaimError("invalid", "Choose a project and its execution mode.");
    return this.tx(() => {
      const policy = executionPolicy(this.db, project);
      if (policy.revision !== revision) throw new ClaimError("stale", "The execution setting changed. Read it again.");
      const settings = this.deps.settings(project);
      if (settings.team === "off" || settings.mode === "off") throw new ClaimError("team-off", "Turn Team and agent claims on first.");
      if (mode === policy.mode) return policy;
      if (mode === "workstreams" && !this.db.prepare("SELECT 1 FROM sqlite_schema WHERE type='index' AND name='team_runs_one_per_scope'").get())
        throw new ClaimError("unsupported", "The workstream isolation migration is required before enabling independent runs.");
      if (mode === "workstreams" && this.deps.scopeIdentity && !this.deps.scopeIdentity(project))
        throw new ClaimError("scope-unavailable", "The project's folder cannot be verified.");
      if (policy.revision === 0) this.db.prepare("INSERT INTO team_execution(project,mode,revision) VALUES(?,?,1)").run(project, mode);
      else this.db.prepare("UPDATE team_execution SET mode=?,revision=revision+1 WHERE project=?").run(mode, project);
      this.changed = true;
      return executionPolicy(this.db, project);
    });
  }

  /** A stale header must never silently retarget an otherwise valid designation. */
  chooseLeader(run: unknown, designation: unknown, epoch?: unknown) {
    return this.tx(() => {
      const r = this.open(run);
      if (epoch !== undefined || executionMode(this.db, r.project) === "workstreams") requireTarget(this.db, r.project, r.leader_scope, epoch);
      return this.setLeader(r.id, designation);
    });
  }

  /**
   * The owner starts a run: a goal in the owner's words, the one designation that leads it and a turn limit. It needs
   * the project's Team setting and agent claims on, a live designation and the correct execution scope.
   * Everything is read and written in one transaction.
   */
  start(
    project: unknown,
    input: { goal?: unknown; leader?: unknown; turnLimit?: unknown; scope?: unknown; epoch?: unknown },
    /** Started under the project coordinator's authority, inside its act's transaction: the history names the engine. */
    allowed?: Allowed,
  ): TeamRun {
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
      this.canPlan(leader);
      const hidden = hiddenScope(this.db, leader.scope);
      if (hidden !== null)
        throw new ClaimError(
          "run-leader-hidden",
          `That session leads one workstream, "${hidden}", which you hid from agents, so it couldn't plan. Show the workstream to agents, or choose another leader.`,
        );
      const scoped = executionMode(this.db, project) === "workstreams";
      if (scoped) {
        if (!leader.scope || leader.scope !== input.scope) throw new ClaimError("run-leader", "Choose the leader of this workstream.");
        requireTarget(this.db, project, leader.scope, input.epoch);
        if (this.target(project, leader.scope).designation !== leader.id)
          throw new ClaimError("run-leader", "Check the workstream leader and project identity.");
        if (this.db.prepare("SELECT 1 FROM team_runs WHERE project=? AND leader_scope=? AND state<>'ended'").get(project, leader.scope))
          throw new ClaimError("run-open", "This workstream already has an open run.");
      } else if (input.scope !== undefined || input.epoch !== undefined) throw new ClaimError("stale", "The project now uses single-run execution.");
      else if (this.db.prepare("SELECT 1 FROM team_runs WHERE project = ? AND state <> 'ended'").get(project))
        throw new ClaimError("run-open", "This project already has a run that hasn't ended. Stop it before you start another.");
      const id = randomUUID();
      this.db
        .prepare(
          "INSERT INTO team_runs(id, project, leader, leader_scope, goal, state, turn_limit, turns_used, started_at) VALUES (?, ?, ?, ?, ?, 'running', ?, 0, ?)",
        )
        .run(id, project, leader.id, leader.scope, goal, turnLimit as number, at);
      this.event(id, "start", allowed ? "engine" : "owner", { leader: leader.id, turnLimit, ...allowed }, at);
      // (One the coordinator starts is part of its move of turns, which tells it itself.)
      if (!allowed) this.deps.turnsLeft?.(project, [id]);
      return this.must(id);
    });
  }

  /**
   * The owner pauses every run of one project that is running: one decision over the runs the page listed. It is
   * refused as stale when those aren't the project's open runs any more, so a run started meanwhile is never paused
   * unseen. Other projects go on. Each run keeps its own pause in its history.
   */
  pauseProject(project: unknown, listed: unknown): TeamRun[] {
    return this.eachOpen(project, listed, (r, at) => {
      if (r.state !== "running") return;
      this.db.prepare("UPDATE team_runs SET state = 'paused', paused_at = ? WHERE id = ? AND state = 'running'").run(at, r.id);
      this.event(r.id, "pause", "owner", { project: true }, at);
    });
  }

  /** The owner resumes every paused run of one project, the same way. */
  resumeProject(project: unknown, listed: unknown): TeamRun[] {
    return this.eachOpen(project, listed, (r, at) => {
      if (r.state !== "paused") return;
      this.db.prepare("UPDATE team_runs SET state = 'running', paused_at = NULL WHERE id = ? AND state = 'paused'").run(r.id);
      this.event(r.id, "resume", "owner", { project: true }, at);
    });
  }

  private eachOpen(project: unknown, listed: unknown, change: (run: RunRow, at: number) => void): TeamRun[] {
    if (typeof project !== "string" || !project) throw new ClaimError("invalid", "A project is required.");
    if (!Array.isArray(listed) || listed.some((id) => typeof id !== "string") || new Set(listed).size !== listed.length)
      throw new ClaimError("invalid", "Name the runs you were shown.");
    const at = this.clock();
    return this.tx(() => {
      const open = this.db.prepare("SELECT * FROM team_runs WHERE project = ? AND state <> 'ended' ORDER BY id").all(project) as unknown as RunRow[];
      if (open.length !== listed.length || open.some((r) => !listed.includes(r.id)))
        throw new ClaimError("stale", "This project's runs changed since you opened this. Nothing changed. Review them again.");
      for (const r of open) change(r, at);
      return open.map((r) => this.must(r.id));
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

  /**
   * The owner sets a run's turn limit: never below what is already used, so a turn that was allowed stays counted.
   * Only the owner does: it is the one ceiling for the whole run, and no policy lets anybody else move it.
   */
  setLimit(run: unknown, turnLimit: unknown, seen?: unknown): TeamRun {
    const at = this.clock();
    return this.tx(() => {
      const r = this.open(run);
      // Where turns can move between runs, a limit is changed only against what the owner reviewed: the limit it was
      // and the project's turns revision. An edit opened before a move is then never applied after it, where it
      // would raise the project's total unseen. In a project with one run nothing can move, and it is as before.
      if (seen !== undefined || executionMode(this.db, r.project) === "workstreams") {
        const reviewed = turnsSeen(seen);
        if (reviewed.limit !== Number(r.turn_limit) || reviewed.revision !== this.turnsRevision(r.project)) throw new ClaimError("stale", STALE_TURNS);
      }
      const least = Math.max(1, Number(r.turns_used));
      if (!Number.isSafeInteger(turnLimit) || (turnLimit as number) < least || (turnLimit as number) > TURN_LIMIT_MAX)
        throw new ClaimError("invalid", `The turn limit must be a whole number from ${least} to ${TURN_LIMIT_MAX}: ${r.turns_used} turns are used.`);
      if (turnLimit !== Number(r.turn_limit)) {
        this.db.prepare("UPDATE team_runs SET turn_limit = ? WHERE id = ?").run(turnLimit as number, r.id);
        this.event(r.id, "limit", "owner", { from: Number(r.turn_limit), to: turnLimit }, at);
        this.deps.turnsLeft?.(r.project, []);
      }
      return this.must(r.id);
    });
  }

  /**
   * The version of a project's turn limits: storage advances it whenever one of the project's runs begins, ends or
   * has its limit changed (migration 53). 0 before any run.
   */
  turnsRevision(project: string): number {
    return Number(this.db.prepare("SELECT revision FROM team_turn_revisions WHERE project = ?").get(project)?.revision ?? 0);
  }

  /** What a project's runs that haven't ended are allowed together. No other ceiling is stored. */
  turnsAuthorized(project: string): number {
    return Number(this.db.prepare("SELECT coalesce(sum(turn_limit), 0) AS total FROM team_runs WHERE project = ? AND state <> 'ended'").get(project)?.total);
  }

  /**
   * Moves unused turns from one run of a project to another, as one transaction: the giving run is debited first and
   * keeps at least what it used (a reserved turn counts as used, so it never moves), then the receiving run is
   * credited, and the project's total is read again and must be what it was. Both runs are running, in the same
   * project, and the revision is the one the caller read. The owner's own move, or with `allowed` the coordinator's
   * inside its act's transaction. With `begin`, the receiving run doesn't exist yet: it is started with exactly the
   * amount, in the same transaction, so a run is never funded by default.
   */
  moveTurns(
    input: { project?: unknown; from?: unknown; to?: unknown; amount?: unknown; revision?: unknown },
    allowed?: Allowed,
    begin?: (turnLimit: number) => TeamRun,
  ): { from: TeamRun; to: TeamRun; revision: number } {
    const at = this.clock();
    const { project, amount, revision } = input ?? {};
    if (typeof project !== "string" || !project) throw new ClaimError("invalid", "A project is required.");
    if (!Number.isSafeInteger(amount) || (amount as number) < 1 || (amount as number) > TURN_LIMIT_MAX)
      throw new ClaimError("invalid", `Name a whole number of turns to move, from 1 to ${TURN_LIMIT_MAX}.`);
    const moved = amount as number;
    return this.tx(() => {
      if (revision !== this.turnsRevision(project)) throw new ClaimError("stale", STALE_TURNS);
      const before = this.turnsAuthorized(project);
      const from = this.open(input.from);
      if (from.project !== project) throw new ClaimError("invalid", "Both runs are runs of this project.");
      if (from.state !== "running") throw new ClaimError("run-paused", "The run that gives turns is paused. Resume it first, or choose another.");
      const keeps = Math.max(1, Number(from.turns_used));
      if (Number(from.turn_limit) - moved < keeps)
        throw new ClaimError(
          "turns-unavailable",
          `That run has ${Math.max(0, Number(from.turn_limit) - keeps)} turns it could give: ${from.turns_used} of its ${from.turn_limit} are used, and a run keeps at least one.`,
        );
      const by = allowed ? "engine" : "owner";
      this.db.prepare("UPDATE team_runs SET turn_limit = turn_limit - ? WHERE id = ?").run(moved, from.id);
      let to: RunRow;
      if (begin) to = this.known(begin(moved).id);
      else {
        to = this.open(input.to);
        if (to.project !== project || to.id === from.id) throw new ClaimError("invalid", "Both runs are runs of this project, and not the same run.");
        if (to.state !== "running") throw new ClaimError("run-paused", "The run that receives turns is paused. Resume it first.");
        if (Number(to.turn_limit) + moved > TURN_LIMIT_MAX)
          throw new ClaimError(
            "turns-unavailable",
            `A run's limit is at most ${TURN_LIMIT_MAX} turns. That run could take ${TURN_LIMIT_MAX - Number(to.turn_limit)} more.`,
          );
        this.db.prepare("UPDATE team_runs SET turn_limit = turn_limit + ? WHERE id = ?").run(moved, to.id);
      }
      if (this.turnsAuthorized(project) !== before) throw new Error("A move of turns changed the project's total.");
      this.event(
        from.id,
        "turns-moved",
        by,
        { to: to.id, turns: moved, from: Number(from.turn_limit), limit: Number(from.turn_limit) - moved, ...allowed },
        at,
      );
      this.event(to.id, "turns-received", by, { from: from.id, turns: moved, limit: Number(this.known(to.id).turn_limit), ...allowed }, at);
      // What the coordinator's own move leaves these two with is no news to it.
      this.deps.turnsLeft?.(project, allowed ? [from.id, to.id] : []);
      return { from: this.must(from.id), to: this.must(to.id), revision: this.turnsRevision(project) };
    });
  }

  /**
   * The owner names the designation that leads a run: live, in the run's project and of the scope the run was started
   * under. With `allowed`, it is named under the owner's autonomy policy (a leader's failover).
   */
  setLeader(run: unknown, designation: unknown, allowed?: Allowed): TeamRun {
    const at = this.clock();
    return this.tx(() => {
      const r = this.open(run);
      const leader = this.leading(designation, r.project);
      if (executionMode(this.db, r.project) === "workstreams") {
        assertParticipant(this.db, r.id, leader.session);
        if (this.deps.scopeIdentity && this.deps.scopeIdentity(r.project) !== leader.scope_identity)
          throw new ClaimError("scope-unavailable", "Check project identity.");
      }
      if (leader.scope !== r.leader_scope) throw new ClaimError("run-leader", "Choose a leader of the same part of the project this run was started for.");
      // A plan the owner hasn't approved goes with the leader who proposed it, so the new one has to write its own.
      if (leader.id !== r.leader && !this.planApproved(r.id)) this.canPlan(leader);
      const hidden = leader.id !== r.leader ? hiddenScope(this.db, leader.scope) : null;
      if (hidden !== null)
        throw new ClaimError(
          "run-leader-hidden",
          `This run is for one workstream, "${hidden}", which you hid from agents, so its leader couldn't plan. Show the workstream to agents, or stop this run and start one with another leader.`,
        );
      if (leader.id !== r.leader) {
        // The plan the leader before this one proposed, and the owner hasn't decided, no longer stands (migration 42
        // holds the same rule in storage). Said here first, so it is recorded at this decision's own time.
        this.db
          .prepare(
            `UPDATE team_plans SET state = 'stale', reason = 'leader-changed', decided_at = ?
              WHERE run = ? AND state = 'proposed' AND author = 'session' AND author_designation IS NOT ?`,
          )
          .run(at, r.id, leader.id);
        this.db.prepare("UPDATE team_runs SET leader = ? WHERE id = ?").run(leader.id, r.id);
        this.event(r.id, "set-leader", allowed ? "engine" : "owner", { from: r.leader, to: leader.id, ...allowed }, at);
        this.deps.acted?.(r.id);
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
   * The owner approves one of a run's tasks as it now stands, naming the revision they read: the run records that
   * revision, so the Team rules apply to the task again after an edit. An edit made since the owner read it is not
   * approved unseen: a revision that isn't the task's current one is refused. So is a task that is no longer in the
   * run's own project. It clears no mark that the task needs the owner. A run whose every task is then done ends.
   */
  approveTask(task: unknown, revision: unknown, allowed?: Allowed): TeamRunTask {
    const at = this.clock();
    return this.tx(() => {
      const row = typeof task === "string" ? (this.db.prepare("SELECT * FROM team_run_tasks WHERE task = ?").get(task) as RunTaskRow | undefined) : undefined;
      if (!row) throw new ClaimError("unknown", "That task isn't part of a run.");
      const run = this.open(row.run);
      if (typeof revision !== "number" || !Number.isSafeInteger(revision) || revision < 1)
        throw new ClaimError("invalid", "Name the revision of the task you reviewed.");
      const current = this.db.prepare("SELECT revision, json_extract(body, '$.project') AS project FROM work_tasks WHERE id = ?").get(row.task) as
        | { revision: number; project: string | null }
        | undefined;
      if (!current) throw new ClaimError("unknown", "There's no such task.");
      if (current.project !== run.project)
        throw new ClaimError("task-moved", "That task is no longer in the run's project, so it isn't one of the run's tasks.");
      if (Number(current.revision) !== revision)
        throw new ClaimError("stale-revision", `The task changed since you opened it (revision ${Number(current.revision)}). Read it again, then approve it.`);
      if (revision !== Number(row.revision)) {
        this.db.prepare("UPDATE team_run_tasks SET revision = ? WHERE task = ?").run(revision, row.task);
        this.event(row.run, "approve-task", allowed ? "engine" : "owner", { task: row.task, from: Number(row.revision), to: revision, ...allowed }, at);
        this.endIfComplete(row.run, at);
        this.deps.approved?.(row.task);
        this.deps.acted?.(row.run);
      }
      return taskOf(this.db.prepare("SELECT * FROM team_run_tasks WHERE task = ?").get(row.task) as unknown as RunTaskRow);
    });
  }

  /**
   * The owner names another session to review one of a run's tasks, or none. Changing or clearing the name starts
   * the task's review over: the change writes a working-state event about the task, and the run's task records that
   * event's number as its review cutoff in the same transaction. The cutoff is a place in the ledger's ordered
   * sequence of events, never a time, and only moves forward. Naming the session it already names changes nothing. It ends no review and touches
   * no verdict itself: `reviewerChanged` runs what follows inside this transaction. Joins a caller's transaction.
   */
  setReviewer(task: unknown, reviewer: unknown, allowed?: Allowed): TeamRunTask {
    const at = this.clock();
    return this.tx(() => {
      const { row, to, revision } = this.naming(task, reviewer);
      if (to && to === row.agent && (allowed || this.parallelTask(row.run))) throw new ClaimError("independent-review", "Choose an independent reviewer.");
      if (to !== row.reviewer) {
        const written = this.db
          .prepare("INSERT INTO work_events(at, action, outcome, actor, task, revision) VALUES (?, 'set-reviewer', ?, ?, ?, ?)")
          .run(at, to === null ? "cleared" : "named", JSON.stringify(allowed ? AUTONOMY : { kind: "owner" }), row.task, revision);
        const cutoff = Number(written.lastInsertRowid);
        this.audit.record(allowed ? AUTONOMY_PRINCIPAL : { kind: "user" }, "work-set-reviewer", row.task, to === null ? "cleared" : "named", null, at);
        this.db.prepare("UPDATE team_run_tasks SET reviewer = ?, review_cutoff = ? WHERE task = ?").run(to, cutoff, row.task);
        this.event(row.run, "set-reviewer", allowed ? "engine" : "owner", { task: row.task, from: row.reviewer, to, cutoff, ...allowed }, at);
        this.deps.reviewerChanged?.({ run: row.run, task: row.task, from: row.reviewer, to, cutoff, ...(allowed && { delegated: true }) });
      }
      return taskOf(this.db.prepare("SELECT * FROM team_run_tasks WHERE task = ?").get(row.task) as unknown as RunTaskRow);
    });
  }

  /**
   * The owner names another session to do one of a run's tasks, or none: with none the task is released, reserved
   * for nobody. It ends no claim or offer itself: `agentChanged` runs what follows inside this transaction.
   */
  setAgent(task: unknown, agent: unknown, release?: { grant: string; designation: string } | Allowed): TeamRunTask {
    const at = this.clock();
    return this.tx(() => {
      const { row, to } = this.naming(task, agent);
      if (to && to === row.reviewer && this.parallelTask(row.run)) throw new ClaimError("independent-review", "Choose a different worker or reviewer.");
      if (to !== row.agent) {
        this.db.prepare("UPDATE team_run_tasks SET agent = ? WHERE task = ?").run(to, row.task);
        this.event(row.run, "set-agent", release ? "engine" : "owner", { task: row.task, from: row.agent, to, ...release }, at);
        this.deps.agentChanged?.({ run: row.run, task: row.task, from: row.agent, to, ...(release && { delegated: true }) });
      }
      return taskOf(this.db.prepare("SELECT * FROM team_run_tasks WHERE task = ?").get(row.task) as unknown as RunTaskRow);
    });
  }

  /**
   * The owner brings a task that exists already into a run whose plan they approved (docs/team-adoption.md). Nothing
   * of the task is made again or changed: it keeps its id, its history, its revision, its place and its claim. The
   * run records it after its plan's tasks, at the revision it has now, which is the one the owner is approving.
   *
   * - A task belongs to one run in its life: one that is or was a run's task is refused.
   * - It must be open, in the run's project and in the part of it the run is for. The owner's own delegation moves a
   *   task there first; this act moves nothing.
   * - Whoever holds it goes on holding it, and is the session the run names for it. Another name is refused while the
   *   claim stands: ending a claim is the holder's or the owner's own act.
   * - Review starts over at the adoption: a verdict given before it isn't the run's, so none completes the task here.
   *   A review somebody else had taken up ends, as when the owner names another reviewer.
   * - The owner adopts what they read: `shown` names the task's revision and the claim on it (null for none) as the
   *   page showed them. What changed since is refused, after claims, requests and offers that are due were settled.
   * - Nothing else may be open on it: an offer or a request to hold it is answered first.
   *
   * `by`: the run's leader adopts it under the run's policy (src/team-adoption.ts, which decides whether it may). The
   * same act with the same checks, recorded as the engine's with the revision that allowed it and who asked, never as
   * the owner's: so its completion stays the owner's to confirm (TeamWork.planLeaves reads the owner's adoption only).
   */
  adoptTask(
    run: unknown,
    task: unknown,
    shown: { revision?: unknown; claim?: unknown },
    as: { key?: unknown; agent?: unknown; reviewer?: unknown } = {},
    by?: AdoptedBy,
  ): TeamRunTask {
    const at = this.clock();
    return this.tx(() => {
      const r = this.open(run);
      if (!this.db.prepare("SELECT 1 FROM team_plans WHERE run = ? AND state = 'approved'").get(r.id))
        throw new ClaimError("no-plan", "Approve the run's plan first. A task is adopted beside the plan's own.");
      if (typeof shown.revision !== "number" || !Number.isSafeInteger(shown.revision) || shown.revision < 1)
        throw new ClaimError("invalid", "Name the revision of the task you read.");
      if (shown.claim !== null && typeof shown.claim !== "string")
        throw new ClaimError("invalid", "Name the claim on the task as you read it, or null for none.");
      // What is due is settled first, so a claim that has lapsed isn't adopted as one that stands.
      this.deps.settle?.();
      const found =
        typeof task === "string"
          ? (this.db
              .prepare(
                `SELECT t.revision, json_extract(t.body, '$.project') AS project, json_extract(t.body, '$.status') AS status,
                        coalesce(s.scope, '') AS scope, coalesce(s.suspended, 0) AS suspended
                   FROM work_tasks t LEFT JOIN work_task_scopes s ON s.task = t.id WHERE t.id = ?`,
              )
              .get(task) as { revision: number; project: string | null; status: string; scope: string; suspended: number } | undefined)
          : undefined;
      if (!found || typeof task !== "string") throw new ClaimError("unknown", "There's no such task.");
      if (found.project !== r.project) throw new ClaimError("task-moved", "That task isn't in the run's project.");
      if (found.status !== "open") throw new ClaimError("invalid", "That task isn't open. Only open work is adopted.");
      if (this.db.prepare("SELECT 1 FROM team_run_tasks WHERE task = ?").get(task))
        throw new ClaimError("in-run", "That task is or was a run's task. A task belongs to one run.");
      if (Number(found.revision) !== shown.revision)
        throw new ClaimError("stale-revision", `The task changed since you read it (revision ${Number(found.revision)}). Read it again, then adopt it.`);
      if (found.scope !== r.leader_scope || Number(found.suspended))
        throw new ClaimError(
          "scope",
          r.leader_scope
            ? "That task isn't delegated to the run's workstream. Delegate it there first, then adopt it."
            : "That task is delegated to a workstream. This run is for the whole project.",
        );
      const session = (value: unknown, what: string): string | null => {
        if (value === undefined || value === null) return null;
        if (typeof value !== "string" || !SESSION_NAME.test(value)) throw new ClaimError("invalid", `Name ${what} as <agent>:<session id>, or none.`);
        assertParticipant(this.db, r.id, value);
        return value;
      };
      const held = this.db.prepare("SELECT id, session FROM work_claims WHERE task = ? AND state = 'active'").get(task) as
        | { id: string; session: string }
        | undefined;
      if ((held?.id ?? null) !== shown.claim)
        throw new ClaimError("stale", held ? "Who holds the task changed since you read it. Read it again." : "Nobody holds the task any more. Read it again.");
      // An offer of the task, or a request to hold it, was made under the rules from before the run: it is answered
      // by its own path first, so that nothing reserved for one session meets the run's name for another.
      if (
        this.db.prepare("SELECT 1 FROM work_offers WHERE task = ? AND state IN ('held', 'pending')").get(task) ||
        this.db.prepare("SELECT 1 FROM work_claim_requests WHERE task = ? AND state = 'pending'").get(task)
      )
        throw new ClaimError("busy", "An offer of that task or a request to hold it is still open. Answer it first, then adopt the task.");
      const named = session(as.agent, "who does it");
      if (held && named && named !== held.session)
        throw new ClaimError("busy", "Another session holds that task. It is adopted with its holder, or after the claim ends.");
      const agent = named ?? (held ? session(held.session, "who does it") : null);
      const reviewer = session(as.reviewer, "who reviews it");
      if (agent && agent === reviewer) throw new ClaimError("independent-review", "Choose an independent reviewer.");
      const taken = (key: string) => !!this.db.prepare("SELECT 1 FROM team_run_tasks WHERE run = ? AND key = ?").get(r.id, key);
      let key: string;
      if (as.key === undefined || as.key === null) {
        let n = 1;
        while (taken(`adopted-${n}`)) n++;
        key = `adopted-${n}`;
      } else {
        if (typeof as.key !== "string" || as.key.length > ADOPTED_KEY_LIMIT || !ADOPTED_KEY.test(as.key))
          throw new ClaimError("invalid", `A key is lower-case letters, digits, dots, dashes and underscores, at most ${ADOPTED_KEY_LIMIT}.`);
        if (taken(as.key)) throw new ClaimError("invalid", `The run has a task with the key ${as.key} already.`);
        key = as.key;
      }
      const revision = Number(found.revision);
      const written = this.db
        .prepare("INSERT INTO work_events(at, action, outcome, actor, task, revision, claim) VALUES (?, 'adopt-task', 'adopted', ?, ?, ?, ?)")
        .run(at, JSON.stringify(by ? AUTONOMY : { kind: "owner" }), task, revision, held?.id ?? null);
      const cutoff = Number(written.lastInsertRowid);
      this.recordTask(r.id, { task, key, revision, agent, reviewer });
      this.db.prepare("UPDATE team_run_tasks SET review_cutoff = ? WHERE task = ?").run(cutoff, task);
      this.event(r.id, "adopt-task", by ? "engine" : "owner", { task, key, revision, agent, reviewer, claim: held?.id ?? null, cutoff, ...by }, at);
      // As when the owner names a reviewer: a review of the task another session had taken up ends here.
      this.deps.reviewerChanged?.({ run: r.id, task, from: null, to: reviewer, cutoff, ...(by && { delegated: true }) });
      this.deps.acted?.(r.id);
      // Those two settle what is due once more, each at its own later reading of the clock. A claim that ran out
      // between the first settlement and theirs is no longer the one the owner adopted the task with: then nothing
      // was adopted, and the run offers nothing on a claim that lapsed inside this very act.
      const still = this.db.prepare("SELECT id FROM work_claims WHERE task = ? AND state = 'active'").get(task) as { id: string } | undefined;
      if ((still?.id ?? null) !== (held?.id ?? null))
        throw new ClaimError("stale", "The claim on the task ended while it was being adopted. Nothing changed. Read it again.");
      return taskOf(this.db.prepare("SELECT * FROM team_run_tasks WHERE task = ?").get(task) as unknown as RunTaskRow);
    });
  }

  /**
   * A task the run's leader asked to adopt and the engine left where it was, for the owner (src/team-adoption.ts):
   * one line of the run's history, written in that request's transaction. It changes nothing about the task.
   */
  recordLeft(run: string, detail: AdoptedBy & { task: string; revision: number; claim: string | null; reasons: readonly string[] }, at: number): void {
    if (!this.db.isTransaction) throw new Error("recordLeft is called inside the request's transaction.");
    this.event(run, "adopt-left", "engine", { ...detail }, at);
  }

  /** A run's task the owner may rename a session for (its run not ended, still in the run's project), and the name. */
  private parallelTask(run: string) {
    return !!this.db.prepare("SELECT 1 FROM team_runs WHERE id=? AND project IN (SELECT project FROM team_parallel)").get(run);
  }

  private naming(task: unknown, session: unknown): { row: RunTaskRow; to: string | null; revision: number } {
    const row = typeof task === "string" ? (this.db.prepare("SELECT * FROM team_run_tasks WHERE task = ?").get(task) as RunTaskRow | undefined) : undefined;
    if (!row) throw new ClaimError("unknown", "That task isn't part of a run.");
    const run = this.open(row.run);
    if (session !== null && (typeof session !== "string" || !SESSION_NAME.test(session)))
      throw new ClaimError("invalid", "Name a session as <agent>:<session id>, or none.");
    const placed = this.db.prepare("SELECT revision, json_extract(body, '$.project') AS project FROM work_tasks WHERE id = ?").get(row.task) as
      | { revision: number; project: string | null }
      | undefined;
    if (placed?.project !== run.project) throw new ClaimError("task-moved", "That task is no longer in the run's project, so it isn't one of the run's tasks.");
    if (session) assertParticipant(this.db, row.run, session);
    return { row, to: session, revision: Number(placed.revision) };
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
  replacing(designations: readonly string[]): (by: string, at: number, allowed?: Allowed) => void {
    const led = designations.flatMap(
      (d) => this.db.prepare("SELECT id, leader FROM team_runs WHERE leader = ? AND state <> 'ended'").all(d) as Array<{ id: string; leader: string }>,
    );
    return (by, at, allowed) => {
      const next = leaderOf(this.db, by);
      for (const run of led) {
        const r = this.db.prepare("SELECT * FROM team_runs WHERE id = ?").get(run.id) as unknown as RunRow;
        if (!next || !leads(next) || r.state === "ended" || r.leader !== null || next.project !== r.project || next.scope !== r.leader_scope) continue;
        // One that could never give the run its plan isn't given the run: the owner is asked who leads it.
        if (!this.planApproved(r.id) && this.planless(next.session)) continue;
        this.db.prepare("UPDATE team_runs SET leader = ? WHERE id = ?").run(next.id, r.id);
        this.event(r.id, "set-leader", allowed ? "engine" : "owner", { from: run.leader, to: next.id, replaced: true, ...allowed }, at);
      }
    };
  }

  // ---- for the milestones that follow ----

  /**
   * Records one task of a run, at the revision the owner approved (milestone 4's approval, in its own transaction).
   * Call it for the plan's tasks in the plan's order: each takes the next place, and `tasks` answers in that order.
   */
  recordTask(
    run: string,
    task: { task: string; key: string; revision: number; agent?: string | null; reviewer?: string | null; needsOwner?: NeedsOwnerReason[] },
  ): void {
    this.db
      .prepare(
        `INSERT INTO team_run_tasks(task, run, key, position, revision, agent, reviewer, needs_owner, created_at)
         VALUES (?, ?, ?, (SELECT COUNT(*) FROM team_run_tasks WHERE run = ?), ?, ?, ?, ?, ?)`,
      )
      .run(task.task, run, task.key, run, task.revision, task.agent ?? null, task.reviewer ?? null, JSON.stringify(task.needsOwner ?? []), this.clock());
  }

  /** Adds the owner's decision on a run's plan to the run's history, inside that decision's transaction (src/team-plans.ts). */
  recordOwnerAct(run: string, action: "plan-approve" | "plan-edit" | "plan-decline", detail: Record<string, unknown>, at: number, allowed?: Allowed): void {
    if (!this.db.isTransaction) throw new Error("recordOwnerAct is called inside the decision's transaction.");
    // A plan approved under the project coordinator's authority is the engine's act in the run's history, never the owner's.
    this.event(run, action, allowed ? "engine" : "owner", { ...detail, ...allowed }, at);
  }

  /**
   * A run's tasks as recorded, in the plan's order: every one, whether or not the Team rules apply to it now. Before
   * deciding anything about one of them, ask `runTaskOf` (a restriction) or `approvedRunTaskOf` (an automatic action).
   */
  tasks(run: string): TeamRunTask[] {
    return (this.db.prepare("SELECT * FROM team_run_tasks WHERE run = ? ORDER BY position").all(run) as unknown as RunTaskRow[]).map(taskOf);
  }

  /**
   * For the transaction that completes one of a run's tasks (milestone 5), after its write. Completing a task inside
   * the run is not an edit that takes it out of the Team rules: the run records the revision the completion
   * produced, and ends as completed when that was its last task. `from` is the task's revision before the write.
   * Null, and nothing changes, unless `from` is the revision the owner approved and the task is now done: ending the
   * run is something the engine does by itself, so `approvedRunTaskOf`'s conditions hold here too.
   */
  taskCompleted(task: string, from: number, at = this.clock()): { run: string; ended: boolean } | null {
    if (!this.db.isTransaction) throw new Error("taskCompleted belongs inside the transaction that completes the task.");
    const row = this.db
      .prepare(
        `SELECT rt.run, t.revision FROM team_run_tasks rt
           JOIN team_runs r ON r.id = rt.run AND r.state <> 'ended'
           JOIN work_tasks t ON t.id = rt.task AND json_extract(t.body, '$.project') IS r.project AND json_extract(t.body, '$.status') IS 'done'
           JOIN work_project_settings s ON s.project = r.project AND s.team <> 'off' AND s.mode <> 'off'
         WHERE rt.task = ? AND rt.revision = ?`,
      )
      .get(task, from) as { run: string; revision: number } | undefined;
    if (!row) return null;
    this.db.prepare("UPDATE team_run_tasks SET revision = ? WHERE task = ?").run(Number(row.revision), task);
    return { run: row.run, ended: this.endIfComplete(row.run, at) };
  }

  /** runTaskOf, with this ledger: for a restriction. */
  runTaskOf(task: string): RunTask | null {
    return runTaskOf(this.db, task);
  }

  /** approvedRunTaskOf, with this ledger: for what the engine does by itself. */
  approvedRunTaskOf(task: string): RunTask | null {
    return approvedRunTaskOf(this.db, task);
  }

  /**
   * Ends a run as completed when it has tasks and every one is done as one of the run's tasks: still in the run's
   * own project, at the revision the run records. A task done some other way (the owner's own edit, or after it
   * left the project) doesn't complete the run until the owner approves it as it stands, or stops the run. It reads
   * the tasks as they stand in the caller's transaction. Returns whether it ended the run.
   */
  endIfComplete(run: string, at = this.clock()): boolean {
    return this.tx(() => {
      const r = this.db.prepare("SELECT * FROM team_runs WHERE id = ?").get(run) as RunRow | undefined;
      if (!r || r.state === "ended") return false;
      const counts = this.db
        .prepare(
          `SELECT COUNT(*) AS n,
                  SUM(CASE WHEN json_extract(t.body, '$.status') IS 'done' AND t.revision IS rt.revision
                            AND json_extract(t.body, '$.project') IS ? THEN 1 ELSE 0 END) AS done
             FROM team_run_tasks rt LEFT JOIN work_tasks t ON t.id = rt.task WHERE rt.run = ?`,
        )
        .get(r.project, run) as { n: number; done: number | null };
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
    if (executionMode(this.db, project) === "workstreams") return null;
    const r = this.db.prepare("SELECT * FROM team_runs WHERE project = ? AND state <> 'ended'").get(project) as RunRow | undefined;
    return r ? runOf(this.db, r) : null;
  }

  /**
   * The session the owner's messages to a project's team go to at this moment, and the open run they are written in
   * (`run` null: outside a run). `session` null: nobody leads now. Null: Team is off in the project.
   *
   * The rule is the one the Team room shows its leader by (composeTeam in web/src/team-compose.ts), so that what the
   * room shows and what the reply route accepts can't be two answers: while a run is open, the session of the
   * designation that leads it, live and a leader's of any kind (`leaderOf`), a workstream's included; with no open
   * run, the session of the project's own leader, the oldest live designation for the whole project that grants
   * offering or proposing, in the order the board lists them.
   *
   * It is not `WorkClaims.leadsProject`, and isn't meant to be. That one answers for a session that calls a tool:
   * whether one of its own designations for the whole project lets it oversee at that call's trust, whatever run is
   * open. This one has no caller and no trust to ask about: the owner writes to a session, not as one. They differ in
   * three places. During a run that a workstream's leader leads, the owner's messages go to that leader, which doesn't
   * lead the project; the project's leader does, and isn't written to. A leader appointed before Team (it offers, and
   * neither proposes nor oversees) is who the room writes to outside a run, and leads nothing by `leadsProject`. And a
   * leader whose calls aren't identified well enough to oversee just now is still where the owner's words go.
   */
  messagesTo(project: string): { run: string | null; session: string | null } | null {
    const now = this.leaderNow(project);
    return now && { run: now.run, session: now.session };
  }

  /**
   * The same, with the designation that session is written to under. A designation is never used again: a session
   * that was replaced and then appointed again, in the same run or outside one, has another, so a message written to
   * it before is not for it as it leads now.
   */
  leaderNow(project: string): { run: string | null; session: string | null; designation: string | null } | null {
    if (this.deps.settings(project).team === "off" || executionMode(this.db, project) === "workstreams") return null;
    const run = this.openRun(project);
    if (run) return { run: run.id, session: run.leaderSession, designation: run.leaderSession === null ? null : run.leader };
    const live = this.db
      .prepare("SELECT * FROM work_designations WHERE project = ? AND scope = '' AND state = 'live' ORDER BY created_at, id")
      .all(project) as unknown as DesignationRow[];
    const leader = live.find((d) => grants(d, "offer") || leads(d));
    return { run: null, session: leader?.session ?? null, designation: leader?.id ?? null };
  }

  /** Runs, newest first: one project's, or every project's. Which began last is told by their history, never by a time: a clock can be set back. */
  list(project?: string | null, limit = 50): TeamRun[] {
    const [where, of] = project ? ["project = ?", [project]] : ["1", []];
    const began = (run: string) => `(SELECT min(e.seq) FROM team_run_events e WHERE e.run = ${run}.id)`;
    const rows = this.db
      .prepare(
        `SELECT * FROM team_runs r WHERE ${where} AND (state <> 'ended'
           OR id IN (SELECT id FROM team_runs l WHERE ${where} ORDER BY ${began("l")} DESC, started_at DESC, id LIMIT ?)
           OR EXISTS (SELECT 1 FROM team_run_tasks t WHERE t.run = r.id AND (
             EXISTS (SELECT 1 FROM json_each(t.needs_owner) WHERE value IN ('late-change', 'disagreement'))
             OR EXISTS (SELECT 1 FROM work_claims c WHERE c.task = t.task AND c.state = 'active')
             OR EXISTS (SELECT 1 FROM work_claim_requests q WHERE q.task = t.task AND q.state = 'pending')
             OR EXISTS (SELECT 1 FROM work_offers o WHERE o.task = t.task AND o.state = 'held'))))
         ORDER BY ${began("r")} DESC, started_at DESC, id`,
      )
      .all(...of, ...of, limit) as unknown as RunRow[];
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
    const d = this.db.prepare("SELECT * FROM work_designations WHERE id = ? AND state = 'live'").get(r.leader) as DesignationRow | undefined;
    return d ? TEAM_LEADING_ACTIONS.filter((action) => !grants(d, action)) : [];
  }

  /**
   * Whose words a run's goal is, from its own start record: a run the engine started was started under the project
   * coordinator's authority, with the coordinator's words. A run without a start record is the owner's, as every run
   * was before a coordinator could start one.
   */
  goalBy(run: string): GoalBy {
    const began = this.db.prepare("SELECT actor FROM team_run_events WHERE run = ? AND action = 'start' ORDER BY seq LIMIT 1").get(run) as
      | { actor: string }
      | undefined;
    return began?.actor === "engine" ? "delegated" : "owner";
  }

  /** What the owner's page reads of a run beside its present state (TeamRunRecord). Readings of what is stored, for a run that exists. */
  record(run: string): TeamRunRecord {
    const r = this.known(run);
    const sessions = r.state === "ended" ? [] : this.sessionsOf(r);
    const everyone = this.everyoneIn(r);
    return {
      leaderScope: r.leader_scope || null,
      goalBy: this.goalBy(r.id),
      leaders: this.leaders(r),
      turns: sessions.flatMap((session) => {
        const turn = lastTurn(this.db, session);
        return turn && (turn.endedAt === null || turn.endedAt >= Number(r.started_at)) ? [turn] : [];
      }),
      unfinished: unfinishedTurns(this.db, everyone, Number(r.started_at), Number(r.ended_at ?? this.clock()), UNFINISHED_SHOWN),
      sessions: { now: sessions, earlier: everyone.filter((s) => !sessions.includes(s)) },
    };
  }

  /**
   * Who led a run and when. The run's history says when each began; it ended with the next one, with the designation
   * itself (storage leaves the run without a leader then, and writes no history of it), or with the run.
   */
  private leaders(r: RunRow): TeamRunLeader[] {
    const began = this.db
      .prepare(
        `SELECT coalesce(json_extract(e.detail, '$.to'), json_extract(e.detail, '$.leader')) AS designation, e.at, d.session, d.ended_at
           FROM team_run_events e
           LEFT JOIN work_designations d ON d.id = coalesce(json_extract(e.detail, '$.to'), json_extract(e.detail, '$.leader'))
          WHERE e.run = ? AND e.action IN ('start', 'set-leader') ORDER BY e.seq`,
      )
      .all(r.id) as Array<{ designation: string; at: number; session: string | null; ended_at: number | null }>;
    return began.map((b, i) => {
      const ends = [began[i + 1]?.at, b.ended_at, r.ended_at].filter((at) => at !== null && at !== undefined).map(Number);
      return { designation: b.designation, session: b.session, from: Number(b.at), until: ends.length ? Math.min(...ends) : null };
    });
  }

  /**
   * The sessions in a run now: its leader, those named to do and to review its tasks, and those that hold one, are
   * offered one or are reviewing one. A task in another project is none of its tasks there.
   */
  private sessionsOf(r: RunRow): string[] {
    const rows = this.db
      .prepare(
        `WITH tasks AS (SELECT t.task, t.agent, t.reviewer FROM team_run_tasks t JOIN work_tasks w ON w.id = t.task
                         WHERE t.run = :run AND json_extract(w.body, '$.project') = :project)
         SELECT session FROM work_designations WHERE id = :leader
         UNION SELECT agent FROM tasks UNION SELECT reviewer FROM tasks
         UNION SELECT c.session FROM work_claims c JOIN tasks t ON t.task = c.task WHERE c.state = 'active'
         UNION SELECT o.session FROM work_offers o JOIN tasks t ON t.task = o.task WHERE o.state = 'pending'
         UNION SELECT v.session FROM work_reviews v JOIN tasks t ON t.task = v.task WHERE v.state = 'active'`,
      )
      .all({ leader: r.leader, run: r.id, project: r.project }) as Array<{ session: string | null }>;
    return rows.flatMap((x) => x.session ?? []);
  }

  /**
   * Every session that was in a run at any time: whoever led it, was named to do or to review one of its tasks, was
   * offered one, held one or took its review. The owner may have replaced it since. What came of its tasks once it had
   * ended isn't the run's, since they are ordinary tasks then, nor what was done with one in another project.
   */
  private everyoneIn(r: RunRow): string[] {
    const rows = this.db
      .prepare(
        `WITH tasks AS (SELECT task, agent, reviewer FROM team_run_tasks WHERE run = :run),
              named AS (SELECT action, detail FROM team_run_events WHERE run = :run)
         SELECT d.session FROM named n JOIN work_designations d ON d.id = coalesce(json_extract(n.detail, '$.to'), json_extract(n.detail, '$.leader'))
          WHERE n.action IN ('start', 'set-leader')
         UNION SELECT json_extract(detail, '$.from') FROM named WHERE action IN ('set-agent', 'set-reviewer')
         UNION SELECT agent FROM tasks UNION SELECT reviewer FROM tasks
         UNION SELECT session FROM work_offers WHERE task IN (SELECT task FROM tasks) AND project = :project AND created_at < :ended AND coalesce(ended_at, :ended) >= :started
         UNION SELECT session FROM work_claims WHERE task IN (SELECT task FROM tasks) AND project = :project AND acquired_at < :ended AND coalesce(ended_at, :ended) >= :started
         UNION SELECT session FROM work_reviews WHERE task IN (SELECT task FROM tasks) AND project = :project AND taken_at < :ended AND coalesce(ended_at, verdict_at, :ended) >= :started`,
      )
      .all({ run: r.id, project: r.project, started: Number(r.started_at), ended: Number(r.ended_at ?? Number.MAX_SAFE_INTEGER) }) as Array<{
      session: string | null;
    }>;
    return rows.flatMap((x) => x.session ?? []);
  }

  /** Whether the owner approved a plan of this run: from then on it needs no other, whoever leads it. */
  private planApproved(run: string): boolean {
    return !!this.db.prepare("SELECT 1 FROM team_plans WHERE run = ? AND state = 'approved'").get(run);
  }

  /** Whether a session's client isn't given the tool that proposes a plan, so no plan ever comes from it. */
  private planless(session: string): boolean {
    return !!this.deps.offered && !this.deps.offered(session.split(":")[0], PLAN_TOOL);
  }

  /** Refuses a leader that a run without an approved plan would wait for in vain, before it leads one. */
  private canPlan(leader: DesignationRow) {
    if (this.planless(leader.session))
      throw new ClaimError(
        "run-leader-tool",
        "That session's client isn't given the tool that proposes a plan, so a run it leads would never have one. Choose another leader.",
      );
  }

  /** The agents whose sessions can't lead a run that needs a plan, by id: their client isn't given the tool that proposes one. */
  planlessAgents(): string[] {
    return (this.deps.agents?.() ?? []).filter((agent) => this.planless(agent));
  }

  /**
   * Why no plan can be asked of a run's leader, for the owner's page, or null: the run is led for one workstream and
   * the owner hid that workstream from agents since, its leader was appointed before Team and can't propose
   * (mayPlan), or a plan is needed and propose_plan would refuse it (planRefused): its leader's client isn't given
   * the tool any more, or the part it leads can't be verified. Whatever keeps the engine from asking is said here, so
   * no run waits for a plan nobody is asked for. Null once a plan is approved, since the run needs no other, and for
   * a run that has ended or that nobody leads, which the run itself says.
   */
  planBlocked(run: string): { code: "workstream-hidden" | "run-leader-role" | "run-leader-tool" | "run-leader-refused"; message: string } | null {
    const r = this.db.prepare("SELECT * FROM team_runs WHERE id = ?").get(run) as RunRow | undefined;
    if (!r || r.state === "ended" || this.planApproved(run)) return null;
    const hidden = hiddenScope(this.db, r.leader_scope);
    if (hidden === null) {
      if (!r.leader) return null;
      if (!mayPlan(this.db, r.leader))
        return {
          code: "run-leader-role",
          message:
            "This run needs a Team leader. The session that leads it was appointed as leader before Team, so it can't propose a plan. Appoint it again as Team leader, and it goes on leading this run.",
        };
      const refused = this.deps.planRefused?.(run) ?? null;
      if (refused === null) return null;
      if (refused === "no-tool")
        return {
          code: "run-leader-tool",
          message: "This run needs a plan, and its leader's client isn't given the tool that proposes one now, so none is asked of it. Choose another leader.",
        };
      return {
        code: "run-leader-refused",
        message: `This run needs a plan, and its leader's would be refused now, so none is asked of it. ${
          r.leader_scope
            ? "The workstream it leads can't be verified. If it is archived, restore it. If the project's folder can't be read, put that right. Or stop this run and start one with another leader."
            : "Choose another leader."
        }`,
      };
    }
    return {
      code: "workstream-hidden",
      message: `This run is for the workstream "${hidden}", which you hid from agents, so its leader can't propose a plan. Show the workstream to agents, or stop this run and start one with another leader.`,
    };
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
   * Reserve in the deciding transaction and check again at each handoff. In workstreams mode the recipient alone
   * selects the run and can't move a delivery to a new run. A paused sender can't start a turn elsewhere. A pair
   * with no participation remains ordinary traffic. The owner's messages are never counted or held.
   *
   * Single mode keeps its existing accounting. The projects the recipient may belong to are the ordinary
   * placement's and the strict lookup's: a run in either holds the delivery and counts it, and so do both when both
   * have one. Any other run's project may still claim it, by its list of worktrees or, when the strict lookup found no
   * project, by the last turn counted for its folder. Lying inside a project is evidence only for the nearest one. Then
   * the delivery can't be counted, and is refused for now. A
   * project the owner unregistered, or whose folder is gone, claims nothing; one whose .git is missing still does.
   * Otherwise no run has a say.
   *
   * At the last look the message may have waited. When a run has a say and either session isn't in the project the
   * message was allowed for any more, nothing is sent. With no run having a say, a move changes nothing here. After a
   * look at the recipient's folder the messenger asks its guards again itself, by where both are now, and says of no move.
   */
  private admit(request: DeliveryRequest & Partial<Pick<LastLookRequest, "moved">>): { ok: true } | LimitRefusal {
    const refused = (reason: string): LimitRefusal => ({ ok: false, forNow: true, reason });
    // An ordinary or owner prompt has no scoped debit. Pin the checkout at
    // native admission and refresh it on the last look, including recipients
    // which have never held a role. Pull reads bypass admission altogether.
    const unbound = () => {
      // Idle single mode must not trigger a new filesystem lookup. Its
      // per-session marker survives observation and retention, even if opt-in
      // comes later. Use a verified location only where Team already needs one.
      const policy = this.db
        .prepare(`SELECT max(EXISTS(SELECT 1 FROM team_parallel p WHERE p.project=s.project)
              OR EXISTS(SELECT 1 FROM team_runs r WHERE r.project=s.project AND r.state<>'ended')) AS locating
              FROM work_project_settings s WHERE s.team<>'off' AND s.mode<>'off'`)
        .get();
      if (policy?.locating == null) return;
      if (!policy.locating) {
        this.db.prepare("INSERT OR IGNORE INTO team_unbound_places(message,project) VALUES(?,'')").run(request.messageId);
        return;
      }
      const place = request.where();
      if (
        place.projects.length !== 1 ||
        !place.project ||
        place.projects[0] !== place.project ||
        !this.db.prepare("SELECT 1 FROM work_project_settings WHERE project=? AND team<>'off'").get(place.project)
      )
        return;
      this.db
        .prepare(`INSERT INTO team_unbound_places(message,project,folder) VALUES(?,?,?)
        ON CONFLICT(message) DO UPDATE SET project=excluded.project,folder=excluded.folder`)
        .run(request.messageId, place.project, place.folder);
    };
    if (request.from.kind === "user") {
      unbound();
      return { ok: true };
    }
    if (this.pausedAll().paused) return refused(TEAM_REFUSALS.pausedAll);
    const binding = deliveryBinding(this.db, request);
    if ("ok" in binding) return binding;
    const misplaced = placementRefusal(this.db, binding, request);
    if (misplaced) return misplaced;
    if (!binding.run && !binding.single_run) unbound();
    const open = this.db.prepare("SELECT * FROM team_runs WHERE state <> 'ended'").all() as unknown as RunRow[];
    if (!open.length) return { ok: true };
    const where = request.where();
    const counted = typeof where.project === "string" ? undefined : this.lastCountedIn(where);
    const placed = open.filter((r) => where.projects.includes(r.project));
    if (open.some((r) => !placed.includes(r) && where.claimedBy(r.project, r.project === counted))) return refused(TEAM_REFUSALS.unplaced);
    const scoped = placed.some((r) => executionMode(this.db, r.project) === "workstreams");
    if (scoped && (where.projects.length !== 1 || where.project !== where.projects[0])) return refused(TEAM_REFUSALS.unplaced);
    // A wake-up of the project's coordinator, or of an arbiter, is the one delivery a run pays for outside itself: every
    // check below is that run's, as for a delivery to one of its own (src/team-delivery.ts).
    const payer = binding.run ?? binding.attend_run;
    const its = scoped || binding.attend_run ? placed.filter((r) => r.id === payer) : placed;
    if (binding.sender_run && open.some((r) => r.id === binding.sender_run && r.state === "paused"))
      return refused("The sender's Team run is paused. Wait for the owner to resume it.");
    // An approved project pair may include a single-mode recipient. A scoped sender still requires one
    // unambiguous budget there, and a delayed handoff cannot switch to a replacement run.
    if (binding.sender_run && !binding.run && (scoped || its.length !== 1 || its[0].id !== binding.single_run))
      return refused("A Team participant needs a recipient with a confirmed active run. Check the assignment before sending.");
    if (payer && checkoutHeld(this.db, payer, binding.recipient, where.folder, this.deps.checkout))
      return refused("The recipient's checkout is in use. Wait for the other session to finish or choose a separate checkout.");
    // The guards allowed the message between two projects. Where they aren't asked again, it goes nowhere else.
    const moved = its.length ? request.moved?.() : undefined;
    if (moved?.who === "recipient") return refused(moved.how === "moved" ? TEAM_REFUSALS.recipientMoved : TEAM_REFUSALS.unplaced);
    if (moved) return refused(moved.how === "moved" ? TEAM_REFUSALS.senderMoved : TEAM_REFUSALS.senderUnplaced);
    if (its.some((r) => r.state === "paused")) return refused(TEAM_REFUSALS.runPaused);
    if (its.length && request.textUntil !== undefined && request.textUntil <= request.now) return refused(TEAM_REFUSALS.textExpired);
    // One that already holds a turn of a run (reserved by its decision, or by an earlier look) is counted there once.
    const owed = its.filter((r) => !this.db.prepare("SELECT 1 FROM team_turns WHERE message = ? AND run = ?").get(request.messageId, r.id));
    if (owed.some((r) => Number(r.turns_used) >= Number(r.turn_limit))) return refused(TEAM_REFUSALS.turnLimit);
    // Storage counts it on the run in this statement, and refuses it past the limit.
    for (const r of owed)
      this.db
        .prepare("INSERT INTO team_turns(message, run, folder, state, reserved_at, handed_at) VALUES (?, ?, ?, 'reserved', ?, ?)")
        .run(request.messageId, r.id, where.folder, request.now, this.clock());
    // What follows from a run having fewer turns left is written with the turn, or not at all.
    for (const r of owed) this.deps.counted?.(r.id);
    return { ok: true };
  }

  /**
   * The project of the run that last counted a turn for a session in this folder, or in one around it with no other
   * project between. Its project was read then, and the folder kept by where its path led.
   */
  private lastCountedIn(where: Whereabouts): string | undefined {
    const { folder } = where;
    if (!folder) return undefined;
    const rows = this.db
      .prepare(
        `SELECT t.folder, r.project FROM team_turns t JOIN team_runs r ON r.id = t.run
          WHERE t.folder IS NOT NULL GROUP BY t.folder, r.project ORDER BY max(t.reserved_at) DESC`,
      )
      .all() as Array<{ folder: string; project: string }>;
    return rows.find((row) => under(folder, row.folder) && !where.apart(row.folder))?.project;
  }

  /**
   * How an allowed handoff went, in the transaction that records it. Only a definite refusal gives the turn back,
   * whether the client refused the message at the handoff or after taking it; an uncertain outcome keeps it, for
   * good. A turn given back stays so, and a repeated call changes nothing. In single mode a delivery that waited through a run's
   * replacement holds a turn of each run, and each is settled the same way.
   */
  private settleTurn(message: string, outcome: "queued" | "refused" | "uncertain", now: number): void {
    if (outcome === "refused") {
      const back = this.db
        .prepare("UPDATE team_turns SET state = 'returned', settled_at = ? WHERE message = ? AND state IN ('reserved', 'used') RETURNING run")
        .all(now, message) as Array<{ run: string }>;
      for (const { run } of back) this.deps.turnsLeft?.(this.known(run).project, [run]);
    } else
      this.db
        .prepare("UPDATE team_turns SET state = ?, settled_at = ? WHERE message = ? AND state = 'reserved'")
        .run(outcome === "queued" ? "used" : "uncertain", now, message);
  }

  /**
   * Settles turns whose handoff was recorded without the messenger telling (an engine that stopped between
   * reserving and recording, a message the follower settled later), from the journal's own state. It never gives a
   * turn back: a definite refusal does that in the transaction that records it. Run at start and with housekeeping.
   */
  reconcile(now = this.clock()): number {
    return this.tx(() => {
      const rows = this.db
        .prepare(
          `SELECT t.message, t.run, t.state, m.state AS journal FROM team_turns t LEFT JOIN agent_messages m ON m.id = t.message
            WHERE (t.state = 'reserved' AND (m.id IS NULL OR m.state <> 'accepted')) OR (t.state = 'uncertain' AND m.state = 'observed')`,
        )
        .all() as Array<{ message: string; run: string; state: string; journal: string | null }>;
      for (const row of rows)
        this.db
          .prepare("UPDATE team_turns SET state = ?, settled_at = ? WHERE message = ? AND run = ?")
          .run(row.state === "reserved" && row.journal === "uncertain" ? "uncertain" : "used", now, row.message, row.run);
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
  private leading(designation: unknown, project: string): DesignationRow {
    const d = typeof designation === "string" ? leaderOf(this.db, designation) : null;
    if (!d || d.project !== project) throw new ClaimError("run-leader", "Choose a session that is designated as leader in this project now.");
    // Said apart, so the page can tell the owner what to do about it.
    if (!leads(d))
      throw new ClaimError(
        "run-leader-role",
        "That session was appointed as leader before Team, so it can't propose a plan. Appoint it as Team leader, then choose it to lead the run.",
      );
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
    askFirst(this.db);
    this.changed = false;
    this.db.exec("BEGIN IMMEDIATE");
    let out: T;
    try {
      out = fn();
      this.db.exec("COMMIT");
    } catch (error) {
      if (this.db.isTransaction) this.db.exec("ROLLBACK");
      throw executionError(error);
    }
    if (this.changed) this.deps.onChange?.();
    return out;
  }
}

// ---- before a wake-up (milestone 6 calls this) ----

/** What the engine reads before a wake-up. */
export interface WakeReadings {
  /** Sessions in the middle of a turn now. */
  workingSessions: number;
  freeMemoryMb: number;
  /** The least that is free on a drive a turn needs. Left out where no drive was read. */
  freeDiskMb?: number;
}

export interface WakeLimits {
  workingSessions: number;
  freeMemoryMb: number;
  /** Left out, TEAM_DEFAULTS. */
  freeDiskMb?: number;
}

/** Free memory now, in megabytes, as the operating system reports it. */
export const freeMemoryMb = () => Math.floor(freemem() / (1024 * 1024));

/**
 * The least that is free on the drives of these folders now, in megabytes, or undefined where none can be read: a drive
 * that is away says nothing of space, and what needs the folder finds that out by itself.
 */
export function freeDiskMb(folders: readonly string[]): number | undefined {
  const free = folders.flatMap((folder) => {
    try {
      const drive = statfsSync(folder);
      return [Math.floor((drive.bavail * drive.bsize) / (1024 * 1024))];
    } catch {
      return [];
    }
  });
  return free.length ? Math.min(...free) : undefined;
}

/** Whose sessions a reader isn't told of, and how one is known for a session where a look alone can't tell. */
export interface SessionsUntold {
  /** The agents whose sessions are meant. */
  agents: readonly string[];
  /**
   * Whether the ledger knows a session by this key. Inside a sentence, `agent:word` may be a session or a host and
   * its port: only one that is known as a session, here or by being named as one elsewhere in the same answer, is
   * taken out of it. Absent: only those the answer itself names as sessions.
   */
  known?: (key: string) => boolean;
  /** What stands in for one. Absent: the stand-in a browser's page knows (DESKTOP_ONLY_SESSION). */
  standIn?: (key: string, agent: string) => string;
}

// Longest first: where one agent's name ends another's, a key is read as the longer one's.
const agentNames = (agents: readonly string[]) =>
  [...agents]
    .sort((a, b) => b.length - a.length)
    .map((a) => a.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
    .join("|");
const everyString = (v: unknown, each: (s: string) => void): void => {
  if (typeof v === "string") each(v);
  else if (Array.isArray(v)) for (const x of v) everyString(x, each);
  else if (v && typeof v === "object")
    for (const [k, x] of Object.entries(v)) {
      each(k);
      everyString(x, each);
    }
};

/**
 * The session an object names in two fields, its agent and its id apart (a message's sender and recipient are written
 * so), where the agent is one of these: its key. Null where it names none that way.
 */
const namedApart = (o: object, agents: ReadonlySet<string>): string | null => {
  const { agent, integration, sessionId } = o as Record<string, unknown>;
  const of = typeof agent === "string" ? agent : typeof integration === "string" ? integration : null;
  return of !== null && agents.has(of) && typeof sessionId === "string" && /^[\w-]{1,128}$/.test(sessionId) ? `${of}:${sessionId}` : null;
};
const everyObject = (v: unknown, each: (o: object) => void): void => {
  if (Array.isArray(v)) for (const x of v) everyObject(x, each);
  else if (v && typeof v === "object") {
    each(v);
    for (const x of Object.values(v)) everyObject(x, each);
  }
};

/**
 * Every session of these agents that an answer names as one: a value, or a key, that is a session's key and nothing
 * else, and an object that names one by its agent and its id apart.
 */
export function sessionsNamedIn(answer: unknown, agents: readonly string[]): Set<string> {
  const out = new Set<string>();
  if (!agents.length) return out;
  const whole = new RegExp(`^(?:${agentNames(agents)}):[\\w-]{1,128}$`);
  everyString(answer, (s) => void (whole.test(s) && out.add(s)));
  const of = new Set(agents);
  everyObject(answer, (o) => {
    const key = namedApart(o, of);
    if (key) out.add(key);
  });
  return out;
}

// The stand-in of a session only the desktop app shows: its agent and a number, written as no session's key can be
// (`~` is in no id), so it is never taken for a session, by the engine or by a second pass over the same answer. The
// same session has the same number in every answer while this engine runs, so a page that puts two answers side by
// side (a run's tasks and its wake-ups) never takes two sessions for one. A number is never used twice. The newest
// STAND_INS_KEPT are remembered: past that an old session gets a new number, and is still never another's.
export const STAND_INS_KEPT = 4096;
let standInsMade = 0;
const standInNumbers = new Map<string, number>();
const desktopOnlyStandIn = (key: string, agent: string) => {
  let n = standInNumbers.get(key);
  if (n === undefined) {
    if (standInNumbers.size >= STAND_INS_KEPT) standInNumbers.delete(standInNumbers.keys().next().value as string);
    standInNumbers.set(key, (n = ++standInsMade));
  }
  return `${agent}:~desktop-only-${n}`;
};

/**
 * An answer for a reader that isn't told of some agents' sessions (a browser, of those only the desktop app shows; a
 * coordinator, of who works on and reviews what): every such session is named by a stand-in and never by its id.
 *
 * - Where the answer names it as a session, always: a value or a key that is its key and nothing else, and an object
 *   that names it by its agent and its id apart (`agent` or `integration`, and `sessionId`).
 * - Inside a sentence or a longer word (a goal, a title, a note, `ref_<key>`), where it is known to be a session: the
 *   answer names it as one somewhere, or the ledger knows it (`known`). Every place a key could begin is tried, so
 *   one that follows another agent's name directly is found too. Text that only looks like one, as a host and its
 *   port, is left as it is.
 *
 * A stand-in is no session, so nothing can be done with it. With no such agent the answer is the very same one.
 */
export function withoutSessionsOf<T>(answer: T, untold: readonly string[] | SessionsUntold): T {
  const {
    agents,
    known,
    standIn = desktopOnlyStandIn,
  }: SessionsUntold = Array.isArray(untold) ? { agents: untold as readonly string[] } : (untold as SessionsUntold);
  if (!agents.length) return answer;
  const names = agentNames(agents);
  const whole = new RegExp(`^(${names}):[\\w-]{1,128}$`);
  const begins = new RegExp(`(${names}):(?=[\\w-])`, "g");
  const named = sessionsNamedIn(answer, agents);
  // The ledger is asked once for a key, however often the answer has it.
  const asked = new Map<string, boolean>();
  const session = (key: string) => {
    if (named.has(key)) return true;
    let is = asked.get(key);
    if (is === undefined) asked.set(key, (is = known?.(key) === true));
    return is;
  };
  const text = (s: string) => {
    const one = whole.exec(s);
    if (one) return standIn(s, one[1]);
    let out = "";
    let from = 0;
    begins.lastIndex = 0;
    for (let m = begins.exec(s); m; m = begins.exec(s)) {
      const start = m.index;
      const idAt = start + m[0].length;
      // The next place to try is the next character, whatever this one comes to: keys may overlap.
      begins.lastIndex = start + 1;
      const id = /^[\w-]{1,128}/.exec(s.slice(idAt, idAt + 128))?.[0] ?? "";
      // The longest start of the id that is a session: an id may be followed by more of a word.
      for (let end = id.length; end > 0; end--) {
        const key = `${m[1]}:${id.slice(0, end)}`;
        if (!session(key)) continue;
        // One that begins inside a key already stood in for is a session too: its id goes with the other's, under
        // the one stand-in already written.
        if (start >= from) out += s.slice(from, start) + standIn(key, m[1]);
        from = Math.max(from, idAt + end);
        break;
      }
    }
    return from ? out + s.slice(from) : s;
  };
  const of = new Set(agents);
  const told = (v: unknown): unknown => {
    if (typeof v === "string") return text(v);
    if (Array.isArray(v)) return v.map(told);
    if (v && typeof v === "object") {
      // Named by its agent and its id apart: the id is the stand-in's part after the agent, and the agent stays.
      const apart = namedApart(v, of);
      const id = (key: string) => {
        const agent = key.slice(0, key.indexOf(":"));
        const stood = standIn(key, agent);
        return stood.startsWith(`${agent}:`) ? stood.slice(agent.length + 1) : stood;
      };
      return Object.fromEntries(Object.entries(v).map(([k, x]) => [text(k), apart && k === "sessionId" ? id(apart) : told(x)]));
    }
    return v;
  };
  return told(answer) as T;
}

/**
 * The agents working state has any record of that nothing accounts for now: no integration is registered under the
 * name and the engine reads no logs of it. One that was only the desktop app's to show and has been released, or
 * hasn't been started since the engine was, is among them. What can't be told to be shown elsewhere isn't.
 *
 * First, every agent written down as desktop-only when it registered (rememberDesktopOnly): that doesn't depend on
 * which record names its sessions. Then, for an agent that never registered with this ledger, any record: a session
 * the engine read, a role, a claim, an offer, a review, a run's naming of a worker or a reviewer now or earlier, a
 * policy's workers and standbys, a wake-up. A session that was only ever named, and never read, counts.
 */
export function agentsLeftBehind(db: Db, accountedFor: (agent: string) => boolean): string[] {
  // The agent of a session's key: what stands before its first colon.
  const rows = db
    .prepare(
      `SELECT agent FROM desktop_only_agents
       UNION SELECT agent FROM sessions UNION SELECT integration FROM work_designations UNION SELECT integration FROM work_claims
       UNION SELECT integration FROM work_offers UNION SELECT integration FROM work_reviews
       UNION SELECT substr(agent, 1, instr(agent, ':') - 1) FROM team_run_tasks WHERE agent LIKE '_%:_%'
       UNION SELECT substr(reviewer, 1, instr(reviewer, ':') - 1) FROM team_run_tasks WHERE reviewer LIKE '_%:_%'
       UNION SELECT substr(recipient, 1, instr(recipient, ':') - 1) FROM team_wakes WHERE recipient LIKE '_%:_%'
       UNION SELECT substr(n.value, 1, instr(n.value, ':') - 1) FROM (${NAMED_BY_RUNS}) n WHERE n.value LIKE '_%:_%'`,
    )
    .all() as Array<{ agent: string }>;
  return rows.map((r) => r.agent).filter((a) => typeof a === "string" && a !== "" && !accountedFor(a));
}

// Every session a run's history says was named for a task and then replaced or let go, and every session a policy
// names: neither is in the run's tasks as they stand.
const NAMED_BY_RUNS = `SELECT json_extract(e.detail, '$.from') AS value FROM team_run_events e WHERE e.action IN ('set-agent', 'set-reviewer')
  UNION ALL SELECT json_extract(e.detail, '$.to') FROM team_run_events e WHERE e.action IN ('set-agent', 'set-reviewer')
  UNION ALL SELECT j.value FROM team_autonomy p, json_each(p.workers) j
  UNION ALL SELECT j.value FROM team_autonomy p, json_each(p.standby) j`;

/**
 * Writes down that an agent's sessions are only the desktop app's to show. Asked when one registers, so that what it
 * was is known after it is released and after the engine has started again.
 */
export const rememberDesktopOnly = (db: Db) => {
  const written = new Set<string>();
  return (agent: string) => {
    if (written.has(agent)) return;
    db.prepare("INSERT OR IGNORE INTO desktop_only_agents(agent) VALUES (?)").run(agent);
    written.add(agent);
  };
};

/**
 * Whether working state knows a session by this key: by any of the records agentsLeftBehind goes by, and, for an
 * agent written down as desktop-only, whatever reads as a key of its sessions. No record need name it: a sentence
 * that names one of that agent's sessions is told with a stand-in wherever the session itself is recorded.
 */
export const sessionInLedger = (db: Db) => (key: string) =>
  db
    .prepare(
      `SELECT 1 FROM desktop_only_agents WHERE agent = substr(?1, 1, instr(?1, ':') - 1)
       UNION ALL SELECT 1 FROM sessions WHERE key = ?1 UNION ALL SELECT 1 FROM work_claims WHERE session = ?1
       UNION ALL SELECT 1 FROM work_offers WHERE session = ?1 UNION ALL SELECT 1 FROM work_reviews WHERE session = ?1
       UNION ALL SELECT 1 FROM work_designations WHERE session = ?1 UNION ALL SELECT 1 FROM team_run_tasks WHERE agent = ?1 OR reviewer = ?1
       UNION ALL SELECT 1 FROM team_wakes WHERE recipient = ?1
       UNION ALL SELECT 1 FROM (${NAMED_BY_RUNS}) n WHERE n.value = ?1 LIMIT 1`,
    )
    .get(key) !== undefined;

/**
 * Whether a wake-up should wait: while as many sessions are working as the limit allows, or free memory or free disk
 * space is below its limit. Too many sessions is said first. A reading that isn't a number holds the wake-up: the
 * engine doesn't start a turn on a guess. Disk space that wasn't read at all holds nothing (freeDiskMb).
 */
export function wakeHold(
  readings: WakeReadings,
  limits: WakeLimits = { workingSessions: TEAM_DEFAULTS.workingSessions, freeMemoryMb: TEAM_DEFAULTS.freeMemoryMb },
): "sessions-working" | "low-memory" | "low-disk" | null {
  if (!Number.isFinite(readings.workingSessions) || readings.workingSessions >= limits.workingSessions) return "sessions-working";
  if (!Number.isFinite(readings.freeMemoryMb) || readings.freeMemoryMb < limits.freeMemoryMb) return "low-memory";
  if (readings.freeDiskMb !== undefined && !(readings.freeDiskMb >= (limits.freeDiskMb ?? TEAM_DEFAULTS.freeDiskMb))) return "low-disk";
  return null;
}
