// How a team run stands, in the words its badge, the line beside it and a workstream's row use: whether somebody works
// on it now, and where nobody does, what it waits for. `pageState` (web/src/team-view.ts) says whether a run goes on at
// all; this says what "goes on" means just now, and how an ended run ended. It reads what the page has and asks nothing.
import { counted } from "./taskForms.ts";
import { needAs } from "./team-activity.ts";
import type { TeamPageData, TeamTask } from "./team-contract.ts";
import {
  askedFirst,
  atUsageLimit,
  backgroundLabel,
  ENDED,
  heldAs,
  inTurn,
  needs,
  needSession,
  pageState,
  quietTurn,
  runProgress,
  sessionName,
  sessionOf,
  setAsideLabel,
  startedAs,
  type Tone,
  waitsAs,
  workLeft,
  workOf,
} from "./team-view.ts";

export type StandingState =
  | "no-run"
  | "completed"
  | "stopped"
  | "paused-all"
  | "paused"
  | "limit"
  /** A session whose move it is in the run is in a turn. */
  | "working"
  /** Nobody is, and something waits for the owner. */
  | "owner"
  /** The leader's place, or a worker's, is passing to another session. */
  | "recovering"
  /** Something a session needs isn't there: billing, its usage limit, free memory, a free place. */
  | "resources"
  /** Tests, a build, a CI check or the like that a holder started. */
  | "background"
  /** Somebody else's next turn, or another task. */
  | "agents"
  | "nothing";

export interface Standing {
  state: StandingState;
  label: string;
  tone: Tone;
  /** What is going on or waited for, in a sentence or two, or null where the label says it all. */
  why: string | null;
}

/** What a wake-up waits for that is nobody's turn and not the owner's pause: in short, by the engine's reason for it. */
const SHORT_OF: Record<string, string> = {
  billing: "Held by billing",
  "low-memory": "Low on memory",
  "low-disk": "Low on disk space",
  "usage-limit": "At a usage limit",
  "provider-error": "Waits for a provider",
  "sessions-working": "Waits for a free place",
  "turn-limit": "Turn limit reached",
};

const isOpen = (t: TeamTask) => t.column !== "done" && t.column !== "cancelled" && !setAsideLabel(t);

/** Everyone whose move it is now: the leader, and for each open task who has it, is offered it, reviews it or rules on it. */
function movers(data: TeamPageData): string[] {
  const of = data.tasks.filter(isOpen).flatMap((t) => {
    const work = workOf(data, t);
    return [
      t.holder,
      work?.offer?.state === "pending" ? work.offer.to : null,
      t.proposal && !t.proposal.verdict ? t.reviewer : null,
      work?.arbitration?.state === "open" ? work.arbitration.arbiter : null,
    ];
  });
  return [...new Set([data.leader?.session, ...of])].filter((s): s is string => !!s);
}

/** A place in the run that is passing to another session, or null. `from`: the session it passes from. */
function passing(data: TeamPageData): { from: string; why: string } | null {
  // The engine looks once a pass: a leader that is listed as open again isn't said to be gone until the next one.
  if (data.run?.handoff === "grace" && data.leader && !sessionOf(data, data.leader.session)?.open)
    return {
      from: data.leader.session,
      why: `${sessionName(data, data.leader.session)} leads it and is gone. Another session takes its place if it doesn't come back.`,
    };
  for (const t of data.tasks.filter(isOpen)) {
    const work = workOf(data, t);
    if (!work?.claim || work.claim.state === "active" || work.offer?.state !== "pending" || work.offer.to === work.claim.session) continue;
    const [from, to] = [work.claim.session, work.offer.to];
    return { from, why: `“${t.title}” passes from ${sessionName(data, from)} to ${sessionName(data, to)}, who hasn't taken it yet.` };
  }
  return null;
}

/** What is short, or null: what a wake-up is held for, or the usage limit at which somebody's last turn ended. */
function shortOf(data: TeamPageData, who: readonly string[]): { label: string; why: string } | null {
  const held = data.wakes?.find((w) => w.state === "waiting" && w.hold !== null && w.hold in SHORT_OF);
  if (held?.hold) return { label: SHORT_OF[held.hold], why: `${heldAs(data, held)}. A wake-up to ${sessionName(data, held.recipient)} waits for that.` };
  const spent = who.find((s) => atUsageLimit(data, s));
  return spent ? { label: "At a usage limit", why: `The last turn of ${sessionName(data, spent)} ended at its agent's usage limit.` } : null;
}

/** The first of the tasks that wait alike, in a sentence, and how many more there are. */
function firstOf(tasks: readonly TeamTask[], says: (t: TeamTask) => string): string | null {
  if (!tasks.length) return null;
  const more = tasks.length - 1;
  return `${says(tasks[0])}${more ? ` ${counted(more, "more task")} ${more === 1 ? "waits" : "wait"} too.` : ""}`;
}

/** Whose next turn the run waits for, in a sentence, or null where it isn't that. */
function waitsForAgent(data: TeamPageData): string | null {
  const open = data.tasks.filter(isOpen);
  const closed = (s: string | null) => (sessionOf(data, s)?.open === false ? " and is closed" : "");
  const offered = (t: TeamTask) => workOf(data, t)?.offer;
  const wake = data.wakes?.find((w) => w.state === "sending" || w.state === "sent" || w.state === "waiting");
  return (
    firstOf(
      open.filter((t) => askedFirst(data, t)),
      (t) => {
        const asked = askedFirst(data, t) === "with-arbiter" ? workOf(data, t)?.arbitration?.arbiter : data.leader?.session;
        return `“${t.title}” is ${t.column === "blocked" ? "blocked" : "held"}, and ${asked ? sessionName(data, asked) : "its leader"} is asked first.`;
      },
    ) ??
    firstOf(
      open.filter((t) => t.proposal && !t.proposal.verdict && t.reviewer),
      (t) => `${sessionName(data, t.reviewer ?? "")} has “${t.title}” to review${closed(t.reviewer)}.`,
    ) ??
    firstOf(
      open.filter((t) => !t.holder && offered(t)?.state === "pending"),
      (t) => `“${t.title}” is offered to ${sessionName(data, offered(t)?.to ?? "")}.`,
    ) ??
    firstOf(
      open.filter((t) => t.holder && !t.proposal),
      (t) => `${sessionName(data, t.holder ?? "")} has “${t.title}”${closed(t.holder) || ", and is between turns"}.`,
    ) ??
    (wake
      ? wake.state === "waiting"
        ? `A wake-up to ${sessionName(data, wake.recipient)} waits. ${heldAs(data, wake)}.`
        : `A wake-up was sent to ${sessionName(data, wake.recipient)}, and it hasn't read its tasks yet.`
      : data.needsPlan && data.leader
        ? `${sessionName(data, data.leader.session)} is to propose a plan.`
        : null)
  );
}

/** How a run that goes on stands where nobody works, nothing waits for the owner and nothing is short. */
function waiting(data: TeamPageData): Standing {
  const open = data.tasks.filter(isOpen);
  const started = open.filter((t) => workOf(data, t)?.waits === "background");
  if (started.length)
    return {
      state: "background",
      label: backgroundLabel(workOf(data, started[0])?.background),
      tone: "info",
      why: firstOf(started, (t) => `“${t.title}” waits for ${startedAs(workOf(data, t)?.background)}.`),
    };
  const agent = waitsForAgent(data);
  if (agent) return { state: "agents", label: "Waits for an agent", tone: "info", why: agent };
  const itself = open.map((t) => waitsAs(data, t)).find((w) => w !== null);
  if (itself) return { state: "agents", label: "Goes on by itself", tone: "info", why: itself };
  const later = firstOf(
    open.filter((t) => t.column === "waiting"),
    (t) => `“${t.title}” begins once a task it comes after is done.`,
  );
  return { state: "agents", label: later ? "Waits for another task" : "Between steps", tone: "info", why: later };
}

/** How the shown run stands. Where somebody works that comes first: what waits beside it has its own place on the page. */
export function standing(data: TeamPageData): Standing {
  const { run } = data;
  const state = pageState(data);
  if (!run || state === "no-run") return { state: "no-run", label: "No Team run", tone: "neutral", why: null };
  if (state === "ended") {
    const why = [ENDED[run.reason ?? ""], workLeft(data)].filter(Boolean).join(" ") || null;
    return run.reason === "completed"
      ? { state: "completed", label: "Run completed", tone: "success", why }
      : { state: "stopped", label: "Run stopped", tone: "neutral", why };
  }
  // Each of the three has a notice of its own, with what goes on all the same.
  if (state === "paused-all") return { state, label: "Everything paused", tone: "neutral", why: null };
  if (state === "paused") return { state, label: "Run paused", tone: "neutral", why: null };
  if (state === "limit") return { state, label: "Turn limit reached", tone: "warning", why: null };
  const who = movers(data);
  const busy = who.filter((s) => inTurn(data, s));
  const heard = busy.filter((s) => !quietTurn(data, s));
  if (heard.length) {
    const more = heard.length - 1;
    const why = `${sessionName(data, heard[0])} is in a turn${more ? `, and ${counted(more, "other session")}` : ""}.`;
    return { state: "working", label: "Working", tone: "success", why };
  }
  if (busy.length)
    return {
      state: "working",
      label: "May be working",
      tone: "info",
      why: `${sessionName(data, busy[0])} began a turn, and nothing was heard of it for a while.`,
    };
  const place = passing(data);
  // What an earlier run left is under "Needs you" too, and this run doesn't wait for it. Nor is a closed session the
  // owner's to settle while another is taking its place.
  const listed = needs(data, null).filter((n) => !("earlier" in n && n.earlier) && !(place && n.kind === "session" && needSession(data, n) === place.from));
  // A blocked or held task that its leader or an arbiter is asked about first is there because the owner may answer it
  // too: the run waits for them until nobody else will act on it.
  const theirs = new Set(data.tasks.filter((t) => askedFirst(data, t)).map((t) => t.id));
  const yours = listed.find((n) => !((n.kind === "blocker" || n.kind === "stopped") && theirs.has(n.task)));
  const owner = (why: string): Standing => ({ state: "owner", label: "Waits for you", tone: "warning", why });
  if (yours) return owner(`${needAs(data, yours)}.${listed.length > 1 ? ` ${listed.length - 1} more under Needs you.` : ""}`);
  if (run.handoff === "no-successor" && !sessionOf(data, data.leader?.session ?? null)?.open)
    return owner("Its leader is gone, and no session could take its place. Choose who leads it.");
  if (place) return { state: "recovering", label: "Recovering", tone: "info", why: place.why };
  const short = shortOf(data, who);
  if (short) return { state: "resources", tone: "warning", ...short };
  return state === "nothing" ? { state, label: "Nothing to do", tone: "neutral", why: null } : waiting(data);
}

type StreamRow = NonNullable<TeamPageData["streams"]>[number];
/** The page's data as it stands for one workstream of the overview: its run in place of the shown one, by what the list of runs says of it. */
function ofStream(data: TeamPageData, { scope, run, tasks, wakes, permissions }: StreamRow): TeamPageData {
  const plan = run?.latestPlan?.state;
  const leader = run?.leader && run.leaderSession ? { designation: run.leader, session: run.leaderSession } : null;
  return {
    ...data,
    run,
    runScope: { workstream: scope },
    target: undefined,
    tasks,
    taskStates: run?.work ? Object.fromEntries(run.work.map((w) => [w.task, w])) : null,
    leader: leader && { ...leader, scope, lacks: run?.leaderLacks ?? [], leads: true, offers: null },
    planBlocked: run?.planBlocked ?? null,
    planStalled: run?.planStalled ?? null,
    needsPlan: plan !== "approved" && plan !== "proposed",
    plans: [],
    card: null,
    earlier: [],
    conversation: [],
    loops: [],
    permissions: permissions ?? [],
    wakes: wakes ?? null,
    earlierWakes: [],
    unsent: [],
    turns: run?.turns ?? null,
    unfinished: run?.unfinished ?? null,
  };
}

/**
 * The badge of a workstream's row, and a line under it where there is more to say. What stops the run comes before how
 * it stands, and then the line says who works on it all the same.
 */
export function streamStanding(data: TeamPageData, row: StreamRow): Omit<Standing, "state"> {
  const { run, attention, scope, tasks } = row;
  if (!run) return { label: "No run", tone: "neutral", why: null };
  const { state, ...now } = standing(ofStream(data, row));
  if (state === "completed") return { ...now, label: "Completed", why: null };
  if (state === "stopped") return { ...now, label: "Stopped" };
  const stops =
    state === "paused" || state === "paused-all"
      ? "Paused"
      : !data.execution?.targets.find((t) => t.scope === scope)?.session
        ? "Needs a leader"
        : state === "limit"
          ? "At limit"
          : runProgress(run, tasks).blocked
            ? "Blocked"
            : attention.includes("Task decision")
              ? "Needs you"
              : run.latestPlan?.state === "proposed"
                ? "Plan waiting"
                : null;
  return stops ? { label: stops, tone: "warning", why: state === "working" ? now.why : null } : now;
}
