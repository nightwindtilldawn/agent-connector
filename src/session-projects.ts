// Where the workbench shows a listed session: the project its recorded folder is in. Display only.
//
// The answer is the engine's own placement of folders (src/messaging/projects.ts): a registered folder, a git
// working tree, and for a linked worktree the repository it was added from. Nothing here matches names, titles,
// branches or remotes, and nothing here authorizes anything: messaging, claims and guidelines place a session
// again, from the folder as it is then, whenever it acts. This reads that placement and keeps its own answers; it
// never writes to the cache those decisions read.
//
// One thing differs from that placement, and only for the page. A session's recorded folder often no longer exists
// (a removed worktree, a deleted scratch folder), and a folder that doesn't resolve is in no project. Such a session
// did its work somewhere: it is shown under the project of the nearest folder above it that still exists, which for
// a removed worktree inside a repository is that repository. Above a folder that is in no project, there is none.
import { dirname } from "node:path";
import type { Projects } from "./messaging/projects.ts";

type Placing = Pick<Projects, "placeUncached" | "registered">;

/** The id of the project a session's folder is shown under, or null when its folder names none. */
export function sessionProject(projects: Pick<Projects, "placeUncached">, cwd: string | null): string | null {
  if (!cwd) return null;
  for (let folder = cwd; ; ) {
    // The deepest folder that resolves decides, with or without a project.
    const placed = projects.placeUncached(folder);
    if (placed) return placed.project?.id ?? null;
    const above = dirname(folder);
    if (above === folder) return null;
    folder = above;
  }
}

const KEEP_MS = 10_000;
const KEEP_MAX = 2_000;

/**
 * sessionProject for a list that is read again and again: each folder's answer is kept for a few seconds, and all
 * of them are dropped when the registered folders change, so a new registration shows at the next read. Past
 * KEEP_MAX answers, those the list being read doesn't use are dropped: a list is never read at the cost of itself.
 */
export class SessionProjects {
  private readonly projects: Placing;
  private readonly now: () => number;
  private readonly kept = new Map<string, { at: number; project: string | null }>();
  private registered = "";

  constructor(projects: Placing, now: () => number = Date.now) {
    this.projects = projects;
    this.now = now;
  }

  /** The same sessions, each with its project. */
  of<T extends { cwd: string | null }>(sessions: T[]): Array<T & { project: string | null }> {
    const registered = JSON.stringify(this.projects.registered().map((r) => r.root));
    if (registered !== this.registered) this.kept.clear();
    this.registered = registered;
    const now = this.now();
    const used = new Set<string>();
    const out = sessions.map((s) => {
      if (!s.cwd) return { ...s, project: null };
      used.add(s.cwd);
      let hit = this.kept.get(s.cwd);
      if (!hit || now - hit.at >= KEEP_MS) {
        hit = { at: now, project: sessionProject(this.projects, s.cwd) };
        this.kept.set(s.cwd, hit);
      }
      return { ...s, project: hit.project };
    });
    if (this.kept.size > KEEP_MAX) for (const folder of [...this.kept.keys()]) if (!used.has(folder)) this.kept.delete(folder);
    return out;
  }
}
