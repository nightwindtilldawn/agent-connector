// Where the workbench shows a listed session: the project its recorded folder is in. Display only.
//
// The answer is the engine's own placement of folders (src/messaging/projects.ts): a registered folder, a git
// working tree, and for a linked worktree the repository it was added from. Nothing here matches names, titles,
// branches or remotes, and nothing here authorizes anything: messaging, claims and guidelines place a session
// again, from the folder as it is then, whenever it acts.
//
// One thing differs from that placement, and only for the page. A session's recorded folder often no longer exists
// (a removed worktree, a deleted scratch folder), and a folder that doesn't resolve is in no project. Such a session
// did its work somewhere: it is shown under the project of the nearest folder above it that still exists, which for
// a removed worktree inside a repository is that repository. Above a folder that is in no project, there is none.
import { dirname } from "node:path";
import type { Projects } from "./messaging/projects.ts";

/** The id of the project a session's folder is shown under, or null when its folder names none. */
export function sessionProject(projects: Pick<Projects, "place">, cwd: string | null): string | null {
  if (!cwd) return null;
  for (let folder = cwd; ; ) {
    // The deepest folder that resolves decides, with or without a project.
    const placed = projects.place(folder);
    if (placed) return placed.project?.id ?? null;
    const above = dirname(folder);
    if (above === folder) return null;
    folder = above;
  }
}
