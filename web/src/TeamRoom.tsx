// The Team destination of the app's navigation: the room of one project that has Team on, the setup of one that has
// it off, and the choice among them. It is hosted by the workbench, which already holds what the room joins with the
// engine's Team answers (the sessions, the grouping, the open requests). The board is the one thing the room reads for
// itself, with its runs: who leads is on it, and the room sends to that leader (web/src/team-source.ts). The project
// chosen is remembered by this browser with the rest of the room (web/src/team-room.ts), which is read only where a
// project has Team on: with Team off everywhere the setup is drawn from the workbench's own board and nothing else.
import { type ComponentProps, useRef, useState } from "react";
import type { Board } from "../../src/api-types.ts";
import { TeamPage } from "./TeamPage.tsx";
import { TeamSetup } from "./TeamSetup.tsx";
import { sampleState } from "./team-source.ts";
import { changeRoom, readRoom } from "./team-room.ts";
import { chosenAfterEnabling, type TeamProject, teamProject } from "./team-setup.ts";
import "./team.css";

const browser = (): Storage | undefined => {
  try {
    return globalThis.localStorage;
  } catch {
    return undefined;
  }
};

/** Remembers the project the room opens on next: that alone, in what the browser holds now of every window's room. */
export function rememberTeamProject(project: string): void {
  changeRoom(browser(), (stored) => ({ ...stored, project }));
}

type Page = ComponentProps<typeof TeamPage>;

export function TeamRoom({
  projects,
  current = null,
  board,
  createWorkstream,
  ...page
}: Omit<Page, "project" | "projects" | "onProject" | "createWorkstream"> & {
  /** Every project Team can be opened or set up in, each with whether its Team setting is on. */
  projects: ReadonlyArray<TeamProject>;
  /** The project the task workspace is on, which Team opens on where no project has a room. */
  current?: string | null;
  /** The workbench's board: what the setup of a project with Team off shows as saved. */
  board: Board;
  /** Creates a workstream in a project, or nothing where the grouping can't be changed now. */
  createWorkstream?: (project: string, name: string) => Promise<void>;
}) {
  // What the browser kept of the room is read once there is a project with Team on, and not before: with Team off
  // everywhere nothing of Team is read, also when the address asks for the room.
  const [chosen, choose] = useState<string | null>(null);
  const kept = useRef<{ project: string | null }>(null);
  if (projects.some((p) => p.on) && !kept.current) kept.current = { project: readRoom(browser()).project };
  const id = teamProject(projects, { chosen, kept: kept.current?.project ?? null, current });
  const project = projects.find((p) => p.id === id);
  // The choice is the owner's for this visit, whatever the project's setting. Only a room is remembered for the next.
  const onProject = (next: string) => {
    if (projects.find((p) => p.id === next)?.on) rememberTeamProject(next);
    choose(next);
  };
  // A project with Team off is never a room: its setup is drawn in the room's place, and nothing of another project's
  // conversation, leader or composer is, because that project's page is gone with the choice.
  if (!project?.on)
    return (
      <TeamSetup
        project={project}
        projects={projects}
        onProject={onProject}
        // Team was saved on: the room that opens once the board says so is this project's, and is the one remembered.
        // An owner who chose another project while the save was under way stays where they went.
        onEnabled={(enabled) => {
          rememberTeamProject(enabled);
          choose((now) => chosenAfterEnabling(now, enabled));
        }}
        board={board}
        changes={page.changes}
        addProject={page.openMessaging}
        arrived={chosen !== null}
      />
    );
  return (
    <TeamPage
      // A sample is the same made-up project whichever one is chosen.
      key={sampleState() === null ? project.id : "sample"}
      {...page}
      project={project}
      projects={projects}
      onProject={onProject}
      createWorkstream={createWorkstream && ((name) => createWorkstream(project.id, name))}
    />
  );
}
