// Where the Team page gets its data and sends the owner's changes: the one module between the page and the engine.
//
// - A normal page reads and changes only the engine's own owner routes: working-state/runs, /plans, /wakes and
//   /designations (docs/team.md), and for a task's proposal and claim the board's own. Nothing here makes anything up.
// - An engine without the Team routes answers 404: the page then says Team isn't in this build.
// - With `?team-sample=<state>` in the address, the page shows made-up data instead (web/src/team-sample.ts, loaded
//   only then), reads nothing and sends nothing. That switch is for screenshots of states no engine answers yet.
import { BOARD_COLUMNS, TASK_STATUSES, TEAM_UPDATES_SHOWN } from "../../src/api-types.ts";
import { api, ApiReadError, ApiWriteError, messaging } from "./api.ts";
import { confirmationNeed, NOT_SHOWN } from "./confirmation.ts";
import { organizationSaid } from "./session-places.ts";
import { projectLeaders, rolesHeld, runColumn, runsFor } from "./team-compose.ts";
import { threadIndex } from "./team-thread.ts";
import { organizes } from "./team-organized.ts";
import type { LeaderTalk, ListedSession, TeamAction, TeamAnswers, TeamPageData } from "./team-contract.ts";
import { claimsStepRefused } from "./team-setup.ts";
import { bounded } from "./watchQuery.ts";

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

/**
 * How long a part the page can do without is waited for. Well under what the whole read is given (READ_PATIENCE in
 * TeamPage.tsx), also for the three that come one after another, so one that hangs never takes the page with it.
 */
export const OPTIONAL_PATIENCE = 8_000;

/** A part the page can do without: null when it can't be read or takes too long, except when the page itself went away. */
const optional = <T>(read: (signal: AbortSignal) => Promise<T>, signal?: AbortSignal): Promise<T | null> =>
  bounded(read, signal, OPTIONAL_PATIENCE).catch((error) => {
    if (signal?.aborted) throw error;
    return null;
  });

/** A part an engine may not have yet: null when it answers 404. Any other failure is a failure of the page's read. */
const built = <T>(read: Promise<T>): Promise<T | null> =>
  read.catch((error) => {
    if (error instanceof ApiReadError && error.status === 404) return null;
    throw error;
  });

/** The most items read of one leader's conversation: more than a pane shows, since it may have led some time ago. */
const TALK_ITEMS = 1000;
async function talkOf(session: string, signal?: AbortSignal): Promise<LeaderTalk | null> {
  const { items, unreadable } = await api.transcript(session, TALK_ITEMS, signal);
  return unreadable ? null : { items, cut: items.length >= TALK_ITEMS };
}

/** Whether Pause all is on, for the whole app. An engine without Team has none. Rejects when the engine doesn't answer. */
export async function pausedEverywhere(signal?: AbortSignal): Promise<boolean> {
  try {
    const { paused } = await api.teamPause(signal);
    if (typeof paused !== "boolean") throw new Error("Couldn't read whether everything is paused.");
    return paused;
  } catch (error) {
    if (error instanceof ApiReadError && error.status === 404) return false;
    throw error;
  }
}

/** What one read asks for beside the project. */
export interface TeamAsks {
  scope?: string | null;
  /** How many of the run's updates, the newest first. */
  updates?: number;
  /** The sessions the workbench's own list has. */
  listed?: readonly string[];
  /** At the last read, sessions were organized here, or something that organization placed still stood. */
  organized?: boolean;
  /** The sessions whose own conversation the owner looks at: the one picked, or one agent's in the group picked. */
  own?: readonly string[];
}

/** The most sessions whose own conversation one read takes for a picked group: the first ones, in the order they are listed. */
export const OWN_TALKS_READ = 8;

/** The most conversations one read takes of sessions that led a run before the one shown, the newest run's first. */
export const EARLIER_TALKS_READ = 6;

/** One session looked up by its key, or null: the workbench's list holds only the newest, and a run's can be older. */
async function lookedUp(key: string, signal?: AbortSignal): Promise<ListedSession | null> {
  const s = await optional((own) => api.session(key, own), signal);
  return s && { key: s.key, agent: s.agent, title: s.title, state: s.state, working: s.state === "running" };
}

export async function loadTeam(project: string, signal?: AbortSignal, search?: string, asks: TeamAsks = {}): Promise<TeamLoad> {
  const sample = sampleState(search);
  if (sample !== null) {
    const { isSampleState, teamSample } = await import("./team-sample.ts");
    const state = isSampleState(sample) ? sample : "run";
    return { state: "sample", data: teamSample(state), sample: state };
  }
  try {
    const places = api.organization(project, signal);
    // It is waited for once the board has said whether the page can do without it.
    places.catch(() => {});
    // The board is read here, with the runs, and not taken from whoever shows the page: who leads outside a run and
    // every role is on it, and the page sends to that leader. One read asks for both, so both began after whatever
    // the page changed before it, and a failure of either is a failure of the read (Currency in team-room.ts).
    // Who can be written to is asked by the same read: a stamp is never older than the leader and the roles beside it.
    // An engine without the route answers 404, and then only a leader is written to. Any other failure fails the read.
    const [runs, streams, candidates, policy, board, recipients] = await Promise.all([
      api.teamRuns(project, signal),
      api.teamWorkstreams(project, signal),
      optional((own) => api.designationCandidates(project, own), signal),
      optional((own) => messaging.get<{ policy: { enabled: boolean } }>("policy", own), signal),
      api.workspace(signal),
      built(api.teamRecipients(project, signal)),
    ]);
    // Fail this read, keeping any previous page stale, before an unsupported
    // status can become a Ready task or reach a label the page doesn't have.
    // Earlier engines provide only the board for a run's tasks.
    const members = new Set<string>();
    for (const run of runs.runs) {
      for (const task of run.tasks) members.add(task.task);
      for (const work of run.work ?? []) runColumn(work);
    }
    if (board.tasks.some((t) => members.has(t.id) && (!TASK_STATUSES.includes(t.status) || !BOARD_COLUMNS.includes(t.column)))) return { state: "failed" };
    // Where sessions are organized, an answer that fails is a failed read: sessions and questions that are there mustn't
    // look gone. Elsewhere the page can do without it.
    const organizing = asks.organized || (board.projects.find((p) => p.project === project)?.organize ?? "off") !== "off";
    const organization = await (organizing ? built(places) : optional(() => places, signal));
    // The one that hasn't ended, or the newest: the page shows how the last run went until another starts.
    const scoped = runs.execution?.mode === "workstreams";
    const scope = scoped ? (asks.scope ?? null) : null;
    const history = runsFor(runs, scope);
    const run = history.find((r) => r.state !== "ended") ?? history[0];
    // Whose own conversation is read: whoever led the run, and whoever led the whole project by the board's record,
    // since the team's conversation goes on between runs.
    const first = new Set([
      ...(run?.leaders ?? []).flatMap((l) => l.session ?? []),
      ...(scoped && !scope ? [] : projectLeaders(board, project, scope).map((l) => l.session)),
    ]);
    const earlier = [...new Set(history.filter((r) => r !== run).flatMap((r) => (r.leaders ?? []).flatMap((l) => l.session ?? [])))];
    const led = [...first, ...earlier.filter((s) => !first.has(s)).slice(0, EARLIER_TALKS_READ)];
    const { listed } = asks;
    // Sessions with a part in the project that the workbench's list may not have: the run's, and whoever holds a role.
    const missed = listed ? [...new Set([...(run?.sessions?.now ?? []), ...(run?.sessions?.earlier ?? []), ...rolesHeld(board, project)])] : [];
    // The sessions the owner picked to look at: each one's own conversation, where the read above doesn't have it.
    const picked = [...new Set(asks.own ?? [])].filter((s) => !led.includes(s)).slice(0, OWN_TALKS_READ);
    const [plans, wakes, all, updates, unlisted, talks, projectUpdates, own, coordinated] = await Promise.all([
      run ? api.teamPlans(run.id, signal) : null,
      built(api.teamWakes(run ? { run: run.id } : { project }, signal)),
      // An uncertain one of any run before it is the owner's to dismiss, also while no run is open.
      run ? built(api.teamWakes({ project }, signal)) : null,
      run ? built(api.teamUpdates(run.id, asks.updates ?? TEAM_UPDATES_SHOWN, signal)) : null,
      Promise.all(missed.filter((key) => !listed?.includes(key)).map((key) => lookedUp(key, signal))),
      Promise.all(led.map(async (session) => [session, await optional((own) => talkOf(session, own), signal)] as const)),
      organizes(organization) ? built(api.projectUpdates(project, asks.updates ?? TEAM_UPDATES_SHOWN, signal)) : null,
      Promise.all(picked.map(async (session) => [session, await optional((own) => talkOf(session, own), signal)] as const)),
      // Who coordinates and what it may decide, where there are workstreams to coordinate. An engine without it, or a
      // read of it that failed, leaves the page without a coordinator: nothing is addressed to one it can't name. The
      // two are told apart, because what it asked the owner for may be waiting behind the read that failed.
      scoped ? optional(async (own) => ({ view: await built(api.teamCoordination(project, own)) }), signal) : { view: null },
    ]);
    return {
      state: "ready",
      answers: {
        board,
        runs,
        ...(scoped && { scope }),
        plans,
        wakes,
        projectWakes: all?.wakes ?? [],
        messaging: policy?.policy.enabled ?? null,
        workstreams: streams.workstreams,
        threads: await threadIndex(streams.workstreams),
        candidates: candidates?.candidates ?? null,
        updates,
        unlisted: unlisted.filter((s) => s !== null),
        talks: Object.fromEntries(talks),
        // A picked session that led is read above, and is the same conversation.
        own: Object.fromEntries([...talks.filter(([session]) => asks.own?.includes(session)), ...own]),
        recipients: recipients?.recipients ?? null,
        organization,
        projectUpdates,
        coordination: coordinated?.view ?? null,
        ...(!coordinated && { coordinationUnread: true as const }),
      },
    };
  } catch (error) {
    if (signal?.aborted) throw error;
    return error instanceof ApiReadError && error.status === 404 ? { state: "unbuilt" } : { state: "failed" };
  }
}

/** `note`: the change was made, and this is what was left out of it or came with it. */
export type TeamResult = { ok: true; note?: string } | { ok: false; message: string; unknown?: true };

/** Why a decision on a proposal wasn't applied, where it isn't something the confirmation still needs. */
const NOT_APPLIED: Record<string, string> = {
  ...Object.fromEntries(
    ["confirmed", "declined", "superseded", "stale", "ended"].map((s) => [
      `proposal-${s}`,
      "This proposal was settled already. The page shows what is true now.",
    ]),
  ),
  "task-changed": "The task was changed since this was proposed.",
  "dependency-not-done": "A task it comes after isn't done.",
  "evidence-full": "The task holds as much evidence as it can.",
  "scope-unavailable": "Its workstream couldn't be read just now.",
  ...NOT_SHOWN,
};

// Each of these owner routes returns a positive acknowledgement. A successful
// HTTP status alone (including a lost body) says nothing about the outcome.
function acknowledged<T extends { ok: true }>(receipt: T): T {
  if (receipt?.ok !== true) throw new Error("Missing acknowledgement");
  return receipt;
}

async function send(a: TeamAction): Promise<TeamResult> {
  if (a.to === "runs") acknowledged(await api.changeTeamRun(a.change));
  else if (a.to === "coordination") {
    if (a.change.action === "remove") {
      // This route answers what became of the role, and refuses nothing.
      const { state } = acknowledged(await api.removeDesignation(a.change.designation)).result;
      if (state !== "ended") return { ok: false, message: "That coordinator's role was replaced already. The page shows who coordinates now." };
    } else acknowledged(await api.changeTeamCoordination(a.change));
  } else if (a.to === "plans") acknowledged(await api.changeTeamPlan(a.change));
  else if (a.to === "wakes") acknowledged(await api.changeTeamWake(a.change));
  else if (a.to === "claim") acknowledged(await api.revokeClaim(a.claim));
  else if (a.to === "proposal") {
    // This route answers what became of the proposal, and refuses nothing: one it didn't apply says why.
    const { state, reason } = acknowledged(await api.decideProposal(a.proposal, a.decision, a.decision === "confirm" ? a.shown : undefined)).result;
    if (typeof state !== "string" || !state) throw new Error("Missing proposal outcome");
    const [wanted, not] = a.decision === "confirm" ? ["confirmed", "Not confirmed"] : ["declined", "Not declined"];
    if (state !== wanted) return { ok: false, message: `${not}. ${NOT_APPLIED[reason ?? ""] ?? `It needs ${confirmationNeed(reason ?? "")}.`}` };
  } else if (a.to === "preview-leader") return { ok: false, message: "Review the workstream change before confirming." };
  else if (a.to === "apply-leader") acknowledged(await api.applyScope(a.token));
  else if (a.to === "scope") {
    // Read first, as in the workstream's details. The page asks for changes that end nothing else: one that would isn't made.
    const preview = await api.previewScope(a.request);
    const would = preview?.result;
    if (preview?.ok !== true || typeof would?.blocked !== "boolean" || !Array.isArray(would.affected) || typeof would.token !== "string" || !would.token)
      return { ok: false, message: "The workstream preview couldn't be read. Nothing changed." };
    if (would.blocked) return { ok: false, message: "Not done: something on this task is still open. End its offer or its claim first." };
    if (would.affected.length)
      return { ok: false, message: "Not done: it would also end the role another session has there. Do it in the workstream's details, which show each." };
    acknowledged(await api.applyScope(would.token));
  } else if (a.to === "organize") acknowledged(await api.setProjectOrganize(a.project, a.organize));
  else if (a.to === "claims") {
    // Read first, as the project's setup does before it saves (saveIfStill). The owner confirmed "Off to Ask": where
    // claims aren't Off any more, or Team was turned off, nothing is written and the room says what is saved now.
    // Where it can't be read, nothing is written either, and that is said: the outcome isn't unknown.
    const board = await api.workspace().catch(() => null);
    if (!board) return { ok: false, message: "Not changed: what is saved for this project couldn't be read just now." };
    const why = claimsStepRefused(board, a.project);
    if (why) return { ok: false, message: why };
    acknowledged(await api.setProjectMode(a.project, a.mode, { expectedMode: "off", expectedTeam: board.projects.find((p) => p.project === a.project)?.team }));
  } else if (a.to === "organization") {
    // What couldn't be done any more is left out, and the engine says which and why.
    const { result } = acknowledged(await api.organize(a.request));
    if (!Number.isSafeInteger(result.done) || result.done < 0) throw new Error("Missing organization outcome");
    const said = organizationSaid(result);
    if (said) return result.done ? { ok: true, note: said } : { ok: false, message: said };
  } else acknowledged(await api.designate(a.project, a.session, a.role, a.run ?? undefined, a.vacant));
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
    return { ok: false, unknown: true, message: "This change may or may not have happened. Check the updated state before trying again." };
  }
}
