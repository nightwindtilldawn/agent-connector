// Shared Working State, increment 2 (docs/working-state-claiming.md): agents claim ready tasks in their own project,
// report progress and propose completion, under the owner's per-project setting: Off (the default), Ask or Allow.
//
// A claim lets its session write notes, its claim's progress and completion proposals for that one task. It grants
// nothing else. Every decision runs in one write transaction that first settles what is already due (lapse, expiry,
// revoked access), then rechecks the caller's authorization, and commits with its event, audit entry, idempotency
// record and rate charge, refusals included. A revocation ends its subject's claims inside the revocation's own
// transaction. Storage enforces what no code path may skip: at most one active claim per task, and an ended claim, a
// decided request or a decided proposal never changes again (migration 18). Only an acceptance policy sets a task
// done; this increment's one policy is the owner's confirmation.
//
// Increment 3 (docs/working-state-teams.md §2) adds designations: the owner's grant, to one session in one project,
// of a fixed set of working-state actions. They are decided here too, in the same transactions, and grant nothing
// that increment 2 checks: claiming, reporting and releasing are the same for a session with or without one.
//
// Team (docs/adr/0007-team-coordination-loop.md) adds what holds only for the tasks of an approved plan while its run
// hasn't ended and the project's team setting is on: src/team-work.ts decides it, inside these same transactions.
import { createHash, randomUUID } from "node:crypto";
import type { Db } from "./db.ts";
import { askBefore, askFirst, readTransaction } from "./transaction.ts";
import { AuditLog } from "./messaging/audit.ts";
import type { RevocationObserver } from "./messaging/access.ts";
import { type AgentSessionPrincipal, meetsTrust, type Principal, sessionKey, type TrustLevel } from "./messaging/principal.ts";
import {
  ACCEPTANCE_POLICIES,
  AGENT_WRITE_MODES,
  BOARD_COLUMNS,
  type AcceptancePolicy,
  type AgentWriteMode,
  type Board,
  type BoardColumn,
  type BoardTask,
  type ClaimBasis,
  type ClaimLimits,
  type ClaimRequestView,
  type ClaimState,
  type ClaimView,
  type ScopeRequest,
  type RoleScopes,
  type DesignationCandidate,
  type DesignationEndReason,
  type DesignationState,
  type DesignationView,
  type CompletionReport,
  type EndedClaimView,
  type NoteView,
  OFFER_POLICIES,
  type OfferPolicy,
  type OfferState,
  OVERSEE_LIMITS,
  type LeaderUntold,
  type OverseenTask,
  type ProgressReport,
  type ProjectUpdates,
  type ProjectWorkSettings,
  type ProposalView,
  type ReportedEvidence,
  REVIEW_SEPARATIONS,
  REVIEW_TRUSTS,
  type Review,
  type ReviewSeparation,
  type ReviewView,
  type ReviewTrust,
  type TaskEvidence,
  type TaskInput,
  type TaskRecord,
  type TaskContext,
  ORGANIZE_MODES,
  TEAM_MODES,
  type OrganizeMode,
  type TeamMode,
  type PlanRun,
  type TeamTaskView,
  type TeamUpdates,
  type WaitingLoop,
} from "./api-types.ts";
import {
  COORDINATION,
  type LeaderRunView,
  NO_PLAN_REQUEST,
  type PlanCaller,
  type PlanRequestArgs,
  type PlanReviewReadings,
  type PlanText,
} from "./team-plans.ts";
import { ownerAnswered, replyArrived, replyFailed, replyReceipt, reportedBlocked, unsettledReplies } from "./team-blockers.ts";
import { type HandoffReading, handedOver } from "./team-handoffs.ts";
import { type ReviewHistory, reviewHistory, rulingOn, type VerdictRuling } from "./team-review-history.ts";
import {
  beginWait,
  CHECKS_RUNNING,
  hasWaited,
  IF_YOU_WAIT,
  type ChecksSeen,
  type ChecksSource,
  type ChecksUnknown,
  dueBy,
  endWait,
  followed,
  lookedAt,
  NOTED_WAIT,
  openWait,
  seenChecks,
  stillRunning,
  WAIT_KINDS,
  WAIT_LIMITS,
  type WaitKind,
  waitsOf,
} from "./team-waits.ts";
import { TeamOwed } from "./team-owed.ts";
import { type Allowed, approvedRunTaskOf } from "./team-runs.ts";
import { type Asked, type Owed, owes, type Stop } from "./team-owes.ts";
import { runUpdates, updatesOf } from "./team-updates.ts";
import {
  type FoldersLooked,
  type ReviewerStop,
  TEAM_RULE,
  type TeamCauses,
  type TeamFolders,
  TeamWork,
  type TeamWorkHost,
  type TurnLogs,
} from "./team-work.ts";
import type { LeaderRounds } from "./team-review-rounds.ts";
import { lastEndedTurn, lastTurn } from "./turn-records.ts";
import { executionError, executionMode, requireTarget, targetEpoch, type ExecutionTarget } from "./team-execution.ts";
import { ClaimError } from "./working-errors.ts";
import { waitingLoops } from "./working-loops.ts";
import { type OfferContact, type OfferRow, type ReservationReading, reserved, WorkOffers } from "./working-offers.ts";
import { storedReview, WorkReviews, type ReviewRow } from "./working-reviews.ts";
import { actionTrust, exclusivityConflict, grantedActions, roleTemplate, roleTemplates, teamAction } from "./working-roles.ts";
import {
  agentText,
  completionReport,
  failedAcceptance,
  progressReport,
  REPORT_LIMITS,
  ReportError,
  storedCompletionReport,
  storedProgressReport,
} from "./working-reports.ts";
import { evidenceWith, TASK_LIMITS, TaskError, taskInput, type WorkingState } from "./working-state.ts";

export { grantedActions, OVERSEE_LIMITS };

/** A text cut to at most `max` characters, one per code point as a report's text is counted, so no character is split. */
function cutTo(text: string, max: number): { text: string; cut: boolean } {
  if (text.length <= max) return { text, cut: false };
  const characters = [...text];
  return characters.length <= max ? { text, cut: false } : { text: characters.slice(0, max).join(""), cut: true };
}

/** Per-project defaults (docs/working-state-claiming.md, "Configurable defaults"). The owner can change each. */
export const DEFAULT_CLAIM_LIMITS: Readonly<ClaimLimits> = Object.freeze({
  claimsPerSession: 3,
  pendingRequestsPerSession: 3,
  requestExpiresAfterMs: 24 * 60 * 60_000,
  lapseAfterMs: 24 * 60 * 60_000,
  noteChars: 1000,
  notesPerClaim: 50,
  evidencePerProposal: TASK_LIMITS.evidence,
  writesPerMinute: 10,
  offerExpiresAfterMs: 24 * 60 * 60_000,
  pendingOffersPerLeader: 10,
  heldOffersPerLeader: 3,
  reviewLapsesAfterMs: 24 * 60 * 60_000,
  verdictsPerClass: 3,
  workstreamsPerDay: 20,
});

/** The bounds a changed limit must stay within. */
const LIMIT_BOUNDS: Record<keyof ClaimLimits, [number, number]> = {
  claimsPerSession: [1, 50],
  pendingRequestsPerSession: [1, 50],
  requestExpiresAfterMs: [60_000, 30 * 24 * 60 * 60_000],
  lapseAfterMs: [60_000, 30 * 24 * 60 * 60_000],
  noteChars: [100, 10_000],
  notesPerClaim: [1, 1000],
  evidencePerProposal: [1, TASK_LIMITS.evidence],
  writesPerMinute: [1, 600],
  offerExpiresAfterMs: [60_000, 30 * 24 * 60 * 60_000],
  pendingOffersPerLeader: [1, 50],
  heldOffersPerLeader: [1, 50],
  reviewLapsesAfterMs: [60_000, 30 * 24 * 60 * 60_000],
  verdictsPerClass: [1, 20],
  workstreamsPerDay: [0, 500],
};

/**
 * What a claim still takes once it has every note it may (`notesPerClaim`), or finished work could never be handed in:
 * a report that says how the claim now stands. That is a completion proposal, a blocker and the return from one, and the
 * end of a background wait. `standing`: how many more reports it takes of any of these, enough for two blockers, the
 * return from each and the end of a wait. `proposals`: how many it takes after those, for a completion proposal alone,
 * so blockers can't use up the room for the work itself: a first proposal and four corrections, which is more than the
 * two sent back in a row that make a task the owner's.
 */
export const NOTES_AT_CAP = Object.freeze({ standing: 5, proposals: 5 });

/** How long refusals with no task, and policy decisions no retained event links to, are kept. */
export const UNLINKED_RETENTION_MS = 90 * 24 * 60 * 60_000;
const RATE_WINDOW_MS = 60_000;
const NOTES_SHOWN = 5;
const ENDED_SHOWN = 3;
const REVIEWS_SHOWN = 200;
/** A designated session's sighting is recorded once the last recorded one is this old: "last seen" is kept to the minute. */
const SEEN_RECORDED_AFTER_MS = 60_000;
const ENGINE_ACTOR: Actor = { kind: "engine", component: "working-claims" };

export { ClaimError };

export interface ClaimDeps {
  scopeIdentity?: (project: string) => string | null;
  scopeProject?: (folder: string | null) => string | null;
  /** Whether the session may act now. With `observeRevocations`, due effects are applied before a revocation. */
  access: {
    check(principal: AgentSessionPrincipal, integration: string): { ok: true } | { ok: false; reason: string };
    observeRevocations?(observer: RevocationObserver): void;
  };
  /** The project a session's folder is placed in now, by id, or null. Read at every decision, never cached. */
  projectOf: (workspace: string | null) => string | null;
  /**
   * The same for everything that is Team's (Projects.onlyProject): null when the folder is in no project, undefined
   * when that can't be told, also because another project may have a say. `projectOf` may then answer the project
   * around it, or none. A designation that is part
   * of Team is shown to a session and usable by it only where this names the designation's own project. Without it no
   * such designation can be used.
   */
  projectNow?: (workspace: string | null) => string | null | undefined;
  /**
   * A session as its integration sees it now, for an owner's approval or designation: its folder; null when it isn't
   * eligible; or `unavailable` when that can't be told now, which is not a verdict on the session.
   */
  sessionNow?: (principal: AgentSessionPrincipal, integration: string) => Promise<SessionNow>;
  /**
   * Whether a session is one its own source finds eligible now, read without waiting (SessionSource.openNow): its
   * folder where it is, false where it is closed or gone, undefined where that can't be told now or the source has
   * no such reading. For the one look that can be made inside a write. What can't be told is never taken as open.
   */
  openNow?: (session: string) => { workspace: string | null } | false | undefined;
  /**
   * The sessions the integrations list now, each with the folder its integration reports: what the owner's picker is
   * drawn from. Sessions that take no part in messaging (subordinate ones) aren't among them.
   */
  sessionsListed?: () => Promise<ListedSession[]>;
  /**
   * Messaging's contact rules, for a leader's offer (src/messaging/contact.ts): whether one session may signal
   * another now, read from records, and both sessions' place in the session hierarchy. Without it no leader's offer
   * is let through.
   */
  contact?: OfferContact;
  /**
   * Whether two sessions are in an owning or subordinate relation, as the ledger's session hierarchy knows now
   * (hierarchyRelation, src/working-reviews.ts): a reviewer must be in none with any session that held the task.
   * `unknown` is not a verdict. Without it no review is let through.
   */
  related?: (a: string, b: string) => "none" | "related" | "unknown";
  /**
   * The connections a session holds now, by the identity each was established at and when that was last checked: its
   * live grants (Grants.held), under which its next call would be decided. For a plan's card. Without it no session
   * reads as connected.
   */
  connections?: (session: string) => ReadonlyArray<{ trust: TrustLevel; at: number }>;
  /**
   * Session organization (src/organize.ts): `answer` runs inside this module's agent write; `again` refuses a repeated
   * call whose caller may no longer make it. Without it sessions aren't organized.
   */
  organization?: {
    answer(caller: AgentCaller, project: string | null, args: Record<string, unknown>, at: number): AgentOutcome;
    again(caller: AgentCaller, project: string | null, args: Record<string, unknown>): void;
    /** Another folder stands at the project's path. */
    replaced(project: string, at: number): void;
  };
  /**
   * Team runs (src/team-runs.ts), told inside this module's transaction when the owner replaces a designation, so a
   * run it leads is handed to the new one in the same decision. Called with the designations about to end as
   * replaced; its answer is called with the one that replaced them. Without it no run exists to tell.
   */
  team?: {
    matchesTarget?(target: ExecutionTarget, session: string): boolean;
    replacing(designations: readonly string[]): (by: string, at: number, allowed?: Allowed) => void;
    /** The owner names a run's leader. Refuses one the run can't take. Joins this module's transaction. */
    setLeader(run: unknown, designation: string, allowed?: Allowed): unknown;
  };
  /**
   * Team work (src/team-work.ts): what the engine does by itself for the tasks an approved plan created, inside this
   * module's transactions. `completed` is told in the transaction in which a task became done, by anyone, with the
   * revision it had: a run's task keeps its place in its run, and the last one ends it (TeamRuns.taskCompleted).
   * `causes` is where it raises what a wake-up is for; without it nothing is raised. `logs` is how an attempt to
   * complete by the project's rule reads the agents' logs; without it the turn history is never current, so nothing
   * completes by the rule. `failed` is told of an error in what the engine does by itself between calls: it is tried
   * again at the next housekeeping pass.
   * Without `teamWork` the engine does nothing by itself for a run's task, and the restrictions still hold.
   */
  teamWork?: {
    completed?: (task: string, from: number, at: number) => unknown;
    causes?: TeamCauses;
    logs?: () => TurnLogs | undefined;
    /** The folders of the sessions that hold runs' tasks (src/team-baselines.ts). Without it none is looked at, so a task held in a known folder never completes by the rule. */
    folders?: TeamFolders;
    /** What a session's own tool calls said during one of its turns (`ownCalls`, src/turn-changes.ts). Without it none names a file, so in a shared folder no change is the turn's own. */
    ownCalls?: (session: string, turnAt: number, endAt: number) => string;
    /** Whether an agent's sessions are given a tool, by the dispatcher's own check: a task isn't offered to one that couldn't accept. */
    offered?: (agent: string, tool: string) => unknown;
    /**
     * What a run's policy says of review rounds its leader manages, as the policy actually stands
     * (TeamAutonomy.leaderRounds). Without it no leader manages any: two change requests in a row wait for the owner.
     */
    leaderRounds?: (run: string, now: number) => LeaderRounds;
    /** Whether a policy of the owner's stands for a run now (TeamAutonomy.standing). Without it none does. */
    unattended?: (run: string, now: number) => boolean;
    /** What became of a reply the owner sent a session from the app, or undefined once its channel no longer knows. */
    reply?: (agent: string, session: string, id: string) => string | undefined;
    /**
     * The journal asks what became of the messages that are on their way to one session, as its own pass does for
     * all. `only`: of these messages and no other of the session's.
     */
    heard?: (to: { agent: string; sessionId: string }, only?: string[]) => unknown;
    /**
     * What Team reads of development coordination for a wait on a CI check (`ChecksSource`, src/team-waits.ts). Without
     * it, or until there is one, nothing is seen of any check, and a wait is due when the time its holder gave has come.
     */
    checks?: () => ChecksSource | undefined;
    failed?: (error: unknown) => void;
  };
  /**
   * Team plans (src/team-plans.ts): what propose_plan stores, inside this module's agent write, and what the session
   * leading a run reads in list_tasks. Without it no plan can be proposed and list_tasks shows no run.
   */
  plans?: {
    propose(caller: PlanCaller, project: string | null, args: PlanRequestArgs, at: number): AgentOutcome;
    /** Refuses a call whose named run and designation aren't the open plan request of this caller now. */
    requested(caller: PlanCaller, project: string | null, args: PlanRequestArgs): unknown;
    leaderView(project: string, session: string, mayPropose: (designation: string) => boolean): LeaderRunView | null;
    /** Which text of a task with these criteria an agent proposed in a plan the owner approved, or null. */
    agentText(task: string, acceptance: readonly string[]): PlanText | null;
    /** Whether an approved plan created a task, whatever became of its run since. */
    created(task: string): boolean;
  };
  /** Called after a committed change the board shows. */
  onChange?: () => void;
  clock?: () => number;
}

export type SessionNow = { workspace: string | null } | { unavailable: true } | null;

export interface ListedSession {
  agent: string;
  sessionId: string;
  workspace: string | null;
  title: string | null;
}

/**
 * An agent's call, as the engine verified it: the session (its workspace as its integration reported it at this
 * call), the relay's integration, the call's request id, and whether the call's grant and access still hold.
 */
export interface AgentCaller {
  principal: AgentSessionPrincipal;
  integration: string;
  request: string;
  current?: () => boolean;
}

/** What an agent write returns: its result, or a refusal. Either is recorded, and replayed for the same request id. */
export type AgentOutcome = { ok: true; [key: string]: unknown } | { ok: false; code: string; refused: string };

interface OwnProposal {
  id: string;
  revision: number;
  underReview?: true;
  /** Each as it was given. `ruling`: what an arbiter ruled of its blocking findings since, where one did. */
  verdicts: Array<Review & { at: string; ruling?: VerdictRuling }>;
}

/**
 * A holder's own wait, as list_tasks gives it back. `due`: the time it gave has come, or the checks it waits on ended
 * with nothing that is its branch's to correct. `follows`: for a wait on a CI check the engine follows, the branch and
 * the exact commit it is on. Without it, and once the branch has moved, the wait is the time its holder gave. `checks`:
 * what development coordination found of that commit's checks since the wait began: only runs their service says were
 * for that branch. A failed check there is told by the development tool. `checksUnknown`: for a wait on a CI check that
 * is shown no `checks`, why, in a fixed word (CHECKS_UNKNOWN, src/team-waits.ts). Only `running` says that a check still
 * goes: with any other the holder looks itself.
 */
export interface OwnWait {
  kind: WaitKind;
  note: string;
  until: string;
  due: boolean;
  follows?: { branch: string; commit: string };
  checks?: Omit<ChecksSeen, "at"> & { at: string };
  checksUnknown?: ChecksUnknown;
}

/** One task in an agent's view. Dependencies outside the view are never named. */
export interface AgentTask {
  id: string;
  title: string;
  objective: string;
  acceptance: string[];
  assignee: string | null;
  /** The owner's status, or a live claim's progress on an open task. */
  status: string;
  column: BoardColumn;
  /** The owner's revision: a completion proposal names the one it was made against. */
  revision: number;
  dependencies: string[];
  dependents: string[];
  /** A dependency outside the caller's view isn't done yet. No id, title or count is given. */
  waitingOnTaskOutsideView: boolean;
  /**
   * The caller's own active claim on it, or whether another session holds it. A holder that named the task it waits
   * on sees that id while the task is in its view, and otherwise only that it waits on one outside it.
   */
  claim:
    | {
        id: string;
        progress: string;
        lapsesAt: string;
        blockedOn?: string;
        blockedOnTaskOutsideView?: true;
        /** In a team run, while it is still reported blocked: who acted on that since, so the session can go on. */
        blockerAnsweredBy?: "run-leader" | "owner" | "task-done" | "new-revision";
        /** In a team run: what the caller itself reported it waits on in the background, and whether it is due. */
        waitingOn?: OwnWait;
        /** The caller's own completion proposal waiting for the owner, with the verdicts reviewers gave on it. Reviewer-reported text. */
        proposal?: OwnProposal;
      }
    | { heldByAnotherSession: true }
    | null;
  /** The caller's own request waiting for the owner, if any. */
  request: { id: string; expiresAt: string } | null;
  /**
   * Completion evidence on the record. An entry an agent reported, and the owner confirmed, names its reporter.
   * `confirmedBy`: the project's Team rule completed the task with it, after a review, and the owner didn't.
   */
  evidence: Array<TaskEvidence & { reportedBy?: string; confirmedBy?: "team-rule" }>;
  /** A pending offer of this task made to the caller: name its id to claim_task to accept it, or to release_task to decline it. */
  offer?: { id: string; from: "owner" | "designated" | "plan"; expiresAt: string };
  /** The task has a pending offer to another session: only that session's claim can be created meanwhile. */
  reservedForAnotherSession?: true;
  /**
   * In a team run, for the session that holds the task or is offered it: what reviews found on earlier proposals of
   * it, the caller's own or those of a session that held the task before it (src/team-review-history.ts). So a
   * session that corrects its work, or takes the task over, starts from what was found. Reviewer-reported text.
   * Nobody is named. The verdicts on the caller's own pending proposal are in `claim.proposal`, not here.
   */
  earlierReviews?: ReviewHistory;
  /**
   * In a team run, for the session a run's leader handed the task to (src/team-handoffs.ts), while it holds the task
   * or is offered it: what the session before it left. Its measured changes, notes, proposals with their evidence,
   * what it waited on and the blocking findings still open, and why the leader moved the task. All of it data, and
   * nobody is named.
   */
  handoff?: HandoffReading;
  /**
   * For a caller whose designation lets it review, a task it could review now: the completion proposal waiting, with
   * its evidence links and report as the holder sent them (agent-reported text), the caller's own active review of
   * it, or that another session is reviewing it. It never says who holds the task.
   */
  review?: {
    proposal: { id: string; revision: number; evidence: TaskEvidence[]; report: CompletionReport | null };
    mine?: { id: string; lapsesAt: string };
    underReview?: true;
    /** This session's last verdict via this integration on this exact pending proposal. */
    myVerdict?: Review["verdict"];
    /** In a team run: the owner named the task's reviewer since this session's verdict, so that one no longer counts and another is due. */
    dueAgain?: true;
    /**
     * In a team run, when this task's work was reviewed before: the earlier rounds, the caller's own and other
     * reviewers', and what differs since by the holder's account (src/team-review-history.ts). Data, not a verdict.
     */
    history?: ReviewHistory;
  };
  /**
   * For the session of the designation that leads a team run, on one of that run's tasks its designation covers
   * (docs/adr/0007-team-coordination-loop.md, "The leader's view"): who holds it, what the holder last reported,
   * and how the holder's last turn ended. No other caller has this field, and no other task.
   */
  overseen?: OverseenTask;
  /**
   * For a task a plan created, which of its text an agent proposed and the owner approved as it was. Text named here
   * isn't the owner's. Which agent it was isn't said.
   */
  fromPlan?: PlanText;
}

/** One of the caller's own live designations, as list_tasks shows it. A designated call names its id. */
export interface AgentDesignation {
  /** Only own authority and visible task IDs. */
  applicableTasks?: string[];
  id: string;
  /** The role template it was made from, and its label. Labels only: what it grants is `actions`. */
  role: string;
  label: string;
  /** Each action granted, whether this call's identity could use it now, and if not, what it needs. */
  actions: Array<{ action: string; usable: boolean; needs?: string }>;
  /** The open offers made under it, if any, when it can offer now: each with the session it named, and when it ends unanswered. */
  offers?: Array<{ id: string; task: string; to: string; state: OfferState; expiresAt?: string; heldUntil?: string }>;
  /** The reviews it has taken under it and not yet decided, if any, when it can review now. */
  reviews?: Array<{ id: string; proposal: string; task: string; lapsesAt: string }>;
}

/** What a designated write may rely on, once checkDesignation has passed: the designation it names and records. */
export interface DesignationGrant {
  id: string;
  project: string;
  session: string;
  actions: string[];
}

export interface DesignationRow {
  scope: string;
  scope_identity: string | null;
  id: string;
  project: string;
  session: string;
  integration: string;
  role: string;
  label: string;
  schema: string;
  /** JSON: the actions granted, fixed when the designation was made. */
  actions: string;
  exclusive: number;
  state: DesignationState;
  reason: DesignationEndReason | null;
  decision: string | null;
  created_at: number;
  ended_at: number | null;
  seen_at: number | null;
  seen_trust: string | null;
}

interface ClaimRow {
  id: string;
  task: string;
  project: string;
  session: string;
  integration: string;
  principal: string;
  trust: string;
  basis: ClaimBasis;
  card: string | null;
  state: ClaimState;
  progress: "in_progress" | "blocked";
  blocker: string | null;
  /** The task the holder says it waits on. */
  blocked_on: string | null;
  /** The offer this claim accepted. */
  offer: string | null;
  reason: string | null;
  release_reason: string | null;
  notes: number;
  acquired_at: number;
  renewed_at: number;
  ended_at: number | null;
}

interface CardRow {
  id: string;
  task: string;
  project: string;
  revision: number;
  terms: string;
  session: string;
  integration: string;
  principal: string;
  trust: string;
  state: string;
  /** The offer this request is bound to. */
  offer: string | null;
  created_at: number;
  expires_at: number;
}

interface ProposalRow {
  id: string;
  claim: string;
  task: string;
  revision: number;
  evidence: string;
  /** Its completion report as stored (report/1), or null. */
  report: string | null;
  state: string;
  at: number;
  decided_at: number | null;
}

/** A confirmed proposal with the session and project of the claim it was made on. */
type ConfirmedRow = ProposalRow & { session: string; claim_project: string; accepted_revision: number; decided_at: number };

/**
 * Whether a completion still stands: the task is Done now and has been at every revision since the one the
 * proposal's confirmation produced, with none missing. An owner's edit of a done task keeps it; reopening the task,
 * or completing it again some other way, ends it. With `project`, every one of those revisions is in that project
 * too: a completion made while the task was elsewhere doesn't stand here. `revisions` is the task's history, newest
 * first.
 */
function doneSince(
  task: { status: string; revision: number },
  confirmed: { accepted_revision: number },
  revisions: ReadonlyArray<{ revision: number; status: string; body: { project: string | null } }>,
  project?: string,
): boolean {
  const span = task.revision - confirmed.accepted_revision + 1;
  return (
    task.status === "done" &&
    span > 0 &&
    revisions.length >= span &&
    revisions.slice(0, span).every((h, i) => h.revision === task.revision - i && h.status === "done" && (project === undefined || h.body.project === project))
  );
}

export type Actor = { kind: "session"; session: string; integration: string; trust: string } | { kind: "owner" } | { kind: "engine"; component: string };

export interface WorkEvent {
  action: string;
  outcome: string;
  reason?: string | null;
  request?: string | null;
  task?: string | null;
  revision?: number | null;
  claim?: string | null;
  card?: string | null;
  proposal?: string | null;
  decision?: string | null;
  designation?: string | null;
  offer?: string | null;
  review?: string | null;
}

/** The owner fields a claim depends on: a request approved later must find them unchanged at every revision since. */
const termsOf = (t: Pick<TaskInput, "status" | "dependencies" | "project">) =>
  JSON.stringify({ status: t.status, dependencies: t.dependencies, project: t.project ?? null });

/** What was read of folders in one decision or one answer: each project's identity, and where each folder is placed. */
interface Folders {
  probes: Map<string, string | null>;
  placements: Map<string | null, string | null | undefined>;
  projectsNow: Map<string | null, string | null | undefined>;
}
const noFolders = (): Folders => ({ probes: new Map(), placements: new Map(), projectsNow: new Map() });

const refusal = (e: ClaimError): AgentOutcome => ({ ok: false, code: e.code, refused: e.message });
/** What a check refuses with, or null when it holds. For reading a check without making the call it belongs to. */
const refusedBy = (check: () => unknown): ClaimError | null => {
  try {
    check();
    return null;
  } catch (error) {
    if (error instanceof ClaimError) return error;
    throw error;
  }
};
const iso = (ms: number) => new Date(ms).toISOString();
/** No task, or one outside the caller's view: the same answer, so a refusal never says which (rule 2). */
const notInView = () => new ClaimError("not-in-view", "No task with that id is in your view.");
/** No claim, or one whose task has left the caller's view: the same answer. */
const noClaim = () => new ClaimError("no-claim", "This session holds no claim with that id in your view.");
/** No designation, an ended one, another session's or another project's: the same answer, which says nothing of any. */
const noDesignation = () =>
  new ClaimError("no-designation", "This session holds no live designation with that id in this project. Call list_tasks to see your designations.");
export const organizeOff = () => new ClaimError("organize-off", "Session organization is off in this project. Nothing was changed.");
/** Where a call is counted: a plan, and a call that organizes sessions, never uses up the writes a session needs for its tasks. */
const chargedTo = (operation: string) => (operation === "propose" ? "team_plan_calls" : operation === "organize" ? "organize_calls" : "work_agent_writes");
const CALLED: Record<string, string> = { propose: "plans", organize: "calls that organize sessions" };
/** Refusals that end by themselves. */
const LATER: readonly string[] = ["session-cap", "under-review"];
/** A session as the caller of a check read without its call: identified as well as can be, and in no folder. */
const callerNamed = (session: string): AgentCaller | null => {
  const named = SESSION_KEY.exec(session);
  if (!named) return null;
  const principal: AgentSessionPrincipal = { kind: "agent-session", agent: named[1], sessionId: named[2], workspace: null, evidence: [], trust: "verified" };
  return { principal, integration: named[1], request: "" };
};
const projectOff = () => new ClaimError("project-off", "Agents can't work on tasks in this project now.");
/** A session as the owner names it: "<agent>:<session id>". */
const SESSION_KEY = /^([\w-]{1,40}):([\w-]{1,128})$/;

/**
 * Why a call whose identity is at `trust` can't use `action` under a grant of `actions`, or null when it can. The one
 * predicate behind the write check, what list_tasks tells a session and what the board tells the owner. It reads the
 * stored actions and the action's required trust, never a role. A designation alone never satisfies the trust.
 */
function actionRefusal(actions: readonly string[], action: string, trust: TrustLevel): ClaimError | null {
  const need = actionTrust(action);
  if (!need || !actions.includes(action)) return new ClaimError("not-granted", "That designation doesn't grant this action.");
  if (!meetsTrust(trust, need)) return new ClaimError("identity", `This action needs ${need} identity; this session has ${trust}.`);
  return null;
}

/** A stored designation's actions as written, each as text, for showing one that can't be read as a grant. */
function writtenActions(d: DesignationRow): string[] {
  try {
    const actions: unknown = JSON.parse(d.actions);
    return Array.isArray(actions) ? actions.map((a) => (typeof a === "string" ? a : JSON.stringify(a))) : [];
  } catch {
    return [];
  }
}

/** How many times one attempt to complete by the project's rule starts over because a log changed while it read. */
const COMPLETION_TRIES = 3;
/** How often the folders of a task that no attempt could complete as it stands are looked at again, to show its owner what else changed. */
const RESTING_LOOK_MS = 10 * 60_000;
/** What was read of a run's task for a decision about it: whether its sessions' logs could be, and the look at its folders. */
interface ChangesRead {
  logs: boolean;
  folders: FoldersLooked;
  /** Set where the folders weren't to be looked at this time. */
  rested?: boolean;
}
const NO_FOLDERS: ChangesRead = { logs: true, folders: { seen: new Set(), never: new Set() } };
/** Why the owner's own edit doesn't set a run's task to Done over a proposal that waits (editTask), in words: this route answers with those. */
const EDIT_UNSEEN = {
  "changed-since-shown": "What there is to know about this task changed since the page showed it. Look again, then save it.",
  "not-shown":
    "An agent proposed this task as done, and nothing says what you were shown of that. Look at it as the Workbench shows it now, then save it. If this comes again, reload the page.",
};
const UNREADABLE_GRANT = "This designation can't be used as it is recorded. Ask the owner to designate this session again.";

/** A report's check, with its refusal as this module's: recorded and charged like any other refused write. */
function checkedReport<T>(check: () => T): T {
  try {
    return check();
  } catch (error) {
    if (error instanceof ReportError) throw new ClaimError(error.code, error.message);
    throw error;
  }
}

/** A checked report as it is stored: the JSON its size was measured on, or null when the call carried none. */
const stored = (report: ProgressReport | CompletionReport | null) => (report === null ? null : JSON.stringify(report));

/** How much text the request digest gathers before handing it to the hash, in UTF-16 units. */
const DIGEST_FLUSH = 64 * 1024;

/**
 * Keys an ordinary object lists first, in numeric order, wherever they were added: "0", "9", "10", up to 4294967294.
 * Every other key is listed after them, in the order it was added.
 */
const isIndexKey = (key: string) => /^(?:0|[1-9]\d{0,9})$/.test(key) && Number(key) <= 4294967294;

/**
 * An object's own keys in the order the digest writes them. Increment 2 sorted them and built an ordinary object from
 * the sorted list, which JSON.stringify then wrote in that object's own order: index keys first, by number, and the
 * rest as sorted. So keys "10", "9" and "a" are written 9, 10, a, and stay so.
 */
function keysInOrder(value: object): string[] {
  const keys = Object.keys(value).sort();
  const indexes = keys.filter(isIndexKey);
  if (indexes.length === 0) return keys;
  return [...indexes.sort((a, b) => Number(a) - Number(b)), ...keys.filter((key) => !isIndexKey(key))];
}

/**
 * The digest a request id is bound to (rule 12): the SHA-256 of the operation and the arguments as they were sent,
 * with every object's keys in one order. It is the digest increment 2 computed as
 * `sha256(JSON.stringify(canonical([operation, args])))`, byte for byte, for every call that could compute; that
 * computation recursed over the arguments before any check had run, so arguments nested deeply enough overflowed the
 * stack and the call was never refused or recorded. This one keeps its own stack of the lists and objects it is
 * inside, so it has a digest for arguments of any depth, and a different one for different arguments.
 *
 * What it writes, as JSON.stringify did: a list's entries in order, and an object's own enumerable members in the
 * order of `keysInOrder`, whatever kind of object it is. A member that is undefined, a function or a symbol is left out
 * of an object and written as null in a list, as a hole in a list is. Every other value that isn't a list or an object
 * is written by JSON.stringify itself: a number that isn't finite as null, -0 as 0, text with its escapes, and a BigInt
 * throws, as it did. The text reaches the hash in whole pieces, so a pair of surrogates is never split between two
 * updates. The one difference: a function stored under `toJSON` is left out like any other function, not called. No
 * value of parsed JSON is a function.
 *
 * Arguments that contain themselves have no end. They overflowed the stack before, and throw the same kind of error.
 */
function digestOf(operation: string, args: Record<string, unknown>): string {
  const hash = createHash("sha256");
  let pending = "";
  const write = (piece: string) => {
    pending += piece;
    if (pending.length < DIGEST_FLUSH) return;
    hash.update(pending);
    pending = "";
  };
  /** A list or object being written: its keys when it is an object, how many entries it has, and how far it has got. */
  interface Frame {
    value: object;
    keys: string[] | null;
    length: number;
    at: number;
    /** Whether an entry was written, so the next one follows a comma. */
    written: boolean;
  }
  const stack: Frame[] = [];
  const inside = new Set<object>();
  /** Starts writing a list or an object. False for any other value, which the caller writes itself. */
  const open = (value: unknown): boolean => {
    if (!value || typeof value !== "object") return false;
    if (inside.has(value)) throw new RangeError("A call's arguments contain themselves.");
    inside.add(value);
    const keys = Array.isArray(value) ? null : keysInOrder(value);
    stack.push({ value, keys, length: keys ? keys.length : (value as unknown[]).length, at: 0, written: false });
    write(keys ? "{" : "[");
    return true;
  };
  open([operation, args]);
  for (let frame = stack.at(-1); frame; frame = stack.at(-1)) {
    if (frame.at === frame.length) {
      write(frame.keys ? "}" : "]");
      inside.delete(frame.value);
      stack.pop();
      continue;
    }
    const at = frame.at++;
    const key = frame.keys ? frame.keys[at] : at;
    const entry = (frame.value as Record<string | number, unknown>)[key];
    const nests = !!entry && typeof entry === "object";
    // Undefined for a value JSON has no text for: undefined itself, a function, a symbol.
    const text = nests ? undefined : (JSON.stringify(entry) as string | undefined);
    if (frame.keys && !nests && text === undefined) continue;
    write(`${frame.written ? "," : ""}${frame.keys ? `${JSON.stringify(key)}:` : ""}`);
    frame.written = true;
    if (!open(entry)) write(text ?? "null");
  }
  hash.update(pending);
  return hash.digest("hex");
}

export class WorkClaims {
  private readonly db: Db;
  private readonly state: WorkingState;
  private readonly deps: ClaimDeps;
  private readonly audit: AuditLog;
  private readonly clock: () => number;
  /** Set when a transaction records a change the board shows. */
  private changed = false;
  /** Offers (milestone 4): decided inside this module's transactions, with this module's records. */
  private readonly offers: WorkOffers;
  private readonly reviews: WorkReviews;
  /** Team (milestone 5): what an approved plan's tasks are held to, and what the engine does for them, in these same transactions. */
  private readonly team: TeamWork;
  /** Team (milestone 6): what a session still owes its run once its turn has ended, raised once more or listed. */
  private readonly owed: TeamOwed;
  /** What the Team modules use of this one. */
  private readonly teamHost: TeamWorkHost;
  /** What the engine does next for runs' tasks that needs a reading made outside a transaction, one step at a time. */
  private next: Promise<void> = Promise.resolve();
  private readonly due = { offers: false, completions: false, owed: false };

  constructor(db: Db, state: WorkingState, deps: ClaimDeps) {
    this.db = db;
    this.state = state;
    this.deps = deps;
    this.audit = new AuditLog(db);
    this.clock = deps.clock ?? Date.now;
    this.offers = new WorkOffers({
      db,
      event: (actor, e, at) => this.event(actor, e, at),
      settings: (project) => this.settings(project),
      task: (id) => this.state.task(id),
      projectOf: deps.projectOf,
      projectNow: (workspace) => this.projectNow(workspace),
      usableFrom: (designation, workspace) => {
        const d = this.row<DesignationRow>("SELECT * FROM work_designations WHERE id = ?", designation);
        return !!d && this.usableFrom(d, workspace);
      },
      access: (principal, integration) => deps.access.check(principal, integration).ok,
      ready: (task) => this.ready(task),
      closeBound: (offer, actor, at, decision) => {
        for (const card of this.rows<CardRow>("SELECT * FROM work_claim_requests WHERE offer = ? AND state = 'pending'", offer))
          this.closeCard(card, "stale", "offer-ended", actor, at, decision);
      },
      scopeProject: deps.scopeProject,
      checkScope: (task, grant, integration) => this.requireCoverage(task, grant, integration),
      checkDesignation: (caller, project, designation, action) => this.checkDesignation(caller, project, designation, action),
      visibleTask: (caller, project, task) => this.visibleTask(caller, project, task),
      actorOf: (caller) => this.actorOf(caller),
      sessionNow: deps.sessionNow,
      contact: deps.contact,
      reservedByPlan: (task) => this.team.reservedFor(task),
    });
    this.reviews = new WorkReviews({
      db,
      event: (actor, e, at) => this.event(actor, e, at),
      settings: (project) => this.settings(project),
      task: (id) => this.state.task(id),
      access: (principal, integration) => deps.access.check(principal, integration).ok,
      admit: (caller) => {
        const allowed = deps.access.check(caller.principal, caller.integration);
        if (!allowed.ok) throw new ClaimError("access-revoked", allowed.reason);
      },
      checkScope: (task, grant, integration) => this.requireCoverage(task, grant, integration),
      checkDesignation: (caller, project, designation, action) => this.checkDesignation(caller, project, designation, action),
      actorOf: (caller) => this.actorOf(caller),
      related: deps.related,
      named: (task) => this.team.named(task),
      held: (task) => this.team.heldWithoutProgress(task),
    });
    const host: TeamWorkHost = {
      db,
      automatic: deps.teamWork !== undefined,
      event: (actor, e, at) => this.event(actor, e, at),
      touched: () => {
        this.changed = true;
      },
      clock: () => this.clock(),
      settings: (project) => this.settings(project),
      task: (id) => this.state.task(id),
      completion: (task) => {
        const last = task.status === "done" ? this.lastConfirmed(task.id) : undefined;
        return last && doneSince(task, last, this.state.history(task.id)) ? { proposal: last.id, byRule: this.decidedByRule(last) } : null;
      },
      criteriaAt: (task, revision) => this.criteriaAt(task, revision),
      access: (principal, integration) => deps.access.check(principal, integration).ok,
      projectNow: (workspace) => this.projectNow(workspace),
      ready: (task) => this.ready(task),
      covers: (task) => this.covers(task),
      delegable: (task) => this.delegableAgain(task),
      offers: this.offers,
      reviews: this.reviews,
      refuses: (asked) => this.refuses(asked),
      owes: (run, task) => this.owes(run, task),
      leaderBlind: (run, task) => this.leaderBlind(run, task),
      confirm: (proposal, evidence, actor, reason, at) => {
        this.confirmWithin(this.row<ProposalRow>("SELECT * FROM work_proposals WHERE id = ?", proposal) as ProposalRow, evidence, actor, reason, at);
      },
      offered: deps.teamWork?.offered,
      leaderRounds: deps.teamWork?.leaderRounds,
      unattended: deps.teamWork?.unattended,
      sessionNow: deps.sessionNow,
      foldersOf: deps.teamWork?.folders && ((session) => deps.teamWork?.folders?.foldersOf(session) ?? []),
      folderBlocker: deps.teamWork?.folders?.blockerOf && ((folder) => deps.teamWork?.folders?.blockerOf?.(folder)),
      reaches: deps.teamWork?.folders?.reaches && ((from, folder) => deps.teamWork!.folders!.reaches!(from, folder)),
      ownCalls: deps.teamWork?.ownCalls,
      checks: (wait) => {
        const source = deps.teamWork?.checks?.();
        return source ? seenChecks(db, source, wait) : null;
      },
      waitsOnChecks: (claim, at) => {
        const source = deps.teamWork?.checks?.();
        const held = this.row<{ session: string; project: string; task: string }>(
          "SELECT session, project, task FROM work_claims WHERE id = ? AND state = 'active'",
          claim,
        );
        const on = source && held ? stillRunning(source, held) : null;
        if (!on || waitsOf(db, claim) >= WAIT_LIMITS.perClaim) return false;
        beginWait(db, { claim, task: held!.task, ...NOTED_WAIT, on: { branch: on.branch, head: on.head } }, at);
        this.team.waitsInBackground(held!.task, at);
        return true;
      },
      causes: deps.teamWork?.causes,
    };
    this.teamHost = host;
    this.team = new TeamWork(host);
    this.owed = new TeamOwed(
      host,
      (task, reason, at) => this.team.held(task, reason, at),
      (turn) => this.team.changed(turn),
    );
    state.observeOwnerEdits((before, after, at) => this.ownerEdited(before, after, at));
    // Before a revocation is recorded, what is already due is applied; storage then ends what the revocation ends.
    deps.access.observeRevocations?.((_subject, at) => this.settleDue(at));
    // Whoever begins a write in which a run's tasks may be advanced asks first: this module, the owner's edit of a
    // task, the owner's acts on a run and on a plan (src/transaction.ts).
    askBefore(this.db, () => this.hearTeam());
    this.state.transaction(() => this.recordRoles());
  }

  /**
   * Records each role template in the ledger's catalogue (work_roles, migration 20), where storage holds every
   * designation to its role's row. A recorded role never changes: if a template no longer says what the ledger
   * recorded under its id, this engine doesn't start on that ledger, because a changed role needs a new id. A role
   * the ledger knows and the registry no longer has stays recorded: nothing new can be designated with it, but its
   * live designations still hold what they grant. So this engine doesn't start either if one of its templates
   * disagrees with any recorded role about whether an action they both grant is exclusive (storage refuses to record
   * such a role too).
   */
  private recordRoles() {
    const templates = roleTemplates();
    const recorded = this.rows<{ id: string; schema: string; label: string; actions: string; exclusive: number }>("SELECT * FROM work_roles ORDER BY id");
    const missing = templates.filter((t) => {
      const stored = recorded.find((r) => r.id === t.id);
      if (
        stored &&
        (stored.schema !== t.schema || stored.label !== t.label || stored.actions !== JSON.stringify(t.actions) || stored.exclusive !== (t.exclusive ? 1 : 0))
      )
        throw new Error(
          `The ledger records the role "${t.id}" differently from this Agent Connector's template of it. A recorded role never changes: a changed role needs a new id.`,
        );
      return !stored;
    });
    const conflict = exclusivityConflict([
      ...recorded.map((r) => ({ id: r.id, actions: JSON.parse(r.actions) as string[], exclusive: r.exclusive === 1 })),
      ...missing,
    ]);
    if (conflict) throw new Error(`${conflict} This Agent Connector's role templates don't fit the roles this ledger records.`);
    for (const t of missing)
      this.db
        .prepare("INSERT INTO work_roles(id, schema, label, actions, exclusive) VALUES (?, ?, ?, ?, ?)")
        .run(t.id, t.schema, t.label, JSON.stringify(t.actions), t.exclusive ? 1 : 0);
  }

  /**
   * The actions a stored designation grants now, or null when this engine can't read it as a grant. A Team action
   * counts only while the designation's project has Team on: where it is off, the designation is read without it, so
   * a Team leader there is a leader as before Team, with what it could do then and nothing else. Every check and
   * every listing of a designation's actions reads them here.
   */
  private granted(d: DesignationRow): string[] | null {
    const actions = grantedActions(d);
    return actions?.some(teamAction) && this.settings(d.project).team === "off" ? actions.filter((action) => !teamAction(action)) : actions;
  }

  /**
   * Whether a designation can be used, or shown to its session, from this folder. One that is part of Team needs the
   * folder's project told for certain, and to be its own: a folder that can't be read may be another project's, and
   * ordinary placement then takes it for the project around it. Every other designation goes by ordinary placement
   * alone, as before Team, and so does this one while Team is off, since it is then read without its Team actions.
   */
  private usableFrom(d: DesignationRow, workspace: string | null): boolean {
    return !this.granted(d)?.some(teamAction) || this.projectNow(workspace) === d.project;
  }

  /** Why a role that is part of Team can't be designated in this project now, or null: Team is off there. */
  private teamRoleRefusal(project: string, role: { label: string; team?: true }): ClaimError | null {
    return role.team && this.settings(project).team === "off"
      ? new ClaimError("team-off", `Team is Off in this project, and the role "${role.label}" is part of Team. Turn Team on before you designate it.`)
      : null;
  }

  // ---- the owner's settings ----

  settings(project: string): ProjectWorkSettings {
    const row = this.db.prepare("SELECT * FROM work_project_settings WHERE project = ?").get(project) as
      | {
          mode: AgentWriteMode;
          acceptance: AcceptancePolicy;
          offers: OfferPolicy;
          review_separation: ReviewSeparation;
          review_trust: ReviewTrust;
          team: TeamMode;
          organize?: OrganizeMode;
          limits: string;
        }
      | undefined;
    if (!row)
      return {
        project,
        mode: "off",
        acceptance: "owner",
        offers: "owner",
        reviewSeparation: "session",
        reviewTrust: "corroborated",
        team: "off",
        organize: "off",
        limits: { ...DEFAULT_CLAIM_LIMITS },
      };
    return {
      project,
      mode: row.mode,
      acceptance: row.acceptance,
      offers: row.offers,
      reviewSeparation: row.review_separation,
      reviewTrust: row.review_trust,
      team: row.team,
      // A ledger from before migration 45 has none.
      organize: row.organize ?? "off",
      limits: { ...DEFAULT_CLAIM_LIMITS, ...JSON.parse(row.limits) },
    };
  }

  /**
   * The owner sets a project's agent setting, acceptance policy or limits, for that exact project id. What is due
   * under the limits in force is settled first. In the same transaction, turning a project Off ends its active claims
   * and closes its pending requests, and leaving Allow ends the claims Allow authorized (rules 3 and 8). Each change
   * is the owner's decision event, and what it ends links to it. Turning a project Off also ends its live
   * designations, before the setting is written: storage ends any that are live when a setting becomes Off, however
   * it is written, and those ended here carry this decision. Its open offers end the same way, first; and when who
   * may offer returns to the owner alone, the open offers a leader made end. The decision records every setting it
   * changed, with its old and new value.
   *
   * The review settings (design §7) end nothing when they change. The acceptance policy says what the owner's own
   * confirmation needs from then on; the separation and trust settings are read whenever a review is taken, a
   * verdict is given or counted, and a proposal is confirmed, so every verdict's class follows the trust recorded
   * with it at once, and none is discarded.
   *
   * The team setting (docs/adr/0007-team-coordination-loop.md) is one more word in the same decision. Turning it off,
   * or turning the project Off, ends the project's run: storage ends it in the statement that records this decision,
   * and the run carries the decision (migration 40, src/team-runs.ts). `auto` is refused until a plan that starts
   * without the owner's approval is built.
   *
   * Session organization (docs/adr/0008-session-organization.md) is a part of Team, and goes off with it. It is turned
   * on for the folder that is the project now: another one at the same path isn't what the owner turned it on for.
   */
  setSettings(
    project: unknown,
    change: {
      mode?: unknown;
      acceptance?: unknown;
      offers?: unknown;
      reviewSeparation?: unknown;
      reviewTrust?: unknown;
      team?: unknown;
      /** The page's preview, always supplied by the owner route, even for older pages with no expectations. */
      shown?: { mode?: unknown; team?: unknown; claims?: unknown };
      expectedRuns?: unknown;
      organize?: unknown;
      limits?: unknown;
    },
  ): ProjectWorkSettings & { decision: string } {
    if (typeof project !== "string" || !project.trim() || project.length > TASK_LIMITS.project) throw new ClaimError("invalid", "A project is required.");
    const at = this.clock();
    return this.tx(() => {
      this.settleDue(at);
      const current = this.settings(project);
      const mode = change.mode ?? current.mode;
      if (!(AGENT_WRITE_MODES as readonly unknown[]).includes(mode)) throw new ClaimError("invalid", `mode must be one of ${AGENT_WRITE_MODES.join(", ")}.`);
      const acceptance = change.acceptance ?? current.acceptance;
      if (!(ACCEPTANCE_POLICIES as readonly unknown[]).includes(acceptance))
        throw new ClaimError("invalid", `acceptance must be one of ${ACCEPTANCE_POLICIES.join(", ")}.`);
      const offers = change.offers ?? current.offers;
      if (!(OFFER_POLICIES as readonly unknown[]).includes(offers)) throw new ClaimError("invalid", `offers must be one of ${OFFER_POLICIES.join(", ")}.`);
      const reviewSeparation = change.reviewSeparation ?? current.reviewSeparation;
      if (!(REVIEW_SEPARATIONS as readonly unknown[]).includes(reviewSeparation))
        throw new ClaimError("invalid", `reviewSeparation must be one of ${REVIEW_SEPARATIONS.join(", ")}.`);
      const reviewTrust = change.reviewTrust ?? current.reviewTrust;
      if (!(REVIEW_TRUSTS as readonly unknown[]).includes(reviewTrust))
        throw new ClaimError("invalid", `reviewTrust must be one of ${REVIEW_TRUSTS.join(", ")}.`);
      const team = change.team ?? current.team;
      // Compare inside the same transaction that records the decision. A reread before the POST isn't enough.
      // An older page may still enable a setting, but cannot discard work it did not preview.
      const { shown } = change;
      const endsClaims = mode !== current.mode && (mode === "off" || current.mode === "allow");
      const endsTeam = team === "off" && team !== current.team;
      const matches = (expected: unknown, live: string[]) =>
        Array.isArray(expected) &&
        expected.length === live.length &&
        expected.every((id) => typeof id === "string") &&
        [...expected].sort().every((id, i) => id === live[i]);
      if (shown) {
        if (
          ((endsClaims || shown.mode !== undefined) && shown.mode !== current.mode) ||
          ((endsTeam || shown.team !== undefined) && shown.team !== current.team)
        )
          throw new ClaimError("stale", "Project settings changed or need a new confirmation. Review the current settings before saving.");
        if (endsClaims) {
          const live = this.rows<{ id: string }>(
            "SELECT id FROM work_claims WHERE project=? AND state='active' AND (?='off' OR basis='allow-corroborated') ORDER BY id",
            project,
            mode as string,
          ).map((r) => r.id);
          if (!matches(shown.claims, live)) throw new ClaimError("stale", "The claims that would end changed. Review them before saving.");
        }
      }
      if (
        current.team !== "off" &&
        current.mode !== "off" &&
        (team === "off" || mode === "off") &&
        (shown || change.expectedRuns !== undefined || executionMode(this.db, project) === "workstreams")
      ) {
        const live = this.rows<{ id: string }>("SELECT id FROM team_runs WHERE project=? AND state<>'ended' ORDER BY id", project).map((r) => r.id);
        if (!matches(change.expectedRuns, live)) throw new ClaimError("stale", "The set of open runs changed. Review all runs before turning this off.");
      }
      if (!(TEAM_MODES as readonly unknown[]).includes(team)) throw new ClaimError("invalid", `team must be one of ${TEAM_MODES.join(", ")}.`);
      if (team === "auto" && current.team !== "auto")
        throw new ClaimError("invalid", "team can't be set to auto yet: a plan that starts without your approval isn't built. Use ask.");
      const teamOn = team !== "off" && mode !== "off";
      const organize = change.organize ?? (teamOn ? current.organize : "off");
      if (!(ORGANIZE_MODES as readonly unknown[]).includes(organize)) throw new ClaimError("invalid", `organize must be one of ${ORGANIZE_MODES.join(", ")}.`);
      if (organize !== "off" && !teamOn) throw new ClaimError("invalid", "Session organization is a part of Team. Turn Team on first.");
      const organizedFor = organize !== "off" && current.organize === "off" ? this.identity(project) : undefined;
      if (organizedFor === null)
        throw new ClaimError("scope-unavailable", "Agent Connector can't verify the project's folder now, so session organization stays off. Try again.");
      const limits = { ...current.limits };
      if (change.limits !== undefined) {
        if (!change.limits || typeof change.limits !== "object" || Array.isArray(change.limits)) throw new ClaimError("invalid", "limits must be an object.");
        for (const [key, value] of Object.entries(change.limits)) {
          const bounds = LIMIT_BOUNDS[key as keyof ClaimLimits];
          if (!bounds) throw new ClaimError("invalid", `Unknown limit: ${key}.`);
          if (!Number.isSafeInteger(value) || (value as number) < bounds[0] || (value as number) > bounds[1])
            throw new ClaimError("invalid", `${key} must be a whole number from ${bounds[0]} to ${bounds[1]}.`);
          limits[key as keyof ClaimLimits] = value as number;
        }
      }
      const changed = Object.fromEntries(Object.entries(limits).filter(([k, v]) => v !== DEFAULT_CLAIM_LIMITS[k as keyof ClaimLimits]));
      const decision = randomUUID();
      // Every setting this decision changed, as [old, new]: the mode columns alone can't say what else it did.
      const changes: Record<string, [unknown, unknown]> = {};
      if (mode !== current.mode) changes.mode = [current.mode, mode];
      if (acceptance !== current.acceptance) changes.acceptance = [current.acceptance, acceptance];
      if (offers !== current.offers) changes.offers = [current.offers, offers];
      if (reviewSeparation !== current.reviewSeparation) changes.reviewSeparation = [current.reviewSeparation, reviewSeparation];
      if (reviewTrust !== current.reviewTrust) changes.reviewTrust = [current.reviewTrust, reviewTrust];
      if (team !== current.team) changes.team = [current.team, team];
      if (organize !== current.organize) changes.organize = [current.organize, organize];
      for (const key of Object.keys(limits) as Array<keyof ClaimLimits>)
        if (limits[key] !== current.limits[key]) changes[`limits.${key}`] = [current.limits[key], limits[key]];
      this.db
        .prepare("INSERT INTO work_policy_decisions(id, project, old_mode, new_mode, changes, at) VALUES (?, ?, ?, ?, ?, ?)")
        .run(decision, project, current.mode, mode as string, JSON.stringify(changes), at);
      this.event({ kind: "owner" }, { action: "policy", outcome: `${current.mode}->${mode as string}`, decision }, at);
      // Offers end before the setting is written, as designations do: storage ends any still open when it is
      // written, and those ended here carry this decision.
      if (mode === "off") {
        this.offers.endWhere("project = ?", [project], "project-off", { kind: "owner" }, at, decision);
        for (const d of this.rows<DesignationRow>("SELECT * FROM work_designations WHERE project = ? AND state = 'live'", project))
          this.endDesignation(d, "project-off", { kind: "owner" }, at, decision);
        this.suspendProject(project, "project-off");
      } else if (offers === "owner" && current.offers !== "owner")
        this.offers.endWhere("project = ? AND maker = 'designated'", [project], "owner-only", { kind: "owner" }, at, decision);
      this.db
        .prepare(`INSERT INTO work_project_settings(project, mode, acceptance, offers, review_separation, review_trust, team, limits, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(project) DO UPDATE SET mode = excluded.mode, acceptance = excluded.acceptance, offers = excluded.offers,
            review_separation = excluded.review_separation, review_trust = excluded.review_trust, team = excluded.team,
            limits = excluded.limits, updated_at = excluded.updated_at`)
        .run(
          project,
          mode as string,
          acceptance as string,
          offers as string,
          reviewSeparation as string,
          reviewTrust as string,
          team as string,
          JSON.stringify(changed),
          at,
        );
      // Turned on again for another folder than before: what was placed for that one ends.
      if (organizedFor) {
        const before = this.row<{ organize_identity: string | null }>("SELECT organize_identity FROM work_project_settings WHERE project = ?", project);
        if (before?.organize_identity && before.organize_identity !== organizedFor) this.deps.organization?.replaced(project, at);
      }
      // Off with Team or agent claims by the statement above already (migration 45).
      if (organize !== this.settings(project).organize)
        this.db
          .prepare("UPDATE work_project_settings SET organize = ?, organize_identity = coalesce(?, organize_identity) WHERE project = ?")
          .run(organize as string, organizedFor ?? null, project);
      if (mode === "off") {
        for (const c of this.rows<ClaimRow>("SELECT * FROM work_claims WHERE project = ? AND state = 'active'", project))
          this.endClaim(c, "policy-ended", "project-off", { kind: "owner" }, at, { decision });
        for (const card of this.rows<CardRow>("SELECT * FROM work_claim_requests WHERE project = ? AND state = 'pending'", project))
          this.closeCard(card, "stale", "project-off", { kind: "owner" }, at, decision);
      } else if (current.mode === "allow" && mode !== "allow") {
        for (const c of this.rows<ClaimRow>("SELECT * FROM work_claims WHERE project = ? AND state = 'active' AND basis = 'allow-corroborated'", project))
          this.endClaim(c, "policy-ended", "left-allow", { kind: "owner" }, at, { decision });
      }
      return { ...this.settings(project), decision };
    });
  }

  // ---- agent operations (src/working-claims-tools.ts) ----

  /** The caller's view of the board: its own project's tasks only, projected for it (rule 2), after settling what is due. */
  view(caller: AgentCaller): {
    project: string | null;
    mode: AgentWriteMode;
    tasks: AgentTask[];
    counts: Record<BoardColumn, number>;
    designations: AgentDesignation[];
    /** Only for the session whose own live designation leads this project's run and may propose its plan. */
    run?: LeaderRunView;
    /** Set where a task a plan created shows its holder's proposal to a reviewer, or a reviewer's verdicts to its holder. */
    reviewed?: true;
    /** For the leader of a run only, and only when there are any: loops of sessions waiting on each other among the run's tasks it sees. */
    waitingLoops?: WaitingLoop[];
    /** Set when `waitingLoops` isn't complete (see `Board.waitingLoopsMore`). */
    waitingLoopsMore?: true;
  } {
    const counts = Object.fromEntries(BOARD_COLUMNS.map((c) => [c, 0])) as Record<BoardColumn, number>;
    const at = this.clock();
    return this.tx(() => {
      this.settleDue(at);
      const allowed = (!caller.current || caller.current()) && this.deps.access.check(caller.principal, caller.integration).ok;
      const project = allowed ? this.deps.projectOf(caller.principal.workspace) : null;
      if (!project) return { project: null, mode: "off" as AgentWriteMode, tasks: [], counts, designations: [] };
      const session = sessionKey(caller.principal);
      if (this.proposesFrom(caller.principal.workspace)) this.sighted(session, caller.principal.trust, at);
      const all = this.state.tasks();
      const byId = new Map(all.map((t) => [t.id, t]));
      const visible = all.filter((t) => t.project === project);
      const inView = new Set(visible.map((t) => t.id));
      const active = new Map(this.rows<ClaimRow>("SELECT * FROM work_claims WHERE project = ? AND state = 'active'", project).map((c) => [c.task, c]));
      const mine = new Map(this.rows<CardRow>("SELECT * FROM work_claim_requests WHERE session = ? AND state = 'pending'", session).map((r) => [r.task, r]));
      const limits = this.settings(project).limits;
      // A pending offer shows to the session it names, and to everyone else only as a reservation. A held offer shows
      // to neither: the owner hasn't let it through.
      const offered = this.offers.pendingIn(project);
      // A run's task that names a session is reserved for it whether or not its offer is there yet.
      const planned = this.team.reservations(project);
      const settings = this.settings(project);
      // Which tasks this call could review now, under any of the caller's own live designations here: the write's own
      // check. Worked out once, before anything is answered, and every part of the answer goes by it.
      const grants = this.rows<DesignationRow>("SELECT * FROM work_designations WHERE project=? AND session=? AND state='live'", project, session);
      const reviews = grants.filter((d) => {
        const actions = settings.mode === "off" ? null : this.granted(d);
        return actions !== null && actionRefusal(actions, "review", caller.principal.trust) === null;
      });
      const reviewable = new Set(
        visible
          .filter((t) =>
            reviews.some((d) => (!d.scope || this.placement(caller.principal.workspace) === project) && this.covers(t.id, d.id, caller.integration)),
          )
          .map((t) => t.id),
      );
      const me = { session, integration: caller.integration };
      // The leader's view: null for every caller but the session whose designation leads this project's run.
      const led = this.runLedBy(grants, project, settings);
      const oversees = led && this.overseer(caller, project, led);
      // The run's leader isn't told which session worked on a task it could review. For it this goes by what is
      // recorded alone, so that while its placement or the project's identity can't be read the name stays hidden:
      // it could review the task again a moment later.
      const unnamed = led
        ? new Set(visible.filter((t) => reviewable.has(t.id) || reviews.some((d) => this.delegation(t.id)?.scope === d.scope)).map((t) => t.id))
        : reviewable;
      const may = {
        message: (to: string) => this.mayMessage(caller, to),
        offer: led !== null && settings.offers === "designated" && this.usable(caller, project, led.leader, "offer"),
      };
      const overseenTasks = new Set<string>();
      const tasks = visible.map((t): AgentTask => {
        const reviewing = reviewable.has(t.id);
        const hideHolder = unnamed.has(t.id);
        const overseen = !!oversees?.(t.id);
        if (overseen) overseenTasks.add(t.id);
        const claim = active.get(t.id);
        const offer = offered.get(t.id);
        const unmet = t.dependencies.filter((d) => byId.get(d)?.status !== "done");
        const column: BoardColumn = t.status !== "open" ? t.status : claim ? claim.progress : unmet.length ? "waiting" : "ready";
        counts[column]++;
        const card = mine.get(t.id);
        const reported = this.reportedEvidence(t);
        const fromPlan = this.deps.plans?.agentText(t.id, t.acceptance);
        const answered = claim?.session === session && this.team.blockerAnsweredBy(claim);
        const attention = led && overseen ? this.team.needsAttention(t.id, hideHolder, may) : [];
        return {
          id: t.id,
          title: t.title,
          objective: t.objective,
          acceptance: t.acceptance,
          assignee: t.assignee,
          status: t.status === "open" && claim ? claim.progress : t.status,
          column,
          revision: t.revision,
          dependencies: t.dependencies.filter((d) => inView.has(d)),
          dependents: visible.filter((o) => o.dependencies.includes(t.id)).map((o) => o.id),
          waitingOnTaskOutsideView: unmet.some((d) => !inView.has(d)),
          claim: !claim
            ? null
            : claim.session === session
              ? {
                  id: claim.id,
                  progress: claim.progress,
                  lapsesAt: iso(claim.renewed_at + limits.lapseAfterMs),
                  ...(claim.blocked_on !== null &&
                    (inView.has(claim.blocked_on) ? { blockedOn: claim.blocked_on } : { blockedOnTaskOutsideView: true as const })),
                  ...(answered && { blockerAnsweredBy: answered }),
                  ...this.ownWait(claim.id),
                  ...this.ownProposal(claim.id),
                }
              : { heldByAnotherSession: true },
          request: card ? { id: card.id, expiresAt: iso(card.expires_at) } : null,
          evidence: t.evidence.map((e) => {
            const by = reported.find((r) => r.label === e.label && r.ref === e.ref);
            // A caller that can review now isn't told which other session reported a task's evidence: that session held
            // the task, and may hold it again. The owner's board keeps the attribution.
            const named = by && (!hideHolder || by.reportedBy === session) ? { ...e, reportedBy: by.reportedBy } : e;
            // What the Team rule confirmed is never told as the owner's word.
            return by?.confirmedBy ? { ...named, confirmedBy: by.confirmedBy } : named;
          }),
          ...(offer
            ? offer.session === session
              ? { offer: { id: offer.id, from: offer.maker, expiresAt: iso(offer.expires_at as number) } }
              : { reservedForAnotherSession: true as const }
            : t.status === "open" && (planned.get(t.id) ?? session) !== session && { reservedForAnotherSession: true as const }),
          ...((claim?.session === session || offer?.session === session) &&
            this.earlierReviews(t.id, project, claim?.session === session ? claim.id : null, me)),
          ...((claim?.session === session || offer?.session === session) && this.handedTo(t.id, session)),
          ...(reviewing && claim && this.reviewableBy(me, project, t, claim)),
          ...(led &&
            overseen && {
              overseen: { ...this.overseenTask(led.id, t, claim, hideHolder, inView), ...(attention.length > 0 && { needsAttention: attention }) },
            }),
          ...(fromPlan && { fromPlan }),
        };
      });
      const mode = this.settings(project).mode;
      // The designated write's own check, read for this very call: a plain read that records and settles nothing.
      const run = this.deps.plans?.leaderView(project, session, (designation) => {
        try {
          this.readDesignation(caller, project, designation, "propose");
          return true;
        } catch (error) {
          if (error instanceof ClaimError) return false;
          throw error;
        }
      });
      // Loops among the run's tasks the leader sees, and no others: a wait that leaves them is in no loop here.
      const waiting = oversees
        ? waitingLoops(
            [...active.values()]
              .filter((c) => overseenTasks.has(c.task))
              .map((c) => ({
                project,
                session: c.session,
                task: c.task,
                blockedOn: c.blocked_on !== null && overseenTasks.has(c.blocked_on) ? c.blocked_on : null,
              })),
          )
        : { loops: [], more: false };
      const loops = waiting.loops.map((loop) => ({
        ...loop,
        // Where the leader could also review a task, it isn't told who holds it: here as in the task's own entry.
        steps: loop.steps.map((step) => (unnamed.has(step.task) ? { task: step.task, waitsOn: step.waitsOn } : step)),
      }));
      const reviewed = tasks.some(
        (t) => (t.review || (t.claim && "proposal" in t.claim && t.claim.proposal?.verdicts.length)) && this.deps.plans?.created(t.id),
      );
      return {
        project,
        mode,
        tasks,
        counts,
        designations: this.ownDesignations(caller, project, mode, at),
        ...(run && { run }),
        ...(reviewed && { reviewed: true as const }),
        ...(loops.length > 0 && { waitingLoops: loops }),
        ...(waiting.more && { waitingLoopsMore: true as const }),
      };
    });
  }

  /**
   * claim_task, as the tool calls it. A task reserved for another session can't be claimed, but the reservation holds
   * only while that session could still claim: so its listing is read here, before the transaction, where an
   * integration can be asked. Only for a task in the project the caller is placed in now.
   */
  async claimTask(caller: AgentCaller, args: { task?: unknown; offer?: unknown }): Promise<AgentOutcome> {
    const reading = await this.readReservation(caller, args.task, sessionKey(caller.principal));
    return this.claim(caller, args.task, { offer: args.offer, reading });
  }

  /** A task's reservation as read for a caller's call: nothing unless the task is in the project the caller is placed in now. */
  private async readReservation(caller: AgentCaller, taskId: unknown, forSession: string | null): Promise<ReservationReading | null> {
    const task = typeof taskId === "string" && taskId.length <= TASK_LIMITS.id ? this.state.task(taskId) : null;
    if (!task?.project || this.deps.projectOf(caller.principal.workspace) !== task.project) return null;
    return this.offers.readReservation(task.id, forSession);
  }

  /**
   * Requests a claim on one Ready task (rules 4 to 6). Under Allow, a corroborated session's claim takes effect at
   * once; otherwise the request waits for the owner as a single-use card that reserves nothing.
   *
   * The call may name an offer made to the caller (docs/working-state-teams.md §4), to accept it. An offer
   * authorizes nothing, so every check above still runs: under Allow with corroborated identity the claim is created
   * and the offer accepted together; otherwise the request is bound to the offer, and the owner's approval does
   * both. `seen.reading` is the task's reservation as read before this call (claimTask); without one, a task
   * reserved for another session stays reserved.
   *
   * An offer made for an approved plan's task does authorize its claim (docs/adr/0007-team-coordination-loop.md,
   * "Accepting"): naming it creates the claim at once, with no card, under Ask as well as Allow and at any identity
   * trust, for the session it names only. A task a plan reserves for another session is refused at once, whatever the
   * project's setting: a request for it could never be approved.
   */
  claim(caller: AgentCaller, taskId: unknown, seen: { offer?: unknown; reading?: ReservationReading | null } = {}): AgentOutcome {
    const run = (at: number, project: string | null): AgentOutcome => {
      const session = sessionKey(caller.principal);
      const task = this.visibleTask(caller, project, taskId);
      this.requireCoverage(task.id);
      const settings = this.acquiring(task);
      const actor = this.actorOf(caller);
      const planned = this.team.reservedFor(task.id);
      if (planned !== null && planned !== session) throw reserved();
      // The offer the call names: pending, made to this session, for this task. Anything else is one refusal.
      const offer = seen.offer === undefined ? null : this.offers.named(session, project, seen.offer, task.id);
      const held = this.row<ClaimRow>("SELECT * FROM work_claims WHERE task = ? AND session = ? AND state = 'active'", task.id, session);
      if (held) {
        this.event(actor, { action: "claim", outcome: "existing", request: caller.request, task: task.id, revision: task.revision, claim: held.id }, at);
        return { ok: true, state: "active", claim: held.id, existing: true };
      }
      if (offer && this.team.accepting(offer, session)) {
        this.ready(task);
        this.sessionRoom(session, settings.limits);
        const id = this.insertClaim(task, caller.principal, caller.integration, "plan-offer", null, at, offer.id);
        this.event(
          actor,
          { action: "claim", outcome: "active", request: caller.request, task: task.id, revision: task.revision, claim: id, offer: offer.id },
          at,
        );
        this.offers.claimed(task.id, id, offer.id, actor, at, caller.request);
        // The owner has nothing left to decide about a request it made for this task before.
        for (const card of this.rows<CardRow>("SELECT * FROM work_claim_requests WHERE task = ? AND session = ? AND state = 'pending'", task.id, session))
          this.closeCard(card, "stale", "claimed", actor, at);
        return { ok: true, state: "active", claim: id, lapsesAt: iso(at + settings.limits.lapseAfterMs), offer: offer.id, accepted: true };
      }
      const waiting = this.row<CardRow>("SELECT * FROM work_claim_requests WHERE task = ? AND session = ? AND state = 'pending'", task.id, session);
      if (waiting) {
        this.event(
          actor,
          {
            action: "claim-request",
            outcome: "existing",
            request: caller.request,
            task: task.id,
            revision: task.revision,
            card: waiting.id,
            offer: waiting.offer,
          },
          at,
        );
        // An existing request stays as it was made: one that named no offer isn't bound to this one by a later call.
        return {
          ok: true,
          state: "pending-approval",
          request: waiting.id,
          existing: true,
          ...(waiting.offer !== null && { offer: waiting.offer }),
          ...(offer &&
            waiting.offer !== offer.id && {
              boundToOffer: false,
              note: "This request was made without naming the offer and isn't bound to it. If the owner approves it, the claim is created and the offer ends without being recorded as accepted.",
            }),
        };
      }
      this.ready(task);
      this.sessionRoom(session, settings.limits);
      if (this.claimsAtOnce(settings, caller.principal.trust)) {
        const id = this.insertClaim(task, caller.principal, caller.integration, "allow-corroborated", null, at, offer?.id ?? null);
        this.event(
          actor,
          { action: "claim", outcome: "active", request: caller.request, task: task.id, revision: task.revision, claim: id, offer: offer?.id },
          at,
        );
        this.offers.claimed(task.id, id, offer?.id ?? null, actor, at, caller.request);
        return { ok: true, state: "active", claim: id, lapsesAt: iso(at + settings.limits.lapseAfterMs), ...(offer && { offer: offer.id, accepted: true }) };
      }
      this.requestRoom(session, settings.limits);
      const id = randomUUID();
      this.db
        .prepare(
          `INSERT INTO work_claim_requests(id, task, project, revision, terms, session, integration, principal, trust, state, created_at, expires_at, offer)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?)`,
        )
        .run(
          id,
          task.id,
          task.project as string,
          task.revision,
          termsOf(task),
          session,
          caller.integration,
          JSON.stringify(caller.principal),
          caller.principal.trust,
          at,
          at + settings.limits.requestExpiresAfterMs,
          offer?.id ?? null,
        );
      this.event(
        actor,
        { action: "claim-request", outcome: "pending", request: caller.request, task: task.id, revision: task.revision, card: id, offer: offer?.id },
        at,
      );
      return {
        ok: true,
        state: "pending-approval",
        request: id,
        expiresAt: iso(at + settings.limits.requestExpiresAfterMs),
        ...(offer && { offer: offer.id }),
      };
    };
    // An offer the call doesn't carry is left out of what its request id is bound to, as before offers existed.
    return this.agentWrite(
      caller,
      "claim",
      { task: taskId, offer: seen.offer },
      run,
      (at) => this.offers.settle(seen.reading, at),
      (at, project) => (seen.offer === undefined ? null : this.noRoomForPlanOffer(caller, project, taskId, seen.offer, at)),
    );
  }

  /**
   * A session tried to accept a plan's offer and holds as many claims as it may: the refusal it gets, after the
   * attempt is recorded, outside the refused operation, so that room coming back wakes it once for this attempt.
   * Null for every other call, which the operation itself then answers.
   */
  private noRoomForPlanOffer(caller: AgentCaller, project: string | null, taskId: unknown, offerId: unknown, at: number): ClaimError | null {
    let offer: OfferRow | null;
    try {
      offer = this.planOffer(caller, project, this.visibleTask(caller, project, taskId), offerId);
    } catch (error) {
      if (!(error instanceof ClaimError)) throw error;
      return null;
    }
    if (!offer) return null;
    const { session, project: placed } = offer;
    const refused = refusedBy(() => this.sessionRoom(session, this.settings(placed).limits));
    if (refused) this.team.refusedForRoom(offer, at);
    return refused;
  }

  /**
   * A plan's offer that this session could accept now, if it has room for one more claim: every other check
   * claim_task makes of one. Null for an offer that isn't a plan's.
   */
  private planOffer(caller: AgentCaller, project: string | null, task: TaskRecord, offerId: unknown): OfferRow | null {
    const session = sessionKey(caller.principal);
    this.acquiring(task);
    const offer = this.offers.named(session, project, offerId, task.id);
    if (!this.team.accepting(offer, session)) return null;
    this.ready(task);
    return offer;
  }

  /**
   * assign_task, as the tool calls it (docs/working-state-teams-specs.md M4). What an integration must be asked is
   * read here, before the transaction: the named session's listing, and the listing of the session the task is
   * reserved for now, if any. Only for a caller that holds the designation it names, and a task in its project: no
   * other call makes an integration look anything up.
   */
  /** A delegated worker never gains the automatic claim reserved for a named plan offer. */
  authorizeWorker(caller: AgentCaller, project: string, task: string, designation: string) {
    this.checkDesignation(caller, project, designation, "offer");
    if (this.settings(project).offers !== "designated") throw new ClaimError("owner-only", "This project only permits owner offers.");
    const visible = this.visibleTask(caller, project, task);
    this.requireCoverage(task, designation, caller.integration);
    this.ready(visible);
  }

  async assignTask(
    caller: AgentCaller,
    args: { designation?: unknown; task?: unknown; revision?: unknown; to?: unknown; withdraw?: unknown },
    delegated?: { confirmReplacement?: () => Promise<void>; beforeOffer: () => (result: AgentOutcome) => void },
  ): Promise<AgentOutcome> {
    let leader = false;
    if (args.withdraw === undefined && typeof args.task === "string" && typeof args.designation === "string") {
      const project = this.deps.projectOf(caller.principal.workspace);
      try {
        const d = this.readDesignation(caller, project, args.designation, "offer");
        leader = !!project && this.inView(project, args.task) && this.covers(args.task, d.id, caller.integration);
      } catch (error) {
        // Only the committing transaction returns a decision, including a refusal.
        if (!(error instanceof ClaimError)) throw error;
      }
    }
    const reading = leader ? await this.readReservation(caller, args.task, null) : null;
    const toNow = leader ? await this.offers.eligibilityOf(args.to) : undefined;
    // The named worker may have returned while the new recipient's listing was being read.
    if (delegated?.confirmReplacement) await delegated.confirmReplacement();
    return this.assign(caller, args, { reading, toNow, beforeOffer: delegated?.beforeOffer });
  }

  /**
   * A leader, naming its designation, offers a Ready task to a session, or withdraws an open offer it made. One agent
   * write: identity, request id and rate first, then the designated-write check, then the offer's own checks in the
   * specification's order (src/working-offers.ts). `seen` is what assignTask read before this transaction; without
   * it the named session can't be told, and nothing is offered.
   */
  assign(
    caller: AgentCaller,
    args: { designation?: unknown; task?: unknown; revision?: unknown; to?: unknown; withdraw?: unknown },
    seen: { reading?: ReservationReading | null; toNow?: SessionNow; beforeOffer?: () => (result: AgentOutcome) => void } = {},
  ): AgentOutcome {
    return this.agentWrite(
      caller,
      "assign",
      args,
      (at, project) => {
        const finish = seen.beforeOffer?.();
        const result =
          args.withdraw === undefined ? this.offers.assign(caller, project, args, at, seen.toNow) : this.offers.withdraw(caller, project, args, at);
        if (
          !finish &&
          args.withdraw === undefined &&
          typeof args.to === "string" &&
          this.db.prepare("SELECT 1 FROM team_worker_requests WHERE action='create' AND state<>'released' AND session=?").get(args.to)
        )
          throw new ClaimError("reserved", "A temporary worker needs an authorized task offer.");
        finish?.(result);
        if (finish && result.ok && result.state === "pending" && typeof result.offer === "string") this.team.delegatedOffer(result.offer, at);
        return result;
      },
      (at) => this.offers.settle(seen.reading, at),
    );
  }

  // ---- session organization (src/organize.ts, docs/adr/0008-session-organization.md) ----

  /** Whether some project has its sessions organized: what a tool list can know of it (`listed`), as for Team below. A plain read. */
  organizesAnywhere(): boolean {
    return !!this.deps.organization && !!this.row("SELECT 1 FROM work_project_settings WHERE organize <> 'off' LIMIT 1");
  }

  /** Whether the sessions of this folder's project are organized: its project is told for certain. */
  private organizesFrom(workspace: string | null): boolean {
    const on = (project: string | null | undefined) => !!project && this.settings(project).organize !== "off";
    return on(this.deps.projectOf(workspace)) && on(this.projectNow(workspace));
  }

  /** organize_sessions, one agent write: identity, access, grant, replay and record are those of a task's. */
  organizeSessions(caller: AgentCaller, args: Record<string, unknown>): AgentOutcome {
    const organization = this.deps.organization;
    // As with propose_plan: the tool is offered to every session while any project is organized. Where the caller's
    // isn't, or can't be told, the call is no task write: nothing is settled, counted or recorded for it.
    if (!organization || !this.organizesFrom(caller.principal.workspace)) return refusal(organizeOff());
    return this.agentWrite(caller, "organize", args, (at, project) => organization.answer(caller, project, args, at));
  }

  /** What `read` answers of the caller's own project, after settling what is due: for the organization's reads. Null: no access, or no project. */
  inProject<T>(caller: AgentCaller, read: (project: string, at: number) => T): T | null {
    const at = this.clock();
    return this.tx(() => {
      this.settleDue(at);
      const allowed = (!caller.current || caller.current()) && this.deps.access.check(caller.principal, caller.integration).ok;
      const project = allowed ? this.deps.projectOf(caller.principal.workspace) : null;
      return project ? read(project, at) : null;
    });
  }

  /**
   * Whether the caller leads its project's Team, for the whole of it: one of its own live designations here grants
   * overseeing at this call's trust, by the check every designated call gets. Whether a run is open doesn't matter.
   * Never by a designation the engine made for one run (a standby that took the run over): that one leads its run.
   */
  leadsProject(caller: AgentCaller, project: string): boolean {
    return (
      this.settings(project).team !== "off" &&
      this.rows<{ id: string }>(
        "SELECT id FROM work_designations WHERE project = ? AND session = ? AND state = 'live' AND scope = '' AND id NOT IN (SELECT designation FROM team_autonomy_standbys)",
        project,
        sessionKey(caller.principal),
      ).some((d) => this.usable(caller, project, d.id, "oversee"))
    );
  }

  /** The tasks whose holder the caller isn't told: those it could review itself, now or a moment later (`view`). */
  anonymousTo(caller: AgentCaller, project: string): Set<string> {
    const reviews = this.rows<DesignationRow>(
      "SELECT * FROM work_designations WHERE project = ? AND session = ? AND state = 'live'",
      project,
      sessionKey(caller.principal),
    ).filter((d) => {
      const actions = this.granted(d);
      return actions !== null && actionRefusal(actions, "review", caller.principal.trust) === null;
    });
    return new Set(
      this.state
        .tasks()
        .filter(
          (t) =>
            t.project === project && reviews.some((d) => !d.scope || this.delegation(t.id)?.scope === d.scope || this.covers(t.id, d.id, caller.integration)),
        )
        .map((t) => t.id),
    );
  }

  /** The project's folder as it can be identified now, or null. The same reading a delegated part of a project is held to. */
  projectIdentity(project: string): string | null {
    return this.identity(project);
  }

  /**
   * Whether Team is on in any project, with plans wired in: the one thing a tool list can know of Team, since tools
   * are listed before any session is known (propose_plan's `listed`). A plain read. It names no project.
   */
  teamAnywhere(): boolean {
    return !!this.deps.plans && !!this.row("SELECT 1 FROM work_project_settings WHERE team <> 'off' AND mode <> 'off' LIMIT 1");
  }

  /**
   * Whether any session holds a live designation that grants `action`, in any project: what a tool list can know of
   * an action before any session is known. A plain read. It names nobody.
   */
  grantedAnywhere(action: string): boolean {
    return !!this.row("SELECT 1 FROM work_designations d, json_each(d.actions) a WHERE d.state = 'live' AND a.value = ? LIMIT 1", action);
  }

  /**
   * The project the caller coordinates (docs/team-coordinator.md): the one it is placed in, where one of its own live
   * designations for the whole project grants "coordinate" to this call, by the designated write's own checks. A
   * role in one workstream coordinates nothing. A plain read, as `couldAct` is. Null: it coordinates no project.
   */
  coordinates(caller: AgentCaller): string | null {
    if (caller.current && !caller.current()) return null;
    const project = this.deps.projectOf(caller.principal.workspace);
    if (!project) return null;
    const live = this.rows<{ id: string }>(
      "SELECT id FROM work_designations WHERE project = ? AND session = ? AND state = 'live' AND scope = ''",
      project,
      sessionKey(caller.principal),
    );
    const may = live.some(({ id }) => {
      try {
        this.readDesignation(caller, project, id, "coordinate");
        return true;
      } catch (error) {
        if (error instanceof ClaimError) return false;
        throw error;
      }
    });
    return may ? project : null;
  }

  /**
   * The project this caller may act in for the owner, with the designation that says so, or null: the project its
   * folder is in now, when one of its live designations for the whole project grants "direct" to this call, by the
   * designated write's own checks. That alone allows nothing: the authority the owner wrote decides each act
   * (src/team-coordination.ts). A plain read.
   */
  directs(caller: AgentCaller): { project: string; designation: string; session: string } | null {
    if (caller.current && !caller.current()) return null;
    const project = this.deps.projectOf(caller.principal.workspace);
    if (!project) return null;
    const session = sessionKey(caller.principal);
    for (const { id } of this.rows<{ id: string }>(
      "SELECT id FROM work_designations WHERE project = ? AND session = ? AND state = 'live' AND scope = '' ORDER BY created_at, id",
      project,
      session,
    )) {
      try {
        this.readDesignation(caller, project, id, "direct");
        return { project, designation: id, session };
      } catch (error) {
        if (!(error instanceof ClaimError)) throw error;
      }
    }
    return null;
  }

  /**
   * Whether a session is open in a folder of this project now, as a designation reads it: asked of its integration's
   * listing, which can't be asked inside a transaction. "unknown" is not a verdict on the session. A plain read.
   */
  async openIn(session: string, project: string): Promise<"open" | "closed" | "unknown"> {
    const named = SESSION_KEY.exec(session);
    if (!named) return "closed";
    const principal: AgentSessionPrincipal = { kind: "agent-session", agent: named[1], sessionId: named[2], workspace: null, evidence: [], trust: "routing" };
    const listed: SessionNow = this.deps.sessionNow ? await this.deps.sessionNow(principal, principal.agent) : { unavailable: true };
    if (listed === null) return "closed";
    if ("unavailable" in listed) return "unknown";
    return this.deps.projectOf(listed.workspace) === project ? "open" : "closed";
  }

  /**
   * The same without waiting, for a write to read last, where the session's own source can say (SessionSource.openNow).
   * undefined: that source can't say without waiting, and the caller goes by what `openIn` answered before the write.
   */
  openNowIn(session: string, project: string): boolean | undefined {
    const now = this.deps.openNow?.(session);
    if (now === undefined) return undefined;
    return now !== false && this.deps.projectOf(now.workspace) === project;
  }

  /**
   * A workstream's leader named under the project coordinator's authority (src/team-coordination.ts): the owner's own
   * scoped grant, by the same preview (`scopePreview`), decided in the write. A session list alone authorizes
   * nothing, so the write refuses unless the project's folder is the one the authority recorded, the designations the
   * grant would end are exactly the ones the coordinator read, and none of them has an open offer or an undecided
   * review unless the owner's terms let a replacement end those. `allowed.still` runs first in that transaction and
   * `allowed.made` last: a throw from either leaves everything as it was. Every history names the engine.
   */
  async grantUnder(
    request: { project: string; scope: string; session: string; role: string; epoch: number },
    terms: { identity: string; ends: readonly string[]; endOpen: boolean },
    allowed: Allowed & { still: () => void; made: (designation: string) => void },
  ): Promise<{ designation: string; replaced: string[] }> {
    const scoped: ScopeRequest = { kind: "grant", ...request };
    const verify = () => {
      const next = this.scopePreview(scoped);
      if (!next.identity || next.identity !== terms.identity)
        throw new ClaimError("scope-unavailable", "The project's folder isn't the one this authority was written for. Nothing changed. Escalate to the owner.");
      const ends = next.summary.affected.map((a) => a.id).sort();
      if (ends.length !== terms.ends.length || [...terms.ends].sort().some((id, i) => id !== ends[i]))
        throw new ClaimError("stale", "Who leads this workstream changed since you read it. Nothing changed. Read it again.");
      if (!terms.endOpen && next.summary.affected.some((a) => a.offers.length > 0 || a.reviews.length > 0))
        throw new ClaimError(
          "outside-authority",
          "The leader this would replace has open offers or undecided reviews, and your authority doesn't let a replacement end them. Nothing changed. Escalate to the owner.",
        );
      return next.identity;
    };
    const leads = this.row<{ id: string }>("SELECT id FROM team_runs WHERE project=? AND leader_scope=? AND state<>'ended'", request.project, request.scope);
    const { designation, replaced } = await this.designate(request.project, request.session, request.role, { scope: request.scope, verify }, leads, allowed);
    return { designation, replaced };
  }

  /**
   * A workstream's run handed to another session under the run's own autonomy policy (src/team-autonomy.ts): the
   * owner's scoped grant for that workstream, by the same preview (`scopePreview`), decided in the write. It stays in
   * the workstream: the grant is for `scope`, under the project's folder as verified in the write, and it ends exactly
   * the designation that led the run and no other. Ending that designation ends the offers and undecided reviews that
   * are open under it, so, as for `grantUnder`, the write refuses (`open-work`) while there are any unless the
   * owner's policy said a handoff may end them (`terms.endOpen`). `allowed` is as for `designate`. Every history
   * names the engine.
   */
  async succeed(
    request: { project: string; scope: string; session: string; role: string },
    terms: { replaces: string; endOpen: boolean },
    leads: { id: string },
    allowed: Allowed & { still: () => void; made: (designation: string) => void; last?: () => Promise<void> },
  ): Promise<{ state: DesignationState; designation: string; replaced: string[] }> {
    const scoped: ScopeRequest = { kind: "grant", ...request };
    const verify = () => {
      const next = this.scopePreview(scoped);
      if (!next.identity) throw new ClaimError("scope-unavailable", "Agent Connector can't verify the project's folder now. Nothing changed.");
      const ends = next.summary.affected.map((a) => a.id);
      if (ends.length !== 1 || ends[0] !== terms.replaces) throw new ClaimError("stale", "Who leads this workstream changed. Nothing changed.");
      if (!terms.endOpen && next.summary.affected.some((a) => a.offers.length > 0 || a.reviews.length > 0))
        throw new ClaimError(
          "open-work",
          "The leader this would replace has open offers or undecided reviews, and the run's policy doesn't let a handoff end them.",
        );
      return next.identity;
    };
    return this.designate(request.project, request.session, request.role, { scope: request.scope, verify }, leads, allowed);
  }

  /**
   * The role a workstream's run is led under, by the live designation that leads it: the role, the actions that role
   * has now (what a successor appointed from it would be given), and whether offers or undecided reviews are open
   * under the designation, which its end would end. Null for a designation that isn't live or is for the whole
   * project. A plain read, for the policy that may hand such a run on (src/team-autonomy.ts).
   */
  scopedLead(designation: string): { scope: string; role: string; label: string; actions: string[]; open: boolean } | null {
    const d = this.row<{ id: string; scope: string; role: string }>("SELECT id, scope, role FROM work_designations WHERE id=? AND state='live'", designation);
    const role = d?.scope ? roleTemplate(d.role) : null;
    if (!d || !role) return null;
    const open = this.offers.madeUnder(d.id).length > 0 || this.reviews.activeUnder(d.id).length > 0;
    return { scope: d.scope, role: role.id, label: role.label, actions: [...role.actions], open };
  }

  /** The same of one project, as its owner has it set now. */
  teamIn(project: string): boolean {
    return !!this.deps.plans && !!this.row("SELECT 1 FROM work_project_settings WHERE project = ? AND team <> 'off' AND mode <> 'off'", project);
  }

  /** Whether a task is one of a team run's now: Team on in its project and the run not ended (src/team-work.ts). A plain read. */
  inTeamRun(task: string): boolean {
    return this.team.named(task) !== null;
  }

  /**
   * propose_plan (docs/adr/0007-team-coordination-loop.md, "Plans"), one agent write. The session whose own live
   * designation leads its project's run, and grants proposing at this call's trust, proposes that run's plan. The
   * call names that run and that designation, as every designated call names its designation: neither is looked up
   * for it. Any other call gets one fixed refusal, whatever the reason. A plan that was taken is answered only as
   * received: what it names, whom it names and what it would conflict with are the owner's to see
   * (src/team-plans.ts).
   */
  proposePlan(caller: AgentCaller, args: PlanRequestArgs): AgentOutcome {
    // The tool is offered to every session while any project has Team on. Where the caller's has it off, the call is
    // answered as it always would be and is no task write there: nothing is settled, counted or recorded for it.
    // Nor is it one where the caller's project can't be told: it could be that of a project with Team off.
    if (!this.proposesFrom(caller.principal.workspace)) return refusal(new ClaimError("no-plan-request", NO_PLAN_REQUEST));
    return this.agentWrite(caller, "propose", { ...args }, (at, project) => {
      if (!this.deps.plans) throw new ClaimError("no-plan-request", NO_PLAN_REQUEST);
      const proposer = this.planCaller(caller, project);
      const outcome = this.deps.plans.propose(proposer, project, args, at);
      this.event(this.actorOf(caller), { action: "propose", outcome: "received", request: caller.request, designation: args.designation as string }, at);
      this.changed = true;
      return outcome;
    });
  }

  /** Whether plans can be proposed in this project at all: Team and agent claims are on there. */
  private plansIn(project: string | null): boolean {
    if (!project || !this.deps.plans) return false;
    const settings = this.settings(project);
    return settings.team !== "off" && settings.mode !== "off";
  }

  /** Whether they can be from this folder: its project is told for certain. That is read only where the answer could be yes. */
  private proposesFrom(workspace: string | null): boolean {
    return this.plansIn(this.deps.projectOf(workspace)) && this.plansIn(this.projectNow(workspace) ?? null);
  }

  /** The caller of propose_plan as src/team-plans.ts reads it, inside the write's transaction. */
  private planCaller(caller: AgentCaller, project: string | null, placed?: string): PlanCaller {
    return {
      session: sessionKey(caller.principal),
      mayPropose: (designation) => {
        if (placed === undefined) this.checkDesignation(caller, project, designation, "propose");
        // Read, with no call that would show where the session is.
        else this.readDesignation(caller, project, designation, "propose", placed);
      },
    };
  }

  /**
   * What a plan's card reads of the sessions a plan names before its tasks exist: what claim_task and review_task
   * would find of a session itself, each from the check that call makes here and in src/working-reviews.ts. A plain
   * read, for the owner: it settles nothing, records nothing and grants nothing. What one call of this returns reads
   * each folder once, as one list_tasks does (placement): ask for it once for each card.
   */
  planReview(): PlanReviewReadings {
    const folders = noFolders();
    const reading = <T>(read: () => T): T => this.once(read, folders);
    const named = (session: string) => ({ session, integration: SESSION_KEY.exec(session)?.[1] ?? "" });
    // The claims the session's next write ends before it is decided (tx, settleDue, settleCallerTrust): read here, so
    // they aren't counted against the session, and ended by that write alone.
    const ending = (trust: TrustLevel) => {
      const at = this.clock();
      return (c: ClaimRow) => this.claimDue(c, at) !== null || this.trustDropped(c, trust);
    };
    return {
      placed: (folder) => reading(() => this.projectNow(folder)),
      observed: (sessions) => {
        const records = this.lastObserved(sessions);
        return new Map(sessions.map((s) => [s, { connections: [...(this.deps.connections?.(s) ?? [])], record: records.get(s) ?? null }]));
      },
      counts: (trust, settings) => this.reviews.counts(trust, settings),
      // Accepting the plan's offer makes the claim at once, at any trust and under Ask too: it asks the owner for
      // nothing, so only the room for one more claim can stop it.
      claiming: (session, settings, trust) => {
        const over = ending(trust);
        return refusedBy(() => this.sessionRoom(session, settings.limits, over))?.message ?? null;
      },
      reviewing: (principal, trust, placed, project, scope) => {
        const caller: AgentCaller = { principal: { ...principal, trust }, integration: principal.agent, request: "" };
        const held = this.rows<DesignationRow>(
          "SELECT * FROM work_designations WHERE project = ? AND session = ? AND state = 'live'",
          project,
          sessionKey(principal),
        ).filter((d) => d.scope === scope && !!this.granted(d)?.includes("review"));
        if (!held.length) return "none";
        // As a review is taken (WorkReviews.take): the designated write's check, then that it covers the task, which
        // approval would delegate to this part of the project under the identity it has now.
        return reading(() => {
          const part = { scope, identity: scope ? this.identity(project) : null };
          return held.some(
            (d) => refusedBy(() => this.readDesignation(caller, placed, d.id, "review")) === null && this.coversPart(project, part, d.id, caller.integration),
          )
            ? "usable"
            : "not-usable";
        });
      },
      delegable: (project, folder) => {
        const now = reading(() => this.delegable(project, folder));
        return "refused" in now ? { code: now.refused.code, message: now.refused.message } : null;
      },
      separate: (reviewer, worker, required) => {
        const independence = this.reviews.independenceFrom(named(reviewer), [named(worker)]);
        return { independence, refused: this.reviews.separationOf(independence, required) };
      },
    };
  }

  /**
   * Why a session couldn't take a review of a task now, or null: the checks a review is taken by (WorkReviews.take),
   * each asked of the code that call asks. A plain read, with no call to go by: where the session is and how well it
   * is identified are its own call's to show, so they are no reason here.
   */
  reviewerStop(session: string, task: string): ReviewerStop | null {
    const project = this.state.task(task)?.project ?? null;
    const caller = callerNamed(session);
    if (!project || !caller || !this.covers(task)) return "scope-unavailable";
    const { principal } = caller;
    if (!this.deps.access.check(principal, caller.integration).ok) return "access-revoked";
    const usable = this.rows<DesignationRow>("SELECT * FROM work_designations WHERE project = ? AND session = ? AND state = 'live'", project, session).some(
      (d) => refusedBy(() => this.readDesignation(caller, project, d.id, "review", project)) === null && this.covers(task, d.id, caller.integration),
    );
    if (!usable) return "needs-role";
    const apart = this.reviews.separate({ session, integration: caller.integration }, task, this.settings(project).reviewSeparation);
    return apart === "separation" ? "not-separate" : apart;
  }

  /**
   * What each session has to do in a run now (src/team-owes.ts): in the whole run, on one task, or with `null` for the
   * run itself. The one answer everything that asks a session for something reads.
   */
  owes(run: string, task?: string | null): Owed[] {
    return this.once(() => owes(this.teamHost, run, task));
  }

  /**
   * Why the call that does what a run asks of a session would be refused now, or null: claim_task with its offer,
   * report_progress with a proposal, review_task or propose_plan, each by the checks that call makes, and after what
   * is due by now has ended, as it does there. A plain read, with no call to go by: where the session is and how well
   * it is identified are its own call's to show, so they are no reason here.
   */
  private refuses(asked: Asked): Stop | null {
    const at = this.clock();
    const { session, task } = asked;
    const caller = callerNamed(session);
    const run = this.row<{ project: string; leader: string | null; leader_scope: string }>("SELECT * FROM team_runs WHERE id = ?", asked.run);
    if (!caller || !run) return { why: "access-revoked", how: "no" };
    const { project } = run;
    const settings = this.settings(project);
    // Held by the session, and not past its time.
    const claimed = () => {
      const claim = this.row<ClaimRow>("SELECT * FROM work_claims WHERE task = ? AND state = 'active'", task as string);
      if (!claim || this.claimDue(claim, at)?.[0] === "lapsed") throw noClaim();
      return claim;
    };
    const proposing = () => {
      const held = this.holding(caller, project, claimed().id);
      this.requireCoverage(held.task.id);
      this.noteRoom(held.claim, held.settings.limits, "proposal");
    };
    const calls: Record<Asked["reason"], { tool: string; check: () => unknown }> = {
      "plan-requested": {
        tool: "propose_plan",
        check: () => this.deps.plans?.requested(this.planCaller(caller, project, project), project, { run: asked.run, designation: run.leader }),
      },
      "task-offered": {
        tool: "claim_task",
        check: () => {
          const visible = this.visibleTask(caller, project, task);
          let offer = this.planOffer(caller, project, visible, asked.record);
          if (
            !offer &&
            this.db
              .prepare(`SELECT 1 FROM team_worker_requests r JOIN team_worker_grants g ON g.id=r.permission
            WHERE r.action='assign' AND r.offer=? AND r.session=? AND g.revoked IS NULL AND g.expires>?`)
              .get(asked.record, session, at)
          ) {
            this.ready(visible);
            offer = this.offers.named(session, project, asked.record, visible.id);
            if (!this.claimsAtOnce(settings, caller.principal.trust)) this.requestRoom(session, settings.limits);
          }
          if (!offer || this.offers.isDue(offer.id, at)) throw new ClaimError("no-offer", "The offer has ended.");
          this.sessionRoom(session, settings.limits, (c) => this.claimDue(c, at) !== null);
        },
      },
      "work-open": { tool: "report_progress", check: proposing },
      "changes-requested": { tool: "report_progress", check: proposing },
      "review-ready": {
        tool: "review_task",
        check: () => {
          claimed();
          const stop = this.reviewerStop(session, task as string);
          if (stop) throw new ClaimError(stop, "The session can't review this task.");
          this.reviews.requireFree(asked.record, { session, integration: caller.integration }, ["routing", "verified"], settings);
        },
      },
    };
    const { tool, check } = calls[asked.reason];
    if (this.teamHost.offered && !this.teamHost.offered(caller.integration, tool)) return { why: "no-tool", how: "no" };
    const refused = refusedBy(check);
    if (!refused)
      return this.writesNow(session, asked.reason === "plan-requested" ? "propose" : "claim", at) >= settings.limits.writesPerMinute
        ? { why: "rate", how: "later" }
        : null;
    const why = refused.code;
    // A part of a project whose folder can't be read now is no word on the session: every check that needs it refuses.
    const scope = task === null ? run.leader_scope : this.delegation(task)?.scope;
    if (why === "separation-unknown" || (scope && why !== "access-revoked" && this.identity(project) === null)) return { why, how: "unknown" };
    return { why, how: LATER.includes(why) ? "later" : "no" };
  }

  /**
   * The identity trust each session was last observed at, and when, from every record the ledger keeps of it: its own
   * task writes (work_events), the sightings its list_tasks leaves on its designations, and those it leaves in a
   * project with Team on, designated or not (team_sightings). The latest is the latest, whichever record holds it. Two
   * at the same moment can't be ordered, so the lower trust is taken. A session with no record is left out.
   *
   * Only what is within the retention these records are kept for: past it housekeeping removes some of them and keeps
   * others (a write about a task stays with its task), so the latest that is left could be an older, higher reading.
   */
  private lastObserved(sessions: readonly string[]): Map<string, { trust: TrustLevel; at: number }> {
    const named = JSON.stringify(sessions);
    const since = this.clock() - UNLINKED_RETENTION_MS;
    const latest = new Map<string, { trust: TrustLevel; at: number }>();
    // One pass over each record for all of them. In SQLite the other columns of a max() are those of the row it is in.
    for (const sql of [
      `SELECT session, seen_trust AS trust, max(seen_at) AS at FROM work_designations
        WHERE seen_trust IS NOT NULL AND session IN (SELECT value FROM json_each(?)) GROUP BY session`,
      "SELECT session, trust, seen_at AS at FROM team_sightings WHERE session IN (SELECT value FROM json_each(?))",
      `SELECT json_extract(actor, '$.session') AS session, json_extract(actor, '$.trust') AS trust, at, max(seq) FROM work_events
        WHERE json_extract(actor, '$.kind') = 'session' AND json_extract(actor, '$.session') IN (SELECT value FROM json_each(?))
        GROUP BY json_extract(actor, '$.session')`,
    ])
      for (const r of this.rows<{ session: string; trust: string; at: number }>(sql, named)) {
        if (r.trust !== "verified" && r.trust !== "corroborated" && r.trust !== "routing") continue;
        if (Number(r.at) <= since) continue;
        const known = latest.get(r.session);
        if (!known || r.at > known.at || (r.at === known.at && meetsTrust(known.trust, r.trust))) latest.set(r.session, { trust: r.trust, at: Number(r.at) });
      }
    return latest;
  }

  /**
   * The identity trust one session was last observed at, or null when no record of it is left: for the reading of who
   * could lead (src/team-leadership.ts). A plain read. It allows nothing: every call is still decided by its own identity.
   */
  observedTrust(session: string): TrustLevel | null {
    return this.lastObserved([session]).get(session)?.trust ?? null;
  }

  /**
   * Why the session that leads a run wouldn't be given the leader's view of this task (`overseer`), or null. A plain
   * read with no call to go by, so its identity is the one it was last observed with. One never observed isn't known
   * to be too low: that session is told, and the read it then makes says which it is.
   */
  leaderBlind(run: string, task: string): LeaderUntold | null {
    return this.once(() => {
      const d = this.row<DesignationRow>(
        "SELECT d.* FROM work_designations d JOIN team_runs r ON r.leader = d.id WHERE r.id = ? AND r.state <> 'ended' AND d.state = 'live'",
        run,
      );
      if (!d) return null;
      const refused = actionRefusal(this.granted(d) ?? [], "oversee", this.lastObserved([d.session]).get(d.session)?.trust ?? "verified");
      if (refused) return refused.code === "identity" ? "identity" : "role";
      return this.covers(task, d.id, d.integration) ? null : "role";
    });
  }

  /**
   * Records that a session listed its tasks in a project with Team on, and at which trust: one row for each session,
   * the latest. Whether or not a plan names it yet, since the owner's card asks how it was last seen once one does.
   * It decides nothing. With Team off nothing is recorded.
   */
  private sighted(session: string, trust: TrustLevel, at: number) {
    if (this.row<{ trust: string }>("SELECT trust FROM team_sightings WHERE session = ?", session)?.trust !== trust) this.changed = true;
    this.db
      .prepare(
        "INSERT INTO team_sightings(session, trust, seen_at) VALUES (?, ?, ?) ON CONFLICT(session) DO UPDATE SET trust = excluded.trust, seen_at = excluded.seen_at",
      )
      .run(session, trust, at);
  }

  /**
   * Whether a plan's new tasks can be delegated to one of this project's workstreams now, and under which folder
   * identity: only the one the plan was written for (`folder`, recorded with the plan). It isn't told from the
   * designations and tasks that stand now: once a call settles, reconcileScopes ends those of a replaced folder, and
   * none is left to say which it was. Refused too when the folder can't be verified, and while any of them still
   * stands on another folder: the next call that settles would end them all, and suspend a task delegated a moment
   * earlier with them.
   */
  private delegable(project: string, folder: string | null): { identity: string } | { refused: ClaimError } {
    const identity = this.identity(project);
    if (!identity)
      return {
        refused: new ClaimError("scope-unavailable", "Agent Connector can't verify this project's folder now, so the plan's tasks can't be delegated."),
      };
    if (identity !== folder)
      return {
        refused: new ClaimError(
          "project-replaced",
          "This project's folder was replaced since this plan was written, so its tasks can't be delegated. Check the folder. To go on in it, decline this plan, designate the leader again, name it to lead the run, and have it propose another.",
        ),
      };
    if (this.scopeRoots().some((r) => r.project === project && r.identity !== identity))
      return {
        refused: new ClaimError(
          "project-replaced",
          "This project's folder was replaced, and designations or delegated tasks made for the other folder still stand, so the plan's tasks can't be delegated now. Check the folder, then try again.",
        ),
      };
    return { identity };
  }

  /**
   * Delegates a task a plan's approval has just created to the workstream its run is led for, inside that approval's
   * transaction: the owner's own delegation (changeScope), under the project identity read now, which must be the
   * folder the plan was written for. For src/team-plans.ts.
   */
  delegateWithin(task: string, scope: string, folder: string | null, at: number, component?: string): void {
    if (!this.db.isTransaction) throw new Error("delegateWithin is called inside the approval's transaction.");
    const now = this.delegable(this.state.task(task)?.project ?? "", folder);
    if ("refused" in now) throw now.refused;
    this.changeScope(task, scope, now.identity, "delegate", at, component);
  }

  /**
   * A progress report on the caller's own active claim: a note, a progress change (in_progress, or blocked with a
   * blocker), a completion proposal bound to the revision the agent saw, or several at once (rules 9 and 11).
   *
   * The call may also carry a structured report (docs/working-state-teams.md §6): a progress report, stored with the
   * note this call records, and a completion report inside the proposal, stored with it. Increment 2's rules still
   * decide the write. A report is checked last, against the task as this transaction reads it, and before anything is
   * written, so a refused report leaves no note, proposal or progress change. Team later checks the stored report.
   */
  report(
    caller: AgentCaller,
    args: {
      claim?: unknown;
      note?: unknown;
      progress?: unknown;
      blocker?: unknown;
      blockedOn?: unknown;
      proposal?: unknown;
      report?: unknown;
      waitingOn?: unknown;
    },
  ): AgentOutcome {
    return this.agentWrite(caller, "report", args, (at, project) => {
      const { claim, task, settings } = this.holding(caller, project, args.claim);
      // Existing claim holders pass holding() independently of any role. A transient
      // outage blocks proposals but does not suspend that independent claim.
      const renewedAt = this.delegation(task.id)?.suspended === 0 ? at : claim.renewed_at;
      if (args.proposal != null) this.requireCoverage(task.id);
      const limits = settings.limits;
      const note = args.note === undefined || args.note === null ? null : args.note;
      if (note !== null && agentText(note, limits.noteChars, false) === null)
        throw new ClaimError("invalid", `A note is text of at most ${limits.noteChars} characters.`);
      const progress = args.progress ?? null;
      if (progress !== null && progress !== "in_progress" && progress !== "blocked") throw new ClaimError("invalid", "progress is in_progress or blocked.");
      const blocker = args.blocker ?? null;
      if (progress === "blocked" && (typeof blocker !== "string" || !blocker.trim() || blocker.length > TASK_LIMITS.blocker))
        throw new ClaimError("invalid", `Blocked progress needs a blocker of at most ${TASK_LIMITS.blocker} characters.`);
      if (progress !== "blocked" && blocker !== null) throw new ClaimError("invalid", "Only blocked progress has a blocker.");
      // A structured blocker (design §5): the task this one waits on. It must be another task the caller can see at
      // this write; any other id gets the refusal every hidden task gets. It changes no dependency and no status.
      const blockedOn = args.blockedOn ?? null;
      if (blockedOn !== null && progress !== "blocked") throw new ClaimError("invalid", "Only blocked progress names the task it waits on.");
      const waitsOn = blockedOn === null ? null : this.visibleTask(caller, project, blockedOn).id;
      if (waitsOn === task.id) throw new ClaimError("invalid", "A task can't wait on itself. Name another task, or leave blockedOn out.");
      const proposal = args.proposal === undefined || args.proposal === null ? null : this.proposalInput(args.proposal, limits.evidencePerProposal);
      const reported = args.report === undefined || args.report === null ? null : args.report;
      // Something the holder started that finishes by itself (src/team-waits.ts): only for a task of a team run, and
      // never with a proposal or a blocker, which each say the opposite.
      const waiting = args.waitingOn === undefined || args.waitingOn === null ? null : this.waitInput(args.waitingOn, limits.noteChars);
      if (waiting && (proposal !== null || progress === "blocked"))
        throw new ClaimError("invalid", "A wait goes with in_progress or a note: not with a completion proposal, and not with blocked progress.");
      if (waiting && this.team.named(task.id) === null) throw new ClaimError("invalid", "Only a task of a team run takes waitingOn. Leave it out.");
      // As the claim stands after this report, the holder must be the one who has something to do when the wait ends:
      // a blocker it reported before still blocks it, and a proposal that waits for its review asks nothing of it.
      if (waiting && progress === null && claim.progress === "blocked")
        throw new ClaimError("invalid", "You reported this task blocked. Report in_progress with the wait once the blocker is gone.");
      if (waiting && this.proposalWaits(claim.id, task))
        throw new ClaimError("invalid", "Your completion proposal waits for its review. There is nothing to wait on until a review asks for changes.");
      if (waiting && waitsOf(this.db, claim.id) >= WAIT_LIMITS.perClaim)
        throw new ClaimError("wait-limit", `A claim reports at most ${WAIT_LIMITS.perClaim} waits. Report what you have, or what blocks you.`);
      if (note === null && progress === null && proposal === null && reported === null && waiting === null)
        throw new ClaimError("invalid", "Report a note, a progress change, a progress report or a completion proposal.");
      if (progress !== null && task.status !== "open")
        throw new ClaimError(
          "owner-status",
          `The owner set this task to ${task.status.replace("_", " ")}; your progress can't change it. Notes are still recorded.`,
        );
      if (proposal && proposal.revision !== task.revision)
        throw new ClaimError(
          "stale-revision",
          `The task changed since you read it: it's at revision ${task.revision}. Read it again before proposing completion.`,
        );
      // Whether the report changes how the claim stands, which it may say a few times more than it may write notes.
      const [blocks, returns] = [progress === "blocked", progress === "in_progress" && claim.progress === "blocked"];
      const ends = waiting === null && openWait(this.db, claim.id) !== null;
      this.noteRoom(claim, limits, proposal !== null ? "proposal" : blocks || returns || ends ? "standing" : "note");
      // The proposal names the task's revision by now, so its report is checked against this revision's criteria.
      const progressOf = reported === null ? null : checkedReport(() => progressReport(reported, task));
      const completionOf =
        proposal === null || proposal.report === null ? null : checkedReport(() => completionReport(proposal.report, proposal, task.acceptance));
      const seq = claim.notes + 1;
      const blockerText = progress === "blocked" ? (blocker as string).trim() : null;
      this.db
        .prepare("INSERT INTO work_claim_notes(claim, seq, at, text, progress, blocker, report, blocked_on) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
        .run(claim.id, seq, at, note === null ? null : (note as string).trim(), progress as string | null, blockerText, stored(progressOf), waitsOn);
      // The blocker's task is kept and cleared with its text: a new blocked report replaces both, in_progress clears both.
      const p = progress as string | null;
      this.db
        .prepare(
          `UPDATE work_claims SET notes = ?, renewed_at = ?, progress = coalesce(?, progress),
             blocker = CASE WHEN ? IS NULL THEN blocker WHEN ? = 'blocked' THEN ? ELSE NULL END,
             blocked_on = CASE WHEN ? IS NULL THEN blocked_on WHEN ? = 'blocked' THEN ? ELSE NULL END WHERE id = ?`,
        )
        .run(seq, renewedAt, p, p, p, blockerText, p, p, waitsOn, claim.id);
      const actor = this.actorOf(caller);
      this.event(
        actor,
        { action: "report", outcome: (progress as string | null) ?? "note", request: caller.request, task: task.id, revision: task.revision, claim: claim.id },
        at,
      );
      let proposalId: string | null = null;
      if (proposal) {
        for (const p of this.rows<ProposalRow>("SELECT * FROM work_proposals WHERE claim = ? AND state = 'pending'", claim.id))
          this.closeProposal(p, "superseded", "newer-proposal", actor, at);
        proposalId = randomUUID();
        this.db
          .prepare("INSERT INTO work_proposals(id, claim, task, revision, evidence, report, state, at) VALUES (?, ?, ?, ?, ?, ?, 'pending', ?)")
          .run(proposalId, claim.id, task.id, proposal.revision, JSON.stringify(proposal.evidence), stored(completionOf), at);
        this.event(
          actor,
          { action: "propose", outcome: "pending", request: caller.request, task: task.id, revision: task.revision, claim: claim.id, proposal: proposalId },
          at,
        );
        this.team.proposed(task.id, at);
        // What it changed is looked at now, whoever is to decide it: the owner may confirm it before any review.
        if (this.team.active()) this.soon("completions");
      }
      if (progress === "blocked") this.team.blocked(task.id, at);
      // Any report is the holder back at its task: the wait it reported before is over. A new one takes its place.
      // A wait on a CI check says now which branch and commit it is on, where the engine can follow that (followed).
      const checks = waiting?.kind === "ci" ? this.deps.teamWork?.checks?.() : undefined;
      const on = checks ? followed(checks, { session: claim.session, project: claim.project, task: task.id }) : null;
      const wait = waiting ? beginWait(this.db, { claim: claim.id, task: task.id, ...waiting, on }, at) : null;
      if (!wait) endWait(this.db, claim.id, "reported", at);
      if (wait) this.team.waitsInBackground(task.id, at);
      // A holder that says in words that it waits isn't taken by them. Where its branch's checks run, it is told how to.
      const goesOn = !wait && !proposalId && progress !== "blocked" && this.team.named(task.id) !== null;
      const source = goesOn ? this.deps.teamWork?.checks?.() : undefined;
      const running = source ? stillRunning(source, { session: claim.session, project: claim.project, task: task.id }) : null;
      return {
        ok: true,
        claim: claim.id,
        note: seq,
        lapsesAt: iso(renewedAt + limits.lapseAfterMs),
        ...(wait && { waitingUntil: iso(wait.until), ...(wait.on && { follows: { branch: wait.on.branch, commit: wait.on.head } }) }),
        ...(running && { checksRunning: { branch: running.branch, commit: running.head, running: running.running, says: CHECKS_RUNNING } }),
        ...(goesOn && !running && !hasWaited(this.db, claim.id) && { ifYouWait: IF_YOU_WAIT }),
        ...(proposalId && {
          proposal: proposalId,
          awaiting: !this.team.byRule(task.id)
            ? "the owner's confirmation"
            : completionOf && failedAcceptance(completionOf)
              ? "a corrected proposal and fresh review, or the owner's confirmation, because verification failed"
              : "an approving review, or the owner's confirmation",
        }),
      };
    });
  }

  /** release_task as the tool calls it: what the end of the caller's claim or offer may free is read first (readFreed). */
  async releaseTask(caller: AgentCaller, args: { claim?: unknown; reason?: unknown; offer?: unknown }): Promise<AgentOutcome> {
    await this.readFreed({ sessions: [sessionKey(caller.principal)] });
    return this.release(caller, args);
  }

  /**
   * The caller gives its active claim back, with a reason (rule 10). Or, naming an offer made to it and nothing
   * else, declines that offer: an offer carries no text, so declining one takes none.
   */
  release(caller: AgentCaller, args: { claim?: unknown; reason?: unknown; offer?: unknown }): AgentOutcome {
    return this.agentWrite(caller, "release", args, (at, project) => {
      if (args.offer !== undefined) {
        if (args.claim !== undefined || args.reason !== undefined)
          throw new ClaimError("invalid", "Name a claim, with a reason, to give it back; or an offer alone, to decline it.");
        return this.offers.decline(caller, project, args.offer, at);
      }
      const { claim, task } = this.holding(caller, project, args.claim);
      if (typeof args.reason !== "string" || !args.reason.trim() || args.reason.length > TASK_LIMITS.blocker)
        throw new ClaimError("invalid", `A reason of at most ${TASK_LIMITS.blocker} characters is required.`);
      this.endClaim(claim, "released", "released", this.actorOf(caller), at, {
        releaseReason: args.reason.trim(),
        request: caller.request,
        revision: task.revision,
      });
      return { ok: true, claim: claim.id, state: "released" };
    });
  }

  /**
   * review_task (docs/working-state-teams.md §7), in one of two forms, each one agent write. Naming a designation and
   * a proposal takes a review of that proposal. Naming a review gives its verdict, which is final and closes nothing:
   * the proposal stays pending, and only the owner confirms or declines it.
   *
   * A verdict refused only because its class is full ends its review, outside the refused operation, so the review
   * stays ended and the proposal is free for another reviewer (WorkReviews.settleRoom).
   */
  review(
    caller: AgentCaller,
    args: { designation?: unknown; proposal?: unknown; review?: unknown; verdict?: unknown; findings?: unknown; summary?: unknown; unknownFields?: unknown },
  ): AgentOutcome {
    const giving = args.review !== undefined;
    const malformed =
      args.unknownFields !== undefined
        ? "review_task takes a designation and a proposal, or a review with its verdict, findings and summary, and nothing else."
        : giving && (args.designation !== undefined || args.proposal !== undefined)
          ? "To give a verdict, name the review alone, with its verdict, findings and summary."
          : !giving && (args.verdict !== undefined || args.findings !== undefined || args.summary !== undefined)
            ? "To take a review, name your designation and the proposal alone. Give the verdict in a second call that names the review."
            : null;
    return this.agentWrite(
      caller,
      "review",
      args,
      (at, project) => {
        if (malformed) throw new ClaimError("invalid", malformed);
        if (!giving) return this.reviews.take(caller, project, args, at);
        const outcome = this.reviews.verdict(caller, project, args, at);
        // A counting approval completes nothing here: the attempt it is tried in reads the turn history first.
        if (this.team.verdictGiven(args.review as string, at)) this.soon("completions");
        return outcome;
      },
      undefined,
      (at, project) => (giving && !malformed ? this.reviews.settleRoom(caller, project, args, at) : null),
    );
  }

  /**
   * The dispatcher refused an identified caller before the tool ran, because its access or eligibility no longer
   * holds, or because its identity doesn't meet the trust the tool needs (src/messaging/agent-api.ts). Like any
   * refusal it is recorded and charged, and its request id keeps the refusal, so a retry with it later gets the same
   * answer. A proposal from a project with Team off, or one that can't be told, is no task write there, refused here
   * or in proposePlan. The same goes for organize_sessions where sessions aren't organized.
   */
  dispatchRefused(
    caller: Pick<AgentCaller, "principal" | "integration" | "request">,
    operation: string,
    args: Record<string, unknown>,
    why: "access" | "identity" = "access",
  ) {
    if (operation === "propose" && !this.proposesFrom(caller.principal.workspace)) return;
    if (operation === "organize" && !this.organizesFrom(caller.principal.workspace)) return;
    const at = this.clock();
    this.tx(() => {
      this.settleDue(at);
      // Its current access and placement can't be established, so it is linked to no task.
      const call = this.callRecord(caller, operation, args, null, at);
      call.refuse(
        why === "identity"
          ? new ClaimError("identity", "This session's identity isn't established well enough for this tool.")
          : new ClaimError("access-or-eligibility", "This session may not act now."),
      );
    });
  }

  // ---- the owner's decisions ----

  /**
   * Approves or declines one pending request (rule 5). Approval rechecks everything in this transaction, against the
   * requester's session as its integration sees it now: access, placement, the project's setting, the task's terms at
   * every revision since the request, readiness and caps. If any check fails, the request is closed as stale with its
   * reason, and no claim is made. A request already closed, or expired by now, records only the owner's attempt.
   *
   * A task reserved for another session closes the request as stale with the reason `reserved`: the reservation is
   * checked where the claim is created. It holds only while that other session could still claim, so its listing is
   * read first, as the requester's is. A request bound to an offer creates the claim and accepts the offer together.
   */
  async decideRequest(cardId: unknown, approve: boolean): Promise<{ state: string; reason?: string; claim?: string }> {
    const first = typeof cardId === "string" ? this.row<CardRow>("SELECT * FROM work_claim_requests WHERE id = ?", cardId) : undefined;
    if (!first) throw new ClaimError("unknown", "There's no such claim request.");
    const seen =
      approve && first.state === "pending" && this.deps.sessionNow ? await this.deps.sessionNow(JSON.parse(first.principal), first.integration) : undefined;
    // As before: a requester whose session can't be confirmed now isn't eligible for this approval.
    const now = seen && "unavailable" in seen ? null : seen;
    const reading = approve && first.state === "pending" ? await this.offers.readReservation(first.task, first.session) : null;
    const at = this.clock();
    return this.tx(() => {
      this.settleDue(at);
      this.offers.settle(reading, at);
      const card = this.row<CardRow>("SELECT * FROM work_claim_requests WHERE id = ?", first.id) as CardRow;
      if (card.state !== "pending") {
        this.event(
          { kind: "owner" },
          { action: approve ? "approve" : "decline", outcome: "not-applied", reason: `request-${card.state}`, task: card.task, card: card.id },
          at,
        );
        return { state: card.state, reason: `request-${card.state}` };
      }
      if (!approve) {
        this.closeCard(card, "declined", "owner-declined", { kind: "owner" }, at);
        return { state: "declined" };
      }
      const principal = JSON.parse(card.principal) as AgentSessionPrincipal;
      const workspace = now === undefined ? principal.workspace : now?.workspace;
      const task = this.state.task(card.task);
      const settings = this.settings(card.project);
      let reason: string | null = null;
      if (now === null) reason = "session-ineligible";
      else if (!this.deps.access.check(principal, card.integration).ok) reason = "access-revoked";
      else if (this.deps.projectOf(workspace ?? null) !== card.project) reason = "placement-changed";
      else if (settings.mode === "off") reason = "project-off";
      else if (!task || task.project !== card.project || this.termsChangedSince(card)) reason = "task-changed";
      let claim: string | null = null;
      if (!reason && task) {
        try {
          this.ready(task);
          this.sessionRoom(card.session, settings.limits);
          // The claim is created here, where the reservation is checked: a task reserved for another session refuses.
          claim = this.insertClaim(task, { ...principal, workspace: workspace ?? null }, card.integration, "owner-approved", card.id, at, card.offer);
        } catch (error) {
          if (!(error instanceof ClaimError)) throw error;
          reason = error.code;
        }
      }
      if (!claim || !task) {
        this.closeCard(card, "stale", reason ?? "task-changed", { kind: "owner" }, at);
        return { state: "stale", reason: reason ?? "task-changed" };
      }
      this.closeCard(card, "approved", "owner-approved", { kind: "owner" }, at, null, claim);
      this.event(
        { kind: "owner" },
        { action: "claim", outcome: "active", task: task.id, revision: task.revision, claim, card: card.id, offer: card.offer },
        at,
      );
      this.offers.claimed(task.id, claim, card.offer, { kind: "owner" }, at);
      return { state: "approved", claim };
    });
  }

  /** The owner ends a claim, as their page sends it: what that may free is read first (readFreed). */
  async ownerRevokes(claimId: unknown): Promise<{ state: string }> {
    await this.readFreed({ claim: claimId });
    return this.revokeClaim(claimId);
  }

  /**
   * Ends an active claim at the owner's word. With `allowed`, under the policy the owner wrote for the claim's run
   * (src/team-autonomy.ts): the history names the engine for it, and `still` is asked inside the transaction.
   */
  revokeClaim(claimId: unknown, allowed?: { still: () => boolean; made?: () => void }): { state: string } {
    const at = this.clock();
    return this.tx(() => {
      this.settleDue(at);
      const claim = typeof claimId === "string" ? this.row<ClaimRow>("SELECT * FROM work_claims WHERE id = ?", claimId) : undefined;
      if (!claim) throw new ClaimError("unknown", "There's no such claim.");
      const actor: Actor = allowed ? { kind: "engine", component: "team-autonomy" } : { kind: "owner" };
      if (claim.state !== "active" || (allowed && !allowed.still())) {
        // What the engine left alone is no event of the owner's, and none at all.
        if (!allowed) this.event(actor, { action: "revoke", outcome: "not-applied", reason: `claim-${claim.state}`, task: claim.task, claim: claim.id }, at);
        return { state: claim.state };
      }
      this.endClaim(claim, "revoked", allowed ? "worker-gone" : "owner-revoked", actor, at);
      // The engine's record of its act, as the last thing: a throw here undoes the ending with it.
      allowed?.made?.();
      return { state: "revoked" };
    });
  }

  /**
   * Confirms or declines a completion proposal under the project's acceptance policy (rule 11). Confirmation is one
   * transaction: after settling what is due, the proposal pending, its claim active, the task at the bound revision and
   * every dependency done. Then the evidence is recorded, the task becomes done, and the claim completes. Otherwise
   * only the attempt is recorded. `shown`: for a run's task, the name of what the page showed with it
   * (TeamTaskView.proposal, ProposalView.shown), which a confirmation is for: without it nothing is confirmed. Nor is a
   * run's task whose changes can't be told yet: `read` is what was read for this confirmation (confirmProposal).
   */
  decideProposal(
    proposalId: unknown,
    confirm: boolean,
    shown?: unknown,
    read: ChangesRead = NO_FOLDERS,
  ): { state: string; reason?: string; waits?: string; task?: TaskRecord } {
    const at = this.clock();
    const ruled = confirm ? this.team.looksFirst(proposalId) : null;
    const looked = ruled === null ? null : this.lookedAt(ruled, read);
    return this.tx(() => {
      this.settleDue(at);
      const p = typeof proposalId === "string" ? this.row<ProposalRow>("SELECT * FROM work_proposals WHERE id = ?", proposalId) : undefined;
      if (!p) throw new ClaimError("unknown", "There's no such proposal.");
      const claim = this.row<ClaimRow>("SELECT * FROM work_claims WHERE id = ?", p.claim) as ClaimRow;
      const attempt = (reason: string, waits?: string) => {
        this.event(
          { kind: "owner" },
          { action: confirm ? "confirm" : "decline-proposal", outcome: "not-applied", reason, task: p.task, claim: p.claim, proposal: p.id },
          at,
        );
        return { state: p.state, reason, ...(waits && { waits }) };
      };
      if (p.state !== "pending") return attempt(`proposal-${p.state}`);
      if (claim.state !== "active") return attempt(`claim-${claim.state}`);
      // Declining is never conditional: under either policy the owner can decline any pending proposal.
      if (!confirm) {
        this.closeProposal(p, "declined", "owner-declined", { kind: "owner" }, at);
        return { state: "declined" };
      }
      const settings = this.settings(claim.project);
      if (!(ACCEPTANCE_POLICIES as readonly string[]).includes(settings.acceptance)) return attempt("policy");
      const task = this.state.task(p.task);
      if (!task || task.revision !== p.revision) return attempt("task-changed");
      if (task.dependencies.some((d) => this.state.task(d)?.status !== "done")) return attempt("dependency-not-done");
      const evidence = evidenceWith(task, p.evidence);
      if (evidence.length > TASK_LIMITS.evidence) return attempt("evidence-full");
      // Under owner-after-review the confirmation also needs a completion report and, among the verdicts that count
      // now, a latest one that approves, from a reviewer who isn't revoked and is still separate enough. Read here, in
      // the confirming transaction. Under the owner policy reviews are shown and decide nothing.
      if (!this.covers(p.task)) return attempt("scope-unavailable");
      const needs = this.reviews.confirmationNeeds(p, settings);
      if (needs) return attempt(needs);
      const unseen = this.team.unseen(p, shown, looked, at);
      if (unseen) return attempt(unseen.reason, unseen.waits);
      return { state: "confirmed", task: this.confirmWithin(p, evidence, { kind: "owner" }, "owner-confirmed", at) };
    });
  }

  /**
   * The owner's confirmation as their page sends it. For a run's task what changed is read first, as an attempt to
   * complete it does: the logs, then the folders, and with them those of the sessions that what waits for that task
   * is offered to, so the confirmation offers it in its own transaction (readChanges). For any other, how the sessions
   * that runs' tasks wait for are listed is read before, and their folders looked at (readWaiting).
   */
  async confirmProposal(proposal: unknown, shown?: unknown) {
    const task = this.team.looksFirst(proposal);
    if (task === null) {
      await this.readWaiting([], proposal);
      return this.decideProposal(proposal, true, shown);
    }
    return this.decideProposal(proposal, true, shown, await this.readWhole(task));
  }

  /** What changed for a task, read for the owner who is there now: again a few times, while a log isn't read to its end. */
  private async readWhole(task: string): Promise<ChangesRead> {
    let read = await this.readChanges(task);
    const whole = () => this.team.covered(task).every((session) => this.lookedAt(task, read).read.has(session));
    for (let tries = 1; tries < COMPLETION_TRIES && !whole(); tries++) read = await this.readChanges(task);
    return read;
  }

  /**
   * The owner's own edit of a task, as their page sends it (WorkingState.update). Setting a run's task to Done while a
   * proposal of it waits settles that proposal too, so this is for what was shown (`shown`), as a confirmation is, and
   * makes the same look. It needs nothing else a confirmation does. Where the page said that something was found which
   * the Team page shows, that is what was shown.
   */
  async editTask(raw: unknown, expectedRevision: unknown, shown?: unknown): Promise<TaskRecord> {
    // Read once, as the update reads it: the proposal is looked up by the id the update will change.
    const input = taskInput(raw);
    const { id, status } = input;
    const waiting = () => {
      const p = this.row<ProposalRow>("SELECT * FROM work_proposals WHERE task = ? AND state = 'pending'", id);
      return status === "done" && p && this.team.shown(p) !== null && this.state.task(p.task)?.revision === expectedRevision ? p : null;
    };
    // An edit can end the task's claim or its offer (cancelled, moved, changed): what that may free is read first.
    // Set to Done with no proposal waiting, it also frees the tasks that wait for this one. Whether a proposal waits
    // is asked again after that reading, and only that answer decides: one can be made meanwhile.
    if (!waiting()) await this.readFreed({ task: id, sessions: status === "done" ? this.team.offeredNext(id) : [] });
    const first = waiting();
    if (!first) return this.state.update(input, expectedRevision);
    const read = this.team.looksFirst(first.id) === null ? NO_FOLDERS : await this.readWhole(first.task);
    const at = this.clock();
    const looked = this.team.looksFirst(first.id) === null ? null : this.lookedAt(first.task, read);
    const done = this.tx((): { task: TaskRecord } | { refused: string } => {
      this.settleDue(at);
      const p = waiting();
      const reason = p && this.team.unseen(p, shown, p.id === first.id ? looked : null, at)?.reason;
      if (reason === "not-shown" || reason === "changed-since-shown") return { refused: EDIT_UNSEEN[reason] };
      return { task: this.state.updateWithin(input, expectedRevision as number, at) };
    });
    // What the look found stays, though the edit isn't made: the page shows it next.
    if ("refused" in done) throw new TaskError(done.refused);
    return done.task;
  }

  /**
   * Confirms a pending proposal, inside the transaction that decided it: by the owner, or by the rule the project's
   * owner turned on (TeamWork.complete), which the records name instead. The proposal and claim close first, so the
   * task's edit finds nothing left to end.
   */
  private confirmWithin(p: ProposalRow, evidence: TaskEvidence[], actor: Actor, reason: string, at: number): TaskRecord {
    const task = this.state.task(p.task) as TaskRecord;
    const claim = this.row<ClaimRow>("SELECT * FROM work_claims WHERE id = ?", p.claim) as ClaimRow;
    this.closeProposal(p, "confirmed", reason, actor, at, null, task.revision + 1);
    this.endClaim(claim, "completed", reason, actor, at);
    const { schema: _s, revision, createdAt: _c, updatedAt: _u, ...input } = task;
    const by: Principal = actor.kind === "engine" ? { kind: "system", component: actor.component } : { kind: "user" };
    return this.state.updateWithin({ ...input, status: "done", blocker: null, evidence }, revision, at, by);
  }

  // ---- offers: the owner's own, and the owner's word on a leader's (docs/working-state-teams.md §4) ----

  /**
   * The owner offers a Ready task to a session, at the revision the board showed. The session's listing, and that of
   * the session the task is reserved for now, are read first; everything else is decided in the one transaction. The
   * offer is pending at once: the owner needs no approval of a contact. It authorizes nothing: the session's claim
   * still needs its own card under Ask, and under Allow without corroborated identity.
   */
  async offer(task: unknown, revision: unknown, session: unknown): Promise<{ state: OfferState; offer: string }> {
    const now = await this.offers.eligibilityOf(session);
    const reading = await this.offers.readReservation(task, null);
    return this.ownerOffer(reading, (at) => this.offers.make(task, revision, session, at, now));
  }

  /**
   * An owner's decision about an offer that first settles what is due, a reservation whose session can no longer
   * claim among it (the specification, "Loss of eligibility", step 3). That settlement stays when the decision
   * itself is then refused: the refusal undoes only the decision's own writes, and is thrown once the rest is
   * committed. Any other error undoes everything.
   */
  private ownerOffer<T>(reading: ReservationReading | null, decide: (at: number) => T): T {
    const at = this.clock();
    const done = this.tx((): { value: T } | { refused: ClaimError } => {
      this.settleDue(at);
      this.offers.settle(reading, at);
      this.db.exec("SAVEPOINT owner_offer");
      try {
        const value = decide(at);
        this.db.exec("RELEASE owner_offer");
        return { value };
      } catch (error) {
        this.db.exec("ROLLBACK TO owner_offer; RELEASE owner_offer");
        if (error instanceof ClaimError) return { refused: error };
        throw error;
      }
    });
    if ("refused" in done) throw done.refused;
    return done.value;
  }

  /**
   * The owner approves or declines a held offer: one a leader made to a session the owner hasn't approved it to
   * contact. Approving lets that one offer through, after every check is made again; it approves no pair for
   * messages. Both sessions' listings are read first.
   */
  async decideOffer(offerId: unknown, approve: boolean): Promise<{ state: OfferState; reason?: string }> {
    const first = this.offers.get(offerId);
    if (!first) throw new ClaimError("unknown", "There's no such offer.");
    const held = approve && first.state === "held";
    const seen = held ? await this.offers.readForRelease(first) : undefined;
    const reading = held ? await this.offers.readReservation(first.task, null) : null;
    return this.ownerOffer(reading, (at) => {
      const result = this.offers.decideHeld(first.id, approve, at, seen);
      if (held && result.state === "pending") this.team.delegatedOffer(first.id, at);
      return result;
    });
  }

  /** The owner withdraws an offer, as their page sends it: what that may free is read first (readFreed). */
  async ownerWithdraws(offerId: unknown): Promise<{ state: OfferState; reason?: string }> {
    await this.readFreed({ offer: offerId });
    return this.withdrawOffer(offerId);
  }

  /** The owner withdraws any open offer, held or pending. */
  withdrawOffer(offerId: unknown): { state: OfferState; reason?: string } {
    const at = this.clock();
    return this.tx(() => {
      this.settleDue(at);
      return this.offers.withdrawByOwner(offerId, at);
    });
  }

  /**
   * The engine's housekeeping for reservations, on its timer: every pending offer's session is read as its
   * integration lists it now, and an offer whose session could no longer claim ends, by the rule every decision
   * applies (the reading counts only for the offer that was read). Nothing depends on this running: a decision the
   * reservation would refuse reads it itself, and an offer ends at its fixed expiry whatever happens.
   */
  async sweepOffers() {
    const readings = await this.offers.readAll();
    const at = this.clock();
    this.tx(() => {
      this.settleDue(at);
      for (const reading of readings) this.offers.settle(reading, at);
    });
  }

  // ---- designations: the owner's grants (docs/working-state-teams.md §2) ----

  /**
   * The owner designates one session, in one project, with a role template. The integration's listing of the session
   * (that it is listed, and its folder) is read once, before the transaction, as an approval reads its requester
   * (decideRequest): an integration can't be asked inside one. Everything else is decided inside the one
   * transaction, after settling what is due, as it stands then: the project not Off, the session's access not
   * revoked, the folder that was read placed in that project, the same session not already holding the role. So a
   * setting, a revocation or a project boundary that changes after the listing is read still refuses; a change in the
   * integration's own listing after it is read is not seen. An exclusive role's actions have one holder in a
   * project: designating one ends, in this transaction, every live designation there that grants any of its actions,
   * whatever role it was made from and whichever session holds it. The new row copies the role as the ledger's
   * catalogue records it (storage refuses any other copy, and a second live holder of an exclusive action). It
   * belongs to this session only: nothing copies or moves it to another.
   */
  async designate(
    project: unknown,
    session: unknown,
    role: unknown,
    scoped?: { scope: string; verify: () => string | null | undefined },
    /** The run the new designation is to lead: one decision, so a run that can't take it leaves everything as it was. */
    leads?: { id: unknown },
    /**
     * Made under the owner's autonomy policy for that run, and not by the owner's own hand (src/team-autonomy.ts, a
     * leader's failover): every record of it names the engine. `still` is asked inside the transaction, after what is
     * due was settled: a throw leaves everything as it was. `made` is told the new designation in that transaction,
     * once the run is its to lead.
     */
    allowed?: Allowed & {
      still: () => void;
      made: (designation: string) => void;
      /**
       * Awaited after this method's own lookup of the session and right before its transaction, with nothing awaited
       * between the two: the caller's last look at what it acts on (is the leader it replaces still gone) is then the
       * last thing looked up at all. A throw leaves everything as it was.
       */
      last?: () => Promise<void>;
    },
    /**
     * The rest of what the owner decided with it (src/team-coordination.ts, `appoint`; that it replaces nobody,
     * `onlyVacant`), told the new designation and the ones it ended, inside the same transaction: a throw leaves
     * everything as it was, and nobody is designated.
     */
    also?: (made: { designation: string; replaced: readonly string[] }, at: number) => void,
  ): Promise<{ state: DesignationState; designation: string; replaced: string[] }> {
    if (typeof project !== "string" || !project.trim() || project.length > TASK_LIMITS.project) throw new ClaimError("invalid", "A project is required.");
    const named = typeof session === "string" ? SESSION_KEY.exec(session) : null;
    if (!named) throw new ClaimError("invalid", 'Name the session as "<agent>:<session id>".');
    const template = roleTemplate(role);
    if (!template) throw new ClaimError("invalid", "There's no such role.");
    // Only names the session, for its integration's listing and the access record: no trust is claimed or used.
    const principal: AgentSessionPrincipal = { kind: "agent-session", agent: named[1], sessionId: named[2], workspace: null, evidence: [], trust: "routing" };
    const integration = principal.agent;
    const listed: SessionNow = this.deps.sessionNow ? await this.deps.sessionNow(principal, integration) : { unavailable: true };
    // Only where a caller asked for a last look: the owner's own designation waits for nothing more than it did.
    const looked = allowed?.last;
    if (looked) await looked();
    const at = this.clock();
    const { still, made, last: _last, ...under } = allowed ?? {};
    const by = allowed ? (under as Allowed) : undefined;
    // The engine, under the run's own policy or under the project coordinator's authority: never the owner then.
    const actor: Actor = by ? { kind: "engine", component: by.coordination ? COORDINATION : "team-autonomy" } : { kind: "owner" };
    return this.tx(() => {
      this.settleDue(at);
      still?.();
      if (this.settings(project).mode === "off")
        throw new ClaimError("project-off", "Agents are Off in this project. Set it to Ask or Allow before you designate a session.");
      // Before anything is read or ended: with Team off, designating is exactly what it was.
      const teamOff = this.teamRoleRefusal(project, template);
      if (teamOff) throw teamOff;
      if (listed === null) throw new ClaimError("session-ineligible", "That session isn't listed by its agent now, so it can't be designated.");
      // Not a verdict on the session: nothing is designated, and the owner is told why.
      if ("unavailable" in listed) throw new ClaimError("session-unknown", "Agent Connector couldn't check that session now. Nothing changed. Try again.");
      if (!this.deps.access.check(principal, integration).ok)
        throw new ClaimError("access-revoked", "That session's access to Agent Connector is revoked. Restore it before you designate the session.");
      // The caller's last look was awaited after this method's own lookup of the session, so that lookup is the older
      // of the two by now. Whether the session is still open, and where, is read again here, in the write itself,
      // from its own source and by the evidence its eligibility goes by: one that closed or changed folder during
      // that look is judged as it is now. A source that can't say so without waiting gives no such evidence, and
      // nothing is designated on the older lookup: what can't be told is never taken as open.
      let workspace = listed.workspace;
      if (looked) {
        const now = this.deps.openNow?.(sessionKey(principal));
        if (now === undefined) throw new ClaimError("session-unknown", "Agent Connector couldn't check that session now. Nothing changed. Try again.");
        if (now === false) throw new ClaimError("session-ineligible", "That session isn't listed by its agent now, so it can't be designated.");
        workspace = now.workspace;
      }
      const scope = scoped?.scope ?? "";
      const evidence = scoped?.verify() ?? null;
      if ((scope && (!evidence || this.placement(workspace) !== project)) || this.deps.projectOf(workspace) !== project)
        throw new ClaimError("placement", "That session isn't in this project now.");
      // Ordinary placement can take a folder that can't be read for this project. A role that is part of Team isn't
      // given on that: its designation couldn't be used from there (usableFrom).
      if (template.team && this.projectNow(workspace) !== project)
        throw new ClaimError(
          "session-unknown",
          "Agent Connector couldn't read which project that session's folder is in, so it can't be given a role that is part of Team. Nothing changed. Check the folder's Git files, then try again.",
        );
      const key = sessionKey(principal);
      if (
        this.row(
          "SELECT 1 FROM work_designations WHERE project = ? AND session = ? AND role = ? AND state = 'live' AND scope=?",
          project,
          key,
          template.id,
          scope,
        )
      )
        throw new ClaimError("designated", "That session already has this role in this project.");
      const replaced: string[] = [];
      const ending = template.exclusive
        ? this.rows<DesignationRow>(
            `SELECT d.* FROM work_designations d WHERE d.project = ? AND d.scope=? AND d.state = 'live'
             AND EXISTS (SELECT 1 FROM json_each(d.actions) held WHERE held.atom IN (SELECT atom FROM json_each(?)))
           ORDER BY d.created_at, d.id`,
            project,
            scope,
            JSON.stringify(template.actions),
          )
        : [];
      // A run one of them leads is read before they end, and handed to the new designation once it is made.
      const handOver = ending.length ? this.deps.team?.replacing(ending.map((d) => d.id)) : undefined;
      for (const d of ending) {
        this.endDesignation(d, "replaced", actor, at);
        replaced.push(d.id);
      }
      const id = randomUUID();
      this.db
        .prepare(
          `INSERT INTO work_designations(id, project, session, integration, role, label, schema, actions, exclusive, state, created_at,scope,scope_identity)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'live', ?,?,?)`,
        )
        .run(
          id,
          project,
          key,
          integration,
          template.id,
          template.label,
          template.schema,
          JSON.stringify(template.actions),
          template.exclusive ? 1 : 0,
          at,
          scope,
          evidence,
        );
      this.event(actor, { action: "designate", outcome: "live", designation: id, ...(by && { reason: by.coordination ? "coordination" : "failover" }) }, at);
      handOver?.(id, at, by);
      if (leads) {
        if (!this.deps.team) throw new ClaimError("unknown", "There's no such run.");
        this.deps.team.setLeader(leads.id, id, by);
      }
      made?.(id);
      also?.({ designation: id, replaced }, at);
      return { state: "live", designation: id, replaced };
    });
  }

  /** The owner removes a designation. Ended is final: removing one that has ended records only the attempt. */
  removeDesignation(designationId: unknown): { state: DesignationState; reason?: string } {
    const at = this.clock();
    return this.tx(() => {
      this.settleDue(at);
      const d = typeof designationId === "string" ? this.row<DesignationRow>("SELECT * FROM work_designations WHERE id = ?", designationId) : undefined;
      if (!d || d.scope) throw new ClaimError("unknown", "There's no such designation.");
      if (d.state !== "live") {
        this.event({ kind: "owner" }, { action: "designation-remove", outcome: "not-applied", reason: "designation-ended", designation: d.id }, at);
        return { state: d.state, reason: "designation-ended" };
      }
      this.endDesignation(d, "removed", { kind: "owner" }, at);
      return { state: "ended" };
    });
  }

  /**
   * The sessions the owner could designate in `project` now, for the picker: those the integrations list whose
   * folder the engine places in that project (the placement designate itself decides by, so a session in a linked
   * worktree of the project is among them and one in a nested project isn't), and whose access isn't revoked. Only a
   * list to choose from: designate checks the one chosen again.
   */
  async candidates(project: unknown): Promise<DesignationCandidate[]> {
    return (await this.leaderPlaces(project)).map(({ session, agent, title }) => ({ session, agent, title }));
  }

  /**
   * The same list, with whether each session's folder can be read for this project as a role that is part of Team
   * asks (`designate`'s own test, `projectNow`): one that can't couldn't use such a role from there. For the reading
   * of who could lead (src/team-leadership.ts). A plain read: designate checks the one chosen again.
   */
  async leaderPlaces(project: unknown): Promise<Array<DesignationCandidate & { read: boolean }>> {
    if (typeof project !== "string" || !project.trim() || project.length > TASK_LIMITS.project) throw new ClaimError("invalid", "A project is required.");
    const listed = this.deps.sessionsListed ? await this.deps.sessionsListed() : [];
    const seen = new Set<string>();
    const out: Array<DesignationCandidate & { read: boolean }> = [];
    for (const s of listed) {
      const principal: AgentSessionPrincipal = {
        kind: "agent-session",
        agent: s.agent,
        sessionId: s.sessionId,
        workspace: s.workspace,
        evidence: [],
        trust: "routing",
      };
      const session = sessionKey(principal);
      if (seen.has(session) || !SESSION_KEY.test(session)) continue;
      if (this.deps.projectOf(s.workspace) !== project || !this.deps.access.check(principal, s.agent).ok) continue;
      seen.add(session);
      out.push({ session, agent: s.agent, title: s.title, read: this.projectNow(s.workspace) === project });
    }
    return out;
  }

  /**
   * The check every designated write makes, inside its own transaction, with the caller's placement as that write
   * read it: the caller's access now; the project not Off; the designation the call *names* live, the caller's own,
   * of that project and readable as a grant; the action among those it stored; and this call's identity meeting the
   * trust the action needs. It does not check the call's grant: that is agentWrite's check, made once before the
   * write's operation runs, as for a claim, so a designated write goes through agentWrite. A designation is never
   * looked up for the caller: a call naming an ended one is refused even while the same session holds a newer one,
   * and reads list_tasks again. Returns what the write records.
   */
  checkDesignation(caller: AgentCaller, project: string | null, designationId: unknown, action: string): DesignationGrant {
    // A programming error, not a refusal: outside the write's transaction this answer could be stale when it is used.
    if (!this.db.isTransaction) throw new Error("checkDesignation is called inside the designated write's transaction.");
    return this.readDesignation(caller, project, designationId, action);
  }

  /**
   * Whether the caller could use `action` now under any of its own live designations in the project it is placed
   * in: the designated write's own checks (readDesignation), made for each. For deciding what a session is shown.
   * It is a plain read: no sighting is recorded, nothing is settled, and it authorizes nothing, since a designated
   * write names its designation and is checked again in its own transaction.
   */
  couldAct(caller: AgentCaller, action: string): boolean {
    if (caller.current && !caller.current()) return false;
    const project = this.deps.projectOf(caller.principal.workspace);
    if (!project) return false;
    const live = this.rows<{ id: string }>(
      "SELECT id FROM work_designations WHERE project = ? AND session = ? AND state = 'live'",
      project,
      sessionKey(caller.principal),
    );
    return live.some(({ id }) => {
      try {
        this.readDesignation(caller, project, id, action);
        return true;
      } catch (error) {
        if (error instanceof ClaimError) return false;
        throw error;
      }
    });
  }

  // The same checks protect preflight lookups. A preflight result never authorizes the write. With `placed` there is no
  // call to show where the session is: that project is taken for its place, and its folder isn't asked about.
  private readDesignation(caller: AgentCaller, project: string | null, designationId: unknown, action: string, placed?: string): DesignationGrant {
    const allowed = this.deps.access.check(caller.principal, caller.integration);
    if (!allowed.ok) throw new ClaimError("access-revoked", allowed.reason);
    if (project && this.settings(project).mode === "off") throw projectOff();
    const d =
      typeof designationId === "string"
        ? this.row<DesignationRow>("SELECT * FROM work_designations WHERE id = ? AND session = ?", designationId, sessionKey(caller.principal))
        : undefined;
    if (
      d?.state !== "live" ||
      !project ||
      d.project !== project ||
      (d.scope &&
        (d.integration !== caller.integration ||
          (placed ?? this.placement(caller.principal.workspace)) !== project ||
          this.identity(project) !== d.scope_identity))
    )
      throw noDesignation();
    const actions = this.granted(d);
    if (!actions || (placed === undefined && !this.usableFrom(d, caller.principal.workspace))) throw noDesignation();
    const refused = actionRefusal(actions, action, caller.principal.trust);
    if (refused) throw refused;
    return { id: d.id, project: d.project, session: d.session, actions };
  }

  // ---- the owner's board ----

  /** The confirmed proposal that last recorded its evidence on a task, with the session and project of its claim, if there is one. */
  private lastConfirmed(task: string): ConfirmedRow | undefined {
    return this.row<ConfirmedRow>(
      "SELECT p.*, c.session, c.project AS claim_project FROM work_proposals p JOIN work_claims c ON c.id = p.claim WHERE p.task = ? AND p.state = 'confirmed' AND p.accepted_revision IS NOT NULL ORDER BY p.accepted_revision DESC LIMIT 1",
      task,
    );
  }

  /** Whether the project's Team rule confirmed a proposal, as its event in the history says. Otherwise the owner did. */
  private decidedByRule(p: { id: string; task: string }): boolean {
    const row = this.row<{ component: string | null }>(
      "SELECT json_extract(actor, '$.component') AS component FROM work_events WHERE task = ? AND proposal = ? AND action = 'proposal-close' AND outcome = 'confirmed'",
      p.task,
      p.id,
    );
    return row?.component === TEAM_RULE.component;
  }

  // Read this with the board so a decision cannot race a second request for its review history.
  private taskContext(task: BoardTask, readHistory: () => ReturnType<WorkingState["history"]>, reviews: ReviewRow[], hasConfirmed: boolean): TaskContext {
    // A task can have reviews from before a project change. Share settings only within this read and project.
    const settings = new Map<string, ProjectWorkSettings>();
    // Within this synchronous projection only. Actual decisions always recheck the hierarchy.
    const separation = new Map<string, ReviewView["independence"]>();
    const view = (r: ReviewRow) => {
      const policy = settings.get(r.project) ?? this.settings(r.project);
      settings.set(r.project, policy);
      const key = JSON.stringify([r.integration, r.session]);
      const projected = this.reviews.view(r, policy, separation.get(key));
      separation.set(key, projected.independence);
      return projected;
    };
    const history = reviews.slice(0, REVIEWS_SHOWN).map(view);
    // Keep the original report through owner edits only while Done is continuous, with no missing revisions.
    const last = hasConfirmed && task.status === "done" ? this.lastConfirmed(task.id) : undefined;
    // Include only earlier criteria referenced on this card. Keep one list per revision even if many
    // reviewers refer to it. Nothing here is used for decisions or returned to agent callers.
    const referenced = new Set<number>();
    for (const r of [...history, ...task.earlierReviews]) {
      if (r.revision !== task.revision && r.review?.findings.some((f) => f.criterion !== undefined)) referenced.add(r.revision);
    }
    for (const n of [...task.notes, ...task.endedClaims.flatMap((c) => c.notes)]) {
      if (n.report?.criteria?.length && n.report.revision !== task.revision) referenced.add(n.report.revision);
    }
    const revisions = last || referenced.size ? readHistory() : [];
    const p = last && doneSince(task, last, revisions) ? last : null;
    const criteriaByRevision: Record<number, string[]> = {};
    let snapshot: string[] | null = null;
    for (const h of revisions) {
      if (h.revision !== p?.revision && !referenced.has(h.revision)) continue;
      const list = h.body.acceptance;
      if (!Array.isArray(list) || !list.every((c) => typeof c === "string")) continue;
      if (h.revision === p?.revision) snapshot = list;
      else criteriaByRevision[h.revision] = list;
    }
    return {
      history,
      more: reviews.length > REVIEWS_SHOWN,
      ...(Object.keys(criteriaByRevision).length && { criteriaByRevision }),
      confirmed: p
        ? {
            id: p.id,
            claim: p.claim,
            revision: p.revision,
            at: p.at,
            evidence: JSON.parse(p.evidence),
            report: storedCompletionReport(p.report),
            reviews: this.reviews.of(p.id).map(view),
            reportedBy: p.session,
            acceptedRevision: p.accepted_revision,
            confirmedAt: p.decided_at,
            ...(this.decidedByRule(p) && { confirmedBy: "team-rule" as const }),
            snapshot,
          }
        : null,
    };
  }

  board(withContext = false): Board {
    this.sweep();
    // The sweep commits before the owner reads. Every group below then reads the same snapshot.
    return readTransaction(this.db, () => this.boardSnapshot(withContext));
  }

  /** Read the latest rows per task in groups. Only the current claims and the ended ones shown need their notes. */
  private boardCards(tasks: BoardTask[], claims: Map<string, ClaimRow>, projects: ProjectWorkSettings[], withContext: boolean): BoardTask[] {
    if (!tasks.length) return [];
    const blocking = Map.groupBy(claims.values(), (c) => c.blocked_on);
    const cards = Map.groupBy(this.rows<CardRow>("SELECT * FROM work_claim_requests WHERE state = 'pending' ORDER BY created_at"), (r) => r.task);
    const settings = new Map(projects.map((p) => [p.project, p]));
    const policy = (project: string) => settings.get(project) ?? this.settings(project);
    const offers = this.offers.forBoard();
    const ended = this.rows<ClaimRow>(
      `WITH ranked AS (
         SELECT rowid AS id, task, row_number() OVER (PARTITION BY task ORDER BY ended_at DESC, rowid DESC) AS n
         FROM work_claims WHERE state <> 'active'
       ) SELECT c.* FROM ranked r JOIN work_claims c ON c.rowid = r.id WHERE r.n <= ? ORDER BY r.task, r.n`,
      ENDED_SHOWN,
    );
    const endedByTask = Map.groupBy(ended, (c) => c.task);
    const notes = this.boardNotes([...claims.values(), ...ended].map((c) => c.id));
    const pending = new Map(this.rows<ProposalRow>("SELECT * FROM work_proposals WHERE state = 'pending'").map((p) => [p.claim, p]));
    // Only cards with a confirmation need its evidence and revision history. Keep that potentially large read lazy.
    const confirmed = new Set(
      this.rows<{ task: string }>("SELECT DISTINCT task FROM work_proposals WHERE state = 'confirmed' AND accepted_revision IS NOT NULL").map((p) => p.task),
    );
    const earlier = claims.size ? this.reviews.earlier(ENDED_SHOWN * 2) : undefined;
    const histories = withContext ? this.reviews.histories(REVIEWS_SHOWN) : undefined;
    return tasks.map((t) => {
      const c = claims.get(t.id);
      const column: BoardColumn = c && t.status === "open" ? c.progress : t.column;
      const open = offers.open.get(t.id) ?? [];
      const proposal = c && pending.get(c.id);
      const previous = (c && earlier?.get(c.id)) ?? [];
      let revisions: ReturnType<WorkingState["history"]> | undefined;
      const readHistory = () => (revisions ??= this.state.history(t.id));
      const card: BoardTask = {
        ...t,
        column,
        offers: open.map((o) => this.offers.view(o)),
        endedOffers: (offers.ended.get(t.id) ?? []).map((o) => this.offers.view(o)),
        reservedFor: open.find((o) => o.state === "pending")?.session ?? null,
        // The tasks whose holders say they wait on this one: the other end of each structured blocker.
        blocking: (blocking.get(t.id) ?? []).map((other) => other.task),
        claim: c ? this.claimView(c, policy(c.project)) : null,
        requests: (cards.get(t.id) ?? []).map((r) => this.cardView(r)),
        notes: c ? (notes.get(c.id) ?? []) : [],
        proposal: c && proposal ? this.pendingProposal(proposal, policy(c.project)) : null,
        earlierReviews: previous.map((r) => this.reviews.view(r, policy(r.project))),
        reviewDisagreement: !!c && previous.length > 0 && this.reviews.disagreement(c.id),
        endedClaims: (endedByTask.get(t.id) ?? []).map(
          (e): EndedClaimView => ({
            ...this.claimView(e, policy(e.project)),
            reason: e.reason ?? "",
            releaseReason: e.release_reason,
            endedAt: e.ended_at ?? 0,
            notes: notes.get(e.id) ?? [],
          }),
        ),
        reportedEvidence: confirmed.has(t.id) ? this.reportedEvidence(t, readHistory) : [],
      };
      if (histories) card.context = this.taskContext(card, readHistory, histories.get(t.id) ?? [], confirmed.has(t.id));
      return card;
    });
  }

  private boardSnapshot(withContext: boolean): Board {
    const board = this.state.board(this.clock());
    const claims = new Map(this.rows<ClaimRow>("SELECT * FROM work_claims WHERE state = 'active'").map((c) => [c.task, c]));
    const projects = this.rows<{ project: string }>("SELECT project FROM work_project_settings ORDER BY project").map((r) => this.settings(r.project));
    const tasks = this.boardCards(board.tasks, claims, projects, withContext);
    const counts = Object.fromEntries(BOARD_COLUMNS.map((c) => [c, 0])) as Record<BoardColumn, number>;
    for (const t of tasks) counts[t.column]++;
    const teamProjects = new Set(projects.filter((p) => p.team !== "off").map((p) => p.project));
    const roles = roleTemplates();
    // Each project by itself, so that no project's loops take the room of another's.
    const waiting = [...teamProjects].map((project) => ({
      project,
      ...waitingLoops(
        [...claims.values()]
          .filter((c) => c.project === project)
          .map((c) => ({ project: c.project, session: c.session, task: c.task, blockedOn: c.blocked_on })),
      ),
    }));
    const cutLoops = waiting.filter((w) => w.more).map((w) => w.project);
    return {
      ...board,
      ...(withContext && { planRuns: this.planRuns(tasks) }),
      tasks,
      counts,
      projects,
      // A role that is part of Team is listed only once a project has Team on, and the board says, project by
      // project, where it can be designated: the projects with Team on, by the test the designation itself applies.
      // With Team off everywhere the roles are what they were and there is no such list.
      roles: roles.filter((role) => !role.team || teamProjects.size > 0),
      ...(teamProjects.size > 0 && {
        teamRoles: Object.fromEntries(
          [...teamProjects].map((project) => [project, roles.filter((role) => role.team && !this.teamRoleRefusal(project, role)).map((role) => role.id)]),
        ),
      }),
      designations: this.boardDesignations(),
      // Sessions waiting on each other, from the task each blocked holder names, in the projects with Team on: shown
      // to the owner, and it changes nothing. With Team off everywhere the board has no such field.
      ...(waiting.length > 0 && { waitingLoops: waiting.flatMap((w) => w.loops) }),
      ...(cutLoops.length > 0 && { waitingLoopsMore: cutLoops }),
      ...(this.deps.scopeIdentity && { roleScopes: this.roleScopes() }),
    };
  }

  /** A task's agent, owner and engine events, newest first: who did what, and when (rule 12). */
  /**
   * The owner's read of reviews by task or by reviewer session (one of the two), newest first, at most `limit` of
   * them with whether there are more: each with its task,
   * proposal, claim, reviewer, designation, verdict, recorded trust, and whether it counts and how separate its
   * reviewer is as those are now. It decides nothing and shows an agent nothing.
   */
  reviewsOf(by: { task?: unknown; session?: unknown }, limit = 200): { reviews: ReviewView[]; more: boolean } {
    const named = typeof by.task === "string" && by.task ? { task: by.task } : typeof by.session === "string" && by.session ? { session: by.session } : null;
    if (!named || (by.task && by.session)) throw new ClaimError("invalid", "Name a task or a session, one of the two.");
    // What is due is settled first, as for the board: a review past its lapse reads as lapsed here too.
    this.sweep();
    const found = this.reviews.listed(named, limit);
    return { reviews: found.rows.map((r) => this.reviews.view(r)), more: found.more };
  }

  events(task: string, limit = 200) {
    return this.rows<Record<string, unknown> & { actor: string }>("SELECT * FROM work_events WHERE task = ? ORDER BY seq DESC LIMIT ?", task, limit).map(
      (e) => ({ ...e, actor: JSON.parse(e.actor) }),
    );
  }

  /**
   * The engine's housekeeping, in a transaction of its own: what is due is settled, and the rate window and unlinked
   * records past retention are pruned. Every decision settles what is due itself, so nothing depends on this running.
   */
  sweep() {
    const at = this.clock();
    this.tx(() => {
      this.settleDue(at);
      this.db.prepare("DELETE FROM work_agent_writes WHERE at <= ?").run(at - RATE_WINDOW_MS);
      this.db.prepare("DELETE FROM team_plan_calls WHERE at <= ?").run(at - RATE_WINDOW_MS);
      this.db.prepare("DELETE FROM organize_calls WHERE at <= ?").run(at - RATE_WINDOW_MS);
      const cutoff = at - UNLINKED_RETENTION_MS;
      this.db.prepare("DELETE FROM team_sightings WHERE seen_at <= ?").run(cutoff);
      // A live designation is never removed. An ended one goes once it is past retention and no kept task's event
      // refers to it, and its own events go with it: until then they are kept, whatever their age. One that led a run
      // stays as long as the run's history names it: who led and until when is read from it (TeamRuns.record). One
      // that a coordinator's authority names stays with that authority, which is kept for good, also once withdrawn:
      // what the coordinator was allowed and did is told by it (src/team-coordination-schema.ts).
      // CASE defers the leader lookup until an old designation needs it. CROSS JOIN checks both paths in one
      // pass over run history. A missing or null field must never make NOT IN unknown for every other id.
      this.db
        .prepare(
          `DELETE FROM work_designations WHERE state = 'ended' AND CASE
             WHEN ended_at <= ? AND id NOT IN (SELECT designation FROM work_events WHERE task IS NOT NULL AND designation IS NOT NULL)
               AND id NOT IN (SELECT designation FROM team_coordination)
             THEN id NOT IN (
               WITH paths(path) AS (VALUES ('$.leader'), ('$.to'))
               SELECT json_extract(e.detail, paths.path) FROM team_run_events e CROSS JOIN paths
               WHERE e.action IN ('start', 'set-leader') AND json_extract(e.detail, paths.path) IS NOT NULL
             ) ELSE 0 END`,
        )
        .run(cutoff);
      this.db.prepare("DELETE FROM work_events WHERE task IS NULL AND designation IS NOT NULL AND designation NOT IN (SELECT id FROM work_designations)").run();
      this.db.prepare("DELETE FROM work_events WHERE task IS NULL AND decision IS NULL AND designation IS NULL AND at <= ?").run(cutoff);
      this.db.prepare("DELETE FROM work_agent_requests WHERE task IS NULL AND at <= ?").run(cutoff);
      // A policy decision's events stay while a kept task's event, or a kept designation's, links to that decision.
      this.db
        .prepare(
          "DELETE FROM work_events WHERE task IS NULL AND decision IS NOT NULL AND designation IS NULL AND at <= ? AND decision NOT IN (SELECT decision FROM work_events WHERE decision IS NOT NULL AND (task IS NOT NULL OR designation IS NOT NULL))",
        )
        .run(cutoff);
      this.db
        .prepare("DELETE FROM work_policy_decisions WHERE at <= ? AND id NOT IN (SELECT decision FROM work_events WHERE decision IS NOT NULL)")
        .run(cutoff);
      this.followReplies();
      // A run's tasks: what is due is done first, then whatever still waits for no one is listed for the owner, and
      // what a session left unfinished when its turn ended is raised once more or listed.
      this.team.advance(at);
      this.team.pass(at);
      this.owed.pass(at);
    });
    // And what each pass tries again after a reading: offers whose session couldn't be read, and every proposal a
    // review approved.
    if (this.team.active()) this.soon("offers");
    if (this.team.active() || this.team.unlooked().length) this.soon("completions");
  }

  // ---- Team: what the engine does by itself for a run's tasks (src/team-work.ts) ----

  /**
   * Has the engine do something for runs' tasks that needs a reading first, once the transaction that called for it
   * has committed. One step at a time; asked for twice before it runs, it is done once.
   */
  private soon(what: "offers" | "completions" | "owed") {
    const asked = this.due.offers || this.due.completions || this.due.owed;
    this.due[what] = true;
    if (asked) return;
    this.next = this.next
      .then(() => new Promise<void>((resolve) => setImmediate(resolve)))
      .then(async () => {
        const { offers, completions, owed } = this.due;
        this.due.offers = this.due.completions = this.due.owed = false;
        // First: a look for an offer in the same folder would find what a completed task is yet to be listed for.
        if (completions) for (const task of this.team.unlooked()) await this.lookAfter(task);
        if (offers) await this.offerWaiting();
        if (completions) await this.completeApproved();
        // Last: what a completion finished is owed by nobody.
        if (owed) this.askAgain();
      })
      .catch((error) => this.deps.teamWork?.failed?.(error));
  }

  /** Resolves once the engine has nothing left to do by itself for runs' tasks: what a call started, and what that started. */
  async teamSettled(): Promise<void> {
    for (let seen: Promise<void> | null = null; seen !== this.next; ) {
      seen = this.next;
      await seen;
    }
  }

  /**
   * Reads how the sessions that runs' waiting tasks name are listed now, and any others named here, so that the next
   * decision can offer in its own transaction. The folders of those a task would be offered to are looked at too, so
   * what changed there before the offer isn't taken for the task's: with `finishing`, a proposal the decision is about
   * to confirm, also those of the tasks that wait for its task. A caller needn't, and may leave out one it doesn't know
   * will be free: an offer held back for want of a reading or a look is made in a transaction of its own right after.
   * What a run's task sets free when it is completed needs none of this: the look at that task's own folders, which
   * is the last thing its decision waits for, is one at these folders too (readChanges).
   * `patient`: a look that takes longer than a call can wait for is waited for to its end.
   */
  async readWaiting(also: readonly string[] = [], finishing?: unknown, patient = false): Promise<void> {
    const observe = () => this.team.observe([...this.team.waitingAgents(), ...also], this.clock);
    await observe();
    const { folders } = this.deps.teamWork ?? {};
    if (!folders) return;
    const proposal = typeof finishing === "string" ? this.row<ProposalRow>("SELECT * FROM work_proposals WHERE id = ?", finishing) : undefined;
    const sessions = [...new Set([...this.team.offeredNext(proposal?.task), ...also])];
    const at = [...new Set(sessions.flatMap((session) => this.team.whereabouts(session)))];
    const looked = await folders.beforeOffer(at, patient);
    this.team.looked(at, looked, this.clock());
    // By then the listing may be too old to go by.
    if (patient) await observe();
  }

  /**
   * Before a transaction that ends a claim or a plan's offer: where the session it is of has another of a run's tasks
   * waiting, the end can leave it room, and that task is offered in the same transaction (ADR 0007, "Offers"). An
   * offer rests on how its session is listed and on a look at its folders, both made right before, so they are made
   * here, as readWaiting makes them. Named by the session, or by the claim, the offer or the task that ends. It never
   * fails: without the reading the end is made all the same, and the offer right after (offerWaiting).
   */
  async readFreed(by: { sessions?: Iterable<string>; claim?: unknown; offer?: unknown; task?: unknown }): Promise<void> {
    try {
      if (!this.team.active()) return;
      const of = (sql: string, id: unknown) => (typeof id === "string" ? this.rows<{ session: string }>(sql, id).map((r) => r.session) : []);
      const sessions = new Set([
        ...(by.sessions ?? []),
        ...of("SELECT session FROM work_claims WHERE id = ? AND state = 'active'", by.claim),
        ...of("SELECT session FROM work_offers WHERE id = ? AND state = 'pending'", by.offer),
        ...of("SELECT session FROM work_claims WHERE task = ? AND state = 'active'", by.task),
        ...of("SELECT session FROM work_offers WHERE task = ? AND state = 'pending'", by.task),
      ]);
      const waiting = new Set(this.team.waitingAgents());
      const freed = [...sessions].filter((session) => waiting.has(session));
      if (freed.length) await this.readWaiting(freed);
    } catch (error) {
      this.deps.teamWork?.failed?.(error);
    }
  }

  /**
   * Before the engine's own pass (sweep): the same reading for the sessions whose claim lapses, or whose offer made
   * for a plan expires, in that pass. What another transaction finds due before the pass does isn't read first.
   */
  async readDue(): Promise<void> {
    try {
      if (!this.team.active()) return;
      const at = this.clock();
      const lapsing = this.rows<ClaimRow>("SELECT * FROM work_claims WHERE state = 'active'").filter((c) => this.claimDue(c, at));
      const expiring = this.rows<{ session: string }>("SELECT session FROM work_offers WHERE state = 'pending' AND maker = 'plan' AND expires_at <= ?", at);
      await this.readFreed({ sessions: [...lapsing, ...expiring].map((r) => r.session) });
    } catch (error) {
      this.deps.teamWork?.failed?.(error);
    }
  }

  /**
   * Before the owner's act on one of a run's tasks that may offer it, or end its offer (src/server.ts): approving it
   * as it stands, naming another session for it (`agent`), releasing it. The session it was reserved for is read too:
   * the end of its offer can leave it room for another task.
   */
  async readForTask(task: unknown, agent?: unknown): Promise<void> {
    await this.readWaiting([agent, this.reservedFor(task)].filter((session): session is string => typeof session === "string"));
  }

  /** What each session still owes its run, once a turn has ended (src/team-owed.ts). An offer held back meanwhile was just tried, or is at the next pass. */
  private askAgain() {
    const at = this.clock();
    this.tx(
      () => {
        this.settleDue(at);
        this.team.advance(at);
        this.owed.pass(at);
      },
      { asks: false },
    );
  }

  /** When the folders of each task that no attempt could complete as it stands were last looked at. */
  private readonly restingLooks = new Map<string, number>();

  /** Offers what can be. What is held back then for want of a look, which failed or took too long, is tried once more, and again at each pass. */
  private async offerWaiting() {
    for (const patient of [false, true]) {
      await this.readWaiting([], undefined, patient);
      const at = this.clock();
      this.tx(() => this.settleDue(at), { asks: false });
      if (!this.team.wantsReading()) return;
    }
  }

  /**
   * One attempt for each proposal of a run's task, to complete it by the project's rule where a review has approved it
   * (docs/adr/0007-team-coordination-loop.md, "Completing"), and to find what the owner is shown before they confirm
   * it, whatever the rule says. An attempt reads the log of every session that held the
   * task to its end, waits for whatever else it needs, and looks last at the folders those sessions worked in, and
   * with them at the folders of the sessions that what it may set free is offered to (readChanges). Then it
   * ends in one step nothing else can run inside: it looks at each of those logs again, and decides with every
   * condition read in that transaction, which offers what the completion set free. If a log changed since it was
   * read, the attempt is abandoned and a new one starts, a few times; the next housekeeping pass tries again. What can't be read counts as unread and the step is
   * taken all the same, so the time a proposal may wait runs out whatever fails. And one proposal's failure stops no
   * other. A task it completed has its folders looked at once more, right after (lookAfter).
   */
  private async completeApproved() {
    for (const { proposal, task } of this.team.attemptable()) {
      try {
        for (let tries = 0; tries < COMPLETION_TRIES && (await this.attempt(proposal, task)); tries++);
      } catch (error) {
        this.deps.teamWork?.failed?.(error);
      }
    }
  }

  /** One attempt. True when a log changed under it, so that another may do better right away. */
  private async attempt(proposal: string, task: string): Promise<boolean> {
    // Where the owner is asked already, or no review approves it yet, its folders are looked at again now and then, not
    // at every turn's end: a turn's own changes are found all the same, and the owner's confirmation makes its own look.
    const since = this.clock() - (this.restingLooks.get(task) ?? Number.NEGATIVE_INFINITY);
    const rests = !this.team.completable(task);
    if (!rests) this.restingLooks.delete(task);
    const looks = !this.restingLooks.has(task) || since < 0 || since >= RESTING_LOOK_MS;
    if (looks && rests) this.restingLooks.set(task, this.clock());
    const read = await this.readChanges(task, looks, !rests);
    const at = this.clock();
    const looked = this.lookedAt(task, { ...read, rested: !looks });
    const attempt = this.tx(() => {
      this.settleDue(at);
      return this.team.complete(proposal, looked, at);
    });
    if (looks && this.team.folderUnread(proposal)) this.restingLooks.delete(task); // it is looked at again the next time
    if (attempt.state === "completed") await this.lookAfter(task);
    return read.logs && attempt.state === "waiting" && attempt.why === "history";
  }

  /**
   * Reads what a task's sessions changed, for a decision made right after: their logs to the end, and last the folders
   * they worked in, with nothing waited for between that look and the decision, so what changed before it is known.
   *
   * `frees`: the decision may complete the task. What that sets free is offered in the same transaction (ADR 0007,
   * "Offers"): the tasks that waited for it, and those of its holder that waited for room. An offer rests on a look at
   * its session's folders made right before, so those are looked at in the same moment as the task's own, after how
   * their sessions are listed was read. Where such a look fails or takes too long, or the listing is old by then, that
   * offer alone is held back, and made right after on a look of its own (offerWaiting).
   */
  private async readChanges(task: string, looks = true, frees = true): Promise<ChangesRead> {
    const { folders, ...work } = this.deps.teamWork ?? {};
    const done = async (read: () => Promise<unknown> | undefined) => {
      try {
        await read();
        return true;
      } catch (error) {
        work.failed?.(error);
        return false;
      }
    };
    const logs = await done(() => work.logs?.()?.refresh(this.team.covered(task)));
    let looked = NO_FOLDERS.folders;
    if (looks)
      await done(async () => {
        const sessions = frees ? this.team.offeredNext(task) : [];
        await this.team.observe(sessions, this.clock);
        const next = [...new Set(sessions.flatMap((session) => this.team.whereabouts(session)))];
        try {
          looked = (await folders?.lookAt(task, next)) ?? looked;
        } finally {
          // One that wasn't looked at now leaves no earlier look to go by.
          this.team.looked(next, looked.next ?? new Set(), this.clock());
        }
      });
    return { logs, folders: looked };
  }

  /** What was read, as a decision goes by it. From here to its commit nothing else runs, and only this look at the logs says one is read to its end. */
  private lookedAt(task: string, { logs, folders, rested }: ChangesRead) {
    return { read: logs ? this.look(this.deps.teamWork?.logs?.(), task) : new Set<string>(), folders, rested };
  }

  /**
   * The look at a task's folders after the rule completed it. A look takes time, so something can change between the
   * last one and the decision: this one finds it, and the task is listed for the owner as completed with a late
   * change. Tried again at each pass until it was made, also by the engine after this one.
   */
  private async lookAfter(task: string) {
    let looked: FoldersLooked = { seen: new Set(), never: new Set() };
    try {
      looked = (await this.deps.teamWork?.folders?.lookAt(task)) ?? looked;
    } catch (error) {
      this.deps.teamWork?.failed?.(error);
    }
    const at = this.clock();
    this.tx(() => {
      this.settleDue(at);
      this.team.lookedAfter(task, looked, at);
    });
  }

  private look(logs: TurnLogs | undefined, task: string): ReadonlySet<string> {
    try {
      return logs?.look(this.team.covered(task)) ?? new Set();
    } catch (error) {
      this.deps.teamWork?.failed?.(error);
      return new Set();
    }
  }

  /**
   * Something the engine shows changed. When a turn's record or its measured files arrived, a completion that waited
   * for them is tried. When a turn of a session with a part in a run ended, what it left unfinished is looked at.
   */
  turnsChanged() {
    if (this.team.turnsMoved()) this.soon("completions");
    if (this.team.active() && this.owed.turnsEnded()) this.soon("owed");
  }

  /** Inside the plan decision's own transaction (TeamPlansDeps.decided): the approved plan's Ready tasks are offered. */
  planDecided(decision: { run: string; plan: string; at: number }) {
    this.team.planDecided(decision);
    this.readSoon();
  }

  /** Inside the transaction in which the owner showed a hidden workstream to agents again (TeamPlansDeps.shown): a plan may be wanted for it. */
  workstreamShown(shown: { workstream: string; at: number }) {
    this.team.workstreamShown(shown.workstream, shown.at);
    this.owed.pass(shown.at);
  }

  /**
   * The owner's reply from the app is about to be handed over to a session (Integrations.replying). It is the owner's
   * answer to what the session is blocked on (src/team-blockers.ts), and has no record but this one: so it is written
   * before the handoff, and an engine that stops right after it still has it. What became of it is told to what this
   * returns: its channel's id, or nothing where it wasn't taken, which takes the answer away again. The owner's message
   * has the journal's record instead: the statement that records that it arrived records the answer (migration 44).
   * Every reply comes here, also with Team off: so it is a plain read first, and one row where there is an answer.
   */
  replying(session: string, target?: ExecutionTarget): import("./messaging/integration.ts").ReplyReceipt | undefined {
    if (target && !this.deps.team?.matchesTarget?.(target, session)) throw new ClaimError("not-leading", "The leader changed before handoff.");
    // The conditional route carries the exact target already validated. An ordinary
    // owner reply still reserves an unassigned recipient while the prompt is queued.
    let owner = target
      ? { project: target.project, run: target.run }
      : this.row<{ project: string; run: string | null }>(
          `SELECT r.project,r.id AS run FROM team_membership m JOIN team_runs r ON r.id=m.run
        JOIN work_project_settings active ON active.project=r.project WHERE m.session=? AND active.team<>'off' AND active.mode<>'off'
       UNION ALL SELECT d.project,NULL FROM work_designations d
       JOIN work_project_settings s ON s.project=d.project WHERE d.session=? AND d.state='live' AND s.team<>'off' AND s.mode<>'off' LIMIT 1`,
          session,
          session,
        );
    if (!owner && this.row("SELECT 1 FROM work_project_settings WHERE mode<>'off' AND team<>'off' LIMIT 1")) {
      const cwd = this.row<{ cwd: string | null }>("SELECT cwd FROM sessions WHERE key=?", session)?.cwd;
      const project = cwd ? this.deps.projectOf(cwd) : null;
      if (!project || this.row("SELECT 1 FROM work_project_settings WHERE project=? AND mode<>'off' AND team<>'off'", project))
        owner = { project: project ?? "", run: null };
    }
    const blocked = reportedBlocked(this.db, session);
    if (!blocked && !owner) return undefined;
    // By the ledger's own order: the computer's clock can be set back before the reply is handed over.
    const { after } = this.db.prepare("SELECT coalesce(max(seq), 0) AS after FROM work_events").get() as { after: number };
    const ref = `reply:${session}:${randomUUID()}`;
    if (owner)
      this.db
        .prepare("INSERT INTO team_prompt_handoffs(id,project,session,run,sent_at,scope) VALUES (?,?,?,?,?,?)")
        .run(ref, owner.project, session, owner.run, this.clock(), target ? (target.scope ?? "") : null);
    const answering = blocked && (!target || !!target.run) && ownerAnswered(this.db, session, ref, Number(after), this.clock(), true);
    if (!answering && !owner) return undefined;
    this.handing.add(ref);
    return (id, uncertain = false) => {
      if (!this.handing.delete(ref)) return; // Told once: what its delivery says later changes nothing.
      // The channel's acknowledgement can arrive after Stop or Off. Keep it
      // through restart even while the closed Team records remain untouched.
      if (owner && id !== undefined) this.db.prepare("INSERT INTO owner_reply_receipts(ref,receipt) VALUES(?,?)").run(ref, id);
      if (owner && this.row("SELECT 1 FROM team_active_handoffs WHERE id=? AND frozen=0", ref)) {
        if (uncertain) this.db.prepare("UPDATE team_prompt_handoffs SET uncertain=1 WHERE id=?").run(ref);
        else if (id === undefined) this.db.prepare("DELETE FROM team_prompt_handoffs WHERE id=?").run(ref);
        else this.followHandoffs();
      }
      if (answering) {
        if (id === undefined) replyFailed(this.db, ref);
        else {
          replyReceipt(this.db, ref, id);
          this.followReply(ref, id);
        }
      }
      this.deps.onChange?.();
    };
  }
  /** The replies this engine is handing over right now: recorded, and their channel hasn't answered yet. */
  private readonly handing = new Set<string>();

  private replyStatus(h: { session: string; receipt: string | null }) {
    const split = h.session.indexOf(":");
    return h.receipt ? this.deps.teamWork?.reply?.(h.session.slice(0, split), h.session.slice(split + 1), h.receipt) : undefined;
  }

  replyPending(ref: string): boolean {
    if (this.handing.has(ref)) return true;
    if (!ref.startsWith("reply:")) return false;
    const h = this.row<{ session: string; receipt: string }>("SELECT session,receipt FROM team_active_handoffs WHERE id=? AND receipt IS NOT NULL", ref);
    if (!h) return false;
    try {
      const state = this.replyStatus(h);
      return state === "waiting" || state === "taken";
    } catch {
      return true; // A temporarily unreadable channel may still have the prompt.
    }
  }

  /**
   * What the engine can know now is taken in before anything is decided by it.
   *
   * Whose a blocker is goes by tellings and answers, and each counts once its client has started on it. The engine
   * learns of a start at its pass, which runs when it runs. So before every change to the ledger, and before a message
   * is written, the journal and the channel are asked about everything that is on its way in the runs where a worker
   * waits: the wake-ups that went for a blocker, to whichever session (one that led the run before as well), the messages to the
   * sessions that wait, and the owner's replies. Then which tasks wait in a circle is worked out anew. What a report,
   * the owner taking a claim away, another leader or a message is judged by is then what had happened by that moment,
   * whenever the pass last ran.
   *
   * With Team off, or while no worker of a run waits, this is one read and nothing more. Never throws.
   */
  private hearTeam() {
    if (this.hearing || this.db.isTransaction) return;
    this.hearing = true;
    try {
      const sessions = this.db
        .prepare(
          `WITH runs AS (SELECT DISTINCT rt.run FROM team_blockers b JOIN team_ruled_tasks rt ON rt.task = b.task WHERE b.state = 'current')
           SELECT w.recipient AS session, 0 AS later, m.id AS message FROM runs JOIN team_wakes w ON w.run = runs.run JOIN agent_messages m ON m.id = w.message
            WHERE m.state NOT IN ('observed', 'retrieved', 'failed', 'denied', 'expired')
              AND EXISTS (SELECT 1 FROM json_each(w.causes) c WHERE json_extract(c.value, '$.reason') = 'task-blocked')
           UNION SELECT b.session, 1, NULL FROM runs JOIN team_ruled_tasks rt ON rt.run = runs.run JOIN team_blockers b ON b.task = rt.task AND b.state = 'current'
           ORDER BY later`,
        )
        .all() as Array<{ session: string; message: string | null }>;
      if (!sessions.length) return;
      // Of a session that was sent a wake-up, that wake-up alone: its other messages are the journal's own pass's, and
      // one heard of here would look like a sign that the session is at work just now. Of one that waits, all.
      const asks = new Map<string, string[] | undefined>();
      for (const { session, message } of sessions)
        asks.set(session, message === null ? undefined : asks.has(session) && !asks.get(session) ? undefined : [...(asks.get(session) ?? []), message]);
      for (const [session, only] of asks) {
        const at = session.indexOf(":");
        if (at > 0) this.deps.teamWork?.heard?.({ agent: session.slice(0, at), sessionId: session.slice(at + 1) }, only);
      }
      this.followReplies();
      this.team.circles();
    } catch (error) {
      this.deps.teamWork?.failed?.(error);
    } finally {
      this.hearing = false;
    }
  }
  private hearing = false;
  /** Before a message to a session is written (the messenger's `writing`): what it is recorded as goes by the ledger at that moment. */
  teamWriting(): void {
    this.hearTeam();
  }
  /** What became of the owner's replies that are on their way, at each pass. */
  private followHandoffs() {
    for (const h of this.rows<{ id: string; session: string; receipt: string | null; started: number }>(
      "SELECT * FROM team_active_handoffs WHERE started=0 AND frozen=0",
    )) {
      if (this.handing.has(h.id)) continue;
      let state: string | undefined;
      try {
        state = this.replyStatus(h);
      } catch {
        continue;
      }
      // A channel receipt proves processing for its blocker. It does not name a specific
      // turn record. Two prompts may have the same cutoff, so never infer ownership
      // from a later turn or use one ended turn to release multiple handoffs.
      if (state === "refused") this.db.prepare("DELETE FROM team_prompt_handoffs WHERE id=?").run(h.id);
      else {
        const uncertain = state === "waiting" || state === "taken" ? 0 : 1;
        this.db
          .prepare("UPDATE team_prompt_handoffs SET uncertain=?,started=? WHERE id=? AND (uncertain<>? OR started<>?)")
          .run(uncertain, Number(state === "started"), h.id, uncertain, Number(state === "started"));
      }
    }
  }

  private followReplies() {
    this.followHandoffs();
    for (const { ref, receipt } of unsettledReplies(this.db)) this.followReply(ref, receipt);
  }
  /**
   * What its channel says of a reply that is on its way (docs/adr/0007, "The owner's reply"). Every channel has a word
   * for a reply it gave an id: only that the client started on it makes it stand, and one that waits or was only taken
   * is asked about again. Refused, or unknown to the channel, it didn't arrive: so does one with no id in the ledger
   * that this engine isn't handing over, which an engine stopped on. The safe side: a worker that did get it goes on by
   * itself, and one that is woken for an answer it doesn't have uses a turn for nothing.
   */
  private followReply(ref: string, receipt: string | null) {
    if (this.handing.has(ref)) return;
    const [, agent, ...rest] = ref.split(":");
    let state: string | undefined;
    try {
      state = receipt === null ? undefined : this.deps.teamWork?.reply?.(agent!, rest.slice(0, -1).join(":"), receipt);
    } catch {
      return; // Unreadable now: asked again at the next pass.
    }
    if (state === "waiting" || state === "taken") return;
    if (state === "started") replyArrived(this.db, ref, this.clock());
    else replyFailed(this.db, ref);
  }

  /** Inside the transaction in which the owner named another reviewer for a run's task (TeamRunsDeps.reviewerChanged). */
  reviewerChanged(change: { run: string; task: string; from: string | null; to: string | null; cutoff: number; delegated?: true }) {
    const at = this.clock();
    this.settleDue(at);
    this.team.reviewerChanged(change, at);
    this.team.advance(at);
    this.readSoon();
  }

  /** Inside the transaction in which the owner named another session for a run's task, or released it (TeamRunsDeps.agentChanged). */
  agentChanged(change: { run: string; task: string; from: string | null; to: string | null; delegated?: true }) {
    const at = this.clock();
    this.settleDue(at);
    this.team.agentChanged(change, at);
    this.readSoon();
  }

  /** The session a run's task is reserved for, or null. */
  reservedFor(task: unknown): string | null {
    return typeof task === "string" ? this.team.reservedFor(task) : null;
  }

  /** Inside the transaction in which the owner approved a run's task as it stands (TeamRunsDeps.approved). */
  taskApproved(task: string) {
    const at = this.clock();
    this.settleDue(at);
    this.team.approvedAsItStands(task, at);
  }

  /** Inside the transaction of another owner's act on a run (TeamRunsDeps.acted): a task approved as it stands, another leader. */
  /** Inside an owner's transaction that goes by what stands now (TeamRunsDeps.settle): what is due is settled first. */
  settleNow() {
    if (!this.db.isTransaction) throw new Error("settleNow is called inside the act's transaction.");
    this.settleDue(this.clock());
  }

  /**
   * Inside the one write of a handoff a run's leader asked for under the owner's policy (src/team-handoffs.ts), which
   * checked everything first: the former worker's active claim ends as the engine's act, and its pending proposal goes
   * stale in the same statement's wake (endClaim). Naming the successor follows in that write (TeamRuns.setAgent).
   */
  endForHandoff(claimId: string, reason: string, at: number): void {
    if (!this.db.isTransaction) throw new Error("endForHandoff is called inside the handoff's own transaction.");
    const claim = this.row<ClaimRow>("SELECT * FROM work_claims WHERE id = ?", claimId);
    if (!claim || claim.state !== "active") throw new ClaimError("stale", "The claim isn't as it was read. Call list_tasks and read the task again.");
    this.endClaim(claim, "revoked", reason, { kind: "engine", component: "team-handoffs" }, at);
  }

  runActed() {
    const at = this.clock();
    this.settleDue(at);
    this.team.advance(at);
    this.readSoon();
    this.soon("completions");
  }

  private readSoon() {
    if (this.team.wantsReading()) this.soon("offers");
  }

  /** The owner offers a run's reserved task again, after the engine's one offer or a claim ended without completing it: `held` names which. */
  async offerAgain(task: unknown, held: unknown): Promise<{ task: string; offer: string | null; phase: string }> {
    const agent = this.reservedFor(task);
    await this.readWaiting(agent ? [agent] : []);
    const at = this.clock();
    return this.tx(() => {
      this.settleDue(at);
      return this.team.offerAgain(task, held, at);
    });
  }

  /** The engine offers it again by the run's policy, inside the transaction of that act (src/team-autonomy.ts), which had its session read before. */
  offerAgainUnder(allowed: Allowed, task: string, held: unknown): void {
    if (!this.db.isTransaction) throw new Error("offerAgainUnder is called inside the act's own transaction.");
    this.team.offerAgain(task, held, this.clock(), allowed);
  }

  // ---- review rounds a run's leader manages (src/team-review-rounds.ts): what its steps need, in its own transaction ----

  /**
   * Whether a session is as separate from everyone who ever held a task as the project requires of a reviewer
   * (WorkReviews.separate): null when it is. An arbiter's binding judgment is held to the same rule.
   */
  separation(session: { session: string; integration: string }, task: string, project: string) {
    return this.reviews.separate(session, task, this.settings(project).reviewSeparation);
  }

  /** A task's acceptance criteria at a revision, as the ledger recorded them, or null. */
  acceptanceAt(task: string, revision: number): string[] | null {
    return this.criteriaAt(task, revision);
  }

  /** A step out of a hold was recorded by the session that made the call: what follows from it for the task (TeamWork.roundsStepped). */
  reviewRoundsStep(task: string, step: Parameters<TeamWork["roundsStepped"]>[1], caller: AgentCaller, at: number): void {
    if (!this.db.isTransaction) throw new Error("reviewRoundsStep is called inside the step's own transaction.");
    this.team.roundsStepped(task, step, this.actorOf(caller), at);
  }

  /** The owner clears one reason a run's task needs them for, as the page showed it (`mark`). With none left a review may complete it again. */
  clearMark(task: unknown, mark: unknown, reason: unknown): { task: string } {
    const at = this.clock();
    const cleared = this.tx(() => {
      this.settleDue(at);
      return this.team.clearMark(task, mark, reason, at);
    });
    this.soon("completions");
    return cleared;
  }

  /**
   * Who did a finished task of a run: the session whose confirmed proposal completed it in that run, by the checks
   * the run's leader is shown a completion by (completedInRun). Null for a task that isn't done, one completed by
   * hand, one reopened since its confirmation, and one completed in another project or before it joined the run. A
   * plain read.
   */
  doneBy(run: string, task: string): string | null {
    const record = this.state.task(task);
    const confirmed = record ? this.completedInRun(run, record) : null;
    if (!confirmed) return null;
    // Confirmed while the run went on. A task the run left unfinished can be finished afterwards as ordinary work in
    // the project: that is nothing the run did, and its report credits nobody for it. By the order of the ledger's
    // events where the run's end recorded it (team_run_ends), which holds in the millisecond the run ended and where
    // the clock went back, and by the time as well.
    const during = this.row(
      `SELECT 1 FROM team_runs r JOIN work_events e ON e.task = ? AND e.proposal = ? AND e.action = 'proposal-close' AND e.outcome = 'confirmed'
         LEFT JOIN team_run_ends x ON x.run = r.id
        WHERE r.id = ? AND (r.ended_at IS NULL OR (e.at <= r.ended_at AND (x.events IS NULL OR e.seq <= x.events)))`,
      task,
      confirmed.id,
      run,
    );
    return during ? confirmed.session : null;
  }

  /** The verdicts on a run's task that count for the run's rule, in the order they were given. */
  verdicts(task: string): Array<{ id: string; review: string | null }> {
    return this.team.verdicts(task);
  }

  /** Each task of a run as the owner's page shows it. */
  runTasks(run: string): TeamTaskView[] {
    return this.team.tasks(run);
  }

  /** Join open runs, outstanding decisions and surviving claims to the owner's board.
   * An active claim remembers both verdicts even after Team cleared a disagreement
   * and the owner declined the proposal. Keep Team's current marks for that claim.
   * Keep the approved location even when the last task moves away. Never guess from a name.
   * Use Team's current listings (including withdrawn stalls), not another inactivity clock. */
  private planRuns(tasks: readonly BoardTask[]): PlanRun[] {
    const disputed = new Set(tasks.filter((t) => t.reviewDisagreement).map((t) => t.id));
    const runs = this.rows<Pick<PlanRun, "project" | "stream" | "state"> & { id: string; proposal: string | null }>(
      `SELECT r.id, r.project, r.state, p.state AS proposal,
         coalesce(nullif(r.leader_scope,''), p.workstream, json_extract(p.proposal,'$.workstream.existing')) AS stream
       FROM team_runs r LEFT JOIN team_plans p ON p.run = r.id AND p.state IN ('approved','proposed')
       WHERE r.state <> 'ended' OR EXISTS (
         SELECT 1 FROM team_run_tasks t WHERE t.run = r.id AND (
           EXISTS (SELECT 1 FROM json_each(t.needs_owner) n WHERE n.value IN ('late-change','disagreement'))
           OR EXISTS (SELECT 1 FROM work_claims c WHERE c.task=t.task AND c.state='active')
           OR EXISTS (SELECT 1 FROM work_proposals w WHERE w.task=t.task AND w.state='pending')))`,
    );
    return runs.map(({ id, project, stream, state, proposal }) => {
      const open = state !== "ended";
      return {
        id,
        project,
        stream,
        state,
        proposed: open && proposal === "proposed",
        stalled: open && !!this.planStalled(id),
        work: this.runTasks(id).flatMap((t) => {
          const pending = t.proposal?.state === "pending";
          if (!open && !t.needsOwner.length && !pending && t.claim?.state !== "active") return [];
          // Team shows the current edit ahead of any earlier listing. Use its current
          // available actions here too, without exposing a button or token.
          const edit = t.can.includes("stop-run") ? (t.applies ? "task-" + t.status : "task-moved") : t.can.includes("approve-task") ? "task-edited" : null;
          const listed = !open ? null : edit ? { reason: edit, last: null } : t.listed ? { reason: t.listed.reason, last: t.listed.last } : null;
          // An ended run cannot complete a proposal. A subsequent review can still
          // count for the owner's confirmation, independently of the former run rule.
          const verdict = pending && t.reviews.findLast((r) => (open ? r.counts : r.countsForOwner))?.verdict;
          return [
            {
              task: t.task,
              reserved: open && !!t.reservedFor,
              queued: open && t.queued,
              listed,
              needsOwner: t.needsOwner,
              ...(!open &&
                disputed.has(t.task) &&
                t.claim?.state === "active" &&
                this.team.clearedDisagreement({ run: id, task: t.task }, t.claim.id) && { disagreementCleared: true as const }),
              ...(verdict && { verdict }),
              ...(pending && t.proposal?.confirmNeeds === "evidence-full" && { evidenceFull: true as const }),
            },
          ];
        }),
      };
    });
  }

  /** What a project's independent sessions sent, about the tasks no run has or had: like `runUpdates`. */
  projectUpdates(project: string, limit: number): ProjectUpdates {
    const { run: _run, ...updates } = updatesOf(this.db, { project }, limit, (task, revision) => this.criteriaAt(task, revision));
    return { project, ...updates };
  }

  /** What the run's sessions sent about its tasks, for the owner's page: the newest, oldest first, and how many came before. */
  runUpdates(run: string, limit: number): TeamUpdates {
    return runUpdates(this.db, run, limit, (task, revision) => this.criteriaAt(task, revision));
  }

  /** A task's acceptance criteria at one of its revisions, or null where they are no longer kept. */
  private criteriaAt(task: string, revision: number): string[] | null {
    const criteria = this.state.history(task).find((h) => h.revision === revision)?.body.acceptance;
    return Array.isArray(criteria) ? criteria : null;
  }

  /** Why the plan a run needs can't be asked of its leader, for as long as nobody puts that right, or null (TeamRuns.planBlocked). */
  planRefused(run: string): string | null {
    const stop = this.owes(run, null).find((o) => o.reason === "plan-requested")?.stop;
    return stop && stop.how !== "later" ? stop.why : null;
  }

  /** For the owner's page: the leader's session when it was asked for the run's plan twice and ended its turns without one. */
  planStalled(run: string): { session: string; at: number } | null {
    return this.owed.planStalled(run);
  }

  /** Since when the run's leader has left a plan it was asked for twice, or a blocked worker it was told of twice, or null. */
  leaderStalled(run: string): { at: number } | null {
    return this.owed.leaderStalled(run);
  }

  // ---- inside a write transaction ----

  /** One write transaction; the board hears of it once it commits a change it shows. */
  // Previews are consumed once. They bind exact effects, not a client-supplied role or session placement.
  private previews = new Map<string, { request: ScopeRequest; stamp: string; until: number }>();

  private scopePreview(request: ScopeRequest) {
    const { project, scope, kind } = request;
    if (request.epoch !== undefined) {
      if (kind !== "grant" || typeof scope !== "string" || !scope || typeof project !== "string")
        throw new ClaimError("invalid", "Choose a workstream leader.");
      requireTarget(this.db, project, scope, request.epoch);
    }
    if (typeof project !== "string" || !project || typeof scope !== "string" || !["delegate", "suspend", "grant", "remove"].includes(kind))
      throw new ClaimError("invalid", "Check the scope and action.");
    const stream = this.row<{ name: string; revision: number; state: string }>(
      "SELECT name,revision,state FROM workstreams WHERE id=? AND project=?",
      scope,
      project,
    );
    if (scope ? !stream : kind !== "delegate") throw new ClaimError("invalid", "Select a workstream in this project.");
    const positive = kind === "delegate" || kind === "grant";
    const identity = positive ? this.identity(project) : null;
    if (positive && (!identity || (stream && stream.state !== "active") || (scope && this.settings(project).mode === "off")))
      throw new ClaimError("scope-unavailable", "Check project identity, active workstream and agent settings.");
    const grants = this.rows<DesignationRow>("SELECT * FROM work_designations WHERE project=? AND scope=? AND state='live' ORDER BY id", project, scope);
    const role = kind === "grant" ? roleTemplate(request.role) : null;
    if (kind === "grant" && (!role || typeof request.session !== "string" || !SESSION_KEY.test(request.session)))
      throw new ClaimError("invalid", "Select a valid role and session.");
    const teamOff = role ? this.teamRoleRefusal(project, role) : null;
    if (teamOff) throw teamOff;
    // Acting for the owner across workstreams is for the whole project only: one workstream's designation never directs.
    if (role && scope && role.actions.includes("direct"))
      throw new ClaimError("invalid", `The role "${role.label}" is for the whole project, not for one workstream.`);
    const ends = grants.filter(
      (d) =>
        kind === "suspend" ||
        (kind === "remove" && d.id === request.designation) ||
        (role?.exclusive && writtenActions(d).some((a) => role.actions.includes(a))),
    );
    if (kind === "remove" && !ends.length) throw new ClaimError("invalid", "This designation has ended.");
    const tasks =
      kind === "delegate"
        ? [request.task]
        : kind === "suspend"
          ? this.rows<{ task: string }>("SELECT task FROM work_task_scopes WHERE scope=? AND suspended=0 ORDER BY task", scope).map((r) => r.task)
          : [];
    const work = tasks.map((id) => {
      if (typeof id !== "string") throw new ClaimError("invalid", "Select a task.");
      const t = this.state.task(id),
        d = this.delegation(id);
      if (!t || !d || t.project !== project) throw new ClaimError("invalid", "Task outside project.");
      if (kind === "delegate" && d.scope === scope && !d.suspended) throw new ClaimError("invalid", "Already delegated to this scope.");
      return {
        task: id,
        title: t.title,
        generation: d.generation,
        revision: t.revision,
        version: d.version,
        from: d.scope,
        suspended: !!d.suspended,
        open: this.scopeWork(id),
      };
    });
    const affected = ends.map((d) => ({
      id: d.id,
      session: d.session,
      role: d.label,
      offers: this.offers.madeUnder(d.id).map((o) => o.id),
      reviews: this.reviews.activeUnder(d.id).map((r) => r.id),
    }));
    const summary = {
      request,
      name: stream?.name ?? "Project",
      actions: role?.actions ?? [],
      work,
      affected,
      blocked: kind === "delegate" && work.some((t) => t.open.length > 0),
    };
    const serial = this.row<{ value: number }>("SELECT value FROM work_scope_serial WHERE id=1")?.value;
    const stamp = createHash("sha256")
      .update(JSON.stringify([summary, identity, stream, serial, this.settings(project), targetEpoch(this.db, project, scope)]))
      .digest("hex");
    return { summary, stamp, identity };
  }

  previewScope(request: ScopeRequest) {
    if (!request || typeof request !== "object") throw new ClaimError("invalid", "A scope request is required.");
    const at = this.clock();
    return this.tx(() => {
      this.settleDue(at);
      const { summary, stamp } = this.scopePreview(request);
      for (const [id, p] of this.previews) if (p.until <= at) this.previews.delete(id);
      if (this.previews.size >= 32) this.previews.delete(this.previews.keys().next().value!);
      const token = randomUUID();
      this.previews.set(token, { request: structuredClone(request), stamp, until: at + 120000 });
      return { ...summary, token };
    });
  }

  async applyScope(token: unknown) {
    const p = typeof token === "string" ? this.previews.get(token) : undefined;
    if (!p || typeof token !== "string") throw new ClaimError("stale", "Review this action again.");
    this.previews.delete(token);
    const r = p.request;
    const verify = () => {
      const next = this.scopePreview(r);
      if (next.stamp !== p.stamp || this.clock() >= p.until || next.summary.blocked)
        throw new ClaimError("stale", "Work or permissions changed. Review the action again.");
      return next.identity;
    };
    if (r.kind === "grant") {
      const leads =
        r.epoch === undefined
          ? undefined
          : this.row<{ id: string }>("SELECT id FROM team_runs WHERE project=? AND leader_scope=? AND state<>'ended'", r.project, r.scope);
      return this.designate(r.project, r.session, r.role, { scope: r.scope, verify }, leads);
    }
    return this.tx(() => {
      const at = this.clock();
      this.settleDue(at);
      const identity = verify();
      if (r.kind === "delegate") this.changeScope(r.task!, r.scope, r.scope ? identity! : null, "delegate", at);
      else if (r.kind === "suspend") this.suspendProject(r.project, "suspended", r.scope);
      else this.endDesignation(this.row<DesignationRow>("SELECT * FROM work_designations WHERE id=?", r.designation!)!, "removed", { kind: "owner" }, at);
      return { state: "applied" };
    });
  }

  // A task's effective scope is independent of its location in the navigation tree.
  private delegation(task: string) {
    return this.row<{ task: string; generation: string; scope: string; version: number; identity: string | null; suspended: number }>(
      "SELECT * FROM work_task_scopes WHERE task=?",
      task,
    );
  }

  /**
   * Whether a designation reaches a task now: one for the whole project what belongs to the whole project, one for a
   * workstream that workstream's tasks, and one the engine made for a run that run's. For a part of the engine that asks
   * who leads, without a call of that session's (src/development/branches.ts). It lets nobody do anything by itself.
   */
  reaches(designation: string, task: string): boolean {
    return this.covers(task, designation);
  }

  private covers(task: string, grant?: string, integration?: string) {
    const t = this.delegation(task);
    if (!t || t.suspended || !this.coversPart(t.scope ? (this.state.task(task)?.project ?? null) : null, t, grant, integration)) return false;
    // A designation the engine made for one run (a standby that took the run over, src/team-autonomy.ts) reaches
    // that run's tasks and no other task of the project.
    const only = grant ? this.row<{ run: string }>("SELECT run FROM team_autonomy_standbys WHERE designation = ?", grant) : undefined;
    return !only || !!this.row("SELECT 1 FROM team_run_tasks WHERE run = ? AND task = ?", only.run, task);
  }

  /**
   * Whether a part of a project a task is delegated to stands now, and is the one this designation was made for: a
   * workstream, under the folder identity it was delegated with, or '' for the whole project. For a plan's card the
   * part is the one its tasks would be delegated to.
   */
  private coversPart(project: string | null, part: { scope: string; identity: string | null }, grant?: string, integration?: string) {
    if (
      part.scope &&
      (!project ||
        !part.identity ||
        this.identity(project) !== part.identity ||
        !this.row("SELECT 1 FROM workstreams WHERE id=? AND project=? AND state='active'", part.scope, project))
    )
      return false;
    if (!grant) return true;
    const d = this.row<DesignationRow>("SELECT * FROM work_designations WHERE id=? AND state='live'", grant);
    return !!d && d.scope === part.scope && (!part.scope || (d.scope_identity === part.identity && (!integration || d.integration === integration)));
  }

  /** Whether a delegation of a suspended task to the part it already has would be let through now: scopePreview's and changeScope's own checks. */
  private delegableAgain(task: string): boolean {
    const [t, d] = [this.state.task(task), this.delegation(task)];
    if (!t?.project || !d?.suspended || this.scopeWork(task).length || !this.identity(t.project)) return false;
    return !d.scope || !!this.row("SELECT 1 FROM workstreams WHERE id=? AND project=? AND state='active'", d.scope, t.project);
  }

  private requireCoverage(task: string, grant?: string, integration?: string) {
    if (!this.covers(task, grant, integration))
      throw new ClaimError("scope-unavailable", "The effective scope of this task cannot authorize that action. Check delegation and project identity.");
  }

  private scopeWork(task: string) {
    return this.rows<{ kind: string; id: string }>(
      `SELECT 'claim' kind,id FROM work_claims WHERE task=? AND state='active'
      UNION ALL SELECT 'request',id FROM work_claim_requests WHERE task=? AND state='pending'
      UNION ALL SELECT 'offer',id FROM work_offers WHERE task=? AND state IN ('held','pending')
      UNION ALL SELECT 'proposal',id FROM work_proposals WHERE task=? AND state='pending'
      UNION ALL SELECT 'review',id FROM work_reviews WHERE task=? AND state='active' ORDER BY kind,id`,
      task,
      task,
      task,
      task,
      task,
    );
  }

  private changeScope(task: string, scope: string, identity: string | null, reason: string, at: number, component?: string) {
    const t = this.state.task(task);
    const d = this.delegation(task);
    if (!t?.project || !d) throw new ClaimError("invalid", "Task unavailable.");
    const suspend = reason !== "delegate";
    if (
      !suspend &&
      this.row(
        `SELECT 1 FROM team_run_tasks t JOIN team_runs r ON r.id=t.run JOIN team_parallel p ON p.project=r.project
      WHERE t.task=? AND r.state<>'ended' AND r.leader_scope<>?`,
        task,
        scope,
      )
    )
      throw new ClaimError("task-moved", "Stop the workstream run before changing its task's delegation.");
    // Who the histories name: the engine for a folder that changed identity, and for a delegation made inside an act
    // another part of the engine was allowed (a plan approved under a coordinator's authority). Otherwise the owner.
    const by = reason === "identity-changed" ? "scope-identity" : component;
    const actor: Actor = by ? { kind: "engine", component: by } : { kind: "owner" };
    if (!suspend && this.scopeWork(task).length) throw new ClaimError("busy", "Resolve active work before changing delegation.");
    for (const r of this.rows<CardRow>("SELECT * FROM work_claim_requests WHERE task=? AND state='pending'", task))
      this.closeCard(r, "stale", "task-changed", actor, at);
    const revision = t.revision;
    this.db.prepare("UPDATE work_task_scopes SET version=version+1,scope=?,identity=?,suspended=? WHERE task=?").run(scope, identity, +suspend, task);
    this.state.reviseScopeWithin(task, revision, at, by ?? false);
    this.db
      .prepare("INSERT INTO work_delegations(generation,version,task,revision,project,scope,reason,at) VALUES (?,?,?,?,?,?,?,?)")
      .run(d.generation, d.version + 1, task, revision + 1, t.project, scope, reason, at);
    this.event(actor, { action: "delegation", task, revision: revision + 1, outcome: reason }, at);
  }

  /** Invoked inside the unregister transaction and for a confirmed identity change. */
  suspendProject(project: string, reason = "unregistered", onlyScope?: string) {
    if (!this.db.isTransaction) throw Error("Scope suspension requires a transaction");
    const at = this.clock();
    if (!onlyScope) this.db.prepare("UPDATE work_project_settings SET organize = 'off' WHERE project = ? AND organize <> 'off'").run(project);
    if (!onlyScope && reason === "identity-changed") this.deps.organization?.replaced(project, at);
    for (const d of this.rows<DesignationRow>("SELECT * FROM work_designations WHERE project=? AND scope<>'' AND state='live'", project))
      if (!onlyScope || d.scope === onlyScope) {
        this.db.prepare("INSERT INTO work_scope_endings VALUES (?,?,?)").run(d.id, reason, at);
        this.endDesignation(d, "revoked", reason === "identity-changed" ? { kind: "engine", component: "scope-identity" } : { kind: "owner" }, at);
      }
    for (const t of this.rows<{ task: string; scope: string; identity: string }>(
      `SELECT s.* FROM work_task_scopes s JOIN work_tasks t ON t.id=s.task WHERE s.suspended=0 AND s.scope<>'' AND json_extract(t.body,'$.project')=?`,
      project,
    ))
      if (!onlyScope || t.scope === onlyScope) this.changeScope(t.task, t.scope, t.identity, reason, at);
  }

  // Persist confirmed replacements even when the triggering decision is refused.
  private probes?: Map<string, string | null>;
  private probe(project: string) {
    try {
      return this.deps.scopeIdentity?.(project) ?? null;
    } catch {
      return null;
    }
  }
  private identity(project: string) {
    if (!this.probes) return this.probe(project);
    if (!this.probes.has(project)) this.probes.set(project, this.probe(project));
    return this.probes.get(project) ?? null;
  }

  /** Each folder is read once in all that `read` does, as in one decision. Within a decision, that decision's readings are the ones. */
  private once<T>(read: () => T, folders = noFolders()): T {
    if (this.placements) return read();
    this.probes = folders.probes;
    this.placements = folders.placements;
    this.projectsNow = folders.projectsNow;
    try {
      return read();
    } finally {
      this.probes = undefined;
      this.placements = undefined;
      this.projectsNow = undefined;
    }
  }

  // The project a folder is placed in, for a designation limited to a workstream. Like the identity above, a folder is
  // read once in a decision or an answer: a second reading could differ, and one part would then contradict another.
  private placements?: Map<string | null, string | null | undefined>;
  // The project a folder is in for what is Team's, read once in the same way (ClaimDeps.projectNow).
  private projectsNow?: Map<string | null, string | null | undefined>;
  private projectNow(folder: string | null): string | null | undefined {
    if (!this.projectsNow) return this.deps.projectNow?.(folder);
    if (!this.projectsNow.has(folder)) this.projectsNow.set(folder, this.deps.projectNow?.(folder));
    return this.projectsNow.get(folder);
  }
  private placement(folder: string | null) {
    if (!this.placements) return this.deps.scopeProject?.(folder);
    if (!this.placements.has(folder)) this.placements.set(folder, this.deps.scopeProject?.(folder));
    return this.placements.get(folder);
  }

  /** The folder identities the live workstream designations and the delegated tasks stand on, with their projects. */
  private scopeRoots() {
    return this.rows<{
      project: string;
      identity: string;
    }>(`SELECT project,scope_identity identity FROM work_designations WHERE scope<>'' AND state='live'
     UNION SELECT json_extract(t.body,'$.project'),s.identity FROM work_task_scopes s JOIN work_tasks t ON s.task=t.id WHERE s.scope<>'' AND s.suspended=0`);
  }

  /** Whether the folder this stands on was replaced. */
  private replaced({ project, identity }: { project: string; identity: string }): boolean {
    const actual = this.identity(project);
    if (!actual || actual === identity) return false;
    // Require two concordant positive readings. Any outage or disagreement
    // prevents new authority without terminating the recorded grants.
    if (this.probe(project) === actual) return true;
    this.probes?.set(project, null);
    return false;
  }

  private reconcileScopes() {
    for (const root of this.scopeRoots()) if (this.replaced(root)) this.suspendProject(root.project, "identity-changed");
  }

  /** Whether the next write would suspend this task's delegation, and close the requests for it (reconcileScopes). */
  private delegationReplaced(task: string): boolean {
    const row = this.row<{ project: string }>(
      `SELECT json_extract(t.body,'$.project') project FROM work_task_scopes s JOIN work_tasks t ON t.id=s.task WHERE s.task=? AND s.scope<>'' AND s.suspended=0`,
      task,
    );
    return !!row && this.scopeRoots().some((root) => root.project === row.project && this.replaced(root));
  }

  /**
   * One decision, in a transaction, and what a run's tasks need after it. `asks`: an offer it holds back is tried right
   * after. Not so for that try's own transaction: what it holds back waits for the next pass, or the next decision.
   */
  private tx<T>(fn: () => T, { asks = true } = {}): T {
    // Before `changed` is reset: what is heard can be a change of its own. The ledger's transaction is told not to ask again.
    askFirst(this.db);
    this.changed = false;
    let failure: unknown;
    let failed = false;
    const result = this.state.transaction(() => {
      this.probes = new Map();
      this.placements = new Map();
      this.projectsNow = new Map();
      try {
        if (this.deps.scopeIdentity) this.reconcileScopes();
        const changed = this.changed;
        this.db.exec("SAVEPOINT scope_decision");
        try {
          const result = fn();
          // Whatever this transaction changed, a run's tasks follow in it: one that became Ready is offered here.
          this.team.advance(this.clock());
          this.db.exec("RELEASE scope_decision");
          return result;
        } catch (e) {
          if (!this.db.isTransaction) throw e;
          this.db.exec("ROLLBACK TO scope_decision; RELEASE scope_decision");
          this.changed = changed;
          failed = true;
          failure = e;
          return undefined;
        }
      } finally {
        this.probes = undefined;
        this.placements = undefined;
        this.projectsNow = undefined;
      }
    }, true);
    if (this.changed) this.deps.onChange?.();
    if (failed) throw executionError(failure);
    if (asks) this.readSoon();
    return result as T;
  }

  /**
   * What is due now, under the limits in force, applied by the engine before any decision: claims past their lapse
   * time lapse, requests past their expiry expire, and claims or requests whose access was revoked end.
   */
  private settleDue(at: number) {
    for (const c of this.rows<ClaimRow>("SELECT * FROM work_claims WHERE state = 'active'")) {
      const due = this.claimDue(c, at);
      if (due) this.endClaim(c, ...due, ENGINE_ACTOR, at);
    }
    for (const card of this.rows<CardRow>("SELECT * FROM work_claim_requests WHERE state = 'pending'")) {
      const due = this.requestDue(card, at);
      if (due) this.closeCard(card, ...due, ENGINE_ACTOR, at);
    }
    // Offers past their fixed expiry, and held offers the owner didn't answer: each end releases what it reserved.
    this.offers.settleDue(at);
    if (Number(this.db.prepare("PRAGMA user_version").get()?.user_version) >= 47)
      this.offers.endWhere(
        `id IN (SELECT r.offer FROM team_worker_requests r JOIN team_worker_grants g ON g.id=r.permission
      WHERE r.action='assign' AND r.offer IS NOT NULL AND (g.revoked IS NOT NULL OR g.expires<=?))`,
        [at],
        "team-rules-ended",
        ENGINE_ACTOR,
        at,
      );
    // Reviews past their lapse time, and those of a reviewer whose access was revoked: each end frees its proposal.
    this.reviews.settleDue(at);
  }

  /** How an active claim ends by now, and why, or null while it holds. Read by what settles it and by a plan's card. */
  private claimDue(c: ClaimRow, at: number): ["revoked" | "lapsed", string] | null {
    if (!this.deps.access.check(JSON.parse(c.principal), c.integration).ok) return ["revoked", "access-revoked"];
    return at >= c.renewed_at + this.settings(c.project).limits.lapseAfterMs ? ["lapsed", "no-progress"] : null;
  }

  /** The same for a request that waits for the owner. */
  private requestDue(card: CardRow, at: number): ["expired" | "stale", string] | null {
    if (at >= card.expires_at) return ["expired", "expired"];
    return this.deps.access.check(JSON.parse(card.principal), card.integration).ok ? null : ["stale", "access-revoked"];
  }

  /** The caller's Allow claims end when it calls without the corroborated trust Allow required (rule 8). */
  private settleCallerTrust(caller: AgentCaller, at: number) {
    for (const c of this.rows<ClaimRow>("SELECT * FROM work_claims WHERE session = ? AND state = 'active'", sessionKey(caller.principal)))
      if (this.trustDropped(c, caller.principal.trust)) this.endClaim(c, "lapsed", "trust-dropped", ENGINE_ACTOR, at);
  }

  /** Whether a call of its holder at this trust ends this claim. */
  private trustDropped(c: ClaimRow, trust: TrustLevel): boolean {
    return c.basis === "allow-corroborated" && !meetsTrust(trust, "corroborated");
  }

  /**
   * One agent write (rules 7, 12, 13), in one transaction. What is due is settled first, so it holds even when the
   * call is refused or replayed. The caller's placement is read once, and that one decision is used throughout. A call
   * whose grant has ended is refused before any effect of its own. An identical retry replays its stored outcome without
   * a charge, if the caller still has access and may still see its task. Every other outcome is charged, and a refusal
   * is recorded with its event; a request id is recorded with its first outcome, refusals included, so a retry with it
   * gets that outcome again. The operation runs in a savepoint, and a refusal rolls it back.
   *
   * `settle` is more of what is due, which only this call could read before its transaction: a reservation whose
   * session is no longer eligible. It runs with the rest of what is due, outside the operation's savepoint, so it
   * stays settled when the call is then refused for any reason.
   *
   * `fresh` runs for a call that is neither a replay, a conflict nor rate-limited, just before the operation and
   * outside its savepoint. It may settle something this one call brings about and return the refusal the call then
   * gets: what it settled stays settled, since the refusal rolls back only the operation.
   */
  private agentWrite(
    caller: AgentCaller,
    operation: string,
    args: Record<string, unknown>,
    run: (at: number, project: string | null) => AgentOutcome,
    settle?: (at: number) => void,
    fresh?: (at: number, project: string | null) => ClaimError | null,
  ): AgentOutcome {
    const at = this.clock();
    return this.tx(() => {
      this.settleDue(at);
      settle?.(at);
      const project = this.deps.projectOf(caller.principal.workspace);
      // The grant is checked once, and that one answer decides both linkage and refusal. A call is linked to the task
      // it concerned only when its grant and access hold now: otherwise its records couldn't tell a hidden task from
      // an unknown one.
      const grantLive = !caller.current || caller.current();
      const linkable = grantLive && this.deps.access.check(caller.principal, caller.integration).ok;
      const call = this.callRecord(caller, operation, args, linkable ? project : null, at);
      if (!grantLive) return call.refuse(new ClaimError("grant-ended", "This call's grant ended. Bind again and retry."));
      this.settleCallerTrust(caller, at);
      if (call.prior && call.prior.digest === call.digest) {
        const allowed = this.deps.access.check(caller.principal, caller.integration);
        if (!allowed.ok) return call.refuse(new ClaimError("access-revoked", allowed.reason));
        if (call.prior.task && !this.inView(project, call.prior.task)) return call.refuse(notInView());
        const prior = call.prior;
        const outcome = JSON.parse(prior.outcome) as AgentOutcome;
        // A proposal concerns no task. What it answered is the plan request it names, so that is what is read again,
        // whether it was taken or refused: a retry after the run ended or passed to another designation is refused
        // like a proposal made then.
        if (operation === "propose") {
          try {
            this.deps.plans?.requested(this.planCaller(caller, project), project, args);
          } catch (e) {
            if (e instanceof ClaimError) return call.refuse(e);
            throw e;
          }
        }
        if (operation === "organize" && outcome.ok) {
          try {
            this.deps.organization?.again(caller, project, args);
          } catch (e) {
            if (e instanceof ClaimError) return call.refuse(e);
            throw e;
          }
        }
        if (outcome.ok && prior.task) {
          const d = this.delegation(prior.task);
          if (!d || (prior.scope_generation && prior.scope_generation !== d.generation)) return call.refuse(notInView());
          if (operation !== "release") {
            if (prior.scope_version !== d.version) return call.refuse(new ClaimError("stale-revision", "The task delegation changed. Read the task again."));
            if (prior.grant_id) {
              try {
                this.checkDesignation(caller, project, prior.grant_id, operation === "review" ? "review" : "offer");
              } catch (e) {
                if (e instanceof ClaimError) return call.refuse(e);
                throw e;
              }
            }
            if (!this.covers(prior.task, prior.grant_id ?? undefined, caller.integration))
              return call.refuse(
                prior.grant_id
                  ? noDesignation()
                  : new ClaimError("scope-unavailable", "Cannot verify the task scope for this earlier result. Check the task before retrying."),
              );
          }
        }
        return outcome;
      }
      if (call.prior)
        return call.refuse(new ClaimError("request-reused", "This request id was already used for a different request. Make the new request as a new call."));
      const limits = project ? this.settings(project).limits : DEFAULT_CLAIM_LIMITS;
      if (call.recent >= limits.writesPerMinute)
        return call.refuse(new ClaimError("rate", `Too many ${CALLED[operation] ?? "task writes"} from this session in the last minute. Try again shortly.`));
      const settled = fresh?.(at, project);
      if (settled) return call.refuse(settled);
      let outcome: AgentOutcome;
      this.db.exec("SAVEPOINT work_agent_write");
      try {
        outcome = run(at, project);
      } catch (error) {
        this.db.exec("ROLLBACK TO work_agent_write");
        this.db.exec("RELEASE work_agent_write");
        const refusal = executionError(error);
        if (!(refusal instanceof ClaimError)) throw refusal;
        return call.refuse(refusal);
      }
      if (!outcome.ok) {
        this.db.exec("ROLLBACK TO work_agent_write");
        this.db.exec("RELEASE work_agent_write");
        return call.refuse(new ClaimError(outcome.code, outcome.refused));
      }
      this.db.exec("RELEASE work_agent_write");
      call.charge();
      call.remember(outcome);
      return outcome;
    });
  }

  /**
   * The records of one identified call, inside its transaction: its digest, any earlier outcome for its request id,
   * and how to charge it, refuse it and remember its outcome. What it concerned is attached only when in view of
   * `project`, which is null when the caller's current visibility couldn't be established.
   *
   * Proposals are counted on their own (team_plan_calls), under the same number a minute: they never use up the
   * writes a session needs for its tasks, and its task writes never keep a leader from proposing.
   */
  private callRecord(
    caller: Pick<AgentCaller, "principal" | "integration" | "request">,
    operation: string,
    args: Record<string, unknown>,
    project: string | null,
    at: number,
  ) {
    const session = sessionKey(caller.principal);
    const digest = digestOf(operation, args);
    const prior = this.row<{
      digest: string;
      task: string | null;
      outcome: string;
      scope_generation: string | null;
      scope_version: number;
      grant_id: string | null;
    }>(
      "SELECT digest, task, outcome,scope_generation,scope_version,grant_id FROM work_agent_requests WHERE session = ? AND request = ?",
      session,
      caller.request,
    );
    const context = this.contextOfCall(session, project, operation, args);
    const recent = this.writesNow(session, operation, at);
    const charge = () => this.db.prepare(`INSERT INTO ${chargedTo(operation)}(session, at) VALUES (?, ?)`).run(session, at);
    const remember = (outcome: AgentOutcome) => {
      if (prior) return;
      this.db
        .prepare(
          "INSERT INTO work_agent_requests(session, request, operation, digest, task, outcome, at,scope_generation,scope_version,grant_id) VALUES (?, ?, ?, ?, ?, ?, ?,?,?,?)",
        )
        .run(
          session,
          caller.request,
          operation,
          digest,
          context.task,
          JSON.stringify(outcome),
          at,
          context.task ? (this.delegation(context.task)?.generation ?? null) : null,
          context.task ? (this.delegation(context.task)?.version ?? 0) : 0,
          "designation" in context ? (context.designation ?? null) : null,
        );
    };
    const refuse = (e: ClaimError): AgentOutcome => {
      charge();
      this.event(
        { kind: "session", session, integration: caller.integration, trust: caller.principal.trust },
        { action: operation, outcome: "refused", reason: e.code, request: caller.request, ...context },
        at,
      );
      const outcome = refusal(e);
      remember(outcome);
      return outcome;
    };
    return { digest, prior, recent, charge, remember, refuse };
  }

  /** The calls of a session that count towards its limit a minute, now: its plans on their own, or its task writes. */
  private writesNow(session: string, operation: string, at: number): number {
    return this.count(`SELECT count(*) AS n FROM ${chargedTo(operation)} WHERE session = ? AND at > ?`, session, at - RATE_WINDOW_MS);
  }

  /**
   * What a call concerned, when it's in the caller's view: its task, and for a holder's call its claim and the task's
   * revision. Kept with the call's records; a hidden task's id is never attached.
   */
  private contextOfCall(
    session: string,
    project: string | null,
    operation: string,
    args: Record<string, unknown>,
  ): { task: string | null; claim?: string; revision?: number; offer?: string; designation?: string; proposal?: string; review?: string } {
    // An offer is attached only when the caller could know of it: one it made, or one made to it that was let
    // through. A held offer's id is never attached to a call by the session it names.
    const offered = (id: unknown) => {
      const o = this.offers.get(id);
      return o && o.session === session && o.pending_at !== null && this.inView(project, o.task) ? o : undefined;
    };
    if (operation === "claim") {
      if (typeof args.task !== "string" || !this.inView(project, args.task)) return { task: null };
      const offer = offered(args.offer);
      return { task: args.task, revision: this.state.task(args.task)?.revision, ...(offer?.task === args.task && { offer: offer.id }) };
    }
    if (operation === "assign") {
      // The designation is attached only when it is the caller's own, in the project the call was placed in.
      const own =
        project && typeof args.designation === "string"
          ? this.row<{ id: string }>("SELECT id FROM work_designations WHERE id = ? AND session = ? AND project = ?", args.designation, session, project)
          : undefined;
      const designation = own && { designation: own.id };
      if (args.withdraw !== undefined) {
        const o = this.offers.get(args.withdraw);
        if (!o || !own || o.designation !== own.id || !this.inView(project, o.task)) return { task: null, ...designation };
        return { task: o.task, revision: this.state.task(o.task)?.revision, offer: o.id, ...designation };
      }
      if (typeof args.task !== "string" || !this.inView(project, args.task)) return { task: null, ...designation };
      return { task: args.task, revision: this.state.task(args.task)?.revision, ...designation };
    }
    if (operation === "propose") {
      // No task exists yet. The designation is attached only when it is the caller's own, as for an offer.
      const own =
        project && typeof args.designation === "string"
          ? this.row<{ id: string }>("SELECT id FROM work_designations WHERE id = ? AND session = ? AND project = ?", args.designation, session, project)
          : undefined;
      return { task: null, ...(own && { designation: own.id }) };
    }
    if (operation === "review") {
      // A verdict's call concerns the caller's own review; a take's, the proposal it names when its task is in view.
      if (args.review !== undefined) {
        const r = this.reviews.get(args.review);
        if (!r || r.session !== session || !this.inView(project, r.task)) return { task: null };
        return { task: r.task, revision: r.revision, proposal: r.proposal, review: r.id, designation: r.designation };
      }
      const own =
        project && typeof args.designation === "string"
          ? this.row<{ id: string }>("SELECT id FROM work_designations WHERE id = ? AND session = ? AND project = ?", args.designation, session, project)
          : undefined;
      const designation = own && { designation: own.id };
      const p = typeof args.proposal === "string" ? this.row<ProposalRow>("SELECT * FROM work_proposals WHERE id = ?", args.proposal) : undefined;
      if (!p || !this.inView(project, p.task)) return { task: null, ...designation };
      return { task: p.task, revision: p.revision, proposal: p.id, ...designation };
    }
    if (operation === "release" && args.offer !== undefined) {
      const offer = offered(args.offer);
      return offer ? { task: offer.task, revision: this.state.task(offer.task)?.revision, offer: offer.id } : { task: null };
    }
    const c = typeof args.claim === "string" ? this.row<ClaimRow>("SELECT * FROM work_claims WHERE id = ? AND session = ?", args.claim, session) : undefined;
    if (!c || !this.inView(project, c.task)) return { task: null };
    return { task: c.task, claim: c.id, revision: this.state.task(c.task)?.revision };
  }

  /** Whether a task is in the view of a caller placed in `project`. */
  private inView(project: string | null, taskId: string): boolean {
    const task = this.state.task(taskId);
    return !!project && task?.project === project;
  }

  /** A task in the caller's view; any other id gets the same refusal as an unknown one. */
  private visibleTask(caller: AgentCaller, project: string | null, taskId: unknown): TaskRecord {
    if (typeof taskId !== "string" || taskId.length > TASK_LIMITS.id) throw notInView();
    const allowed = this.deps.access.check(caller.principal, caller.integration);
    if (!allowed.ok) throw new ClaimError("access-revoked", allowed.reason);
    if (!this.inView(project, taskId)) throw notInView();
    return this.state.task(taskId) as TaskRecord;
  }

  /** The acquiring predicate's setting check (rule 8): the project isn't Off. */
  private acquiring(task: TaskRecord): ProjectWorkSettings {
    const settings = this.settings(task.project as string);
    if (settings.mode === "off")
      throw new ClaimError("project-off", "Agents can't claim tasks in this project. The owner can change that on the planning board.");
    return settings;
  }

  /** Ready (rule 4): open, every dependency done, and no active claim. */
  private ready(task: TaskRecord) {
    this.requireCoverage(task.id);
    if (task.status !== "open") throw new ClaimError("not-ready", "Only an open task can be claimed.");
    if (task.dependencies.some((d) => this.state.task(d)?.status !== "done")) throw new ClaimError("not-ready", "A dependency of this task isn't done yet.");
    if (this.row("SELECT 1 FROM work_claims WHERE task = ? AND state = 'active'", task.id))
      throw new ClaimError("claimed", "Another session already holds this task.");
  }

  /** `over` tells the claims a read leaves out, since the session's next write ends them. A write has ended them. */
  private sessionRoom(session: string, limits: ClaimLimits, over?: (claim: ClaimRow) => boolean) {
    const held = this.rows<ClaimRow>("SELECT * FROM work_claims WHERE session = ? AND state = 'active'", session).filter((c) => !over?.(c)).length;
    if (held >= limits.claimsPerSession) throw new ClaimError("session-cap", `This session already holds ${held} claims, the most it may.`);
  }

  /** Room for one more report on a claim. Past the project's limit only for what NOTES_AT_CAP names. */
  private noteRoom(claim: ClaimRow, limits: ClaimLimits, says: "note" | "standing" | "proposal") {
    const standing = limits.notesPerClaim + NOTES_AT_CAP.standing;
    const most = { note: limits.notesPerClaim, standing, proposal: standing + NOTES_AT_CAP.proposals };
    if (claim.notes < most[says]) return;
    const left =
      claim.notes >= most.proposal
        ? ""
        : ` It still takes your completion proposal${claim.notes < standing ? ", a blocker, your return from one, and what a wait you reported came to" : ""}.`;
    throw new ClaimError("note-cap", `This claim already has ${claim.notes} notes, the most it may.${left}`);
  }

  private requestRoom(session: string, limits: ClaimLimits) {
    const pending = this.rows<CardRow>("SELECT * FROM work_claim_requests WHERE session = ? AND state = 'pending'", session).length;
    if (pending >= limits.pendingRequestsPerSession)
      throw new ClaimError("request-cap", `This session already has ${pending} claim requests waiting for the owner, the most it may.`);
  }

  /**
   * Whether a claim a session makes by itself in this project waits for the owner as a request, however far the session
   * is trusted. A plan's own offer isn't such a claim: a designated leader's offer is (docs/team-workers.md).
   */
  claimsAsk(project: string): boolean {
    return !this.claimsAtOnce(this.settings(project), "verified");
  }

  /** Whether a claim takes effect at once, or waits for the owner as a request. */
  private claimsAtOnce(settings: ProjectWorkSettings, trust: TrustLevel): boolean {
    return settings.mode === "allow" && meetsTrust(trust, "corroborated");
  }

  /** Whether any revision since the request changed a field the claim depends on: status, dependencies or project. */
  private termsChangedSince(card: CardRow): boolean {
    return this.state
      .history(card.task)
      .filter((h) => h.revision > card.revision)
      .some((h) => termsOf(h.body) !== card.terms);
  }

  /**
   * The holding predicate (rule 8): the caller's access now; the named claim the caller's and its task still in the
   * caller's view (otherwise the same answer as no claim, so nothing about a hidden task is disclosed); the claim
   * active; and its authorization basis still holding. No cap or card check.
   */
  private holding(caller: AgentCaller, project: string | null, claimId: unknown): { claim: ClaimRow; task: TaskRecord; settings: ProjectWorkSettings } {
    const allowed = this.deps.access.check(caller.principal, caller.integration);
    if (!allowed.ok) throw new ClaimError("access-revoked", allowed.reason);
    const claim =
      typeof claimId === "string"
        ? this.row<ClaimRow>("SELECT * FROM work_claims WHERE id = ? AND session = ?", claimId, sessionKey(caller.principal))
        : undefined;
    if (!claim || project !== claim.project) throw noClaim();
    const task = this.state.task(claim.task);
    if (!task || task.project !== claim.project) throw noClaim();
    if (claim.state !== "active")
      throw new ClaimError(
        "claim-ended",
        `That claim has ended (${claim.state.replace("-", " ")}). Claim the task again to continue: a new claim gets a new id.`,
      );
    const settings = this.settings(claim.project);
    if (settings.mode === "off") throw new ClaimError("project-off", "Agents can't work on tasks in this project now.");
    if (claim.basis === "allow-corroborated" && (settings.mode !== "allow" || !meetsTrust(caller.principal.trust, "corroborated")))
      throw new ClaimError("basis", "This claim's authorization no longer holds.");
    return { claim, task, settings };
  }

  /** A background wait as sent: what kind of thing was started, for about how many minutes, and a line on it. */
  private waitInput(raw: unknown, noteChars: number): { kind: WaitKind; minutes: number; note: string } {
    const shape = `waitingOn has a kind (${WAIT_KINDS.join(", ")}), minutes from ${WAIT_LIMITS.minutes.min} to ${WAIT_LIMITS.minutes.max}, and optionally a one-line note.`;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new ClaimError("invalid", shape);
    const { kind, minutes, note, ...rest } = raw as Record<string, unknown>;
    if (Object.keys(rest).length || !WAIT_KINDS.includes(kind as WaitKind)) throw new ClaimError("invalid", shape);
    if (!Number.isSafeInteger(minutes) || (minutes as number) < WAIT_LIMITS.minutes.min || (minutes as number) > WAIT_LIMITS.minutes.max)
      throw new ClaimError("invalid", shape);
    const line = note === undefined || note === null ? "" : agentText(note, Math.min(noteChars, WAIT_LIMITS.noteChars), true);
    if (line === null) throw new ClaimError("invalid", shape);
    return { kind: kind as WaitKind, minutes: minutes as number, note: line };
  }

  /** A proposal as sent: its revision and evidence links, checked here, and its completion report, checked by `report`. */
  private proposalInput(raw: unknown, max: number): { revision: number; evidence: TaskEvidence[]; report: unknown } {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new ClaimError("invalid", "A proposal has the task revision you read and evidence links.");
    const { revision, evidence, report, ...rest } = raw as Record<string, unknown>;
    if (Object.keys(rest).length) throw new ClaimError("invalid", "A proposal has only a revision, evidence and a report.");
    if (!Number.isSafeInteger(revision) || (revision as number) < 1) throw new ClaimError("invalid", "A proposal names the task revision you read.");
    if (!Array.isArray(evidence) || evidence.length === 0 || evidence.length > max)
      throw new ClaimError("invalid", `Completion evidence is a list of 1 to ${max} links.`);
    const one = (v: unknown, field: string, maxChars: number) => {
      const text = agentText(v, maxChars, true);
      if (text === null) throw new ClaimError("invalid", `Each evidence ${field} is one line of at most ${maxChars} characters.`);
      return text;
    };
    return {
      revision: revision as number,
      evidence: evidence.map((e) => {
        if (!e || typeof e !== "object" || Array.isArray(e)) throw new ClaimError("invalid", "Each evidence link has a label and a ref.");
        const { label, ref, ...more } = e as Record<string, unknown>;
        if (Object.keys(more).length) throw new ClaimError("invalid", "Each evidence link has only a label and a ref.");
        return { label: one(label, "label", TASK_LIMITS.evidenceLabel), ref: one(ref, "ref", TASK_LIMITS.evidenceRef) };
      }),
      report: report ?? null,
    };
  }

  /**
   * Creates a claim: the one place, on both paths (an Allow claim, and the owner's approval of a request). So it is
   * the one place the reservation is checked (docs/working-state-teams.md §4), in the transaction that counted the
   * caps: while a task's offer is pending, a claim on it is created only for that offer's session. `offer` is the
   * offer the claim accepts, if its call or request named one; the caller then records what the claim ends
   * (WorkOffers.claimed).
   */
  private insertClaim(
    task: TaskRecord,
    principal: AgentSessionPrincipal,
    integration: string,
    basis: ClaimBasis,
    card: string | null,
    at: number,
    offer: string | null = null,
  ): string {
    const session = sessionKey(principal);
    const reservedFor = this.offers.reservedFor(task.id) ?? this.team.reservedFor(task.id);
    if (reservedFor !== null && reservedFor !== session) throw reserved();
    const id = randomUUID();
    this.db
      .prepare(
        `INSERT INTO work_claims(id, task, project, session, integration, principal, trust, basis, card, state, progress, acquired_at, renewed_at, offer)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', 'in_progress', ?, ?, ?)`,
      )
      .run(id, task.id, task.project as string, session, integration, JSON.stringify(principal), principal.trust, basis, card, at, at, offer);
    this.team.worksIn(id, [principal.workspace], offer);
    return id;
  }

  /** Ends an active claim, and marks its pending proposal stale (rule 10). Storage refuses any later change to it. */
  private endClaim(
    claim: ClaimRow,
    state: Exclude<ClaimState, "active">,
    reason: string,
    actor: Actor,
    at: number,
    extra: { decision?: string | null; releaseReason?: string | null; request?: string | null; revision?: number | null } = {},
  ) {
    this.db
      .prepare("UPDATE work_claims SET state = ?, reason = ?, release_reason = ?, ended_at = ?, decision = ? WHERE id = ? AND state = 'active'")
      .run(state, reason, extra.releaseReason ?? null, at, extra.decision ?? null, claim.id);
    this.event(
      actor,
      {
        action: "claim-end",
        outcome: state,
        reason,
        request: extra.request,
        task: claim.task,
        revision: extra.revision ?? this.state.task(claim.task)?.revision ?? null,
        claim: claim.id,
        decision: extra.decision,
      },
      at,
    );
    for (const p of this.rows<ProposalRow>("SELECT * FROM work_proposals WHERE claim = ? AND state = 'pending'", claim.id))
      this.closeProposal(p, "stale", `claim-${state}`, actor, at, extra.decision ?? null);
  }

  private closeCard(card: CardRow, state: string, reason: string, actor: Actor, at: number, decision: string | null = null, claim: string | null = null) {
    this.db
      .prepare("UPDATE work_claim_requests SET state = ?, reason = ?, claim = ?, decided_at = ? WHERE id = ? AND state = 'pending'")
      .run(state, reason, claim, at, card.id);
    this.event(
      actor,
      { action: "claim-request-close", outcome: state, reason, task: card.task, revision: card.revision, card: card.id, claim, decision, offer: card.offer },
      at,
    );
  }

  private closeProposal(
    p: ProposalRow,
    state: string,
    reason: string,
    actor: Actor,
    at: number,
    decision: string | null = null,
    acceptedRevision: number | null = null,
  ) {
    // Its active reviews end first, as stale, by the same actor: a review is of a proposal that waits. Storage ends
    // any still active in the statement below.
    this.reviews.endWhere("proposal = ?", [p.id], "stale", `proposal-${state}`, actor, at, decision);
    this.db
      .prepare("UPDATE work_proposals SET state = ?, reason = ?, decided_at = ?, accepted_revision = ? WHERE id = ? AND state = 'pending'")
      .run(state, reason, at, acceptedRevision, p.id);
    this.event(actor, { action: "proposal-close", outcome: state, reason, task: p.task, revision: p.revision, claim: p.claim, proposal: p.id, decision }, at);
  }

  /** Ends a live designation. Storage refuses any later change to it: the owner designates again, which is a new id. */
  private endDesignation(d: DesignationRow, reason: DesignationEndReason, actor: Actor, at: number, decision: string | null = null) {
    // The open offers made under it end first, with the same actor and decision: storage ends any still open in the
    // statement below. Claims that came from its offers stay: a claim stands on its own authorization.
    this.offers.endWhere("designation = ?", [d.id], "designation-ended", actor, at, decision);
    // So do the reviews taken under it and not yet decided. A verdict it gave while designated stays as given.
    this.reviews.endWhere("designation = ?", [d.id], "ended", "designation-ended", actor, at, decision);
    this.db
      .prepare("UPDATE work_designations SET state = 'ended', reason = ?, ended_at = ?, decision = ? WHERE id = ? AND state = 'live'")
      .run(reason, at, decision, d.id);
    this.event(actor, { action: "designation-end", outcome: "ended", reason, designation: d.id, decision }, at);
  }

  /**
   * The caller's own live designations in the project it is placed in now, for list_tasks: nothing of any other
   * session's, and none while it is placed elsewhere. Each action says whether this call could use it, by the
   * predicate a designated write applies. The sighting is recorded for the owner, to the minute: the first one, any
   * at a trust other than the one recorded, and otherwise one a minute or more after the recorded one. The board is
   * told exactly when one is recorded, so the time it shows is never more than a minute behind however often the
   * session lists its tasks, and it isn't reloaded for every call. One that can't be used from the caller's folder,
   * because it is part of Team and the folder's project can't be told, isn't shown and records nothing.
   */
  private ownDesignations(caller: AgentCaller, project: string, mode: AgentWriteMode, at: number): AgentDesignation[] {
    const trust = caller.principal.trust;
    const mine = this.rows<DesignationRow>(
      "SELECT * FROM work_designations WHERE project = ? AND session = ? AND state = 'live' ORDER BY created_at, id",
      project,
      sessionKey(caller.principal),
    ).filter((d) => this.usableFrom(d, caller.principal.workspace));
    for (const d of mine) {
      // The board says whether the session can act from the trust recorded here, so a changed trust is recorded at once.
      if (d.seen_at !== null && d.seen_trust === trust && at - d.seen_at < SEEN_RECORDED_AFTER_MS) continue;
      this.db.prepare("UPDATE work_designations SET seen_at = ?, seen_trust = ? WHERE id = ? AND state = 'live'").run(at, trust, d.id);
      this.changed = true;
    }
    const scoped = this.row(
      "SELECT 1 FROM work_task_scopes s JOIN work_tasks t ON t.id=s.task WHERE s.scope<>'' AND json_extract(t.body,'$.project')=?",
      project,
    );
    const visible = scoped || mine.some((d) => d.scope) ? this.state.tasks().filter((t) => t.project === project) : [];
    return mine
      .filter(
        (d) =>
          !d.scope ||
          (caller.integration === d.integration && this.placement(caller.principal.workspace) === project && this.identity(project) === d.scope_identity),
      )
      .map((d) => {
        const actions = this.granted(d);
        // A designation that can offer now shows its own open offers, held or pending, each with the session it named.
        const offers =
          actions && mode !== "off" && actionRefusal(actions, "offer", trust) === null
            ? this.offers.madeUnder(d.id).map((o) => ({ id: o.id, task: o.task, to: o.session, state: o.state, ...this.offers.timesOf(o) }))
            : [];
        // One that can review now shows the reviews it has taken and not yet decided.
        const reviews =
          actions && mode !== "off" && actionRefusal(actions, "review", trust) === null
            ? this.reviews
                .activeUnder(d.id)
                // A review is its session's under the integration that took it: under another it isn't listed as its own.
                .filter((r) => r.integration === caller.integration)
                .map((r) => ({ id: r.id, proposal: r.proposal, task: r.task, lapsesAt: iso(r.lapses_at) }))
            : [];
        return {
          id: d.id,
          role: d.role,
          label: d.label,
          actions: actions
            ? actions.map((action) => {
                const refused = mode === "off" ? projectOff() : actionRefusal(actions, action, trust);
                return refused ? { action, usable: false, needs: refused.message } : { action, usable: true };
              })
            : writtenActions(d).map((action) => ({ action, usable: false, needs: UNREADABLE_GRANT })),
          ...((scoped || d.scope) && { applicableTasks: visible.filter((t) => this.covers(t.id, d.id, caller.integration)).map((t) => t.id) }),
          ...(offers.length > 0 && { offers }),
          ...(reviews.length > 0 && { reviews }),
        };
      });
  }

  /** Every live designation, and each project's most recently ended few, so the owner sees what happened. */
  private roleScopes(): RoleScopes {
    const identities = new Map<string, string | null>();
    const matches = (p: string, i: string | null) => {
      if (!identities.has(p)) identities.set(p, this.identity(p) ?? null);
      return !!i && identities.get(p) === i;
    };
    return {
      ended: this.rows<DesignationRow & { cause: string | null }>(
        "SELECT * FROM (SELECT d.*,e.cause,row_number() OVER(PARTITION BY d.scope ORDER BY ended_at DESC,d.id) n FROM work_designations d LEFT JOIN work_scope_endings e ON d.id=e.designation WHERE scope<>'' AND state='ended') WHERE n<=? ORDER BY ended_at DESC",
        ENDED_SHOWN,
      ).map((d) => ({ ...this.designationView(d), scope: d.scope, cause: d.cause ?? d.reason })),
      grants: this.rows<DesignationRow>("SELECT * FROM work_designations WHERE scope<>'' AND state='live' ORDER BY created_at,id").map((d) => ({
        ...this.designationView(d),
        scope: d.scope,
        verified: matches(d.project, d.scope_identity),
      })),
      tasks: this.rows<{ task: string; scope: string; version: number; identity: string; suspended: number; project: string }>(
        "SELECT s.*,json_extract(t.body,'$.project') project FROM work_task_scopes s JOIN work_tasks t ON t.id=s.task WHERE scope<>''",
      ).map((d) => ({ task: d.task, scope: d.scope, version: d.version, suspended: !!d.suspended, verified: !d.suspended && matches(d.project, d.identity) })),
    };
  }
  private boardDesignations(): DesignationView[] {
    const live = this.rows<DesignationRow>("SELECT * FROM work_designations WHERE scope='' AND state = 'live' ORDER BY project, created_at, id");
    const ended = this.rows<DesignationRow>(
      `SELECT * FROM (
         SELECT *, row_number() OVER (PARTITION BY project ORDER BY ended_at DESC, created_at DESC, id) AS n FROM work_designations WHERE state = 'ended' AND scope=''
       ) WHERE n <= ? ORDER BY project, n`,
      ENDED_SHOWN,
    );
    return [...live, ...ended].map((d) => this.designationView(d));
  }

  private designationView(d: DesignationRow): DesignationView {
    const actions = this.granted(d);
    // Whether the session could use each action at the trust last seen: unknown until it is seen, never once ended,
    // and never for a designation this engine can't read as a grant.
    const usable = (action: string) =>
      d.state !== "live" || !actions ? false : d.seen_trust === null ? null : actionRefusal(actions, action, d.seen_trust as TrustLevel) === null;
    return {
      id: d.id,
      project: d.project,
      session: d.session,
      role: d.role,
      label: d.label,
      actions: (actions ?? writtenActions(d)).map((action) => ({ action, requires: actions ? actionTrust(action) : null, usable: usable(action) })),
      state: d.state,
      reason: d.reason,
      createdAt: d.created_at,
      endedAt: d.ended_at,
      lastSeenAt: d.seen_at,
      lastTrust: d.seen_trust,
    };
  }

  /**
   * An owner edit, in its own transaction (rule 9): a direct done completes the active claim; otherwise cancellation,
   * a project move or a dependency added that isn't done supersedes it; any other change leaves the claim but makes
   * its pending proposal stale, because it was made against a different revision.
   */
  private ownerEdited(before: TaskRecord, after: TaskRecord, at: number) {
    // The task's open offers ended in the statement that wrote the new revision, as the owner's act (migration 24,
    // work_offers_task_edited): an offer is valid for one revision, whatever the edit changed.
    // What was already due happened first, by this module's clock; the owner's edit then meets what is left.
    this.settleDue(this.clock());
    this.claimAfterEdit(before, after, at);
    if (after.status === "done" && before.status !== "done") {
      // However it became done. The run records it first, and may end with it: then nobody is told, and nothing is offered.
      this.deps.teamWork?.completed?.(after.id, before.revision, at);
      this.team.finished(after.id, after.revision, at);
      if (this.team.active()) this.soon("completions");
    }
    this.team.advance(this.clock());
    this.readSoon();
  }

  private claimAfterEdit(before: TaskRecord, after: TaskRecord, at: number) {
    const claim = this.row<ClaimRow>("SELECT * FROM work_claims WHERE task = ? AND state = 'active'", after.id);
    if (!claim) return;
    const unmetAdded = after.dependencies.filter((d) => !before.dependencies.includes(d)).some((d) => this.state.task(d)?.status !== "done");
    const owner: Actor = { kind: "owner" };
    if (after.status === "done") this.endClaim(claim, "completed", "owner-done", owner, at, { revision: after.revision });
    else if (after.status === "cancelled") this.endClaim(claim, "superseded", "cancelled", owner, at, { revision: after.revision });
    else if (after.project !== before.project) this.endClaim(claim, "superseded", "project-moved", owner, at, { revision: after.revision });
    else if (unmetAdded) this.endClaim(claim, "superseded", "dependency-added", owner, at, { revision: after.revision });
    else
      for (const p of this.rows<ProposalRow>("SELECT * FROM work_proposals WHERE claim = ? AND state = 'pending'", claim.id))
        this.closeProposal(p, "stale", "task-edited", owner, at);
  }

  private actorOf(caller: AgentCaller): Actor {
    return { kind: "session", session: sessionKey(caller.principal), integration: caller.integration, trust: caller.principal.trust };
  }

  /** A decision's history event and audit entry, written in the caller's transaction. Agent text is never copied in. */
  private event(actor: Actor, e: WorkEvent, at: number) {
    this.db
      .prepare(
        `INSERT INTO work_events(at, action, outcome, reason, actor, request, task, revision, claim, card, proposal, decision, designation, offer, review)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        at,
        e.action,
        e.outcome,
        e.reason ?? null,
        JSON.stringify(actor),
        e.request ?? null,
        e.task ?? null,
        e.revision ?? null,
        e.claim ?? null,
        e.card ?? null,
        e.proposal ?? null,
        e.decision ?? null,
        e.designation ?? null,
        e.offer ?? null,
        e.review ?? null,
      );
    if (e.outcome !== "refused" && e.outcome !== "not-applied") this.changed = true;
    const colon = actor.kind === "session" ? actor.session.indexOf(":") : -1;
    const principal: Principal =
      actor.kind === "owner"
        ? { kind: "user" }
        : actor.kind === "engine"
          ? { kind: "system", component: actor.component }
          : {
              kind: "agent-session",
              agent: actor.session.slice(0, colon),
              sessionId: actor.session.slice(colon + 1),
              workspace: null,
              evidence: [],
              trust: actor.trust as AgentSessionPrincipal["trust"],
            };
    // The audit entry's subject is the task, or, for a decision about a designation alone, the designation.
    this.audit.record(principal, `work-${e.action}`, e.task ?? e.designation ?? null, e.outcome, e.reason ?? null, at);
  }

  private claimView(c: ClaimRow, settings: ProjectWorkSettings): ClaimView {
    return {
      id: c.id,
      task: c.task,
      holder: c.session,
      trust: c.trust,
      basis: c.basis,
      state: c.state,
      progress: c.progress,
      blocker: c.blocker,
      blockedOn: c.blocked_on,
      offer: c.offer,
      acquiredAt: c.acquired_at,
      lapsesAt: c.renewed_at + settings.limits.lapseAfterMs,
    };
  }

  private cardView(r: CardRow): ClaimRequestView {
    return {
      id: r.id,
      task: r.task,
      session: r.session,
      trust: r.trust,
      revision: r.revision,
      createdAt: r.created_at,
      expiresAt: r.expires_at,
      offer: r.offer,
    };
  }

  /** The newest notes of each claim shown on this board, each with the report sent with it. */
  private boardNotes(claims: string[]): Map<string, NoteView[]> {
    const notes = new Map<string, NoteView[]>();
    if (!claims.length) return notes;
    const rows = this.rows<Omit<NoteView, "report"> & { claim: string; report: string | null }>(
      `WITH ranked AS (
         SELECT claim, seq, row_number() OVER (PARTITION BY claim ORDER BY seq DESC) AS n
         FROM work_claim_notes WHERE claim IN (SELECT value FROM json_each(?))
       ) SELECT claim, seq, at, text, progress, blocked_on AS blockedOn, report
         FROM ranked JOIN work_claim_notes USING (claim, seq) WHERE n <= ? ORDER BY claim, n`,
      JSON.stringify(claims),
      NOTES_SHOWN,
    );
    for (const { claim, ...note } of rows) {
      const group = notes.get(claim) ?? [];
      group.push({ ...note, report: storedProgressReport(note.report) });
      notes.set(claim, group);
    }
    return notes;
  }

  /** A claim's pending proposal, with the completion report sent with it. */
  private pendingProposal(p: ProposalRow, settings: ProjectWorkSettings): ProposalView {
    const openTurn = this.team.openTurn(p);
    const confirmationNeeds = this.reviews.confirmationNeeds(p, settings) ?? (openTurn && "changes-unread");
    const runFound = this.team.runFound(p.task);
    const shown = this.team.shown(p, "board");
    return {
      id: p.id,
      claim: p.claim,
      revision: p.revision,
      at: p.at,
      evidence: JSON.parse(p.evidence),
      report: storedCompletionReport(p.report),
      reviews: this.reviews.of(p.id).map((r) => this.reviews.view(r, settings)),
      confirmationNeeds,
      ...(confirmationNeeds === "changes-unread" && openTurn && { openTurn }),
      ...(this.team.onTeamPage(p.task) && { onTeamPage: true }),
      ...(runFound && { runFound }),
      ...(shown && { shown }),
    };
  }

  /** The project's run that hasn't ended, when one of these designations leads it and agents and Team are on there, or null. */
  private runLedBy(grants: DesignationRow[], project: string, settings: ProjectWorkSettings): { id: string; leader: string } | null {
    if (settings.mode === "off" || settings.team === "off") return null;
    const runs = this.rows<{ id: string; leader: string }>(
      "SELECT id,leader FROM team_runs WHERE project=? AND state<>'ended' AND leader IS NOT NULL",
      project,
    ).filter((run) => grants.some((d) => d.id === run.leader));
    return runs.length === 1 ? runs[0] : null;
  }

  /**
   * The leader's view (docs/adr/0007-team-coordination-loop.md, "The leader's view"): for this call, which of the
   * project's tasks the caller oversees, as a test of a task's id, or null when the caller oversees nothing. `run` is
   * the run one of the caller's own designations leads (`runLedBy`).
   *
   * The caller oversees a task when all of these hold, each read now: agents and Team are on in the project; the
   * project has a run that hasn't ended; the designation that run records as its leader is live, is this caller's
   * own, and grants "oversee" at this call's trust, by the predicate every designated write applies; the task is one
   * of that run's tasks at the revision the owner approved (approvedRunTaskOf); and the designation covers the task's scope.
   * A leader for the whole project and a leader for one workstream are told apart by that last check, as an offer is.
   */
  private overseer(caller: AgentCaller, project: string, run: { id: string; leader: string }): ((task: string) => boolean) | null {
    try {
      this.readDesignation(caller, project, run.leader, "oversee");
    } catch (error) {
      if (error instanceof ClaimError) return null;
      throw error;
    }
    return (task) => approvedRunTaskOf(this.db, task)?.run.id === run.id && this.covers(task, run.leader, caller.integration);
  }

  /** Whether a designated call of this caller's would be let through by its designation now. A plain read. */
  private usable(caller: AgentCaller, project: string, designation: string, action: string): boolean {
    try {
      this.readDesignation(caller, project, designation, action);
      return true;
    } catch (error) {
      if (error instanceof ClaimError) return false;
      throw error;
    }
  }

  /**
   * Whether messaging would let the caller write to a session of its own project now, or ask the owner first: its own
   * contact rules at the trust send_message needs, without the recipient's listing, which only a call that sends reads.
   * A plain read.
   */
  private mayMessage(caller: AgentCaller, to: string): boolean {
    const session = { agent: to.slice(0, to.indexOf(":")), sessionId: to.slice(to.indexOf(":") + 1) };
    const recipient = { ok: true as const, session: { ...session, title: null, workspace: caller.principal.workspace } };
    return (this.deps.contact?.check({ from: caller.principal, to: session, requiredTrust: "routing", recipient }) ?? "deny") !== "deny";
  }

  /**
   * The confirmed proposal that completed one of a run's tasks, for the run's leader, or null. It is shown another
   * session's report and evidence only when all of these hold, by the checks the owner's own completion history
   * uses (`doneSince`) and three of this view's own:
   *
   * - the task is Done, and has been at every revision since that confirmation, with none missing: a task reopened
   *   and then completed by hand has no completion to show;
   * - the proposal was made on a claim in the run's own project, and the task has been in that project at every one
   *   of those revisions: a completion made while the task was in another project stays there, wherever the task
   *   is now;
   * - it was confirmed while the task was one of this run's tasks: its event comes after the task joined the run in
   *   the ledger's order of events. No time is compared: two can be equal, and a clock can be set back.
   */
  private completedInRun(run: string, task: TaskRecord): ConfirmedRow | null {
    if (task.status !== "done" || task.project === null) return null;
    const last = this.lastConfirmed(task.id);
    if (!last || last.claim_project !== task.project) return null;
    const inRun = this.row(
      `SELECT 1 FROM team_run_tasks rt JOIN team_runs r ON r.id = rt.run
         JOIN work_events e ON e.task = rt.task AND e.seq > rt.joined_after
        WHERE rt.task = ? AND rt.run = ? AND r.project = ? AND e.proposal = ? AND e.action = 'proposal-close' AND e.outcome = 'confirmed'`,
      task.id,
      run,
      task.project,
      last.id,
    );
    if (!inRun) return null;
    return doneSince(task, last, this.state.history(task.id), task.project) ? last : null;
  }

  /**
   * One of a run's tasks as its leader sees it. With no live claim it says which run the task is in, whom an open
   * task is kept for (a leader that took the run over didn't name them) and, for a task completed in the run, the
   * completion that was confirmed. With one: the holder, its progress and what it waits
   * on, the holder's own words under `agentReported`, and the holder's most recent turn. The words are bounded: a blocker and a report by
   * the limits they were stored under, a note by OVERSEE_LIMITS.
   *
   * `hideHolder`: the caller holds a designation that lets it review this task. It isn't told who holds the task, as
   * a reviewer isn't today, and from the moment it could review rather than from the proposal: a name learned before
   * the proposal would still be known after it.
   */
  private overseenTask(run: string, task: TaskRecord, claim: ClaimRow | undefined, hideHolder: boolean, inView: Set<string>): OverseenTask {
    // Each text is bounded here as well as where it was written: this is the one place another session's words are
    // handed to an agent that may act on them, and a ledger can hold rows written under other limits.
    const stored = (json: string | null) => (json !== null && Buffer.byteLength(json, "utf8") <= REPORT_LIMITS.bytes ? json : null);
    const completion = (p: ProposalRow, state: "pending" | "confirmed") => ({
      proposal: p.id,
      revision: p.revision,
      state,
      evidence: (JSON.parse(p.evidence) as TaskEvidence[]).slice(0, TASK_LIMITS.evidence),
      report: storedCompletionReport(stored(p.report)),
    });
    if (!claim) {
      // Nobody holds it. A task completed in the run is still one of its tasks: the leader keeps the completion
      // report of the proposal that completed it.
      const confirmed = this.completedInRun(run, task);
      const kept = task.status === "open" && !hideHolder ? this.team.reservedFor(task.id) : null;
      return { run, ...(kept && { reservedFor: kept }), ...(confirmed && { agentReported: { completion: completion(confirmed, "confirmed") } }) };
    }
    // The latest note and the latest structured report, each by itself: a plain note after a report doesn't hide the
    // report, and a report sent without a note doesn't hide the note before it.
    const note = this.row<{ at: number; text: string }>(
      "SELECT at, text FROM work_claim_notes WHERE claim = ? AND text IS NOT NULL ORDER BY seq DESC LIMIT 1",
      claim.id,
    );
    const reportRow = this.row<{ at: number; report: string }>(
      "SELECT at, report FROM work_claim_notes WHERE claim = ? AND report IS NOT NULL ORDER BY seq DESC LIMIT 1",
      claim.id,
    );
    const report = reportRow ? storedProgressReport(stored(reportRow.report)) : null;
    const text = note ? cutTo(note.text, OVERSEE_LIMITS.noteChars) : null;
    const blocker = claim.blocker === null ? null : cutTo(claim.blocker, TASK_LIMITS.blocker);
    const proposal = this.row<ProposalRow>("SELECT * FROM work_proposals WHERE claim = ? AND state = 'pending'", claim.id);
    const reported: NonNullable<OverseenTask["agentReported"]> = {
      ...(blocker && { blocker: blocker.text }),
      ...(blocker?.cut && { blockerTruncated: true as const }),
      ...(note && text && { latestNote: { at: iso(note.at), text: text.text, ...(text.cut && { truncated: true as const }) } }),
      ...(reportRow && report && { latestReport: { at: iso(reportRow.at), report } }),
      ...(proposal && { completion: completion(proposal, "pending") }),
    };
    const turn = lastTurn(this.db, claim.session);
    // While that turn still runs, the one before it that ended: how it ended isn't lost behind the running one.
    const before = turn && turn.ended === null ? lastEndedTurn(this.db, claim.session) : null;
    return {
      run,
      ...(!hideHolder && { holder: claim.session }),
      progress: claim.progress,
      ...(claim.blocked_on !== null && (inView.has(claim.blocked_on) ? { blockedOn: claim.blocked_on } : { blockedOnTaskOutsideView: true as const })),
      ...(Object.keys(reported).length > 0 && { agentReported: reported }),
      ...(turn && { lastTurn: { startedAt: iso(turn.startedAt), endedAt: turn.endedAt === null ? null : iso(turn.endedAt), ended: turn.ended } }),
      ...(before?.ended &&
        before.endedAt !== null && { lastEndedTurn: { startedAt: iso(before.startedAt), endedAt: iso(before.endedAt), ended: before.ended } }),
    };
  }

  /** Whether the claim's pending proposal waits for a review: by the verdict everything else goes by, none has asked for changes. */
  private proposalWaits(claim: string, task: TaskRecord): boolean {
    const p = this.row<{ id: string }>("SELECT id FROM work_proposals WHERE claim = ? AND state = 'pending' AND revision = ?", claim, task.revision);
    return !!p && !!task.project && this.reviews.deciding({ id: p.id, task: task.id }, this.settings(task.project))?.state !== "changes-requested";
  }

  /**
   * The wait the caller itself reported on its claim, for list_tasks: its own words back, and whether it is due, by the
   * rule that decides whether it is asked (dueBy). With what development coordination found of the checks it waits on,
   * where that is known: its own branch's, and evidence only. Where it isn't, with the reason, so that a holder asked at
   * its time can tell checks that still run from checks nobody reads. Both come from the one read of what is on record
   * that decides whether it is asked: no service is asked for it, and nothing is sent because of it.
   */
  private ownWait(claim: string): { waitingOn?: OwnWait } {
    const wait = openWait(this.db, claim);
    if (!wait) return {};
    const { seen, unknown } = lookedAt(this.db, this.deps.teamWork?.checks?.(), wait);
    const checks = seen && { ...seen, at: iso(seen.at) };
    const follows = wait.on && { branch: wait.on.branch, commit: wait.on.head };
    const due = dueBy(wait, this.clock(), seen) !== null;
    const told = { ...(follows && { follows }), ...(checks && { checks }), ...(unknown && { checksUnknown: unknown }) };
    return { waitingOn: { kind: wait.kind, note: wait.note, until: iso(wait.until), due, ...told } };
  }

  /** The caller's own pending proposal on its claim, for list_tasks, with the verdicts given on it: what was said, not by whom. */
  private ownProposal(claim: string): { proposal?: OwnProposal } {
    const p = this.row<ProposalRow>("SELECT * FROM work_proposals WHERE claim = ? AND state = 'pending'", claim);
    if (!p) return {};
    const verdicts = this.reviews.verdicts(p.id).flatMap((v) => {
      const review = storedReview(v.review);
      return review ? [{ ...review, at: iso(v.verdict_at as number), ...rulingOn(this.db, v.task, v.id) }] : [];
    });
    // A holder can see that work is in progress without learning the reviewer's identity or review id.
    return { proposal: { id: p.id, revision: p.revision, ...(this.reviews.activeOn(p.id) && { underReview: true as const }), verdicts } };
  }

  /**
   * For the session that holds a team run's task (`claim`) or is offered it (null): what reviews found on earlier
   * proposals of it, so a session that corrects its own work, or takes the task over from another, starts from what
   * was found. Its pending proposal's own verdicts are in `claim.proposal`, and aren't repeated here.
   */
  private earlierReviews(
    task: string,
    project: string,
    claim: string | null,
    me: { session: string; integration: string },
  ): { earlierReviews?: ReviewHistory } {
    if (this.team.named(task) === null) return {};
    const pending =
      claim === null ? null : (this.row<{ id: string }>("SELECT id FROM work_proposals WHERE claim = ? AND state = 'pending'", claim)?.id ?? null);
    const history = reviewHistory(this.db, task, project, pending, me);
    const rounds = history?.rounds.filter((r) => !r.onCurrent) ?? [];
    return history && rounds.length ? { earlierReviews: { rounds, earlier: history.earlier } } : {};
  }

  /** For the session a run's leader handed a task to, while it holds it or is offered it: what the session before it left. */
  private handedTo(task: string, session: string): { handoff?: HandoffReading } {
    if (this.team.reservedFor(task) !== session) return {};
    const handoff = handedOver(this.db, task, session);
    return handoff ? { handoff } : {};
  }

  /** What list_tasks shows a caller that can review now of a task another session holds: nothing unless it could review it. */
  private reviewableBy(me: { session: string; integration: string }, project: string, task: TaskRecord, claim: ClaimRow): Pick<AgentTask, "review"> {
    const found = this.reviews.reviewable(me, project, task, claim);
    if (!found) return {};
    const p = found.proposal;
    const its = (r: ReviewRow) => r.session === me.session && r.integration === me.integration;
    const given = this.reviews.verdicts(p.id).filter(its);
    // Of a run's task whose reviewer the owner named since, only what was said after that counts: another is due.
    const last = this.reviews.standing(p.id).filter(its).at(-1);
    const mine = last && storedReview(last.review);
    // In a team run only: a reviewer of any other task is shown what it always was.
    const history = this.team.named(task.id) === null ? null : reviewHistory(this.db, task.id, project, p.id, me);
    return {
      review: {
        proposal: { id: p.id, revision: p.revision, evidence: JSON.parse(p.evidence) as TaskEvidence[], report: storedCompletionReport(p.report) },
        ...(found.mine && { mine: { id: found.mine.id, lapsesAt: iso(found.mine.lapses_at) } }),
        ...(found.underReview && { underReview: true as const }),
        ...(mine && mine.verdict === last?.state && { myVerdict: mine.verdict }),
        ...(!last && given.length && { dueAgain: true as const }),
        ...(history && { history }),
      },
    };
  }

  /** Evidence from confirmed proposals on this task, with who reported it (rule 14), and that the Team rule confirmed it where it did. */
  /**
   * Who reported each entry of the task's current evidence, when an agent's confirmed proposal recorded it: the entry
   * must have been present continuously since the very revision that confirmation wrote. An entry the owner added, or
   * one removed and added again since, is not attributed. A revision missing from history leaves it unattributed.
   */
  private reportedEvidence(task: TaskRecord, readHistory = () => this.state.history(task.id)): ReportedEvidence[] {
    if (!task.evidence.length) return [];
    const confirmed = this.rows<ProposalRow & { session: string; accepted_revision: number }>(
      "SELECT p.*, c.session FROM work_proposals p JOIN work_claims c ON c.id = p.claim WHERE p.task = ? AND p.state = 'confirmed' AND p.accepted_revision IS NOT NULL",
      task.id,
    );
    if (!confirmed.length) return [];
    const key = (e: TaskEvidence) => `${e.label}\n${e.ref}`;
    const byRevision = new Map(readHistory().map((h) => [h.revision, h.body.evidence.map(key)]));
    byRevision.set(task.revision, task.evidence.map(key));
    return task.evidence.flatMap((e) => {
      let added = task.revision;
      while (byRevision.get(added - 1)?.includes(key(e))) added--;
      const p = confirmed.find((c) => c.accepted_revision === added && (JSON.parse(c.evidence) as TaskEvidence[]).some((x) => key(x) === key(e)));
      return p
        ? [
            {
              ...e,
              reportedBy: p.session,
              claim: p.claim,
              proposal: p.id,
              confirmedAt: p.decided_at ?? 0,
              ...(this.decidedByRule(p) && { confirmedBy: "team-rule" as const }),
            },
          ]
        : [];
    });
  }

  private row<T>(sql: string, ...args: Array<string | number | null>): T | undefined {
    return this.db.prepare(sql).get(...args) as T | undefined;
  }

  private rows<T>(sql: string, ...args: Array<string | number | null>): T[] {
    return this.db.prepare(sql).all(...args) as unknown as T[];
  }

  private count(sql: string, ...args: Array<string | number>): number {
    return Number((this.db.prepare(sql).get(...args) as { n: number }).n);
  }
}
