// What the Team page shows, as one answer from the engine: `GET /api/v1/team/projects/:project` (proposed; the
// engine lane serves it). Types only, built from the Team records in src/api-types.ts and what the board already
// reports, so this file can move into src/api-types.ts unchanged when the route is built.
//
// Everything an agent wrote (a leader's words, an update, a blocker's reason) is that agent's report: the page shows
// it as inert text beside who said it, and decides nothing from it.
import type { BoardColumn, NeedsOwnerReason, TeamMode, TeamPlan, TeamRun, TeamWake, TurnEnding, TurnRecord } from "../../src/api-types.ts";

export const TEAM_PAGE_SCHEMA = "team-page/1";

/** One session in the project, as the page names it. */
export interface TeamSession {
  /** "<agent>:<session id>". */
  session: string;
  agent: string;
  agentName: string;
  title: string | null;
  /** Listed by its agent now. The engine never opens a closed session: the page offers Open. */
  open: boolean;
  /** In the middle of a turn now. */
  working: boolean;
  /** How far its identity is proven, or null when it hasn't been checked. */
  trust: "corroborated" | "routing" | null;
}

/** The designation that leads the run, or with no run, the one that would. */
export interface TeamLeader {
  designation: string;
  session: string;
  /** The actions the designation was made with. One made before Team lacks the newer ones until the owner appoints it again. */
  actions: string[];
}

export interface TeamWorkstream {
  id: string;
  name: string;
  purpose: string | null;
  /** The owner's "Hide from agents" mark: a leader never sees this name. */
  hiddenFromAgents: boolean;
  /** Turns this run has used on its tasks, where the engine can tell. */
  turns: number | null;
}

/** What a worker says of one criterion. */
export type CriterionClaim = "in-progress" | "met" | "not-applicable";
/** What a reviewer found for one criterion. */
export type CriterionFinding = "confirmed" | "not-met";

/** One acceptance criterion of a task, with what its worker reported and what its reviewer found. */
export interface TeamCriterion {
  text: string;
  /** The worker's latest report on it, or null when it has reported nothing. */
  worker: CriterionClaim | null;
  /** The latest counting review of it, or null when none has looked. */
  reviewer: CriterionFinding | null;
}

export interface TeamTask {
  id: string;
  title: string;
  objective: string;
  workstream: string | null;
  column: BoardColumn;
  /** The task's revision now, and the one the owner approved (`TeamRunTask.revision`). When they differ, the Team rules don't apply to it. */
  revision: number;
  approvedRevision: number;
  dependencies: string[];
  /** Sessions, by their key in `sessions`. */
  holder: string | null;
  reviewer: string | null;
  /** Why it waits for the owner's own confirmation. Empty when a counting, approving review may complete it. */
  needsOwner: NeedsOwnerReason[];
  criteria: TeamCriterion[];
  /** The holder's reason for being blocked. Agent-reported. */
  blocker: string | null;
  /** Whether a completion proposal waits, and the latest counting verdict on it. */
  proposal: { id: string; verdict: "approved" | "changes-requested" | null } | null;
  /** How the holder's last turn ended, `running` while one is open, or null when none is recorded. */
  lastTurn: TurnEnding | "running" | null;
}

/** One line of the one conversation with the leader, oldest first. */
export type TeamEntry =
  | { kind: "owner"; id: string; at: number; text: string }
  /** The leader's own words. Agent-reported. */
  | { kind: "leader-said"; id: string; at: number; session: string; workstream: string | null; text: string }
  /** A worker's or reviewer's report. `summary` is its report summary; `original` the reply it came with. Agent-reported. */
  | { kind: "update"; id: string; at: number; session: string; task: string | null; workstream: string | null; summary: string | null; original: string | null }
  /** The owner named another leader. What came before stays in the conversation. */
  | { kind: "leader-changed"; id: string; at: number; to: string }
  /** Something Agent Connector did or recorded, in its own fixed words. */
  | { kind: "run"; id: string; at: number; event: "started" | "paused" | "resumed" | "limit-reached" | "plan-approved" | "plan-declined" | "ended" };

/** What the owner should know about a plan before deciding it. The page words each code; `subject` names what it is about. */
export interface PlanWarning {
  code: "name-conflict" | "reviews-advisory" | "routing-worker" | "billing-held";
  subject: string;
}

/** A permission one of the run's sessions waits for, answered in that session's own conversation. */
export interface TeamPermission {
  id: string;
  session: string;
  task: string | null;
  /** What it asks for, in Agent Connector's words (a tool's name), never the agent's. */
  title: string;
}

export interface TeamPageData {
  schema: typeof TEAM_PAGE_SCHEMA;
  at: number;
  project: string;
  team: TeamMode;
  /** Pause all, for the whole app. */
  pausedAll: boolean;
  /** The project's run that hasn't ended, or its latest ended one, or null when it never had one. */
  run: TeamRun | null;
  leader: TeamLeader | null;
  /** Sessions of this project the owner may choose as leader, each also in `sessions`. */
  candidates: string[];
  sessions: TeamSession[];
  workstreams: TeamWorkstream[];
  /** The run's plan revisions, oldest first. */
  plans: Array<{ plan: TeamPlan; warnings: PlanWarning[] }>;
  /** The run's tasks. */
  tasks: TeamTask[];
  conversation: TeamEntry[];
  /** The run's wake-ups that are waiting, uncertain or unanswered. */
  wakes: TeamWake[];
  /** Turns of the run's sessions that are open or didn't finish. */
  turns: TurnRecord[];
  permissions: TeamPermission[];
  /** Agents whose deliveries billing would refuse now (Subscription Only), with why. */
  billingHeld: Array<{ agent: string; agentName: string; reason: string }>;
}

/** What the owner can change from the page. Each is one `POST /api/v1/team/…` (web/src/team-source.ts). */
export type TeamAction =
  | { action: "pause-all"; paused: boolean }
  | { action: "start-run"; project: string; goal: string; turnLimit: number; leader: string }
  | { action: "run"; run: string; change: "pause" | "resume" | "stop" }
  | { action: "turn-limit"; run: string; turnLimit: number }
  /** Names a session as leader: the engine designates it and, with a run, makes it that run's leader. */
  | { action: "choose-leader"; project: string; session: string }
  | { action: "plan"; plan: string; revision: number; decision: "approve" | "decline" }
  /** The owner approves a run's task as it now stands, after it changed: the Team rules apply to it again. */
  | { action: "task-revision"; task: string; revision: number }
  /** An uncertain wake-up holds later ones to its recipient until that session reads its tasks or the owner dismisses it. */
  | { action: "wake"; wake: string; decision: "dismiss" };
