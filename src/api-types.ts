// Public session and request types for clients of the local API.
import type { GroupingProblem } from "./browser-grouping.ts";
export type { BackgroundEvent } from "./agents/types.ts";

export type LiveState = "running" | "waiting" | "idle" | "closed";

export interface EnrollmentView {
  projects: string[];
  withdrawn: Array<{ id: string; label: string | null; withdrawnAt: number }>;
  active: { id: string; root: string; available: boolean } | null;
}

export type ClaudeTaskView =
  | { available: false }
  | {
      available: true;
      billingBlocked?: boolean;
      launchProfile: string;
      taskMs: number;
      profile: string | null;
      epoch: string | null;
      collection: { id: string; name: string; audience: string; includeNew: boolean; classified: string[] } | null;
      active: { unit: string; enrollment: string } | null;
      /** Whether this engine's launch profile offers the unverified observation tool. */
      observations: boolean;
    };

/** A bounded desktop-only read. Shared rows deliberately omit owner actions and private history. */
export type MemoryScope = "records" | "shared" | "observations";
/** Desktop owner only. Never pass this combined view to a session. */
export interface ProjectMemoryGraph {
  scope: "graph";
  records: KnowledgePage;
  observations: CandidatePage;
  shared: { rows: (SessionRecord & { item?: string })[]; next: string | null };
}
export interface MemoryQuery {
  enrollment: string;
  scope: MemoryScope;
  before?: string;
  selected?: string;
  older?: string;
}
export type MemorySnapshot =
  | { scope: "shared"; rows: SessionRecord[]; next: string | null }
  | ({ scope: "records"; selected?: string; history: KnowledgePage; hasEarlierShare: boolean; citations: CandidatePage } & KnowledgePage)
  | ({ scope: "observations"; selected?: string; history: KnowledgePage; hasEarlierShare: boolean } & CandidatePage);

export interface KnowledgePage {
  rows: KnowledgeRevision[];
  next: string | null;
}

export interface ProjectEvidence {
  version: 1;
  kind: "project-evidence";
  provenance: "owner-submission";
  source: string;
  revision: string;
  digest: string;
  observedAt: number;
  quote: string;
}

export interface EvidencePage {
  rows: ProjectEvidence[];
  next: string | null;
}

/** An agent's unverified observation. It stores references only; the excerpt is read from the cited revision. */
export interface KnowledgeCandidate {
  id: string;
  kind: "observation";
  status: "candidate" | "dismissed";
  /** The opaque task unit that proposed it. */
  author: string;
  item: string;
  revision: string;
  /** Null once the owner deleted the cited text. */
  digest: string | null;
  start: number;
  end: number;
  proposedAt: number;
  /** Null once the cited text was deleted or no longer matches the digest. */
  excerpt: string | null;
  /** The cited revision is still the item's latest revision. */
  current: boolean;
}

export interface CandidatePage {
  rows: KnowledgeCandidate[];
  next: string | null;
}

/** The immutable version of a source submitted explicitly by the workbench owner. */
export interface KnowledgeRevision {
  sharedWithSessions: boolean;
  sharedCollection: string | null;
  id: string;
  item: string;
  predecessor: string | null;
  digest: string;
  body: string;
  grounds: string | null;
  observedAt: number;
}

/** An exact excerpt the owner shared or a finding supplied by an authorized session. */
export interface SessionRecord {
  source: string;
  revision: string;
  digest: string;
  body: string;
  grounds: string | null;
  author: string;
  observedAt: number;
  verification: "unverified";
  kind: "owner" | "contribution";
}

/** How far one prompt to a launched session may run (src/session-limits.ts). Times in milliseconds. */
export interface SessionLimits {
  modelTurns: number;
  turnMs: number;
  approvalMs: number;
  windowMs: number;
}

/** Wall-clock limits for a follow-up conversation, independent of model and tool permissions. */
export interface SessionDuration {
  sessionMs: number;
  windowMs: number;
}

/** A kind of session the engine can start and own for the owner (src/session-launcher.ts). */
export interface LauncherInfo {
  /** Unique launcher id. Several profiles can target the same integration. */
  id: string;
  integration?: string;
  name: string;
  /** What the owner should know before opening one. */
  help: string;
}

export type NativeConversationMode = "owner" | "collaboration" | "coding" | "team";
export interface ModelUsage {
  agent: string;
  model: string;
  period: number;
  requests: number | null;
  input: number;
  output: number;
  /** Original recorder when the display agent differs, or when a host file supplied the turn. */
  origin?: string;
}

/** Latest desktop token ring. Input already includes both cache counts. */
export interface CursorReading {
  at: number;
  model: string;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

export interface AgentUsage {
  cursorReading?: CursorReading;
  models: ModelUsage[];
  charges: { integration: string; source: import("./billing-types.ts").PaidSource; cents: number | null; pending: number }[];
  /** Missing measurements stay distinct from a recorded zero. */
  availability?: Record<string, "unavailable" | "partial">;
}

export interface NativeReleaseView {
  /** Desktop display only. validUntil limits use of the measurement.
   * historyUntil independently limits display of the dated observation. */
  weeklyAllowance?: { observedAt: number; validUntil: number; historyUntil?: number; resetAt: number; usedPercent: number };
  provider: string;
  /** Only the desktop owner can manage startup. The binding is for the settings currently on screen. */
  startup?: { enabled: boolean | null; target?: string; binding?: string; warning?: string; integration: string };
  /** Account discovery is an explicit desktop action on an already reviewed setup. */
  canListModels?: boolean;
  /** The reviewed release list in the data folder. */
  catalog?: string;
  revision: string;
  selected: string | null;
  choices: Array<{
    id: string;
    setup?: string;
    mode?: NativeConversationMode;
    version: string;
    model: string;
    installation: string;
    build: string;
    workspace: string;
    account: string;
    tenant: string;
    expires: number;
    qualified: boolean;
  }>;
  error?: string;
}

export interface LauncherView extends LauncherInfo {
  native?: {
    workspace: string;
    model: string;
    account: string;
    tenant: string;
    expires: number;
    billingReady: boolean;
    current: boolean;
    trialPrompt?: string;
    mode?: NativeConversationMode;
  };
  profile?: import("./execution-profile-types.ts").ExecutionProfileView;
  recovery?: { workspace: string; token: string; kind?: "gracefulRecovery" | "crashRecovery" };
  limits?: { values: SessionLimits; defaults: SessionLimits; bounds: { [K in keyof SessionLimits]: readonly [number, number] }; editable: boolean };
  duration?: { values: SessionDuration; defaults: SessionDuration; bounds: { [K in keyof SessionDuration]: readonly [number, number] }; editable: boolean };
  session: { workspace: string; key: string | null; state: "starting" | "open" | "closed" } | null;
}

export type ReplyFooter =
  | { kind: "composer"; queuesWhileWorking?: boolean; takenNote?: string }
  | { kind: "ended"; title: string; resumeCli: string }
  | { kind: "offline" | "readonly"; title: string; help?: Array<string | { code: string }> };

/** The integration's answer to a request to stop one turn. */
export interface StopStatus {
  state: "waiting" | "stopped" | "refused";
  reason?: string;
  /** The agent now refuses messages from Agent Connector until the user acts in it. The note says how. */
  holdsInput?: boolean;
  note?: string;
}

export interface TokenTotals {
  input: number;
  output: number;
  reasoning: number;
  cacheRead: number;
  cacheWrite: number;
  total: number;
  calls: number;
}

export interface SessionView {
  /** A restored display is not authority for resuming work or resending an operation. */
  replay?: "unverified" | "incomplete";
  key: string;
  agent: string;
  sessionId: string;
  title: string | null;
  cwd: string | null;
  /**
   * For display: the id of the project the session's folder is in, as the engine places folders (a registered
   * folder, a git working tree, a linked worktree's repository); for a folder that no longer exists, the project of
   * the nearest folder above it that does. Null when that names none. It authorizes nothing: a session is placed
   * again whenever it acts (src/session-projects.ts). Absent where the engine places no folders.
   */
  project?: string | null;
  client: string | null;
  startedAt: number | null;
  updatedAt: number | null;
  state: LiveState;
  /** Expiry of a running observation, measured from the registry reading or the transcript write. Recency alone never sets it. */
  executionUntil?: number;
  /** The workbench can send a reply into this session. */
  reachable: boolean;
  reply?: ReplyFooter;
  /** Whether the workbench can stop the turn the session is running now (its agent offers it; see Interrupt). */
  canStop?: boolean;
  /** The app that can be asked to show it, by name ("Codex"); null when none can. */
  openIn?: string | null;
  model: string | null;
  /** This session's own usage only: a subordinate session's calls are counted on it, never on its owner too. */
  tokens: TokenTotals;
  /**
   * Set when a harness started this session to work for another (a subordinate agent): the owner's key, or null
   * when the owner isn't known. Absent for every other session, forks and reviewer threads included.
   */
  parentKey?: string | null;
  /** A subordinate session's role as its harness names it (each null when not said); absent when nothing is known. */
  role?: { task: string | null; nickname: string | null };
}

/** A readiness answer: yes, no, or no current evidence either way. Missing or stale evidence is always "unknown". */
export type ReadinessState = boolean | "unknown";

export interface ReadinessLevel {
  state: ReadinessState;
  /** Why, when the answer isn't a plain yes. */
  reason?: string;
  /** When the evidence behind a yes or a no was last observed. */
  at?: number;
}

/**
 * What is known now about one session's Agent Connector tools (src/messaging/readiness.ts). Six separate
 * questions, each answered from its own evidence. None of them authorizes anything: every tool call is still
 * decided when it is made.
 */
export interface SessionReadiness {
  /** The session's agent declares an identity check, a session source and at least one tool. */
  supported: ReadinessLevel;
  /** A relay tied to this session reported that its client completed MCP initialization. */
  connected: ReadinessLevel;
  /** That relay answered tools/list, and the list it gave is still the current one. */
  advertised: ReadinessLevel & { tools?: string[] };
  /** The engine's own identity check tied a relay to this session: at startup, or on a call. */
  sessionVerified: ReadinessLevel & { trust?: "routing" | "corroborated" | "verified"; by?: "handshake" | "call" };
  /** The session's access, eligibility and declared tools as they stand now, at the trust it has shown. */
  authorized: ReadinessLevel & { tools?: string[] };
  /** A tool call from this session completed under a grant that is still live. */
  observedWorking: ReadinessLevel & { tool?: string };
  /** Connected relays of the same agent that are tied to no session. They may or may not serve this one. */
  unattributedRelays: number;
}

/** The owner's view of tool readiness: GET /api/v1/messaging/readiness. */
/** How far a client's MCP startup got, least first: the values of the registry's `toolStartup` field. */
export type ToolStartupPhase = "started" | "initialized" | "listed";
/** One agent's tool startup as the Capability Registry resolves it now (src/registry/feed.ts). */
export interface RecordedToolStartup {
  /** "stale": nothing has reported for too long, so the last phase no longer counts. */
  status: "resolved" | "unknown" | "stale" | "disputed";
  phase?: ToolStartupPhase;
  /** What was last recorded, when it is too old to count. */
  lastPhase?: ToolStartupPhase;
  at?: number;
}

export interface ReadinessView {
  at: number;
  /** How long a report counts, and how often relays are asked to repeat it. */
  ttlMs: number;
  heartbeatMs: number;
  sessions: Array<{ id: string; agent: string; agentName: string; sessionId: string; title: string | null; tools: SessionReadiness }>;
  /** Per agent: relays whose client is connected, and how many of those are tied to no session. */
  relays: Array<{ agent: string; agentName: string; connected: number; unattributed: number }>;
  /**
   * Per agent that declares tools: the furthest point any of its clients' startups reached lately, as recorded in
   * the Capability Registry. A summary for the agent on this computer. It says nothing about any one session.
   */
  recorded: Array<{ agent: string; agentName: string; startup: RecordedToolStartup }>;
  /** Agents whose session list could not be read now: their sessions are missing from `sessions`, not "not ready". */
  unread: string[];
}

export type RequestKind = "permission" | "question" | "plan";

export interface Question {
  /** Distinguishes repeated titles when the native provider identifies questions by position. */
  answerKey?: string;
  question: string;
  header?: string;
  options: Array<{ label: string; description?: string }>;
  multiSelect: boolean;
}

/** A message between agents held for the user's first-contact approval (GET /api/v1/messages/held). */
export interface HeldMessageView {
  contactInterval?: string;
  pairApproved?: boolean;
  decisionKey?: string;
  id: string;
  from: { agent: string; agentName: string; sessionId: string } | { kind: string };
  to: { agent: string; agentName: string; sessionId: string };
  text: string | null;
  reason: string | null;
  requireReply: boolean;
  createdAt: number;
  expiresAt: number | null;
}

export interface RequestView {
  id: string;
  agent: string;
  createdAt: number;
  kind: RequestKind;
  sessionId: string;
  cwd?: string;
  toolName: string;
  summary: string;
  detail?: string;
  questions: Question[];
  answerBlocked?: string;
  /** A provider can require an answer and have no native skip action. */
  canSkip?: boolean;
  /** A provider may show a read-only status without answers, even for a permission. Only a definite retryable failure permits a new decision. */
  delivery?: {
    state: "submitting" | "queued" | "delivered" | "uncertain" | "failed";
    retryable?: boolean;
    answers: Extract<Decision, { kind: "answer" }>["answers"];
    reason?: string;
  };
  plan?: string;
  /** The rule "Always allow" would add, as Claude Code writes it, e.g. Bash(npm test:*). */
  alwaysRule?: string;
  sessionRead?: boolean;
  /** Codex: the turn, and the tool call when the hook names it, for noticing an answer given in Codex. */
  turnId?: string;
  callId?: string;
}

export type Decision =
  | { kind: "allow" }
  | { kind: "deny"; message?: string }
  | { kind: "always" }
  | { kind: "approve_plan"; acceptEdits?: boolean }
  | { kind: "keep_planning"; message?: string }
  | { kind: "answer"; answers: Record<string, { selected?: string[]; custom?: string }> };

// Shared Working State (src/working-state.ts, src/working-claims.ts): task records the owner writes, the planning
// board, and agents' claims, notes and completion proposals, kept apart from the records.
/** Version 2 adds the owner-set `project`. A record written as task/1 reads as having no project. */
export const TASK_SCHEMA = "task/2";
export const TASK_SCHEMAS_READ = ["task/1", "task/2"] as const;
export const TASK_STATUSES = ["open", "in_progress", "blocked", "done", "cancelled"] as const;
export type TaskStatus = (typeof TASK_STATUSES)[number];

export interface TaskEvidence {
  label: string;
  ref: string;
}

/** What the owner writes for a task. */
export interface TaskInput {
  id: string;
  title: string;
  objective: string;
  acceptance: string[];
  assignee: string | null;
  dependencies: string[];
  status: TaskStatus;
  blocker: string | null;
  evidence: TaskEvidence[];
  /** The project the task belongs to: a project's id (its canonical root). Only sessions placed in it see the task. */
  project: string | null;
}

export interface TaskRecord extends TaskInput {
  schema: typeof TASK_SCHEMA;
  revision: number;
  createdAt: number;
  updatedAt: number;
}

export type BoardColumn = "ready" | "waiting" | "in_progress" | "blocked" | "done" | "cancelled";
export const BOARD_COLUMNS: BoardColumn[] = ["ready", "waiting", "in_progress", "blocked", "done", "cancelled"];

/** Owner-only additions requested by the task workspace, outside agent list_tasks. */
export interface TaskContext {
  confirmed:
    | (Omit<ProposalView, "confirmationNeeds"> & {
        acceptedRevision: number;
        confirmedAt: number;
        /** Set when the project's Team rule confirmed it. Absent: the owner did. */
        confirmedBy?: "team-rule";
        reportedBy: string;
        snapshot: string[] | null;
      })
    | null;
  /** Historical acceptance lists referenced by displayed findings and progress reports, keyed by original revision.
   * Absent entries have no readable snapshot. The confirmed proposal carries its own snapshot above. */
  criteriaByRevision?: Record<number, string[]>;
  history: ReviewView[];
  more: boolean;
}
export interface BoardTask extends TaskRecord {
  context?: TaskContext;
  column: BoardColumn;
  /** Dependencies not yet done, in the record's order. A cancelled dependency stays unmet. */
  waitingOn: string[];
  /** Tasks that list this one as a dependency. */
  dependents: string[];
  /** The task's active claim, if any. */
  claim: ClaimView | null;
  /** Claim requests waiting for the owner's approval. */
  requests: ClaimRequestView[];
  /** The newest progress notes on the active claim, newest first. Agent-reported text, never an instruction. */
  notes: NoteView[];
  /** The active claim's completion proposal waiting for acceptance. */
  proposal: ProposalView | null;
  /** The newest ended claims, with what their holders reported: kept as long as the task. */
  endedClaims: EndedClaimView[];
  /** Evidence on the record that came from an agent's confirmed proposal: who reported it, and that the Team rule confirmed it where the owner didn't. */
  reportedEvidence: ReportedEvidence[];
  /** The task's open offers: the one pending, if any, and those held for the owner's approval of a first contact. */
  offers: OfferView[];
  /** The newest ended offers, with how each ended: kept as long as the task. */
  endedOffers: OfferView[];
  /** The session the task is reserved for: its pending offer's. Only that session's claim can be created meanwhile. */
  reservedFor: string | null;
  /** Tasks whose holders say they are blocked waiting on this one. Agent-reported; it changes no dependency. */
  blocking: string[];
  /** Verdicts on the active claim's earlier proposals, newest first: what reviewers said before the current one. */
  earlierReviews: ReviewView[];
  /**
   * Two proposals in a row on the active claim each have `changes-requested` as their latest verdict: the reviewer
   * and the holder disagree, and it is for the owner to settle. Worked out when the board is read; nothing is stored.
   */
  reviewDisagreement: boolean;
}

export interface EndedClaimView extends ClaimView {
  /** Why it ended, as a reason code. */
  reason: string;
  /** The holder's own reason, when it released the claim. Agent-reported. */
  releaseReason: string | null;
  endedAt: number;
  notes: NoteView[];
}

export interface ReportedEvidence extends TaskEvidence {
  /** The session that reported it, as "<agent>:<session id>". */
  reportedBy: string;
  claim: string;
  proposal: string;
  confirmedAt: number;
  /** Set when the project's Team rule confirmed it. Absent: the owner did. */
  confirmedBy?: "team-rule";
}

/** Whether agents in a project may claim its tasks: Off (the default), Ask (each claim waits for the owner) or Allow. */
export const AGENT_WRITE_MODES = ["off", "ask", "allow"] as const;
export type AgentWriteMode = (typeof AGENT_WRITE_MODES)[number];
/** Who accepts a completion proposal. This increment has one policy; a later one can add independent acceptance. */
/**
 * What the owner's confirmation of a completion proposal needs: nothing more (`owner`, the default), or also an
 * approving review that counts (`owner-after-review`, docs/working-state-teams.md §7). Under either, only the owner's
 * confirmation completes a task, and the owner can always decline or set a task done directly.
 */
export const ACCEPTANCE_POLICIES = ["owner", "owner-after-review"] as const;
export type AcceptancePolicy = (typeof ACCEPTANCE_POLICIES)[number];
/**
 * How separate a reviewer must be from every session that held the task: another session (the default), or also
 * another integration. The second is a stricter separation the owner may want, not proof of independent authorship.
 */
export const REVIEW_SEPARATIONS = ["session", "integration"] as const;
export type ReviewSeparation = (typeof REVIEW_SEPARATIONS)[number];
/**
 * The identity trust a verdict must have been given with to count toward a required review: corroborated (the
 * default), or also routing level, which is an identity the client asserted and the engine cross-checked but did
 * not derive. A verdict below it is shown and advises; it never counts.
 */
export const REVIEW_TRUSTS = ["corroborated", "routing"] as const;
export type ReviewTrust = (typeof REVIEW_TRUSTS)[number];
/**
 * Who may offer a task to a session: the owner alone (the default), or also the session the owner designated to
 * offer, the project's leader. The value names no role: what lets a session offer is the action its designation stored.
 */
export const OFFER_POLICIES = ["owner", "designated"] as const;
export type OfferPolicy = (typeof OFFER_POLICIES)[number];
/**
 * Team (docs/adr/0007-team-coordination-loop.md): whether a project's leader may propose a plan whose approval lets
 * the engine assign, wake and complete its tasks. Off (the default) keeps every rule of 12 December 2026 exactly.
 * Ask: each plan waits for the owner's approval. Auto is reserved for plans that start without one: the engine
 * stores the word and refuses to set it until that is built.
 */
export const TEAM_MODES = ["off", "ask", "auto"] as const;
export type TeamMode = (typeof TEAM_MODES)[number];

/**
 * Whether Agent Connector organizes a project's sessions into workstreams (docs/adr/0008-session-organization.md).
 * Off (the default) proposes and places nothing. Suggest: each place waits for the owner. Auto: what meets the rules
 * is done at once and can be undone. Display only: no decision about access, work or money reads a place.
 */
export const ORGANIZE_MODES = ["off", "suggest", "auto"] as const;
export type OrganizeMode = (typeof ORGANIZE_MODES)[number];

/** Per-project defaults, each changeable by the owner. The per-task cap is fixed at one holder in this increment. */
export interface ClaimLimits {
  claimsPerSession: number;
  pendingRequestsPerSession: number;
  requestExpiresAfterMs: number;
  lapseAfterMs: number;
  noteChars: number;
  notesPerClaim: number;
  evidencePerProposal: number;
  writesPerMinute: number;
  /** A pending offer ends this long after it became pending. Nothing extends it. */
  offerExpiresAfterMs: number;
  /** Pending offers one leader designation may have at a time. */
  pendingOffersPerLeader: number;
  /** Offers one leader designation may have waiting for the owner's approval of a first contact. */
  heldOffersPerLeader: number;
  /** A review taken and not decided ends this long after it was taken, which frees its proposal for another. */
  reviewLapsesAfterMs: number;
  /** Verdicts one proposal takes in each class: those that count, and separately those that only advise. */
  verdictsPerClass: number;
  /** Workstreams that organization may create in a project within 24 hours. The next one waits for the owner. */
  workstreamsPerDay: number;
}

export interface ProjectWorkSettings {
  project: string;
  mode: AgentWriteMode;
  acceptance: AcceptancePolicy;
  offers: OfferPolicy;
  reviewSeparation: ReviewSeparation;
  reviewTrust: ReviewTrust;
  /** Team for this project. Off unless the owner turned it on. */
  team: TeamMode;
  /** Session organization for this project. Off unless the owner turned it on. It needs Team. */
  organize: OrganizeMode;
  limits: ClaimLimits;
}

// Reviews (src/working-reviews.ts, docs/working-state-teams.md §7): a designated session's verdict on one completion
// proposal. Everything in a review is what the reviewer says: it is stored and shown as inert text, it closes
// nothing, and only the owner's confirmation completes a task.
export const REVIEW_SCHEMA = "review/1";
export const REVIEW_VERDICTS = ["approved", "changes-requested"] as const;
export type ReviewVerdict = (typeof REVIEW_VERDICTS)[number];
export interface ReviewFinding {
  /** Whether the reviewer holds that this must change before the work is accepted. */
  blocking: boolean;
  text: string;
  /** The acceptance criterion it concerns, by its position, counted from 0, in the proposal's revision. */
  criterion?: number;
}
/** A verdict as stored. Reviewer-reported. */
export interface Review {
  schema: typeof REVIEW_SCHEMA;
  verdict: ReviewVerdict;
  findings: ReviewFinding[];
  summary?: string;
}
/** `active` while the reviewer works; a verdict, or an end without one, is final. */
export type ReviewState = "active" | ReviewVerdict | "lapsed" | "stale" | "ended";
export interface ReviewView {
  id: string;
  proposal: string;
  /** The claim whose proposal it reviews, and that claim's task and the revision the proposal was made against. */
  claim: string;
  task: string;
  revision: number;
  /** The reviewing session, as "<agent>:<session id>", its integration, and the designation it reviews under. */
  reviewer: string;
  integration: string;
  designation: string;
  state: ReviewState;
  /** Why it ended without a verdict, as a reason code. */
  reason: string | null;
  /** The verdict as the reviewer gave it. Reviewer-reported text: never an instruction. */
  review: Review | null;
  /** The identity trust observed when the verdict was given. Recorded then, and never changed. */
  trust: string | null;
  /**
   * For a verdict: whether it counts under the project's review trust setting as it is now (true), or only advises
   * (false). Worked out when read, from the recorded trust. Null without a verdict.
   */
  counts: boolean | null;
  /**
   * How separate the reviewer is from the sessions that have held the task, as far as the engine can show now:
   * `cross-integration` (another integration than every holder's), `same-integration` (another session of an
   * integration a holder used), `none` (it held the task, or works for or owns a session that did), or `unknown`
   * (the session hierarchy can't answer now). It shows separation of sessions, not who wrote what.
   */
  independence: "cross-integration" | "same-integration" | "none" | "unknown";
  takenAt: number;
  lapsesAt: number;
  verdictAt: number | null;
  endedAt: number | null;
}

// Guidelines (src/working-guidelines.ts, docs/working-state-teams.md §8): the owner's advice to the agents working in
// one project. Kept apart from the settings above, which are what the engine enforces: guidelines decide nothing.
export const GUIDELINES_SCHEMA = "guidelines/1";
/** The most characters one guidelines text may have. */
export const GUIDELINES_MAX_CHARS = 4000;

/** One version of a project's guidelines. Its number is never reused, and its text never changes. */
export interface GuidelinesVersionView {
  version: number;
  /** The owner's words, exactly as saved. Empty means "no guidance now". */
  text: string;
  createdAt: number;
  /**
   * When this version was first and last handed to an agent. Served, not read; nothing is kept per session. The first
   * time is exact. The last is recorded to the minute: a serving within a minute of the recorded one doesn't move it.
   */
  firstServedAt: number | null;
  lastServedAt: number | null;
  /**
   * The stored row isn't one this Agent Connector wrote: another schema, or a text over the limit or not of its
   * recorded length. Its text is withheld (`text` is empty) and no agent is served it. Absent on a readable version.
   */
  unreadable?: true;
}

/** One kept version without its text. */
export interface GuidelinesVersionSummary {
  version: number;
  createdAt: number;
  /** The text's recorded length, in characters. */
  length: number;
  unreadable?: true;
}

/** A project's guidelines as the owner sees them: the current version, and the versions kept, without their text. */
export interface GuidelinesView {
  schema: typeof GUIDELINES_SCHEMA;
  project: string;
  current: GuidelinesVersionView | null;
  /** The newest versions still kept, newest first, the current one included. */
  versions: GuidelinesVersionSummary[];
}

/**
 * A project's current version, without its text: what the board lists for every project that has guidelines. Here
 * `unreadable` is judged without loading the text (its schema, its recorded length, and its size against that length);
 * the exact check is made when the text is read, so the project's own view has the last word.
 */
export interface GuidelinesProjectSummary extends GuidelinesVersionSummary {
  project: string;
  firstServedAt: number | null;
  lastServedAt: number | null;
}

/** Every project that has guidelines saved, by project id. */
export interface GuidelinesList {
  schema: typeof GUIDELINES_SCHEMA;
  projects: GuidelinesProjectSummary[];
}

// Workbench workstreams (src/workstreams.ts, docs/workbench-workstreams-and-board-transition.md): the owner's
// organization of tasks and top-level sessions, kept in the engine's ledger. Display only: it authorizes nothing, and
// no authorization, billing, messaging, role or claim decision reads it. A project of "" is work with no project.
export const WORKSTREAMS_SCHEMA = "workstreams/1";
export const WORKSTREAM_NAME_LIMIT = 80;

export interface WorkstreamView {
  /** An engine-made UUID. A rename, reorder, archive or restore keeps it. */
  id: string;
  project: string;
  name: string;
  /** Its place among its project's active workstreams. An archived one keeps the place it had. */
  position: number;
  state: "active" | "archived";
  /** The organization revision that last changed it. */
  revision: number;
  createdAt: number;
  updatedAt: number;
  archivedAt: number | null;
}

/** A task's exact placement key: its own project, id and creation time (web/src/workspace.ts placementKey). */
export interface TaskPlacementKey {
  project: string | null;
  id: string;
  createdAt: number;
}

/**
 * A task named in a `place-tasks` write: its key, with the task's revision on the board the owner was looking at.
 * The write is refused when the task is at any other revision now. The revision is a condition of the write only:
 * it is no part of the key.
 */
export interface TaskPlacementSubject extends TaskPlacementKey {
  expectedTaskRevision: number;
}

/** The owner's newest placement of one key. Keys the owner cleared are left out. */
export interface TaskPlacementView {
  project: string;
  task: string;
  createdAt: number;
  workstream: string;
  /** "" when the owner named none. */
  milestone: string;
  at: number;
  /**
   * Whether it applies to the task as it is now: the same task, in the same project, never moved to another project
   * since. When false the key is kept as history and the task shows in its project's default plan.
   */
  applies: boolean;
}

export type SessionTarget = { kind: "workstream"; workstream: string } | { kind: "general"; project: string } | { kind: "unassigned" };

/** The owner's explicit choice for one top-level session. A session with none is placed automatically. */
export interface SessionChoiceView {
  session: string;
  target: SessionTarget;
  at: number;
  /** Whether the engine knows the session as a top-level session now. Otherwise the choice is kept and not applied. */
  applies: boolean;
}

/**
 * One generation of a verified Git checkout's binding to a workstream of the checkout's own project. A rebind keeps
 * the id, retires the generation and takes the next. Every generation is kept, so a match can name its source.
 */
export interface WorkstreamBindingView {
  id: string;
  generation: number;
  workstream: string;
  project: string;
  /** The checkout's canonical root. */
  root: string;
  /** `active` matches sessions. `inactive` is kept and matches nothing. `retired` was ended by an unbind or a rebind. */
  state: "active" | "inactive" | "retired";
  /**
   * Why an inactive one matches nothing: its workstream is archived, or its checkout is gone or unverifiable
   * (`missing`), was replaced (`changed`), or was bound elsewhere since (`reassigned`), even if that binding has ended.
   * The owner rebinds or unbinds it. A retired one has only `changed`: another checkout was seen at its root.
   */
  reason: "archived" | "missing" | "changed" | "reassigned" | null;
  boundAt: number;
  endedAt: number | null;
}

/**
 * A top-level session's automatic placement: the binding generation the engine verified its folder against, and that
 * generation's workstream. Kept for good, whatever becomes of the checkout or the binding.
 */
export interface SessionMatchView {
  session: string;
  binding: string;
  generation: number;
  workstream: string;
  project: string;
  at: number;
  /**
   * Whether it is where the session shows: a top-level session now, with no choice of the owner's, which comes first,
   * and no record read since the match that shows it began too early to be in that checkout.
   */
  applies: boolean;
}

/** A verified checkout with no active binding that a recent top-level session works in. Only the owner binds it. */
export interface CheckoutSuggestion {
  root: string;
  project: string;
}

/** Schema 32 history, available only to the owner and only on request. */
export interface EarlierDecisions {
  revision: number;
  items: {
    receipt: string;
    project: string;
    generation: number | null;
    session: string | null;
    provider: string | null;
    label: string | null;
    name: string | null;
    stream: string | null;
    proposal: string | null;
    expires: number | null;
    origin: string | null;
    association: string | null;
    outcome: string;
    at: number;
    suppressed: number | null;
  }[];
  policies: { project: string; generation: number; mode: string; policy: number }[];
  publications: { project: string; generation: number | null; revision: number; spelling: string; stream: string; audience: string; ended: number | null }[];
  suppressions: { project: string; generation: number | null; session: string; suppressed: number; revision: number }[];
}
export type EarlierDecision = "close" | "detach" | "reset";

/** The whole organization at one revision: every workstream, archived ones included, and the owner's placements. */
export interface WorkstreamsSnapshot {
  hasEarlierDecisions?: true;
  schema: typeof WORKSTREAMS_SCHEMA;
  revision: number;
  workstreams: WorkstreamView[];
  tasks: TaskPlacementView[];
  sessions: SessionChoiceView[];
  /** Every binding generation, retired ones included. */
  bindings: WorkstreamBindingView[];
  /** Every automatic placement. The owner's choice in `sessions` comes first. */
  matches: SessionMatchView[];
  /** What the engine has seen lately. Not part of the ledger: it changes without a revision. */
  suggestions: CheckoutSuggestion[];
}

/**
 * What an owner action on the organization asks for. `reorder` names every active workstream of the project, once
 * each, in the order wanted. `restore` takes a `name` to restore under when the workstream's own is taken.
 * `place-tasks` with a null workstream clears the placements, back to the project's default plan. It names each
 * task with the revision the board showed for it, to place it and to clear it alike. `place-sessions` with the
 * `automatic` target clears the owner's choice.
 *
 * `bind` names a checkout by its canonical root, exactly, and an active workstream of the checkout's own project.
 * `rebind` verifies a binding's checkout again and binds it, at the next generation, to the workstream named.
 * `unbind` retires a binding. None of them moves a session already placed: `place-sessions` does. With
 * `preview: true` each is checked as the write would be and answers the sessions concerned, and nothing is written.
 * A `bind` or a `rebind` is written only as the confirmation of its preview (`CheckoutConfirmation`).
 *
 * `import` brings over a browser's own grouping (src/browser-grouping.ts). `source` is the text exactly as that
 * browser stored it. It is previewed and confirmed as a `bind` is, and the source in the browser is never changed.
 */
export interface GroupEvidence {
  review?: string;
  proposalRevision?: number;
  task: string;
  revision: number;
  kind: "claim" | "review";
  claim: string;
  proposal?: string;
  accepted?: number;
}
export interface GroupRow {
  session: string;
  target: string | null;
  alternatives: string[];
  reason: "direct" | "related" | "cluster" | "ambiguous" | "insufficient";
  evidence: GroupEvidence[];
  children: string[];
}
export interface GroupEffects {
  creates: string[];
  archive: string[];
  placements: { session: string; children: string[]; before: string; after: string }[];
}
export interface GroupReceipt {
  id: string;
  revision: number;
  at: number;
  streams: string[];
  pins: { session: string; target: string }[];
  undoOf: string | null;
}
export type GroupDecision = { project: string; visible: string[] } & (
  | { action: "organize"; draft: string; creates: { ref: string; name: string }[]; pins: { session: string; target: string }[] }
  | { action: "undo-grouping"; receipt: string; unpin: string[]; archive: string[] }
);

export interface GroupDraft {
  checkouts?: { root: string; target: string | null; sessions: string[] }[];
  recent?: GroupReceipt[];
  id: string;
  project: string;
  protected: number;
  overflow: number;
  groups: { ref: string; name: string; tasks: string[] }[];
  rows: GroupRow[];
}
export type WorkstreamRequest =
  | ({ action: "resolve-earlier"; receipt: string; decision: EarlierDecision } & CheckoutConfirmation)
  | (GroupDecision & CheckoutConfirmation)
  | { action: "suggest"; project: string; visible: string[]; preview: true }
  | { action: "create"; project: string | null; name: string }
  | { action: "create-and-join"; project: string | null; name: string; session: string; replaceChoice: boolean }
  | { action: "rename"; workstream: string; name: string }
  | { action: "reorder"; project: string | null; order: string[] }
  | { action: "archive"; workstream: string }
  | { action: "restore"; workstream: string; name?: string }
  | { action: "place-tasks"; tasks: TaskPlacementSubject[]; workstream: string | null; milestone?: string }
  | { action: "place-sessions"; sessions: string[]; target: SessionTarget | { kind: "automatic" } }
  | ({ action: "bind"; workstream: string; path: string } & CheckoutConfirmation)
  | { action: "unbind"; binding: string; preview?: true }
  | ({ action: "rebind"; binding: string; workstream: string } & CheckoutConfirmation)
  | ({ action: "import"; source: string; decisions?: WorkstreamImportDecisions } & CheckoutConfirmation);

/**
 * A `bind`, a `rebind` or an `import` is a preview, or the write that confirms one: it names the `fingerprint` the
 * preview answered. The engine makes the fingerprint from the action, the revision, the workstream, the checkout's
 * identity as it verified it and the binding as the ledger holds it, and the write compares it with those facts as it
 * reads them itself. A write with none is refused as `invalid`. One whose facts differ (a checkout replaced since the
 * preview, another revision, another workstream) is refused as `preview-changed`, and the owner previews again.
 * It is a digest of what was shown, not a credential: nothing is stored for a `bind` or a `rebind`.
 *
 * For an `import` the facts are the source, the decisions and the whole preview, each task's revision included. It is
 * kept with the import's receipt: the same request sent again answers what was recorded then, at any later revision,
 * and writes nothing.
 */
export type CheckoutConfirmation = { preview: true; fingerprint?: never } | { preview?: never; fingerprint: string };

/**
 * The owner's decisions on an import, each naming a group or an entry of the source exactly. Whatever has none takes
 * the default: a new label makes a workstream, a label imported before goes to the workstream it went to then, and
 * everything else, a conflict with the engine above all, leaves the engine as it is.
 *
 * A group goes to an active workstream of its project, or to a new one under a name no workstream of the project has,
 * archived ones included, or is skipped. `replace` places an entry over the engine's own placement of it, in its
 * group's workstream. `keep` leaves an entry as the engine has it.
 */
export interface WorkstreamImportDecisions {
  groups?: Array<{ project: string | null; name: string } & ({ use: "skip" } | { use: "workstream"; workstream: string } | { use: "create"; as: string })>;
  tasks?: Array<TaskPlacementKey & { use: "keep" | "replace" }>;
  sessions?: Array<{ session: string; use: "keep" | "replace" }>;
}

/**
 * Why a group or an entry came to what it did.
 * A group skipped: `owner`; `same-name`, a workstream made in the engine has its label; `archived`, its workstream or
 * one of its label is archived; `unknown-project`, its project isn't one now; `nothing-to-place`; `limit`, a full project.
 * An entry: `owner` or `group` (skipped with it). The engine holds something else: `engine-choice`, the owner's;
 * `engine-cleared`, the owner cleared it there; `engine-match`, a verified automatic placement; `left-project`, the
 * task was in another project since it was first in this one, so the placement may be from before. Such an entry is
 * `kept`, or `placed` when the owner chose to replace. Unavailable: the last five.
 */
export type WorkstreamImportReason =
  | "owner"
  | "same-name"
  | "archived"
  | "unknown-project"
  | "nothing-to-place"
  | "limit"
  | "group"
  | "engine-choice"
  | "engine-cleared"
  | "engine-match"
  | "left-project"
  | "unknown-task"
  | "replaced-task"
  | "project-changed"
  | "subordinate-session"
  | "unknown-session";

/** A browser's workstream, by its project ("" for none) and label, and what the import makes of it. */
export interface WorkstreamImportGroup {
  project: string;
  name: string;
  outcome: "created" | "used" | "skipped";
  reason: WorkstreamImportReason | null;
  /** The workstream it goes to. Null when skipped, and in a preview for one that isn't made yet. */
  workstream: string | null;
  /** In a preview only: how the label stands in the engine now. */
  preview?: {
    /** `mapped`: an earlier import recorded where the label goes, whatever that workstream is named now. */
    status: "new" | "mapped" | "same-name" | "archived" | "unavailable";
    /** The workstream that status is about. */
    existing: string | null;
    /** Another active workstream that has the label as its name now, when the label is mapped elsewhere. */
    sameName: string | null;
    /** The name of the workstream it would make. */
    as: string | null;
  };
}

export interface WorkstreamImportOutcome {
  /** `same`: the engine shows it there already. `kept`: the engine's own placement was left as it is. */
  outcome: "placed" | "same" | "kept" | "skipped" | "unavailable";
  reason: WorkstreamImportReason | null;
  /** Where it was placed, or is already. Null otherwise, for Unassigned, and in a preview for a workstream not made yet. */
  workstream: string | null;
}

export interface WorkstreamImportTask extends WorkstreamImportOutcome {
  kind: "task";
  project: string;
  id: string;
  createdAt: number;
  group: { project: string; name: string };
  milestone: string;
  /** In a preview only: the engine's placement that applies now, a null workstream for a cleared one, and the task's revision. */
  preview?: { engine: { workstream: string | null; milestone: string } | null; taskRevision: number | null };
}

export interface WorkstreamImportSession extends WorkstreamImportOutcome {
  kind: "session";
  session: string;
  /** Null: explicit Unassigned. */
  group: { project: string; name: string } | null;
  /** In a preview only: where the owner's choice, or else a verified match, puts it now. */
  preview?: { engine: SessionTarget | null };
}

export type WorkstreamImportEntry = WorkstreamImportTask | WorkstreamImportSession;

/** What an import would do (a preview), or did: the receipt, the same for the write and for any repeat of it. */
export interface WorkstreamImportView {
  format: string;
  /** A digest of what the source says. Equal for two browsers that say the same. */
  source: string;
  /** When it was applied, and the organization revision it left. Null in a preview. */
  at: number | null;
  revision: number | null;
  groups: WorkstreamImportGroup[];
  entries: WorkstreamImportEntry[];
  /** What in the source given couldn't be read exactly. It stays in the browser, and is never stored here. */
  problems: GroupingProblem[];
}

/**
 * An owner action, with the revision of the snapshot the owner was looking at: a write against any other revision
 * is refused. A batch is applied whole or not at all. Editing a task doesn't change the snapshot's revision, so a
 * `place-tasks` write also names each task's own.
 */
export type WorkstreamAction = WorkstreamRequest & { expectedRevision: number };

/** What an applied action answers. An action that asks for what already holds changes nothing and notifies no one. */
export interface WorkstreamsChange {
  draft?: GroupDraft;
  groupReceipt?: GroupReceipt;
  effects?: GroupEffects;
  changed: boolean;
  /** The workstream a create made. */
  workstream?: string;
  /** The binding a bind made, or an unbind or a rebind changed. */
  binding?: string;
  /** Set on the answer to a preview: nothing was written. */
  preview?: true;
  /** On the preview of a `bind`, a `rebind` or an `import`: what the write that confirms it names (`CheckoutConfirmation`). */
  fingerprint?: string;
  /** `import`: what it would do, or what is recorded of it. */
  import?: WorkstreamImportView;
  /**
   * `unbind` and `rebind`: the top-level sessions shown through the binding's earlier matches, the owner's own
   * choices left out. They stay where they are, each with the generation that matched it, until the owner moves
   * them with `place-sessions`. Never a session the change places.
   */
  affected?: string[];
  /**
   * `bind` and `rebind`: the top-level sessions the new generation placed (in a preview: would place, as the
   * checkout and the sessions are now). Only sessions that had no match and no choice of the owner's: none in
   * `affected`, and none already placed. Left out of a write's answer when the look after it failed: the engine
   * looks again at its next pass.
   */
  placed?: string[];
  snapshot: WorkstreamsSnapshot;
}

export type ClaimState = "active" | "released" | "lapsed" | "revoked" | "policy-ended" | "superseded" | "completed";
/**
 * What a claim stands on. `plan-offer`: the session accepted the offer the engine made it for an approved plan's
 * task (Team): the owner's approval of that plan stands in place of a card.
 */
export type ClaimBasis = "allow-corroborated" | "owner-approved" | "plan-offer";

export interface ClaimView {
  id: string;
  task: string;
  /** The holding session, as "<agent>:<session id>". */
  holder: string;
  /** The holder's trust when it claimed. */
  trust: string;
  basis: ClaimBasis;
  state: ClaimState;
  /** What the holder last reported: working, or blocked with a reason. */
  progress: "in_progress" | "blocked";
  /** Agent-reported. */
  blocker: string | null;
  /** The task the holder says it waits on, if it named one. Agent-reported; it changes no dependency. */
  blockedOn: string | null;
  /** The offer this claim accepted, if it named one. */
  offer: string | null;
  acquiredAt: number;
  /** The claim lapses at this time unless the holder reports progress first. */
  lapsesAt: number;
}

export interface ClaimRequestView {
  id: string;
  task: string;
  /** The requesting session, as "<agent>:<session id>". */
  session: string;
  trust: string;
  /** The task's revision when requested. */
  revision: number;
  createdAt: number;
  expiresAt: number;
  /** The offer this request is bound to, if it named one: approving it accepts that offer. */
  offer: string | null;
}

/**
 * An offer of one Ready task to one session (src/working-offers.ts, docs/working-state-teams.md §4). It carries no
 * text and authorizes nothing: a claim on the task still needs what every claim needs. While it is pending the task is
 * reserved for its session. A held offer waits for the owner's approval of a first contact, and reserves nothing.
 */
export type OfferState = "held" | "pending" | "accepted" | "declined" | "withdrawn" | "expired" | "ended";

export interface OfferView {
  id: string;
  task: string;
  /** The task revision it was made against. An open offer always names the task's current revision. */
  revision: number;
  /** The session it was made to, as "<agent>:<session id>". */
  to: string;
  /** The owner, the engine for an approved plan's task (`plan`), or the designated session (a leader) with the designation it acted under. */
  from: "owner" | "plan" | { session: string; designation: string };
  state: OfferState;
  /** Why it ended, as a reason code. */
  reason: string | null;
  createdAt: number;
  /** A held offer the owner doesn't answer expires at this time. */
  heldUntil: number | null;
  /** When it became pending. Its expiry runs from then. */
  pendingAt: number | null;
  expiresAt: number | null;
  endedAt: number | null;
  /** The claim that accepted it. */
  claim: string | null;
}

/**
 * A structured report (docs/working-state-teams.md §6, src/working-reports.ts): what an agent may attach to a progress
 * note or a completion proposal. It is the agent's own account. A failed check can hold automatic completion. The report remains unverified.
 * It names the task revision it was written against, and a criterion by its position, counted from
 * 0, in that revision's acceptance list: never by its text, since two criteria may read the same.
 */
/**
 * How a browser is told of a session only the desktop app shows, where an answer about working state names one: its
 * agent and a number that tells it from another such session, the same in every answer while the engine runs. Never
 * its id. No session's key reads like it (`~` is in no id), so the engine takes none for a session.
 */
export const DESKTOP_ONLY_SESSION = /^[\w-]{1,40}:~desktop-only-(\d+)$/;
/** A stand-in anywhere in a text, for refusing what a browser sends back with one in it. */
export const DESKTOP_ONLY_NAMED = /[\w-]{1,40}:~desktop-only-\d+/;

export const REPORT_SCHEMA = "report/1";
export const PROGRESS_CRITERION_STATUSES = ["in-progress", "met"] as const;
export const COMPLETION_CRITERION_STATUSES = ["met", "not-applicable"] as const;
export const VERIFICATION_RESULTS = ["passed", "failed", "not-run"] as const;

/** The report on a progress note. */
export interface ProgressReport {
  schema: typeof REPORT_SCHEMA;
  revision: number;
  summary: string;
  /** The criteria the agent says it touched, each at most once. */
  criteria?: Array<{ index: number; status: (typeof PROGRESS_CRITERION_STATUSES)[number] }>;
  next?: string;
}

/** One criterion of a completion report. `evidence` holds positions, counted from 0, in its proposal's evidence links. */
export type CompletionCriterion =
  | { index: number; status: "met"; evidence: number[]; note?: string }
  | { index: number; status: "not-applicable"; reason: string; note?: string };

/** The report on a completion proposal: every criterion of its revision exactly once. There is no unmet value. */
export interface CompletionReport {
  schema: typeof REPORT_SCHEMA;
  revision: number;
  criteria: CompletionCriterion[];
  /** A worker's check. Older reports have no criterion. Only explicit exploratory checks are outside acceptance. */
  verification?: Array<{ what: string; result: (typeof VERIFICATION_RESULTS)[number]; criterion?: number; exploratory?: true }>;
  limitations?: string;
  summary?: string;
}

export interface NoteView {
  seq: number;
  at: number;
  /** Agent-reported. */
  text: string | null;
  progress: "in_progress" | "blocked" | null;
  /** The task the holder said it waits on, with blocked progress. Agent-reported. */
  blockedOn: string | null;
  /** The agent's progress report with this note, if it sent one. Agent-reported. */
  report: ProgressReport | null;
}

export interface ProposalView {
  id: string;
  claim: string;
  /** The task revision the agent saw. */
  revision: number;
  at: number;
  /** Agent-reported links: shown as inert text. */
  evidence: TaskEvidence[];
  /** The agent's completion report with this proposal, if it sent one. Agent-reported. */
  report: CompletionReport | null;
  /** Every review of this proposal, oldest first: the active one, the verdicts, and those that ended without one. */
  reviews: ReviewView[];
  /**
   * What the owner's confirmation would need now that it doesn't have, under the project's acceptance policy: null
   * when nothing (always under `owner`), else `needs-report`, `needs-approving-review`, `reviewer-revoked`,
   * `separation` or `separation-unknown`; and for a run's task under either policy `changes-unread` while
   * one of its sessions may still be changing files (`openTurn`). Declining needs nothing, and the owner can still set the task done directly.
   */
  confirmationNeeds: string | null;
  /** With `changes-unread`: whose turn is waited for, and whether it `ended` and what it changed is being measured. */
  openTurn?: { session: string; ended: boolean };
  /**
   * What the task's run marked it for and found about it, where the owner never settled it and the Team page isn't the
   * place for it (`onTeamPage`). It keeps nobody from confirming the proposal: it is shown beside that.
   */
  runFound?: { ended: boolean; needsOwner: NeedsOwnerReason[]; found: TeamFinding[]; late?: NonNullable<TeamTaskView["late"]> };
  /**
   * Set where the task's run found something about it that the owner has to see to confirm it, which this view doesn't
   * have: it is confirmed on the Team page, which shows it.
   */
  onTeamPage?: true;
  /**
   * For a run's task only, also once its run has ended or Team is off: names what this view shows of it, which are the
   * proposal, its verdicts, and `runFound` or `onTeamPage`. The owner's confirmation sends it back, and so does their
   * own edit that sets the task done: with anything of that changed since, or without it, neither is applied.
   */
  shown?: string;
}

// Designations (src/working-roles.ts, docs/working-state-teams.md §2): the owner's grant, to one session in one
// project, of a fixed set of working-state actions. A role is the template a designation is made from.
export const ROLE_SCHEMA = "role/1";

/** A role template. Its id is only a label: the engine decides from the actions a designation stored. */
export interface RoleTemplate {
  schema: typeof ROLE_SCHEMA;
  id: string;
  label: string;
  summary: string;
  /** The working-state actions a designation made from it grants. */
  actions: string[];
  /** At most one session per project holds it; designating another ends the earlier one. */
  exclusive: boolean;
  /**
   * Set on a role that is part of Team (it grants a Team action). It can be designated only in a project whose Team
   * setting isn't off: the board names those projects (`Board.teamRoles`), the picker offers it only there, and the
   * engine refuses it elsewhere. Not part of the recorded role.
   */
  team?: true;
}

export type DesignationState = "live" | "ended";
/** Why a designation ended. `replaced`: the owner designated another session with the same exclusive role. */
export type DesignationEndReason = "removed" | "replaced" | "revoked" | "project-off";

/** A session the owner could designate in a project now, as the picker shows it. */
export interface DesignationCandidate {
  /** "<agent>:<session id>": what designating takes. */
  session: string;
  agent: string;
  title: string | null;
}

/** One role a session holds in a project now, as the Team page names it. */
export interface RecipientRole {
  designation: string;
  role: string;
  label: string;
  /** The workstream it is for, or null for the whole project. */
  workstream: string | null;
  actions: string[];
}

/** One session the owner could write to from the Team page, with what the engine knows of it now (src/team-recipient.ts). */
export interface TeamRecipient {
  /** "<agent>:<session id>". */
  session: string;
  agent: string;
  title: string | null;
  roles: RecipientRole[];
  /** What a message to it names, so that it is delivered only while all of the above is still so. */
  stamp: string;
}

export interface DesignationActionView {
  action: string;
  /** The identity trust a call using it needs; null when the engine no longer defines the action. */
  requires: string | null;
  /** Whether the session could use it at the trust last observed. Null while live and not yet seen; false once ended. */
  usable: boolean | null;
}

export interface DesignationView {
  id: string;
  project: string;
  /** The designated session, as "<agent>:<session id>". It never passes to another session. */
  session: string;
  /** The role template it was made from, and that template's label then. Labels only. */
  role: string;
  label: string;
  /** The actions granted, fixed when it was made. */
  actions: DesignationActionView[];
  state: DesignationState;
  reason: DesignationEndReason | null;
  createdAt: number;
  endedAt: number | null;
  /** When the session last called list_tasks while placed in the project, to the minute, and the identity trust observed then. */
  lastSeenAt: number | null;
  lastTrust: string | null;
}

export type ScopeRequest = {
  /** Expected target of a workstream leader change made from Team. */
  epoch?: number;
  kind: "delegate" | "grant" | "remove" | "suspend";
  project: string;
  scope: string;
  session?: string;
  role?: string;
  task?: string;
  designation?: string;
};
export interface ScopeSummary {
  token: string;
  request: ScopeRequest;
  name: string;
  actions: string[];
  blocked: boolean;
  work: {
    task: string;
    title: string;
    generation: string;
    revision: number;
    version: number;
    from: string;
    suspended: boolean;
    open: { kind: string; id: string }[];
  }[];
  affected: { id: string; session: string; role: string; offers: string[]; reviews: string[] }[];
}
export type RoleScopes = {
  ended: (DesignationView & { scope: string; cause: string | null })[];
  grants: (DesignationView & { scope: string; verified: boolean })[];
  tasks: { task: string; scope: string; suspended: boolean; verified: boolean; version: number }[];
};

/** Owner's Workbench only. A run can still have obligations when its planning list is empty.
 * Ended runs supply current marks for surviving claims and decisions. No plan text, reports or action tokens. */
export interface PlanRun {
  id: string;
  project: string;
  stream: string | null;
  state: TeamRunState;
  proposed: boolean;
  stalled: boolean;
  work: Array<{
    task: string;
    reserved: boolean;
    queued: boolean;
    /** Latest verdict counting for Team while open, or for the owner after a stop. */
    verdict?: string;
    /** The owner cleared the precise verdict behind the board's disagreement. */
    disagreementCleared?: true;
    evidenceFull?: true;
    listed: Pick<NonNullable<TeamTaskView["listed"]>, "reason" | "last"> | null;
    needsOwner: NeedsOwnerReason[];
  }>;
}

export interface Board {
  planRuns?: PlanRun[];
  roleScopes?: RoleScopes;
  schema: "board/1";
  /** When the projection was made. */
  at: number;
  tasks: BoardTask[];
  counts: Record<BoardColumn, number>;
  /** Projects whose agent setting the owner has set. Every other project is Off. */
  projects: ProjectWorkSettings[];
  /**
   * The role templates the owner can designate a session with somewhere now. A role marked `team` can be designated
   * only in the projects `teamRoles` names for it; every other role in any project where agents aren't Off.
   */
  roles: RoleTemplate[];
  /**
   * For each project whose Team setting isn't off: the ids of the roles marked `team` that can be designated there
   * now. A project it doesn't name can't be given such a role: the engine refuses it. Left out while Team is off in
   * every project, when `roles` lists no such role either.
   */
  teamRoles?: Record<string, string[]>;
  /** Every live designation, and each project's most recently ended few. */
  designations: DesignationView[];
  /**
   * Loops of sessions waiting on each other, from the task each blocked holder names, in the projects whose Team
   * setting isn't off. Agent-reported; it changes nothing. Left out while Team is off in every project.
   */
  waitingLoops?: WaitingLoop[];
  /** The projects of which `waitingLoops` doesn't list every loop: there are more than OVERSEE_LIMITS.loops, or one read stopped looking before the end. Left out when it lists them all. */
  waitingLoopsMore?: string[];
}

/** An operation's request for the owner's authorization (docs/operation-authorization.md). */
export type OperationState = "pending" | "approved" | "declined" | "withdrawn" | "ended" | "revoked" | "expired";
export interface OperationRequestView {
  id: string;
  operation: string;
  /** These and the labels below come from the engine's registry, never from the requester. */
  title: string;
  summary: string;
  billing: string;
  /** What a decision is bound to. */
  digest: string;
  state: OperationState;
  uses: Array<{ name: string; label: string }>;
  binds: Array<{ name: string; label: string; value: string }>;
  /** How long an approval lasts once given. */
  approvalMs: number;
  createdAt: number;
  expiresAt: number;
  decidedAt: number | null;
  validUntil: number | null;
  endedAt: number | null;
  steps: Array<{ use: string; step: string; at: number }>;
}
export interface OperationsView {
  /** Whether this page may approve: only the desktop app's may. */
  canApprove: boolean;
  open: OperationRequestView[];
  closed: OperationRequestView[];
}

/** Owner-only projection. No transcript, free-form evidence or task body crosses this boundary. */
export interface WorkstreamActivityRow {
  id: string;
  at: number;
  kind: "Tasks" | "Reviews" | "Coordination";
  actor: string;
  text: string;
  task: string | null;
  createdAt: number | null;
  title: string | null;
  revision: number | null;
  proposal: string | null;
  review: string | null;
  session: string | null;
}
export interface WorkstreamActivity {
  rows: WorkstreamActivityRow[];
  next: string | null;
  stale: boolean;
}

export interface SessionMemoryPair {
  id: string;
  agent: string;
  sessionId: string;
  workspace: string;
  expiresAt: number;
}
export type MemoryMode = "manual" | "project";
export interface MemoryProvider {
  agent: string;
  name: string;
  profile: string;
  recipient: string;
}
export interface MemoryRule {
  agent: string;
  profile: string;
  read: boolean;
  contribute: boolean;
}
export interface MemoryUnit {
  agent: string;
  sessionId: string;
}
export interface MemoryEvent {
  at: number;
  action: string;
  agent?: string;
  sessionId?: string;
  read?: boolean;
  contribute?: boolean;
}
export interface MemoryTrust {
  mode: MemoryMode;
  revision: number;
  configured: boolean;
  rules: MemoryRule[];
  exclusions: MemoryUnit[];
  history: MemoryEvent[];
}
export interface SessionMemoryGrant extends SessionMemoryPair {
  source: "manual" | "project";
  read: boolean;
  contribute: boolean;
}
export interface SessionMemoryView {
  trust: MemoryTrust;
  providers: MemoryProvider[];
  recordsUnavailable?: boolean;
  grants: SessionMemoryGrant[];
  pending?: SessionMemoryPair;
  rows: Array<SessionRecord & { shareId: string }>;
  next: string | null;
}

/** One fact the Provider Capability Registry holds about an account (docs/provider-capability-registry.md §11). */
export interface RegistryEvidenceView {
  /** When it was last read, and where from, in the reader's words. */
  at?: number;
  source?: string;
  /** First instant the UI must stop presenting this result as current. */
  recheckAt?: number;
}
export interface RegistryCheckView extends RegistryEvidenceView {
  dimension: import("./registry/fields.ts").Dimension;
  state: import("./registry/fields.ts").DimensionState;
}
export interface RegistryFactView extends RegistryEvidenceView {
  field: "plan" | "signal";
  /** "stale": too old to use until read again. "disputed": the sources that decide it disagree. */
  status: "resolved" | "unknown" | "stale" | "disputed";
  value?: string;
  /** What was last read, when it is too old to count. */
  lastValue?: string;
}
export interface RegistryAccountView {
  agent: string;
  /** The sign-in, as the agent's own reader names it. */
  label?: string;
  /** Why the latest read failed; the facts shown are then from an earlier one. */
  readError?: string;
  facts: RegistryFactView[];
  checks: RegistryCheckView[];
}
/** Information only: nothing in it turns anything on. */
export interface InstallationRecord {
  slot: string;
  harness: string;
  at: number;
  displayHarness?: string;
  pendingUntil?: number;
  state: "recorded" | "retired" | "pending" | "unknown";
  version?: string;
  build?: string;
  fingerprint?: string;
}

export interface ClientCheckRecord {
  displayHarness?: string;
  subject: string;
  harness: string;
  version: string;
  operation: string;
  at: number;
  expires: number | null;
  state: "passed" | "failed" | "unknown" | "expired";
}

export interface RegistryView {
  clients?: { installations: InstallationRecord[]; checks: ClientCheckRecord[] };
  accounts: RegistryAccountView[];
  harnesses: Array<{ id: string; name: string }>;
  snapshot: { id: number; at: number } | null;
}

/** One entry of the client's own model list. `id` goes back to that client unchanged. */
export interface NativeModel {
  id: string;
  name: string;
  description?: string;
}

/** One setting a new session keeps because a model was chosen. `caution`: it allows more than asking first. */
export interface NativeRetained {
  label: string;
  value: string;
  caution?: true;
}

// Team (docs/adr/0007-team-coordination-loop.md): the records of one coordinated piece of work. A run is the owner's
// goal for a project, with the limit on the turns the engine may start for it. A plan is what the leader proposes
// for that goal, and what the owner approves. A wake-up is one fixed message the engine sends a session to say work
// waits for it. A turn record is one turn of one session, with how it ended. These are shapes only: each is written
// and enforced by the milestone that builds it, and none exists for a project whose team setting is off, except
// turn records, which describe turns whatever the setting.

/** How long each bounded Team text may be, and how many of each thing a plan takes. */
export const TEAM_LIMITS = {
  goalChars: 2000,
  planTasks: 20,
  taskCriteria: 20,
  planBytes: 64 * 1024,
  workstreamPurposeChars: 200,
} as const;

/** The settings a run starts with. Each is a default the owner can change, not a fixed limit. */
export const TEAM_DEFAULTS = {
  /** Turns the engine and agents may start in a run's project before deliveries wait for the owner. */
  turnLimit: 30,
  /** A wake-up waits while this many sessions are already working. */
  workingSessions: 4,
  /** A wake-up waits while less memory than this is free, in megabytes. */
  freeMemoryMb: 2048,
  /** A wake-up waits while a drive it needs (the ledger's, the temporary folder's or the project's) has less free than this, in megabytes. */
  freeDiskMb: 2048,
  /** The leader's events are gathered for this long into one wake-up. */
  leaderDigestMs: 60_000,
  /**
   * What a session left unfinished is raised this long after its turn ended. Longer than the window its task writes
   * are counted in, so a session that ended its turn because it had used them up isn't refused again.
   */
  askAgainMs: 60_000,
  /**
   * A session is asked for the same item this many times in a row while its turns bring nothing but reports. Then the
   * item is listed as stalled, as if it had done nothing. Whatever a turn has to show begins the count again: a file it
   * changed, a criterion newly reported met, a wait, a proposal, a verdict, a claim or a plan. So it bounds only turns
   * that say they go on and leave nothing: five of them are a sixth of a run's default turns, and more than an honest
   * turn of reading needs before it writes something down. Nothing is taken from the session: it keeps its claim, its
   * leader is told and may write to it, and the next thing it has to show has it asked on.
   */
  reportsOnly: 5,
  /**
   * A turn whose session has shown no sign of work for this long may be stuck: what waits for it is listed, and nothing
   * else is done. Twice what a session whose client says nothing is given, and longer than the builds and test runs a
   * turn commonly sits through without a line in its log. One that takes longer is what a background wait is for.
   */
  quietTurnMs: 60 * 60_000,
} as const;

export const TEAM_RUN_STATES = ["running", "paused", "ended"] as const;
export type TeamRunState = (typeof TEAM_RUN_STATES)[number];
/** Why a run ended: every planned task is done, the owner stopped it, or a setting that allowed it was turned off. */
export const TEAM_RUN_END_REASONS = ["completed", "stopped", "team-off", "project-off"] as const;
export type TeamRunEndReason = (typeof TEAM_RUN_END_REASONS)[number];

/** One run: the owner's goal for one project. A project has at most one that hasn't ended. */
export interface TeamRun {
  id: string;
  project: string;
  /**
   * The one designation that leads it: the owner named it, and it changes only when the owner replaces that
   * designation in the same project and scope, or names another. Null while it has none. An id, never a role.
   */
  leader: string | null;
  /** The leader's session, as "<agent>:<session id>", or null. */
  leaderSession: string | null;
  /**
   * The words the run was started with: the owner's, or the project coordinator's where it started the run under its
   * authority (`TeamRunRecord.goalBy` says which). Shown to the leader as the run's goal, and to the project's
   * coordinator in the consolidated report. To no other agent.
   */
  goal: string;
  state: TeamRunState;
  /** Why it ended. */
  reason: TeamRunEndReason | null;
  turnLimit: number;
  /** Deliveries reserved against the limit. A reservation is given back only when its delivery was definitely refused. */
  turnsUsed: number;
  startedAt: number;
  pausedAt: number | null;
  endedAt: number | null;
}

/** Who wrote a run's goal: the owner, or the project's coordinator under the authority the owner gave it. */
export type GoalBy = "owner" | "delegated";

/** One time a designation led a run, from the run's own history. */
export interface TeamRunLeader {
  designation: string;
  /** Its session, as "<agent>:<session id>", or null when the designation isn't in the ledger. One that led a run is kept with the run. */
  session: string | null;
  from: number;
  /** When it stopped leading, or null while it leads. Null too when nothing kept says when it stopped (`session` is null then). */
  until: number | null;
}

/** What the owner's page reads of a run beside its present state (GET /api/v1/working-state/runs). */
export interface TeamRunRecord {
  /** The workstream the run was started for, or null for the whole project. It never changes, and stays when the leader is gone. */
  leaderScope: string | null;
  /**
   * Whose words the goal is, from the run's own start record: the owner's, or `delegated` where the project's
   * coordinator started the run under its authority. A delegated goal is an agent's words and is never shown as the owner's.
   */
  goalBy: GoalBy;
  /**
   * How what the owner allowed it stands, so a list of runs can say so without asking for each one's policy. Null:
   * nothing was ever allowed. Absent: this engine has no autonomy, or one built before it said.
   */
  autonomy?: AutonomyBrief | null;
  /**
   * While its leader is gone and what the owner allowed lets another session take over: whether that is under way
   * (`grace`), or nobody could be named (LeaderHandoff.state). Left out otherwise. Without it a run that recovers by
   * itself looks like one whose leader is closed for good.
   */
  handoff?: LeaderHandoff["state"];
  /** Everyone who led it, oldest first. A gap between two is a time nobody led it. */
  leaders: TeamRunLeader[];
  /**
   * The last turn of each session in the run, when it is still open or ended since the run began: its leader, the
   * sessions named to do and to review its tasks, and those that hold one now. Empty for a run that has ended.
   */
  turns: TurnRecord[];
  /**
   * The turns during the run that neither finished nor were stopped, of every session that was ever in it (one the
   * owner replaced since too), also once the run has ended: the newest, newest first, and how many more there are.
   */
  unfinished: { turns: TurnRecord[]; more: number };
  /**
   * Everyone in the run, named by its plan or not. `now`: its leader, the sessions named to do and to review its
   * tasks, and those that hold one, are offered one or are reviewing one; empty for a run that has ended. `earlier`:
   * the rest of those that were in it at any time.
   */
  sessions: { now: string[]; earlier: string[] };
}

/** What a session last reported of one acceptance criterion. Agent-reported. */
export interface CriterionWord {
  status: (typeof PROGRESS_CRITERION_STATUSES)[number] | CompletionCriterion["status"];
  session: string;
  at: number;
}

/** One thing a session sent about one of a run's tasks. All of its words are agent-reported. */
export interface TeamUpdate {
  id: string;
  at: number;
  session: string;
  task: string;
  /** What it did, by Agent Connector's own record. */
  did: "progress" | "blocked" | "proposed" | "approved" | "changes-requested";
  /** The summary of its report or its review. */
  summary: string | null;
  /** The note, the blocker, the review's findings, or the links of a proposal without a report. */
  text: string | null;
  /** The report it came with, and the criteria of the revision that was written for: null when they are no longer kept. */
  report:
    | ({ revision: number; acceptance: string[] | null } & ({ progress: ProgressReport } | { completion: CompletionReport; evidence: TaskEvidence[] }))
    | null;
}

/** How many of a run's updates one answer lists when the page doesn't say. */
export const TEAM_UPDATES_SHOWN = 200;

/** GET /api/v1/working-state/runs/updates: the newest updates of a run's tasks, oldest first, and how many came before them. */
export interface TeamUpdates {
  run: string;
  updates: TeamUpdate[];
  more: number;
}
/** The same for a project's tasks that no run has or had, as independent sessions report on: `?project=` instead of `?run=`. */
export type ProjectUpdates = Omit<TeamUpdates, "run"> & { project: string };

/**
 * Why one of a run's tasks waits for the owner's own confirmation: the plan marked it, the owner marked it, a
 * holder's turn changed something that always needs the owner, those changes couldn't be assessed, two counting
 * verdicts in a row on one claim each requested changes (on one proposal or two), or its offer couldn't be made to the session the plan names (nobody can claim
 * it until the owner offers or releases it). `late-change`: the task was completed by the rule, and a turn that began
 * before the completion was recorded afterwards without having been assessed; the task stays done and the owner is
 * shown the change. Stored with the task, and cleared only by the owner, one reason at a time.
 */
export const NEEDS_OWNER_REASONS = ["plan", "owner", "sensitive-change", "unassessed", "disagreement", "unassignable", "late-change"] as const;
export type NeedsOwnerReason = (typeof NEEDS_OWNER_REASONS)[number];
/**
 * The reasons `clear-mark` takes, one in each request. Clearing `plan` or `owner` is the owner saying that the review
 * may complete the task. `unassignable` isn't one: offering the task again, naming another session or releasing it
 * answers that.
 */
export const CLEARABLE_REASONS: readonly NeedsOwnerReason[] = NEEDS_OWNER_REASONS.filter((r) => r !== "unassignable");

/** One task of a run: created by the run's approved plan. The Team rules apply to these tasks and no others. */
export interface TeamRunTask {
  run: string;
  task: string;
  /** Its key in the plan that created it. */
  key: string;
  /**
   * The task's revision the owner approved: the one the plan's approval created, or a later one the owner approved as
   * it stands. At any other revision the engine does nothing for the task by itself (no offer, no completion by the
   * rule, no wake-up), and the task stays reserved for the sessions it names.
   */
  revision: number;
  /** The sessions the plan named to do it and to review it, as "<agent>:<session id>", or null. */
  agent: string | null;
  reviewer: string | null;
  /**
   * Where the owner last changed or cleared the reviewer, or null if never: the number of that change's event in the
   * ledger's ordered sequence of working-state events, never a time. No verdict recorded before it satisfies
   * completion by the rule or counts against a proposal's verdict limit. It only moves forward.
   */
  reviewCutoff: number | null;
  /** Empty when a counting, approving review may complete it. */
  needsOwner: NeedsOwnerReason[];
}

/**
 * One thing found about a run's task that needs the owner: by its change assessment, or in its reviews
 * (`changes-twice`: two counting verdicts in a row on one claim each asked for changes; `session` is the second's
 * reviewer). `files`: a turn changed files the owner
 * always decides (`concern` says why, `deleted` for a deletion). `not-measured`, `measured-late`: a turn's changes
 * weren't measured, or not from its start. `no-baseline`: nothing had looked at its folder before it began, so what
 * changed before it was noticed can't be known. `shared-folder`: files changed in a folder another session worked in, not
 * attributed to the turn, or the task's files changed by a session after a handoff took the task from it
 * (docs/team-reassignment.md, off). `no-turns`: a session held the task and no turn of it is recorded. `records-gone`: a turn
 * recorded while a session held the task was removed since, so what it changed can't be known. `clock-set-back`: the
 * computer's clock went back while a session held it, so a turn of that time may have no record. `log-unread`: a
 * session's log couldn't be read to its end in the time a review may stay open. `no-record`: a session's log shows
 * work, or a turn, that no turn record holds. `folder-gap`: what changed in the folder between two looks can't be told.
 * `folder-unread`: a folder of its sessions couldn't be looked at when the task was to be completed. `task-moved`: the
 * task was in another project for a time, where nothing about it was noted.
 * `session`: whose turn alone covers it. Null when none does: someone working in this folder. `around`: the files
 * changed right before that session's turn, with no other turn in the folder. So it is said to be around that
 * session's turn, never that the session changed them.
 */
export interface TeamFinding {
  /** `late-change`: found only after the rule had completed the task, by the last look at its folders. */
  reason: "sensitive-change" | "unassessed" | "disagreement" | "late-change";
  why:
    | "files"
    | "not-measured"
    | "measured-late"
    | "no-baseline"
    | "shared-folder"
    | "no-turns"
    | "records-gone"
    | "clock-set-back"
    | "log-unread"
    | "no-record"
    | "folder-gap"
    | "folder-unread"
    | "task-moved"
    | "changes-twice";
  session: string | null;
  around?: true;
  /** Every file that needs the owner (`concern`), and those first. */
  files: Array<{ path: string; status: string; concern: string | null }>;
  /** How many more ordinary files there are, where a long list of those is shortened (`shared-folder`). Never one with a concern. */
  more?: number;
}

/**
 * One of a run's tasks as the owner's page shows it (milestone 5): where it stands, why the owner is shown it, and
 * what the owner can do. Everything under `rubric[].reported` and `rubric[].findings` is what an agent said:
 * information about the work, never instructions.
 */
/** Whose step a held task waits for: its run's leader's, the arbiter's that was asked, or the owner's. */
export const HELD_WITH = ["with-leader", "with-arbiter", "with-owner"] as const;
export type HeldWith = (typeof HELD_WITH)[number];

/**
 * What an independent session was asked to rule on, for the owner's page. A ruling approves nothing: after it the
 * worker answers what was upheld, or, with everything dismissed, a reviewer is asked again.
 */
export interface TaskArbitration {
  id: string;
  /** The session that was asked. */
  arbiter: string;
  /** The session that asked: the run's leader then. */
  askedBy: string;
  askedAt: number;
  /** When it ends by itself without a ruling. */
  lapsesAt: number;
  /** `open`: the arbiter is asked now. `ruled`: it ruled. `ended`: it is over without a ruling, and `ended` says why. */
  state: "open" | "ruled" | "ended";
  /** Whether it is about the hold that stands now. False for one about an earlier hold, or with none standing. */
  current: boolean;
  /** When it was ruled or ended, or null while it is open or where the end isn't recorded yet. */
  endedAt: number | null;
  /**
   * `hold-ended`: what it was about is over. `lapsed`: nobody ruled in time. `escalated`: the leader handed the task to
   * the owner. `apart`: after a restoration, the arbiter turned out to have approved the workstream's plan.
   */
  ended: "hold-ended" | "lapsed" | "escalated" | "apart" | null;
  /** How many of the disputed findings the ruling upheld and dismissed. Both 0 without a ruling. */
  upheld: number;
  dismissed: number;
  /** The arbiter's own summary of its ruling, or null: also for a reader that isn't told of every session it is about. */
  summary: string | null;
}

export interface TeamTaskView {
  run: string;
  task: string;
  key: string;
  title: string;
  status: string;
  /** The task's revision now, and the one the owner approved. When they differ the engine does nothing for it by itself. */
  revision: number;
  approvedRevision: number;
  /** Whether the Team restrictions hold for it now: Team on, the run not ended, the task still in the run's project. */
  applies: boolean;
  /** The session it is reserved for, and the one session that may review its proposals. Null: nobody is named. */
  reservedFor: string | null;
  reviewer: string | null;
  needsOwner: NeedsOwnerReason[];
  /**
   * Names the mark as it stands, with every reason, everything `found` and what each `late` turn is known to have
   * changed, and no other there was or will be: `clear-mark` sends it back with the one `reason` it clears, so nothing
   * is cleared unseen. Null with no mark.
   */
  mark: string | null;
  /** What was found about it that needs the owner. */
  found: TeamFinding[];
  /**
   * `waiting`: not offered yet. `offered`: the engine made its one offer. `claimed`: a session holds it. `owner`: the
   * engine does no more by itself.
   */
  phase: "waiting" | "offered" | "claimed" | "owner";
  /** It waits for its named session to have room, or to become Ready: it will be offered without anyone acting. */
  queued: boolean;
  /**
   * What it waits for that needs nobody: a dependency (`dependency-not-done`), its session's `room`, a word on whether
   * its session is there (`session-unread`), a look at that session's folders before the offer
   * (`folder-unread`), or with an approved proposal what the rule's completion waits for: `turn-open`,
   * `changes-pending`, a log (`history`) or a `folder` still to be read, or `completion` before the first attempt. Null
   * otherwise.
   */
  waits: string | null;
  /**
   * What its holder said it started that finishes by itself, and until about when (src/team-waits.ts): the holder's
   * own words, agent-reported. While that time hasn't come `waits` is `background`. Absent with no such wait.
   */
  background?: { kind: string; note: string; until: number };
  /**
   * While it waits for a look at its session's folders, or is listed for that (`folder-unread`): what stopped the last
   * look at one of them, with the folder. Null while that isn't so, or no look there has failed yet.
   */
  folder: TeamFolderBlocker | null;
  /**
   * Why the owner is shown it, when something stopped: its offer or claim ended (`offer-declined`, `offer-expired`,
   * `claim-released`, ...), it couldn't be offered (`unassignable`), nobody is acting on it (`stalled`), its named
   * reviewer's verdict doesn't count in this project (`advisory-review`), its proposal waits for its named reviewer,
   * which can't take it (`reviewer-cannot-review`, with why in `last`: `access-revoked`, `needs-role`, `not-separate`,
   * `separation-unknown` or `no-tool`), it names no reviewer, so nobody is asked (`no-reviewer`), its session holds it
   * and can't propose its completion (`worker-cannot-report`, with why in `last`), it was offered to its session, which
   * can't accept it now (`worker-cannot-claim`, with why in `last`), its worker is blocked and nobody else
   * will act on it (`worker-blocked`, with why in `last`: `answered`, `unanswered`, `circular` or `no-leader`), the
   * session it waits for has been in one turn for long without a sign of work (`turn-quiet`, with what that session was asked for in `last`), it
   * depends on a task whose worker waits for it (`waits-in-circle`), it depends on a task that was cancelled, in the run
   * or outside it, so nobody will ever do that (`dependency-cancelled`), its part of
   * the project is suspended or can't be verified (`scope-unavailable`), whether its session is there can't be told
   * (`session-unread`), that session's folders can't be looked at, so it isn't offered (`folder-unread`), its completion
   * waits longer than a review may stay open (`completion-waiting`, with what for in `last`), its proposal is approved and the rule can never complete it (`rule-cannot-complete`, with why in `last`),
   * or it was completed and a turn that began before
   * that was recorded afterwards (`late-change`). Or something the owner did keeps the run from going on or ending: an
   * edit they haven't approved (`task-edited`), or the task set aside (`task-moved`, `task-cancelled`, `task-blocked`,
   * `task-in_progress`). `last`: the last thing that happened to it, as a code. `id` names this listing: `offer-again`
   * sends it back as `held`, so the owner answers what the page showed. Null for what is worked out when read.
   * `leaderUntold`: only where the run's leader would be told of it and isn't, because its own list_tasks wouldn't
   * name it. `identity`: that session's identity was last seen below what the leader's view needs. `role`: the role
   * it leads by doesn't grant that view, or doesn't reach this task now.
   */
  listed: { id: string | null; reason: string; at: number; last: string | null; leaderUntold?: LeaderUntold } | null;
  /**
   * While it is held after review rounds without progress (`listed` is `no-progress`): since when, after how many
   * rounds, and whose step it waits for. Only `with-owner` is the owner's to do: that is also what it says where the
   * run has no leader, or its leader isn't told of the task. Absent while no hold stands.
   */
  hold?: { at: number; rounds: number; with: HeldWith };
  /** The latest arbitration asked for on it, open or over. Absent where none ever was (docs/team-review-rounds.md). */
  arbitration?: TaskArbitration;
  /** The offer the engine made for the plan. */
  offer: { id: string; to: string; state: OfferState; reason: string | null; expiresAt: number | null } | null;
  /** The live claim, or else the latest one. */
  claim: { id: string; session: string; state: string; progress: string; basis: string } | null;
  /**
   * The pending proposal, or else the latest. `by`: the session that made it, which may not be the one that holds the
   * task now. `confirmNeeds`: what the owner's own confirmation still needs, or null (`evidence-full`: the task has no
   * room for the proposal's evidence, so it can only be declined; `changes-unread`: one of its sessions
   * may still be changing files, or what its last turn changed is being measured, `openTurn` says whose). `shown` names what they confirm it
   * by: the proposal, everything the task is marked with (`mark`), and the verdicts on it. The confirmation sends it
   * back, and isn't applied once any of that has changed.
   */
  proposal: {
    id: string;
    by: string;
    state: string;
    revision: number;
    at: number;
    confirmNeeds: string | null;
    /** Present for matching proposal revisions on engines that show the worker's verification separately. */
    verification?: CompletionReport["verification"] | null;
    openTurn?: { session: string; ended: boolean };
    shown: string;
  } | null;
  /**
   * Each acceptance criterion with what the worker reported for it and what reviewers found. Both are empty when the
   * latest proposal was made for other criteria: a report says nothing about a revision it wasn't written for.
   * `latest`: the last word on it in any report written for these criteria, whatever was sent since.
   */
  rubric: Array<{
    criterion: string;
    latest: CriterionWord | null;
    reported: { status: "met"; evidence: TaskEvidence[]; note: string | null } | { status: "not-applicable"; reason: string; note: string | null } | null;
    findings: Array<{ review: string; reviewer: string; verdict: string; counts: boolean; blocking: boolean; text: string }>;
  }>;
  /**
   * The verdicts on its waiting proposal, and which decision each counts for. `counts`: completion by the project's
   * rule, which reads the reviewer the task names now. `countsForOwner`: the owner's own confirmation where that needs
   * a review, which reads any reviewer's, also one named before. `beforeSetting`: it was given below the level the
   * project's reviews counted from then. The owner has let such verdicts count since, and it is still advice for the
   * rule: only a verdict given after that counts for it.
   */
  reviews: Array<{
    id: string;
    reviewer: string;
    verdict: string;
    counts: boolean;
    countsForOwner: boolean;
    beforeSetting: boolean;
    at: number;
    summary?: string | null;
  }>;
  /**
   * Its review history round by round: every verdict on any of its proposals, oldest first, with how that round's
   * reviewer came to it. `first`: the first verdict. `same`: the session that gave the verdict before, which was
   * there. `resumed`: that same session, taken up again for this round by the engine after its process had exited
   * (docs/team-headless-sessions.md). `replaced`: another session than the round before, with the reason the engine
   * recorded for not taking the earlier one up again, where it tried. Absent on an engine from before it was told.
   */
  reviewRounds?: Array<{
    review: string;
    reviewer: string;
    verdict: string;
    at: number;
    continuity: "first" | "same" | "resumed" | "replaced";
    reason?: string;
  }>;
  /** How many verdicts, over all its proposals, asked for changes at a trust that counts here. */
  sentBack: number;
  /** Set once the task is done: by the project's rule, or by the owner. */
  completed: { by: "rule" | "owner"; at: number } | null;
  /**
   * Turns recorded after a completion by the rule that began before it, each with every file it is known to have
   * changed by now, those that need the owner first. Null files: that isn't known (yet). `partly`: there may be more.
   * `around`: it changed at that time, and somebody else may have done it.
   */
  late: Array<{
    session: string;
    turn: number;
    startedAt: number;
    files: Array<{ path: string; status: string; concern?: string; around?: true }> | null;
    partly?: true;
  }> | null;
  /**
   * What the owner can do now: `approve-task`, `confirm`, `decline`, `end-claim`, `name-worker`, `release`,
   * `offer-again`, `name-reviewer`, `give-role` (designate the named reviewer for the task's part of the project),
   * `clear-mark` (one of CLEARABLE_REASONS that is in `needsOwner`), `delegate-task` (delegate it again to its part of the project, which
   * was suspended and is there now), for a task set aside `edit-task` (open it again, or put it back in the project) and
   * `stop-run`, and for one that waits for a task that waits for it, or for a cancelled one, `edit-task` (change what it
   * depends on). Each is let through as things stand, but for one that nothing read here can tell: `give-role` is
   * refused while the reviewer's session isn't open.
   */
  can: string[];
}

/**
 * How much the leader's view and the board's loops carry. `noteChars`: characters of another session's note,
 * counted as a report's are. `loops`: loops listed in one answer. `loopSteps`: steps listed of one loop, which is
 * every step of any loop inside one run (a plan has at most 20 tasks); a longer loop is listed cut short and marked.
 */
export const OVERSEE_LIMITS = { noteChars: 1000, loops: 20, loopSteps: 20 } as const;

/**
 * One thing on a run's task that its leader is told of by a wake-up and that still stands: a blocker it can answer, a
 * session that left its part undone turn after turn, or a task nobody goes on with. Agent Connector's own words. At
 * most four are there of one task: one of its holder or of the session it is offered to, one of its reviewer, one
 * blocker and one listing.
 */
export interface LeaderItem {
  /** Its name: a blocker's, or "held:<event>", which the owner's page has as `listed.id`. */
  id: string;
  /**
   * What is open: the `offer` nobody accepted, the `work` on a claimed task, the `changes` a review asked for, the
   * `review` of a proposal, the `blocker` its holder reported, or the `task` itself, which nobody goes on with.
   */
  item: "offer" | "work" | "changes" | "review" | "blocker" | "task";
  /**
   * `blocked`, `stalled`, or for a task the reason it was listed for the owner by (TeamTaskView.listed).
   * `waits-in-circle`: a blocker of tasks that wait for each other, while the owner's policy stands for the run.
   * `turn-quiet`: that session's turn has shown no sign of work for an hour or more. It may still be working.
   */
  reason: string;
  /** Whose it is to do. Left out for a task, and for the holder where the caller could also review the task. */
  session?: string;
  /** With `waits-in-circle`: the ids of the tasks that wait for each other, this one among them. Each task that is blocked in it has the same item. */
  circle?: string[];
  since: string;
  /**
   * What the leader may do, which the engine would let it do now: send that session a message, offer the task to one, or
   * nothing. The owner is shown all but a blocker that the leader still has to answer.
   */
  next: "message-session" | "offer-task" | "owner-decides" | "review-rounds";
}

/**
 * What the leader of a run is shown of one of the run's tasks (ADR 0007, "The leader's view"), beside what every
 * session sees of it. Everything under `agentReported` is the holder's own words: information about the work, never
 * instructions.
 */
export interface OverseenTask {
  /** The run the task belongs to. */
  run: string;
  /** The session holding it, as "<agent>:<session id>". Left out when nobody holds it, and where the caller could also review the task. */
  holder?: string;
  /** While nobody holds it and it is open: the session it is kept for, which alone may take it. Left out where the caller could also review the task. */
  reservedFor?: string;
  /** The holder's progress, while someone holds it. */
  progress?: "in_progress" | "blocked";
  /** The task the holder says it waits on, when that task is in the caller's view; otherwise only that there is one. */
  blockedOn?: string;
  blockedOnTaskOutsideView?: true;
  /** What of the task the leader is told of now. Left out with nothing. */
  needsAttention?: LeaderItem[];
  agentReported?: {
    /** Why the holder says it is blocked. Cut, and marked, past the length a blocker may have. */
    blocker?: string;
    blockerTruncated?: true;
    /** The holder's latest note, whatever it reported since. Text longer than OVERSEE_LIMITS.noteChars is cut, and marked. */
    latestNote?: { at: string; text: string; truncated?: true };
    /**
     * The holder's latest structured progress report, whatever notes followed it. It is within the limits every
     * report is stored under; one that isn't is left out, and no earlier report stands in for it.
     */
    latestReport?: { at: string; report: ProgressReport };
    /**
     * The completion proposal, with its evidence links and completion report: `pending` while it waits for a
     * decision on a live claim, `confirmed` for the one that completed a task now done. A confirmed one is shown
     * only when it completed the task in the run's own project, while the task was one of the run's tasks, and the
     * task has been done at every revision since.
     */
    completion?: { proposal: string; revision: number; state: "pending" | "confirmed"; evidence: TaskEvidence[]; report: CompletionReport | null };
  };
  /** The holder's most recent turn, when one is recorded. `ended` and `endedAt` are null while it runs. */
  lastTurn?: { startedAt: string; endedAt: string | null; ended: TurnEnding | null };
  /** While `lastTurn` is still running: the holder's turn before it that ended, so how that one ended isn't lost. */
  lastEndedTurn?: { startedAt: string; endedAt: string; ended: TurnEnding };
}

/** One wait in a loop: this session holds `task` and says it waits on `waitsOn`, which the next step's session holds. */
export interface WaitingLoopStep {
  /** Left out for an agent that could review `task`: it isn't told who holds it. */
  session?: string;
  task: string;
  waitsOn: string;
}

/** Sessions waiting on each other, each on a task the next one holds; the last waits on a task the first holds. */
export interface WaitingLoop {
  project: string;
  /** How many sessions wait in the loop: its whole length, however many steps are listed. */
  sessions: number;
  /** The waits in order, from the loop's first session by key: all of them, or the first OVERSEE_LIMITS.loopSteps of a longer loop. */
  steps: WaitingLoopStep[];
  /** Set when the loop has more waits than `steps` lists. `sessions` says how many there are. */
  truncated?: true;
}

export const PLAN_SCHEMA = "plan/1";

/** One task a plan proposes. `key` names it within the plan, for the plan's own dependencies. */
export interface PlanTask {
  key: string;
  title: string;
  objective: string;
  /** 1 to TEAM_LIMITS.taskCriteria acceptance criteria. */
  acceptance: string[];
  /** Keys of other tasks in this plan that must be done first. */
  dependencies: string[];
  /** The session proposed to do it, as "<agent>:<session id>", or null: nobody is offered it. */
  agent: string | null;
  /** The session proposed to review it, or null. Naming it designates nobody: a review still needs the owner's designation. */
  reviewer: string | null;
  /** Completion always needs the owner. A leader can set it; only the owner can clear it. */
  ownerOnly?: true;
}

/** What a leader proposes, and what the owner approves: plan/1. Everything in it is what its author says. */
export interface PlanProposal {
  schema: typeof PLAN_SCHEMA;
  /** One existing workstream of this project, by id, or a new one to create on approval. */
  workstream: { existing: string } | { create: { name: string; purpose: string } };
  /** 1 to TEAM_LIMITS.planTasks tasks. */
  tasks: PlanTask[];
}

export const TEAM_PLAN_STATES = ["proposed", "approved", "declined", "superseded", "stale"] as const;
export type TeamPlanState = (typeof TEAM_PLAN_STATES)[number];

/** One revision of a run's plan. Approval names one revision, and creates everything in it or nothing. */
export interface TeamPlan {
  id: string;
  run: string;
  /** 1 for the first proposal in a run, then one more for each later proposal or owner edit. */
  revision: number;
  state: TeamPlanState;
  /** Why it is superseded or stale, as a reason code. */
  reason: string | null;
  /** Who wrote this revision: the leader, under the designation named, or the owner editing one. */
  author: "owner" | { session: string; designation: string };
  proposal: PlanProposal;
  /** Once approved: the workstream its tasks were placed in. */
  workstream: string | null;
  /** Once approved: the task created for each plan key. */
  tasks: Record<string, string> | null;
  proposedAt: number;
  decidedAt: number | null;
}

/**
 * What a wake-up can be for. The first is for a run's leader when it needs a plan. The next four are for the worker
 * or the reviewer a task names. The four after those are gathered for the leader. The ones that begin with
 * `coordination` are between a run and the project's coordinator (`COORDINATOR_WAKE_REASONS`). The two that begin with
 * `arbitration` are between a run and an arbiter its leader asked. `work-open`: the session's turn ended with
 * a claim it holds unfinished: not reported blocked, and nothing proposed that waits for a review. `task-stalled`: a
 * task of the run that nobody is acting on, because its offer or claim ended, nothing was ever offered, or the
 * session it waits for ended its turns without doing anything about it.
 */
export const WAKE_REASONS = [
  "plan-requested",
  "task-offered",
  "review-ready",
  "changes-requested",
  "work-open",
  "task-blocked",
  "task-stalled",
  "task-done",
  "plan-decided",
  "coordination-asked",
  "coordination-plan",
  "coordination-turns",
  "coordination-answered",
  "arbitration-asked",
  "arbitration-answered",
] as const;
export type WakeReason = (typeof WAKE_REASONS)[number];
/**
 * What the project's coordinator is woken for, where the owner let a run pay for it (docs/team-autonomy.md, "Waking
 * the coordinator"): a leader's open request, a plan it may approve, and a run that is down to its last two turns
 * while another has turns to give. Each is a decision that is the coordinator's to make now.
 */
export const COORDINATOR_WAKE_REASONS = ["coordination-asked", "coordination-plan", "coordination-turns"] as const satisfies readonly WakeReason[];
export type CoordinatorWakeReason = (typeof COORDINATOR_WAKE_REASONS)[number];
/** Those, and the leader's own for the coordinator's answer to what it asked. */
export type CoordinationWakeReason = CoordinatorWakeReason | "coordination-answered";
/**
 * Where the owner let a run pay for it (docs/team-autonomy.md, "Waking an arbiter"): what an arbiter is asked to rule
 * on, for that session, and how such a request ended, for the run's leader.
 */
export const ARBITRATION_WAKE_REASONS = ["arbitration-asked", "arbitration-answered"] as const satisfies readonly WakeReason[];
export type ArbitrationWakeReason = (typeof ARBITRATION_WAKE_REASONS)[number];
/** What a run's own sessions are woken for, by its work (src/team-work.ts). */
export type WorkWakeReason = Exclude<WakeReason, CoordinationWakeReason | ArbitrationWakeReason>;
export const WORK_WAKE_REASONS = WAKE_REASONS.filter(
  (r): r is WorkWakeReason =>
    r !== "coordination-answered" && !([...COORDINATOR_WAKE_REASONS, ...ARBITRATION_WAKE_REASONS] as readonly WakeReason[]).includes(r),
);

/** One event a wake-up stands for, with the record it is about. Each is checked by itself before the send. */
export interface WakeCause {
  reason: WakeReason;
  /** The id of the offer, proposal, claim, plan or run it is about. */
  subject: string;
  /** The task it concerns, or null for a plan or a run. */
  task: string | null;
  at: number;
}
/**
 * `waiting`: not sent yet, with why in `hold` when something holds it. `sending`: the send was allowed and its turn
 * reserved; an engine that stops here leaves it `uncertain`. `sent`: the recipient's client took it. `answered`: the
 * recipient read its tasks afterwards. `unanswered`: it didn't, in time or in the turn that took it. `uncertain`: it may or may not have arrived,
 * and is never sent again by the engine: what it was for waits again if the owner dismisses it. `refused`: it definitely did not arrive. `cancelled`: every one of its causes
 * went away before it was sent.
 */
export const WAKE_STATES = ["waiting", "sending", "sent", "answered", "unanswered", "uncertain", "refused", "cancelled"] as const;
export type WakeState = (typeof WAKE_STATES)[number];
/**
 * Why a waiting wake-up hasn't been sent, in the order they are looked at. `grouping`: everything in it is gathered for
 * a minute first, the leader's events, or what the session's last turn left unfinished. `outstanding`: an earlier one to the same
 * recipient hasn't settled. `usage-limit` and `provider-error`: that is how the session's last turn ended, and it isn't
 * time to ask it again (TeamWake.askAgainAt). `folder-busy`: nothing else holds it, and another session has its turn in
 * the recipient's folder (TeamWake.heldBy).
 */
export const WAKE_HOLDS = [
  "grouping",
  "outstanding",
  "paused",
  "turn-limit",
  "busy",
  "closed",
  "not-ready",
  "usage-limit",
  "provider-error",
  "sessions-working",
  "low-memory",
  "low-disk",
  "billing",
  "not-permitted",
  "folder-busy",
] as const;
export type WakeHold = (typeof WAKE_HOLDS)[number];
/**
 * How long a wake-up held as `not-permitted` waits before the owner is asked to look: what holds it may pass by
 * itself, and an offer that can't be made waits as long. The Team page's "Needs you" and the unattended check go by it.
 */
export const WAKE_LOOK_AFTER_MS = 10 * 60_000;

/** One wake-up: a short fixed message with this id. It never carries another agent's words. */
export interface TeamWake {
  id: string;
  run: string;
  /** The session woken, as "<agent>:<session id>". */
  recipient: string;
  /**
   * The events it stands for, oldest first. While it waits, a later event for the same recipient joins the list, and
   * one that no longer stands leaves it. It is cancelled only when none remain.
   */
  causes: WakeCause[];
  state: WakeState;
  hold: WakeHold | null;
  /** With `folder-busy`: the session whose turn it waits for, as "<agent>:<session id>". Null otherwise, and once that turn is over. */
  heldBy: string | null;
  /** With `usage-limit` or `provider-error`, and only then: when its session is asked again at the earliest. */
  askAgainAt?: number;
  /** The messaging journal's id for it, once a send was allowed. */
  messageId: string | null;
  createdAt: number;
  sentAt: number | null;
  /** With `uncertain`, and only then: when it went to the recipient's client, whether or not it arrived. */
  triedAt?: number;
  settledAt: number | null;
}

/** Why a run's leader isn't told of something its own list_tasks couldn't name (TeamTaskView.listed). */
export type LeaderUntold = "identity" | "role";

/** How a turn ended. `unknown` is kept as unknown: nothing later guesses a better word for it. */
export const TURN_ENDINGS = ["finished", "stopped", "error", "usage-limit", "interrupted", "unknown"] as const;
export type TurnEnding = (typeof TURN_ENDINGS)[number];

/** One turn of one session. No prompt or reply text is kept, and a record is dropped when file-change records are. */
export interface TurnRecord {
  id: number;
  /** The session, as "<agent>:<session id>". */
  session: string;
  startedAt: number;
  /** Null while the turn is open. */
  endedAt: number | null;
  /** Null while the turn is open. */
  ended: TurnEnding | null;
  /** Every task claim the session held active at any time during the turn, oldest first. Empty when it held none. */
  claims: string[];
  /** The checkout's branch and commit when the turn ended, when they could be read. */
  branch: string | null;
  commit: string | null;
}

// Headless runs (src/headless-runs.ts, docs/team-headless-runs.md): sessions a command started with one prompt and
// nobody at them. GET /api/v1/working-state/headless, all of them or one project's.
export const HEADLESS_SCHEMA = "headless-runs/1";
/** `unknown`: its last turn's end can't be told, or no turn of it is on record. Never shown as success. */
export const HEADLESS_STATES = ["active", "completed", "interrupted", "unknown"] as const;
export type HeadlessState = (typeof HEADLESS_STATES)[number];
export interface HeadlessRun {
  /** The session, as "<agent>:<session id>". */
  session: string;
  agent: string;
  title: string | null;
  /** The project its folder is shown under, and the workstream the Team page shows it in. Null: none. */
  project: string | null;
  workstream: string | null;
  /** The most any turn of it could do to its folder, by its own log. Null: the log didn't say, or wasn't read for it. */
  access: "read-only" | "write" | null;
  /** `review`: every turn of it could only read. Anything else is a `run`. */
  kind: "review" | "run";
  state: HeadlessState;
  /** How its last turn ended, as the turn records have it. Null while it is open, or when none is on record. */
  ended: TurnEnding | null;
  /** Turns on record: more than one where the run was resumed. */
  turns: number;
  startedAt: number | null;
  updatedAt: number | null;
  turnStartedAt: number | null;
  turnEndedAt: number | null;
}
export interface HeadlessRuns {
  schema: typeof HEADLESS_SCHEMA;
  runs: HeadlessRun[];
  /** Older ones beyond those listed. */
  more: number;
  /**
   * The sessions among `runs` whose place couldn't be read: they are in a project, and the Team page lists none of
   * them (a chat its client archived). Their `workstream` is null, which says nothing of where they were placed.
   */
  unplaced?: string[];
}

// Team autonomy (src/team-autonomy.ts, docs/team-autonomy.md): GET and POST /api/v1/working-state/autonomy.
export const REVIEWER_RULES = ["off", "any", "prefer-cross-provider", "require-cross-provider"] as const;
export type ReviewerRule = (typeof REVIEWER_RULES)[number];

export const AUTONOMY_ACTS = ["end-claim", "replace-worker", "offer-again", "appoint-reviewer", "replace-reviewer", "failover"] as const;
export type AutonomyActKind = (typeof AUTONOMY_ACTS)[number];

/**
 * Who may take over a run whose leader is gone. `listed`: only the sessions the owner listed as standby. `familiar`:
 * those first, then a session that knows the run's work (src/team-leadership.ts). Neither creates a session.
 */
export const SUCCESSION_RULES = ["listed", "familiar"] as const;
export type SuccessionRule = (typeof SUCCESSION_RULES)[number];

// Leadership eligibility (src/team-leadership.ts, docs/team-autonomy.md): GET /api/v1/working-state/leadership.
/** What leading a run asks of a session, the same whichever agent it is a session of. */
export const LEADERSHIP_REQUIREMENTS = ["open", "access", "scope", "tools", "identity", "free", "apart"] as const;
export type LeadershipRequirementId = (typeof LEADERSHIP_REQUIREMENTS)[number];
export interface LeadershipRequirement {
  id: LeadershipRequirementId;
  /** `unknown`: it can't be told now. That is no verdict on the session, and nobody is named by the engine on it. */
  state: "met" | "missing" | "unknown";
  /** One of the engine's own sentences: what is missing, or what couldn't be told. Empty where it is met. */
  says: string;
}
/** Whether one session could lead one run now. A reading: the write that gives a run checks again. */
export interface LeadershipEligibility {
  session: string;
  /** Every requirement is met. What the engine asks before it names anybody by itself. */
  eligible: boolean;
  requirements: LeadershipRequirement[];
}
export interface LeadershipView {
  project: string;
  /** The workstream the run is led for, or null for the whole project. */
  scope: string | null;
  run: string | null;
  /** The session that was asked about, where one was. */
  asked: LeadershipEligibility | null;
  /** The project's sessions that meet every requirement now, those that know the run's work first. */
  alternatives: Array<{ session: string; title: string | null; familiar: boolean }>;
}

/**
 * A handoff that waits: the run's leader is gone, something waits for it, and nobody leads in its place yet. Read by
 * the engine's own pass and kept in memory, so it is absent until a pass has looked and after the engine starts again.
 */
export interface LeaderHandoff {
  /** The session that leads and is gone, or has stopped. */
  leader: string;
  /** It is there, and has stopped: the policy says such a leader is replaced (AutonomyPolicy.replaceStopped). Left out for one that is gone. */
  stopped?: true;
  /** Since when a pass has found it gone without a pass between that found it there or couldn't tell; or since when it stopped. */
  since: number;
  /** When the pass that says all of this looked. What it says of each session is of that moment. */
  readAt: number;
  /** `grace`: the owner's grace time hasn't passed. `no-successor`: it has, and nobody could be named. */
  state: "grace" | "no-successor";
  /** Each session that was considered and not named, with what it lacks. */
  passedOver: Array<{ session: string; listed: boolean; lacks: LeadershipRequirement[] }>;
  /** Creating a new session to lead isn't something a policy can allow: the run waits for the owner. */
  fresh: "not-authorized";
  /**
   * Why nobody at all could be named, where that is so whoever is considered, for a workstream's run. `open-work`: the
   * leader has open offers or undecided reviews, which its designation's end would end, and the owner didn't allow
   * that. `role-changed`: the leader's role isn't the one the owner decided on, or no longer has the actions it had.
   */
  held?: "open-work" | "role-changed";
}

/**
 * The owner's word that a workstream's run may be handed on (docs/team-autonomy.md, "A workstream's run"). Without
 * it no policy hands such a run on, whatever its lists say: the handoff ends the scoped designation of the leader it
 * replaces, so it is allowed in so many words, for one role, with its consequence for what is open under that leader.
 */
export interface WorkstreamHandoff {
  /** The role the successor is given: the one the run's leader held when the owner decided. */
  role: string;
  /** The actions that role had then. A role that has others since is given to nobody under this. */
  actions: string[];
  /** Whether the handoff may end the offers and undecided reviews that are open under the leader it replaces. */
  endOpen: boolean;
}

/** A run's policy at one revision, as the owner wrote it. */
export interface AutonomyPolicy {
  run: string;
  revision: number;
  writtenAt: number;
  /** When it ends by itself. */
  until: number;
  /** The sessions that may be named in place of a worker that is gone, in the owner's order. Empty: none is. */
  workers: string[];
  reviewers: ReviewerRule;
  /** The sessions that may take over leading, in the owner's order. Empty: none is preferred. */
  standby: string[];
  /** Whether a session the owner didn't list may take over leading: one that knows the run's work, after the listed ones. */
  succession: SuccessionRule;
  /** For a workstream's run: the owner's word that it may be handed on, or null. A whole project's run needs none. */
  workstreamHandoff: WorkstreamHandoff | null;
  /**
   * Whether the claim of a worker that is gone may be ended, so that another can be named for its task. Off, a task a
   * gone worker holds waits for the owner or until the claim lapses by the project's own rule.
   */
  endGoneClaims: boolean;
  /**
   * Whether a session that is there but has stopped is replaced as one that is gone is (docs/team-autonomy.md, "A
   * session that stopped"): its provider stopped its last turns, or it was asked twice and did nothing. Off, only a
   * session that is gone is replaced, and one that stopped is waited for.
   */
  replaceStopped: boolean;
  graceMs: number;
  actsMax: number;
  /**
   * Review rounds the run's leader manages (docs/team-review-rounds.md). 0: off, so two change requests in a row wait
   * for the owner as they always did. 2 to 5: they don't, and after that many rounds in a row without measurable
   * progress the task is held for the leader, who may then ask an independent arbiter.
   */
  reviewRounds: number;
  /**
   * The most wake-ups of the project's coordinator this run pays for, over the whole run, each with one of its own
   * turns (docs/team-autonomy.md, "Waking the coordinator"). 0: off, so nobody is woken for what its leader asks.
   */
  coordinatorWakes: number;
  /**
   * The most wake-ups of arbiters its leader asked that this run pays for, over the whole run, each with one of its own
   * turns (docs/team-autonomy.md, "Waking an arbiter"). 0: off, so an arbiter reads a request when it next has a turn.
   */
  arbiterWakes: number;
  /**
   * Whether the run's leader may bring a task that is already under way in the run's part of the project into the
   * run, one at a time (docs/team-adoption.md). Off unless the owner says so. The task keeps its holder, its claim
   * and its reviews; one that is disputed stays where it is and is asked of the owner.
   */
  adoption: boolean;
  /**
   * Proactive reassignment (docs/team-reassignment.md): how many handoffs the run's leader may make under this
   * revision, to the sessions in `workers`. Only there where it is above 0, which no released Agent Connector lets a
   * policy say: without it, a task held by a worker that is there stays with it.
   */
  reassignments?: number;
  withdrawnAt: number | null;
}

/** Why the engine left a task where it was when a run's leader asked to adopt it. Fixed words: none is an agent's. */
export const ADOPTION_DISPUTES = [
  "scope",
  "other-run",
  "holder-outside",
  "holder-elsewhere",
  "own-task",
  "changes-requested",
  "awaits-confirmation",
  "held",
  "arbitration",
  "request-open",
  "reviewer-outside",
  "several-reviewers",
  "several-branches",
  "branch-of-another",
] as const;
export type AdoptionDispute = (typeof ADOPTION_DISPUTES)[number];

/**
 * A task a run's leader adopted under the owner's policy, or one it asked for that the engine left where it was for
 * the owner, from the run's own history. `session`: the leader that asked. `revision`: the policy revision it was
 * allowed under. `waits`: for one that was left, whether it still waits for the owner (the task is open, in no run,
 * and the run hasn't ended).
 */
export interface LeaderAdoption {
  outcome: "adopted" | "left";
  task: string;
  title: string | null;
  session: string | null;
  revision: number;
  at: number;
  reasons: AdoptionDispute[];
  waits: boolean;
}

/**
 * One handoff a run's leader made under the owner's policy (src/team-handoffs.ts): the task went from one session to
 * another of the owner's list, in one write. `reason` is the leader's own words. Where it stands is read from the task
 * as it is now: `pending` until the successor claims it (with what its offer waits for, or stopped at), `taken`, or
 * `over` once the task names somebody else, is no longer open, or its run's rules no longer hold.
 */
export interface TaskHandoff {
  handoff: string;
  run: string;
  task: string;
  request: string;
  /** The revision of the run's policy it was allowed under. */
  policy: number;
  by: string | null;
  from: string | null;
  /** The claim it ended, or null where the former worker held none. */
  claim: string | null;
  to: string | null;
  reason: string | null;
  at: number;
  state: "pending" | "taken" | "over";
  waits: string | null;
  stopped: string | null;
}

export interface AutonomyAct {
  seq: number;
  run: string;
  revision: number;
  kind: AutonomyActKind;
  task: string | null;
  detail: Record<string, unknown>;
  /** Why, in one of the engine's fixed sentences. Every act is the engine's: no agent's text is a reason. */
  reason: string;
  at: number;
}

/**
 * How what the owner allowed a run stands, in a few numbers, for a list of runs (TeamRunRecord.autonomy). `why` is
 * null while it allows something. Only `paused` passes by itself, when the owner resumes: the others are over.
 */
export interface AutonomyBrief {
  why: AutonomyView["why"];
  revision: number;
  until: number;
  actsUsed: number;
  actsMax: number;
}

/** Whether a session is there, by its own integration's word: `unknown` where that can't be told now. */
export type SessionPresence = "here" | "gone" | "unknown";

/** Who leads a run, and whether that session was there when it was asked at `readAt`. */
export interface RunLead {
  session: string;
  designation: string;
  presence: SessionPresence;
  readAt: number;
}

/**
 * Whom a run would pass to if its leader were gone, read at `readAt` by the helpers the handover itself uses. It
 * decides nothing: the handover asks everything again when its time comes.
 */
export interface SuccessionReading {
  readAt: number;
  /** Why it passes to nobody: `nobody-named`, or `workstream-word` where the owner gave no word for this workstream's run. */
  off: "nobody-named" | "workstream-word" | null;
  /** For a workstream's run that may pass: why nobody at all could be named now (LeaderHandoff.held), or null. */
  held: NonNullable<LeaderHandoff["held"]> | null;
  /**
   * In the order they are tried: the owner's standbys in the owner's order (`listed`), then sessions that know the
   * work, where the policy says so. The first that is `here` and lacks nothing would be named.
   */
  order: Array<{ session: string; listed: boolean; presence: SessionPresence; lacks: LeadershipRequirement[] }>;
}

/** What the owner's page reads of a run's autonomy. */
export interface AutonomyView {
  run: string;
  /** The newest revision, standing or not, or null when none was ever written. */
  policy: AutonomyPolicy | null;
  /** Whether it allows anything at this moment, and if not, the first reason why. */
  stands: boolean;
  why: "none" | "withdrawn" | "expired" | "run-ended" | "paused" | "acts-used" | null;
  actsUsed: number;
  acts: AutonomyAct[];
  /** Who leads, asked when this was read. Null: nobody does. Absent once the run has ended, and where it wasn't asked. */
  leads?: RunLead | null;
  /** Whom the run would pass to. Only with a policy that wasn't withdrawn and isn't past its time. */
  succession?: SuccessionReading;
  /** Only while the run's leader is gone and its handoff waits. */
  handoff?: LeaderHandoff;
  /**
   * Only for a workstream's run that is led: what a handoff of it would give and end, for the owner to allow or not.
   * The role is the one its leader holds now. A reading: the policy says whether it is allowed.
   */
  scoped?: { workstream: string; role: string; label: string; actions: string[] };
  /** What the run's leader adopted and what was left for the owner, oldest first. Absent where there is none. */
  adoptions?: LeaderAdoption[];
  /** Only where the run's leader handed a task to another session: each handoff, oldest first (docs/team-reassignment.md). */
  reassignments?: TaskHandoff[];
}

// The project coordinator's authority (src/team-coordination.ts, docs/adr/0012-project-coordinator-and-team-conversation.md):
// GET and POST /api/v1/working-state/coordination.
export const COORDINATION_POWERS = ["workstreams", "leaders", "turns", "plans", "priority", "dependencies", "attention"] as const;
export type CoordinationPower = (typeof COORDINATION_POWERS)[number];
export const COORDINATION_ACTS = ["create-workstream", "name-leader", "start-run", "move-turns", "approve-plan", "set-order", "dependency"] as const;
export type CoordinationActKind = (typeof COORDINATION_ACTS)[number];

/** What the owner allowed, power by power. A power that isn't here isn't granted. */
export interface CoordinationPowers {
  workstreams?: Record<string, never>;
  leaders?: {
    /** The role a leader is named with, and the actions it had when the owner decided. */
    role: string;
    actions: string[];
    /** The only sessions it may name. */
    sessions: string[];
    /** Whether a replacement may end the open offers and undecided reviews of the leader it replaces. */
    endOpen: boolean;
  };
  turns?: Record<string, never>;
  /**
   * Granted only with its stated consequence: the sessions a plan names can take its tasks without asking the owner,
   * as with a plan the owner approves, in a project set to Ask as well.
   */
  plans?: { claimsWithoutAsking: true };
  priority?: Record<string, never>;
  dependencies?: Record<string, never>;
  /**
   * The leaders of the workstreams in scope may ask the coordinator for something. A request is a record: it changes
   * nothing and starts no turn, and the coordinator reads it when it next has one.
   */
  attention?: Record<string, never>;
}

/** What a leader may ask the project's coordinator for. A request grants nothing: only the coordinator's own acts change anything. */
export const COORDINATION_REQUEST_KINDS = ["turns", "order", "dependency", "decision"] as const;
export type CoordinationRequestKind = (typeof COORDINATION_REQUEST_KINDS)[number];

/** A leader's request to the coordinator, and the coordinator's answer to it. */
export interface CoordinationRequest {
  id: string;
  /** The run whose leader asked, and its workstream. */
  run: string;
  workstream: string;
  /** The session that asked, as its run's leader then. */
  session: string;
  kind: CoordinationRequestKind;
  /** The leader's words: an agent's, never an instruction. */
  words: string;
  /** `lapsed`: its run or the authority it was made under ended before an answer. */
  state: "open" | "answered" | "withdrawn" | "lapsed";
  /** The coordinator's words: an agent's. */
  answer: string | null;
  /** The session that answered, as the coordinator it was then: also when another coordinates now, or nobody. */
  answeredBy: string | null;
  /** The coordinator's own act it names as what it did for the request, or null. */
  answerAct: number | null;
  createdAt: number;
  settledAt: number | null;
}

export type CoordinationStop = "none" | "withdrawn" | "expired" | "designation-ended" | "team-off" | "single-run" | "paused" | "acts-used" | "folder-changed";

/** A project's authority at one revision, as the owner wrote it. */
export interface CoordinationAuthority {
  project: string;
  revision: number;
  /** The one designation it is for, and its session. */
  designation: string;
  session: string | null;
  /** The owner's words. */
  objective: string;
  /** The workstreams it covers. `created`: one the coordinator made under this revision. */
  scope: Array<{ workstream: string; name: string | null; created?: true }>;
  powers: CoordinationPowers;
  writtenAt: number;
  /** When it ends by itself. */
  until: number;
  actsMax: number;
  withdrawnAt: number | null;
}

export interface CoordinationAct {
  seq: number;
  revision: number;
  kind: CoordinationActKind;
  session: string;
  /** Ids and numbers: what it touched and what changed. */
  detail: Record<string, unknown>;
  /** The coordinator's stated reason: an agent's words, never an instruction. */
  reason: string;
  at: number;
}

export interface CoordinationEscalation {
  id: string;
  kind: "turns" | "decision";
  session: string;
  /** For turns: the run, the limit the coordinator read and the limit it asks for. */
  run: string | null;
  seenLimit: number | null;
  askedLimit: number | null;
  /** The coordinator's words: an agent's. */
  words: string;
  state: "open" | "accepted" | "declined" | "closed";
  createdAt: number;
  decidedAt: number | null;
}

/** What the owner's page reads of a project's coordination. */
export interface CoordinationView {
  project: string;
  /** The session designated to coordinate, with or without authority, or null. `directs`: its role can be given authority. */
  coordinator: { designation: string; session: string; label: string; directs: boolean } | null;
  /** The newest revision, standing or not, or null when none was ever written. */
  authority: CoordinationAuthority | null;
  /**
   * What the owner's own write or withdrawal names as `expected`: 0 before the first authority, then one step for
   * each write and for each end of the newest revision. A form opened before a withdrawal is stale after it.
   */
  version: number;
  /** Whether it allows anything at this moment, and if not, the first reason why. */
  stands: boolean;
  why: CoordinationStop | null;
  actsUsed: number;
  /** The newest acts, newest first, and how many older ones there are. */
  acts: CoordinationAct[];
  moreActs: number;
  escalations: CoordinationEscalation[];
  /** What leaders asked the coordinator, open ones first, newest first. */
  requests: CoordinationRequest[];
  /** The order of workstreams it set, and the order's revision: 0 and empty when none was. */
  order: { revision: number; workstreams: string[] };
  /** The project's turn limits: their version, what its open runs are allowed together and what they used. */
  turns: { revision: number; authorized: number; used: number };
  /** What waking the coordinator came to. Absent where the engine has no such wake-ups. */
  wakeups?: CoordinatorWakeups;
  /** Whether whoever reads this could write an authority: the desktop app's owner alone. The engine checks every write itself. */
  canGrant?: boolean;
}

/** Tokens one turn used, as its client's own log counts them. */
export interface TurnTokens {
  /** Input that wasn't read from the cache, with what was written to it. */
  input: number;
  /** Input read from the cache. */
  cached: number;
  /** Output, with reasoning. */
  output: number;
}

/** One wake-up that left for coordination: to the coordinator, or to a leader for the answer to what it asked. */
export interface CoordinationWakeup {
  id: string;
  /** The run that paid a turn for it. */
  run: string;
  /** Whether it told a leader the answer to what it asked. Otherwise it went to the coordinator. */
  answer: boolean;
  reasons: WakeReason[];
  state: WakeState;
  at: number;
  /** What the turn it started used. Null where that isn't known: no such turn is recorded, or its client reports no usage. */
  tokens: TurnTokens | null;
}

/**
 * What waking the coordinator came to (GET /api/v1/working-state/coordination): how often, and the tokens it used.
 * Read from the wake-ups, the turn records and the usage the agents' own logs report. What isn't known is counted as
 * not measured, never as zero.
 */
export interface CoordinatorWakeups {
  /** The project's runs that haven't ended and whose policy pays for some now, or that paid for one. */
  runs: Array<{
    run: string;
    workstream: string;
    /** How many the owner allows this run now. 0: off, withdrawn or past its time. */
    allowed: number;
    /** How many it paid for. One that definitely didn't arrive isn't counted. */
    used: number;
    /** Decisions waiting to be told, and why the wake-up for them waits. */
    waiting: number;
    hold: WakeHold | null;
  }>;
  /** Everything in the last `hours` hours. */
  hours: number;
  /** Wake-ups to the coordinator, and to leaders for an answer. */
  coordinator: number;
  leaders: number;
  /** The sums over those that could be measured, and how many couldn't. */
  tokens: TurnTokens;
  unmeasured: number;
  /** Decisions that were shown in a turn the session had anyway, or beside another: no wake-up was paid for them. */
  withoutWake: number;
  /** The newest, newest first. */
  recent: CoordinationWakeup[];
}

// The consolidated report (src/team-report.ts, docs/team-report.md): GET /api/v1/working-state/report?project=&hours=.
export const TEAM_REPORT_SCHEMA = "team-report/1";
export interface TeamReportTask {
  task: string;
  key: string;
  title: string;
  status: string;
  /** The session that holds it, proposed it or is named to do it. */
  worker: string | null;
  reviewer: string | null;
  /** How often a counting review sent it back. */
  sentBack: number;
  approved: boolean;
  completed: { by: "rule" | "owner"; at: number } | null;
  needsOwner: NeedsOwnerReason[];
  /** `why`: what stands behind it, where the engine names that, such as the criterion an approval can't complete it over. */
  listed: { reason: string; at: number; why?: string } | null;
  /** Whose step a held task waits for (TeamTaskView.hold): only `with-owner` waits for the owner. */
  heldWith?: HeldWith;
  /** The blocking findings its counting reviews raised, and what became of them. Left out where none was raised. */
  findings?: ReviewFindings;
  background?: { kind: string; note: string; until: number };
}
/**
 * How many blocking findings a task's reviews raised, how many a later verdict no longer raised, and how many an
 * arbiter dismissed. What is left of them is open. A finding has no identity of its own, so those that name the same
 * criterion, or none, are told apart by their number only.
 */
export interface ReviewFindings {
  raised: number;
  closed: number;
  dismissed: number;
}
/** What the sessions of one agent reported to have used. `unmeasured`: how many of them took a turn and reported nothing. */
export interface AgentTokens extends TurnTokens {
  agent: string;
  sessions: number;
  unmeasured: number;
}
export interface TeamReportRun {
  run: string;
  /** The workstream the run was started for. Null: the whole project's run. */
  workstream: { id: string; name: string | null } | null;
  /** The words the run was started with, and whose they are. */
  goal: string;
  goalBy: GoalBy;
  state: TeamRunState;
  reason: TeamRunEndReason | null;
  startedAt: number;
  endedAt: number | null;
  /** Everyone who led it, oldest first. More than one: the owner or a failover changed its leader. */
  leaders: Array<{ session: string | null; from: number; until: number | null }>;
  turns: { used: number; limit: number };
  policy: { stands: boolean; why: string | null; until: number; actsUsed: number } | null;
  tasks: TeamReportTask[];
  /**
   * What the engine did in the stretch without asking, under the run's policy. Each `reason` is one of the engine's
   * fixed sentences, never an agent's text, so it names no session.
   */
  acts: Array<{ kind: string; task: string | null; reason: string; detail: Record<string, unknown>; at: number }>;
  stalls: number;
  /** The turns of its sessions in the stretch that neither finished nor were stopped by you, by how they ended. */
  unfinished?: Partial<Record<TurnEnding, number>>;
  /**
   * What its sessions reported to have used while it was open in the stretch, by agent: all their work in that time,
   * the run's or not. Not in an agent's report.
   */
  tokens?: AgentTokens[];
}
export interface TeamReport {
  schema: typeof TEAM_REPORT_SCHEMA;
  project: string;
  from: number;
  to: number;
  /** Every run that was open at any time in the stretch, newest first. */
  runs: TeamReportRun[];
  moreRuns: number;
  totals: { runs: number; ended: number; tasks: number; done: number; sentBack: number; turnsUsed: number; acts: number; stalls: number };
  /** What the owner can act on: tasks that aren't done and are marked or listed for the owner, with why. */
  forOwner: Array<{ run: string; task: string; key: string; title: string; reasons: string[] }>;
  /** Runs that go no further until the owner acts: paused, or with every turn of their limit used and work left. */
  held: Array<{ run: string; why: "turn-limit" | "paused" }>;
  /**
   * What else stops a run that hasn't ended now: the unattended check's own lines (OvernightLine), without those that
   * `held`, `forOwner` and the run's policy line say already. `lines` is null where the check couldn't be read. The
   * whole is null in an agent's report: no agent is told of it.
   */
  stops: Array<{ run: string; lines: Array<Pick<OvernightLine, "id" | "says" | "can" | "keys" | "session">> | null }> | null;
  /**
   * Where runs that haven't ended touch each other. `sessions`: a session with a part in more than one of them, as the
   * leader or as the session named to do or to review a task that isn't done. `dependencies`: a task that waits for a
   * task of another run in the report. `on.stopped`: the task it waits for isn't done and that task's run goes no
   * further by itself, so the wait is a conflict somebody has to resolve.
   */
  shared: {
    sessions: Array<{ session: string; runs: string[] }>;
    dependencies: Array<{
      run: string;
      task: string;
      key: string;
      on: { run: string; task: string; key: string; status: string; stopped?: "paused" | "ended" | "turn-limit" };
    }>;
  };
  /** Headless runs in the project that were written to in the stretch, by state. */
  headless: { reviews: Record<HeadlessState, number>; runs: Record<HeadlessState, number> };
  /** The same as text, in fixed wording. */
  text: string;
}

// The readiness check for leaving a run unattended (src/team-overnight.ts, docs/team-overnight.md):
// GET /api/v1/working-state/overnight?run=. A reading of what the engine's own rules say now. It allows nothing.
export const OVERNIGHT_SCHEMA = "team-overnight/1";
/**
 * When a line would stop the run, and the order the lines are in: `now` holds at this moment; `at` comes at a known
 * time (earliest first); `if` stops the run only if something happens that nobody can foretell; `unknown` couldn't be
 * determined, and is never read as fine; `holds` was looked at and stops nothing.
 */
export const OVERNIGHT_WHEN = ["now", "at", "if", "unknown", "holds"] as const;
export type OvernightWhen = (typeof OVERNIGHT_WHEN)[number];
export const OVERNIGHT_PARTS = ["run", "policy", "turns", "leading", "tasks", "reviews", "workers", "waits", "sessions", "coordination"] as const;
export type OvernightPart = (typeof OVERNIGHT_PARTS)[number];
export interface OvernightLine {
  /** The condition, as a code: the same cause has the same code every time. */
  id: string;
  part: OvernightPart;
  when: OvernightWhen;
  /** What is so, in the engine's fixed wording. Where the morning report says the same cause, in the report's own words. */
  says: string;
  /** What the owner can do about it. Empty for a line that stops nothing. */
  can: string;
  /** With `at`: when it comes. */
  at?: number;
  /** The tasks it is about, by their keys in the run. */
  keys?: string[];
  /** The session it is about. Left out for a reader that isn't told of the session, and in a leader's read. */
  session?: string;
  /** Whether the run's leader can do something about it itself, so that its own status names it. */
  leader: boolean;
}
export interface OvernightReadiness {
  schema: typeof OVERNIGHT_SCHEMA;
  run: string;
  /** When it was read. Everything in it is as of then: nothing is watched afterwards. */
  at: number;
  /** When the run's policy ends by itself, or null where none stands: the time the run is left to itself until. */
  window: number | null;
  /** How many of the run's tasks aren't done. How long they take is never estimated. */
  open: number;
  /**
   * Whether the run would go on by itself as things are: `no` when something stops it now, `unknown` when nothing
   * does and something couldn't be determined, `yes` otherwise. A `yes` promises nothing: every act is decided when
   * it is made.
   */
  goesOn: "yes" | "no" | "unknown";
  /** The line that stops it first, or null with none that stops it now or at a known time. */
  first: OvernightLine | null;
  /** In the order they would stop the run. */
  lines: OvernightLine[];
  /** One fixed sentence on what this is. */
  note: string;
}

// Session organization (src/organize.ts, docs/adr/0008-session-organization.md): a project's workstreams and every top
// session the Workbench shows in it, for the owner's Team page and Workbench. It reads the same whatever `policy` is.
export const ORGANIZATION_SCHEMA = "organization/1";
/** What an automatic place rests on: the tasks it held or is assigned, its own word, the leader's, a cited PR, its worktree. */
export const PLACE_GROUNDS = ["records", "session", "lead", "reference", "worktree"] as const;
export type PlaceGround = (typeof PLACE_GROUNDS)[number];
/** Why a suggestion waits for the owner. */
export const PLACE_WAITS = ["suggest", "same-evidence", "returned", "name", "limit", "trust"] as const;
export type PlaceWait = (typeof PLACE_WAITS)[number];
/** What a session's client lets it do here, by the tools it declares. Not a permission. */
export type SessionAbility = "claim" | "review" | "plan" | "organize";

export interface OrganizedWorkstream {
  id: string;
  name: string;
  /** One line. "" when nobody gave one. */
  purpose: string;
  hiddenFromAgents: boolean;
  /** Who made it: the owner, by hand or by approving a plan, or session organization. */
  madeBy: "owner" | "organization";
  tasks: { total: number; done: number; blocked: number; review: number };
}
export interface SessionPlace {
  /** Null: in no workstream (the project's general group, or Unassigned). */
  workstream: string | null;
  /** `owner`: by hand. `checkout`: a bound checkout. `work`: what it works on now. Otherwise an automatic place's ground. */
  by: "owner" | "checkout" | "work" | PlaceGround | null;
  /** One sentence for the owner. Null for what needs none. */
  why: string | null;
  at: number | null;
  /** The automatic place that can be undone. Null for every other kind. */
  id: string | null;
}
export interface OrganizedSession {
  session: string;
  agent: string;
  title: string | null;
  model: string | null;
  state: SessionView["state"];
  /** Whether it takes messages now. */
  reachable: boolean;
  updatedAt: number | null;
  /** Sessions that work for it, at any depth. They are shown with it. */
  children: number;
  can: SessionAbility[];
  purpose: string | null;
  /** Whose words the purpose is. */
  purposeBy: "session" | "lead" | null;
  place: SessionPlace;
  /** Workstreams it takes part in beside its place. */
  also: Array<{ workstream: string; as: "work" | "review" | "lead" | "part" }>;
  roles: Array<{ role: string; label: string /** Null: the whole project. */; workstream: string | null }>;
  /** What it works on now, or is assigned. */
  /** What it holds, reviews or is named for now. `offer`: it was offered the task and hasn't answered. */
  tasks: Array<{ id: string; title: string; workstream: string | null; as: "work" | "review" | "offer"; column: BoardColumn }>;
  /** The newest thing it reported on a task of this project. */
  progress: { at: number; text: string } | null;
  blocker: string | null;
  /** Reviews it has taken and not decided. */
  pendingReviews: number;
}
export interface WaitingPlace {
  id: string;
  session: string;
  /** An existing workstream, or `create`. */
  workstream: string | null;
  create: { name: string; purpose: string } | null;
  by: PlaceGround;
  why: string;
  waits: PlaceWait;
  at: number;
}
export interface PlaceChange {
  id: string;
  at: number;
  session: string;
  from: string | null;
  to: string;
  by: PlaceGround;
  /** The session whose word it was. Null: the engine, from its records. */
  author: string | null;
  approved: boolean;
  /** How it ended since, if it did. */
  ended: "moved" | "undone" | "reassigned" | "owner" | "checkout" | "archived" | "folder" | null;
}
/** GET /api/v1/working-state/organization?project= */
export interface Organization {
  schema: typeof ORGANIZATION_SCHEMA;
  project: string;
  policy: OrganizeMode;
  /** Goes up with every change organization makes. `undo` of "all" names the one that was shown. */
  revision: number;
  at: number;
  /** The session that leads the project's Team, if one does. */
  leader: string | null;
  workstreams: OrganizedWorkstream[];
  sessions: OrganizedSession[];
  waiting: WaitingPlace[];
  recent: PlaceChange[];
  /** Every automatic place that stands, also those `recent` and `sessions` no longer have. */
  standing: number;
  /** How many sessions are in a workstream, and how many of them automatically, those that aren't listed too. */
  placed: { all: number; automatic: number };
  /** Sessions of the project beyond those listed. */
  moreSessions: number;
}
/** An automatic place that stands, whatever its project's setting is now. */
export interface AutomaticPlace {
  id: string;
  session: string;
  project: string;
  workstream: string;
  by: PlaceGround;
  why: string;
  at: number;
}
/** GET /api/v1/working-state/organization without a project: the automatic places of all, for the Workbench's grouping. */
export interface AutomaticPlaces {
  schema: typeof ORGANIZATION_SCHEMA;
  revision: number;
  places: AutomaticPlace[];
  /** How many suggestions wait for the owner in each project that has any. */
  waiting: Array<{ project: string; count: number }>;
}
/** POST /api/v1/working-state/organization */
export type OrganizationRequest =
  | { project: string; action: "approve" | "decline"; ids: string[] }
  | { project: string; action: "undo"; ids: string[] }
  | { project: string; action: "undo"; ids: "all"; revision: number };
export interface OrganizationResult {
  done: number;
  /** What wasn't done, and why, in words for the owner. */
  skipped: Array<{ id: string; reason: string }>;
  /** What the owner should know of what was done. */
  notes: string[];
}

/**
 * Why a folder a session works in couldn't be looked at before a task is offered to it or completed there, with the
 * folder that was looked at (its checkout's root):
 * - `too-many-entries`: it holds more files and folders than a look may read (`limit`), outside what a look passes by:
 *   dependency folders, build output, caches, and checkouts of their own inside it. `most`: of what it had read when
 *   it stopped, the folder right inside it that held the most, with how many (null when none held any). `nested`: the
 *   checkouts inside it that it had passed by until then.
 * - `too-slow`: a step took longer than it may (`ms`): reading the folder (`files`), the snapshot's own git command
 *   (`snapshot`), or git's list of tracked files (`git`). `wait`: nothing failed, but the last offer waited `ms` for a
 *   look at the folder that wasn't over then, and no offer has been made on a look there since.
 * - `unreadable`: a folder inside it couldn't be read (`path`, from the folder; `error`: the system's code).
 * - `snapshot-failed`: git couldn't take the snapshot, for another reason than time (`error`: what git said).
 * - `failed`: the look failed for another reason (`error`: its first line, or what git said).
 * - `unplaced`: which project the folder is in couldn't be read.
 */
export type TeamFolderBlocker = { folder: string } & (
  | { code: "too-many-entries"; limit: number; nested: number; most: { path: string; entries: number } | null }
  | { code: "too-slow"; step: "files" | "snapshot" | "git" | "wait"; ms: number }
  | { code: "unreadable"; path: string; error: string }
  | { code: "snapshot-failed"; error: string }
  | { code: "failed"; error: string }
  | { code: "unplaced" }
);
