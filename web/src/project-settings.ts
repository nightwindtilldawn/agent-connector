// What a change of a project's settings would do to the work under way, said before the owner makes it. The engine
// decides what ends (src/working-claims.ts, setSettings); this counts what the board shows now, and changes nothing.
// A board from an engine older than this page can leave out offers, roles and reviews: what is missing counts as none.
import type { AgentWriteMode, Board, OrganizeMode, TeamMode, TeamRun } from "../../src/api-types.ts";
import { organizeEffects } from "./session-places.ts";
import { counted } from "./taskForms.ts";
import type { TeamRunsAnswer } from "./team-contract.ts";
import { goalOf } from "./team-view.ts";

/** Each choice of the setting, and what agents may do under it. */
export const MODES: Record<AgentWriteMode, { label: string; says: string }> = {
  off: { label: "Off", says: "No agent claims a task here. Agents can still read the tasks and the guidelines." },
  ask: { label: "Ask", says: "Each claim waits for your approval." },
  allow: { label: "Allow", says: "A claim by a session with corroborated identity takes effect at once. Any other claim waits for your approval." },
};

/**
 * What Ask doesn't ask about: a plan's offer is the engine's own, and accepting it claims the task with no card
 * (src/working-claims.ts, claim). Said wherever Ask is explained for a project with Team on.
 */
export const CLAIMS_IN_A_RUN =
  "In a team run, approving the plan is your approval: a session that accepts the task it is offered claims it at once, without asking you again.";

/** The verb for a count of things: "1 role ends", "2 roles end". */
const does = (n: number, verb: string) => (n === 1 ? verb + "s" : verb);

/**
 * How many requests on these tasks may have been made while the task was in another project. Off closes the requests
 * made in its project, wherever their tasks are now, and the board doesn't say where one was made. Only an edit moves a
 * task, so a request at its task's present revision was made where the task is now.
 */
const madeBeforeEdit = (tasks: Board["tasks"]) => tasks.reduce((n, t) => n + t.requests.filter((r) => r.revision !== t.revision).length, 0);
const ifMadeHere = (n: number, where: "in" | "outside") =>
  n === 1
    ? `1 claim request on a task ${where} this project is from before the task’s last edit. It closes only if the task was in this project then.`
    : `${n} claim requests on tasks ${where} this project are from before the task’s last edit. Each closes only if its task was in this project then.`;

/** The project's team run that hasn't ended, or null for none; `unread` while the page doesn't know. The board has no runs. */
export type OpenRun = (Pick<TeamRun, "goal"> & { id?: string }) | { active: Pick<TeamRun, "goal" | "id">[] } | null | "unread";

export function expectedRuns(run: OpenRun) {
  if (run === null) return [];
  if (run === "unread") return undefined;
  return "active" in run ? run.active.map((r) => r.id) : run.id ? [run.id] : undefined;
}

export function openRunOf(answer: Pick<TeamRunsAnswer, "runs" | "execution">): OpenRun {
  if (answer.execution?.mode === "workstreams") return { active: answer.runs.filter((r) => r.state !== "ended").map(({ id, goal }) => ({ id, goal })) };
  const run = answer.runs.find((r) => r.state !== "ended");
  return run ? { goal: run.goal, ...(run.id && { id: run.id }) } : null;
}

/** Only what can end under this choice. An unrelated edit to the project's other policies can still be saved. */
export function modePreview(board: Board, project: string, next: AgentWriteMode, run: OpenRun) {
  const settings = board.projects.find((p) => p.project === project);
  const expectedMode = settings?.mode ?? "off";
  const expectedTeam = next === "off" ? (settings?.team ?? "off") : undefined;
  const expectedClaims =
    next === "off" || expectedMode === "allow"
      ? board.tasks.flatMap((t) => (t.project === project && t.claim && (next === "off" || t.claim.basis === "allow-corroborated") ? [t.claim.id] : []))
      : undefined;
  return { expectedMode, expectedTeam, expectedClaims, expectedRuns: expectedTeam && expectedTeam !== "off" ? expectedRuns(run) : undefined };
}

function placementEnds(organize: OrganizeMode | undefined, mode: AgentWriteMode) {
  return organize && organize !== "off" ? ["Session placement turns off.", ...organizeEffects("off", mode)] : [];
}

/** That a change ends the open run, or null where none is open. One that isn't known may be there, and that is said. */
function runEnds(run: OpenRun): string | null {
  if (run === null) return null;
  if (run !== "unread" && "active" in run)
    return run.active.length
      ? `This ends ${counted(run.active.length, "workstream run")} permanently. Their tasks stay as they are. ${run.active.map((r) => `“${goalOf(r.goal)}” (${r.id})`).join(", ")}.`
      : null;
  const which =
    run === "unread" ? "You can turn this off once Agent Connector checks for open runs. A team run that is open here" : `The team run “${goalOf(run.goal)}”`;
  return `${which} ends, and can't be started again. Its tasks stay as they are.`;
}

/**
 * What changing a project to `next` ends or leaves, one line each. None when that is its setting already. `run`: its
 * open team run, which Off ends with whatever else it does; null with Team off.
 */
export function modeEffects(board: Board, project: string, next: AgentWriteMode, run: OpenRun = null): string[] {
  const settings = board.projects.find((p) => p.project === project);
  const mode = settings?.mode ?? "off";
  if (next === mode) return [];
  const tasks = board.tasks.filter((t) => t.project === project);
  const claimed = tasks.filter((t) => t.claim);
  const requests = tasks.reduce((n, t) => n + t.requests.length, 0);
  const roles = [...(board.designations ?? []), ...(board.roleScopes?.grants ?? [])].filter((d) => d.project === project);
  const live = roles.filter((d) => d.state === "live").length;
  const lines: string[] = [];
  /** The claims that end, and the proposals on them, which can't be confirmed afterwards. */
  const claims = (ending: typeof claimed, which: string) => {
    if (!ending.length) return;
    const proposals = ending.filter((t) => t.proposal).length;
    lines.push(`${counted(ending.length, "live claim")}${which} ${does(ending.length, "end")}.`);
    if (proposals) lines.push(`${counted(proposals, "completion proposal")} on ${ending.length === 1 ? "it" : "them"} can’t be confirmed any more.`);
  };
  if (next === "off") {
    const offers = tasks.reduce((n, t) => n + (t.offers?.length ?? 0), 0);
    const ends = runEnds(run);
    if (ends) lines.push(ends);
    lines.push(...placementEnds(settings?.organize, mode));
    claims(claimed, "");
    const unsure = madeBeforeEdit(tasks);
    const elsewhere = madeBeforeEdit(board.tasks.filter((t) => t.project !== project));
    const sure = requests - unsure;
    if (sure) lines.push(`${counted(sure, "claim request")} waiting for you ${does(sure, "close")}.`);
    if (unsure) lines.push(ifMadeHere(unsure, "in"));
    if (elsewhere) lines.push(ifMadeHere(elsewhere, "outside"));
    if (offers) lines.push(`${counted(offers, "open offer")} ${does(offers, "end")}.`);
    if (live) {
      lines.push(`${counted(live, "role")} ${does(live, "end")}, with any review under way.`);
      lines.push("Turning agents on again doesn’t bring roles back.");
    }
    return lines.length ? lines : ["No claim, request, offer or role is open here now, so nothing ends."];
  }
  if (mode === "allow") {
    const own = claimed.filter((t) => t.claim?.basis === "allow-corroborated");
    const approved = claimed.length - own.length;
    claims(own, " that took effect without your approval");
    if (approved) lines.push(`${counted(approved, "claim")} you approved ${does(approved, "continue")}.`);
    if (!claimed.length) lines.push("No claim is live here now, so nothing ends.");
  } else lines.push("Nothing under way ends.");
  if (requests) lines.push(`${counted(requests, "claim request")} already waiting still ${does(requests, "wait")} for you.`);
  if (mode === "off" && roles.length && !live) lines.push("Roles that ended here don’t come back. Give them again where you want them.");
  return lines;
}

/** What returning offers to the owner alone would end, or null when a designated session can't offer here anyway. */
export function offersEffect(board: Board, project: string): string | null {
  const settings = board.projects.find((p) => p.project === project);
  if (settings?.offers !== "designated" || settings.mode === "off") return null;
  const open = board.tasks.filter((t) => t.project === project).flatMap((t) => (t.offers ?? []).filter((o) => typeof o.from === "object")).length;
  const ending = open ? `the ${counted(open, "open offer")} such a session made.` : "the offers such a session has open. It has none now.";
  return "Returning offers to you alone ends " + ending;
}

/** Each choice of the Team setting (docs/team.md), and what it means. */
export const TEAM_SETTING: Record<TeamMode, { label: string; says: string }> = {
  off: { label: "Off", says: "No team runs here. Everything works as it does without Team." },
  ask: { label: "Ask", says: "This project has a Team page. A leader proposes a plan there, and nothing in it is created before you approve it." },
  auto: { label: "Auto", says: "Set by another version. This page can only change it to Off or Ask." },
};
/** What the owner can set it to: the engine refuses the third word until plans can start without an approval. */
export const TEAM_CHOICES = ["off", "ask"] as const;

/** What changing the Team setting to `next` does, one line each. The engine decides it. */
export function teamEffects(next: TeamMode, mode: AgentWriteMode, run: OpenRun = "unread", organize?: OrganizeMode): string[] {
  if (next === "off")
    return [
      runEnds(run) ?? "No team run is open here, so none ends.",
      "The Team page is no longer shown for this project. What it recorded is kept.",
      ...placementEnds(organize, mode),
    ];
  return [
    "Team opens for this project: you choose a leader there, and start a run when you want one.",
    "It starts nothing by itself, and gives no session a role.",
    ...(mode === "off" ? ["Agent claims are Off here. A run also needs them on Ask or Allow."] : []),
    ...(mode === "ask" ? [CLAIMS_IN_A_RUN] : []),
  ];
}
