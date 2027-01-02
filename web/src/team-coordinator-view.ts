// What the Team page says of a project's coordinator (docs/adr/0012-project-coordinator-and-team-conversation.md):
// whether the authority the owner wrote stands, what it allows, what was done under it, what the coordinator asks, and
// what the owner's forms would send. Nothing of the browser is in here. It reads the engine's own view and decides
// nothing: what a coordinator may do is the engine's to check at every act.
import type {
  CoordinationAct,
  CoordinationAuthority,
  CoordinationEscalation,
  CoordinationPower,
  CoordinationRequest,
  CoordinationStop,
  CoordinationView,
  CoordinatorWakeups,
  TurnTokens,
  WakeState,
} from "../../src/api-types.ts";
import { compactTokens } from "./statsModel.ts";
import type { TeamAction } from "./team-contract.ts";
import { wakeFor, wakeHold } from "./team-view.ts";

/** The limits of the form, which are the engine's own (src/team-coordination.ts, COORDINATION_LIMITS). */
export const COORDINATION_FORM = {
  hours: { min: 1, max: 24, default: 8 },
  acts: { min: 1, max: 200, default: 40 },
  objective: 2000,
  sessions: 12,
} as const;

/** Each power in the owner's words, in the order the form lists them. */
export const POWERS: ReadonlyArray<{ id: CoordinationPower; label: string; help?: string }> = [
  { id: "workstreams", label: "Create workstreams" },
  { id: "leaders", label: "Name and replace workstream leaders", help: "Only from the sessions you tick below." },
  { id: "turns", label: "Move unused turns between runs", help: "The project's total never grows. Only you raise a limit." },
  {
    id: "plans",
    label: "Approve workstream plans",
    help: "It can read the tasks in the plans it may approve. The sessions a plan names can take its tasks without asking you, as with a plan you approve yourself. A coordinator that approves a workstream's plan takes no other part in that workstream.",
  },
  { id: "priority", label: "Set which workstream goes first", help: "Order only. Each waiting workstream keeps its turn." },
  { id: "dependencies", label: "Add or remove a dependency between tasks" },
  {
    id: "attention",
    label: "Be asked by workstream leaders",
    help: "A leader of a workstream it covers may ask it for turns, a place in the order, a dependency or a decision. A request changes nothing by itself. It wakes the coordinator only for a run you let pay for that.",
  },
];

const REQUEST_KIND: Record<CoordinationRequest["kind"], string> = {
  turns: "Asks for turns",
  order: "Asks for a place in the order",
  dependency: "Asks for a dependency",
  decision: "Asks for a decision",
};
const REQUEST_STATE: Record<CoordinationRequest["state"], string> = {
  open: "Waiting for the coordinator",
  answered: "Answered",
  withdrawn: "Taken back by the leader",
  lapsed: "Over: the run ended, or the authority it was asked under did",
};

/**
 * What a workstream's leader asked the coordinator, in the page's own words: the title, and how it stands. The
 * leader's and the coordinator's own words are shown beside it, as agents' words.
 */
export function requestSaid(r: CoordinationRequest, names: Names): { title: string; state: string; answer: { by: string | null; words: string } | null } {
  return {
    title: `${REQUEST_KIND[r.kind]} · ${names.stream(r.workstream)}`,
    state: REQUEST_STATE[r.state],
    // The answer is its author's: the session that coordinated then, whoever coordinates now, also nobody.
    answer: r.answer === null ? null : { by: r.answeredBy, words: r.answer },
  };
}

/**
 * Beside the heading of what leaders asked: how many requests still wait for the coordinator, said as that. The
 * list under it keeps the ones that were answered, taken back or are over, so a bare number would read as its length.
 */
export function requestsWaiting(requests: ReadonlyArray<Pick<CoordinationRequest, "state">>): string {
  const open = requests.filter((r) => r.state === "open").length;
  return open ? `${open} waiting` : "None waiting";
}

/** Tokens as the page writes them: what was sent in, how much of it came from the cache, and what came out. */
const tokensSaid = (t: TurnTokens): string =>
  `${compactTokens(t.input)} input, ${compactTokens(t.cached)} cached input, ${compactTokens(t.output)} output tokens`;
const times = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

const WOKEN: Record<Exclude<WakeState, "waiting" | "cancelled">, string> = {
  sending: "Sent, not read yet",
  sent: "Sent, not read yet",
  answered: "Read",
  unanswered: "Not answered",
  uncertain: "It can't be told whether it arrived",
  refused: "Didn't arrive",
};

export interface WakeupsSaid {
  /** Beside the heading: how many wake-ups of the coordinator there were. */
  meta: string;
  /** A line for each run that pays for some or paid for one. */
  runs: Array<{ run: string; says: string; waits: string }>;
  /** What it came to in the time the report covers, a sentence for each thing. */
  lines: string[];
  recent: Array<{ id: string; says: string; at: number; used: string }>;
}

/**
 * What waking the coordinator came to, or null where no run pays for it and none did. A turn whose tokens aren't known
 * is said to be that, never counted as none.
 */
export function wakeupsSaid(w: CoordinatorWakeups | undefined, names: Names): WakeupsSaid | null {
  if (!w || (!w.runs.length && !w.coordinator && !w.leaders)) return null;
  const all = w.coordinator + w.leaders;
  const known = all - w.unmeasured;
  return {
    meta: String(w.coordinator),
    runs: w.runs.map((r) => ({
      run: r.run,
      says: `${names.stream(r.workstream)}: ${r.allowed ? `${r.used} of ${r.allowed} used` : `${r.used} used, none allowed now`}.`,
      waits: r.waiting ? `${times(r.waiting, "decision waits", "decisions wait")} to be told${r.hold ? `. ${wakeHold(r.hold)}` : ""}.` : "",
    })),
    lines: [
      `In the last ${w.hours} hours the coordinator was woken ${times(w.coordinator, "time")}, and leaders ${times(w.leaders, "time")} for its answers.`,
      ...(known ? [`${times(known, "turn")} measured: ${tokensSaid(w.tokens)}.`] : []),
      ...(w.unmeasured ? [`${times(w.unmeasured, "turn")} not measured: still going on, or its client's log doesn't say what it used.`] : []),
      ...(w.withoutWake
        ? [
            w.withoutWake === 1
              ? "1 decision needed no wake-up of its own: it went with another, or was read in a turn that was going on anyway."
              : `${w.withoutWake} decisions needed no wake-up of their own: they went with another, or were read in a turn that was going on anyway.`,
          ]
        : []),
    ],
    recent: w.recent.map((r) => ({
      id: r.id,
      says: `${r.answer ? "Leader" : "Coordinator"} woken for ${names.run(r.run) ?? "a run that ended"}, ${wakeFor({ causes: r.reasons.map((reason) => ({ reason, subject: "", task: null, at: r.at })) })}.`,
      at: r.at,
      used: `${(WOKEN as Partial<Record<WakeState, string>>)[r.state] ?? "Not sent"} · ${r.tokens ? tokensSaid(r.tokens) : "Tokens not measured"}`,
    })),
  };
}

const WHY: Record<CoordinationStop, string> = {
  none: "No authority. The coordinator reads and reports, and decides nothing.",
  withdrawn: "You withdrew the authority. The coordinator decides nothing.",
  expired: "The authority's time has passed. The coordinator decides nothing.",
  "designation-ended": "The authority was for a coordinator that is no longer appointed.",
  "team-off": "Team is off in this project, so the authority allows nothing.",
  "single-run": "This project runs one run at a time, so there is nothing to coordinate.",
  paused: "Everything is paused, so the coordinator decides nothing until you resume.",
  "acts-used": "Every act you allowed has been used. The coordinator waits for you.",
  "folder-changed": "The project's folder changed since you wrote the authority. Write it again to allow anything.",
};

export interface CoordinationStatus {
  label: "Authority" | "No authority";
  tone: "info" | "warning" | "neutral";
  text: string;
}

/** One line on how it stands now. `time` writes a moment as the page does. */
export function coordinationStatus(view: CoordinationView, time: (at: number) => string): CoordinationStatus {
  if (view.stands && view.authority)
    return { label: "Authority", tone: "info", text: `Until ${time(view.authority.until)} · ${view.actsUsed} of ${view.authority.actsMax} acts used` };
  const why = view.why ?? "none";
  return { label: "No authority", tone: why === "none" || why === "designation-ended" ? "neutral" : "warning", text: WHY[why] };
}

/** What an authority allows, a line for each thing. `name` writes a session, `stream` a workstream, as the page does. */
export function authorityAllows(authority: CoordinationAuthority, name: (session: string) => string, stream: (id: string) => string): string[] {
  const powers = (Object.keys(authority.powers) as CoordinationPower[]).filter((p) => authority.powers[p]);
  const leaders = authority.powers.leaders;
  return [
    authority.scope.length ? `In ${authority.scope.map((s) => s.name ?? stream(s.workstream)).join(", ")}.` : "In no workstream yet.",
    ...POWERS.filter((p) => powers.includes(p.id)).map((p) =>
      p.id === "leaders" && leaders
        ? `${p.label}: ${leaders.sessions.map(name).join(", ")}.${leaders.endOpen ? " A replacement may end the open offers and reviews of the leader it replaces." : ""}`
        : `${p.label}.`,
    ),
  ];
}

export interface Names {
  session: (key: string) => string;
  stream: (id: string) => string;
  /** The workstream a run is in, or null where the page doesn't know the run. */
  run: (id: string) => string | null;
}

const text = (value: unknown): string => (typeof value === "string" ? value : "");
const count = (value: unknown): number | null => (typeof value === "number" && Number.isFinite(value) ? value : null);
const turns = (n: number) => `${n} ${n === 1 ? "turn" : "turns"}`;

/** What one act did, in a sentence of the page's own. The coordinator's reason is shown beside it, as an agent's words. */
export function actSaid(act: CoordinationAct, names: Names): string {
  const d = act.detail;
  const of = (run: unknown) => names.run(text(run)) ?? "a run";
  const stream = (id: unknown) => (text(id) ? names.stream(text(id)) : "a workstream");
  if (act.kind === "create-workstream") return `Created the workstream ${stream(d.workstream)}.`;
  if (act.kind === "name-leader") {
    const replaced = Array.isArray(d.replaced) ? d.replaced.length : 0;
    return `Named ${names.session(text(d.session))} leader of ${stream(d.workstream)}${replaced ? ", in place of the leader before" : ""}.`;
  }
  if (act.kind === "start-run") {
    const given = count(d.turns);
    return `Started a run in ${stream(d.workstream)}${given === null ? "" : ` with ${turns(given)} moved from ${of(d.from)}`}.`;
  }
  if (act.kind === "move-turns") {
    const moved = count(d.turns);
    const limits = (d.limits ?? {}) as Record<string, unknown>;
    const [from, to] = [count(limits[text(d.from)]), count(limits[text(d.to)])];
    const after = from === null || to === null ? "" : ` Their limits are now ${from} and ${to}.`;
    return `Moved ${moved === null ? "turns" : turns(moved)} from ${of(d.from)} to ${of(d.to)}.${after} The project's total stayed the same.`;
  }
  if (act.kind === "approve-plan") {
    const tasks = Array.isArray(d.tasks) ? d.tasks.length : null;
    return `Approved revision ${count(d.revision) ?? "?"} of the plan of ${stream(d.placed ?? d.workstream)}${tasks === null ? "" : `, ${tasks} ${tasks === 1 ? "task" : "tasks"}`}.`;
  }
  if (act.kind === "set-order") {
    const order = Array.isArray(d.to) ? d.to.map(stream) : [];
    return order.length ? `Set which workstream goes first: ${order.join(", then ")}.` : "Cleared the order of workstreams.";
  }
  return d.change === "remove" ? "Removed a dependency between two tasks." : "Added a dependency between two tasks.";
}

export interface EscalationSaid {
  title: string;
  /** What accepting it would do, in the page's words: null for a decision asked in words. */
  consequence: string | null;
  /** The label of the accepting button, or null where there is nothing to accept. */
  accept: string | null;
}

/**
 * What an open escalation asks of the owner. Its words are the coordinator's, shown apart from this. `limitNow`: the
 * run's limit as the page shows it, which can have moved since the coordinator asked; null where the run isn't open.
 */
export function escalationSaid(e: CoordinationEscalation, names: Names, limitNow: number | null, projectTurns: number | null): EscalationSaid {
  if (e.kind !== "turns" || e.askedLimit === null) return { title: "A decision outside the coordinator's authority", consequence: null, accept: null };
  const where = (e.run && names.run(e.run)) || "a run";
  const title = `A limit of ${e.askedLimit} turns for ${where}`;
  if (limitNow === null) return { title, consequence: "That run isn't open any more, so there is no limit to raise.", accept: null };
  const more = e.askedLimit - limitNow;
  if (more <= 0) return { title, consequence: `Its limit is ${limitNow} now, so there is nothing to raise.`, accept: null };
  return {
    title: `${turns(more)} more for ${where}`,
    consequence:
      `Its limit would go from ${limitNow} to ${e.askedLimit}` +
      (projectTurns === null ? "." : `, and the project's total from ${projectTurns} to ${projectTurns + more}.`) +
      " Only you can raise a limit. This counts turns, not spending: each provider's own billing settings still decide that.",
    accept: `Allow ${turns(more)} more`,
  };
}

export interface AuthorityDraft {
  objective: string;
  /** The workstreams it covers, by id. */
  scope: string[];
  powers: CoordinationPower[];
  /** The sessions it may name as leaders. */
  leaders: string[];
  endOpen: boolean;
  hours: string;
  acts: string;
}

/** The form as it opens: over an authority that stands, what that says; otherwise empty, with nothing ticked. */
export function authorityDraft(view: CoordinationView | null): AuthorityDraft {
  const a = view?.stands ? view.authority : null;
  return {
    objective: a?.objective ?? "",
    scope: a?.scope.map((s) => s.workstream) ?? [],
    powers: a ? (Object.keys(a.powers) as CoordinationPower[]).filter((p) => a.powers[p]) : [],
    leaders: a?.powers.leaders?.sessions ?? [],
    endOpen: a?.powers.leaders?.endOpen ?? false,
    hours: String(COORDINATION_FORM.hours.default),
    acts: String(a?.actsMax ?? COORDINATION_FORM.acts.default),
  };
}

const whole = (typed: string): number | null => (/^\d+$/.test(typed.trim()) ? Number(typed.trim()) : null);

/**
 * The terms the form holds, or what is missing from them. `decider`: who would decide by them. `otherwise`: what
 * the owner can do who wants it to decide nothing. `leadRole`: the role a leader of a team run is named with, as the
 * engine offers it. The engine checks all of it again: this only keeps a form that can't be saved from asking.
 */
function termsOf(
  draft: AuthorityDraft,
  decider: string,
  leadRole: string | null,
  otherwise: string,
): { error: string } | { terms: { objective: string; scope: string[]; powers: Record<string, unknown>; minutes: number; actsMax: number } } {
  const objective = draft.objective.trim();
  if (!objective) return { error: "Write the objective the coordinator works toward." };
  if (objective.length > COORDINATION_FORM.objective) return { error: `Keep the objective to ${COORDINATION_FORM.objective} characters.` };
  if (!draft.powers.length) return { error: `Tick at least one thing it may do, or ${otherwise}.` };
  const hours = whole(draft.hours);
  if (hours === null || hours < COORDINATION_FORM.hours.min || hours > COORDINATION_FORM.hours.max)
    return { error: `An authority lasts ${COORDINATION_FORM.hours.min} to ${COORDINATION_FORM.hours.max} hours.` };
  const acts = whole(draft.acts);
  if (acts === null || acts < COORDINATION_FORM.acts.min || acts > COORDINATION_FORM.acts.max)
    return { error: `Allow ${COORDINATION_FORM.acts.min} to ${COORDINATION_FORM.acts.max} acts.` };
  // Creating a workstream needs none in scope: what the coordinator creates joins its scope. Everything else acts on one.
  if (!draft.scope.length && draft.powers.some((p) => p !== "workstreams")) return { error: "Tick the workstreams it covers." };
  const powers: Record<string, unknown> = {};
  for (const p of draft.powers) {
    if (p === "leaders") {
      if (!leadRole) return { error: "This engine offers no role that leads a team run here." };
      if (!draft.leaders.length) return { error: "Tick the sessions it may name as leaders." };
      if (draft.leaders.length > COORDINATION_FORM.sessions) return { error: `Tick at most ${COORDINATION_FORM.sessions} sessions.` };
      if (draft.leaders.includes(decider)) return { error: "The coordinator can't name itself as a leader." };
      powers.leaders = { role: leadRole, sessions: draft.leaders, endOpen: draft.endOpen };
    } else if (p === "plans") powers.plans = { claimsWithoutAsking: true };
    else powers[p] = true;
  }
  return { terms: { objective, scope: draft.scope, powers, minutes: hours * 60, actsMax: acts } };
}

/**
 * What a form for an authority is opened over: whose authority it is, and the version it follows. The version alone
 * doesn't say whose: one coordinator can follow another, neither with an authority, and it stays what it was.
 */
export interface AuthorityOver {
  designation: string | null;
  version: number;
}

export const authorityOver = (view: CoordinationView | null | undefined): AuthorityOver => ({
  designation: view?.coordinator?.designation ?? null,
  version: view?.version ?? 0,
});

/** Why a form opened over `opened` can't be saved any more, or null while what it was opened over stands. */
export function authorityMoved(opened: AuthorityOver, view: CoordinationView): string | null {
  const now = authorityOver(view);
  if (now.designation !== opened.designation) return "The coordinator changed since you opened this. Close this window and open it again.";
  if (now.version !== opened.version) return "The authority changed since you opened this. Close this window and open it again.";
  return null;
}

/**
 * What saving the authority of the coordinator there is sends, or what is missing from it. It names what the form was
 * opened over and never what the page shows by now, so the engine refuses it where another coordinator came instead.
 */
export function authorityWrite(
  draft: AuthorityDraft,
  view: CoordinationView,
  leadRole: string | null,
  opened: AuthorityOver,
): { error: string } | { body: { action: "grant"; project: string; authority: Record<string, unknown> } } {
  if (!view.coordinator?.directs) return { error: "Appoint a coordinator with authority first." };
  const written = termsOf(draft, view.coordinator.session, leadRole, "withdraw the authority instead");
  if ("error" in written) return written;
  const { designation, version } = opened;
  return { body: { action: "grant", project: view.project, authority: { designation, ...written.terms, expected: version } } };
}

/** Who the owner appoints, and whether it decides by an authority written with it or only reads and reports. */
export interface AppointmentDraft {
  session: string;
  decides: boolean;
  authority: AuthorityDraft;
}

/**
 * What appointing a coordinator sends, or what is missing from it. With an authority both are one change, which the
 * engine makes whole or not at all. Without one it is a role like any other, which allows nothing by itself. Either is
 * for a project that nobody coordinates, as the window showed it: whoever was appointed meanwhile is never replaced.
 */
export function appointmentWrite(
  draft: AppointmentDraft,
  view: CoordinationView,
  roles: { direct: string | null; lead: string | null },
): { error: string } | { action: TeamAction } {
  const { session } = draft;
  const { project } = view;
  const role = roles.direct;
  if (!role) return { error: "This engine offers no coordinator role here." };
  if (!session) return { error: "Choose the session that coordinates." };
  if (!draft.decides) return { action: { to: "designate", project, session, role, run: null, vacant: true } };
  if (!view.canGrant) return { error: "Write what it may decide in the Agent Connector desktop app." };
  const written = termsOf(draft.authority, session, roles.lead, "let it read and report only");
  if ("error" in written) return written;
  return { action: { to: "coordination", change: { action: "appoint", project, session, role, authority: { ...written.terms, expected: view.version } } } };
}

export interface TurnRun {
  id: string;
  name: string;
  turnLimit: number;
  turnsUsed: number;
}

/** Turns a run could give: what it hasn't used, less the one it keeps where it used none (the engine's own rule). */
export const spare = (run: TurnRun) => Math.max(0, run.turnLimit - Math.max(1, run.turnsUsed));

/** Whether a move can be asked for, and what it would leave: the engine reads all of it again when it moves anything. */
export function moveSaid(runs: readonly TurnRun[], from: string, to: string, typed: string): { error: string } | { turns: number; text: string } {
  const [giver, taker] = [runs.find((r) => r.id === from), runs.find((r) => r.id === to)];
  if (!giver || !taker) return { error: "Choose the run that gives and the run that receives." };
  if (giver.id === taker.id) return { error: "Choose two different runs." };
  const amount = whole(typed);
  if (amount === null || amount < 1) return { error: "Type how many turns to move." };
  const most = spare(giver);
  if (amount > most) return { error: most ? `${giver.name} can give at most ${most}.` : `${giver.name} has no turns to give.` };
  const left = (r: TurnRun, by: number) => r.turnLimit + by - r.turnsUsed;
  return { turns: amount, text: `${giver.name} will have ${left(giver, -amount)} left. ${taker.name} will have ${left(taker, amount)} left.` };
}
