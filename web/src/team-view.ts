// What the Team page says about its data (web/src/TeamPage.tsx): pure functions, so each sentence, count and state
// is tested without a window (test/team-view.test.ts). Nothing here reads an agent's text to decide anything.
import type { NeedsOwnerReason, ProjectWorkSettings, TeamWake, TurnEnding, TurnRecord, WakeHold, WakeReason } from "../../src/api-types.ts";
import type { CriterionClaim, CriterionFinding, PlanWarning, TeamCriterion, TeamEntry, TeamPageData, TeamSession, TeamTask } from "./team-contract.ts";

export type Tone = "neutral" | "info" | "success" | "warning" | "danger";

/** The Team view exists for a project only when its owner turned Team on. */
export const teamShown = (settings: Pick<ProjectWorkSettings, "team"> | undefined): boolean => !!settings && settings.team !== "off";

/** Every workstream, or one of them: the page's one filter over the conversation, the tasks and what needs the owner. */
export type Filter = string | null;

export const sessionOf = (data: TeamPageData, key: string | null): TeamSession | undefined => data.sessions.find((s) => s.session === key);

/** A session as people read it: its agent and its title. An unknown one shows its key. */
export function sessionName(data: TeamPageData, key: string | null): string {
  const s = sessionOf(data, key);
  if (!s) return key ?? "Nobody";
  return s.title ? `${s.agentName} · ${s.title}` : s.agentName;
}

export const streamName = (data: TeamPageData, id: string | null): string => data.workstreams.find((w) => w.id === id)?.name ?? "No workstream";

// ---- the leader ----

/** `offer` needs corroborated identity: a leader without it, or without the action, proposes and the owner assigns. */
export function leaderMode(session: Pick<TeamSession, "trust"> | undefined, actions?: string[]): "Assigns directly" | "Proposes for approval" {
  return session?.trust === "corroborated" && (!actions || actions.includes("offer")) ? "Assigns directly" : "Proposes for approval";
}

/** The actions a leader needs for a run. One appointed before Team keeps what it was given, so the owner appoints it again. */
export const LEADER_ACTIONS = ["propose", "oversee"] as const;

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
      note: data.candidates.length
        ? "Choose a session to lead. Nothing is sent to a leader until you do."
        : "No session of this project is open. Open one in its agent, then choose it here.",
    };
  const session = sessionOf(data, leader.session);
  if (!session?.open)
    return {
      state: "closed",
      tone: "warning",
      label: "Leader closed",
      note: "Agent Connector doesn't open a closed session. Open it in its agent, or choose another leader. Wake-ups for the leader wait.",
    };
  if (LEADER_ACTIONS.some((a) => !leader.actions.includes(a)))
    return {
      state: "reappoint",
      tone: "warning",
      label: "Appoint again",
      note: "This leader was appointed before Team, so it can't propose a plan or see its team's work. Choose it again to appoint it with today's role.",
    };
  return { state: "ready", tone: "success", label: session.working ? "Working" : "Ready", note: null };
}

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
  if (!needs(data, null).length && !data.tasks.some((t) => t.column === "in_progress" || t.column === "ready") && !data.sessions.some((s) => s.working))
    return "nothing";
  return "running";
}

const list = (names: string[]) => (names.length < 2 ? names.join("") : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`);

/** What the owner is told at the top of the page, most pressing first. A state that is fine says nothing. */
export function notices(data: TeamPageData): PageNotice[] {
  const out: PageNotice[] = [];
  const state = pageState(data);
  if (data.billingHeld.length)
    out.push({
      id: "billing",
      tone: "warning",
      title: "Subscription Only holds some agents",
      text: `Billing would refuse deliveries to ${list(data.billingHeld.map((b) => b.agentName))} now, so wake-ups to ${data.billingHeld.length === 1 ? "it" : "them"} wait. ${data.billingHeld[0].reason}`,
    });
  if (state === "paused-all")
    out.push({
      id: "paused-all",
      tone: "info",
      title: "Everything is paused",
      text: "No agent or wake-up starts a turn in any project. Your own messages still go through, and turns already running finish.",
    });
  if (state === "paused")
    out.push({
      id: "paused",
      tone: "info",
      title: "This run is paused",
      text: "Nothing is sent for it until you resume. Your own messages still go through, and turns already running finish.",
    });
  if (state === "limit")
    out.push({
      id: "limit",
      tone: "warning",
      title: "The turn limit is reached",
      text: `This run used ${data.run?.turnsUsed} of ${data.run?.turnLimit} turns, so wake-ups wait. Raise the limit to go on, or stop the run.`,
    });
  if (state === "ended") out.push({ id: "ended", tone: "neutral", title: "This run has ended", text: ENDED[data.run?.reason ?? ""] ?? "It ended." });
  if (state === "nothing")
    out.push({ id: "nothing", tone: "neutral", title: "Nothing to do right now", text: "No task is ready or being worked on, and nothing waits for you." });
  return out;
}

// ---- what needs the owner ----

export const NEEDS_OWNER: Record<NeedsOwnerReason, string> = {
  plan: "The plan marked it as yours to confirm.",
  owner: "You marked it as yours to confirm.",
  "sensitive-change": "A turn changed migrations, billing, authorization or a release, or deleted a file.",
  unassessed: "What a turn changed couldn't be measured.",
  disagreement: "Two proposals in a row were sent back.",
};

const WAKE_REASON: Record<WakeReason, string> = {
  "plan-requested": "asking for a plan",
  "task-offered": "about a task offered",
  "review-ready": "about work ready for review",
  "changes-requested": "about changes requested",
  "task-blocked": "about a blocked task",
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
export const heldWakes = (data: TeamPageData): TeamWake[] => data.wakes.filter((w) => w.state === "waiting" && w.hold !== null && w.hold !== "grouping");

export type Need =
  | { kind: "plan"; id: string; workstream: Filter; plan: string }
  | { kind: "blocker"; id: string; workstream: Filter; task: string }
  | { kind: "permission"; id: string; workstream: Filter; permission: string }
  | { kind: "wake"; id: string; workstream: Filter; wake: string }
  /** A run's task changed after the owner approved it: the Team rules don't apply until the owner approves it as it stands. */
  | { kind: "changed"; id: string; workstream: Filter; task: string }
  | { kind: "disagreement"; id: string; workstream: Filter; task: string }
  | { kind: "confirm"; id: string; workstream: Filter; task: string };

/** The existing workstream a plan names, or null for one it would create. */
function planStream(data: TeamPageData, plan: string): Filter {
  const p = data.plans.find((x) => x.plan.id === plan)?.plan;
  if (!p) return null;
  return p.workstream ?? ("existing" in p.proposal.workstream ? p.proposal.workstream.existing : null);
}

/** Whether a run's task stands at another revision than the one the owner approved. */
export const changedAfterApproval = (task: TeamTask): boolean => task.revision !== task.approvedRevision;

/**
 * Everything that waits for the owner, in the order to deal with it: the plan (nothing is assigned before it),
 * permissions and blockers (a session is stopped), then tasks changed after approval, disagreements and
 * confirmations (a task is stopped), then uncertain wake-ups. With a filter, only what belongs to that workstream.
 */
export function needs(data: TeamPageData, filter: Filter): Need[] {
  const out: Need[] = [];
  const taskOf = (id: string | null) => data.tasks.find((t) => t.id === id);
  const live = data.run !== null && data.run.state !== "ended";
  // Only the newest proposed revision can be decided.
  const proposed = live ? data.plans.filter((p) => p.plan.state === "proposed").at(-1) : undefined;
  if (proposed) out.push({ kind: "plan", id: `plan:${proposed.plan.id}`, workstream: planStream(data, proposed.plan.id), plan: proposed.plan.id });
  for (const p of data.permissions)
    out.push({ kind: "permission", id: `permission:${p.id}`, workstream: taskOf(p.task)?.workstream ?? null, permission: p.id });
  const open = data.tasks.filter((t) => t.column !== "done" && t.column !== "cancelled");
  for (const t of open) if (t.column === "blocked") out.push({ kind: "blocker", id: `blocker:${t.id}`, workstream: t.workstream, task: t.id });
  for (const t of open) if (live && changedAfterApproval(t)) out.push({ kind: "changed", id: `changed:${t.id}`, workstream: t.workstream, task: t.id });
  for (const t of open) {
    if (t.needsOwner.includes("disagreement")) out.push({ kind: "disagreement", id: `disagreement:${t.id}`, workstream: t.workstream, task: t.id });
    // A task marked for the owner needs them once its work is proposed: before that there is nothing to confirm.
    else if (t.needsOwner.length && t.proposal) out.push({ kind: "confirm", id: `confirm:${t.id}`, workstream: t.workstream, task: t.id });
  }
  for (const w of data.wakes)
    if (w.state === "uncertain")
      out.push({ kind: "wake", id: `wake:${w.id}`, workstream: taskOf(w.causes.find((c) => c.task)?.task ?? null)?.workstream ?? null, wake: w.id });
  return filter === null ? out : out.filter((n) => n.workstream === filter);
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
    const tasks = data.tasks.filter((t) => t.column !== "cancelled" && (id === null || t.workstream === id));
    const done = tasks.filter((t) => t.column === "done").length;
    const blocked = tasks.filter((t) => t.column === "blocked").length;
    const review = tasks.filter((t) => t.proposal && t.column !== "done").length;
    const note = !tasks.length
      ? "No tasks yet"
      : [`${done} of ${tasks.length} done`, blocked ? `${blocked} blocked` : "", review ? `${review} in review` : ""].filter(Boolean).join(", ");
    return { id, name, note, done, total: tasks.length, needs: needs(data, id).length };
  };
  const used = new Set<Filter>([...data.tasks.map((t) => t.workstream), ...data.plans.map((p) => planStream(data, p.plan.id))]);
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

/** A task's state in a few words: what the board says, sharpened by a review in progress or a wait for the owner. */
export function taskState(task: TeamTask): { label: string; tone: Tone } {
  if (task.column !== "done" && task.column !== "cancelled") {
    if (changedAfterApproval(task)) return { label: "Changed after approval", tone: "warning" };
    if (task.needsOwner.includes("disagreement")) return { label: "Sent back twice", tone: "warning" };
    if (task.proposal && task.needsOwner.length) return { label: "Yours to confirm", tone: "warning" };
    if (task.proposal?.verdict === "changes-requested") return { label: "Changes requested", tone: "warning" };
    if (task.proposal) return { label: "In review", tone: "info" };
  }
  const [label, tone] = COLUMN[task.column];
  return { label, tone };
}

const WORKER: Record<CriterionClaim, string> = {
  "in-progress": "working on it",
  met: "says met",
  "not-applicable": "says not applicable",
};
const REVIEWER: Record<CriterionFinding, string> = { confirmed: "confirmed", "not-met": "not met" };

/** One criterion's two claims in words, and the tone of the reviewer's: never colour alone. */
export function criterionClaims(c: TeamCriterion): { worker: string; reviewer: string; tone: Tone } {
  return {
    worker: c.worker ? WORKER[c.worker] : "nothing reported",
    reviewer: c.reviewer ? REVIEWER[c.reviewer] : "not checked",
    tone: c.reviewer === "confirmed" ? "success" : c.reviewer === "not-met" ? "warning" : "neutral",
  };
}

export const tasksIn = (data: TeamPageData, filter: Filter): TeamTask[] => data.tasks.filter((t) => filter === null || t.workstream === filter);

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
  data.turns.filter((t) => t.ended !== null && t.ended !== "finished" && t.ended !== "stopped").sort((a, b) => b.startedAt - a.startedAt);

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

/** What an update shows closed, and what opening it adds: null when the original says nothing more. */
export function updateText(entry: Extract<TeamEntry, { kind: "update" }>): { summary: string; original: string | null } {
  const summary = entry.summary?.trim() || (entry.original ? firstLines(entry.original) : "") || "Sent an update with no text.";
  const original = entry.original?.trim() ?? null;
  return { summary, original: original && original !== summary ? original : null };
}

const RUN_EVENT: Record<Extract<TeamEntry, { kind: "run" }>["event"], string> = {
  started: "The run started.",
  paused: "You paused the run.",
  resumed: "You resumed the run.",
  "limit-reached": "The turn limit was reached. Wake-ups wait.",
  "plan-approved": "You approved the plan. Its tasks were created.",
  "plan-declined": "You declined the plan.",
  ended: "The run ended.",
};
export const runEvent = (event: Extract<TeamEntry, { kind: "run" }>["event"]): string => RUN_EVENT[event];

export type Block =
  | { kind: "entry"; entry: Exclude<TeamEntry, { kind: "update" }> }
  /** Updates that arrived one after another, shown as one group. */
  | { kind: "updates"; id: string; at: number; entries: Array<Extract<TeamEntry, { kind: "update" }>> };

/**
 * The conversation as the page draws it: one list, oldest first, with neighbouring updates gathered. A workstream
 * filter keeps the owner's words, the leader changes and the run's own lines, and drops what is about another
 * workstream. A leader's line about every workstream shows only unfiltered.
 */
export function conversation(data: TeamPageData, filter: Filter): Block[] {
  const out: Block[] = [];
  for (const entry of [...data.conversation].sort((a, b) => a.at - b.at)) {
    if (filter !== null && (entry.kind === "leader-said" || entry.kind === "update") && entry.workstream !== filter) continue;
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

// ---- a plan's card ----

export function planWarning(w: PlanWarning): string {
  switch (w.code) {
    case "name-conflict":
      return `A workstream named “${w.subject}” already exists. Approving would create a second one with that name.`;
    case "reviews-advisory":
      return `${w.subject}'s reviews don't count in this project, so its approval completes nothing: you would confirm those tasks yourself.`;
    case "routing-worker":
      return `${w.subject}'s identity is checked by session id only. Approving lets it accept its tasks without a card from you.`;
    case "billing-held":
      return `Billing would refuse deliveries to ${w.subject} now, so its tasks wait until that changes.`;
  }
}

export const clock = (at: number): string => new Date(at).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
