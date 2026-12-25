// The Team destination of the app's navigation: the room of one project that has Team on, and the choice among
// them. It is hosted by the workbench, which already holds everything the room joins with the engine's Team answers
// (the board, the sessions, the grouping, the open requests), so nothing is loaded a second time. The project chosen
// is remembered by this browser with the rest of the room (web/src/team-room.ts).
import { type ComponentProps, useState } from "react";
import { TeamPage } from "./TeamPage.tsx";
import { sampleState } from "./team-source.ts";
import { readRoom, roomProject, writeRoom } from "./team-room.ts";
import { EmptyState } from "./ui/index.ts";
import "./team.css";

const browser = (): Storage | undefined => {
  try {
    return globalThis.localStorage;
  } catch {
    return undefined;
  }
};

/** Remembers the project the room opens on next. */
export function rememberTeamProject(project: string): void {
  writeRoom(browser(), { ...readRoom(browser()), project });
}

type Page = ComponentProps<typeof TeamPage>;

export function TeamRoom({
  projects,
  createWorkstream,
  ...page
}: Omit<Page, "project" | "projects" | "onProject" | "createWorkstream"> & {
  /** The projects that have Team on. */
  projects: ReadonlyArray<{ id: string; name: string }>;
  /** Creates a workstream in a project, or nothing where the grouping can't be changed now. */
  createWorkstream?: (project: string, name: string) => Promise<void>;
}) {
  const [chosen, choose] = useState(() => readRoom(browser()).project);
  const id = roomProject({ ...readRoom(undefined), project: chosen }, projects);
  const project = projects.find((p) => p.id === id);
  if (!project)
    return (
      <div className="team team--plain">
        <h1>Team</h1>
        <EmptyState>
          No project has Team turned on. Turn it on for a project in the task workspace: open the project, then its details, then “Edit policies”. Nothing is
          sent to any agent until you choose a leader and write to it or start a run.
        </EmptyState>
      </div>
    );
  return (
    <TeamPage
      // A sample is the same made-up project whichever one is chosen.
      key={sampleState() === null ? project.id : "sample"}
      {...page}
      project={project}
      projects={projects}
      onProject={(next) => {
        rememberTeamProject(next);
        choose(next);
      }}
      createWorkstream={createWorkstream && ((name) => createWorkstream(project.id, name))}
    />
  );
}
