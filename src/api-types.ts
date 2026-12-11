// Public session and request types for clients of the local API.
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
      launchProfile: string;
      taskMs: number;
      profile: string | null;
      epoch: string | null;
      collection: { id: string; name: string; audience: string; includeNew: boolean; classified: string[] } | null;
      active: { unit: string; enrollment: string } | null;
      /** Whether this engine's launch profile offers the unverified observation tool. */
      observations: boolean;
    };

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
  sharedCollection: string | null;
  id: string;
  item: string;
  predecessor: string | null;
  digest: string;
  body: string;
  grounds: string | null;
  observedAt: number;
}

export type ReplyFooter =
  | { kind: "composer"; queuesWhileWorking?: boolean; takenNote?: string }
  | { kind: "ended"; title: string; resumeCli: string }
  | { kind: "offline" | "readonly"; title: string; help?: Array<string | { code: string }> };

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
  key: string;
  agent: string;
  sessionId: string;
  title: string | null;
  cwd: string | null;
  client: string | null;
  startedAt: number | null;
  updatedAt: number | null;
  state: LiveState;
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

export type RequestKind = "permission" | "question" | "plan";

export interface Question {
  question: string;
  header?: string;
  options: Array<{ label: string; description?: string }>;
  multiSelect: boolean;
}

/** A message between agents held for the user's first-contact approval (GET /api/v1/messages/held). */
export interface HeldMessageView {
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
  plan?: string;
  /** The rule "Always allow" would add, as Claude Code writes it, e.g. Bash(npm test:*). */
  alwaysRule?: string;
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

// Shared Working State (src/working-state.ts): task records and the read-only planning board.
export const TASK_SCHEMA = "task/1";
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
}

export interface TaskRecord extends TaskInput {
  schema: typeof TASK_SCHEMA;
  revision: number;
  createdAt: number;
  updatedAt: number;
}

export type BoardColumn = "ready" | "waiting" | "in_progress" | "blocked" | "done" | "cancelled";
export const BOARD_COLUMNS: BoardColumn[] = ["ready", "waiting", "in_progress", "blocked", "done", "cancelled"];

export interface BoardTask extends TaskRecord {
  column: BoardColumn;
  /** Dependencies not yet done, in the record's order. A cancelled dependency stays unmet. */
  waitingOn: string[];
  /** Tasks that list this one as a dependency. */
  dependents: string[];
}

export interface Board {
  schema: "board/1";
  /** When the projection was made. */
  at: number;
  tasks: BoardTask[];
  counts: Record<BoardColumn, number>;
}
