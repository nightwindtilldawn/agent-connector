// Setting Team up from the Team destination itself (docs/team.md, "Setting Team up"): which projects it lists, which
// one it opens on, and a save that is made only while what is saved is still what the owner was shown. Nothing here
// changes a setting by itself: the screen that uses it (web/src/TeamSetup.tsx) saves on the owner's confirmation only.
import type { AgentWriteMode, Board, ProjectWorkSettings, TeamMode } from "../../src/api-types.ts";
import { MODES } from "./project-settings.ts";
import { teamShown } from "./team-view.ts";

/** A project the Team destination lists: `on` where its Team setting is, and its room opens. */
export type TeamProject = { id: string; name: string; on: boolean };

/**
 * The projects Team can be opened or set up in: each project the workbench lists, but not the tasks that have none.
 * A project with Team off is listed too, so that it can be found and set up; only one with Team on has a room.
 */
export function teamProjects(projects: ReadonlyArray<{ id: string; name: string }>, board: Pick<Board, "projects">): TeamProject[] {
  return projects.filter((p) => p.id).map((p) => ({ id: p.id, name: p.name, on: teamShown(board.projects.find((b) => b.project === p.id)) }));
}

/**
 * The project the Team destination opens on. The one the owner chose in this visit, always. Else the task workspace's
 * current project, whatever its setting: its room, or its setup where Team is off (the owner's decision of 25 Dec
 * 2026). Where the workspace has none, a room: the one they were in last, else the first. Else the first project's
 * setup. Null without a project.
 */
export function teamProject(projects: ReadonlyArray<TeamProject>, at: { chosen: string | null; kept: string | null; current: string | null }): string | null {
  const listed = (id: string | null, on: boolean) => projects.find((p) => p.id === id && (!on || p.on))?.id;
  return listed(at.chosen, false) ?? listed(at.current, false) ?? listed(at.kept, true) ?? projects.find((p) => p.on)?.id ?? projects[0]?.id ?? null;
}

/**
 * Whether the running engine keeps the Team setting: true, false, or null where the board can't say. A project whose
 * settings were saved says so itself. The board lists no other project (each is Off by default, with no row), so with
 * none saved it can't say, and `engine` does: whether the engine answered a Team route of its own (true), has no such
 * route (false), or wasn't heard from yet (null).
 */
export function teamKept(board: Pick<Board, "projects">, engine: boolean | null): boolean | null {
  const saved: ReadonlyArray<Partial<ProjectWorkSettings>> = board.projects;
  if (saved.some((p) => typeof p.team === "string")) return true;
  return saved.length ? false : engine;
}

/** What is saved for a project of the two settings a team run needs: `team` is undefined where the engine keeps none. */
export type SetupState = { mode: AgentWriteMode; team: TeamMode | undefined };

/**
 * A project the board has no settings for is Off in both, by the engine's own defaults (src/working-claims.ts,
 * settings): it was never set up, which is the case the setup is for. Only an engine that keeps no Team setting
 * (`kept` false) leaves `team` undefined.
 */
export function setupState(board: Pick<Board, "projects">, project: string, kept: boolean | null): SetupState {
  const settings: Partial<ProjectWorkSettings> | undefined = board.projects.find((p) => p.project === project);
  if (!settings) return { mode: "off", team: kept ? "off" : undefined };
  return { mode: settings.mode ?? "off", team: typeof settings.team === "string" ? settings.team : undefined };
}

/** Why a team run needs agent claims, said where they are Off. */
export const CLAIMS_NEEDED =
  "A team run gives each task to a session, and the session takes it by claiming it. Agent claims are Off for this project, so no leader can be chosen and no run can start. Ask keeps every claim outside a run waiting for your approval.";

/** The same, in the room of a project that has Team on and agent claims Off. */
export const CLAIMS_OFF_IN_ROOM =
  "A team run gives each task to a session, and the session takes it by claiming it. Until agent claims are on Ask or Allow, no leader can be chosen here and no run can start.";

/**
 * Why the room's step that sets agent claims from Off to Ask can't be made by what is saved now, or null where it
 * can: the room's counterpart of `saveIfStill`. The owner confirmed "Off to Ask" and "Nothing under way ends" for a
 * project with Team on. Where another window set claims to Ask or Allow since, writing Ask would turn that back, and
 * from Allow it would end the claims made under it; where Team was turned off, the step is no longer the room's.
 */
export function claimsStepRefused(board: Pick<Board, "projects">, project: string): string | null {
  const settings = board.projects.find((p) => p.project === project);
  const mode = settings?.mode ?? "off";
  if (mode !== "off")
    return `Not changed: agent claims are ${MODES[mode].label} for this project now. They were set elsewhere while this was open, and that is left as it is.`;
  if (!teamShown(settings)) return "Not changed: Team was turned off for this project elsewhere while this was open. Agent claims are still Off.";
  return null;
}

export type Saved = { saved: true } | { saved: false; now: SetupState };

/**
 * Saves one setting if what is saved now is still what the owner was shown when they confirmed. The board is read
 * again first: a page that fell behind another window must not turn back what was chosen there (claims set to Allow
 * since, say, would become Ask). Where it differs, nothing is written and what is saved now is returned.
 */
export async function saveIfStill(
  read: () => Promise<Pick<Board, "projects">>,
  project: string,
  shown: Partial<SetupState>,
  write: () => Promise<unknown>,
  engine: boolean | null,
): Promise<Saved> {
  // The same defaults as what was shown: a project that still has no settings is still Off in both.
  const board = await read();
  const now = setupState(board, project, teamKept(board, engine));
  if (("mode" in shown && now.mode !== shown.mode) || ("team" in shown && now.team !== shown.team)) return { saved: false, now };
  await write();
  return { saved: true };
}

/**
 * The owner's choice of project once Team was saved on for `enabled`: that project, unless they chose another one
 * while the save was under way. A save never takes them back from where they went.
 */
export const chosenAfterEnabling = (chosen: string | null, enabled: string): string => (chosen === null || chosen === enabled ? enabled : chosen);
