// Where the Team page gets its data and sends the owner's changes: the one module between the page and the engine.
//
// - A normal page reads `GET /api/v1/team/projects?project=…` and posts to `/api/v1/team/…` (web/src/api.ts).
// - An engine without those routes answers 404: the page then says Team isn't in this build, and a control whose
//   route answered 404 is shown disabled with that reason.
// - With `?team-sample=<state>` in the address, the page shows made-up data instead (web/src/team-sample.ts, loaded
//   only then) and sends nothing. That switch is for development and screenshots.
import { api, ApiReadError, ApiWriteError } from "./api.ts";
import type { TeamAction, TeamPageData } from "./team-contract.ts";

export type TeamLoad =
  | { state: "ready"; data: TeamPageData; sample: string | null }
  /** The engine has no Team routes. */
  | { state: "unbuilt" }
  | { state: "failed" };

export const UNBUILT = "This engine doesn't have this part of Team yet.";
export const SAMPLE_ONLY = "This is sample data. Nothing was changed.";

/** The sample state the address asks for, or null: the only thing that ever turns sample data on. */
export function sampleState(search: string = globalThis.location?.search ?? ""): string | null {
  return new URLSearchParams(search).get("team-sample");
}

export async function loadTeam(project: string, signal?: AbortSignal, search?: string): Promise<TeamLoad> {
  const sample = sampleState(search);
  if (sample !== null) {
    const { isSampleState, teamSample } = await import("./team-sample.ts");
    return { state: "ready", data: { ...teamSample(isSampleState(sample) ? sample : "run"), project }, sample: isSampleState(sample) ? sample : "run" };
  }
  try {
    return { state: "ready", data: await api.teamPage(project, signal), sample: null };
  } catch (error) {
    if (signal?.aborted) throw error;
    return error instanceof ApiReadError && error.status === 404 ? { state: "unbuilt" } : { state: "failed" };
  }
}

/** The route each action posts to, for remembering which ones this engine doesn't have. */
const routeOf = (a: TeamAction): string => (a.action === "start-run" || a.action === "turn-limit" ? "run" : a.action === "task-revision" ? "task" : a.action);
const unbuilt = new Set<string>();

/** Why a control can't be used now, or null: its route answered 404 earlier in this visit. */
export const unavailable = (action: TeamAction["action"]): string | null => (unbuilt.has(routeOf({ action } as TeamAction)) ? UNBUILT : null);

export type TeamResult = { ok: true } | { ok: false; message: string; unbuilt?: true };

function send(a: TeamAction): Promise<unknown> {
  switch (a.action) {
    case "pause-all":
      return api.teamPauseAll(a.paused);
    case "start-run":
      return api.teamStartRun(a.project, a.goal, a.turnLimit, a.leader);
    case "run":
      return api.teamChangeRun(a.run, a.change);
    case "turn-limit":
      return api.teamTurnLimit(a.run, a.turnLimit);
    case "choose-leader":
      return api.teamLeader(a.project, a.session);
    case "plan":
      return api.teamDecidePlan(a.plan, a.revision, a.decision);
    case "task-revision":
      return api.teamApproveTaskRevision(a.task, a.revision);
    case "wake":
      return api.teamDismissWake(a.wake);
  }
}

/**
 * Sends one change. A refusal comes back in the engine's words. Any other failure leaves the outcome unknown, and
 * says so: the page reads its data again either way.
 */
export async function act(action: TeamAction, search?: string): Promise<TeamResult> {
  if (sampleState(search) !== null) return { ok: false, message: SAMPLE_ONLY };
  try {
    await send(action);
    return { ok: true };
  } catch (error) {
    if (error instanceof ApiWriteError && error.status === 404) {
      unbuilt.add(routeOf(action));
      return { ok: false, message: UNBUILT, unbuilt: true };
    }
    if (error instanceof ApiWriteError) return { ok: false, message: error.message };
    return { ok: false, message: "Agent Connector didn't answer, so this may or may not have happened. The page shows what is true now." };
  }
}
