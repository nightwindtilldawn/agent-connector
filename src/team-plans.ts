// Team plans (docs/adr/0007-team-coordination-loop.md, "Plans"; docs/team.md).
//
// A plan is what a run's leader proposes and the owner approves: one workstream, existing or new, and 1 to 20 tasks
// with their dependencies. A proposal creates nothing. The owner's approval of one revision creates the workstream if
// it is new, every task and every dependency, and records each task as one of the run's tasks, in one transaction or
// not at all, through the paths the owner's own creates use (WorkingState, Workstreams).
//
// What an agent is told: that its plan was received, or one fixed refusal. Nothing about names, sessions, conflicts
// or what exists: those are the owner's to see, on the plan's card. What a leader can read to plan is its own
// project's workstream names with a one-line purpose, except those the owner hid from agents.
//
// What this module never does: offer a task, approve a claim, complete anything, designate anyone or send anything.
//
// Storage holds the rules whatever writes (migration 42): revisions numbered in order and kept, one revision
// awaiting the owner and one approved per run, a decided revision that never changes, and a leader's undecided
// revision that goes stale in the statement that changes the run's leader.
//
// Nothing is looked up for a caller that it should have named: a proposal names the run and the designation it
// answers. And no rule of another module is copied here: what the card says of a review, it reads from the review's
// own rules (PlanReviewReadings).
import { randomUUID } from "node:crypto";
import {
  type GoalBy,
  PLAN_SCHEMA,
  type PlanProposal,
  type PlanTask,
  type ProjectWorkSettings,
  type ReviewSeparation,
  type ReviewView,
  type TaskRecord,
  TEAM_LIMITS,
  type TeamPlan,
  type TeamPlanState,
  type TeamRun,
  WORKSTREAM_NAME_LIMIT,
} from "./api-types.ts";
import type { Db } from "./db.ts";
import { askFirst } from "./transaction.ts";
import { type AgentSessionPrincipal, meetsTrust, type TrustLevel } from "./messaging/principal.ts";
import { type Allowed, hiddenScope, mayPlan, type TeamRuns } from "./team-runs.ts";
import { assertParticipant, executionMode, executionError } from "./team-execution.ts";
import { ClaimError } from "./working-errors.ts";
import { TASK_LIMITS, TaskError, type WorkingState } from "./working-state.ts";
import { initiativeKey } from "./workstream-name.ts";

/** How long a plan key may be. A task's id is the key after a short mark of its run, within a task id's own limit. */
export const PLAN_KEY_LIMIT = 40;
const KEY = /^[a-z0-9][a-z0-9._-]*$/;
const SESSION_KEY = /^([\w-]{1,40}):([\w-]{1,128})$/;
/** Whether a text holds a control character: a line break, a tab, or any other below a space, or delete. */
const hasControl = (text: string) => {
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c < 32 || c === 127) return true;
  }
  return false;
};

/**
 * What a session that may not propose is told, whatever the reason: no run, Team off, another session leads, its
 * designation doesn't grant it, or it has ended. The same words each time, so a refusal says nothing of any of them.
 */
export const NO_PLAN_REQUEST = "This session can't propose a plan here now. Call list_tasks to see what you can do.";
const noPlanRequest = () => new ClaimError("no-plan-request", NO_PLAN_REQUEST);
/** What a proposal that was taken is told, whatever the owner will see on its card. */
export const PLAN_RECEIVED = { ok: true as const, state: "received" as const };

const invalid = (message: string) => new ClaimError("invalid", message);

function words(value: unknown, field: string, max: number, { line = true, empty = false } = {}): string {
  if (typeof value !== "string") throw invalid(`${field} must be text.`);
  const trimmed = value.trim();
  if (!trimmed && !empty) throw invalid(`${field} is required.`);
  if (trimmed.length > max) throw invalid(`${field} is longer than ${max} characters.`);
  // Not half of a surrogate pair either, as a workstream's name may not (src/workstreams.ts): storage would keep
  // another text than the owner was shown and approved.
  if ((line ? hasControl(trimmed) : trimmed.includes("\0")) || !trimmed.isWellFormed())
    throw invalid(`${field} must be ${line ? "one line of plain text" : "plain text"}.`);
  return trimmed;
}

function only(value: unknown, field: string, keys: readonly string[]): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw invalid(`${field} must be an object.`);
  if (Object.keys(value).some((key) => !keys.includes(key))) throw invalid(`Unknown field in ${field}. It has only: ${keys.join(", ")}.`);
  return value as Record<string, unknown>;
}

/** The fields of one task of a plan (PlanTask), as an agent or the owner may write them. */
const TASK_FIELDS = Object.keys({ key: 0, title: 0, objective: 0, acceptance: 0, dependencies: 0, agent: 0, reviewer: 0, ownerOnly: 0 });

function named(value: unknown, field: string): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== "string" || !SESSION_KEY.test(value)) throw invalid(`${field} names a session as "<agent>:<session id>", or is left out.`);
  return value;
}

/**
 * A plan as its author wrote it, checked on its own: the schema, one workstream, 1 to 20 tasks with unique keys,
 * 1 to 20 criteria each, dependencies only on other tasks of this plan with no loop, and a limit on every text. It
 * reads nothing from the ledger, so what it refuses says nothing but what is wrong with the text given.
 *
 * A refusal names the place ("Task 2: dependency 1") and never what stands there: not a text, a key or a field's
 * name. Each is the agent's own, and a refusal is stored with the call's request id.
 */
export function planProposal(raw: unknown): PlanProposal {
  const r = only(raw, "The plan", ["schema", "workstream", "tasks"]);
  if (r.schema !== PLAN_SCHEMA) throw invalid(`A plan has schema "${PLAN_SCHEMA}".`);
  const w = only(r.workstream, "workstream", ["existing", "create"]);
  if ((w.existing === undefined) === (w.create === undefined)) throw invalid("workstream names one existing workstream by id, or one to create, not both.");
  let workstream: PlanProposal["workstream"];
  if (w.existing !== undefined) {
    if (typeof w.existing !== "string" || !w.existing || w.existing.length > 64 || hasControl(w.existing) || !w.existing.isWellFormed())
      throw invalid("workstream.existing is a workstream's id, as list_tasks shows it.");
    workstream = { existing: w.existing };
  } else {
    const c = only(w.create, "workstream.create", ["name", "purpose"]);
    workstream = {
      create: {
        name: words(c.name, "The workstream's name", WORKSTREAM_NAME_LIMIT),
        purpose: words(c.purpose ?? "", "The workstream's purpose", TEAM_LIMITS.workstreamPurposeChars, { empty: true }),
      },
    };
  }
  if (!Array.isArray(r.tasks) || r.tasks.length < 1 || r.tasks.length > TEAM_LIMITS.planTasks) throw invalid(`A plan has 1 to ${TEAM_LIMITS.planTasks} tasks.`);
  const tasks = r.tasks.map((item, i): PlanTask => {
    const at = `Task ${i + 1}`;
    const t = only(item, at, TASK_FIELDS);
    if (typeof t.key !== "string" || t.key.length > PLAN_KEY_LIMIT || !KEY.test(t.key))
      throw invalid(`${at}: key uses lower-case letters, digits, '.', '_' or '-', starts with a letter or digit, and is at most ${PLAN_KEY_LIMIT} characters.`);
    if (!Array.isArray(t.acceptance) || t.acceptance.length < 1 || t.acceptance.length > TEAM_LIMITS.taskCriteria)
      throw invalid(`${at}: acceptance holds 1 to ${TEAM_LIMITS.taskCriteria} criteria.`);
    const dependencies = t.dependencies ?? [];
    if (!Array.isArray(dependencies) || dependencies.length > TASK_LIMITS.dependencies || dependencies.some((d) => typeof d !== "string"))
      throw invalid(`${at}: dependencies lists at most ${TASK_LIMITS.dependencies} keys of other tasks in this plan.`);
    if (t.ownerOnly !== undefined && typeof t.ownerOnly !== "boolean") throw invalid(`${at}: ownerOnly is true, or is left out.`);
    return {
      key: t.key,
      title: words(t.title, `${at}: title`, TASK_LIMITS.title),
      objective: words(t.objective, `${at}: objective`, TASK_LIMITS.objective, { line: false }),
      acceptance: t.acceptance.map((c, n) => words(c, `${at}: acceptance criterion ${n + 1}`, TASK_LIMITS.criterion)),
      dependencies: dependencies as string[],
      agent: named(t.agent, `${at}: agent`),
      reviewer: named(t.reviewer, `${at}: reviewer`),
      ...(t.ownerOnly === true && { ownerOnly: true as const }),
    };
  });
  // Each task by its key, with its position: what a refusal says of it.
  const places = new Map<string, number>();
  for (const [i, t] of tasks.entries()) {
    if (places.has(t.key)) throw invalid(`Task ${i + 1}: key is the same as task ${places.get(t.key)}'s. Each task needs its own.`);
    places.set(t.key, i + 1);
  }
  for (const [i, t] of tasks.entries())
    for (const [n, d] of t.dependencies.entries()) {
      const at = `Task ${i + 1}: dependency ${n + 1}`;
      if (t.dependencies.indexOf(d) < n) throw invalid(`${at} is the same as dependency ${t.dependencies.indexOf(d) + 1}.`);
      if (d === t.key) throw invalid(`${at} is the task itself.`);
      if (!places.has(d)) throw invalid(`${at} isn't the key of a task of this plan.`);
    }
  const done = new Set<string>();
  const visit = (key: string, path: string[]) => {
    if (path.includes(key))
      throw invalid(`Dependencies form a loop: ${[...path.slice(path.indexOf(key)), key].map((k) => `task ${places.get(k)}`).join(" → ")}.`);
    if (done.has(key)) return;
    for (const d of tasks[places.get(key)! - 1].dependencies) visit(d, [...path, key]);
    done.add(key);
  };
  for (const t of tasks) visit(t.key, []);
  const plan: PlanProposal = { schema: PLAN_SCHEMA, workstream, tasks };
  if (Buffer.byteLength(JSON.stringify(plan), "utf8") > TEAM_LIMITS.planBytes)
    throw invalid(`A plan is at most ${Math.floor(TEAM_LIMITS.planBytes / 1024)} KB.`);
  return plan;
}

/** The id a plan's task is created with: a short mark of its run, then its key. The card shows it before approval. */
export const planTaskId = (run: string, key: string) => `r${run.replace(/[^a-z0-9]/g, "").slice(0, 6)}-${key}`;

interface PlanRow {
  id: string;
  run: string;
  revision: number;
  state: TeamPlanState;
  reason: string | null;
  author: "owner" | "session";
  author_session: string | null;
  author_designation: string | null;
  proposal: string;
  workstream: string | null;
  tasks: string | null;
  /** In a run led for one workstream: the identity of the project folder the plan was written for (migration 42). */
  folder: string | null;
  proposed_at: number;
  decided_at: number | null;
}

const planOf = (r: PlanRow): TeamPlan => ({
  id: r.id,
  run: r.run,
  revision: Number(r.revision),
  state: r.state,
  reason: r.reason,
  author: r.author === "owner" ? "owner" : { session: r.author_session as string, designation: r.author_designation as string },
  proposal: JSON.parse(r.proposal) as PlanProposal,
  workstream: r.workstream,
  tasks: r.tasks === null ? null : (JSON.parse(r.tasks) as Record<string, string>),
  proposedAt: Number(r.proposed_at),
  decidedAt: r.decided_at === null ? null : Number(r.decided_at),
});

/**
 * Whether a run's leader is to be asked for a plan: the run hasn't ended, the designation that leads it may propose
 * one (mayPlan, the same rule list_tasks and propose_plan go by), it has no plan that is proposed or approved, and
 * what it is led for isn't hidden from agents (hiddenScope): that leader couldn't write one. A plain read, for a
 * caller's own transaction (milestone 6 asks the leader for one while this holds).
 */
export function needsPlan(db: Db, run: string): boolean {
  const r = db.prepare("SELECT leader, leader_scope FROM team_runs WHERE id = ? AND state <> 'ended'").get(run) as
    | { leader: string | null; leader_scope: string }
    | undefined;
  return (
    !!r?.leader &&
    mayPlan(db, r.leader) &&
    hiddenScope(db, r.leader_scope) === null &&
    !db.prepare("SELECT 1 FROM team_plans WHERE run = ? AND state IN ('proposed', 'approved')").get(run)
  );
}

/**
 * The text in something a plan created that an agent proposed and the owner approved as it was. Approving a plan makes
 * its text the terms of the work, not the owner's own words. A field the owner wrote instead, before approving or
 * since, isn't named here. Which session proposed it isn't said: a task can be read in another project than the
 * run's, and by a session that isn't to be told who worked on it.
 */
export interface PlanText {
  /** Who approved the plan that created it: the owner, or the engine under the project coordinator's authority. */
  approvedBy: "owner" | "delegated";
  title?: true;
  objective?: true;
  /** The acceptance criteria that are an agent's, by position, counted from 0. */
  acceptance?: number[];
  /** For a workstream. */
  name?: true;
  purpose?: true;
}

/** A workstream as a run's leader may read it to plan. */
export interface PlanningWorkstream {
  id: string;
  name: string;
  purpose: string;
  /** In what a leader reads, for a workstream a plan created: which of these an agent proposed. */
  fromPlan?: PlanText;
  /** For one session organization made (src/organize.ts): which of these are an agent's words still. */
  organized?: { name?: true; purpose?: true };
}

/** What a session leading a run reads in list_tasks: the run's goal and whose words it is, where its plan stands, and what it can name. */
export interface LeaderRunView {
  /** The run's id. propose_plan names it, with `designation`: together they are the plan request a proposal answers. */
  id: string;
  /** The caller's own designation that leads the run. */
  designation: string;
  /** The words the run was started with. */
  goal: string;
  /**
   * Whose words they are: the owner's own, or `delegated` where the project's coordinator started the run under the
   * authority the owner gave it. A delegated goal is another agent's words, inside what the owner allowed.
   */
  goalBy: GoalBy;
  state: "running" | "paused";
  /** True while the run has no plan proposed or approved, and this session can propose one: do so with propose_plan. */
  needsPlan: boolean;
  /**
   * False while propose_plan would be refused for the run's own state: its plan is approved, a revision the owner
   * wrote waits for the owner's decision, or the owner hid the one workstream it could name. Which of them isn't said.
   * True otherwise, also while this session's own proposal is undecided: a new one replaces it.
   */
  mayPropose: boolean;
  /** The newest revision of the run's plan, or null. */
  plan: { revision: number; state: TeamPlanState } | null;
  /** The workstreams a plan may name with `existing`. With `mayCreate`, a plan may propose a new one instead. */
  workstreams: PlanningWorkstream[];
  mayCreateWorkstream: boolean;
  limits: { tasks: number; criteria: number; key: number };
}

/** One session a plan names, as the owner's card shows it before approval. Every field is a reading, not a grant. */
export interface PlanSessionFacts {
  session: string;
  /** The plan keys it is named to do, and to review. */
  does: string[];
  reviews: string[];
  /** Whether its agent lists it now: yes, no, or couldn't be told. */
  listed: "yes" | "no" | "unknown";
  /** Whether its folder is placed in the run's project now; null when it isn't listed or couldn't be told. */
  inProject: boolean | null;
  accessRevoked: boolean;
  /**
   * The identity trust its next call would be decided at, as far as it can be told: that of the connection it holds
   * now, or, with none, that of its last call on record. The lowest, where `cannotTell` says it could be one of
   * several. Null when it has no connection and no call on record in the time such records are kept (90 days).
   */
  trust: TrustLevel | null;
  /** When `trust` was read: when that connection was last checked, or when that call came. */
  trustAt: number | null;
  /** What `trust` was read from. A `record` is what is known of a call that is over: the next one can come at another. */
  trustFrom: "connection" | "record" | null;
  /** In the owner's words: that the connection it holds now is weaker evidence than its last call on record. Else null. */
  trustNote: string | null;
  /**
   * Its designation to review in the plan's part of the project, by the check review_task makes: one it could use from
   * where it is now, one it holds and couldn't use, one that couldn't be checked now, or none.
   */
  reviewRole: "usable" | "not-usable" | "unknown" | "none";
  /** Whether `reviewRole` is usable. */
  reviewerDesignated: boolean;
  /**
   * Whether a verdict given at `trust` would count under the project's review trust now, as review_task says it. Null
   * when no trust is known, or when its next call could come at another for which the answer differs.
   */
  verdictWouldCount: boolean | null;
  /**
   * In the owner's words: why it couldn't act on the plan yet. Empty when nothing is known against it. That includes
   * each task it is named to review and couldn't, by the separation a review requires (see the card's notes).
   */
  cannotActYet: string[];
  /** In the owner's words: what the card couldn't tell of it that would matter. See also the card's `notKnown`. */
  cannotTell: string[];
}

/** An identity trust a session was seen at, and when. */
export interface SeenIdentity {
  trust: TrustLevel;
  at: number;
}

export interface SeenIdentities {
  connections: readonly SeenIdentity[];
  record: SeenIdentity | null;
}

/** The identities a call can come at when nothing says which: every check a named session meets asks for one of these. */
const ANY_TRUST: readonly TrustLevel[] = ["routing", "corroborated"];

/**
 * The identities a session's next call could be decided at, lowest first, one entry for each. A call is decided by the
 * connection it comes over, so those it holds now are the answer, and the ledger's record of an earlier call isn't:
 * unless that call is newer than every check of them, and so came over a connection that is gone. With no connection,
 * the record is all there is.
 */
function identitiesOf({ connections, record }: SeenIdentities): Array<SeenIdentity & { from: "connection" | "record" }> {
  const found = new Map<TrustLevel, SeenIdentity & { from: "connection" | "record" }>();
  for (const c of connections) if ((found.get(c.trust)?.at ?? 0) < c.at) found.set(c.trust, { trust: c.trust, at: c.at, from: "connection" });
  if (record && !found.has(record.trust) && connections.every((c) => record.at > c.at)) found.set(record.trust, { ...record, from: "record" });
  return [...found.values()].sort((a, b) => (meetsTrust(a.trust, b.trust) ? 1 : -1));
}

/** What no card can say in advance, in the owner's words: the checks that belong to each call when it is made. */
export const PLAN_CARD_NOT_KNOWN =
  "Each call is checked again when it is made. It must come from the named session, over a connection it holds then, and stay within the project's limit on task writes in a minute. The card can't know that in advance.";

/**
 * What the card reads of the named sessions before any task exists. Each comes from the module that holds the rule
 * (WorkClaims.planReview), so the card can't say anything else than claim_task and review_task will. Readings, never
 * grants.
 */
export interface PlanReviewReadings {
  /**
   * The project a folder is in now (Projects.onlyProject): null when it is in none, undefined when that can't be told.
   * A call from such a folder could be taken for one from no project, or from the project around it, so the card says
   * neither. It is the one reading of that folder: the other answers here go by it too.
   */
  placed(folder: string | null): string | null | undefined;
  /**
   * What is known of the identity each session's next call would be decided at: the connections it holds now, each
   * with when it was last checked, and the latest call the ledger holds of it, if any within the records' retention.
   */
  observed(sessions: readonly string[]): Map<string, SeenIdentities>;
  /** Whether a verdict given at that trust counts toward a required review under the project's settings. */
  counts(trust: TrustLevel, settings: ProjectWorkSettings): boolean;
  /**
   * What claim_task would refuse this session a plan's offer with now, in a call at that trust, for the claims it has
   * already, or null. Those that call would end first don't count. Its requests waiting for the owner don't matter:
   * accepting a plan's offer makes no request.
   */
  claiming(session: string, settings: ProjectWorkSettings, trust: TrustLevel): string | null;
  /**
   * The session's designation to review tasks in this part of the project, as review_task reads it for a call at that
   * trust from the folder the principal names, which is placed in the project `placed`: usable, held and not usable,
   * or none.
   */
  reviewing(principal: AgentSessionPrincipal, trust: TrustLevel, placed: string | null, project: string, scope: string): "usable" | "not-usable" | "none";
  /** Why the tasks of a plan written for that folder couldn't be delegated to a workstream of this project now, or null. */
  delegable(project: string, folder: string | null): { code: string; message: string } | null;
  /**
   * A review by the first session of work the second did, as the review's own separation rule reads the two now: how
   * independent they are, and whether the review would be refused under the separation the project requires.
   */
  separate(
    reviewer: string,
    worker: string,
    required: ReviewSeparation,
  ): { independence: ReviewView["independence"]; refused: "separation" | "separation-unknown" | null };
}

export interface PlanConflict {
  code: string;
  message: string;
  key?: string;
}

/** Everything the owner's card shows for one revision. `conflicts` block approval; nothing here is told to an agent. */
export interface PlanCard {
  plan: TeamPlan;
  run: TeamRun;
  workstream: { kind: "existing"; id: string; name: string | null } | { kind: "create"; name: string; purpose: string };
  /** The task id each key would be created with. */
  taskIds: Record<string, string>;
  sessions: PlanSessionFacts[];
  /**
   * Notes that don't block approval: a named reviewer the review itself would refuse for that task (`own-review`,
   * `review-separation`), one it couldn't place (`review-separation-unknown`), and a named workstream the owner hid.
   */
  notes: PlanConflict[];
  conflicts: PlanConflict[];
  approvable: boolean;
  /** What the card can't know in advance of any session, in the owner's words (PLAN_CARD_NOT_KNOWN). */
  notKnown: string;
}

/** The engine's name in every history for what it does under the project coordinator's authority (src/team-coordination.ts). */
export const COORDINATION = "team-coordination";

/**
 * A plan approved under the project coordinator's authority and not by the owner's own hand. `check` runs inside the
 * approval's transaction, on the revision that is waiting and before anything is written: a throw refuses it.
 * `done` runs in the same transaction once the plan's tasks exist and before anything follows from the decision: it
 * records the act. A throw there undoes the approval.
 */
export interface PlanApprovedUnder {
  allowed: Allowed;
  check(waiting: { run: TeamRun; plan: string; proposal: PlanProposal; scope: string }): void;
  done(approved: { run: TeamRun; plan: string; workstream: string; tasks: number }): void;
}

/** The owner's create path and placement, inside the approval's transaction (Workstreams.ownerWithin). */
export interface PlanWorkstreams {
  /** Why that create would refuse this name now, or null: its own checks, read for the card. */
  createRefusal(project: string, name: string): { code: string; message: string } | null;
  ownerWithin(
    at: number,
    by?: { kind: "system"; component: string },
  ): {
    create(project: string, name: string): string;
    place(workstream: string, tasks: Array<{ project: string; id: string; createdAt: number; expectedTaskRevision: number }>): void;
    finish(): void;
  };
}

export type SessionListing = { workspace: string | null } | { unavailable: true } | null;

export interface TeamPlansDeps {
  state: WorkingState;
  runs: TeamRuns;
  /** The owner's workstream paths. Without them no plan can be approved. */
  workstreams?: PlanWorkstreams;
  settings: (project: string) => ProjectWorkSettings;
  /** Whether the session's access to Agent Connector holds now. */
  access: (principal: AgentSessionPrincipal, integration: string) => boolean;
  /** A session as its integration sees it now, for the card. Without it every named session reads as "couldn't be told". */
  sessionNow?: (principal: AgentSessionPrincipal, integration: string) => Promise<SessionListing>;
  /**
   * Whether a look at the folders a session is at work in could be made now (`TeamBaselines.suitability`), in words
   * for the card: what stops it and what to do, null when nothing does, undefined when that can't be told. `listed`:
   * the folder its client lists it in now, which an offer looks at too. Team offers a task only to a session whose
   * folders it could look at first. Asked only of a session a plan names to do a task. Without it the card says
   * nothing of folders.
   */
  workFolder?: (session: string, listed: string | null) => Promise<string | null | undefined>;
  /**
   * The claim's and the review's own rules and the ledger's reading of a session's trust (WorkClaims.planReview).
   * Asked once for each card, and once in the approving transaction: what it returns reads each folder once.
   */
  review: () => PlanReviewReadings;
  /**
   * The tool a call of this agent's sessions would be let through to, or null, by the dispatcher's own check
   * (offeredTool, src/messaging/agent-api.ts). For the card.
   */
  offered: (agent: string, tool: string) => { requiredTrust: TrustLevel } | null;
  /**
   * Delegates a task just created to the part of the project the run's leader was designated for, in the folder the
   * plan was written for, inside the approval's transaction (WorkClaims.delegateWithin). Without it a plan for one
   * workstream's leader isn't approved.
   */
  delegate?: (task: string, scope: string, folder: string | null, at: number, component?: string) => void;
  /**
   * Told inside the transaction in which the owner approved or declined a plan, after everything it wrote: what
   * follows from the decision (milestone 5 offers the approved plan's tasks and raises the leader's causes). A throw
   * undoes the decision.
   */
  decided?: (decision: { run: string; plan: string; state: "approved" | "declined"; at: number }) => void;
  /** Told inside the write that recorded a plan an agent proposed: the project's coordinator may be the one to decide it. */
  proposed?: (run: string, at: number) => void;
  /**
   * Told inside the transaction in which the owner showed agents a workstream that was hidden: a run led for it alone
   * can be asked for a plan again, though nothing about the run changed.
   */
  shown?: (shown: { workstream: string; at: number }) => void;
  /** Which words of a workstream session organization took from an agent and nobody changed since, or null. */
  organized?: (workstream: string) => { name?: true; purpose?: true } | null;
  /** Called after a committed change the owner's pages show. */
  onChange?: () => void;
  clock?: () => number;
}

/** What a propose_plan call carries: the plan request it answers, as list_tasks showed it (LeaderRunView), and the plan. */
export interface PlanRequestArgs {
  run?: unknown;
  designation?: unknown;
  plan?: unknown;
}

/** The caller of propose_plan, as WorkClaims hands it over inside the agent write's transaction. */
export interface PlanCaller {
  session: string;
  /** The designated-write check for `propose` under one designation: throws a ClaimError when it doesn't hold. */
  mayPropose(designation: string): void;
}

interface StreamRow {
  id: string;
  project: string;
  name: string;
  state: "active" | "archived";
  purpose: string | null;
  hidden: number | null;
}

const STREAMS = `SELECT w.id, w.project, w.name, w.state, n.purpose, n.hidden FROM workstreams w LEFT JOIN team_workstream_notes n ON n.workstream = w.id`;

export class TeamPlans {
  private readonly db: Db;
  private readonly deps: TeamPlansDeps;
  private readonly clock: () => number;

  constructor(db: Db, deps: TeamPlansDeps) {
    this.db = db;
    this.deps = deps;
    this.clock = deps.clock ?? Date.now;
  }

  // ---- the leader's call (propose_plan), inside WorkClaims' agent write ----

  /**
   * The plan request a call answers, or the one fixed refusal. The caller names it: the run, and the designation it
   * proposes under, as its own list_tasks showed them. Neither is looked up for it, so a proposal written for one run
   * or under one designation is never taken for another (docs/working-state-teams.md, "The caller names the
   * designation it is acting under"). The request stands while Team and agent claims are on in the caller's project,
   * the run named is that project's open run, the designation named leads it and is the caller's own, and the
   * designated write's check passes for `propose` under that designation.
   */
  requested(caller: PlanCaller, project: string | null, args: PlanRequestArgs): TeamRun {
    if (!project) throw noPlanRequest();
    const settings = this.deps.settings(project);
    if (settings.team === "off" || settings.mode === "off") throw noPlanRequest();
    const run = typeof args.run === "string" ? this.deps.runs.run(args.run) : null;
    if (
      !run?.leader ||
      run.project !== project ||
      run.state === "ended" ||
      run.id !== args.run ||
      run.leader !== args.designation ||
      run.leaderSession !== caller.session
    )
      throw noPlanRequest();
    try {
      caller.mayPropose(run.leader);
    } catch (error) {
      if (error instanceof ClaimError) throw noPlanRequest();
      throw error;
    }
    return run;
  }

  /**
   * A run's leader proposes a plan. Everything that decides whether this session may propose is checked first and
   * refused with one fixed answer: the request it names (requested), then whether that request is open. Then the
   * text is checked on its own. Then it is stored as the run's next revision, in place of the leader's own that was
   * waiting. Whether its names exist, its sessions can act or anything conflicts is not read here at all: the answer
   * is the same, and the owner's card says.
   */
  propose(caller: PlanCaller, project: string | null, args: PlanRequestArgs, at: number): typeof PLAN_RECEIVED {
    if (!this.db.isTransaction) throw new Error("propose is called inside the agent write's transaction.");
    const run = this.requested(caller, project, args);
    // Its own run's state, which its own list_tasks shows it.
    if (this.approved(run.id)) throw new ClaimError("plan-approved", "This run's plan is approved already. Its tasks are in list_tasks.");
    // A revision the owner wrote is the owner's to decide. While one waits, the request isn't open: nothing a leader
    // sends replaces it. Decided before the text is read, and refused in the fixed words.
    if (this.ownerWaiting(run.id)) throw noPlanRequest();
    // Nor is it open while the one workstream this leader could name is hidden from agents, whatever it remembers.
    const scope = this.scopeOf(run.id);
    if (hiddenScope(this.db, scope) !== null) throw noPlanRequest();
    const proposal = planProposal(args.plan);
    // A designation that leads one workstream plans for that workstream and no other, and creates none. Decided from
    // the caller's own designation alone, before anything the plan names is looked up, and refused in the same words.
    if (scope && !("existing" in proposal.workstream && proposal.workstream.existing === scope)) throw noPlanRequest();
    this.supersede(run.id, at, "session");
    this.insert(run.id, { author: "session", session: caller.session, designation: run.leader as string }, proposal, at);
    this.deps.proposed?.(run.id, at);
    return PLAN_RECEIVED;
  }

  /**
   * What the session leading a run reads to plan, or null when this session leads none in this project. A plain
   * read. `mayPropose` is the designated-write check, made by the caller for this very call.
   */
  leaderView(project: string, session: string, mayPropose: (designation: string) => boolean): LeaderRunView | null {
    const settings = this.deps.settings(project);
    if (settings.team === "off" || settings.mode === "off") return null;
    const matches = this.all<{ id: string }>(
      `SELECT r.id FROM team_runs r JOIN work_designations d ON d.id=r.leader
      WHERE r.project=? AND r.state<>'ended' AND d.session=? AND d.state='live'`,
      project,
      session,
    );
    const run = matches.length === 1 ? this.deps.runs.run(matches[0].id) : null;
    if (!run?.leader || run.leaderSession !== session || !mayPropose(run.leader)) return null;
    const scope = this.scopeOf(run.id);
    const latest = this.one<PlanRow>("SELECT * FROM team_plans WHERE run = ? ORDER BY revision DESC LIMIT 1", run.id);
    return {
      id: run.id,
      designation: run.leader,
      goal: run.goal,
      goalBy: this.deps.runs.goalBy(run.id),
      state: run.state as "running" | "paused",
      needsPlan: needsPlan(this.db, run.id),
      mayPropose: !this.approved(run.id) && !this.ownerWaiting(run.id) && hiddenScope(this.db, scope) === null,
      plan: latest ? { revision: Number(latest.revision), state: latest.state } : null,
      workstreams: this.planning(project, scope),
      mayCreateWorkstream: scope === "",
      limits: { tasks: TEAM_LIMITS.planTasks, criteria: TEAM_LIMITS.taskCriteria, key: PLAN_KEY_LIMIT },
    };
  }

  /**
   * The workstreams of one project a leader may read: active, not hidden from agents, each with its one-line
   * purpose. A leader designated for one workstream reads that one only. Never another project's.
   */
  planning(project: string, scope = ""): PlanningWorkstream[] {
    return this.all<StreamRow>(`${STREAMS} WHERE w.project = ? AND w.state = 'active' ORDER BY w.position, w.id`, project)
      .filter((w) => !w.hidden && (!scope || w.id === scope))
      .map((w) => {
        const fromPlan = this.agentText(w.id);
        const organized = this.deps.organized?.(w.id);
        return { id: w.id, name: w.name, purpose: w.purpose ?? "", ...(fromPlan && { fromPlan }), ...(organized && { organized }) };
      });
  }

  // ---- whose words a plan's text is ----

  /**
   * Which text of a task or a workstream an agent proposed, or null when none is: no plan created it, or the owner has
   * written all of it since. Read as the approval recorded it, whatever the project's Team setting is: turning Team
   * off doesn't make the text the owner's.
   */
  agentText(item: string, acceptance: readonly string[] = []): PlanText | null {
    const rows = this.all<{ field: string; text: string }>("SELECT field, text FROM team_plan_texts WHERE item = ?", item);
    if (!rows.length) return null;
    const criteria = new Set(rows.filter((r) => r.field === "acceptance").map((r) => r.text));
    // The plan that created the item, by the task it made or the workstream it made: a plan approved under a
    // coordinator's authority is in that authority's record, and its text was never the owner's to have approved.
    const delegated = this.one(
      `SELECT 1 FROM team_coordination_approvals a JOIN team_plans p ON p.id = a.plan
        WHERE p.workstream = ?1 OR EXISTS (SELECT 1 FROM json_each(p.tasks) t WHERE t.value = ?1) LIMIT 1`,
      item,
    );
    return {
      approvedBy: delegated ? "delegated" : "owner",
      ...Object.fromEntries(rows.filter((r) => r.field !== "acceptance").map((r) => [r.field, true])),
      ...(criteria.size > 0 && { acceptance: acceptance.flatMap((c, i) => (criteria.has(c) ? [i] : [])) }),
    };
  }

  /** Whether an approved plan created a task. As for its text, whatever became of the run or of the project's setting. */
  created(task: string): boolean {
    return !!this.one("SELECT 1 FROM team_run_tasks t JOIN team_plans p ON p.run = t.run AND p.state = 'approved' WHERE t.task = ?", task);
  }

  /**
   * Records, at the approval, which of the approved text is an agent's: what any revision a leader proposed for this
   * run holds, word for word, in the same kind of field (a title, an objective, a criterion, a workstream's name, its
   * purpose), whichever task it stood in. So no edit of the owner's, however many, takes the mark off words they left
   * alone. Words of the owner's own that a leader also wrote there count as the agent's: that is the safe side.
   */
  private recordAgentText(plan: PlanRow, ids: Record<string, string>, workstream: string) {
    const texts = (p: PlanProposal) => [
      ...p.tasks.flatMap((t) => [
        { item: ids[t.key], field: "title", text: t.title },
        { item: ids[t.key], field: "objective", text: t.objective },
        ...t.acceptance.map((text) => ({ item: ids[t.key], field: "acceptance", text })),
      ]),
      ...("create" in p.workstream
        ? [
            { item: workstream, field: "name", text: p.workstream.create.name },
            { item: workstream, field: "purpose", text: p.workstream.create.purpose },
          ]
        : []),
    ];
    const read = (r: { proposal: string }) => texts(JSON.parse(r.proposal) as PlanProposal);
    const kind = (t: { field: string; text: string }) => JSON.stringify([t.field, t.text]);
    const agents = new Set(
      this.all<{ proposal: string }>("SELECT proposal FROM team_plans WHERE run = ? AND author = 'session'", plan.run).flatMap(read).map(kind),
    );
    for (const t of read(plan))
      if (t.text && agents.has(kind(t))) this.run("INSERT OR IGNORE INTO team_plan_texts(item, field, text) VALUES (?, ?, ?)", t.item, t.field, t.text);
  }

  // ---- the owner's decisions ----

  /**
   * The owner edits the revision that is waiting: what they wrote becomes the run's next revision, in its place, and
   * is the owner's. It is checked as a proposal is. It approves nothing, and it is still the plan for the folder the
   * one before it was written for: an edit after that folder was replaced doesn't move it.
   */
  edit(plan: unknown, revision: unknown, proposal: unknown): TeamPlan {
    const written = planProposal(proposal);
    const at = this.clock();
    return this.tx(() => {
      const row = this.waiting(plan, revision);
      this.openRun(row.run);
      this.supersede(row.run, at, "any");
      const id = this.insert(row.run, { author: "owner" }, written, at);
      this.deps.runs.recordOwnerAct(row.run, "plan-edit", { plan: id, from: row.id }, at);
      this.changed = true;
      return this.must(id);
    });
  }

  /** The owner declines the revision that is waiting. Nothing is created, and the run needs a plan again. */
  decline(plan: unknown, revision: unknown): TeamPlan {
    const at = this.clock();
    return this.tx(() => {
      const row = this.waiting(plan, revision);
      this.run("UPDATE team_plans SET state = 'declined', decided_at = ? WHERE id = ? AND state = 'proposed'", at, row.id);
      this.deps.runs.recordOwnerAct(row.run, "plan-decline", { plan: row.id, revision: Number(row.revision) }, at);
      this.deps.decided?.({ run: row.run, plan: row.id, state: "declined", at });
      this.changed = true;
      return this.must(row.id);
    });
  }

  /**
   * The owner approves one revision: exactly the one named, as it was shown. In one transaction it creates the
   * workstream if the plan proposes a new one, every task with its dependencies, each task's place in the workstream
   * and its record as one of the run's tasks at the revision created. Anything that stands in the way refuses the
   * whole approval and writes nothing: a revision that is no longer the one waiting, a run that ended, a leader that
   * no longer leads, a name or an id that is taken. Approving designates nobody and offers nothing.
   */
  approve(plan: unknown, revision: unknown, under?: PlanApprovedUnder): TeamPlan {
    const at = this.clock();
    // Under a coordinator's authority nothing of it is the owner's: every history names the engine.
    const component = under ? COORDINATION : undefined;
    return this.tx(() => {
      const row = this.waiting(plan, revision);
      const run = this.openRun(row.run);
      under?.check({ run, plan: row.id, proposal: JSON.parse(row.proposal) as PlanProposal, scope: this.scopeOf(run.id) });
      // A leader's revision is approved only while the designation it was proposed under leads the run. Storage made
      // it stale when the leader changed; this is the same rule, read here.
      if (row.author === "session" && run.leader !== row.author_designation)
        throw new ClaimError("plan-stale", "The session that proposed this plan no longer leads the run. Nothing was created.");
      const proposal = JSON.parse(row.proposal) as PlanProposal;
      const conflicts = this.conflicts(run, proposal, row.folder, this.deps.review());
      if (conflicts.length) throw new ClaimError("plan-conflict", `${conflicts[0].message} Nothing was created.`);
      if (!this.deps.workstreams) throw new ClaimError("plan-conflict", "This engine can't create a plan's workstream and tasks. Nothing was created.");
      const scope = this.scopeOf(run.id);
      const org = this.deps.workstreams.ownerWithin(at, component && { kind: "system", component });
      let workstream: string;
      const ids = Object.fromEntries(proposal.tasks.map((t) => [t.key, planTaskId(run.id, t.key)]));
      let created: TaskRecord[];
      try {
        if ("existing" in proposal.workstream) workstream = proposal.workstream.existing;
        else {
          workstream = org.create(run.project, proposal.workstream.create.name);
          if (proposal.workstream.create.purpose) this.note(workstream, proposal.workstream.create.purpose, false, at);
        }
        created = this.deps.state.createWithin(this.taskInputs(run, proposal), at, component && { kind: "system", component });
        // A run led for one workstream: its tasks are delegated to that part of the project, as the owner's own
        // delegation does, so the leader's designation covers them. That is a revision of the task.
        if (scope) {
          if (!this.deps.delegate) throw new ClaimError("plan-conflict", "This engine can't delegate a plan's tasks to the leader's workstream.");
          for (const t of created) this.deps.delegate(t.id, scope, row.folder, at, component);
          created = created.map((t) => this.deps.state.task(t.id) as TaskRecord);
        }
        org.place(
          workstream,
          created.map((t) => ({ project: run.project, id: t.id, createdAt: t.createdAt, expectedTaskRevision: t.revision })),
        );
      } catch (error) {
        // The owner's paths refuse in their own words (a name taken meanwhile, a full board). Nothing was created.
        if (error instanceof ClaimError) throw error;
        if (error instanceof TaskError || (error instanceof Error && error.constructor.name === "WorkstreamError"))
          throw new ClaimError("plan-conflict", `${error.message} Nothing was created.`);
        throw error;
      }
      const byId = new Map(created.map((t) => [t.id, t]));
      for (const t of proposal.tasks)
        this.deps.runs.recordTask(run.id, {
          task: ids[t.key],
          key: t.key,
          revision: byId.get(ids[t.key])!.revision,
          agent: t.agent,
          reviewer: t.reviewer,
          needsOwner: t.ownerOnly ? ["plan"] : [],
        });
      this.run(
        "UPDATE team_plans SET state = 'approved', workstream = ?, tasks = ?, decided_at = ? WHERE id = ? AND state = 'proposed'",
        workstream,
        JSON.stringify(ids),
        at,
        row.id,
      );
      this.recordAgentText(row, ids, workstream);
      this.deps.runs.recordOwnerAct(
        row.run,
        "plan-approve",
        { plan: row.id, revision: Number(row.revision), workstream, tasks: created.length },
        at,
        under?.allowed,
      );
      org.finish();
      // The act and the bar it earns are written before anything follows from the decision: an offer to the session
      // that approved is then refused by storage, whatever makes it.
      under?.done({ run, plan: row.id, workstream, tasks: created.length });
      this.deps.decided?.({ run: row.run, plan: row.id, state: "approved", at });
      this.changed = true;
      return this.must(row.id);
    });
  }

  /** The owner writes what agents may read of a workstream to plan: its one-line purpose, and whether it is hidden from them. */
  describeWorkstream(workstream: unknown, change: { purpose?: unknown; hideFromAgents?: unknown }): PlanningWorkstream & { hiddenFromAgents: boolean } {
    if (change.hideFromAgents !== undefined && typeof change.hideFromAgents !== "boolean") throw invalid("hideFromAgents is true or false.");
    const purpose = change.purpose === undefined ? undefined : words(change.purpose, "The purpose", TEAM_LIMITS.workstreamPurposeChars, { empty: true });
    const at = this.clock();
    return this.tx(() => {
      const w = typeof workstream === "string" ? this.one<StreamRow>(`${STREAMS} WHERE w.id = ?`, workstream) : undefined;
      if (!w) throw new ClaimError("unknown", "There's no such workstream.");
      // With Team off nothing of Team's is written for the project: what agents may read to plan is part of it.
      if (this.deps.settings(w.project).team === "off") throw new ClaimError("team-off", "Team is off in this project. Nothing changed.");
      const next = { purpose: purpose ?? w.purpose ?? "", hidden: (change.hideFromAgents as boolean | undefined) ?? !!w.hidden };
      if (next.purpose !== (w.purpose ?? "") || next.hidden !== !!w.hidden) {
        this.note(w.id, next.purpose, next.hidden, at);
        this.changed = true;
        if (w.hidden && !next.hidden) this.deps.shown?.({ workstream: w.id, at });
      }
      return { id: w.id, name: w.name, purpose: next.purpose, hiddenFromAgents: next.hidden };
    });
  }

  // ---- reading, for the owner ----

  plan(id: string): TeamPlan | null {
    const row = this.one<PlanRow>("SELECT * FROM team_plans WHERE id = ?", id);
    return row ? planOf(row) : null;
  }

  /**
   * Whether approving the revision that waits would create it as things stand: what its card calls approvable, by the
   * check approval itself makes. For whoever decides beside the owner (src/team-coordination.ts), which is told that
   * something stands in the way and never what. It may pass, as when a session it names is free again.
   */
  approvable(plan: string): boolean {
    const row = this.one<PlanRow>("SELECT * FROM team_plans WHERE id = ?", plan);
    const run = row && this.deps.runs.run(row.run);
    return !!run && this.takes(planOf(row), run, this.conflictsOf(row, run, this.deps.review()));
  }

  /** A run's revisions, newest first. */
  list(run: string): TeamPlan[] {
    return this.all<PlanRow>("SELECT * FROM team_plans WHERE run = ? ORDER BY revision DESC", run).map(planOf);
  }

  /** The revision of a run that waits for the owner, or null. */
  waitingFor(run: string): TeamPlan | null {
    const row = this.one<PlanRow>("SELECT * FROM team_plans WHERE run = ? AND state = 'proposed'", run);
    return row ? planOf(row) : null;
  }

  needsPlan(run: string): boolean {
    return needsPlan(this.db, run);
  }

  /** The sessions a plan names to do its tasks: how each is listed is read just before the owner approves it, since the approval offers them their tasks. */
  named(plan: unknown): string[] {
    const row = typeof plan === "string" ? this.one<PlanRow>("SELECT * FROM team_plans WHERE id = ?", plan) : undefined;
    return row ? [...new Set((JSON.parse(row.proposal) as PlanProposal).tasks.flatMap((t) => (t.agent ? [t.agent] : [])))] : [];
  }

  /**
   * A project's workstreams with what the owner wrote for agents, hidden ones included: the owner's own list, for
   * planning. With Team off in the project it is empty, as for a project with no workstream: nothing of Team's is
   * read for it. The owner's organization (src/workstreams.ts) shows the workstreams themselves whatever the setting.
   */
  workstreams(project: string): Array<PlanningWorkstream & { state: "active" | "archived"; hiddenFromAgents: boolean }> {
    if (this.deps.settings(project).team === "off") return [];
    return this.all<StreamRow>(`${STREAMS} WHERE w.project = ? ORDER BY w.state, w.position, w.id`, project).map((w) => ({
      id: w.id,
      name: w.name,
      purpose: w.purpose ?? "",
      state: w.state,
      hiddenFromAgents: !!w.hidden,
    }));
  }

  /**
   * The card for one revision: the plan as proposed, the id each task would get, what stands in the way of approving
   * it, and each session it names as the engine can read it now. Each named session's listing is read from its
   * integration first, outside any transaction; the rest is read from the ledger as it stands.
   */
  async card(plan: unknown): Promise<PlanCard> {
    const first = typeof plan === "string" ? this.plan(plan) : null;
    if (!first) throw new ClaimError("unknown", "There's no such plan.");
    const asked: Asked = { listings: new Map(), folders: new Map() };
    await this.ask(first, asked);
    return this.cardNow(first.id, asked);
  }

  /**
   * A run's plans for the owner's page: whether it needs one, every revision, and the card of the one that waits.
   * What the ledger holds is read once, after the last session was asked for, so the list and the card can't
   * contradict each other. A leader can replace its proposal while sessions are being asked for: those the new one
   * names are then asked for too, and so is the folder of one it now names to do a task, up to PLAN_READ_ROUNDS
   * times. A session still not asked for reads as one that couldn't be checked.
   */
  async ofRun(run: string): Promise<{ run: string; needsPlan: boolean; plans: TeamPlan[]; card: PlanCard | null }> {
    const asked: Asked = { listings: new Map(), folders: new Map() };
    for (let round = 0; round < PLAN_READ_ROUNDS; round++) {
      const waiting = this.waitingFor(run);
      if (!waiting || !(await this.ask(waiting, asked))) break;
    }
    // From here nothing is awaited.
    const waiting = this.waitingFor(run);
    return { run, needsPlan: this.needsPlan(run), plans: this.list(run), card: waiting ? this.cardNow(waiting.id, asked) : null };
  }

  /**
   * Asks, outside any transaction, what one reading of a plan's card hasn't asked yet: each session's integration
   * for the session as it is now, and of a session that is to do a task whether a look at the folders it is at work
   * in could be made, the one it is listed in among them. An offer to it waits for such a look. No folder is looked
   * at for a session that only reviews. The looks are waited for together, after the last listing. False when there
   * was nothing left to ask.
   */
  private async ask(plan: TeamPlan, asked: Asked): Promise<boolean> {
    const unlisted = sessionsOf(plan).filter((session) => !asked.listings.has(session));
    const unlooked = this.deps.workFolder ? [...workersOf(plan)].filter((session) => !asked.folders.has(session)) : [];
    if (!unlisted.length && !unlooked.length) return false;
    for (const session of unlisted) {
      const principal = principalOf(session);
      let listing: SessionListing = { unavailable: true };
      try {
        if (this.deps.sessionNow) listing = await this.deps.sessionNow(principal, principal.agent);
      } catch {}
      asked.listings.set(session, listing);
    }
    await Promise.all(
      unlooked.map(async (session) => {
        const listing = asked.listings.get(session);
        const listed = listing && "workspace" in listing ? listing.workspace : null;
        // Noted before it is asked, so another round doesn't ask again.
        asked.folders.set(session, undefined);
        try {
          asked.folders.set(session, await this.deps.workFolder?.(session, listed));
        } catch {}
      }),
    );
    return true;
  }

  /** The card of one revision as the ledger stands, with each named session's listing as it was read before. */
  private cardNow(plan: string, { listings, folders }: Asked): PlanCard {
    const stored = this.one<PlanRow>("SELECT * FROM team_plans WHERE id = ?", plan) as PlanRow;
    const row = planOf(stored);
    const sessions = sessionsOf(row);
    const run = this.deps.runs.run(row.run) as TeamRun;
    const settings = this.deps.settings(run.project);
    const scope = this.scopeOf(run.id);
    const proposal = row.proposal;
    const review = this.deps.review();
    const existing = "existing" in proposal.workstream ? this.one<StreamRow>(`${STREAMS} WHERE w.id = ?`, proposal.workstream.existing) : undefined;
    const notes: PlanConflict[] = [];
    // Each named reviewer against the session named to do the same task, by the review's own separation rule: what
    // the review would refuse once the work is proposed, the card says now. `unable` is the same, said to the session.
    const unable = new Map<string, string[]>();
    for (const t of proposal.tasks) {
      if (!t.agent || !t.reviewer) continue;
      const { independence, refused } = review.separate(t.reviewer, t.agent, settings.reviewSeparation);
      if (!refused) continue;
      // Its own work: said once, as a note on the task.
      if (t.agent === t.reviewer) {
        notes.push({
          code: "own-review",
          key: t.key,
          message: `Task ${t.key} names the same session to do it and to review it. A session can't review its own work.`,
        });
        continue;
      }
      const pair = `Task ${t.key} names ${t.agent} to do it and ${t.reviewer} to review it`;
      const [code, message, said] =
        refused === "separation-unknown"
          ? [
              "review-separation-unknown",
              `${pair}. Agent Connector can't tell now whether the two are independent, and refuses that review until it can.`,
              `Agent Connector can't tell now whether it is independent of ${t.agent}, so it can't review ${t.key} yet.`,
            ]
          : independence === "none"
            ? [
                "review-separation",
                `${pair}, and one of the two works for the other. That review would be refused.`,
                `It can't review ${t.key}: it works for ${t.agent}, which is named to do it, or ${t.agent} works for it.`,
              ]
            : [
                "review-separation",
                `${pair}, on the same integration. This project requires a reviewer from another integration, so that review would be refused.`,
                `It can't review ${t.key}: this project requires a reviewer from another integration than the one ${t.agent} is on, which is named to do it.`,
              ];
      notes.push({ code, key: t.key, message });
      unable.set(t.reviewer, [...(unable.get(t.reviewer) ?? []), said]);
    }
    if (existing?.hidden && existing.project === run.project)
      notes.push({ code: "workstream-hidden", message: `The plan names "${existing.name}", which you hid from agents.` });
    // The exact name is refused (`conflicts`). One that differs only in case or spaces would be a second of the same,
    // which matters where agents name workstreams too.
    const wanted = settings.organize !== "off" && "create" in proposal.workstream && row.state === "proposed" ? proposal.workstream.create.name : null;
    const alike = wanted === null ? undefined : this.sameName(run.project, wanted);
    if (alike && alike.name !== wanted)
      notes.push({
        code: "workstream-alike",
        message: `The plan makes a workstream named "${wanted}", and "${alike.name}" is active here already. To use that one, edit the plan and choose it.`,
      });
    const observed = review.observed(sessions);
    // The checks claim_task and review_task make of a session, in their order (docs/team.md, "The card"): the
    // dispatcher's, then the claim's or the review's. Each is asked of the function that makes it.
    const facts = sessions.map((session): PlanSessionFacts => {
      const principal = principalOf(session);
      const read = listings.get(session);
      const listing: SessionListing = read === undefined ? { unavailable: true } : read;
      const listed = listing === null ? "no" : "unavailable" in listing ? "unknown" : "yes";
      const workspace = listing && "workspace" in listing ? listing.workspace : null;
      const placed = review.placed(workspace);
      const inProject = listed === "yes" && placed !== undefined ? placed === run.project : null;
      const unplaced = listed === "unknown" || placed === undefined;
      const accessRevoked = !this.deps.access(principal, principal.agent);
      const evidence = observed.get(session) ?? { connections: [], record: null };
      const seen = identitiesOf(evidence);
      const { trust, at: trustAt, from: trustFrom } = seen[0] ?? { trust: null, at: null, from: null };
      const connected = evidence.connections.length > 0;
      // `likely` is what is known. Without a connection the next call can come at any, whatever the last one came at.
      const likely = seen.length ? seen.map((i) => i.trust) : ANY_TRUST;
      const possible = connected ? likely : [...new Set([...likely, ...ANY_TRUST])];
      /** One answer for every identity known, or `otherwise` where they differ. */
      const agreed = <T, U>(ask: (trust: TrustLevel) => T, otherwise: U): T | U => {
        const answers = new Set(likely.map(ask));
        return answers.size === 1 ? ([...answers][0] as T) : otherwise;
      };
      const does = proposal.tasks.filter((t) => t.agent === session).map((t) => t.key);
      const reviews = proposal.tasks.filter((t) => t.reviewer === session).map((t) => t.key);
      const role = agreed((t) => review.reviewing({ ...principal, workspace }, t, placed ?? null, run.project, scope), "unknown" as const);
      const reviewRole = unplaced && role !== "none" ? "unknown" : role;
      const verdictWouldCount = trust === null ? null : agreed((t) => review.counts(t, settings), null);
      const cannotActYet: string[] = [];
      const cannotTell: string[] = [];
      /**
       * A refusal that can depend on the identity a call comes at. At every one it could come at: it couldn't act. At
       * some: which. That is still said as a reason it couldn't act when it is the one its last call on record came at.
       */
      const refusal = (ask: (trust: TrustLevel) => string | null, say: (words: string) => string) => {
        const refused = possible.flatMap((t) => {
          const words = ask(t);
          return words === null ? [] : [{ trust: t, words }];
        });
        if (!refused.length) return;
        const certain = refused.length === possible.length;
        const last = connected ? undefined : refused.find((r) => r.trust === trust);
        if (certain && (last || new Set(refused.map((r) => r.words)).size === 1)) cannotActYet.push(`It ${say((last ?? refused[0]).words)}`);
        else for (const r of refused) (certain || r === last ? cannotActYet : cannotTell).push(`At ${r.trust} identity it ${say(r.words)}`);
      };
      if (trust === null)
        cannotTell.push(
          "It isn't connected now, and Agent Connector has no record of a call from it in the last 90 days, so how well its identity is established isn't known.",
        );
      else if (!connected)
        cannotTell.push(
          `It isn't connected now. This card goes by its last call on record, which came at ${trust} identity. How well its identity is established is checked again when it connects.`,
        );
      else if (seen.length > 1) {
        const said = seen.map((i) => i.trust).join(" and ");
        const gone = seen.find((i) => i.from === "record");
        cannotTell.push(
          gone
            ? `Its last call on record came at ${gone.trust} identity, later than any connection it holds now was checked. Its next call could come at any of these: ${said}.`
            : `It is connected more than once, at ${said} identity. Which connection its next call comes over isn't known.`,
        );
      }
      const { record } = evidence;
      const trustNote =
        connected && record && seen.every((i) => !meetsTrust(i.trust, record.trust))
          ? `Its last call on record came at ${record.trust} identity. The connection it holds now is at ${trust} identity, and its next call is decided by that.`
          : null;
      if (listed === "no") cannotActYet.push("Its agent doesn't list this session now.");
      if (listed === "unknown") cannotActYet.push("Agent Connector couldn't check this session now.");
      if (inProject === false) cannotActYet.push("It isn't in this project now.");
      if (placed === undefined)
        cannotTell.push("Its agent lists it, but which project it is in couldn't be read now, so whether it could act here isn't known.");
      if (accessRevoked) cannotActYet.push("Its access to Agent Connector is revoked.");
      for (const [name, act, keys] of [
        ["claim_task", "claim", does],
        ["review_task", "review", reviews],
      ] as const) {
        if (!keys.length) continue;
        const tool = this.deps.offered(principal.agent, name);
        if (!tool)
          cannotActYet.push(`It isn't offered ${name}, so it can't ${act} ${keys.join(", ")}. Which tools a session has is set by how its agent connects.`);
        else
          refusal(
            (t) => (meetsTrust(t, tool.requiredTrust) ? null : tool.requiredTrust),
            (needed) => `couldn't ${act} ${keys.join(", ")}: ${name} needs ${needed} identity.`,
          );
      }
      if (does.length)
        refusal(
          (t) => review.claiming(session, settings, t),
          (words) => `couldn't claim a task now. claim_task would answer: ${words}`,
        );
      if (reviews.length) {
        if (reviewRole === "none") cannotActYet.push("It isn't designated to review here. Approving the plan designates nobody.");
        if (reviewRole === "unknown")
          cannotTell.push(
            `It is designated to review here. ${unplaced ? "Whether it could use that from where it is now couldn't be checked." : "Whether it could use that depends on the identity its call comes at."}`,
          );
        // Where it isn't in the project or has no access, that is said above and is the reason.
        if (reviewRole === "not-usable" && inProject && !accessRevoked)
          cannotActYet.push(
            "It is designated to review here, but couldn't use that now: Agent Connector can't verify the folder it is in as the one it was designated for.",
          );
      }
      // Only of a session the plan names to do a task: no folder is looked at for a review.
      const folder = does.length ? folders.get(session) : null;
      if (folder) cannotActYet.push(folder);
      cannotActYet.push(...(unable.get(session) ?? []));
      return {
        session,
        does,
        reviews,
        listed,
        inProject,
        accessRevoked,
        trust,
        trustAt,
        trustFrom,
        trustNote,
        reviewRole,
        reviewerDesignated: reviewRole === "usable",
        verdictWouldCount,
        cannotActYet,
        cannotTell,
      };
    });
    const conflicts = this.conflictsOf(stored, run, review);
    return {
      plan: row,
      run,
      workstream:
        "existing" in proposal.workstream
          ? { kind: "existing", id: proposal.workstream.existing, name: existing && existing.project === run.project ? existing.name : null }
          : { kind: "create", ...proposal.workstream.create },
      taskIds: Object.fromEntries(proposal.tasks.map((t) => [t.key, planTaskId(run.id, t.key)])),
      sessions: facts,
      notes,
      conflicts,
      approvable: this.takes(row, run, conflicts),
      notKnown: PLAN_CARD_NOT_KNOWN,
    };
  }

  // ---- helpers ----

  /** What stands in the way of a revision that waits. One that is decided, or whose run ended, has nothing to conflict with. */
  private conflictsOf(row: PlanRow, run: TeamRun, review: PlanReviewReadings): PlanConflict[] {
    return row.state === "proposed" && run.state !== "ended" ? this.conflicts(run, JSON.parse(row.proposal) as PlanProposal, row.folder, review) : [];
  }

  /** Whether a revision can be approved: it waits, nothing stands in its way, and an agent's was proposed by who leads the run now. */
  private takes(plan: TeamPlan, run: TeamRun, conflicts: readonly PlanConflict[]): boolean {
    return plan.state === "proposed" && run.state !== "ended" && conflicts.length === 0 && (plan.author === "owner" || run.leader === authorDesignation(plan));
  }

  /**
   * What stands in the way of creating a plan as it is written, read from the ledger as it stands: the workstream it
   * names, the name it proposes, and the ids its tasks would take. Whether a create would be refused is asked of the
   * module that creates (createRefusal), never worked out here, so a card without conflicts is one approval takes.
   * For the owner only: no agent is told any of it.
   */
  private conflicts(run: TeamRun, proposal: PlanProposal, folder: string | null, review: PlanReviewReadings): PlanConflict[] {
    const found: PlanConflict[] = [];
    if (executionMode(this.db, run.project) === "workstreams") {
      for (const t of proposal.tasks) {
        if (t.agent && t.agent === t.reviewer) found.push({ code: "independent-review", key: t.key, message: "Choose an independent reviewer." });
        for (const session of [t.agent, t.reviewer])
          if (session)
            try {
              assertParticipant(this.db, run.id, session);
            } catch (error) {
              if (!(error instanceof ClaimError)) throw error;
              found.push({ code: error.code, key: t.key, message: error.message });
            }
      }
    }
    const scope = this.scopeOf(run.id);
    // Who approved a plan of this workstream as its coordinator takes no part in it: storage refuses the task that names it.
    for (const t of proposal.tasks)
      if ([t.agent, t.reviewer].some((session) => session && this.approvedFor(run.project, scope, session)))
        found.push({
          code: "apart",
          key: t.key,
          message: "A session it names approved a plan of this workstream as the project's coordinator, so it takes no part in it. Choose another.",
        });
    if ("existing" in proposal.workstream) {
      const w = this.one<StreamRow>(`${STREAMS} WHERE w.id = ?`, proposal.workstream.existing);
      if (!w || w.project !== run.project) found.push({ code: "workstream-unknown", message: "The plan names a workstream that isn't one of this project's." });
      else if (w.state !== "active") found.push({ code: "workstream-archived", message: `The plan names "${w.name}", which is archived.` });
      else if (scope && w.id !== scope)
        found.push({ code: "workstream-scope", message: `This run's leader leads one workstream, and the plan names another ("${w.name}").` });
    } else if (scope) {
      found.push({ code: "workstream-scope", message: "This run's leader leads one workstream, so its plan can't create another." });
    } else {
      const name = proposal.workstream.create.name;
      const refused = this.deps.workstreams?.createRefusal(run.project, name);
      if (refused?.code === "name-taken") found.push({ code: "workstream-name", message: `An active workstream in this project is already named "${name}".` });
      else if (refused) found.push({ code: "workstream-refused", message: refused.message });
    }
    // A run led for one workstream has its tasks delegated there: refused while the project's folder isn't the one the
    // plan was written for. Read in the approving transaction too, and again as each task is delegated.
    const undelegable = scope ? review.delegable(run.project, folder) : null;
    if (undelegable) found.push(undelegable);
    const taken = proposal.tasks.filter((t) => this.deps.state.task(planTaskId(run.id, t.key)) !== null);
    for (const t of taken) {
      const id = planTaskId(run.id, t.key);
      found.push({ code: "task-id", key: t.key, message: `A task with the id ${id} exists already. Change the key ${t.key}.` });
    }
    // Whatever else the board's own create would refuse: no room for them all, or a text it doesn't take.
    const refused = taken.length ? null : this.deps.state.createRefusal(this.taskInputs(run, proposal));
    if (refused) found.push({ code: "tasks-refused", message: refused });
    return found;
  }

  /** The active workstream of a project whose name is the same but for case, spaces or how its letters are written. */
  private sameName(project: string, name: string): StreamRow | undefined {
    const key = initiativeKey(name);
    return this.all<StreamRow>(`${STREAMS} WHERE w.project = ? AND w.state = 'active'`, project).find((w) => initiativeKey(w.name) === key);
  }

  /** A plan's tasks as the owner's create takes them: the ids they get, and their dependencies as those ids. */
  private taskInputs(run: TeamRun, proposal: PlanProposal) {
    return proposal.tasks.map((t) => ({
      id: planTaskId(run.id, t.key),
      title: t.title,
      objective: t.objective,
      acceptance: t.acceptance,
      dependencies: t.dependencies.map((d) => planTaskId(run.id, d)),
      project: run.project,
    }));
  }

  /** The revision named, when it is the one waiting for the owner; otherwise a refusal that says why nothing changes. */
  private waiting(plan: unknown, revision: unknown): PlanRow {
    const row = typeof plan === "string" ? this.one<PlanRow>("SELECT * FROM team_plans WHERE id = ?", plan) : undefined;
    if (!row) throw new ClaimError("unknown", "There's no such plan.");
    if (!Number.isSafeInteger(revision) || revision !== Number(row.revision))
      throw new ClaimError("plan-changed", "That isn't the revision you were shown. Reload the plan and decide on what is there now.");
    if (row.state === "proposed") return row;
    const why: Record<Exclude<TeamPlanState, "proposed">, string> = {
      approved: "This plan is approved already. Nothing changed.",
      declined: "This plan was declined. Nothing changed.",
      superseded: "A newer revision of this plan replaced this one. Nothing changed. Reload the plan.",
      stale: "This plan no longer stands: the run's leader changed or the run ended. Nothing changed.",
    };
    throw new ClaimError(`plan-${row.state}`, why[row.state]);
  }

  private openRun(id: string): TeamRun {
    const run = this.deps.runs.run(id);
    if (!run || run.state === "ended") throw new ClaimError("run-ended", "That run has ended. Nothing changed.");
    const settings = this.deps.settings(run.project);
    if (settings.team === "off" || settings.mode === "off") throw new ClaimError("team-off", "Team is off in this project. Nothing changed.");
    return run;
  }

  /** The part of its project a run was started for: '' is the whole project, otherwise a workstream's id. */
  private scopeOf(run: string): string {
    return this.one<{ leader_scope: string }>("SELECT leader_scope FROM team_runs WHERE id = ?", run)?.leader_scope ?? "";
  }

  /** Whether a session approved a plan of the workstream under the project coordinator's authority (src/team-coordination-schema.ts). */
  private approvedFor(project: string, workstream: string, session: string): boolean {
    return !!this.one("SELECT 1 FROM team_coordination_approvals WHERE project = ? AND workstream = ? AND session = ?", project, workstream, session);
  }

  private approved(run: string): boolean {
    return !!this.one("SELECT 1 FROM team_plans WHERE run = ? AND state = 'approved'", run);
  }

  /** Whether a revision the owner wrote waits for the owner's decision. */
  private ownerWaiting(run: string): boolean {
    return !!this.one("SELECT 1 FROM team_plans WHERE run = ? AND state = 'proposed' AND author = 'owner'", run);
  }

  /**
   * The revision that waits gives way to a newer one. The owner's edit replaces whatever waits. A leader's proposal
   * replaces only a leader's: a revision the owner wrote is never replaced by an agent's call, and the one-waiting
   * index would refuse the insert that followed.
   */
  private supersede(run: string, at: number, written: "session" | "any") {
    this.run(
      `UPDATE team_plans SET state = 'superseded', reason = 'newer-revision', decided_at = ?
        WHERE run = ? AND state = 'proposed'${written === "session" ? " AND author = 'session'" : ""}`,
      at,
      run,
    );
  }

  private insert(run: string, author: { author: "owner" } | { author: "session"; session: string; designation: string }, proposal: PlanProposal, at: number) {
    const id = randomUUID();
    // The folder the plan is written for, recorded with it: the designation it could be read from can end and go.
    const folder =
      author.author === "session"
        ? this.one<{ folder: string | null }>("SELECT scope_identity AS folder FROM work_designations WHERE id = ?", author.designation)?.folder
        : this.one<{ folder: string | null }>("SELECT folder FROM team_plans WHERE run = ? ORDER BY revision DESC LIMIT 1", run)?.folder;
    const next = Number(this.one<{ n: number }>("SELECT coalesce(max(revision), 0) + 1 AS n FROM team_plans WHERE run = ?", run)!.n);
    this.run(
      `INSERT INTO team_plans(id, run, revision, state, author, author_session, author_designation, proposal, folder, proposed_at)
       VALUES (?, ?, ?, 'proposed', ?, ?, ?, ?, ?, ?)`,
      id,
      run,
      next,
      author.author,
      author.author === "session" ? author.session : null,
      author.author === "session" ? author.designation : null,
      JSON.stringify(proposal),
      folder ?? null,
      at,
    );
    return id;
  }

  private note(workstream: string, purpose: string, hidden: boolean, at: number) {
    this.run(
      `INSERT INTO team_workstream_notes(workstream, purpose, hidden, updated_at) VALUES (?, ?, ?, ?)
       ON CONFLICT(workstream) DO UPDATE SET purpose = excluded.purpose, hidden = excluded.hidden, updated_at = excluded.updated_at`,
      workstream,
      purpose,
      hidden ? 1 : 0,
      at,
    );
  }

  private must(id: string): TeamPlan {
    return planOf(this.one<PlanRow>("SELECT * FROM team_plans WHERE id = ?", id) as PlanRow);
  }

  private one<T = unknown>(sql: string, ...params: Array<string | number | null>): T | undefined {
    return this.db.prepare(sql).get(...params) as unknown as T | undefined;
  }

  private all<T>(sql: string, ...params: Array<string | number | null>): T[] {
    return this.db.prepare(sql).all(...params) as unknown as T[];
  }

  private run(sql: string, ...params: Array<string | number | null>) {
    this.db.prepare(sql).run(...params);
  }

  /** Set when a transaction of this module's own records a change the owner's pages show. */
  private changed = false;

  /** One immediate transaction, or the caller's own when it is already in one. The pages are told after a commit. */
  latestPlan(run: string) {
    return (
      this.one<{ revision: number; state: TeamPlan["state"] }>("SELECT revision,state FROM team_plans WHERE run=? ORDER BY revision DESC LIMIT 1", run) ?? null
    );
  }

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

/** How many times one read of a run's plans asks for sessions, while the waiting plan keeps changing under it. */
const PLAN_READ_ROUNDS = 3;

/** The sessions a plan names, each once. */
/**
 * What one reading of a plan's card asked: each session as its client lists it, and of each that is to do a task what
 * stops a look at its folders (null: nothing; undefined: it couldn't be told).
 */
type Asked = { listings: Map<string, SessionListing>; folders: Map<string, string | null | undefined> };

/** The sessions a plan names to do a task. */
const workersOf = (plan: TeamPlan): ReadonlySet<string> => new Set(plan.proposal.tasks.flatMap((t) => (t.agent ? [t.agent] : [])));

const sessionsOf = (plan: TeamPlan) => [...new Set(plan.proposal.tasks.flatMap((t) => [t.agent, t.reviewer]).filter((s): s is string => !!s))].sort();

const authorDesignation = (plan: TeamPlan) => (plan.author === "owner" ? null : plan.author.designation);

/** Names a session for its integration's listing and the access record only: no trust is claimed or used. */
function principalOf(session: string): AgentSessionPrincipal {
  const m = SESSION_KEY.exec(session) as RegExpExecArray;
  return { kind: "agent-session", agent: m[1], sessionId: m[2], workspace: null, evidence: [], trust: "routing" };
}
