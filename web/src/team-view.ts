// What the Team page says about its data (web/src/TeamPage.tsx): pure functions, so each sentence, count and state
// is tested without a window (test/team-view.test.ts). Nothing here reads an agent's text to decide anything.
import type {
  NeedsOwnerReason,
  PlanProposal,
  ProjectWorkSettings,
  HeldWith,
  ProposalView,
  TeamFinding,
  TeamFolderBlocker,
  TeamPlan,
  TeamPlanState,
  TeamTaskView,
  LeaderUntold,
  TeamWake,
  TurnEnding,
  WakeCause,
  WakeHold,
  WakeReason,
} from "../../src/api-types.ts";
import { DESKTOP_ONLY_SESSION, WAKE_LOOK_AFTER_MS } from "../../src/api-types.ts";
import { confirmationNeed } from "./confirmation.ts";
import { completionReportView, progressReportView } from "./report-view.ts";
import { shortIds } from "./short-ids.ts";
import { counted } from "./taskForms.ts";
import type { Offered } from "./team-plan-edit.ts";
import type {
  CriterionClaim,
  CriterionFinding,
  EarlierRun,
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
  UpdateReport,
} from "./team-contract.ts";

export type Tone = "neutral" | "info" | "success" | "warning" | "danger";

/**
 * The Team view exists for a project only when its owner turned Team on: a setting this page knows, and not Off. Settings
 * without one (an engine from before Team answers those) and a word it doesn't know say no such thing.
 */
export const teamShown = (settings: Pick<ProjectWorkSettings, "team"> | undefined): boolean => settings?.team === "ask" || settings?.team === "auto";

/** Every workstream, or one of them: the page's one filter over the conversation, the tasks and what needs the owner. */
export type Filter = string | null;

/** What the page says of one task is read from: the run it belongs to, where its tasks stand, and names. */
type RunData = Pick<TeamPageData, "run" | "taskStates" | "sessions" | "workstreams">;

/** The page's data as it stands for an earlier run: that run and its tasks in place of the shown ones, and nothing an open run asks. */
const ofEarlier = (data: TeamPageData, e: EarlierRun): TeamPageData => ({
  ...data,
  run: e.run,
  tasks: e.tasks,
  taskStates: e.states,
  earlier: [],
  runScope: null,
  planBlocked: null,
  planStalled: null,
  leader: null,
  needsPlan: false,
  plans: [],
  card: null,
  conversation: [],
  loops: [],
  permissions: [],
  wakes: data.wakes && [],
  earlierWakes: [],
  unsent: [],
  turns: data.turns && [],
  unfinished: data.unfinished && { turns: [], more: 0 },
});
/** The same by the run's id: what a card or a task of an earlier run is drawn from. The page's own data for any other. */
export function inEarlier(data: TeamPageData, run: string | undefined): TeamPageData {
  const e = data.earlier.find((x) => x.run.id === run);
  return e ? ofEarlier(data, e) : data;
}

const GOAL_SHOWN = 60;
/** Which earlier run something belongs to: its goal in the owner's words, and when it began. */
export const fromRun = (run: Pick<TeamPageData["run"] & object, "goal" | "startedAt">): string =>
  `Earlier run “${goalOf(run.goal)}”, started ${when(run.startedAt)}`;

/** A run's goal on one line, cut where it is long: enough to know the run by. */
export function goalOf(text: string): string {
  const goal = text.replace(/\s+/g, " ").trim();
  return goal.length > GOAL_SHOWN ? `${goal.slice(0, GOAL_SHOWN).trimEnd()}…` : goal;
}

export const sessionOf = (data: Pick<TeamPageData, "sessions">, key: string | null): TeamSession | undefined => data.sessions.find((s) => s.session === key);

const label = (s: TeamSession) => (s.title ? `${s.agentName} · ${s.title}` : s.agentName);

/**
 * A session as people read it: its agent and its title. Two that would read the same carry the start of their ids too,
 * as in the project's designations. An unknown one shows its key.
 */
export function sessionName(data: Pick<TeamPageData, "sessions">, key: string | null): string {
  const { label, mark } = sessionParts(data, key);
  return mark === null ? label : `${label} · ${mark}`;
}

/**
 * The same name in its two parts: what the session is called, and what tells it from another that is called the same
 * (`mark`: the start of its id), or null. Where a name is drawn on one line that may be too short for it, the label is
 * what gets cut and the mark stays in view: cut at its end, two such names would read the same.
 */
export function sessionParts(data: Pick<TeamPageData, "sessions">, key: string | null): NameParts {
  const known = names.get(data.sessions) ?? namesOf(data.sessions);
  names.set(data.sessions, known);
  const named = known.get(key ?? "");
  if (named) return named;
  // A browser is told of such a session by a stand-in with a number, never by its id (the runs route).
  const apart = key === null ? null : DESKTOP_ONLY_SESSION.exec(key);
  return apart ? { label: "A session only the desktop app shows", mark: apart[1] } : { label: key ?? "Nobody", mark: null };
}

// A project can have hundreds of sessions, and a page names each: they are all named once, for as long as the list is.
type NameParts = { label: string; mark: string | null };
const names = new WeakMap<TeamPageData["sessions"], Map<string, NameParts>>();
function namesOf(sessions: TeamPageData["sessions"]): Map<string, NameParts> {
  const alike = new Map<string, string[]>();
  for (const s of sessions) alike.set(label(s), [...(alike.get(label(s)) ?? []), s.session]);
  return new Map(
    [...alike].flatMap(([shared, keys]) => {
      const short = keys.length < 2 ? null : shortIds(keys);
      return keys.map((key) => [key, { label: shared, mark: short ? short(key) : null }] as const);
    }),
  );
}

export const streamName = (data: TeamPageData, id: string | null): string => data.workstreams.find((w) => w.id === id)?.name ?? "No workstream";

const list = (names: string[]) => (names.length < 2 ? names.join("") : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`);

/** Whether the shown run is one that hasn't ended. */
type RunState = { run: Pick<NonNullable<TeamPageData["run"]>, "state"> | null };
export const runOpen = (data: RunState): boolean => data.run !== null && data.run.state !== "ended";

/**
 * What a control that writes is a press on (`subject`, web/src/ui/press-state.ts): the project, the run that is open
 * or none, and the request itself, whole, as it would be sent now. A press, a question that is open and a menu's row
 * act only while this is what it was when they began, so what is sent is what the owner pressed for, in the project
 * and the run they pressed it in: a run that ended, began or was replaced meanwhile sends nothing. `shown`: what else
 * they were shown with it and answer for (the work a confirmation is about, the leader that stood).
 */
export const pressOn = (data: Pick<TeamPageData, "project" | "run" | "target">, request: unknown, shown: unknown = null): string =>
  JSON.stringify([data.project, runOpen(data) ? (data.run?.id ?? null) : null, request, shown, ...(data.target ? [data.target] : [])]);

// ---- the leader ----

/** How a leader's tasks get to their sessions: `offers` is what the engine says of its offer action now. */
export function leaderMode(leader: Pick<TeamLeader, "offers">): string {
  if (leader.offers === null) return "Not seen under this role yet, so whether it can assign directly isn't known";
  return leader.offers ? "Assigns directly" : "Proposes for approval";
}

/** What each Team action lets a leader do, for a leader that lacks it. */
const LEADER_CAN: Record<string, string> = { propose: "propose a plan", oversee: "see its team's work", offer: "offer a task" };

/** Whether no plan ever comes from a session, since its agent's client isn't given the tool that proposes one. */
const planless = (data: TeamPageData, session: string): boolean => data.planless.includes(agentOf(session));
/** The same in a sentence, for a session chosen to lead. */
const planlessAs = (data: TeamPageData, session: string): string => {
  const name = [...data.sessions, ...data.others].find((s) => agentOf(s.session) === agentOf(session))?.agentName ?? agentOf(session);
  return `${name} sessions aren't given the tool that proposes a plan, so none of them can lead a run that needs one.`;
};
/** Whether who leads next has to propose a plan: always, unless the open run has an approved one. */
const planAhead = (data: TeamPageData): boolean => !runOpen(data) || !data.plans.some((p) => p.state === "approved");

/** The wake-up that waits for the leader and that only the owner may be able to let go, or undefined. */
const heldForLeader = (data: TeamPageData): TeamWake | undefined =>
  runOpen(data)
    ? data.wakes?.find((w) => w.recipient === data.leader?.session && w.state === "waiting" && w.hold !== null && YOURS_TO_LIFT.has(w.hold) && !untold(data, w))
    : undefined;

export interface LeaderState {
  /** `planless`: its client isn't given the tool that proposes a plan. `held`: a wake-up to it waits for something that may be the owner's to put right. */
  state: "none" | "closed" | "reappoint" | "planless" | "held" | "ready";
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
  if (planless(data, leader.session) && planAhead(data))
    return { state: "planless", tone: "warning", label: "Can't plan", note: `${planlessAs(data, leader.session)} Choose another leader.` };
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
  const held = heldForLeader(data);
  if (held)
    return {
      state: "held",
      tone: "warning",
      label: held.hold === "not-ready" ? "Tools not loaded" : "Not woken",
      note: `A wake-up ${wakeFor(held)} waits. ${heldAs(data, held)}.${held.hold === "not-ready" ? ` ${LOAD_TOOLS}` : ""}`,
    };
  return { state: "ready", tone: "success", label: session.working ? "Working" : "Ready", note: null };
}

/** Every session the owner can choose to lead: those placed in the project, and those that may lead already. */
export const leaderChoices = (data: TeamPageData): string[] => [
  ...new Set([...(data.leader ? [data.leader.session] : []), ...data.leaders.map((l) => l.session), ...(data.candidates ?? [])]),
];

/**
 * The other sessions the workbench knows, for the leader's select: an agent may list only its recent ones, so one the
 * engine doesn't place here now can still be chosen, and is checked when it is. As in the project's roles.
 */
export const leaderOthers = (data: TeamPageData): TeamSession[] => {
  const chosen = new Set(leaderChoices(data));
  return data.others.filter((s) => !chosen.has(s.session));
};

/** The part of the project a run or a leader is for, when it is one workstream. */
export const partName = (data: Pick<TeamPageData, "workstreams">, workstream: string): string =>
  data.workstreams.find((w) => w.id === workstream)?.name ?? "one workstream";

/**
 * What choosing a session to lead sends, or null when it already leads. A session whose designation may already lead
 * is given the open run; any other is designated with the role that leads, naming the run, so the engine makes both
 * changes or neither. A run led for one workstream takes only a leader designated for that workstream, whether it has
 * a leader now or not: the engine says which part a run is led for, and without its word nobody is appointed. A session
 * that could never propose the plan a run needs isn't chosen either: the engine refuses it.
 */
export function leaderChange(data: TeamPageData, session: string): { label: string; action: TeamAction } | { label: null; why: string } | null {
  const run = runOpen(data) ? data.run : null;
  const scope = data.target?.scope ?? data.runScope?.workstream ?? null;
  if (data.streams && !data.target) return { label: null, why: "Choose a workstream with a current leader record." };
  const able = data.leaders.filter((l) => l.session === session && !l.lacks.length);
  const unable = planless(data, session) && planAhead(data) ? { label: null, why: `${planlessAs(data, session)} Choose another session.` } : null;
  if (run) {
    if (data.leader?.session === session && !data.leader.lacks.length) return null;
    if (unable) return unable;
    if (!data.runScope)
      return {
        label: null,
        why: "This engine doesn't say which part of the project this run is led for, so nobody can be appointed to lead it here. Restart Agent Connector to update it, or stop the run.",
      };
    const existing = able.find((l) => l.scope === scope && l.designation !== data.leader?.designation);
    if (existing)
      return {
        label: "Let it lead this run",
        action: { to: "runs", change: { action: "set-leader", run: run.id, leader: existing.designation, ...(data.target && { epoch: data.target.epoch }) } },
      };
    if (scope !== null && !data.target)
      return {
        label: null,
        why: `This run is led for ${partName(data, scope)} only. Give the session its role for that workstream first, in the workstream's details.`,
      };
  } else if (able.some((l) => l.scope === scope)) return null;
  if (unable) return unable;
  if (!data.roles.lead) return { label: null, why: "This engine offers no role that leads a team run here." };
  if (data.target && scope)
    return {
      label: "Review leader change",
      action: { to: "preview-leader", request: { kind: "grant", project: data.project, scope, session, role: data.roles.lead.id, epoch: data.target.epoch } },
    };
  return {
    label: data.leader?.session === session ? `Appoint again as ${data.roles.lead.label}` : "Make leader",
    action: { to: "designate", project: data.project, session, role: data.roles.lead.id, run: run?.id ?? null },
  };
}

/** The designations a new run can be led by, and why none can when that is so. `without`: why some leader isn't among them. */
export function startLeaders(data: TeamPageData): { leaders: TeamLeader[]; why: string | null; without: string | null } {
  const granted = data.leaders.filter((l) => !l.lacks.length);
  const leaders = granted.filter((l) => !planless(data, l.session));
  const without = [...new Set(granted.filter((l) => planless(data, l.session)).map((l) => planlessAs(data, l.session)))].join(" ") || null;
  if (data.mode === "off")
    return { leaders, why: "Agent claims are Off in this project. Set them to Ask first, at the top of this page, or to Allow in Project details.", without };
  return { leaders, why: leaders.length ? null : `A run needs a leader. Choose ${without ? "another" : "one"} under Leader first.`, without };
}

/** The agent a session is one of: the engine sends to it, and asks billing about it, by this part of its key. */
export const agentOf = (session: string): string => session.split(":")[0];

/**
 * What billing means for a run before it starts, with this leader. Whoever is chosen counts, listed now or not, and so
 * does everyone the run could use. What can't be told is said too: silence would read as nothing being held.
 */
export function startBilling(data: TeamPageData, leader: Pick<TeamLeader, "session"> | undefined): Array<{ tone: "warning" | "info"; text: string }> {
  const { billing } = data;
  if (billing === null)
    return [{ tone: "info", text: `Agent Connector can't tell whether billing would refuse deliveries to this run's sessions. ${THEN_WAIT}` }];
  const out: ReturnType<typeof startBilling> = [];
  const could = new Set([...(leader ? [leader.session] : []), ...(data.candidates ?? []), ...data.holders].map(agentOf));
  const held = billing.filter((b) => b.reason !== null && could.has(b.agent));
  const its = leader && billing.find((b) => b.agent === agentOf(leader.session));
  if (held.length)
    out.push({
      tone: "warning",
      text: `Billing would refuse deliveries to ${list(held.map((b) => b.agentName))} now, so wake-ups to ${held.length === 1 ? "it" : "them"} would wait. ${its?.reason ? "That includes this leader. " : ""}${its?.reason ?? held[0].reason}`,
    });
  if (leader && !its) {
    const name = sessionOf(data, leader.session)?.agentName ?? agentOf(leader.session);
    out.push({ tone: "info", text: `Agent Connector can't tell whether billing would refuse deliveries to ${name} now. ${THEN_WAIT}` });
  }
  if (data.candidates === null) out.push({ tone: "info", text: "This project's sessions couldn't be read, so billing isn't checked for them." });
  return out;
}
const THEN_WAIT = "Where it would, their wake-ups wait.";

/** Who a new run would be led by: the session, and the part of the project it leads. Appointed again, it is the same one. */
export const leaderKey = (l: Pick<TeamLeader, "session" | "scope">): string => `${l.session}|${l.scope ?? ""}`;

/** A leader as the start form lists it: who it is, and what part of the project it leads. No run starts in a part hidden from agents. */
export function leaderLabel(data: TeamPageData, leader: TeamLeader): string {
  const name = sessionName(data, leader.session);
  if (leader.scope === null) return name;
  const hidden = data.workstreams.find((w) => w.id === leader.scope)?.hiddenFromAgents;
  return `${name} · ${partName(data, leader.scope)} only${hidden ? ", hidden from agents" : ""}`;
}

/** What the owner changed of a workstream here, unsaved. A field they didn't touch isn't in it. */
export interface StreamDraft {
  purpose?: string;
  /** The line that was stored when the owner began to write their own. */
  over?: string;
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

/** What the owner's line would replace that they haven't seen where they write it, or null. */
export function overwrites(stream: TeamWorkstream, draft: StreamDraft): string | null {
  if (draft.purpose === undefined || draft.over === undefined || stream.purpose === draft.over || stream.purpose === draft.purpose.trim()) return null;
  return stream.purpose
    ? `It was changed meanwhile to “${stream.purpose}”. Saving replaces that with what you wrote.`
    : "It was emptied meanwhile. Saving puts what you wrote there.";
}

// ---- the page's parts ----

export type PagePart = "streams" | "main" | "side";
/**
 * From these widths of the room a column stands beside the conversation (the same widths in team.css): first the
 * workstreams and agents, then the overview as well. Under them a column opens over the conversation instead.
 */
export const ROOM_WIDTHS = { rail: 760, side: 1100 } as const;

/**
 * The room's columns that stand side by side at a width, in the order they are written and shown: the keyboard goes
 * the way the eye does at every width, and the conversation is never taken away.
 */
export const pageParts = (width: number): readonly PagePart[] =>
  width >= ROOM_WIDTHS.side ? ["streams", "main", "side"] : width >= ROOM_WIDTHS.rail ? ["streams", "main"] : ["main"];

/**
 * Under this height of the room (a short window, or one zoomed in) its parts would leave too little of the
 * conversation: the header then takes one line, the strip over the composer one line that opens, who a message goes
 * to stands in the composer's foot, and the hint under the field is only read aloud (`data-short` in team.css). Over
 * it, all of them fit with the conversation, the composer's row for who a message goes to included.
 */
export const SHORT_ROOM = 600;
export const isShort = (height: number): boolean => height < SHORT_ROOM;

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
  if (data.target)
    return `Each native delivery to a participant in this run, including a wake-up, costs one turn. Owner messages and replies read by polling are free. The limit is ${data.run?.turnLimit} turns for this run only.`;
  const wakes = data.wakes === null ? "" : ", and so does each wake-up";
  return `Each message an agent sends to a session in this project counts as one turn${wakes}. Yours aren't counted, nor is a reply that waits to be read. At ${data.run?.turnLimit}, no more are delivered.`;
}

/** Whether a session is in a turn now: by what its agent says of it, or by the recorded turns where nothing lists it. */
export function inTurn(data: Pick<TeamPageData, "sessions" | "turns">, session: string): boolean {
  const s = sessionOf(data, session);
  if (s && s.open !== null) return s.working || s.state === "running";
  return data.turns?.some((t) => t.session === session && t.endedAt === null) ?? false;
}
/** Whether its agent says that it is in a turn and nothing was heard of that turn for a while: it may be over. */
export const quietTurn = (data: Pick<TeamPageData, "sessions">, session: string): boolean => {
  const s = sessionOf(data, session);
  return s?.state === "running" && !s.working;
};
/** Whether the last turn of a session ended at its agent's usage limit. One that is in a turn again is past it. */
export const atUsageLimit = (data: Pick<TeamPageData, "sessions" | "turns">, session: string): boolean =>
  !inTurn(data, session) && (data.turns?.some((t) => t.session === session && t.ended === "usage-limit") ?? false);

/** Why a run ended, by the engine's code for it. */
export const ENDED: Record<string, string> = {
  completed: "Every task of the plan is done.",
  stopped: "You stopped it.",
  "team-off": "Team was turned off for this project.",
  "project-off": "Agents were turned Off for this project.",
};
/** What an ended run left undone, in a sentence, or "" where every task of it is done or was set aside. */
export function workLeft(data: Pick<TeamPageData, "run" | "tasks">): string {
  const { open, total } = runProgress(data.run, data.tasks);
  return open.length ? `${open.length} of its ${counted(total, "task")} ${open.length === 1 ? "isn't" : "aren't"} done.` : "";
}

export type PageState = "no-run" | "ended" | "paused-all" | "paused" | "limit" | "nothing" | "running";

export interface PageNotice {
  id: string;
  tone: Tone;
  title: string;
  text: string;
}

/**
 * Whether the run goes on. Pause all comes first: it holds every project, this run included. What a run that goes on
 * does or waits for now is `standing`'s to say (web/src/team-standing.ts).
 */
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
    !(data.wakes ?? []).some((w) => w.state === "waiting" || w.state === "sending" || w.state === "sent") &&
    // One that waits for a task outside the run begins by itself once that is done.
    !data.tasks.some((t) => t.column === "in_progress" || t.column === "ready" || t.column === "waiting") &&
    !data.sessions.some((s) => s.working)
  )
    return "nothing";
  return "running";
}

/** What the owner is told at the top of the page, most pressing first. A state that is fine says nothing. */
export function notices(data: TeamPageData): PageNotice[] {
  const out: PageNotice[] = [];
  const state = pageState(data);
  // With no run open there is nothing to hold: the form that starts one says it instead.
  const held = runOpen(data) ? (data.billingHeld ?? []) : [];
  if (held.length)
    out.push({
      id: "billing",
      tone: "warning",
      title: "Billing holds some agents",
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
  if (state === "ended")
    out.push({
      id: "ended",
      tone: "neutral",
      title: "This run has ended",
      text: [ENDED[data.run?.reason ?? ""] ?? "It ended.", workLeft(data)].filter(Boolean).join(" "),
    });
  if (state === "nothing")
    // Where sessions are organized, the page also has what others work on and ask: this is said of the run alone.
    out.push({
      id: "nothing",
      tone: "neutral",
      ...(data.organization
        ? { title: "Nothing to do in the run right now", text: "None of its tasks is ready or being worked on, and none of them waits for you." }
        : { title: "Nothing to do right now", text: "No task is ready or being worked on, and nothing waits for you." }),
    });
  // Not while it can't propose one: the page asks for that to be put right first.
  if (state === "running" && data.leader && !data.leader.lacks.length && !data.planBlocked && !data.planStalled && data.needsPlan)
    out.push({
      id: "needs-plan",
      tone: "info",
      title: "This run needs a plan",
      text:
        data.wakes === null
          ? "This version doesn't ask the leader by itself. Tell it in its own conversation to read its tasks and propose a plan."
          : "The leader is asked for one by a wake-up. Run status says when that waits, and why.",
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
  if (data.turns === null || data.unfinished === null) out.push("How each turn of a session ended.");
  if (data.billingHeld === null) out.push("Which agents your billing setting would hold back now.");
  if (data.moreUpdates === null) out.push("What its sessions sent about their tasks. Each task's own card in Plan has the newest.");
  return out;
}

// ---- what needs the owner ----

/** Why a task is marked as needing the owner, each in a sentence with what settles it. */
export const NEEDS_OWNER: Record<NeedsOwnerReason, string> = {
  plan: "The plan marked it as yours to confirm. Confirm it, or drop the mark and leave it to its review.",
  owner: "You marked it as yours to confirm. Confirm it, or drop the mark and leave it to its review.",
  "sensitive-change":
    "A turn changed migrations, billing, authorization or a release, or deleted a file. Look at what changed, then confirm it, or accept the change and leave it to its review.",
  unassessed: "What a turn changed isn't known in full. Look at the work yourself, then confirm it, or accept it as it is and leave it to its review.",
  disagreement: "Two reviews in a row asked for changes, so Agent Connector tells its worker nothing more. Settle it with them, then let them go on.",
  unassignable:
    "Its session couldn't be offered it: it isn't listed in this project, or can't take tasks. Open that session and offer it again, or name another.",
  "late-change": "Something about its work was found only after it was completed. Look at what was found, then accept it.",
};
/** The same for a mark that keeps the completion for the owner, while the work can't be confirmed: it isn't proposed, or needs something first. */
const MARK_ALONE: Partial<Record<string, string>> = {
  plan: "The plan marked it as yours to confirm. You can drop the mark and leave it to its review.",
  owner: "You marked it as yours to confirm. You can drop the mark and leave it to its review.",
  "sensitive-change":
    "A turn changed migrations, billing, authorization or a release, or deleted a file. Look at what changed. You can accept the change and leave it to its review.",
  unassessed: "What a turn changed isn't known in full. Look at the work yourself. You can accept it as it is and leave it to its review.",
};
/**
 * The marks that still ask something of the owner. Once its run has ended, no rule waits for one: only a change found
 * late and a disagreement are left to settle. Once the task is finished, only the late change.
 */
export const marksOf = (data: RunState, task: Pick<TeamTask, "needsOwner" | "column">): NeedsOwnerReason[] =>
  task.needsOwner.filter((r) => r === "late-change" || (task.column !== "done" && task.column !== "cancelled" && (r === "disagreement" || runOpen(data))));
/** The marks that keep a task's completion for the owner, each as the reason they confirm it. */
const KEEPS: Partial<Record<string, string>> = {
  plan: "the plan marked it as yours",
  owner: "you marked it as yours",
  "sensitive-change": "a turn changed files that always need you",
  unassessed: "what a turn changed isn't known in full",
};
export const needsOwner = (reason: string): string => (NEEDS_OWNER as Record<string, string>)[reason] ?? "Agent Connector marked it as yours to decide.";

/** Whether the owner can confirm a task's proposed work now: by the engine's word, or as the board has it where the engine says nothing of its tasks. */
const canConfirm = (data: Pick<TeamPageData, "taskStates">, task: TeamTask): boolean =>
  workOf(data, task)?.can.includes("confirm") ?? !!task.proposal?.confirmable;
/** Why a task is marked, with what the owner can do about it now. */
export const markSaid = (data: Pick<TeamPageData, "taskStates">, task: TeamTask, reason: string): string =>
  (canConfirm(data, task) ? undefined : MARK_ALONE[reason]) ?? needsOwner(reason);

/** Why a task that isn't marked is listed for the owner, by the engine's code for it: the state in short, and the sentence. */
const LISTED: Record<string, { label: string; says: string }> = {
  "no-progress": {
    label: "Held: no progress",
    says: "Its review rounds stopped making progress, so nobody is asked for another. Its leader can look into it, ask an arbiter, or hand it to you. You can name another reviewer or worker.",
  },
  "offer-declined": { label: "Offer declined", says: "Its session declined it. Offer it again, or name another session." },
  "offer-expired": { label: "Offer expired", says: "Its session didn't answer the offer in time. Offer it again, or name another session." },
  "claim-released": { label: "Given back", says: "Its session gave it back before it was done. Offer it again, or name another session." },
  "claim-lapsed": { label: "Claim lapsed", says: "Its session reported nothing for too long, so its claim ended. Offer it again, or name another session." },
  "claim-revoked": { label: "Claim ended", says: "Its claim was ended before it was done. Offer it again, or name another session." },
  "session-unread": {
    label: "Its session can't be checked",
    says: "For some time nothing has said whether its session is there, or which project its folder is in, so the task isn't offered to it. It is offered by itself once that can be told. You can also name another session.",
  },
  "folder-unread": {
    label: "Its folder can't be looked at",
    says: "For some time no look at its session's folders could be made, so the task isn't offered to it: what changed there before would be taken for its work. It is offered by itself once the folder can be read. You can also name another session.",
  },
  "turn-quiet": {
    label: "Its turn may be stuck",
    says: "The session it waits for has been in one turn for an hour or more without a sign of work. It may still be working, so nothing was ended and nobody was named in its place. Look in its conversation: it may be waiting there for an answer or a permission.",
  },
  "waits-in-circle": {
    label: "Tasks wait for each other",
    says: "It comes after a task whose worker waits for this one, so neither can go on. Answer that worker in its conversation, or open this task in Plan and change what it comes after.",
  },
  "dependency-cancelled": {
    label: "Comes after a cancelled task",
    says: "It comes after a task that was cancelled, so it can't be finished as it is. Open this task in Plan and change what it comes after, then approve it as it stands. Or reopen the cancelled one.",
  },
  "advisory-review": {
    label: "Yours to confirm",
    says: "Its reviewer's verdict is advice only here: it is below the level this project's reviews count from, or it was when it was given.",
  },
};
/**
 * The engine asks no more: a session was told of its part twice and ended its turns without doing it. By what it was
 * last asked for (`listed.last`). `reviews`: the part was its reviewer's, not its worker's.
 */
const STALLED: Record<string, { label: string; says: string; reviews?: true; settles: string[] }> = {
  "task-offered": {
    label: "Offer not answered",
    says: "Its session ended its turns without answering the offer. Ask it in its own conversation, or name another session.",
    settles: [],
  },
  "work-open": {
    label: "Stopped before it was done",
    says: "Its session ended its turns with this unfinished. Ask it in its own conversation, or end its claim and name another session.",
    settles: ["end-claim"],
  },
  "changes-requested": {
    label: "Changes not made",
    says: "A review asked for changes, and its session ended its turns without making them. Ask it in its own conversation, or end its claim and name another session.",
    settles: ["end-claim"],
  },
  "review-ready": {
    label: "Not reviewed",
    says: "Its reviewer ended its turns without a verdict. Ask it in its own conversation, name another reviewer, or confirm the work yourself.",
    reviews: true,
    settles: ["confirm"],
  },
};
/** A task the owner set aside while its run goes on, by what they did. Its record is theirs to change, so the engine waits. */
const ASIDE: Record<string, { label: string; says: string }> = {
  "task-cancelled": { label: "Cancelled", says: "You cancelled it, and the run can't end without it. Reopen it in Plan, or stop the run." },
  "task-blocked": {
    label: "Blocked by you",
    says: "You set it to Blocked, so no session is asked to go on with it. Set it back to Open in Plan, or stop the run.",
  },
  "task-in_progress": {
    label: "Set in progress by you",
    says: "You set it to In progress, so no session is asked to go on with it. Set it back to Open in Plan, or stop the run.",
  },
  "task-moved": {
    label: "Moved out of this project",
    says: "You moved it out of this project, and the run can't end without it. Put it back in this project in Plan, or stop the run.",
  },
};
/** Why a review that approved the work doesn't complete it, and never will as things stand, by the engine's code for it. */
const RULE_CANNOT: Record<string, string> = {
  "verification-failed":
    "The reviewer approved this proposal, but the worker reported a failed check. Confirm it, or decline it and ask for a corrected proposal.",
  "needs-report": "A review approved it, but its worker proposed it without a completion report, so the review doesn't complete it. Confirm it, or decline it.",
  "criterion-not-met":
    "A review approved it, but its worker didn't report every criterion as met, so the review doesn't complete it. Confirm it, or decline it.",
  "reviewer-revoked":
    "A review approved it, but its reviewer's access to Agent Connector was revoked since, so the review doesn't complete it. Confirm it, or name another reviewer.",
  separation:
    "A review approved it, but its reviewer isn't separate enough from the sessions that held the task, so the review doesn't complete it. Confirm it, or name another reviewer.",
  "evidence-full":
    "A review approved it, but the task has no room for all of its evidence, so nothing can complete it as it is. Decline it, and ask its worker to propose it again with less.",
};
/** What an approved task's completion waits for, by the engine's word: once that is so it completes, and why it hasn't yet. */
const COMPLETES: Record<string, { once: string; not: string }> = {
  "turn-open": { once: "every turn of its sessions has ended", not: "a turn of one of its sessions hasn't ended" },
  "changes-pending": { once: "what its sessions' turns changed has been measured", not: "what one of its turns changed hasn't been measured" },
  history: { once: "its sessions' logs have been read to their end", not: "the log of one of its sessions couldn't be read to its end" },
  folder: { once: "the folders its sessions worked in have been looked at", not: "the folders its sessions worked in couldn't be looked at" },
  "dependency-not-done": { once: "what it comes after is done", not: "a task it comes after isn't done" },
  "separation-unknown": {
    once: "it can be told how its reviewer relates to the sessions that held it",
    not: "how its reviewer relates to the sessions that held it can't be told",
  },
};
/** What a task that hasn't begun waits for, likewise. */
const STARTS: Record<string, string> = {
  "dependency-not-done": "It can start once what it comes after is done.",
  room: "It is offered once its session has room for another task.",
  "session-unread": "It is offered once it can be told whether its session is there.",
  "folder-unread": "It is offered once its session's folders have been looked at.",
};

/**
 * What stopped the look at a session's folder that an offer waits for, by the engine's code for it (`folder`, a
 * TeamFolderBlocker): the state in short, what was found, and what the owner can do. The folder is named, since a
 * session can be at work in more than one.
 */
export function folderBlockAs(b: TeamFolderBlocker): { label: string; found: string; recovery: string } {
  const seconds = (ms: number) => `${Math.max(1, Math.round(ms / 1000))} s`;
  const elsewhere = "open a session for this task in a checkout of its own, such as a new Git worktree, and name that session here";
  if (b.code === "too-many-entries")
    return {
      label: "Its folder holds too much to look through",
      found: `${b.folder} holds more than ${b.limit.toLocaleString("en-US")} files and folders, not counting dependency folders, build output and other checkouts inside it.${b.most ? ` Of what was read, most is under ${b.most.path} (${b.most.entries.toLocaleString("en-US")}).` : ""}`,
      recovery: `Move what fills the folder out of it, or ${elsewhere}.`,
    };
  if (b.code === "too-slow") {
    const step = { files: "Reading", git: "Git's list of the files in", snapshot: "The snapshot of", wait: "" }[b.step];
    return {
      label: "Its folder takes too long to look at",
      found:
        b.step === "wait"
          ? `The last offer waited ${seconds(b.ms)} for a look at ${b.folder}, and the look wasn't over. Nothing failed.`
          : `${step} ${b.folder} took longer than ${seconds(b.ms)}.`,
      recovery: `Team tries again by itself. If it stays so, ${elsewhere}.`,
    };
  }
  if (b.code === "unreadable")
    return {
      label: "A folder of its session can't be read",
      found: `${b.path ? `${b.path} in ${b.folder}` : b.folder} couldn't be read (${b.error}).`,
      recovery: "Check that it is there and that Agent Connector may read it. Team tries again by itself.",
    };
  if (b.code === "unplaced")
    return {
      label: "Its folder isn't in a project",
      found: `Which project ${b.folder} is in couldn't be read.`,
      recovery: "Check that the folder is in one of your projects, or name another session.",
    };
  if (b.code === "failed")
    return {
      label: "The look at its folder failed",
      found: `The look at ${b.folder} failed: ${b.error}`,
      recovery: `Team tries again by itself. If it stays so, ${elsewhere}.`,
    };
  return {
    label: "Its folder's snapshot failed",
    found: `Git couldn't take a snapshot of ${b.folder}: ${b.error}`,
    recovery: `Team tries again by itself. If it stays so, ${elsewhere}.`,
  };
}

/** The engine's own line on a wait, word for word (NOTED_WAIT, src/team-waits.ts). Any other line is its holder's. */
export const NOTED = "Noted by Agent Connector: the checks of its branch were still running.";
/** What a holder says it started that finishes by itself, by the kind it gave (src/team-waits.ts). */
const STARTED: Record<string, string> = { tests: "its tests", build: "a build", ci: "a CI check" };
type Background = TeamTaskView["background"];
/** The same in a badge. */
export const backgroundLabel = (wait: Background): string =>
  ({ tests: "Waits for its tests", build: "Waits for a build", ci: "Waits for CI" })[wait?.kind ?? ""] ?? "Waits for background work";
/** The same inside a sentence, with until about when. */
export const startedAs = (wait: Background): string =>
  `${(wait && STARTED[wait.kind]) ?? "something its holder started"}${wait ? `, until about ${clock(wait.until)}` : ""}`;
/**
 * A holder's wait on something it started (docs/team-recovery.md), in a sentence: what, until about when, and that
 * nothing is asked of it before then. Its one line about it is its own words, and is said as that. Where the engine
 * noted the wait (src/team-waits.ts, NOTED_WAIT), that line says so itself.
 */
function backgroundAs(wait: { kind: string; note: string; until: number } | undefined): string {
  const until = wait ? ` until about ${clock(wait.until)}` : "";
  const noted = wait?.note === NOTED;
  const said = wait?.note ? (noted ? ` ${wait.note}` : ` In its own words: “${wait.note}”`) : "";
  const began = noted
    ? "Its branch's checks run, and it waits for them"
    : `Its holder started ${(wait && STARTED[wait.kind]) ?? "something that finishes by itself"} and waits for it`;
  return `${began}${until}. It is asked for nothing meanwhile, and is woken for the task by then.${said}`;
}

/** What a task waits for that needs nobody, in a sentence, or null: nothing, or something the owner is shown it for. */
export function waitsAs(data: RunData, task: TeamTask): string | null {
  const work = workOf(data, task);
  if (!work?.waits || work.listed || !runOpen(data)) return null;
  if (work.waits === "completion") return "It completes by itself in a moment.";
  if (work.waits === "background") return backgroundAs(work.background);
  // Said with what was found: the owner needn't wait ten minutes to learn that the folder is the wrong one.
  if (work.waits === "folder-unread" && work.folder) {
    const block = folderBlockAs(work.folder);
    return `${STARTS["folder-unread"]} The last look couldn't be made: ${block.found} ${block.recovery}`;
  }
  const [starts, completes] = [STARTS[work.waits], COMPLETES[work.waits]];
  // Some codes can be said of both. One that is held has begun.
  if (starts && !(completes && work.claim?.state === "active")) return starts;
  return completes ? `It completes by itself once ${completes.once}.` : "It goes on by itself, once something this page has no words for has happened.";
}

/** Why a blocked worker is still blocked, where nobody but the owner will act on it now, by the engine's code for it. */
const BLOCKED: Record<string, string> = {
  answered: "It is still blocked after its leader's answers, so its leader is asked no more.",
  unanswered: "Its leader was told, and ended its turn without an answer.",
  circular: "It waits for a task that waits for it, so neither can go on and its leader isn't asked.",
  "no-leader": "No leader is asked about it: this run has none now, or its worker leads it.",
};
/** Whether a blocked worker is the owner's alone to answer now. */
export const blockedForOwner = (data: RunData, task: TeamTask): boolean => workOf(data, task)?.listed?.reason === "worker-blocked";
/** Whether a blocked worker's leader is asked first: the owner can answer it too, and needn't yet. */
export function blockedForLeader(data: TeamPageData, task: TeamTask): boolean {
  const work = workOf(data, task);
  return runOpen(data) && !!work?.applies && !work.listed && !!data.leader && data.leader.session !== task.holder;
}
/** Whose a blocked worker is to answer, with what settles it. */
export function blockedAs(data: TeamPageData, task: TeamTask): string {
  const work = workOf(data, task);
  if (work?.listed && blockedForOwner(data, task))
    return `${BLOCKED[work.listed.last ?? ""] ?? "Nobody else will act on it now."} Answer it in its worker's conversation, change the task in Plan, or end its claim.`;
  return blockedForLeader(data, task)
    ? "Its leader is asked first. You can answer it too, in its worker's conversation."
    : "You can answer it in its worker's conversation.";
}

/** Why the session that holds a task can't hand in its work, by the engine's code for it. */
function cannotReport(who: string, why: string | null): string {
  if (why === "note-cap")
    return `${who} has written every report one claim may have, so it can't propose this work as done. End its claim, then offer the task again.`;
  if (why === "no-tool")
    return `${who} isn't given the tool to report with, so it can't propose this work as done. End its claim, then name a session of another agent.`;
  return `${who} can't propose this work as done now. End its claim, then offer the task again or name another session.`;
}

/** Why the session a task is offered to can't accept it, by the engine's code for it. */
function cannotClaim(who: string, why: string | null): string {
  return why === "no-tool"
    ? `It was offered to ${who}, which isn't given the tool to claim it with. In this task, name a session of another agent to do it.`
    : `It was offered to ${who}, which can't claim it now. In this task, name another session to do it.`;
}

/** The state of a task whose part of the project can't be used now. */
const UNAVAILABLE = "Its workstream is unavailable";
/** Whether a task's part was suspended while a session holds it: its claim is ended before it can be delegated again. */
export const heldAdrift = (data: RunData, task: TeamTask): boolean => task.suspended && !!workOf(data, task)?.can.includes("end-claim");
/** That no session can do anything with a task because its part of the project was suspended or can't be verified, with what settles it, or null. */
export function adriftAs(data: RunData, task: TeamTask): string | null {
  const work = workOf(data, task);
  if (!work?.applies || !runOpen(data) || work.status !== "open") return null;
  const [part, nobody] = [task.part === null ? "This project" : partName(data, task.part), "so no session can do anything with this one."];
  // Suspended, with nothing of it open, and it still can't be delegated there: the part itself isn't there to delegate to.
  const first = work.can.includes("delegate-task")
    ? "Delegate"
    : heldAdrift(data, task)
      ? "End its claim, then delegate"
      : work.offer?.state === "pending" || task.asks
        ? "Once its offer has ended, delegate"
        : null;
  if (task.suspended && first) return `${part} was suspended for its tasks, ${nobody} ${first} it there again and approve it as it then stands.`;
  if (!task.suspended && work.listed?.reason !== "scope-unavailable") return null;
  return `${part} can't be verified now, ${nobody} If the workstream is archived, restore it. If the project's folder can't be read, put that right.`;
}

/** `confirm`: whether this project's settings let the owner confirm it as it is. Not said where they don't. */
const ruleCannot = (why: string | null, confirm: boolean): string => {
  const said = RULE_CANNOT[why ?? ""] ?? "A review approved it, but it can't complete it as things stand. Confirm it, or decline it.";
  return confirm ? said : said.replace(/Confirm it, or (\w)/, (_, next: string) => next.toUpperCase());
};
/** Why the reviewer a task names can't take its review, by the engine's code for it, with what settles it: also to `confirm` it, where they can. */
function reviewerCannot(data: RunData, task: TeamTask, why: string | null, confirm: boolean): string {
  const or = confirm ? ", or confirm it yourself." : ".";
  const nameOr = `${confirm ? "" : "or "}name another reviewer${or}`;
  const who = sessionName(data, task.reviewer);
  if (why === "access-revoked") return `${who}'s access to Agent Connector is revoked, so it can't take this review. Restore its access, ${nameOr}`;
  if (why === "not-separate")
    return `${who} held this task, or isn't separate enough from a session that did, so it can't take this review. Name another reviewer${or}`;
  if (why === "separation-unknown")
    return `How ${who} relates to a session that held this task can't be told now, so it can't take this review yet. Name another reviewer${or}`;
  if (why === "scope-unavailable")
    return `This task's part of the project can't be verified now, so ${who} can't take this review. Make the project's folder and workstream available again.`;
  if (why === "no-tool") return `${who} isn't given the tool to review with, so it can't take this review. Name another reviewer${or}`;
  if (why !== "needs-role") return `${who} can't take this review now. Name another reviewer${or}`;
  const give = sessionOf(data, task.reviewer)?.open === false ? "Open its session to give it" : "Give it";
  return task.part === null
    ? `${who} hasn't the role to review here, so it can't take this review. ${give} that role, ${nameOr}`
    : `${who} hasn't the role to review in ${partName(data, task.part)}, so it can't take this review: a role for the whole project doesn't reach this task. ${give} that role there, ${nameOr}`;
}
/** Listed for something this page says elsewhere: a mark, proposed work that is the owner's to decide, or an edit. */
const SAID_ELSEWHERE = new Set([
  "advisory-review",
  "completion-waiting",
  "late-change",
  "no-reviewer",
  "reviewer-cannot-review",
  "rule-cannot-complete",
  "task-edited",
  "unassignable",
  "worker-blocked",
]);
/**
 * What offering a task again doesn't change. The engine still tries the first two by itself, and lists them no more once
 * that works. The others are settled in the tasks' own records, the third also by an answer to the worker that waits.
 */
const NOT_BY_OFFERING = new Set(["session-unread", "folder-unread", "waits-in-circle", "dependency-cancelled"]);
/** The same for a code without words of its own: an offer or a claim that ended some other way, or one a later engine adds. */
/** Short version of the same engine listing for the Workbench task row. */
export function teamListingLabel({ reason, last }: Pick<NonNullable<TeamTaskView["listed"]>, "reason" | "last">) {
  if (reason === "stalled") {
    if (last === "task-edited") return "Changed after Team approval";
    const turn = STALLED[last ?? ""];
    return turn ? "Stalled · " + turn.label : "Nobody is acting on it";
  }
  if (reason === "task-cancelled") return "Cancelled · Team still needs this task";
  if (reason === "task-edited") return "Changed after Team approval";
  if (reason === "late-change") return "Late change in Team";
  return ASIDE[reason]?.label ?? listedAs(reason).label;
}

function listedAs(reason: string): { label: string; says: string } {
  if (LISTED[reason]) return LISTED[reason];
  if (reason.startsWith("offer-"))
    return { label: "Offer ended", says: "Its offer ended before its session took it. Offer it again, or name another session." };
  if (reason.startsWith("claim-")) return { label: "Claim ended", says: "Its claim ended before it was done. Offer it again, or name another session." };
  return { label: "Waits for you", says: "Agent Connector does nothing more with it by itself. Look at it, and offer it again or name another session." };
}

/** Why the run's leader isn't told of what is listed for the owner, by the engine's code for it (`listed.leaderUntold`). */
const UNTOLD: Record<LeaderUntold, string> = {
  identity:
    "Its leader can't be told: Agent Connector knows that session by its session id only, and shows such a session no more of a task than any other. It is told if its identity is confirmed while this still waits.",
  role: "Its leader can't be told: the role it leads by doesn't let it see more of this task now. It is told if that changes while this still waits.",
};
/** That only the owner knows of what a task is listed for, with why, or null. */
export function leaderUntold(data: Pick<TeamPageData, "taskStates">, task: Pick<TeamTask, "id">): string | null {
  const why = workOf(data, task)?.listed?.leaderUntold;
  return why ? UNTOLD[why] : null;
}

/** What the engine says of a task's place in the run, or undefined where it says nothing. */
export const workOf = (data: Pick<TeamPageData, "taskStates">, task: Pick<TeamTask, "id">): TeamTaskView | undefined => data.taskStates?.[task.id];

/**
 * What the owner did to a task of an open run that keeps the run waiting, or null: they cancelled it, moved it out, or
 * set its status themselves. The engine then says that only its record settles it (`edit-task`), also where it still
 * lists the task for something that happened before.
 */
export function asideAs(data: RunData, task: TeamTask): { label: string; says: string } | null {
  const work = workOf(data, task);
  if (!work?.can.includes("edit-task")) return null;
  return ASIDE[work.applies ? `task-${work.status}` : "task-moved"] ?? null;
}

/** Why nothing more happens with a task by itself, though nothing about its work is the owner's to judge. */
export interface Stopped {
  /** The state in short, and why with what settles it. */
  label: string;
  says: string;
  /** The controls that settle it (TaskAct.act). */
  settles: string[];
  /** The session that stopped, to be asked in its own conversation, or null. */
  talk: string | null;
}

/** Whether a task is held after review rounds without progress while its run's leader or an arbiter is asked, not the owner. */
export function heldByOthers(data: RunData, task: TeamTask): boolean {
  const held = workOf(data, task)?.hold?.with;
  return held === "with-leader" || held === "with-arbiter";
}

/** Why a held task is held and whose step it waits for, by the engine's own word for that, or null where it says none. */
export function heldTaskAs(data: RunData, task: TeamTask): { label: string; says: string } | null {
  const work = workOf(data, task);
  if (!work?.hold) return null;
  const why = "Its review rounds stopped making progress, so nobody is asked for another.";
  if (work.hold.with === "with-arbiter")
    return { label: "Held for an arbiter", says: `${why} An arbiter is asked to rule on what is disputed. You can name another reviewer or worker instead.` };
  if (work.hold.with === "with-leader")
    return {
      label: "Held for its leader",
      says: `${why} Its leader is asked to look into it: it can ask an arbiter or hand it to you. You can name another reviewer or worker instead.`,
    };
  return { label: "Held: no progress", says: `${why} It waits for you now. Settle it with them, or name another reviewer or worker.` };
}

/**
 * How the latest arbitration of a task stands, in the page's words, or null where none was asked for. The arbiter's
 * own summary isn't in it: that is an agent's text, and is shown as said by it.
 */
export function arbitrationAs(data: RunData & Pick<TeamPageData, "sessions">, task: TeamTask): string | null {
  const work = workOf(data, task);
  const a = work?.arbitration;
  if (!a) return null;
  const arbiter = sessionName(data, a.arbiter);
  // Still open, and the hold is the owner's: what let the leader manage it has ended, so no ruling would be taken.
  if (a.state === "open" && a.current && work.hold?.with === "with-owner")
    return `${arbiter} was asked to rule on it, and can't: nothing lets this run's leader manage its review rounds now.`;
  if (a.state === "open") return `${sessionName(data, a.askedBy)} asked ${arbiter} to rule on it at ${moment(a.askedAt)}. It has until ${moment(a.lapsesAt)}.`;
  if (a.state === "ruled")
    return `${arbiter} ruled${a.endedAt === null ? "" : ` at ${moment(a.endedAt)}`}: ${a.upheld} upheld, ${a.dismissed} dismissed. A ruling approves nothing.`;
  const why = {
    lapsed: `${arbiter} didn't rule in time.`,
    escalated: "Its leader handed the task to you before there was a ruling.",
    apart: `${arbiter} approved this workstream's plan, so it can't rule here.`,
    "hold-ended": "What it was about was over before there was a ruling.",
  };
  return `An arbitration ended. ${a.ended ? why[a.ended] : "There was no ruling."}`;
}

/**
 * Why a task waits for the owner because nobody is acting on it, or null: its offer or claim ended, nobody took it, or
 * the session it waits for stopped. A mark, an edit or a late change has its own words.
 */
export function stoppedAs(data: RunData, task: TeamTask): Stopped | null {
  const listed = workOf(data, task)?.listed;
  if (!listed || asideAs(data, task) || changedAfterApproval(task)) return null;
  // Before whatever else it was listed for: until its part is there again, nothing else can be done with it.
  const adrift = adriftAs(data, task);
  if (adrift) return { label: UNAVAILABLE, says: adrift, settles: ["delegate-task", ...(heldAdrift(data, task) ? ["end-claim"] : [])], talk: null };
  if (SAID_ELSEWHERE.has(listed.reason)) return null;
  if (listed.reason === "worker-cannot-report")
    return { label: "Can't hand in its work", says: cannotReport(sessionName(data, task.holder), listed.last), settles: ["end-claim"], talk: null };
  if (listed.reason === "worker-cannot-claim")
    return { label: "Can't be taken", says: cannotClaim(sessionName(data, workOf(data, task)?.offer?.to ?? task.agent), listed.last), settles: [], talk: null };
  if (listed.reason === "turn-quiet")
    return { ...listedAs(listed.reason), settles: [], talk: STALLED[listed.last ?? ""]?.reviews ? task.reviewer : (task.holder ?? task.agent) };
  const block = listed.reason === "folder-unread" ? workOf(data, task)?.folder : null;
  if (block) {
    const { label, found, recovery } = folderBlockAs(block);
    return {
      label,
      says: `Team looks at a session's folder before it offers a task there, so that what changed earlier isn't taken for the task's work. It couldn't: ${found} ${recovery} The task is offered by itself once the folder can be looked at.`,
      settles: [],
      talk: null,
    };
  }
  if (listed.reason !== "stalled")
    return { ...(heldTaskAs(data, task) ?? listedAs(listed.reason)), settles: NOT_BY_OFFERING.has(listed.reason) ? [] : ["offer-again"], talk: null };
  const by = STALLED[listed.last ?? ""];
  if (by) {
    const says =
      by.reviews && !canConfirm(data, task)
        ? "Its reviewer ended its turns without a verdict. Ask it in its own conversation, or name another reviewer."
        : by.says;
    return { label: by.label, says, settles: by.settles, talk: by.reviews ? task.reviewer : (task.holder ?? task.agent) };
  }
  // Nobody ever had it.
  return {
    label: "Nobody is acting on it",
    says: "It can start, and no session holds it or was offered it. Name the session that does it.",
    settles: ["offer-again"],
    talk: null,
  };
}

/**
 * Why a task's proposed work is the owner's to decide, each reason a sentence; none while its review is on its way or
 * completes it by itself. These are the cases the engine's own rule leaves (TeamWork.complete): a mark, a verdict that
 * counts for nothing here, nobody who could review it, and an approval the rule can never act on. Where no rule runs,
 * every proposal the owner could confirm now is theirs.
 */
export function whyYours(data: RunData & Pick<TeamPageData, "tasks">, task: TeamTask): string[] {
  const p = task.proposal;
  if (!p) return [];
  // The run is over, and its rules with it: the task is one of the project's own again. Work sent back is its session's.
  if (data.run?.state === "ended") {
    const full = workOf(data, task)?.proposal?.confirmNeeds === "evidence-full";
    if (p.verdict === "changes-requested" || !(p.confirmable || full || task.needsOwner.length)) return [];
    const decide = full
      ? "The task has no room for all of its evidence, so decline it in Plan."
      : confirmWaits(data, task)
        ? "Decide on it in Plan."
        : "Confirm it or decline it in Plan.";
    return [`Its run has ended, so nothing completes it by itself. ${decide}`];
  }
  // Sent back, it is its worker's again. What it is marked with waits until it is proposed anew.
  if (p.verdict === "changes-requested") return [];
  const out = task.needsOwner.filter((r) => r in KEEPS).map((r) => markSaid(data, task, r));
  const work = workOf(data, task);
  if (!work?.applies) return out.length || !p.confirmable ? out : ["Nothing completes it by itself. Confirm it, or decline it."];
  const last = work.listed?.last ?? null;
  // Not said where the engine's confirmation needs something first, such as a review that counts or a task it comes
  // after: confirmWaits says what.
  const confirm = canConfirm(data, task);
  const why: Record<string, () => string> = {
    "advisory-review": () =>
      `${LISTED["advisory-review"].says} ${confirm ? "Confirm it yourself, or name another reviewer." : "Name a reviewer whose verdict counts here."}`,
    "rule-cannot-complete": () => ruleCannot(last, confirm),
    "reviewer-cannot-review": () => reviewerCannot(data, task, last, confirm),
    "no-reviewer": () => `Nobody is named to review it. ${confirm ? "Confirm it yourself, or name a reviewer." : "Name a reviewer."}`,
    "completion-waiting": () =>
      `A review approved it, and it has waited long to complete by itself: ${COMPLETES[last ?? ""]?.not ?? "what it waits for hasn't come"}. ${
        confirm ? "Look at the work and confirm it. Or leave it: it completes once that has changed." : "It completes once that has changed."
      }`,
  };
  const says = why[work.listed?.reason ?? ""];
  return says ? [...out, says()] : out;
}

/** What the owner's own confirmation of proposed work still waits for, or null: it can be made now, or a card of its own says why not. */
export function confirmWaits(data: RunData & Pick<TeamPageData, "tasks">, task: TeamTask): string | null {
  const work = workOf(data, task);
  if (work?.proposal?.state !== "pending" || work.can.includes("confirm")) return null;
  if (work.listed?.reason === "rule-cannot-complete" && work.listed.last === "evidence-full") return null;
  if (work.proposal.confirmNeeds)
    return `Confirming needs ${confirmationNeed(work.proposal.confirmNeeds, work.proposal.openTurn, (s) => sessionName(data, s))}. You can still decline.`;
  const before = data.tasks.filter((t) => task.dependencies.includes(t.id) && t.column !== "done");
  if (before.length) return `It can't be confirmed before ${list(before.map((t) => `“${t.title}”`))} is done. You can still decline.`;
  // Nothing else keeps it that has no card of its own, so it is one of those this page has no title for.
  const outside = task.dependencies.some((d) => !data.tasks.some((t) => t.id === d));
  return outside && !adriftAs(data, task) && !changedAfterApproval(task)
    ? "It can't be confirmed before a task outside this run that it comes after is done. You can still decline."
    : null;
}

// ---- what the owner can do with a task ----

/** One thing the owner can press for a task. */
export interface TaskAct {
  /** The engine's name for it (TeamTaskView.can), and for `clear-mark` the one reason it clears. */
  act: string;
  label: string;
  action: TeamAction;
  /** What is asked first, for what can't be taken back. */
  question?: string;
  danger?: true;
  /** What it is done to, as the page shows it now: a control made for one is never pressed for another. */
  subject: string;
  /** What it does or leaves beside what its label says, to read behind it. */
  leaves?: string;
}

/** What clearing one reason is called. The others stay: each control clears the one it names. */
const CLEARS: Record<Exclude<NeedsOwnerReason, "unassignable">, string> = {
  "late-change": "Accept the change",
  disagreement: "Let them go on",
  "sensitive-change": "Accept the changed files",
  unassessed: "Accept it unmeasured",
  plan: "Drop the plan's mark",
  owner: "Drop your own mark",
};

/** What is left of a task's mark once one reason is cleared, to read behind the label of the control that clears it. */
function leftBy(data: TeamPageData, task: TeamTask, marks: readonly NeedsOwnerReason[], cleared: NeedsOwnerReason): string {
  const left = marks.filter((r) => r !== cleared);
  if (left.includes("disagreement")) return "it still waits for you, because two reviews in a row asked for changes.";
  if (cleared === "late-change" && (task.column === "done" || task.column === "cancelled")) return `the task stays ${task.column}.`;
  if (!runOpen(data)) return "its run has ended, so you confirm its work in Plan.";
  const kept = left.flatMap((r) => KEEPS[r] ?? []);
  if (kept.length) return `you will still confirm it, because ${list(kept)}.`;
  // What isn't a mark can keep it as well, and is said with the task.
  const unmarked = task.proposal && task.proposal.verdict !== "changes-requested" && whyYours(data, { ...task, needsOwner: [] }).length;
  if (unmarked) return "you will still confirm it, for what else is said here.";
  // Nobody is asked to review it then, so its work would come back to the owner.
  return task.reviewer || task.proposal?.verdict === "approved"
    ? "its review can then complete it."
    : "a review can then complete it, once you name a reviewer.";
}

/** What stopping a run means, asked before it. */
export const STOP_QUESTION = "Stop this run? Its tasks stay as they are, and nothing more is started for it. A stopped run can't be started again.";

/** Why a task has no buttons for a moment, where the board and the run's answer differ about it. */
export const SETTLING = "This task just changed. What you can do with it shows again once the page has read the whole change.";

/**
 * What the owner can press for a task, in the order to offer it: only what the engine says they can do now (`can`),
 * and nothing while the page has two different readings of the task. Naming sessions isn't here: that is a choice,
 * made in the task's own form. With no word from the engine, only approving an edited task, which every engine with
 * runs takes.
 */
export function taskActs(data: TeamPageData, task: TeamTask): TaskAct[] {
  if (task.settling) return [];
  const work = workOf(data, task);
  const can = work ? work.can : runOpen(data) && changedAfterApproval(task) ? ["approve-task"] : [];
  const out: TaskAct[] = [];
  const holder = work?.claim ? sessionName(data, work.claim.session) : "Its worker";
  // Before the approval: delegating makes another revision, so one approval after it is enough. A part that wasn't
  // suspended has the task already, so delegating it there is refused, whatever else is wrong with it.
  if (task.suspended && can.includes("delegate-task"))
    out.push({
      act: "delegate-task",
      label: "Delegate it again",
      action: { to: "scope", request: { kind: "delegate", project: data.project, scope: task.part ?? "", task: task.id } },
      subject: `${task.part}:${task.revision}`,
      leaves: `it goes back to ${task.part === null ? "the whole project" : partName(data, task.part)}. That makes another revision of the task, for you to approve.`,
    });
  if (can.includes("approve-task"))
    out.push({
      act: "approve-task",
      label: "Approve as it now stands",
      action: { to: "runs", change: { action: "approve-task", task: task.id, revision: task.revision } },
      subject: String(task.revision),
    });
  const reviews = data.roles.review;
  // A session that isn't open is given no role. Whether it is can't always be told: then the engine says so when asked.
  if (can.includes("give-role") && task.reviewer && reviews && sessionOf(data, task.reviewer)?.open !== false)
    out.push({
      act: "give-role",
      label: "Give its reviewer the role",
      action:
        task.part === null
          ? { to: "designate", project: data.project, session: task.reviewer, role: reviews.id, run: null }
          : { to: "scope", request: { kind: "grant", project: data.project, scope: task.part, session: task.reviewer, role: reviews.id } },
      subject: `${task.reviewer}:${task.part}`,
      leaves: `${sessionName(data, task.reviewer)} becomes a ${reviews.label} in ${
        task.part === null ? "this whole project, for this task and others" : `${partName(data, task.part)}, for this task and others there`
      }.`,
    });
  const proposal = work?.proposal?.state === "pending" ? work.proposal.id : null;
  // With no room for its evidence, the owner's own confirmation is refused as well.
  if (work?.proposal && proposal && can.includes("confirm") && !(work?.listed?.reason === "rule-cannot-complete" && work.listed.last === "evidence-full"))
    out.push({
      act: "confirm",
      label: "Confirm it's done",
      action: { to: "proposal", proposal, decision: "confirm", shown: work.proposal.shown },
      // The work, what was found about its task and the verdicts on it: another of any is another button, and another answer.
      subject: work.proposal.shown,
    });
  // An unassignable mark goes when the task is offered again or another session is named: clearing it alone leaves the task where it was.
  // It names what ended, as the page shows it: another offer or claim that has ended since is another thing to answer.
  if (work?.listed?.id && can.includes("offer-again") && !can.includes("delegate-task"))
    out.push({
      act: "offer-again",
      label: "Offer it again",
      action: { to: "runs", change: { action: "offer-again", task: task.id, held: work.listed.id } },
      subject: `${work.reservedFor}:${work.listed.id}`,
    });
  if (work?.mark && can.includes("clear-mark")) {
    const marks = marksOf(data, { needsOwner: work.needsOwner, column: task.column });
    for (const reason of marks)
      if (reason in CLEARS)
        out.push({
          act: `clear-mark:${reason}`,
          label: CLEARS[reason as keyof typeof CLEARS],
          action: { to: "runs", change: { action: "clear-mark", task: task.id, mark: work.mark, reason } },
          subject: work.mark,
          leaves: leftBy(data, task, marks, reason),
        });
  }
  if (proposal && can.includes("decline"))
    out.push({
      act: "decline",
      label: "Decline it",
      danger: true,
      question: `Decline this work? ${holder} keeps the task and can propose again. Agent Connector doesn't tell it: say why in its own conversation.`,
      action: { to: "proposal", proposal, decision: "decline" },
      subject: proposal,
    });
  if (work?.claim && can.includes("end-claim"))
    out.push({
      act: "end-claim",
      label: "End its claim",
      danger: true,
      question: `End this claim? ${holder} stops holding the task. What it did in its folder stays. You can then offer the task again, or name another session.`,
      action: { to: "claim", claim: work.claim.id },
      subject: work.claim.id,
    });
  if (work && can.includes("stop-run"))
    out.push({
      act: "stop-run",
      label: "Stop the run",
      danger: true,
      question: STOP_QUESTION,
      action: { to: "runs", change: { action: "stop", run: work.run } },
      subject: work.run,
    });
  return out;
}

/** How many files a sentence names. With more it says how many there are, and a list of its own has them all. */
const FILES_NAMED = 5;
type ChangedFile = { path: string; status: string; concern?: string | null };
/** Each file once: two looks at one can have seen it in two ways, as added and as changed. */
const distinct = <F extends ChangedFile>(files: readonly F[]): F[] => [...new Map(files.map((f) => [`${f.status === "D"} ${f.path}`, f])).values()];
/** Why the owner decides about a file, unless it is that it's gone, which is said. */
const concernOf = (f: ChangedFile) => (f.concern && f.concern !== "deleted" ? f.concern : null);

/** What was changed and deleted: each file by its name, or how many there are and of which kinds. `more`: ordinary ones that aren't among them. */
const changed = (files: readonly ChangedFile[], more = 0, many = files.length + more > FILES_NAMED): string => {
  const [gone, kept] = [files.filter((f) => f.status === "D"), files.filter((f) => f.status !== "D")];
  const said = (some: typeof files, others = 0) => {
    if (!many) return list(some.map((f) => (concernOf(f) ? `${f.path} (${concernOf(f)})` : f.path)));
    const kinds = new Map<string, number>();
    for (const concern of some.flatMap((f) => concernOf(f) ?? [])) kinds.set(concern, (kinds.get(concern) ?? 0) + 1);
    const n = some.length + others;
    return `${n} ${n === 1 ? "file" : "files"}${kinds.size ? ` (${[...kinds].map(([concern, of]) => `${of} ${concern}`).join(", ")})` : ""}`;
  };
  return [kept.length + more ? `changed ${said(kept, more)}` : "", gone.length ? `deleted ${said(gone)}` : ""].filter(Boolean).join(" and ");
};

/** One thing found about a task: a sentence, and every file it is about where it gives only their number. */
export interface FoundLine {
  line: string;
  files: { label: string; names: string[]; rest: string | null } | null;
}
const allOf = (files: readonly ChangedFile[], more = 0): FoundLine["files"] =>
  files.length + more <= FILES_NAMED
    ? null
    : {
        label: more ? `${files.length} of the ${files.length + more} files` : `All ${files.length} files`,
        names: files.map((f) => `${f.status === "D" ? "Deleted: " : ""}${f.path}${concernOf(f) ? ` (${concernOf(f)})` : ""}`),
        rest: more
          ? `The other ${more} ${more === 1 ? "is an ordinary file" : "are ordinary files"}: none deleted, and none of a kind you always decide about.`
          : null,
      };

/** Each thing the engine can find, in a sentence. A session offered the task is watched as one that holds it is, so none says that it held it unless it did. */
const FOUND_WHY: Record<TeamFinding["why"], (who: string, files: string) => string> = {
  files: (who, files) => `${who} ${files}.`,
  "shared-folder": (who, files) => `In a folder ${who} shared with another session, someone ${files}.`,
  "not-measured": (who) => `What a turn of ${who} changed wasn't measured.`,
  "measured-late": (who) => `A turn of ${who} was measured only from partway through.`,
  "no-baseline": (who) => `Nothing had looked at the folder of ${who} before one of its turns began, so what the turn changed isn't known in full.`,
  "no-turns": (who) => `${who} held it, and no turn of that time is recorded.`,
  "records-gone": (who) => `The record of a turn of ${who} was removed, so what that turn changed can't be known.`,
  "clock-set-back": (who) => `The computer's clock was set back while ${who} held it or was offered it, so a turn of that time may have no record.`,
  "log-unread": (who) => `The log of ${who} couldn't be read to its end.`,
  "no-record": (who) => `The log of ${who} shows work that no recorded turn holds.`,
  "folder-gap": () => "Something changed in this task's folder between two looks at it, and what can't be told.",
  "folder-unread": () => "A folder its sessions worked in couldn't be looked at, so what changed there isn't known.",
  "task-moved": () => "The task was in another project for a time, and what was done with it there isn't known.",
  "changes-twice": (who) => `${who} asked for changes the second time.`,
};

/** One thing found, with its files. `others`: it is about a session that isn't the one whose work this is. */
function foundLine(f: TeamFinding, name: (session: string) => string, others = false): FoundLine {
  const files = distinct(f.files);
  // With no session, no one turn covers the change: it is somebody's who works in the same folder.
  const who = f.session !== null ? name(f.session) : f.why === "files" ? "Someone working in this task's folder" : "A session";
  // Right before a turn isn't in it: nobody can say that the turn did it.
  const said =
    f.around && f.why === "files"
      ? `Around a turn of ${who}, someone ${changed(files)}. Whether that turn did it isn't known.`
      : ((FOUND_WHY as Partial<typeof FOUND_WHY>)[f.why]?.(who, changed(files, f.more)) ?? `Something about ${who}'s work needs you.`);
  return { line: others ? `${said} It had this task before, or was offered it.` : said, files: allOf(files, f.more) };
}

/** What the board says beside the confirmation of a run's task with a mark the owner never settled: why, and each thing found. */
export function foundByRun({ ended, needsOwner, found, late }: NonNullable<ProposalView["runFound"]>): { why: string; found: FoundLine[] } {
  const words: typeof KEEPS = {
    ...KEEPS,
    disagreement: "two reviews in a row asked for changes",
    "late-change": "something was found after it had been completed",
  };
  const why = needsOwner.flatMap((r) => words[r] ?? []);
  return {
    why: `${ended ? "Its run has ended. Before that it" : "Its run"} left this to you${why.length ? `, because ${list(why)}` : ""}. Look at that before you confirm it.`,
    found: [...found.map((f) => foundLine(f, (session) => session)), ...(late ?? []).map((l) => lateLine(l, (session) => session))],
  };
}

/**
 * What the engine found about a task that needs the owner, or recorded after its completion: one line for each. No file
 * it names is left out without a word: a long list is folded away, with how many there are (docs/team.md).
 */
export function foundOn(data: TeamPageData, task: TeamTask): FoundLine[] {
  const work = workOf(data, task);
  const out = (work?.found ?? []).map((f): FoundLine => {
    // The work is somebody else's: this session had the task before, or was offered it and never took it.
    const others = f.why !== "changes-twice" && f.session !== null && f.session !== work?.proposal?.by && f.session !== work?.claim?.session;
    return foundLine(f, (session) => sessionName(data, session), others);
  });
  if (work?.needsOwner.includes("late-change")) for (const l of work.late ?? []) out.push(lateLine(l, (session) => sessionName(data, session)));
  // The offer of a task and the claim that followed can each hold the same thing.
  return [...new Map(out.map((f) => [JSON.stringify(f), f])).values()];
}
/** The sentences alone. */
export const foundLines = (data: TeamPageData, task: TeamTask): string[] => foundOn(data, task).map((f) => f.line);

type LateChange = NonNullable<TeamTaskView["late"]>[number];
function lateLine(l: LateChange, name: (session: string) => string): FoundLine {
  const files = l.files && distinct(l.files);
  return { line: lateSaid({ ...l, files }, name), files: allOf(files ?? []) };
}
/** What a turn recorded after its task's completion changed, as far as that is known by now. */
function lateSaid(l: LateChange, name: (session: string) => string): string {
  const turn = `${name(l.session)}'s turn from ${moment(l.startedAt)}`;
  if (l.files === null) return `${turn} changed files that weren't measured.`;
  // Both by number, or neither.
  const many = l.files.length > FILES_NAMED;
  const [its, around] = [l.files.filter((f) => !f.around), l.files.filter((f) => f.around)];
  const said = (files: typeof its) => changed(files, 0, many);
  return [
    its.length || !around.length ? `${turn} ${said(its) || "changed no file"}.` : "",
    around.length ? `Around ${its.length ? "it" : turn}, someone ${said(around)}. Whether that turn did it isn't known.` : "",
    l.partly ? "It wasn't measured in full, so there may be more." : "",
  ]
    .filter(Boolean)
    .join(" ");
}

// ---- wake-ups ----

const WAKE_REASON: Record<WakeReason, string> = {
  "plan-requested": "asking for a plan",
  "task-offered": "about a task offered",
  "review-ready": "about work ready for review",
  "changes-requested": "about changes requested",
  "task-blocked": "about a blocked task",
  "task-stalled": "about a task that stopped",
  "task-done": "about a finished task",
  "plan-decided": "about your decision on the plan",
  "work-open": "about unfinished work",
  "coordination-asked": "about what a leader asks the coordinator",
  "coordination-plan": "about a plan the coordinator may approve",
  "coordination-turns": "about a run that is nearly out of turns",
  "coordination-answered": "about the coordinator's answer",
  "arbitration-asked": "about a review an arbiter is asked to rule on",
  "arbitration-answered": "about what an arbiter was asked, now ruled on or out of time",
};
const wakeReason = (reason: string): string => (WAKE_REASON as Record<string, string>)[reason] ?? "about something this page has no words for";

export const WAKE_HOLD: Record<WakeHold, string> = {
  grouping: "Waits a short while, to go with other events",
  outstanding: "An earlier wake-up to this session hasn't settled",
  paused: "Paused",
  "turn-limit": "The turn limit is reached",
  busy: "Its session is in a turn",
  "folder-busy": "Another session is in a turn in the same folder",
  closed: "Its session is closed",
  "not-ready": "Its session hasn't loaded the task tools yet",
  "usage-limit": "Its session reached a usage limit",
  "provider-error": "Its session's provider had an error",
  "sessions-working": "Too many sessions are working",
  "low-memory": "Free memory is low",
  "low-disk": "Free disk space is low",
  billing: "Billing would refuse it",
  "not-permitted": "Can't be done now",
};
export const wakeHold = (hold: string): string => (WAKE_HOLD as Record<string, string>)[hold] ?? "Waits, for a reason this page has no words for";
/** Holds the owner may have to lift: `not-permitted` may pass by itself too. The others do, or are the owner's own pause or limit. */
const YOURS_TO_LIFT = new Set<string>(["closed", "not-ready", "billing", "not-permitted"]);
/** Whether a waiting wake-up is only about what its leader can't be told now: the tasks' own cards say so, and why. */
const untold = (data: TeamPageData, w: Pick<TeamWake, "causes">): boolean =>
  w.causes.length > 0 && w.causes.every((c) => c.reason === "task-stalled" && c.task !== null && leaderUntold(data, { id: c.task }) !== null);
/** Whether a wake-up waits for something only the owner puts an end to, or has for long. Billing and messaging that is off have words of their own. */
const forOwner = (data: TeamPageData, w: TeamWake): boolean =>
  w.state === "waiting" &&
  !untold(data, w) &&
  (w.hold === "closed" || w.hold === "not-ready" || (w.hold === "not-permitted" && !messagingOff(data) && data.at - w.createdAt >= WAKE_LOOK_AFTER_MS));
const LOAD_TOOLS = "Start that session again in its agent, so that its client loads them.";

/** Why a wake-up waits for the owner to do something about its session, with what else would let the run go on. */
export function heldFor(data: TeamPageData, w: TeamWake): { title: string; badge: string; says: string } {
  const who = sessionName(data, w.recipient);
  const other =
    w.recipient === data.coordination?.coordinator?.session
      ? "appoint another coordinator"
      : w.recipient === data.leader?.session
        ? "choose another leader"
        : "name another session in its task";
  const waits = `A wake-up ${wakeFor(w)} waits for it.`;
  if (w.hold === "not-permitted")
    return {
      title: "A session can't be woken",
      badge: "Not woken",
      says: `${who} hasn't been sent a wake-up ${wakeFor(w)} for some time.${NOT_NOW} Look at that session in its agent, or ${other}.`,
    };
  return w.hold === "not-ready"
    ? { title: "A session hasn't loaded the task tools", badge: "Not ready", says: `${who} is open without them. ${waits} ${LOAD_TOOLS} Or ${other}.` }
    : {
        title: "A session is closed",
        badge: "Closed",
        says: `${who} is closed. ${waits} Agent Connector doesn't open a closed session: open it in its agent, or ${other}.`,
      };
}

/** Why a wake-up waits: with the session whose turn holds it, where the engine names one. */
export function heldAs(data: TeamPageData, w: TeamWake): string {
  if (untold(data, w)) return "Its leader can't be told now";
  if (!w.hold) return "Goes out next";
  if (w.hold === "not-permitted" && messagingOff(data)) return "Agent messaging is off";
  // Its provider stopped it: when it is asked again is the one thing the owner can go by here.
  if (w.askAgainAt) return `${wakeHold(w.hold)}. Asked again after ${clock(w.askAgainAt)}`;
  return w.hold === "folder-busy" && w.heldBy ? `${sessionName(data, w.heldBy)} is in a turn in the same folder` : wakeHold(w.hold);
}
/** The engine has one word for several things here, and doesn't say which: all of them are named, and none is claimed. */
const NOT_NOW =
  " Its session may have lost its access, be in another folder or one that can't be read, have refused the last one, or have used up its task writes for this minute. It is tried again by itself.";

/** What agent messaging being off means for a run, before one starts and while one is open. Null while it is on, or where that isn't known. */
export const messagingOff = (data: TeamPageData): string | null =>
  data.messaging === false
    ? "Agent messaging is off, so no session of a run is sent anything until you turn it on: its leader isn't asked for a plan, and nobody is told of a task or a review."
    : null;

/** What a wake-up was for, by its causes: "about a task offered and about work ready for review". */
export function wakeFor(wake: Pick<TeamWake, "causes">): string {
  const reasons = [...new Set(wake.causes.map((c) => wakeReason(c.reason)))];
  return reasons.length ? list(reasons) : "with no cause left";
}

export interface WakeLine {
  id: string;
  /** The session it is for. */
  label: string;
  value: string;
  note: string;
  tone: Tone;
}

/**
 * The run's wake-ups for its status, so nothing waits unseen: each that waits with why, each that was sent and isn't
 * answered, each of another run that isn't finished, and each event no wake-up stands for yet. A settled one says
 * nothing. An uncertain one is under Needs you.
 */
export function wakeRows(data: TeamPageData): WakeLine[] {
  const out: WakeLine[] = [];
  const wakes = data.wakes ?? [];
  const line = (w: TeamWake, value: string, tone: Tone, more = "") =>
    out.push({
      id: w.id,
      label: sessionName(data, w.recipient),
      value,
      tone,
      note: `A wake-up ${wakeFor(w)}${w.sentAt ? `, sent at ${clock(w.sentAt)}` : ""}.${more}`,
    });
  for (const w of wakes) {
    if (w.state === "waiting")
      line(
        w,
        heldAs(data, w),
        w.hold && YOURS_TO_LIFT.has(w.hold) ? "warning" : "neutral",
        w.hold === "not-permitted" && !messagingOff(data) && !untold(data, w) ? NOT_NOW : "",
      );
    else if (w.state === "sending" || w.state === "sent") line(w, "Sent, not read yet", "info");
    // Until a later one to the same session: that one says how things stand now.
    else if (w.state === "unanswered" && wakes.find((x) => x.recipient === w.recipient) === w)
      line(w, "Not answered", "warning", " Its session didn't read its tasks in time, or ended its turn without. This one isn't sent again.");
  }
  // One of another run that isn't finished keeps this run's from the same session, so it is said here with whose it is.
  for (const w of data.earlierWakes)
    if (w.state !== "uncertain")
      line(
        w,
        w.state === "waiting" ? heldAs(data, w) : "Sent, not read yet",
        "info",
        ` ${w.of ? fromRun(w.of) : "It was for another run"}. Later wake-ups to this session wait until it reads its tasks, or this one goes unanswered too long.`,
      );
  // Events for one session are one wake-up once it goes, so they are one line here.
  const unsent = new Map<string | null, WakeCause[]>();
  for (const u of data.unsent) unsent.set(u.recipient, [...(unsent.get(u.recipient) ?? []), u.cause]);
  for (const [recipient, causes] of unsent)
    out.push({
      id: `unsent:${recipient ?? ""}`,
      label: recipient === null ? "The run's leader" : sessionName(data, recipient),
      value: recipient === null ? "No leader to tell" : "Not sent yet",
      note: `A wake-up ${wakeFor({ causes })}.`,
      tone: recipient === null ? "warning" : "neutral",
    });
  return out;
}

export type Need =
  /** An open run that nobody leads, or whose leader's role can't lead a team run: it goes nowhere until the owner acts. */
  | { kind: "leading"; id: "leading"; workstream: null }
  /** Agent messaging is off, so no wake-up of the run is sent. */
  | { kind: "messaging"; id: "messaging"; workstream: null }
  /** A run whose leader can't be asked for a plan, because the owner hid the workstream it is for, or its part can't be verified. */
  | { kind: "hidden"; id: "hidden"; workstream: Filter }
  /** The leader was asked for a plan twice and wrote none. */
  | { kind: "plan-stalled"; id: "plan-stalled"; workstream: null; session: string }
  | { kind: "plan"; id: string; workstream: Filter; plan: string }
  | { kind: "permission"; id: string; workstream: Filter; permission: string }
  /** A wake-up waits for a session that the owner has to open, start again or look at: what it has to do stands still until then. */
  | { kind: "session"; id: string; workstream: Filter; wake: string }
  /** Sessions that wait on each other: none of them can go on. */
  | { kind: "loop"; id: string; workstream: Filter; loop: string }
  | { kind: "wake"; id: string; workstream: Filter; wake: string }
  /**
   * `aside`: the owner cancelled the task, moved it out or set its status, and the run waits. `changed`: the task isn't as the owner approved it, so the engine does nothing for it by itself. `stopped`: its offer
   * or claim ended, nobody took it, or the session it waits for stopped. `asks`: a claim or an offer waits.
   */
  | {
      kind: "blocker" | "aside" | "changed" | "unassignable" | "stopped" | "disagreement" | "confirm" | "asks" | "late";
      id: string;
      workstream: Filter;
      task: string;
      /** The run it belongs to, where that isn't the one shown (inEarlier). */
      earlier?: string;
    };
type TaskNeed = Extract<Need, { task: string }>["kind"];

/** The workstream a plan's tasks are placed in, or null for one it would create. */
const planStream = (p: TeamPlan): Filter => p.workstream ?? ("existing" in p.proposal.workstream ? p.proposal.workstream.existing : null);

/** Whether a run's task stands at another revision than the one the owner approved. */
export const changedAfterApproval = (task: TeamTask): boolean => !task.moved && task.revision !== task.approvedRevision;

/** The same where it is still the owner's to approve: the run is open, and a finished task only where the engine says that it holds the run. */
const toApprove = (data: RunData, t: TeamTask): boolean =>
  runOpen(data) && changedAfterApproval(t) && t.column !== "cancelled" && (t.column !== "done" || !!workOf(data, t)?.can.includes("approve-task"));

/**
 * What that means (ADR 0007, "What changes, and only inside a run"): an edit stops what the engine does for the task by
 * itself, and lifts no restriction. Once the run has ended there is nothing left to approve.
 */
export const changedText = (data: TeamPageData, task: TeamTask): string =>
  `You approved revision ${task.approvedRevision}, and the task is now at revision ${task.revision}.${
    !runOpen(data)
      ? ""
      : task.column === "done"
        ? " It is done, but the run can't end until you approve it as it now stands."
        : " Its worker and reviewer stay as named, but Agent Connector does nothing for it by itself until you approve it as it now stands."
  }`;

/** The kinds of what one task waits for, of its run as `data` has it. */
export function taskNeeds(data: RunData & Pick<TeamPageData, "tasks">, t: TeamTask): TaskNeed[] {
  const live = runOpen(data);
  if (live && asideAs(data, t)) return ["aside"];
  if (t.moved) return [];
  const out: TaskNeed[] = [];
  const open = t.column !== "done" && t.column !== "cancelled";
  // With its run ended, one that nobody holds is on hold because the owner put it there.
  if (t.column === "blocked" && (live || t.holder)) out.push("blocker");
  if (toApprove(data, t)) out.push("changed");
  if (open && marksOf(data, t).includes("unassignable")) out.push("unassignable");
  // One that is held while its leader or an arbiter is at it has stopped too, and it isn't the owner's step yet.
  if (open && live && stoppedAs(data, t) && !heldByOthers(data, t)) out.push("stopped");
  if (open && t.disagreement) out.push("disagreement");
  // Before its work is proposed there is nothing to confirm.
  else if (open && whyYours(data, t).length) out.push("confirm");
  if (open && t.asks) out.push("asks");
  if (t.needsOwner.includes("late-change")) out.push("late");
  return out;
}
/**
 * Who is asked about a task before the owner is, or null: its leader about a blocked worker, and its leader or an
 * arbiter about one that is held. The owner can act on it all the same, and nothing is lost by waiting: the engine
 * lists it for the owner once nobody else will act.
 */
export function askedFirst(data: TeamPageData, t: TeamTask): Exclude<HeldWith, "with-owner"> | null {
  if (heldByOthers(data, t)) return workOf(data, t)?.hold?.with === "with-arbiter" ? "with-arbiter" : "with-leader";
  return t.column === "blocked" && t.holder && blockedForLeader(data, t) ? "with-leader" : null;
}
/** The session an item of "Needs you" is about, or null where it is about the run or no one session. */
export function needSession(data: TeamPageData, need: Need): string | null {
  if (need.kind === "plan-stalled") return need.session;
  if (need.kind === "leading" || need.kind === "hidden") return data.leader?.session ?? null;
  if (need.kind === "permission") return data.permissions.find((p) => p.id === need.permission)?.session ?? null;
  if (need.kind === "session" || need.kind === "wake") return [...(data.wakes ?? []), ...data.earlierWakes].find((w) => w.id === need.wake)?.recipient ?? null;
  if (!("task" in need)) return null;
  const tasks = need.earlier ? data.earlier.filter((e) => e.run.id === need.earlier).flatMap((e) => e.tasks) : data.tasks;
  const task = tasks.find((t) => t.id === need.task);
  return task?.holder ?? task?.agent ?? null;
}

/** In the order to deal with them. */
const FIRST: readonly TaskNeed[] = ["blocker"];
const THEN: ReadonlyArray<readonly TaskNeed[]> = [["aside"], ["changed"], ["unassignable"], ["stopped"], ["disagreement", "confirm"], ["asks"], ["late"]];

/** The workstream of everything a session holds in the run, or null when that isn't one workstream. */
function streamHeldBy(data: TeamPageData, session: string): Filter {
  const streams = new Set(data.tasks.filter((t) => t.holder === session).map((t) => t.workstream));
  return streams.size === 1 ? [...streams][0] : null;
}

/**
 * Everything that waits for the owner, in the order to deal with it: who leads, the plan (nothing is created before it),
 * permissions, sessions to open, blockers and loops (a session is stopped), then what stops a task, then uncertain wake-ups, and last what
 * waits in the project's earlier runs. With a filter, only what belongs to that workstream.
 */
export function needs(data: TeamPageData, filter: Filter): Need[] {
  const out: Need[] = [];
  const streamOf = (id: string | null) => data.tasks.find((t) => t.id === id)?.workstream ?? null;
  const live = runOpen(data);
  // A leader from before Team can't propose, nor can one whose client lacks the tool: the card about who leads says so, in the engine's words.
  const old = data.planBlocked?.code === "run-leader-role" || data.planBlocked?.code === "run-leader-tool";
  if (live && (!data.leader || data.leader.lacks.length || old)) out.push({ kind: "leading", id: "leading", workstream: null });
  if (live && messagingOff(data)) out.push({ kind: "messaging", id: "messaging", workstream: null });
  if (live && data.planBlocked && !old) out.push({ kind: "hidden", id: "hidden", workstream: data.runScope?.workstream ?? null });
  if (live && data.planStalled && !data.planBlocked)
    out.push({ kind: "plan-stalled", id: "plan-stalled", workstream: null, session: data.planStalled.session });
  if (live && data.card) out.push({ kind: "plan", id: `plan:${data.card.plan.id}`, workstream: planStream(data.card.plan), plan: data.card.plan.id });
  for (const p of data.permissions) out.push({ kind: "permission", id: `permission:${p.id}`, workstream: streamHeldBy(data, p.session), permission: p.id });
  if (live)
    for (const w of data.wakes ?? [])
      if (forOwner(data, w))
        out.push({ kind: "session", id: `session:${w.recipient}`, workstream: streamOf(w.causes.find((c) => c.task)?.task ?? null), wake: w.id });
  const add = (of: RunData & Pick<TeamPageData, "tasks">, kinds: readonly TaskNeed[], earlier?: string) => {
    for (const t of of.tasks)
      for (const kind of taskNeeds(of, t))
        if (kinds.includes(kind)) out.push({ kind, id: `${kind}:${t.id}`, workstream: t.workstream, task: t.id, ...(earlier && { earlier }) });
  };
  add(data, FIRST);
  for (const l of data.loops) out.push({ kind: "loop", id: `loop:${l.id}`, workstream: streamOf(l.steps[0].task), loop: l.id });
  for (const kinds of THEN) add(data, kinds);
  for (const w of data.wakes ?? [])
    if (w.state === "uncertain" && w.settledAt === null)
      out.push({ kind: "wake", id: `wake:${w.id}`, workstream: streamOf(w.causes.find((c) => c.task)?.task ?? null), wake: w.id });
  for (const w of data.earlierWakes) if (w.state === "uncertain") out.push({ kind: "wake", id: `wake:${w.id}`, workstream: null, wake: w.id });
  for (const e of data.earlier) for (const kinds of [FIRST, ...THEN]) add(ofEarlier(data, e), kinds, e.run.id);
  return filter === null || filter === data.target?.scope ? out : out.filter((n) => n.workstream === filter);
}

/** A loop as sentences, one per session: who waits, on which task. A loop listed in part says so. */
export function loopLines(data: TeamPageData, loop: TeamLoop): string[] {
  const lines = loop.steps.map((s) => `${sessionName(data, s.session)} waits on “${s.title ?? s.waitsOn}”.`);
  if (loop.cut) lines.push(`The loop has ${counted(loop.sessions, "session")}. Only its first ${loop.steps.length} are listed.`);
  return lines;
}

// ---- workstreams ----

/** Cancelled or moved, or put on hold by its owner (no session holds it).
 * These are still members of the run, even though nobody is working on them. */
export function setAsideLabel(t: TeamTask): string | null {
  if (t.moved) return ASIDE["task-moved"].label;
  if (t.column === "cancelled" || (!t.holder && (t.column === "blocked" || t.column === "in_progress"))) return ASIDE[`task-${t.column}`].label;
  return null;
}

/** TeamRuns.endIfComplete requires the approved revision for an open run.
 * A later Plan edit cannot undo the completion of a run that has ended. */
export function runProgress(run: TeamPageData["run"], tasks: readonly TeamTask[]) {
  const total = tasks.length;
  const active = tasks.filter((t) => !setAsideLabel(t));
  const aside = total - active.length;
  const open = active.filter((t) => t.column !== "done");
  const changed = runOpen({ run }) ? active.filter(changedAfterApproval) : [];
  const changedDone = changed.filter((t) => t.column === "done").length;
  const done = active.length - open.length - changedDone;
  const blocked = open.filter((t) => t.column === "blocked").length;
  const review = open.filter((t) => t.proposal).length;
  const exceptions = [aside ? `${aside} set aside` : "", changed.length ? `${changed.length} changed after approval` : ""].filter(Boolean).join(", ");
  const note = [`${done} of ${total} done`, blocked ? `${blocked} blocked` : "", review ? `${review} in review` : "", exceptions].filter(Boolean).join(", ");
  return { done, total, blocked, review, aside, changedDone, open, exceptions, note };
}

export interface StreamRow {
  id: Filter;
  name: string;
  /** "3 of 5 done", with what stands out after it. */
  note: string;
  exceptions: string;
  done: number;
  total: number;
  needs: number;
}

/** The filter's rows: every workstream first, then each one that has a task of the run, is named by its plan, or has something of an earlier run that waits. */
export function streamRows(data: TeamPageData): StreamRow[] {
  const waiting = data.card ? planStream(data.card.plan) : null;
  const planned = new Set<Filter>([...data.tasks.map((t) => t.workstream), waiting]);
  const row = (id: Filter, name: string): StreamRow => {
    const progress = runProgress(data.run, tasksIn(data, id));
    const note = !progress.total ? (id !== null && !planned.has(id) ? "No tasks in this run" : "No tasks yet") : progress.note;
    return { id, name, note, done: progress.done, total: progress.total, exceptions: progress.exceptions, needs: needs(data, id).length };
  };
  const used = new Set<Filter>([...planned, ...needs(data, null).map((n) => n.workstream)]);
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

/**
 * Whether the session that holds a task has reported anything on it: the difference between a task that was claimed and
 * one that is worked on, by the engine's record. That its session is in a turn says nothing of which task it is on.
 * Only a report that is there counts, and only one of that session's own: updates that weren't read, or what somebody
 * who had the task before said of it, are no word of its. "Claimed" is true either way.
 */
export function hasReported(data: Pick<TeamPageData, "conversation" | "taskStates">, task: Pick<TeamTask, "id" | "holder">): boolean {
  if (task.holder === null) return false;
  const work = workOf(data, task);
  return (
    work?.proposal?.by === task.holder ||
    (work?.rubric.some((r) => r.latest?.session === task.holder) ?? false) ||
    data.conversation.some((e) => e.kind === "update" && e.task === task.id && e.session === task.holder)
  );
}

/** A task's state in a few words: what the board says, sharpened by a review, a wait for the owner or the run's rules. */
export function taskState(data: TeamPageData, task: TeamTask): { label: string; tone: Tone } {
  const aside = runOpen(data) ? asideAs(data, task) : null;
  if (aside) return { label: aside.label, tone: "warning" };
  if (task.moved) return { label: "Not in this project now", tone: "neutral" };
  const changed = runOpen(data) && changedAfterApproval(task);
  if (task.column === "done" && changed) return { label: "Done, changed after approval", tone: "warning" };
  const work = workOf(data, task);
  if (task.column === "done" && work?.completed?.by === "rule") return { label: "Done, after its review", tone: "success" };
  if (task.column !== "done" && task.column !== "cancelled") {
    if (changed) return { label: "Changed after approval", tone: "warning" };
    if (marksOf(data, task).includes("unassignable")) return { label: "Couldn't be offered", tone: "warning" };
    if (task.disagreement) return { label: "Sent back twice", tone: "warning" };
    // Until its part is there again nothing that is said of its work can be acted on.
    if (adriftAs(data, task)) return { label: UNAVAILABLE, tone: "warning" };
    if (whyYours(data, task).length) return { label: "Yours to confirm", tone: "warning" };
    const stopped = stoppedAs(data, task);
    if (stopped) return { label: stopped.label, tone: "warning" };
    if (task.proposal?.verdict === "changes-requested") return { label: "Changes requested", tone: "warning" };
    if (task.proposal?.verdict === "approved") return { label: "Approved in review", tone: "info" };
    if (task.proposal) return { label: "In review", tone: "info" };
    if (task.column === "ready" && work?.phase === "offered") return { label: "Offered", tone: "info" };
    if (task.column === "ready" && work?.queued) return { label: "Waits for its session", tone: "neutral" };
    if (task.column === "in_progress" && work?.waits === "background") return { label: backgroundLabel(work.background), tone: "info" };
    if (task.column === "in_progress" && !hasReported(data, task)) return { label: "Claimed", tone: "info" };
    // Claimed and reported on, and nobody is at it now: "Working" is for a session in a turn, or one nothing is known of.
    if (task.column === "in_progress" && task.holder && quietTurn(data, task.holder)) return { label: "May be working", tone: "info" };
    if (task.column === "in_progress" && task.holder && !inTurn(data, task.holder)) {
      const open = sessionOf(data, task.holder)?.open;
      if (open === false) return { label: "Its session is closed", tone: "warning" };
      if (atUsageLimit(data, task.holder)) return { label: "At its usage limit", tone: "warning" };
      if (open) return { label: "Between turns", tone: "neutral" };
    }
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

/** What is said for a criterion the reviewer's verdict doesn't name, or without a verdict that counts. */
export function reviewSilent(data: TeamPageData, task: TeamTask): string {
  if (task.proposal?.verdict === "changes-requested") return "nothing said of it";
  return !task.proposal?.verdict && advised(data, task).length ? "no verdict that counts" : "no verdict yet";
}

/** One criterion's two claims in words, and the tone of the reviewer's: never colour alone. `silent`: for one its reviewer said nothing of. */
export function criterionClaims(c: Omit<TeamCriterion, "by">, silent = "no verdict yet"): { worker: string; reviewer: string; tone: Tone } {
  return {
    worker: c.worker ? WORKER[c.worker] : "nothing reported",
    reviewer: c.reviewer ? FOUND[c.reviewer] : silent,
    tone: c.reviewer === "approved" ? "success" : c.reviewer === "not-met" ? "warning" : "neutral",
  };
}

export const tasksIn = (data: TeamPageData, filter: Filter): TeamTask[] => data.tasks.filter((t) => filter === null || t.workstream === filter);

/** Whether the owner can still name who does or reviews a task: the run is open and the task isn't finished, gone or read two ways. */
export const canReassign = (data: TeamPageData, task: TeamTask): boolean =>
  runOpen(data) && !task.moved && !task.settling && task.column !== "done" && task.column !== "cancelled";

/** Why another session can't be named to do it now, or null: a claim is ended first, by its own control. */
export function heldFirst(data: TeamPageData, task: TeamTask): string | null {
  const work = workOf(data, task);
  if (!work || work.can.includes("name-worker") || work.claim?.state !== "active") return null;
  return `${sessionName(data, work.claim.session)} holds it now. End its claim to name another session.`;
}

/**
 * What earlier verdicts did with a task, once its state no longer says it: that it was sent back, how often, and what
 * came of it. Null when it never was, or when that is what its state says now.
 */
export function earlierVerdicts(data: TeamPageData, task: TeamTask): string | null {
  const work = workOf(data, task);
  const n = work?.sentBack ?? 0;
  if (!work || !n) return null;
  const sent = `Sent back ${n === 1 ? "once" : n === 2 ? "twice" : `${n} times`}`;
  const verdict = work.reviews.findLast((r) => r.counts)?.verdict;
  if (work.completed?.by === "owner") return `${sent}, then completed by you.`;
  if (verdict === "approved") return `${sent}, then approved.`;
  if (task.proposal && verdict === undefined) return `${sent}, then proposed again.`;
  return n > 1 && !task.disagreement ? `${sent}.` : null;
}

/**
 * Why a round's earlier reviewer session wasn't taken up again, as the engine recorded it (REVIEWER_ROUND,
 * docs/team-headless-sessions.md), in words that follow "because". One the page doesn't know is left out: the round
 * still says that the reviewer was replaced.
 */
const NOT_RESUMED: Record<string, string> = {
  gone: "its client no longer had that conversation",
  "no-capability": "its agent can't take a session up again",
  "choice-unavailable": "your worker delegation had no usable choice for its agent",
  "grant-ended": "your worker delegation for the task had ended",
  "grant-inactive": "your worker delegation hadn't been compared again since a restart",
  "run-not-ready": "the run couldn't start anything then",
  "worker-limit": "your worker delegation's limits were reached",
  "resource-limit": "the computer was starting as many sessions as it may at once",
  "start-refused": "its client refused to start",
  "start-cancelled": "a restart cancelled the attempt",
  "start-uncertain": "an earlier attempt may not have finished",
  "already-resumed": "it had been taken up once for that round already",
  "model-differs": "its choice ran another model than you approved",
  "model-not-accepted": "its choice's model wasn't accepted yet",
};

/** One round of a task's review history as the page lists it: who reviewed, and how that reviewer came to the round. */
export interface ReviewerRoundLine {
  id: string;
  tone: "neutral" | "success" | "warning";
  /** "Round 2 · <the reviewer>". */
  label: string;
  /** The verdict and the one fact: the first review, the same session, the same session resumed, or a replacement. */
  value: string;
  /** For a replacement the engine tried to avoid: why the earlier session wasn't resumed. */
  note?: string;
}

/**
 * A task's review rounds, oldest first, each with whether its reviewer was the same session as the round before
 * (there, or resumed by the engine) or a replacement. Empty until a task has had two rounds: one round has nothing
 * to compare, and an engine from before it told this lists none.
 */
export function reviewerRounds(data: TeamPageData, task: TeamTask): ReviewerRoundLine[] {
  const rounds = workOf(data, task)?.reviewRounds ?? [];
  if (rounds.length < 2) return [];
  return rounds.map((r, i) => {
    const verdict = r.verdict === "approved" ? "Approved" : "Asked for changes";
    const why = r.continuity === "replaced" && r.reason ? NOT_RESUMED[r.reason] : undefined;
    const how =
      r.continuity === "first"
        ? "first review"
        : r.continuity === "same"
          ? "same reviewer session"
          : r.continuity === "resumed"
            ? "same reviewer session, resumed"
            : "reviewer replaced";
    return {
      id: r.review,
      tone: r.continuity === "resumed" ? "success" : r.continuity === "replaced" ? "warning" : "neutral",
      label: `Round ${i + 1} · ${sessionName(data, r.reviewer)}`,
      value: `${verdict} · ${how}`,
      ...(why && { note: `The earlier session wasn't resumed because ${why}.` }),
    };
  });
}

/**
 * What each review that counts for nothing here said of the work that waits, in a sentence: a confirmation names the
 * verdicts as shown (`proposal.shown`), and neither the task's state nor its rubric has these.
 */
export function advised(data: TeamPageData, task: TeamTask): string[] {
  const work = workOf(data, task);
  if (work?.proposal?.state !== "pending") return [];
  const said = work.reviews
    .filter((r) => r.countsForOwner === false || r.beforeSetting)
    .map((r) => {
      const who = sessionName(data, r.reviewer);
      // One given before the owner let such reviews count is never raised afterwards: only a later one counts.
      const advice = r.beforeSetting ? "That was advice when it was given, and it stays advice" : "That is advice only here";
      if (r.verdict === "approved") return `${who} approved it. ${advice}.`;
      return `${who} asked for changes. ${advice}${runOpen(data) ? ", and what it found is in the conversation" : ""}.`;
    });
  return [...new Set(said)];
}

/**
 * What was said of one criterion beside its state: the evidence, note or reason of whoever proposed the work, who may
 * not hold the task any more, and each reviewer's finding, also one that doesn't count now. Agent-reported.
 */
export function criterionSaid(data: TeamPageData, task: TeamTask, index: number): Array<{ by: string; text: string }> {
  const work = workOf(data, task);
  const row = work?.rubric[index];
  if (!row) return [];
  const said = row.reported;
  const text = !said
    ? ""
    : [said.status === "met" ? said.evidence.map((e) => `${e.label}: ${e.ref}`).join("\n") : said.reason, said.note ?? ""].filter(Boolean).join("\n");
  const proposal = work.proposal;
  const earlier = proposal && proposal.state !== "pending" && work.status !== "done" ? ", in an earlier proposal," : "";
  return [
    ...(text && proposal ? [{ by: `${sessionName(data, proposal.by)}${earlier}`, text }] : []),
    ...row.findings.map((f) => ({ by: `${sessionName(data, f.reviewer)}${f.counts ? "" : ", whose review doesn't count now,"}`, text: f.text })),
  ];
}

/** The sessions a select can name: those placed in the project, those with a role in it, and whichever is named already. */
export const sessionChoices = (data: Pick<TeamPageData, "candidates" | "holders">, ...named: Array<string | null>): string[] => [
  ...new Set([...named.filter((s): s is string => !!s), ...(data.candidates ?? []), ...data.holders]),
];

/**
 * What can be chosen in the owner's edit of a plan: the sessions placed in the project and whoever the plan names, and
 * the workstreams that aren't archived with the one the plan names. `sessions` is null while they can't be read.
 */
export function planOffers(data: Pick<TeamPageData, "candidates" | "holders" | "workstreams">, from: PlanProposal): Offered {
  const own = "existing" in from.workstream ? from.workstream.existing : null;
  return {
    sessions: data.candidates && sessionChoices(data, ...from.tasks.flatMap((t) => [t.agent, t.reviewer])),
    workstreams: data.workstreams.filter((w) => !w.archived || w.id === own).map((w) => w.id),
  };
}

/** What a change that wasn't made was about, where that is one task: the control that would say so may be gone by then. */
export function aboutTask(data: TeamPageData, action: TeamAction): string | null {
  const tasks = [data, ...data.earlier.map((e) => ofEarlier(data, e))].flatMap((of) => of.tasks.map((t) => ({ t, work: workOf(of, t) })));
  const found = tasks.find(({ t, work }) =>
    action.to === "runs"
      ? "task" in action.change && action.change.task === t.id
      : action.to === "proposal"
        ? (work?.proposal?.id ?? t.proposal?.id) === action.proposal
        : action.to === "claim" && work?.claim?.id === action.claim,
  );
  return found?.t.title ?? null;
}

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
export const turnEnding = (ended: TurnEnding | "running" | null): string => (ended ? (ENDING[ended] ?? ENDING.unknown) : "none recorded");

/** How the last turn of a task's holder stands, or null where none is recorded. */
export function lastTurn(data: TeamPageData, task: TeamTask): TurnEnding | "running" | null {
  const turn = task.holder ? (data.turns ?? []).filter((t) => t.session === task.holder).sort((a, b) => b.startedAt - a.startedAt)[0] : undefined;
  return turn ? (turn.ended ?? "running") : null;
}

/** The turns the owner should look at: every one of the run's that didn't finish, newest first, and how many more there are. */
export const troubledTurns = (data: TeamPageData): NonNullable<TeamPageData["unfinished"]> => data.unfinished ?? { turns: [], more: 0 };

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
  proposed: "Its evidence",
  approved: "Findings",
  "changes-requested": "Findings",
};

/** Whether a report says more than its summary, which the update shows already. */
const saysMore = (r: UpdateReport): boolean => "completion" in r || !!r.progress.criteria?.length || !!r.progress.next;

/**
 * Everything an update's report says, as the words a search looks through: its summary, each criterion with what the
 * agent says of it, what comes next, what it says it ran, and the limitations it reports. The same that ReportView.tsx
 * draws when the update is opened, so what can be opened can be found.
 */
export function reportWords(report: UpdateReport): string {
  const view = "progress" in report ? progressReportView(report.progress, report.task) : completionReportView(report.completion, report.task, report.evidence);
  if (!view) return "";
  return [
    view.summary,
    ...view.criteria.flatMap((c) => [c.criterion, c.status, c.reason, c.note, ...c.evidence.flatMap((e) => [e.label, e.ref])]),
    view.next,
    ...view.verification.flatMap((v) => [v.what, v.result]),
    view.limitations,
  ]
    .filter(Boolean)
    .join(" ");
}

/** What an update shows closed, and what opening it adds: the text and the report it came with, each null when it says nothing more. */
export function updateText(entry: Extract<TeamEntry, { kind: "update" }>): {
  summary: string;
  original: string | null;
  report: UpdateReport | null;
  more: string;
} {
  const summary = entry.summary?.trim() || (entry.original ? firstLines(entry.original) : "") || "It wrote nothing with it.";
  const original = entry.original?.trim() || null;
  const report = entry.report && saysMore(entry.report) ? entry.report : null;
  return { summary, original: original && original !== summary ? original : null, report, more: report ? "Full report" : MORE[entry.did] };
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
 * The conversation as the page draws it: one list, in the order it was put together (oneConversation in
 * team-compose.ts), with neighbouring updates gathered. A workstream keeps its own turns and task updates.
 */
export function conversation(data: TeamPageData, filter: Filter): Block[] {
  const out: Block[] = [];
  for (const entry of data.conversation) {
    if (filter !== null && (!("workstream" in entry) || entry.workstream !== filter)) continue;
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
  "existing" in workstream ? `In ${streamName(data, workstream.existing)}` : `In a new workstream, “${workstream.create.name}”`;

export const planBy = (data: TeamPageData, plan: Pick<TeamPlan, "author">): string =>
  plan.author === "owner" ? "Edited by you" : `Proposed by ${sessionName(data, plan.author.session)}`;

export const PLAN_STATE: Record<TeamPlanState, string> = {
  proposed: "Waits for you",
  approved: "Approved",
  declined: "Declined",
  superseded: "Replaced by a later revision",
  // Stopping a run also makes its pending plan stale. The state alone does not say which happened.
  stale: "No longer current",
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
    f.trust === null
      ? "No call from it on record in the last 90 days"
      : `${TRUST[f.trust]}${f.trustFrom === "connection" ? ", by the connection it holds now" : f.trustAt === null ? "" : `, last seen ${when(f.trustAt)}`}`,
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

/**
 * What approving does, true for the engine that answered: one that doesn't say what it does with each task offers none
 * by itself. An accepted offer claims the task with no card, on Ask too: that is said here, where the owner agrees to it.
 */
export const approvalText = (data: TeamPageData): string =>
  `Approving creates every task above, or nothing, for exactly this revision. It gives nobody a role.${
    data.taskStates === null
      ? " This version offers no task by itself: you assign each one in Plan."
      : ` A task that names a session is offered to it once it can start, and that session claims it at once by accepting${
          data.mode === "ask" ? ": this approval counts for those claims, though agent claims are on Ask" : ""
        }. One that names nobody waits until you name one, or a session takes it${data.mode === "ask" ? " and you approve its claim" : ""}.`
  }`;

/** A moment that may be on another day. */
export const when = (at: number): string => new Date(at).toLocaleString([], { dateStyle: "medium", timeStyle: "short" });

export const clock = (at: number): string => new Date(at).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
/** The time of day, with the day where that isn't today. */
const moment = (at: number): string => (new Date(at).toDateString() === new Date().toDateString() ? clock(at) : when(at));
