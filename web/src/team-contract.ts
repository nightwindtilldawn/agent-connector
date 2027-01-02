// The Team page's shapes (docs/team.md, "The Team page"), types only.
//
// Three groups. What the engine's owner routes answer (src/server.ts: working-state/runs, /plans and /wakes),
// written again here because the page doesn't import engine modules: test/team-requests.test.ts holds them to the
// engine's own types and answers. What the page can ask the engine to change, as the exact request bodies. And what
// the page draws, composed from those answers and the board by web/src/team-compose.ts.
//
// Everything an agent wrote (a leader's words, an update, a blocker's reason) is that agent's report: the page shows
// it as inert text beside who said it, and decides nothing from it.
import type {
  AgentWriteMode,
  Board,
  BoardColumn,
  CompletionReport,
  CoordinationView,
  DesignationCandidate,
  LiveState,
  NeedsOwnerReason,
  Organization,
  OrganizationRequest,
  OrganizeMode,
  PlanProposal,
  ProgressReport,
  ProjectUpdates,
  RequestKind,
  BackgroundEvent,
  ScopeRequest,
  TaskEvidence,
  TeamMode,
  TeamPlan,
  TeamRun,
  TeamRunRecord,
  TeamRunTask,
  TeamTaskView,
  TeamUpdates,
  TeamWake,
  TurnRecord,
  WakeCause,
} from "../../src/api-types.ts";
import type { ConversationItem } from "./api.ts";
import type { ReportedTask } from "./report-view.ts";
import type { SeenActivity } from "./team-activity.ts";

// ---- what the engine answers ----

/** The engine's condition on a delivery. A new epoch invalidates even a change away and back to the same leader. */
export interface TeamTarget {
  project: string;
  scope: string | null;
  run: string | null;
  designation: string | null;
  session: string | null;
  epoch: number;
}

export interface TeamExecution {
  mode: "single" | "workstreams";
  revision: number;
  targets: TeamTarget[];
  unresolved?: Array<{ id: string; session: string; run: string | null; sentAt: number; unplaced?: number }>;
}

/** GET /api/v1/working-state/runs?project=…&scoped=1 */
export interface TeamRunsAnswer {
  execution?: TeamExecution;
  /** What the project's open runs may use together, and the version of that. An earlier engine doesn't say. */
  turns?: { revision: number; authorized: number };
  /** Pause all, for the whole app. */
  pausedAll: { paused: boolean; at: number };
  /** The agents whose sessions aren't given the tool that proposes a plan, by id. An earlier engine doesn't say. */
  planless?: string[];
  /**
   * Newest first. `leaderLacks`: the Team actions the run's leader designation doesn't grant. What the engine reads of
   * a run beside its state (TeamRunRecord, and `work` and `planBlocked`) is missing from one built before it: the page
   * then says what it can't know. `work`: where each task stands with the engine, and what the owner can do about it.
   * `planBlocked`: why no plan can be asked of the run's leader, or null. `planStalled`: the leader's session, when it
   * was asked for a plan twice and ended its turns without one, or null.
   */
  /** Every run with something that waits for the owner is in it, however many came after. */
  runs: Array<
    TeamRun & {
      tasks: TeamRunTask[];
      leaderLacks: string[];
      latestPlan?: Pick<TeamPlan, "revision" | "state"> | null;
      work?: TeamTaskView[];
      planBlocked?: { code: string; message: string } | null;
      planStalled?: { session: string; at: number } | null;
    } & Partial<TeamRunRecord>
  >;
}

/** GET /api/v1/working-state/wakes?run=… (or ?project=…, without `unsent`) */
export interface TeamWakesAnswer {
  /** Newest first. */
  wakes: TeamWake[];
  /** What no waiting wake-up of the run stands for yet, and the session each is for: null while the run has no leader. */
  unsent: Array<{ recipient: string | null; cause: WakeCause }>;
  /** Each agent that can be sent messages, and in billing's words why its deliveries would be refused now, or null. */
  billing: Array<{ agent: string; name: string; refuses: string | null }>;
}

/** One session a plan names, as the engine could read it for the card. Every field is a reading, not a grant. */
export interface PlanSessionFacts {
  session: string;
  /** The plan keys it is named to do, and to review. */
  does: string[];
  reviews: string[];
  listed: "yes" | "no" | "unknown";
  inProject: boolean | null;
  accessRevoked: boolean;
  trust: "verified" | "corroborated" | "routing" | null;
  /** When that was read: when the connection it holds was last checked, or when its last call came. */
  trustAt: number | null;
  /** What it was read from. A `record` is of a call that is over: the next one can come at another. */
  trustFrom: "connection" | "record" | null;
  /** That the connection it holds now is weaker evidence than its last call on record, in the engine's words, or null. */
  trustNote: string | null;
  /** Its designation to review here: one it could use now, one it couldn't, one that couldn't be checked, or none. */
  reviewRole: "usable" | "not-usable" | "unknown" | "none";
  /** Whether `reviewRole` is usable. */
  reviewerDesignated: boolean;
  verdictWouldCount: boolean | null;
  /** Why it couldn't act on the plan yet, in the engine's words. */
  cannotActYet: string[];
  /** What the engine couldn't tell of it that would matter, in its words. */
  cannotTell: string[];
}

export interface PlanRemark {
  code: string;
  message: string;
  key?: string;
}

/** Everything the engine says about one revision before the owner decides it. `conflicts` block approval. */
export interface PlanCard {
  plan: TeamPlan;
  run: TeamRun;
  workstream: { kind: "existing"; id: string; name: string | null } | { kind: "create"; name: string; purpose: string };
  /** The task id each key would be created with. */
  taskIds: Record<string, string>;
  sessions: PlanSessionFacts[];
  notes: PlanRemark[];
  conflicts: PlanRemark[];
  approvable: boolean;
  /** What the engine can't know in advance of any session, in its words. */
  notKnown: string;
}

/** GET /api/v1/working-state/plans?run=… */
export interface TeamPlansAnswer {
  run: string;
  needsPlan: boolean;
  /** Newest first. */
  plans: TeamPlan[];
  /** The revision that waits for the owner, or null. */
  card: PlanCard | null;
}

/** GET /api/v1/working-state/plans?project=… */
export interface TeamWorkstreamsAnswer {
  project: string;
  workstreams: Array<{ id: string; name: string; purpose: string; state: "active" | "archived"; hiddenFromAgents: boolean }>;
}

/** Part of a session's own conversation. `cut`: there may be more of it, older than its first item. */
export interface LeaderTalk {
  items: ConversationItem[];
  cut: boolean;
}

/** One read of everything the page asks for itself. The board, the sessions and the requests come from the workbench. */
export interface TeamAnswers {
  /**
   * The board, as this read was answered it. Who leads outside a run, every role and where each task stands by the
   * board are taken from here and from no other copy of it, so they are never older than the runs beside them.
   */
  board: Board;
  runs: TeamRunsAnswer;
  /** Which workstream the plan, wake-ups and conversations were read for. */
  scope?: string | null;
  /** For the run that is shown; null when there is none. */
  plans: TeamPlansAnswer | null;
  workstreams: TeamWorkstreamsAnswer["workstreams"];
  threads?: ReadonlyMap<string, string>;
  /** The run's wake-ups, or null from an engine without them. */
  wakes: TeamWakesAnswer | null;
  /** While a run is open: the project's newest wake-ups, whichever run each was for. */
  projectWakes: TeamWake[];
  /** Whether agent messaging is on, the owner's setting for the whole app, or null when it couldn't be read. */
  messaging: boolean | null;
  /** The sessions the engine places in the project now, or null when they couldn't be read. */
  candidates: DesignationCandidate[] | null;
  /** What the shown run's sessions sent about its tasks; null without a run, and from an engine that doesn't answer it. */
  updates: TeamUpdates | null;
  /** Where the project's sessions are organized, or null from an engine without it (docs/session-organization.md). */
  organization?: Organization | null;
  /** What was sent about the project's tasks that no run has or had. Read only where organization has a say. */
  projectUpdates?: ProjectUpdates | null;
  /** The run's sessions that the workbench's own list doesn't have, each looked up by itself: that list holds only the newest. */
  unlisted: ListedSession[];
  /** For each session that led the shown run, and the one that leads now: the newest part of its own conversation, or null when it can't be read. */
  talks: Record<string, LeaderTalk | null>;
  /** The sessions a message can be written to now, each with the engine's stamp for it; null from an engine without them. */
  recipients?: TeamRecipient[] | null;
  /** The own conversation of each session the owner picked to look at (`TeamAsks.own`), or null when it can't be read. */
  own?: Record<string, LeaderTalk | null>;
  /** The project's coordinator and its authority, where workstreams run independently; null from an engine without it. */
  coordination?: CoordinationView | null;
  /** That couldn't be read: what the coordinator asks the owner may be waiting, and isn't known. */
  coordinationUnread?: true;
}

/** One session the owner could write to from the Team page, as the engine lists it now (src/team-recipient.ts). */
export type TeamRecipient = import("../../src/api-types.ts").TeamRecipient;

// ---- what the page can ask to change ----

/** The bodies of POST /api/v1/working-state/runs. */
export type TeamRunChange =
  | { action: "resolve-handoff"; project: string; id: string }
  | { action: "execution"; project: string; mode: TeamExecution["mode"]; revision: number }
  /** `autonomy`: what the run may do without asking, given with the goal as one decision (docs/team-autonomy.md). */
  | { action: "start"; project: string; goal: string; leader: string; turnLimit: number; scope?: string; epoch?: number; autonomy?: Record<string, unknown> }
  | { action: "pause" | "resume" | "stop"; run: string }
  /** `seen`: the limit the dialog was opened over and the project's turns version then. The engine refuses when either moved. */
  | { action: "limit"; run: string; turnLimit: number; seen?: { limit: number; revision: number } }
  /** Unused turns from one run of the project to another. The project's total stays what it was. */
  | { action: "move-turns"; project: string; from: string; to: string; turns: number; revision: number }
  /** Every open run of one project, as the page listed them. */
  | { action: "pause-project" | "resume-project"; project: string; runs: string[] }
  /** The leader is named by its designation's id. */
  | { action: "set-leader"; run: string; leader: string; epoch?: number }
  | { action: "approve-task"; task: string; revision: number }
  /** A session's key, or null for nobody. */
  | { action: "set-reviewer"; task: string; reviewer: string | null }
  | { action: "set-agent"; task: string; agent: string | null }
  /** The engine offers a plan's task once. This has it offer the task again, to the session named for it. */
  | { action: "offer-again"; task: string; held: string }
  /** Clears one reason, and leaves every other. `mark` names what the page showed: the engine refuses when more was found since. */
  | { action: "clear-mark"; task: string; mark: string; reason: NeedsOwnerReason }
  | { action: "pause-all" | "resume-all" };

/** The bodies of POST /api/v1/working-state/plans. */
export type TeamPlanChange =
  | { action: "approve" | "decline"; plan: string; revision: number }
  | { action: "edit"; plan: string; revision: number; proposal: PlanProposal }
  /** Only what the owner changed: the engine leaves a field that isn't named as it is. */
  | { action: "describe-workstream"; workstream: string; purpose?: string; hideFromAgents?: boolean };

/**
 * The owner's changes to a project's coordination (POST /api/v1/working-state/coordination). `grant` is the desktop
 * app's alone, as the engine says, and so is `appoint`: a coordinator and its authority as one decision. `remove` ends the coordinator's designation by the route every role is ended by:
 * its authority ends with it, and no run changes.
 */
export type TeamCoordinationChange =
  | { action: "grant"; project: string; authority: Record<string, unknown> }
  | { action: "appoint"; project: string; session: string; role: string; authority: Record<string, unknown> }
  | { action: "withdraw"; project: string; expected: number }
  /** `seen`: for a request for turns, the run's limit and the turns version the page showed. */
  | { action: "decide"; project: string; escalation: string; decision: "accept" | "decline" | "close"; seen?: { limit: number; revision: number } }
  | { action: "remove"; designation: string };

export type TeamAction =
  | { to: "runs"; change: TeamRunChange }
  | { to: "coordination"; change: TeamCoordinationChange }
  | { to: "plans"; change: TeamPlanChange }
  /** The one thing to do with a wake-up: stop waiting for an uncertain one. */
  | { to: "wakes"; change: { action: "dismiss"; wake: string } }
  /** The owner's decision on a task's completion proposal, and ending a claim, by the routes the board uses. */
  /** A confirmation names what the page showed with the work (TeamTaskView.proposal.shown). */
  | { to: "proposal"; proposal: string; decision: "confirm"; shown: string }
  | { to: "proposal"; proposal: string; decision: "decline" }
  | { to: "claim"; claim: string }
  /**
   * Designates a session with a role the board names (POST /api/v1/working-state/designations). With `run`, it also
   * becomes that run's leader: one decision of the engine's, so a run that can't take it leaves everything as it was.
   * With `vacant`, it is made only while nobody holds the role: otherwise it replaces who does, as the page said.
   */
  | { to: "designate"; project: string; session: string; role: string; run: string | null; vacant?: true }
  /** A role for one workstream, or a task delegated to its part of the project. Made only where it ends nothing else. */
  | { to: "scope"; request: ScopeRequest }
  /** Previewed in the room, applied only by a second, explicit owner press. */
  | { to: "preview-leader"; request: ScopeRequest & { session: string; epoch: number } }
  | { to: "apply-leader"; token: string }
  /** Whether the project's sessions are placed by themselves, and the owner's decisions on places (docs/session-organization.md). */
  | { to: "organize"; project: string; organize: OrganizeMode }
  /** Agent claims from Off to Ask, on the owner's confirmation in the room (docs/team.md, "Setting Team up"). Never another mode. */
  | { to: "claims"; project: string; mode: "ask" }
  | { to: "organization"; request: OrganizationRequest };

// ---- what the page draws ----

/** One session as the workbench lists it, with the title the owner gave. `working`: a turn is running now. */
export interface ListedSession {
  key: string;
  agent: string;
  title: string | null;
  state: LiveState;
  working: boolean;
  /** Set for a session that works for another one: null where that one isn't known. */
  parentKey?: string | null;
  /** Whether the workbench can write into its conversation from here. Left out where it doesn't say. */
  replies?: boolean;
}

/** One session, as the page names it. */
export interface TeamSession {
  /** "<agent>:<session id>". */
  session: string;
  agent: string;
  agentName: string;
  title: string | null;
  /** Whether it is open now, or null when nothing lists it. The engine never opens a closed session. */
  open: boolean | null;
  /** In the middle of a turn now. */
  working: boolean;
  /** What its agent says of it, where something lists it. `running` without `working`: nothing was heard of that turn for a while. */
  state?: LiveState;
  /** The identity level last seen for it here, or null when it was never seen. */
  trust: PlanSessionFacts["trust"];
  /** Whether the workbench can write into its conversation from here, or null when nothing says. */
  replies?: boolean | null;
}

/** A live designation that leads, or could lead. */
export interface TeamLeader {
  designation: string;
  session: string;
  /** The workstream it leads, or null for the whole project. */
  scope: string | null;
  /** The Team actions it doesn't grant: with any, the owner appoints the session again. */
  lacks: string[];
  /** Whether it may lead a run: it grants what proposing a plan needs. */
  leads: boolean;
  /** Whether it can offer tasks itself now: null until the session has been seen under this designation. */
  offers: boolean | null;
  /** When it was appointed, where the board says: its conversation from then on is the team's, between runs as well. */
  since?: number;
}

/** A role the engine offers, by what the page needs it for. The page never names a role itself. */
export interface TeamRole {
  id: string;
  label: string;
}

export interface TeamWorkstream {
  id: string;
  name: string;
  /** What the owner wrote for agents. */
  purpose: string;
  archived: boolean;
  /** The owner's "Hide from agents" mark: a leader never sees this name. */
  hiddenFromAgents: boolean;
}

/** What a worker says of one criterion. */
export type CriterionClaim = "in-progress" | "met" | "not-applicable";
/** What the latest counting review says of one criterion: it approved the work, or a blocking finding names it. */
export type CriterionFinding = "approved" | "not-met";

/** One acceptance criterion of a task, with what its worker reported and what its reviewer found. */
export interface TeamCriterion {
  text: string;
  /** The last word on it in any report written for these criteria. */
  worker: CriterionClaim | null;
  /** Who said that, where it isn't the session that has the task now. */
  by: string | null;
  reviewer: CriterionFinding | null;
}

export interface TeamTask {
  id: string;
  /** Its key in the approved plan. */
  key: string;
  title: string;
  objective: string;
  workstream: string | null;
  column: BoardColumn;
  /** The task's revision now, and the one the owner approved (`TeamRunTask.revision`). When they differ, the engine does nothing for the task by itself; its restrictions stay. */
  revision: number;
  approvedRevision: number;
  /** It left the run's project (or the board), so it is no longer one of the run's tasks. */
  moved: boolean;
  /**
   * The board and the run's own answer show this task differently now: each is read by itself, and one of them has a
   * newer claim, proposal or revision. Nothing can be pressed for it until they agree, so the owner never acts on
   * something they aren't shown. Where they differ, what is here is the run's answer.
   */
  settling: boolean;
  dependencies: string[];
  /** The sessions the owner approved to do it and to review it, and the one that holds it now. */
  agent: string | null;
  reviewer: string | null;
  holder: string | null;
  /** The workstream whose roles alone reach the task, or null where the project's own do: it was created by a run led for that workstream, or the owner delegated it. */
  part: string | null;
  /** That part was suspended for its tasks: no session can do anything with this one until the owner delegates it again. */
  suspended: boolean;
  /** Why it waits for the owner's own confirmation. */
  needsOwner: NeedsOwnerReason[];
  /** Two proposals in a row were sent back. */
  disagreement: boolean;
  criteria: TeamCriterion[];
  /** The holder's reason for being blocked. Agent-reported. */
  blocker: string | null;
  /** The completion proposal that waits, with the latest counting verdict on it, and whether the owner could confirm it now. */
  proposal: { id: string; verdict: "approved" | "changes-requested" | null; confirmable: boolean } | null;
  /** Claim requests and held offers that wait for the owner. */
  asks: number;
}

/** What an agent did when it sent an update: Agent Connector's own record, never the agent's words. */
export type UpdateKind = "progress" | "blocked" | "proposed" | "approved" | "changes-requested";

export type RunEvent = "started" | "leader-lost" | "paused" | "plan-proposed" | "plan-edited" | "plan-approved" | "plan-declined" | "plan-stale" | "ended";

/** The report an update came with, and the task as it was written against: what ReportView.tsx draws. */
export type UpdateReport = { task: ReportedTask } & ({ progress: ProgressReport } | { completion: CompletionReport; evidence: TaskEvidence[] });

/** One line of the one conversation with the leader, oldest first. */
export type TeamEntry =
  /**
   * A run's goal. The engine knows who wrote it: the owner, or with `delegated` the project's coordinator under its
   * authority (the session where the coordinator's own record of starting the run is still listed, else null).
   * A delegated goal is an agent's words and is never drawn as the owner's.
   */
  | { kind: "owner"; id: string; at: number; text: string; delegated?: { session: string | null } }
  /**
   * What else was written to the leader in its own conversation. A client's log can hold another agent's message in the
   * same shape as the owner's typing, and the engine keeps no record of who sent it: so it names no author.
   */
  | { kind: "to-leader"; workstream?: string; id: string; at: number; text: string; session?: string; own?: true }
  /**
   * The leader's own words. Agent-reported. `own`, here and above: the line is from the own conversation of a session
   * the owner picked to look at, whatever its part: it is that session's, and says nothing of who led.
   */
  | { kind: "leader-said"; workstream?: string; id: string; at: number; session: string; text: string; own?: true }
  /**
   * The leader's own client told it how something it ran in the background went. Nobody wrote it: `event` is what the
   * client's record says of it, by that record's own marker, and `text` the record's words, unchanged.
   */
  | { kind: "background"; workstream?: undefined; id: string; at: number; session: string; event: BackgroundEvent; text: string; own?: true }
  /** A worker's or reviewer's report. `summary` is its report summary; `original` the text it came with; `report` the whole of it. Agent-reported. */
  | {
      kind: "update";
      id: string;
      at: number;
      session: string;
      did: UpdateKind;
      task: string | null;
      workstream: string | null;
      summary: string | null;
      original: string | null;
      report: UpdateReport | null;
    }
  /** The owner named another leader. What came before stays in the conversation. `to`: null when that is no longer kept. */
  | { kind: "leader-changed"; id: string; at: number; to: string | null }
  /**
   * What a leader said while it led, from here on, isn't shown, or not all of it: its conversation couldn't be read,
   * only its newest part was, or the engine no longer keeps who it was.
   */
  | { kind: "missing"; id: string; at: number; of: string | null; why: "unread" | "cut" | "unkept" }
  /** Something Agent Connector did or recorded, in its own fixed words. */
  | { kind: "run"; id: string; at: number; event: RunEvent };

/** Something one of the run's sessions asks the owner, answered in that session's own conversation. */
export interface TeamPermission {
  id: string;
  session: string;
  /** What it asks: a permission, an answer to a question, or a decision on its own plan. */
  kind: RequestKind;
  /** The tool's name, as the engine recorded it. */
  title: string;
}

/** Sessions waiting on each other. `cut`: the engine listed only the first part of a longer loop, of `sessions` in all. */
export interface TeamLoop {
  id: string;
  sessions: number;
  /** `title`: of the task waited on, which may be outside the run; null when the board doesn't have it. */
  steps: Array<{ session: string | null; task: string; waitsOn: string; title: string | null }>;
  cut: boolean;
}

/** A task of no run that waits for the owner: a claim, an offer, a disagreement or finished work to confirm. */
export interface OutsideTask {
  id: string;
  title: string;
  workstream: string | null;
  /** Everyone it is about: who holds it, asks for it, is offered it once the owner lets the offer go, or reviews it. */
  sessions: string[];
}

/**
 * A run of the project that ended with something in it that still waits for the owner: a change found after a task was
 * done, work that was proposed, a session that is blocked. The next run changes nothing about it.
 */
export interface EarlierRun {
  run: TeamRun;
  /** All of its tasks, as `tasks` holds the shown run's, and as `taskStates` where each stands. */
  tasks: TeamTask[];
  states: Record<string, TeamTaskView> | null;
}

export interface TeamPageData {
  execution?: TeamExecution;
  /** What the project's open runs may use together, and the version of that, as the engine answered it. */
  turnsTotal?: TeamRunsAnswer["turns"];
  /** Rows are present only in independent mode. No target on the overview or when the workstream is unavailable. */
  streams?: Array<{
    scope: string;
    run: TeamRunsAnswer["runs"][number] | null;
    tasks: TeamTask[];
    attention: string[];
    /** The run's wake-ups among the project's newest, and what its sessions ask the owner. Left out where nothing says. */
    wakes?: TeamWake[] | null;
    permissions?: TeamPermission[];
  }>;
  target?: TeamTarget;
  history?: TeamRunsAnswer["runs"];
  at: number;
  project: string;
  team: TeamMode;
  /** The project's agent setting. A run needs it on. */
  mode: AgentWriteMode;
  pausedAll: boolean;
  /**
   * The project's run that hasn't ended, or its latest ended one, or null when it never had one. With the engine's own
   * record of who led it and when, and of who is in it now, where this engine answers that.
   */
  run: (TeamRun & Partial<Pick<TeamRunRecord, "leaders" | "sessions" | "autonomy" | "handoff">>) | null;
  /** The part of the project the open run is led for, as the engine says: one workstream, or null for all of it. Null itself with no open run, and when the engine doesn't say. */
  runScope: { workstream: string | null } | null;
  /** Why no plan can be asked of the open run's leader, by the engine's code and in its words, or null. */
  planBlocked: { code: string; message: string } | null;
  /** The open run's leader, when it was asked for a plan twice and ended its turns without one. The engine asks no more. */
  planStalled: { session: string; at: number } | null;
  /** The designation that leads the open run; with no open run, the project's own leader. */
  leader: TeamLeader | null;
  /** The newest thing the leader was seen doing, by its own log (web/src/team-activity.ts). Null where that couldn't be read or says no time. */
  seen?: SeenActivity | null;
  /** Every live designation that may lead a run here, the project's own first. */
  leaders: TeamLeader[];
  /** The agents whose sessions can't lead a run that needs a plan, since their client isn't given the tool that proposes one. None from an engine that doesn't say. */
  planless: string[];
  /** The role that leads a team run, and the one that reviews, as the engine offers them now; null when it offers none. */
  roles: { lead: TeamRole | null; review: TeamRole | null /** The role of a coordinator that can be given authority. */; direct?: TeamRole | null };
  /** Sessions the engine places in this project now, each also in `sessions`; null when they couldn't be read. */
  candidates: string[] | null;
  /**
   * The sessions a message can be written to as themselves now, each with the engine's stamp for it
   * (docs/team-conversation.md). Null or left out where the engine doesn't say: then only a leader is written to.
   */
  recipients?: TeamRecipient[] | null;
  /** The session the owner appointed to coordinate the project's workstreams, or null (docs/team-coordinator.md). */
  coordinator?: { session: string; designation: string } | null;
  /** What the engine answered of the coordinator's authority, acts and requests; null or left out where it doesn't say. */
  coordination?: CoordinationView | null;
  /** That couldn't be read: what the coordinator asks the owner may be waiting, and isn't known. */
  coordinationUnread?: true;
  /** Every session with a live role in this project, listed by its agent now or not. */
  holders: string[];
  /** Each live role in this project: who holds it, what it is called, and the workstream it is for (null: the whole project). Left out by data from before the Team room. */
  held?: Array<{ session: string; label: string; workstream: string | null }>;
  /** The other sessions the workbench knows that could be chosen to lead: the engine checks one when it is. */
  others: TeamSession[];
  sessions: TeamSession[];
  workstreams: TeamWorkstream[];
  needsPlan: boolean;
  /** The run's plan revisions, oldest first. */
  plans: TeamPlan[];
  /** The revision that waits for the owner, with what the engine says about it. */
  card: PlanCard | null;
  /** The run's tasks, in the plan's order. */
  tasks: TeamTask[];
  /** The project's other runs with something that waits for the owner, newest first. */
  earlier: EarlierRun[];
  conversation: TeamEntry[];
  /** Where the project's sessions are organized, only where organization has a say (web/src/team-organized.ts). */
  organization?: Organization | null;
  /** The project's tasks that no run has and that wait for the owner, where its sessions are organized. The Workbench decides them. */
  outside?: OutsideTask[];
  /** How many updates came before the ones in the conversation. Null from an engine that doesn't answer them. */
  moreUpdates: number | null;
  loops: TeamLoop[];
  /** This project has more loops than the engine lists. */
  moreLoops: boolean;
  permissions: TeamPermission[];

  // Parts of Team that this engine doesn't report yet are null. The page says so where they would be, and never
  // draws a guess in their place.
  /** By task id: where each task stands with the engine, why the owner is shown it, and what they can do about it. */
  taskStates: Record<string, TeamTaskView> | null;
  /** The run's wake-ups, newest first. */
  wakes: TeamWake[] | null;
  /** Wake-ups of other runs that aren't finished, each with its run where that is this project's: a session gets one at a time, so each holds later ones to its session. */
  earlierWakes: Array<TeamWake & { of: Pick<TeamRun, "goal" | "startedAt"> | null }>;
  /** Events that no waiting wake-up stands for yet, and the session each is for: null while the run has no leader. */
  unsent: TeamWakesAnswer["unsent"];
  /** The last turn of each of the run's sessions since it began. Null from an engine that doesn't answer it. */
  turns: TurnRecord[] | null;
  /** Every turn of the run's sessions that didn't finish: the newest, and how many more there are. Null likewise. */
  unfinished: TeamRunRecord["unfinished"] | null;
  /** Whether agent messaging is on. While it is off no wake-up is sent. Null when it couldn't be read. */
  messaging: boolean | null;
  /** Agents the open run uses whose deliveries billing would refuse now, with why. None with no run open. */
  billingHeld: Array<{ agent: string; agentName: string; reason: string }> | null;
  /** The same of every agent the engine can say it of, whoever uses it. `reason` is null where billing would refuse none. */
  billing: Array<{ agent: string; agentName: string; reason: string | null }> | null;
}
