// What the Team page says about its data (web/src/TeamPage.tsx): pure functions, so each sentence, count and state
// is tested without a window (test/team-view.test.ts). Nothing here reads an agent's text to decide anything.
import type {
  NeedsOwnerReason,
  PlanProposal,
  ProjectWorkSettings,
  TeamPlan,
  TeamPlanState,
  TeamWake,
  TurnEnding,
  TurnRecord,
  WakeHold,
  WakeReason,
} from "../../src/api-types.ts";
import { shortIds } from "./short-ids.ts";
import { counted } from "./taskForms.ts";
import type {
  CriterionClaim,
  CriterionFinding,
  PlanSessionFacts,
  TeamAction,
  TeamCriterion,
  TeamEntry,
  TeamLeader,
  TeamLoop,
  TeamPageData,
  TeamPlanChange,
  TeamSession,
  TeamTask,
  TeamWorkstream,
  UpdateKind,
} from "./team-contract.ts";

export type Tone = "neutral" | "info" | "success" | "warning" | "danger";

/**
 * The Team view exists for a project only when its owner turned Team on: a setting this page knows, and not Off. Settings
 * without one (an engine from before Team answers those) and a word it doesn't know say no such thing.
 */
export const teamShown = (settings: Pick<ProjectWorkSettings, "team"> | undefined): boolean => settings?.team === "ask" || settings?.team === "auto";

/** Every workstream, or one of them: the page's one filter over the conversation, the tasks and what needs the owner. */
export type Filter = string | null;

export const sessionOf = (data: TeamPageData, key: string | null): TeamSession | undefined => data.sessions.find((s) => s.session === key);

const label = (s: TeamSession) => (s.title ? `${s.agentName} · ${s.title}` : s.agentName);

/**
 * A session as people read it: its agent and its title. Two that would read the same carry the start of their ids too,
 * as in the project's designations. An unknown one shows its key.
 */
export function sessionName(data: TeamPageData, key: string | null): string {
  const s = sessionOf(data, key);
  if (!s) return key ?? "Nobody";
  const alike = data.sessions.filter((x) => label(x) === label(s)).map((x) => x.session);
  return alike.length < 2 ? label(s) : `${label(s)} · ${shortIds(alike)(s.session)}`;
}

export const streamName = (data: TeamPageData, id: string | null): string => data.workstreams.find((w) => w.id === id)?.name ?? "No workstream";

const list = (names: string[]) => (names.length < 2 ? names.join("") : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`);

/** Whether the shown run is one that hasn't ended. */
export const runOpen = (data: TeamPageData): boolean => data.run !== null && data.run.state !== "ended";

// ---- the leader ----

/** How a leader's tasks get to their sessions: `offers` is what the engine says of its offer action now. */
export function leaderMode(leader: Pick<TeamLeader, "offers">): string {
  if (leader.offers === null) return "Not seen under this role yet, so whether it can assign directly isn't known";
  return leader.offers ? "Assigns directly" : "Proposes for approval";
}

/** What each Team action lets a leader do, for a leader that lacks it. */
const LEADER_CAN: Record<string, string> = { propose: "propose a plan", oversee: "see its team's work", offer: "offer a task" };

export interface LeaderState {
  state: "none" | "closed" | "reappoint" | "ready";
  tone: Tone;
  label: string;
  /** What to do about it; null when the leader is ready. */
  note: string | null;
}

export function leaderState(data: TeamPageData): LeaderState {
  const leader = data.leader;
  if (!leader)
    return {
      state: "none",
      tone: "warning",
      label: "No leader",
      note:
        data.candidates === null
          ? "The sessions of this project couldn't be read just now."
          : !data.candidates.length && !data.leaders.length
            ? "No session of this project is listed. Open one in its agent, then choose it here."
            : runOpen(data)
              ? "This run lost its leader. Its tasks stay as they are, and nobody can propose a plan until you choose who leads it."
              : "Choose a session to lead. A run needs one.",
    };
  if (leader.lacks.length)
    return {
      state: "reappoint",
      tone: "warning",
      label: "Appoint again",
      note: `Its role doesn't let it ${list(leader.lacks.map((a) => LEADER_CAN[a] ?? a))}. Appoint it again${data.roles.lead ? ` as ${data.roles.lead.label}` : ""}${runOpen(data) ? ", and the run keeps going" : ""}.`,
    };
  const session = sessionOf(data, leader.session);
  if (!session?.open)
    return {
      state: "closed",
      tone: "warning",
      label: session?.open === false ? "Leader closed" : "Leader not listed",
      note: "Agent Connector doesn't open a closed session. Open it in its agent, or choose another leader.",
    };
  return { state: "ready", tone: "success", label: session.working ? "Working" : "Ready", note: null };
}

/** Every session the owner can choose to lead: those placed in the project, and those that may lead already. */
export const leaderChoices = (data: TeamPageData): string[] => [
  ...new Set([...(data.leader ? [data.leader.session] : []), ...data.leaders.map((l) => l.session), ...(data.candidates ?? [])]),
];

/** The part of the project a run or a leader is for, when it is one workstream. */
export const partName = (data: TeamPageData, workstream: string): string => data.workstreams.find((w) => w.id === workstream)?.name ?? "one workstream";

/**
 * What choosing a session to lead sends, or null when it already leads. A session whose designation may already lead
 * is given the open run; any other is designated with the role that leads, naming the run, so the engine makes both
 * changes or neither. A run led for one workstream takes only a leader designated for that workstream, whether it has
 * a leader now or not: the engine says which part a run is led for, and without its word nobody is appointed.
 */
export function leaderChange(data: TeamPageData, session: string): { label: string; action: TeamAction } | { label: null; why: string } | null {
  const run = runOpen(data) ? data.run : null;
  const scope = data.runScope?.workstream ?? null;
  const able = data.leaders.filter((l) => l.session === session && !l.lacks.length);
  if (run) {
    if (data.leader?.session === session && !data.leader.lacks.length) return null;
    if (!data.runScope)
      return {
        label: null,
        why: "This engine doesn't say which part of the project this run is led for, so nobody can be appointed to lead it here. Restart Agent Connector to update it, or stop the run.",
      };
    const existing = able.find((l) => l.scope === scope && l.designation !== data.leader?.designation);
    if (existing) return { label: "Let it lead this run", action: { to: "runs", change: { action: "set-leader", run: run.id, leader: existing.designation } } };
    if (scope !== null)
      return {
        label: null,
        why: `This run is led for ${partName(data, scope)} only. Give the session its role for that workstream first, in the workstream's details.`,
      };
  } else if (able.some((l) => l.scope === null)) return null;
  if (!data.roles.lead) return { label: null, why: "This engine offers no role that leads a team run here." };
  return {
    label: data.leader?.session === session ? `Appoint again as ${data.roles.lead.label}` : "Make leader",
    action: { to: "designate", project: data.project, session, role: data.roles.lead.id, run: run?.id ?? null },
  };
}

/** The designations a new run can be led by, and why none can when that is so. */
export function startLeaders(data: TeamPageData): { leaders: TeamLeader[]; why: string | null } {
  const leaders = data.leaders.filter((l) => !l.lacks.length);
  if (data.mode === "off") return { leaders, why: "Agent claims are Off in this project. Set them to Ask or Allow in Project details first." };
  return { leaders, why: leaders.length ? null : "A run needs a leader. Choose one under Leader first." };
}

/** A leader as the start form lists it: who it is, and what part of the project it leads. */
export const leaderLabel = (data: TeamPageData, leader: TeamLeader): string =>
  `${sessionName(data, leader.session)}${leader.scope === null ? "" : ` · ${partName(data, leader.scope)} only`}`;

/** What the owner changed of a workstream here, unsaved. A field they didn't touch isn't in it. */
export interface StreamDraft {
  purpose?: string;
  hidden?: boolean;
}

/** What saving that draft sends: each field the owner changed and nothing else, or null when nothing differs. */
export function describeChange(stream: TeamWorkstream, draft: StreamDraft): TeamPlanChange | null {
  const purpose = draft.purpose?.trim();
  const change = {
    ...(purpose !== undefined && purpose !== stream.purpose && { purpose }),
    ...(draft.hidden !== undefined && draft.hidden !== stream.hiddenFromAgents && { hideFromAgents: draft.hidden }),
  };
  return Object.keys(change).length ? { action: "describe-workstream", workstream: stream.id, ...change } : null;
}

// ---- the page's parts ----

export type PagePart = "streams" | "main" | "side";
/** From this width of the page its parts stand side by side (the same width in team.css). */
const WIDE = 720;
const SIDE_BY_SIDE: readonly PagePart[] = ["streams", "main", "side"];
/** One under another: what waits for the owner first, then the conversation, then the filter and the leader. */
const STACKED: readonly PagePart[] = ["side", "main", "streams"];

/** The page's parts in the order they are shown at a width: the page writes them in it, so the keyboard goes the way the eye does. */
export const pageParts = (width: number): readonly PagePart[] => (width < WIDE ? STACKED : SIDE_BY_SIDE);

// ---- the run ----

export interface RunMeter {
  used: number;
  limit: number;
  reached: boolean;
  /** "14 of 30". */
  text: string;
}

export function runMeter(data: TeamPageData): RunMeter | null {
  const run = data.run;
  if (!run) return null;
  return {
    used: run.turnsUsed,
    limit: run.turnLimit,
    reached: run.state !== "ended" && run.turnsUsed >= run.turnLimit,
    text: `${run.turnsUsed} of ${run.turnLimit}`,
  };
}

/** What the count is of, as the engine counts it, and what its limit does. */
export function turnsCounted(data: TeamPageData): string {
  if (!runOpen(data)) return "The run has ended.";
  const wakes = data.wakes === null ? "" : ", and so does each wake-up";
  return `Each message an agent sends to a session in this project counts as one turn${wakes}. Yours aren't counted, nor is a reply that waits to be read. At ${data.run?.turnLimit}, no more are delivered.`;
}

const ENDED: Record<string, string> = {
  completed: "Every task of the plan is done.",
  stopped: "You stopped it.",
  "team-off": "Team was turned off for this project.",
  "project-off": "Agents were turned Off for this project.",
};

export type PageState = "no-run" | "ended" | "paused-all" | "paused" | "limit" | "nothing" | "running";

export interface PageNotice {
  id: string;
  tone: Tone;
  title: string;
  text: string;
}

/** The one word for where the run stands. Pause all comes first: it holds every project, this run included. */
export function pageState(data: TeamPageData): PageState {
  const run = data.run;
  if (!run) return "no-run";
  if (run.state === "ended") return "ended";
  if (data.pausedAll) return "paused-all";
  if (run.state === "paused") return "paused";
  if (run.turnsUsed >= run.turnLimit) return "limit";
  if (
    !data.needsPlan &&
    data.leader &&
    !needs(data, null).length &&
    !data.tasks.some((t) => t.column === "in_progress" || t.column === "ready") &&
    !data.sessions.some((s) => s.working)
  )
    return "nothing";
  return "running";
}

/** What the owner is told at the top of the page, most pressing first. A state that is fine says nothing. */
export function notices(data: TeamPageData): PageNotice[] {
  const out: PageNotice[] = [];
  const state = pageState(data);
  const held = data.billingHeld ?? [];
  if (held.length)
    out.push({
      id: "billing",
      tone: "warning",
      title: "Subscription Only holds some agents",
      text: `Billing would refuse deliveries to ${list(held.map((b) => b.agentName))} now, so wake-ups to ${held.length === 1 ? "it" : "them"} wait. ${held[0].reason}`,
    });
  if (state === "paused-all")
    out.push({
      id: "paused-all",
      tone: "info",
      title: "Everything is paused",
      text: "No agent's message is delivered in any project until you resume. Your own messages still go through, and turns already running finish.",
    });
  if (state === "paused")
    out.push({
      id: "paused",
      tone: "info",
      title: "This run is paused",
      text: "No agent's message is delivered to this project's sessions until you resume. Your own messages still go through, and turns already running finish.",
    });
  if (state === "limit")
    out.push({
      id: "limit",
      tone: "warning",
      title: "The turn limit is reached",
      text: `This run used ${data.run?.turnsUsed} of ${data.run?.turnLimit} turns, so no more agents' messages are delivered to this project's sessions. Raise the limit to go on, or stop the run.`,
    });
  if (state === "ended") out.push({ id: "ended", tone: "neutral", title: "This run has ended", text: ENDED[data.run?.reason ?? ""] ?? "It ended." });
  if (state === "nothing")
    out.push({ id: "nothing", tone: "neutral", title: "Nothing to do right now", text: "No task is ready or being worked on, and nothing waits for you." });
  // Not while its role can't propose one: the page asks for that to be put right first.
  if (state === "running" && data.leader && !data.leader.lacks.length && data.needsPlan)
    out.push({
      id: "needs-plan",
      tone: "info",
      title: "This run needs a plan",
      text:
        data.wakes === null
          ? "This version doesn't ask the leader by itself. Tell it in its own conversation to read its tasks and propose a plan."
          : "The leader is asked for one.",
    });
  // Only where nothing assigns tasks by itself: a task that waits for its session needs the owner to offer it.
  const idle = data.tasks.filter((t) => t.column === "ready" && !t.moved);
  if (state === "running" && data.taskStates === null && idle.length)
    out.push({
      id: "ready",
      tone: "info",
      title: `${counted(idle.length, "task")} ${idle.length === 1 ? "is" : "are"} ready to start`,
      text: "This version doesn't offer a plan's tasks by itself. Assign each one in Plan, or tell its session to claim it.",
    });
  return out;
}

/** Parts of Team this engine reports nothing about: said once, plainly, and never drawn as if they were empty. */
export function absentParts(data: TeamPageData): string[] {
  const out: string[] = [];
  if (data.wakes === null) out.push("Wake-ups. Agent Connector starts no session's turn by itself.");
  if (data.taskStates === null) out.push("What it does with a task by your rules: reserve it, offer it, notice that it stalled, complete it after a review.");
  if (data.turns === null) out.push("How each turn of a session ended.");
  if (data.billingHeld === null) out.push("Which agents your billing setting would hold back now.");
  return out;
}

// ---- what needs the owner ----

export const NEEDS_OWNER: Record<NeedsOwnerReason, string> = {
  plan: "The plan marked it as yours to confirm.",
  owner: "You marked it as yours to confirm.",
  "sensitive-change": "A turn changed migrations, billing, authorization or a release, or deleted a file.",
  unassessed: "What a turn changed couldn't be measured.",
  disagreement: "Two verdicts in a row asked for changes.",
  unassignable: "It couldn't be offered to the session the plan names. Nobody can claim it until you assign it.",
  "late-change": "A turn that began before it was completed was recorded afterwards, and what it changed wasn't checked. The task stays done.",
};

const WAKE_REASON: Record<WakeReason, string> = {
  "plan-requested": "asking for a plan",
  "task-offered": "about a task offered",
  "review-ready": "about work ready for review",
  "changes-requested": "about changes requested",
  "task-blocked": "about a blocked task",
  "task-stalled": "about a task nobody is acting on",
  "task-done": "about a finished task",
  "plan-decided": "about your decision on the plan",
};

export const WAKE_HOLD: Record<WakeHold, string> = {
  grouping: "Gathering events for the leader",
  outstanding: "An earlier wake-up to this session hasn't settled",
  paused: "Paused",
  "turn-limit": "The turn limit is reached",
  busy: "Its session is in a turn",
  closed: "Its session is closed",
  "not-ready": "Its session hasn't loaded the task tools yet",
  "sessions-working": "Too many sessions are working",
  "low-memory": "Free memory is low",
  billing: "Billing would refuse it",
  "not-permitted": "Messaging permissions don't allow it",
};

/** What a wake-up was for, by its causes: "about a task offered and about work ready for review". */
export function wakeFor(wake: TeamWake): string {
  const reasons = [...new Set(wake.causes.map((c) => WAKE_REASON[c.reason]))];
  return reasons.length ? list(reasons) : "with no cause left";
}

/** The wake-ups that wait with a reason, for the run's status: not what needs the owner, but why nothing moves. */
export const heldWakes = (data: TeamPageData): TeamWake[] =>
  (data.wakes ?? []).filter((w) => w.state === "waiting" && w.hold !== null && w.hold !== "grouping");

export type Need =
  /** An open run that nobody leads, or whose leader's role can't lead a team run: it goes nowhere until the owner acts. */
  | { kind: "leading"; id: "leading"; workstream: null }
  | { kind: "plan"; id: string; workstream: Filter; plan: string }
  | { kind: "permission"; id: string; workstream: Filter; permission: string }
  /** Sessions that wait on each other: none of them can go on. */
  | { kind: "loop"; id: string; workstream: Filter; loop: string }
  | { kind: "wake"; id: string; workstream: Filter; wake: string }
  /** `changed`: the task isn't as the owner approved it, so the engine does nothing for it by itself. `asks`: a claim or an offer waits. */
  | { kind: "blocker" | "changed" | "unassignable" | "disagreement" | "confirm" | "asks" | "late"; id: string; workstream: Filter; task: string };

/** The workstream a plan's tasks are placed in, or null for one it would create. */
const planStream = (p: TeamPlan): Filter => p.workstream ?? ("existing" in p.proposal.workstream ? p.proposal.workstream.existing : null);

/** Whether a run's task stands at another revision than the one the owner approved. */
export const changedAfterApproval = (task: TeamTask): boolean => !task.moved && task.revision !== task.approvedRevision;

/**
 * What that means (ADR 0007, "What changes, and only inside a run"): an edit stops what the engine does for the task by
 * itself, and lifts no restriction. Once the run has ended there is nothing left to approve.
 */
export const changedText = (data: TeamPageData, task: TeamTask): string =>
  `You approved revision ${task.approvedRevision}, and the task is now at revision ${task.revision}.${
    runOpen(data) ? " Its worker and reviewer stay as named, but Agent Connector does nothing for it by itself until you approve it as it now stands." : ""
  }`;

/** The workstream of everything a session holds in the run, or null when that isn't one workstream. */
function streamHeldBy(data: TeamPageData, session: string): Filter {
  const streams = new Set(data.tasks.filter((t) => t.holder === session).map((t) => t.workstream));
  return streams.size === 1 ? [...streams][0] : null;
}

/**
 * Everything that waits for the owner, in the order to deal with it: who leads, the plan (nothing is created before it),
 * permissions, blockers and loops (a session is stopped), then what stops a task, then uncertain wake-ups. With a
 * filter, only what belongs to that workstream.
 */
export function needs(data: TeamPageData, filter: Filter): Need[] {
  const out: Need[] = [];
  const streamOf = (id: string | null) => data.tasks.find((t) => t.id === id)?.workstream ?? null;
  const live = runOpen(data);
  if (live && (!data.leader || data.leader.lacks.length)) out.push({ kind: "leading", id: "leading", workstream: null });
  if (live && data.card) out.push({ kind: "plan", id: `plan:${data.card.plan.id}`, workstream: planStream(data.card.plan), plan: data.card.plan.id });
  for (const p of data.permissions) out.push({ kind: "permission", id: `permission:${p.id}`, workstream: streamHeldBy(data, p.session), permission: p.id });
  const add = (kind: Extract<Need, { task: string }>["kind"], t: TeamTask) => out.push({ kind, id: `${kind}:${t.id}`, workstream: t.workstream, task: t.id });
  const here = data.tasks.filter((t) => !t.moved);
  const open = here.filter((t) => t.column !== "done" && t.column !== "cancelled");
  for (const t of open) if (t.column === "blocked") add("blocker", t);
  for (const l of data.loops) out.push({ kind: "loop", id: `loop:${l.id}`, workstream: streamOf(l.steps[0].task), loop: l.id });
  for (const t of open) if (live && changedAfterApproval(t)) add("changed", t);
  for (const t of open) if (t.needsOwner.includes("unassignable")) add("unassignable", t);
  for (const t of open) {
    if (t.disagreement) add("disagreement", t);
    // Before its work is proposed there is nothing to confirm. Without a rule that completes tasks, every proposal
    // the owner could confirm now is theirs.
    else if (t.proposal && (t.needsOwner.length || (data.taskStates === null && t.proposal.confirmable))) add("confirm", t);
  }
  for (const t of open) if (t.asks) add("asks", t);
  for (const t of here) if (t.needsOwner.includes("late-change")) add("late", t);
  for (const w of data.wakes ?? [])
    if (w.state === "uncertain") out.push({ kind: "wake", id: `wake:${w.id}`, workstream: streamOf(w.causes.find((c) => c.task)?.task ?? null), wake: w.id });
  return filter === null ? out : out.filter((n) => n.workstream === filter);
}

/** A loop as sentences, one per session: who waits, on which task. A loop listed in part says so. */
export function loopLines(data: TeamPageData, loop: TeamLoop): string[] {
  const lines = loop.steps.map((s) => `${sessionName(data, s.session)} waits on “${s.title ?? s.waitsOn}”.`);
  if (loop.cut) lines.push(`The loop has ${counted(loop.sessions, "session")}. Only its first ${loop.steps.length} are listed.`);
  return lines;
}

// ---- workstreams ----

export interface StreamRow {
  id: Filter;
  name: string;
  /** "3 of 5 done", with what stands out after it. */
  note: string;
  done: number;
  total: number;
  needs: number;
}

/** The filter's rows: every workstream first, then each one that has a task of the run or is named by its plan. */
export function streamRows(data: TeamPageData): StreamRow[] {
  const row = (id: Filter, name: string): StreamRow => {
    const tasks = data.tasks.filter((t) => !t.moved && t.column !== "cancelled" && (id === null || t.workstream === id));
    const done = tasks.filter((t) => t.column === "done").length;
    const blocked = tasks.filter((t) => t.column === "blocked").length;
    const review = tasks.filter((t) => t.proposal && t.column !== "done").length;
    const note = !tasks.length
      ? "No tasks yet"
      : [`${done} of ${tasks.length} done`, blocked ? `${blocked} blocked` : "", review ? `${review} in review` : ""].filter(Boolean).join(", ");
    return { id, name, note, done, total: tasks.length, needs: needs(data, id).length };
  };
  const waiting = data.card ? planStream(data.card.plan) : null;
  const used = new Set<Filter>([...data.tasks.map((t) => t.workstream), waiting]);
  return [row(null, "All workstreams"), ...data.workstreams.filter((w) => used.has(w.id)).map((w) => row(w.id, w.name))];
}

// ---- tasks and rubrics ----

const COLUMN: Record<TeamTask["column"], [string, Tone]> = {
  ready: ["Ready", "neutral"],
  waiting: ["Waiting on another task", "neutral"],
  in_progress: ["Working", "info"],
  blocked: ["Blocked", "warning"],
  done: ["Done", "success"],
  cancelled: ["Cancelled", "neutral"],
};

/** A task's state in a few words: what the board says, sharpened by a review, a wait for the owner or the run's rules. */
export function taskState(data: TeamPageData, task: TeamTask): { label: string; tone: Tone } {
  if (task.moved) return { label: "Not in this project now", tone: "neutral" };
  const rule = data.taskStates?.[task.id]?.state;
  if (task.column === "done" && rule === "completed-by-rule") return { label: "Done, after its review", tone: "success" };
  if (task.column !== "done" && task.column !== "cancelled") {
    if (changedAfterApproval(task)) return { label: "Changed after approval", tone: "warning" };
    if (task.needsOwner.includes("unassignable")) return { label: "Couldn't be offered", tone: "warning" };
    if (task.disagreement) return { label: "Sent back twice", tone: "warning" };
    if (task.proposal && task.needsOwner.length) return { label: "Yours to confirm", tone: "warning" };
    if (task.proposal?.verdict === "changes-requested") return { label: "Changes requested", tone: "warning" };
    if (task.proposal?.verdict === "approved") return { label: "Approved in review", tone: "info" };
    if (task.proposal) return { label: "In review", tone: "info" };
    if (rule === "stalled") return { label: "Nobody is acting on it", tone: "warning" };
    if (task.column === "ready" && rule === "offered") return { label: "Offered", tone: "info" };
    if (task.column === "ready" && rule === "reserved") return { label: "Reserved", tone: "neutral" };
  }
  const [label, tone] = COLUMN[task.column];
  return { label, tone };
}

const WORKER: Record<CriterionClaim, string> = {
  "in-progress": "working on it",
  met: "says met",
  "not-applicable": "says not applicable",
};
const FOUND: Record<CriterionFinding, string> = { approved: "approved the work", "not-met": "not met" };

/** One criterion's two claims in words, and the tone of the reviewer's: never colour alone. */
export function criterionClaims(c: TeamCriterion): { worker: string; reviewer: string; tone: Tone } {
  return {
    worker: c.worker ? WORKER[c.worker] : "nothing reported",
    reviewer: c.reviewer ? FOUND[c.reviewer] : "no verdict yet",
    tone: c.reviewer === "approved" ? "success" : c.reviewer === "not-met" ? "warning" : "neutral",
  };
}

export const tasksIn = (data: TeamPageData, filter: Filter): TeamTask[] => data.tasks.filter((t) => filter === null || t.workstream === filter);

/** Whether the owner can still name who does or reviews a task: the run is open and the task isn't finished or gone. */
export const canReassign = (data: TeamPageData, task: TeamTask): boolean =>
  runOpen(data) && !task.moved && task.column !== "done" && task.column !== "cancelled";

/** The sessions a select can name: those placed in the project, and whichever is named already. */
export const sessionChoices = (data: TeamPageData, ...named: Array<string | null>): string[] => [
  ...new Set([...named.filter((s): s is string => !!s), ...(data.candidates ?? [])]),
];

// ---- turns ----

const ENDING: Record<TurnEnding | "running", string> = {
  finished: "finished",
  stopped: "stopped by you",
  error: "ended with an error",
  "usage-limit": "stopped at a usage limit",
  interrupted: "was interrupted",
  unknown: "ended, and how isn't known",
  running: "is running",
};
export const turnEnding = (ended: TurnEnding | "running" | null): string => (ended ? ENDING[ended] : "none recorded");

/** The turns the owner should look at: those that didn't finish, newest first. An open turn is not one of them. */
export const troubledTurns = (data: TeamPageData): TurnRecord[] =>
  (data.turns ?? []).filter((t) => t.ended !== null && t.ended !== "finished" && t.ended !== "stopped").sort((a, b) => b.startedAt - a.startedAt);

// ---- the conversation ----

/** At most this many lines, and this many characters, of a reply stand in for a missing summary. */
const FIRST_LINES = 2;
const FIRST_CHARS = 240;

/**
 * The first lines of a reply, cut at a line or a word: what an update shows when its agent sent no summary. Nothing
 * rewrites or shortens it with a model.
 */
export function firstLines(text: string): string {
  const lines = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
    .slice(0, FIRST_LINES)
    .join(" ");
  if (lines.length <= FIRST_CHARS) return lines;
  const cut = lines.slice(0, FIRST_CHARS);
  // At a word where one ends near the limit; a line with no space there is cut at the limit itself.
  const space = cut.lastIndexOf(" ");
  return `${cut.slice(0, space >= FIRST_CHARS - 40 ? space : FIRST_CHARS).trimEnd()}…`;
}

/** What Agent Connector recorded that the agent did. */
export const DID: Record<UpdateKind, string> = {
  progress: "Reported progress",
  blocked: "Is blocked",
  proposed: "Proposed its work as done",
  approved: "Approved the work",
  "changes-requested": "Asked for changes",
};
/** What opening an update adds. */
const MORE: Record<UpdateKind, string> = {
  progress: "Full note",
  blocked: "Full note",
  proposed: "Limits it named",
  approved: "Findings",
  "changes-requested": "Findings",
};

/** What an update shows closed, and what opening it adds: null when the rest says nothing more. */
export function updateText(entry: Extract<TeamEntry, { kind: "update" }>): { summary: string; original: string | null; more: string } {
  const summary = entry.summary?.trim() || (entry.original ? firstLines(entry.original) : "") || "It wrote nothing with it.";
  const original = entry.original?.trim() || null;
  return { summary, original: original && original !== summary ? original : null, more: MORE[entry.did] };
}

const RUN_EVENT: Record<Extract<TeamEntry, { kind: "run" }>["event"], string> = {
  started: "The run started.",
  "leader-lost": "The run lost its leader.",
  paused: "You paused the run.",
  "plan-proposed": "The leader proposed a plan.",
  "plan-edited": "You edited the plan.",
  "plan-approved": "You approved the plan. Its tasks were created.",
  "plan-declined": "You declined the plan.",
  "plan-stale": "The plan's leader changed, so that plan can't be approved any more.",
  ended: "The run ended.",
};
export const runEvent = (event: Extract<TeamEntry, { kind: "run" }>["event"]): string => RUN_EVENT[event];

/** That a leader's words, or some of them, aren't here, and why. */
export function missingText(data: TeamPageData, entry: Extract<TeamEntry, { kind: "missing" }>): string {
  if (entry.why === "unkept") return "Agent Connector no longer keeps who led the run then, so what was said isn't shown.";
  const name = sessionName(data, entry.of);
  return entry.why === "unread"
    ? `What ${name} said couldn't be read just now.`
    : `Only the newest part of ${name}'s conversation is shown. Its own conversation has the rest.`;
}

/** Who leads the run from here. */
export const leaderChanged = (data: TeamPageData, to: string | null): string =>
  `${to === null ? "Another session led the run from here." : `Leader changed to ${sessionName(data, to)}.`} What came before stays here.`;

export type Block =
  | { kind: "entry"; entry: Exclude<TeamEntry, { kind: "update" }> }
  /** Updates that arrived one after another, shown as one group. */
  | { kind: "updates"; id: string; at: number; entries: Array<Extract<TeamEntry, { kind: "update" }>> };

/**
 * The conversation as the page draws it: one list, oldest first, with neighbouring updates gathered. A workstream
 * filter drops the updates about other workstreams. What the owner and the leader said, and the run's own lines, are
 * about the whole run, so they stay.
 */
export function conversation(data: TeamPageData, filter: Filter): Block[] {
  const out: Block[] = [];
  for (const entry of [...data.conversation].sort((a, b) => a.at - b.at)) {
    if (filter !== null && entry.kind === "update" && entry.workstream !== filter) continue;
    if (entry.kind !== "update") {
      out.push({ kind: "entry", entry });
      continue;
    }
    const last = out.at(-1);
    if (last?.kind === "updates") {
      last.entries.push(entry);
      last.at = entry.at;
    } else out.push({ kind: "updates", id: entry.id, at: entry.at, entries: [entry] });
  }
  return out;
}

// ---- a plan ----

/** Where a plan's tasks would go: "In Login fixes", or the new workstream it asks for. */
export const planTarget = (data: TeamPageData, workstream: PlanProposal["workstream"]): string =>
  "existing" in workstream ? `In ${streamName(data, workstream.existing)}` : `In a new workstream, ${workstream.create.name}`;

export const planBy = (data: TeamPageData, plan: Pick<TeamPlan, "author">): string =>
  plan.author === "owner" ? "Edited by you" : `Proposed by ${sessionName(data, plan.author.session)}`;

export const PLAN_STATE: Record<TeamPlanState, string> = {
  proposed: "Waits for you",
  approved: "Approved",
  declined: "Declined",
  superseded: "Replaced by a later revision",
  stale: "Its leader changed",
};

/** Its role to review in the plan's part of the project, by the check a review makes. Holding one isn't being able to use it. */
const REVIEW_ROLE: Record<PlanSessionFacts["reviewRole"], string> = {
  usable: "May review here",
  "not-usable": "Has the role to review here, but can't use it now",
  unknown: "Has the role to review here, and whether it can use it now isn't known",
  none: "Hasn't the role to review here",
};
const TRUST: Record<NonNullable<PlanSessionFacts["trust"]>, string> = {
  verified: "Verified identity",
  corroborated: "Corroborated identity",
  routing: "Identity by session id only",
};

/**
 * What the engine could read about one session a plan names, in words. Each line is what is known now, and a thing
 * that isn't known says so. `cannotActYet` and `cannotTell` come beside these, in the engine's own words.
 */
export function sessionFacts(f: PlanSessionFacts): string[] {
  const lines = [
    { yes: "Listed by its agent", no: "Not listed by its agent now", unknown: "Whether its agent lists it isn't known" }[f.listed],
    f.inProject === null ? "Its project isn't known" : f.inProject ? "In this project" : "In another project",
    f.trust === null ? "Identity not seen yet" : `${TRUST[f.trust]}${f.trustAt === null ? "" : `, last seen ${when(f.trustAt)}`}`,
  ];
  if (f.accessRevoked) lines.push("Access revoked");
  if (f.reviews.length)
    lines.push(
      REVIEW_ROLE[f.reviewRole] ?? "Whether it may review here isn't known",
      f.verdictWouldCount === null
        ? "Whether its verdict would count isn't known"
        : f.verdictWouldCount
          ? "Its verdict would count"
          : "Its verdict would be advice only",
    );
  return lines;
}

/** What approving does, true for the engine that answered: nothing is offered by itself until it says what it does with each task. */
export const approvalText = (data: TeamPageData): string =>
  `Approving creates every task above, or nothing, for exactly this revision. It gives nobody a role.${
    data.taskStates === null ? " This version offers no task by itself: you assign each one in Plan." : ""
  }`;

/** A moment that may be on another day. */
export const when = (at: number): string => new Date(at).toLocaleString([], { dateStyle: "medium", timeStyle: "short" });

export const clock = (at: number): string => new Date(at).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
