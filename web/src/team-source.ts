// Where the Team page gets its data and sends the owner's changes: the one module between the page and the engine.
//
// - A normal page reads and changes only the engine's own owner routes: working-state/runs, working-state/plans and
//   working-state/designations (docs/team.md). Nothing here makes anything up.
// - An engine without the Team routes answers 404: the page then says Team isn't in this build.
// - With `?team-sample=<state>` in the address, the page shows made-up data instead (web/src/team-sample.ts, loaded
//   only then), reads nothing and sends nothing. That switch is for screenshots of states no engine answers yet.
import { api, ApiReadError, ApiWriteError } from "./api.ts";
import type { LeaderTalk, TeamAction, TeamAnswers, TeamPageData } from "./team-contract.ts";

export type TeamLoad =
  /** `stale`: a later read failed, so this is what the engine last answered. */
  | { state: "ready"; answers: TeamAnswers; stale?: true }
  /** Made-up data, and the sample state it shows. */
  | { state: "sample"; data: TeamPageData; sample: string }
  /** The engine has no Team routes. */
  | { state: "unbuilt" }
  | { state: "failed" };

export const SAMPLE_ONLY = "This is sample data. Nothing was changed.";

/** The sample state the address asks for, or null: the only thing that ever turns sample data on. */
export function sampleState(search: string = globalThis.location?.search ?? ""): string | null {
  return new URLSearchParams(search).get("team-sample");
}

/** A part the page can do without: null when it can't be read, except when the page itself went away. */
const optional = <T>(read: Promise<T>, signal?: AbortSignal): Promise<T | null> =>
  read.catch((error) => {
    if (signal?.aborted) throw error;
    return null;
  });

/** The most items read of one leader's conversation: more than a pane shows, since it may have led some time ago. */
const TALK_ITEMS = 1000;
async function talkOf(session: string, signal?: AbortSignal): Promise<LeaderTalk> {
  const items = await api.transcript(session, TALK_ITEMS, signal);
  return { items, cut: items.length >= TALK_ITEMS };
}

/** Whether Pause all is on, for the whole app. An engine without Team has none. Rejects when the engine doesn't answer. */
export async function pausedEverywhere(signal?: AbortSignal): Promise<boolean> {
  try {
    return (await api.teamPause(signal)).paused;
  } catch (error) {
    if (error instanceof ApiReadError && error.status === 404) return false;
    throw error;
  }
}

export async function loadTeam(project: string, signal?: AbortSignal, search?: string): Promise<TeamLoad> {
  const sample = sampleState(search);
  if (sample !== null) {
    const { isSampleState, teamSample } = await import("./team-sample.ts");
    const state = isSampleState(sample) ? sample : "run";
    return { state: "sample", data: teamSample(state), sample: state };
  }
  try {
    const [runs, streams, candidates] = await Promise.all([
      api.teamRuns(project, signal),
      api.teamWorkstreams(project, signal),
      optional(api.designationCandidates(project, signal), signal),
    ]);
    // The one that hasn't ended, or the newest: the page shows how the last run went until another starts.
    const run = runs.runs.find((r) => r.state !== "ended") ?? runs.runs[0];
    const led = [...new Set((run?.leaders ?? []).flatMap((l) => l.session ?? []))];
    const [plans, talks] = await Promise.all([
      run ? api.teamPlans(run.id, signal) : null,
      Promise.all(led.map(async (session) => [session, await optional(talkOf(session, signal), signal)] as const)),
    ]);
    return {
      state: "ready",
      answers: { runs, plans, workstreams: streams.workstreams, candidates: candidates?.candidates ?? null, talks: Object.fromEntries(talks) },
    };
  } catch (error) {
    if (signal?.aborted) throw error;
    return error instanceof ApiReadError && error.status === 404 ? { state: "unbuilt" } : { state: "failed" };
  }
}

export type TeamResult = { ok: true } | { ok: false; message: string };

async function send(a: TeamAction): Promise<TeamResult> {
  if (a.to === "runs") await api.changeTeamRun(a.change);
  else if (a.to === "plans") await api.changeTeamPlan(a.change);
  else await api.designate(a.project, a.session, a.role, a.run ?? undefined);
  return { ok: true };
}

/**
 * Sends one change. A refusal comes back in the engine's words. Any other failure leaves the outcome unknown, and
 * says so: the page reads its data again either way.
 */
export async function act(action: TeamAction, search?: string): Promise<TeamResult> {
  if (sampleState(search) !== null) return { ok: false, message: SAMPLE_ONLY };
  try {
    return await send(action);
  } catch (error) {
    if (error instanceof ApiWriteError && error.status === 404)
      return { ok: false, message: "This engine doesn't have this part of Team yet. Nothing changed." };
    if (error instanceof ApiWriteError) return { ok: false, message: error.message };
    return { ok: false, message: "Agent Connector didn't answer, so this may or may not have happened. The page shows what is true now." };
  }
}
