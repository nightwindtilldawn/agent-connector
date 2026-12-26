// Setting Team up from the Team destination itself (docs/team.md, "Setting Team up"): which projects it lists, which
// one it opens on, and a save that is made only while what is saved is still what the owner was shown. Nothing here
// changes a setting by itself: the screen that uses it (web/src/TeamSetup.tsx) saves on the owner's confirmation only.
import type { AgentWriteMode, Board, ProjectWorkSettings, TeamMode } from "../../src/api-types.ts";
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
 * The project the Team destination opens on. The one the owner chose in this visit, always. Else a room, where there
 * is one: the room they were in last, the current project's, the first. With Team on nowhere, the current project's
 * setup, else the first project's. Null without a project.
 */
export function teamProject(projects: ReadonlyArray<TeamProject>, at: { chosen: string | null; kept: string | null; current: string | null }): string | null {
  const listed = (id: string | null, on: boolean) => projects.find((p) => p.id === id && (!on || p.on))?.id;
  return (
    listed(at.chosen, false) ??
    listed(at.kept, true) ??
    listed(at.current, true) ??
    projects.find((p) => p.on)?.id ??
    listed(at.current, false) ??
    projects[0]?.id ??
    null
  );
}

/** What is saved for a project of the two settings a team run needs: `team` is undefined where the engine keeps none. */
export type SetupState = { mode: AgentWriteMode; team: TeamMode | undefined };

export function setupState(board: Pick<Board, "projects">, project: string): SetupState {
  const settings: Partial<ProjectWorkSettings> | undefined = board.projects.find((p) => p.project === project);
  return { mode: settings?.mode ?? "off", team: typeof settings?.team === "string" ? settings.team : undefined };
}

/** Why a team run needs agent claims, said where they are Off. */
export const CLAIMS_NEEDED =
  "A team run gives each task to a session, and the session takes it by claiming it. Agent claims are Off for this project, so no leader can be chosen and no run can start. Ask keeps every claim outside a run waiting for your approval.";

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
): Promise<Saved> {
  const now = setupState(await read(), project);
  if (("mode" in shown && now.mode !== shown.mode) || ("team" in shown && now.team !== shown.team)) return { saved: false, now };
  await write();
  return { saved: true };
}

/**
 * The owner's choice of project once Team was saved on for `enabled`: that project, unless they chose another one
 * while the save was under way. A save never takes them back from where they went.
 */
export const chosenAfterEnabling = (chosen: string | null, enabled: string): string => (chosen === null || chosen === enabled ? enabled : chosen);
