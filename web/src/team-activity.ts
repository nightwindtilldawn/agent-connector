// What the Team room says of three things the owner asks after they write to the leader: how their message stands, what
// the leader was last seen doing, and who has work from the team's run (docs/team.md, "What the leader is doing and
// who has work"). Pure functions over what the page already read: nothing here asks the engine, a session or a model.
//
// They are three separate answers, and none is worked out from another. A message that was delivered is no reply and no
// task. A session that works is assigned nothing by that. An assignment is the run's own record, and there is none
// before the owner approved a plan. What a session was seen doing is the newest line of its own log, with its time: it
// is said in this page's words from the kind of step it was, never in the agent's, and never with a command or its
// output. Silence is only ever told as the time since the last line.
import type { TeamWake } from "../../src/api-types.ts";
import type { ConversationItem } from "./api.ts";
import type { TeamPageData, TeamSession, TeamTask } from "./team-contract.ts";
import { matchSent, type SentMessage, sameText, undelivered } from "./team-room.ts";
import {
  clock,
  heldAs,
  heldFor,
  leaderState,
  messagingOff,
  type Need,
  needs,
  runOpen,
  sessionName,
  sessionOf,
  stoppedAs,
  taskState,
  type Tone,
  waitsAs,
} from "./team-view.ts";
import { type ToolView, viewTool } from "./toolView.ts";
import { nodesOf, type Step } from "./transcriptModel.ts";

// ---- what a session was last seen doing ----

/** The newest line with a time in a session's own log, in this page's words. */
export interface SeenActivity {
  session: string;
  at: number;
  /** The step it is on by that line: a call without a result, in a log that records results. Null once there is none. */
  now: string | null;
  /** What the line itself shows happened. True whatever came after it. */
  was: string;
  /** The line its turn began with, as an entry of the page's conversation is named: what was last written to it. */
  after: string | null;
}

const NAME_CHARS = 60;
const named = (name: string | undefined, otherwise: string) => (!name ? otherwise : name.length > NAME_CHARS ? `${name.slice(0, NAME_CHARS - 1)}…` : name);

/**
 * One kind of step as it runs, as it was done, and as it ended with an error. Of a command only that it was one: its
 * words can hold anything. A file is named by its name alone.
 */
function stepWords(v: ToolView): [runs: string, done: string, failed: string] {
  switch (v.category) {
    case "test":
      return ["Running tests", "Ran tests", "A test run ended with an error"];
    case "command":
      return ["Running a command", "Ran a command", "A command ended with an error"];
    case "edit": {
      const file = named(v.path && v.target, "a file");
      return [`Editing ${file}`, `Edited ${file}`, `An edit of ${file} ended with an error`];
    }
    case "read": {
      const file = named(v.path && v.target, "a file");
      return [`Reading ${file}`, `Read ${file}`, `Reading ${file} ended with an error`];
    }
    case "search":
      return ["Searching files", "Searched files", "A search ended with an error"];
    case "browser":
      return ["Using the browser", "Used the browser", "A browser step ended with an error"];
    case "web":
      return ["Looking something up on the web", "Looked something up on the web", "A web lookup ended with an error"];
    case "question":
      return ["Asking you a question", "Asked you a question", "A question to you ended with an error"];
    case "agent":
      return v.label.startsWith("Use skill")
        ? ["Using a skill", "Used a skill", "A skill ended with an error"]
        : ["Running a subagent", "Ran a subagent", "A subagent ended with an error"];
    case "wait":
      return ["Waiting for a step of its own", "Waited for a step of its own", "A wait ended with an error"];
    default: {
      const tool = named(v.label, "a tool");
      return [`Using a tool (${tool})`, `Used a tool (${tool})`, `A tool ended with an error (${tool})`];
    }
  }
}
const began = (runs: string) => `Started ${runs[0].toLowerCase()}${runs.slice(1)}`;

/** How far back the newest step's call is looked for from its result. */
const LOOK_BACK = 60;

/**
 * What a session's log shows it did last, or null where no line of it has a time. A call whose result isn't there is
 * what it is on; that is said only of a log that records results at all, since in another one no step ever ends.
 */
export function lastSeen(items: readonly ConversationItem[], session: string): SeenActivity | null {
  const end = items.findLastIndex((i) => i.at !== undefined);
  const last = items[end];
  if (last?.at === undefined) return null;
  const heard = items.slice(0, end + 1).findLast((i) => i.role === "user");
  const seen = { session, at: last.at, now: null, after: heard ? `talk:${session}:${heard.id}` : null };
  if (last.planEvent) return { ...seen, was: "Updated its own plan" };
  if (last.role === "user") return { ...seen, was: "Got a message" };
  if (last.role === "assistant" && !last.tool) return { ...seen, was: "Wrote a message" };
  const steps = nodesOf(items.slice(Math.max(0, end + 1 - LOOK_BACK), end + 1), false, "default").findLast((n) => n.kind === "activity")?.steps ?? [];
  const step: Step | undefined = steps.findLast((s) => !s.result) ?? steps.at(-1);
  // A result whose call isn't among the lines that were read.
  if (!step?.item.tool) return { ...seen, was: "Got the result of a step" };
  const [runs, done, failed] = stepWords(viewTool(step.item.tool.name, step.item.tool.input));
  if (step.result) return { ...seen, was: step.failed ? failed : done };
  const records = items.some((i) => i.role === "tool" && !i.planEvent);
  return { ...seen, now: records ? runs : null, was: began(runs) };
}

/** Whole seconds, minutes, hours or days, the largest that fits: "18s", "3m", "2h", "4d". Never less than nothing. */
export function elapsed(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m`;
  if (s < 86_400) return `${Math.floor(s / 3600)}h`;
  return `${Math.floor(s / 86_400)}d`;
}

/** From this age on, the last line says little of what a session does now: its time is named, and that nothing followed. */
export const QUIET_AFTER_MS = 2 * 60_000;

export interface ActivityLine {
  session: string;
  /** Whether it works, as far as that is known now. */
  state: string;
  tone: Tone | "off";
  /** What was last seen of it, in order. */
  seen: string[];
  /** Whose activity this is, as far as a message of the owner's is concerned. */
  about: string;
}

/** Whether a session works now, by its agent's word. One said to be in a turn, of which nothing was heard for a while, is neither working nor done. */
function stateOf(s: TeamSession | undefined): Pick<ActivityLine, "state" | "tone"> {
  if (!s || s.open === null) return { state: "Not listed", tone: "off" };
  if (!s.open) return { state: "Closed", tone: "off" };
  if (s.state === "waiting") return { state: "Waits for your answer in its own conversation", tone: "warning" };
  if (s.working) return { state: "Working", tone: "success" };
  if (s.state === "running") return { state: "Not known whether it is still working", tone: "off" };
  return { state: "Not in a turn", tone: "info" };
}

/**
 * The one line on what the leader is doing, or null where nobody leads. `sent`: the owner's messages, by which it says
 * whether what was seen came after one of them or before. Without a message it can be told of, it is the session's own
 * activity and nothing more. `current`: whether the page's data is; a session's state isn't, once it is not.
 */
export function activityLine(data: TeamPageData, sent: readonly SentMessage[], now: number, current = true): ActivityLine | null {
  if (!data.leader) return null;
  const { session } = data.leader;
  const as = current ? stateOf(sessionOf(data, session)) : { state: "Not updated", tone: "off" as const };
  const about = aboutOf(data, session, sent);
  const line = data.seen?.session === session ? data.seen : null;
  if (!line) return { session, ...as, seen: ["No activity details available"], about };
  const s = sessionOf(data, session);
  const age = now - line.at;
  const quiet = age >= QUIET_AFTER_MS;
  const seen = [
    `Last activity ${elapsed(age)} ago${quiet ? `, at ${clock(line.at)}` : ""}`,
    // What it is on is said only while its agent says that it works and the line is fresh. Later, only that it began.
    current && s?.working && !quiet && line.now ? line.now : line.was,
  ];
  // A turn that has gone quiet is told as that, and as nothing else: it may be in a long step, or over.
  if (quiet && (s?.working || s?.state === "running")) seen.push("Nothing seen since");
  return { session, ...as, seen, about };
}

/** What an activity has to do with the owner's messages, by the order of the session's own log and by nothing else. */
function aboutOf(data: TeamPageData, session: string, sent: readonly SentMessage[]): string {
  const waits = sent.findLast((m) => m.session === session && (m.state === "sending" || m.state === "waiting" || m.state === "taken"));
  if (waits) return `Not about your message from ${clock(waits.at)}: that one hasn't reached it yet`;
  const after = data.seen?.session === session ? data.seen.after : null;
  const mine = after === null ? undefined : matchSent(data.conversation, sent).mine.get(after);
  return mine ? `Since your message from ${clock(mine.at)} reached it` : "Session activity, not tied to a message of yours";
}

// ---- how a message stands ----

export interface Delivery {
  text: string;
  tone: "info" | "danger";
  /** Since when it has waited, where it does: the time it was sent, which is all that is known of it. */
  since: number | null;
}

/**
 * How one message stands, for the line under it, or null where the feed's own words are enough. Queued isn't
 * delivered, and delivered is no answer. A message that was delivered says so under it only while it is the newest one
 * and its session has written nothing since.
 */
export function deliveryOf(data: TeamPageData, m: SentMessage, newest: boolean): Delivery | null {
  const who = sessionOf(data, m.session)?.agentName ?? sessionName(data, m.session);
  if (m.state === "sending") return { text: `Sending it to ${who}…`, tone: "info", since: null };
  if (m.state === "waiting") return { text: `Sent, and not picked up by ${who} yet.`, tone: "info", since: m.at };
  if (m.state === "taken") return { text: `Queued. It goes in when ${who}'s current turn ends.`, tone: "info", since: m.at };
  if (undelivered(m) || !newest) return null;
  const answered = data.conversation.some((e) => e.kind === "leader-said" && e.session === m.session && e.at >= m.at);
  return answered ? null : { text: `Delivered. ${who} hasn't written anything since.`, tone: "info", since: null };
}

// ---- who has work ----

export interface Assignment {
  task: string;
  title: string;
  /** Who holds it, or was offered it, or is named for it; null where nobody is. */
  session: string | null;
  state: string;
  tone: Tone;
  /** Why it stands still or what it waits for, in Agent Connector's words; null where nothing is reported. */
  why: string | null;
  /** The reason its session gave for being blocked, in that session's words. */
  said: string | null;
}

export interface Assignments {
  /** Whether a run is open, and how it stands. */
  run: string;
  /** What that means for who has work. */
  says: string;
  /** Why the run doesn't go on, where the engine reports it. */
  why: string | null;
  /** The decision that waits for the owner and comes first, in a few words, or null. */
  decision: { text: string; of: number; plan: boolean; need: Need } | null;
  /** The open run's tasks that aren't finished, those that need somebody first. */
  open: Assignment[];
}

/** What waits for the owner, in one line. Its card in the overview has the whole of it. */
export function needAs(data: TeamPageData, need: Need): string {
  if (need.kind === "leading") return data.leader ? "Its leader can't lead it as things stand" : "Nobody leads it";
  if (need.kind === "messaging") return "Agent messaging is off";
  if (need.kind === "hidden") return "Its leader can't propose a plan";
  if (need.kind === "plan-stalled") return "Its leader stopped without a plan";
  if (need.kind === "plan") return "A plan waits for your approval";
  if (need.kind === "loop") return "Sessions wait on each other";
  if (need.kind === "wake") return "A wake-up may not have arrived";
  if (need.kind === "permission") {
    const asks = data.permissions.find((p) => p.id === need.permission);
    return asks ? `${sessionName(data, asks.session)} waits for your answer` : "A session waits for your answer";
  }
  if (need.kind === "session") {
    const wake = (data.wakes ?? []).find((w) => w.id === need.wake);
    return wake ? heldFor(data, wake).title : "A session can't be woken";
  }
  const tasks = need.earlier ? data.earlier.filter((e) => e.run.id === need.earlier).flatMap((e) => e.tasks) : data.tasks;
  const task = tasks.find((t) => t.id === need.task);
  if (!task) return "A task waits for you";
  if (need.earlier) return `“${task.title}” waits for you, from an earlier run`;
  return need.kind === "asks" ? `A claim or an offer of “${task.title}” waits for you` : `“${task.title}”: ${taskState(data, task).label.toLowerCase()}`;
}

/** Tasks in the order the owner asks about them: what stands still, then what moves, then what hasn't begun. */
const ORDER = ["blocked", "in_progress", "ready", "waiting"];

/** Why the leader has proposed no plan yet, where something is reported to be in the way. */
function planWaits(data: TeamPageData): string | null {
  if (data.planBlocked) return data.planBlocked.message;
  const off = messagingOff(data);
  if (off) return off;
  const leader = leaderState(data);
  if (leader.note !== null) return leader.note;
  if (data.wakes === null) return "This version doesn't ask the leader for one by itself. Ask it in a message.";
  const asked = data.wakes.find((w: TeamWake) => w.recipient === data.leader?.session && w.causes.some((c) => c.reason === "plan-requested"));
  if (asked?.state === "waiting") return `The request for one waits: ${heldAs(data, asked)}.`;
  if (asked && (asked.state === "sending" || asked.state === "sent")) return "It was asked for one, and hasn't read that yet.";
  return null;
}

/**
 * Who has work from the team, by the run's own records. With no run open there is none, whoever works in the project
 * and whatever was written to the leader. `sent`: what the owner wrote from the room. It is said of their message where
 * there is one that no run came after.
 */
export function assignments(data: TeamPageData, sent: readonly SentMessage[]): Assignments {
  const last = sent.findLast((m) => m.state !== "failed" && m.state !== "refused");
  const wrote = last !== undefined && last.at > (data.run?.endedAt ?? 0);
  const first = needs(data, null);
  const [need] = first;
  const decision = need ? { text: needAs(data, need), of: first.length, plan: need.kind === "plan", need } : null;
  const none = { why: null, decision, open: [] };
  if (!runOpen(data)) return { ...none, run: "No Team run", says: `No Team assignments${wrote ? " for this message" : ""}` };
  const run = data.pausedAll ? "Team run, everything paused" : data.run?.state === "paused" ? "Team run, paused" : "Team run";
  const mine = data.tasks.filter((t) => !t.moved && t.column !== "cancelled");
  // Nobody has work before the plan only where there are no tasks yet. The engine approves one plan a run, so today
  // that is always so; made-up data shows a later one beside the tasks there are.
  if (data.card && !mine.length) return { ...none, run, says: "Awaiting your approval of the plan. Nobody is assigned before it" };
  if (!mine.length)
    return {
      ...none,
      run,
      says: data.needsPlan ? "Planning. Nobody is assigned until you approve a plan" : "No Team assignments",
      why: data.needsPlan ? planWaits(data) : null,
    };
  const open = mine
    .filter((t) => t.column !== "done")
    .sort((a, b) => ORDER.indexOf(a.column) - ORDER.indexOf(b.column))
    .map((t) => assignmentOf(data, t));
  const counts = new Map<string, number>();
  for (const a of open) counts.set(a.state, (counts.get(a.state) ?? 0) + 1);
  const done = mine.length - open.length;
  const parts = [...counts].map(([state, n]) => `${n} ${state[0].toLowerCase()}${state.slice(1)}`);
  if (done) parts.push(`${done} complete`);
  return { run, says: parts.join(", "), why: data.card ? "Another plan waits for your approval. Its tasks aren't assigned before it" : null, decision, open };
}

function assignmentOf(data: TeamPageData, t: TeamTask): Assignment {
  const { label, tone } = taskState(data, t);
  const offer = data.taskStates?.[t.id]?.offer;
  return {
    task: t.id,
    title: t.title,
    session: t.holder ?? (offer?.state === "pending" ? offer.to : t.agent),
    state: label,
    tone,
    why: stoppedAs(data, t)?.says ?? waitsAs(data, t),
    said: t.column === "blocked" ? t.blocker : null,
  };
}

// ---- from a message to a run ----

/** Where the goal in the form that starts a run came from, and what the owner had typed there before it. */
export interface GoalFrom {
  /** `message`: one that was already sent. `draft`: what is in the composer and hasn't been. */
  kind: "message" | "draft";
  text: string;
  before: string | null;
}

/**
 * The form's goal taken from the owner's own words. It starts nothing and sends nothing. A goal they had typed there
 * isn't lost to it: it is kept beside, to be put back. One that an earlier press put there, unchanged, is no such goal.
 */
export function goalFrom(kind: GoalFrom["kind"], text: string, goal: string, last: GoalFrom | undefined): GoalFrom {
  const typed = goal.trim() !== "" && goal !== last?.text && !sameText(goal, text);
  return { kind, text, before: typed ? goal : goal === last?.text ? last.before : null };
}

/**
 * The message by which the leader may already be doing what the goal asks, or null: the one the goal was taken from, or
 * one with the same words. One that certainly wasn't delivered started nothing.
 */
export const alreadyAsked = (goal: string, from: GoalFrom | undefined, sent: readonly SentMessage[]): SentMessage | null =>
  goal.trim() === ""
    ? null
    : (sent.findLast(
        (m) => m.state !== "failed" && m.state !== "refused" && (sameText(m.text, goal.trim()) || (from?.kind === "message" && sameText(m.text, from.text))),
      ) ?? null);
