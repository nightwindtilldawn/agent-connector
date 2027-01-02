// What the Team room says of three things the owner asks after they write to the leader: how their message stands, what
// the leader was last seen doing, and who has work from the team's run (docs/team.md, "What the leader is doing and
// who has work"). Pure functions over what the page already read: nothing here asks the engine, a session or a model.
//
// They are three separate answers, and none is worked out from another. A message that was delivered is no reply and no
// task. A session that works is assigned nothing by that. An assignment is the run's own record, and there is none
// before the owner approved a plan. What a session was seen doing is the newest line of its own log, with its time: it
// is said in this page's words from the kind of step it was, never in the agent's, never with a command or its output,
// and never as something that worked or failed. Silence is only ever told as the time since the last line.
import type { TeamWake } from "../../src/api-types.ts";
import type { ConversationItem } from "./api.ts";
import type { TeamPageData, TeamSession, TeamTask } from "./team-contract.ts";
import { matchSent, type SentMessage, sameText, sentNote, undelivered } from "./team-room.ts";
import {
  askedFirst,
  clock,
  heldAs,
  heldFor,
  leaderState,
  messagingOff,
  type Need,
  needSession,
  needs,
  runOpen,
  runProgress,
  sessionName,
  sessionOf,
  stoppedAs,
  streamName,
  taskState,
  type Tone,
  waitsAs,
} from "./team-view.ts";
import { viewTool } from "./toolView.ts";

// ---- what a session was last seen doing ----

/** The newest line with a time in a session's own log, in this page's words. */
export interface SeenActivity {
  session: string;
  at: number;
  /** The step it is on by that line: a call that nothing follows, in a log that records results. Null otherwise. */
  now: string | null;
  /** What the line itself shows. True whatever came after it. */
  was: string;
  /** The line its turn began with, as an entry of the page's conversation is named: what was last written to it. */
  after: string | null;
}

const NAME_CHARS = 60;
const named = (name: string | undefined, otherwise: string) => (!name ? otherwise : name.length > NAME_CHARS ? `${name.slice(0, NAME_CHARS - 1)}…` : name);

/**
 * The forms of a command that are known to run tests, and nothing else is taken for one: the same programs also list
 * their tests, compile them or show their settings. After the form only files and folders may follow, told by a dot or
 * a slash, since a bare word can be a subcommand and an option can turn the run into something else. It may begin in a
 * folder, and its output may be cut short.
 */
const FILES = String.raw`(?: +(?![-@])(?=\S*[\\/.])[\w@*:\\/.-]+)*`;
const TEST_RUN = new RegExp(
  String.raw`^(?:cd +(?:"[^"$\x60]*"|'[^']*'|[\w:\\/.-]+) +&& +)?(?:` +
    [
      String.raw`(?:npm|pnpm|yarn|bun) (?:run )?test(?: --)?`,
      "(?:npx |pnpm exec |yarn )?(?:vitest(?: run)?|jest|mocha|playwright test)",
      "node --test",
      String.raw`(?:python3? -m )?pytest(?: -(?:q|v|vv|x))*`,
      "go test(?: -v)?",
      "(?:cargo|dotnet) test",
    ].join("|") +
    String.raw`)${FILES}(?: +2>&1)?(?: *\| *(?:tail|head)(?: +-?\w+)*)?$`,
);

/** The shells that run the one argument after these options: ["bash", "-lc", "npm test"]. With any other option it may only be read. */
const SHELL_RUNS = [
  /^(?:ba|z|da)?sh(?:\.exe)? -(?:c|lc|ic|lic)$/,
  /^(?:powershell|pwsh)(?:\.exe)?(?: -(?:nologo|noprofile|noninteractive))* -(?:c|command)$/i,
  /^cmd(?:\.exe)? \/c$/i,
];

/** The command line a call runs, or nothing where that can't be told for certain. */
function commandOf(input: string | undefined): string {
  try {
    const value = JSON.parse(input ?? "");
    const command = value?.command ?? value?.cmd;
    if (typeof command === "string") return command.trim();
    if (!Array.isArray(command) || !command.length || !command.every((part) => typeof part === "string")) return "";
    const [program, ...rest] = command as string[];
    const start = [program.replace(/^.*[\\/]/, ""), ...rest.slice(0, -1)].join(" ");
    if (rest.length && SHELL_RUNS.some((shell) => shell.test(start))) return rest[rest.length - 1].trim();
    // A program with its arguments. One with a space in it is a single argument, which a line of words can't show.
    return command.some((part) => /\s/.test(part)) ? "" : command.join(" ");
  } catch {
    return "";
  }
}

/**
 * Tools that are something else than their kind says. A session's own to-do list is no list of the team's tasks, and
 * is never called one here.
 */
const OWN_WORDS = new Map([
  ["bashoutput", "checking a command's output"],
  ["killshell", "stopping a command"],
  ...["taskcreate", "taskupdate", "todowrite", "update_plan"].map((tool) => [tool, "updating its own to-do list"] as const),
]);

/**
 * One call in a few words: what it does, and never that it did it. A log shows that a call was made and that something
 * came back. Whether it worked is in the output's own words, which this page doesn't read for an answer. Of a command
 * only that it was one, since its words can hold anything, or a test run where it is nothing else. A file is named by
 * its name alone.
 */
function stepOf({ name, input }: NonNullable<ConversationItem["tool"]>): string {
  // A script's log has its text, and not which of the calls in it were made, nor whether any was.
  if (name === "exec" || name === "js") return "running a script";
  const own = OWN_WORDS.get(name.toLowerCase());
  if (own) return own;
  const v = viewTool(name, input);
  const file = named(v.path && v.target, "a file");
  switch (v.category) {
    case "test":
    case "command":
      return TEST_RUN.test(commandOf(input)) ? "running tests" : "running a command";
    case "edit":
      return `editing ${file}`;
    case "read":
      return `reading ${file}`;
    case "search":
      return "looking through files";
    case "browser":
      return "using the browser";
    case "web":
      return "looking something up on the web";
    case "question":
      return "asking you a question";
    case "agent":
      return v.label.startsWith("Use skill") ? "using a skill" : "running a subagent";
    case "wait":
      return "waiting";
    default:
      return `using a tool (${named(v.label, "not named")})`;
  }
}

/**
 * What a session's log shows it did last, or null where no line of it has a time. A step is the newest call since
 * something was last said to the session, so an earlier turn's is never told as this one's. Results aren't matched to
 * calls: several can be open at once, and the log doesn't say which one an output answers. So a step is said to be
 * going on only while its call is the newest line there is, in a log that records results at all.
 */
export function lastSeen(items: readonly ConversationItem[], session: string): SeenActivity | null {
  const end = items.findLastIndex((i) => i.at !== undefined);
  const last = items[end];
  if (last?.at === undefined) return null;
  const known = items.slice(0, end + 1);
  const turn = known.findLastIndex((i) => i.role === "user");
  const seen = { session, at: last.at, now: null, after: turn < 0 ? null : `talk:${session}:${known[turn].id}` };
  if (last.planEvent) return { ...seen, was: "Updated its own plan" };
  if (last.role === "user") return { ...seen, was: last.background ? "Heard back from a background task" : "Got a message" };
  if (last.role === "assistant" && !last.tool) return { ...seen, was: "Wrote a message" };
  const call = known.slice(turn + 1).findLast((i) => i.role === "assistant" && i.tool);
  // A result whose call isn't among this turn's lines.
  if (!call?.tool) return { ...seen, was: "Got the result of a step" };
  const step = stepOf(call.tool);
  const goes = call === last && items.some((i) => i.role === "tool" && !i.planEvent);
  return { ...seen, now: goes ? `${step[0].toUpperCase()}${step.slice(1)}` : null, was: `Last step: ${step}` };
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
  /** The same in a few words, for a strip of one line: activity is never shown there without it. */
  brief: string;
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
export function activityLine(
  data: TeamPageData,
  sent: readonly SentMessage[],
  now: number,
  current = true,
  stream: string | null = null,
  all = sent,
): ActivityLine | null {
  if (!data.leader) return null;
  const { session } = data.leader;
  const as = current ? stateOf(sessionOf(data, session)) : { state: "Not updated", tone: "off" as const };
  const about = aboutOf(data, session, sent, stream, all);
  const line = data.seen?.session === session ? data.seen : null;
  if (!line) return { session, ...as, seen: ["No activity details available"], ...about };
  const s = sessionOf(data, session);
  const age = now - line.at;
  const quiet = age >= QUIET_AFTER_MS;
  const seen = [
    `Last activity ${elapsed(age)} ago${quiet ? `, at ${clock(line.at)}` : ""}`,
    // What it is on is said only while its agent says that it works and the line is fresh. Later, only which step was the last.
    current && s?.working && !quiet && line.now ? line.now : line.was,
  ];
  // A turn that has gone quiet is told as that, and as nothing else: it may be in a long step, or over.
  if (quiet && (s?.working || s?.state === "running")) seen.push("Nothing seen since");
  return { session, ...as, seen, ...about };
}

/**
 * What an activity has to do with the owner's messages, by the order of the session's own log and by nothing else.
 * `sent`: those of the conversation that is shown. A leader has one log for all of them, so the message it is on is
 * looked for in `all`, and where that one was written elsewhere, the conversation is named.
 */
function aboutOf(
  data: TeamPageData,
  session: string,
  sent: readonly SentMessage[],
  stream: string | null,
  all: readonly SentMessage[],
): Pick<ActivityLine, "about" | "brief"> {
  const waits = sent.findLast((m) => m.session === session && (m.state === "sending" || m.state === "waiting" || m.state === "taken"));
  // How that message stands is said beside it, and not here again.
  if (waits) return { about: `Not tied to your message from ${clock(waits.at)}`, brief: `Not tied to your message from ${clock(waits.at)}` };
  const after = data.seen?.session === session ? data.seen.after : null;
  const mine = after === null ? undefined : matchSent(data.conversation, all).mine.get(after);
  if (!mine) return { about: "Session activity, not tied to a message of yours", brief: "Not tied to a message of yours" };
  const elsewhere = (mine.stream ?? null) === stream ? "" : ` in ${mine.stream ? streamName(data, mine.stream) : "All workstreams"}`;
  return {
    about: `Since your message from ${clock(mine.at)}${elsewhere} reached it`,
    brief: `Since your message ${elsewhere ? elsewhere.trimStart() : `from ${clock(mine.at)}`}`,
  };
}

// ---- how a message stands ----

export interface Delivery {
  text: string;
  tone: "info" | "danger";
  /** Since when it has waited, where it does: the time it was sent, which is all that is known of it. */
  since: number | null;
}

/**
 * How one message stands, for the line under it, or null where the feed's own words are enough. Queued is only that:
 * whether its session is in a turn, and that it will surely arrive, isn't known by it. Delivered is no answer. That
 * there is none is said of this page alone, since a conversation can be one that isn't read here, and only under the
 * newest message. `line`: the line of the conversation that is this message, where one is. What was said before it
 * answers an earlier message, also when this one was written, and queued, before that was said.
 */
export function deliveryOf(data: TeamPageData, m: SentMessage, newest: boolean, line?: string): Delivery | null {
  if (m.state === "sending") return { text: sentNote(m), tone: "info", since: null };
  if (m.state === "waiting") return { text: `Not picked up by ${sessionOf(data, m.session)?.agentName ?? "its session"} yet.`, tone: "info", since: m.at };
  if (m.state === "taken") return { text: sentNote(m), tone: "info", since: m.at };
  if (undelivered(m) || !newest) return null;
  const own = data.conversation.findIndex((e) => e.kind === "to-leader" && e.id === line);
  const answered = data.conversation.some(
    (e, i) => e.kind === "leader-said" && e.session === m.session && e.workstream === m.stream && (own < 0 ? e.at >= m.at : i > own),
  );
  return answered ? null : { text: "Delivered. No reply visible here yet.", tone: "info", since: null };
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
  decision: {
    text: string;
    of: number;
    plan: boolean;
    need: Need;
    /** The session it is about, which is often not the leader it is shown beside. */
    session: string | null;
  } | null;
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
  if (need.kind === "asks") return `A claim or an offer of “${task.title}” waits for you`;
  // Said beside the leader's name: a worker that is blocked is the leader's to answer first.
  const first = need.kind === "blocker" && askedFirst(data, task) ? ", and its leader is asked first" : "";
  return `“${task.title}”: ${taskState(data, task).label.toLowerCase()}${first}`;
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
  // The newest: the engine lists them so.
  const asked = data.wakes.find((w: TeamWake) => w.recipient === data.leader?.session && w.causes.some((c) => c.reason === "plan-requested"));
  if (asked?.state === "waiting") return `The request for one waits: ${heldAs(data, asked)}.`;
  // Until its client took it, the engine can still hold it back.
  if (asked?.state === "sending") return "The request for one is being sent.";
  if (asked?.state === "sent") return "The request for one was handed over, and the leader isn't seen to have read it yet.";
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
  const decision = need ? { text: needAs(data, need), of: first.length, plan: need.kind === "plan", need, session: needSession(data, need) } : null;
  const none = { why: null, decision, open: [] };
  if (!runOpen(data)) return { ...none, run: "No Team run", says: `No Team assignments${wrote ? " for this message" : ""}` };
  const run = data.pausedAll ? "Team run, everything paused" : data.run?.state === "paused" ? "Team run, paused" : "Team run";
  const progress = runProgress(data.run, data.tasks);
  // Nobody has work before the plan only where there are no tasks yet. The engine approves one plan a run, so today
  // that is always so; made-up data shows a later one beside the tasks there are.
  if (data.card && !progress.total) return { ...none, run, says: "Awaiting your approval of the plan. Nobody is assigned before it" };
  if (!progress.total)
    return {
      ...none,
      run,
      says: data.needsPlan ? "Planning. Nobody is assigned until you approve a plan" : "No Team assignments",
      why: data.needsPlan ? planWaits(data) : null,
    };
  const open = progress.open.sort((a, b) => ORDER.indexOf(a.column) - ORDER.indexOf(b.column)).map((t) => assignmentOf(data, t));
  const counts = new Map<string, number>();
  for (const a of open) counts.set(a.state, (counts.get(a.state) ?? 0) + 1);
  const parts = [...counts].map(([state, n]) => `${n} ${countedAs(state)}`);
  if (progress.aside) parts.push(`${progress.aside} set aside`);
  if (progress.changedDone) parts.push(`${progress.changedDone} done but changed after approval`);
  if (progress.done) parts.push(`${progress.done} complete`);
  return { run, says: parts.join(", "), why: data.card ? "Another plan waits for your approval. Its tasks aren't assigned before it" : null, decision, open };
}

/** A state after the number of tasks that are in it. One that is a sentence about a task's session isn't a word to count by. */
const countedAs = (state: string) =>
  state === "Tasks wait for each other" ? "in a circle of waiting tasks" : `${state[0].toLowerCase()}${state.slice(1)}`.replace(/^its /, "whose ");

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

/** Where the goal in the form that starts a run was taken from. `message`: one that was sent. `draft`: what is in the composer and wasn't. */
export interface GoalFrom {
  /** Where a draft came from, even if the project goal is reopened in another conversation. */
  draftStream?: string | null;
  kind: "message" | "draft";
  text: string;
}

/** What the owner typed as a goal themselves: not an empty field, nor words an earlier press put there unchanged. */
const typedGoal = (goal: string, from: GoalFrom | undefined) => goal.trim() !== "" && goal !== from?.text;
const keep = (kept: readonly string[], goal: string) => [...kept.filter((k) => !sameText(k, goal)), goal];

/**
 * The form's goal taken from the owner's own words. It starts nothing and sends nothing. What they had typed there
 * isn't lost to it: it joins the goals that are kept, and each of those stays until they put it back or discard it.
 * That holds for one with the same words as well. The field then has the owner's own words by a press, and the next
 * press would take them for its own.
 */
export function goalFrom(
  kind: GoalFrom["kind"],
  text: string,
  goal: string,
  last: GoalFrom | undefined,
  kept: readonly string[],
): { from: GoalFrom; kept: string[] } {
  return { from: { kind, text }, kept: typedGoal(goal, last) ? keep(kept, goal) : [...kept] };
}

/** Those that are shown beside the form: one with the words that are in it now has nothing to put back. */
export const keptBeside = (goal: string, kept: readonly string[]): string[] => kept.filter((k) => !sameText(k, goal));

/** What is kept once one of them is put back: the others, and what was typed in its place. */
export const keptAfter = (back: string, goal: string, last: GoalFrom | undefined, kept: readonly string[]): string[] => {
  const others = kept.filter((k) => k !== back);
  return typedGoal(goal, last) && !sameText(goal, back) ? keep(others, goal) : others;
};

/**
 * The message by which the leader may already be doing what the goal asks, or null. `same`: it has the goal's own
 * words. Otherwise the goal was taken from it and changed since, and how much of it is still asked for isn't known.
 * One that certainly wasn't delivered started nothing.
 */
export function alreadyAsked(goal: string, from: GoalFrom | undefined, sent: readonly SentMessage[]): { message: SentMessage; same: boolean } | null {
  if (goal.trim() === "") return null;
  const by = (text: string) => sent.findLast((m) => m.state !== "failed" && m.state !== "refused" && sameText(m.text, text));
  const same = by(goal.trim());
  if (same) return { message: same, same: true };
  const source = from?.kind === "message" ? by(from.text) : undefined;
  return source ? { message: source, same: false } : null;
}
