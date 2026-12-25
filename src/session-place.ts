// Where a top session is shown, and by what (docs/adr/0008-session-organization.md, "The owner's word"). The Workbench
// (web/src/workspace.ts) and the engine's organization (src/organize.ts) both ask this one function, so Team never shows
// a session elsewhere than the Workbench does. Pure, for display only: it reads nothing and authorizes nothing.
import type { SessionTarget } from "./api-types.ts";

export interface PlaceFacts {
  /** The owner's own choice, if there is one now. */
  choice?: SessionTarget | null;
  /** The workstream its checkout was verified for. */
  match?: string;
  /** The workstream of each task it works on now, null for a task in none. */
  work: readonly (string | null)[];
  /** Where a project's tasks in no workstream are shown, for a page that has such a place. */
  unplaced?: string;
  /** Its automatic place, where that holds now. */
  automatic?: string;
  /** The project its folder is shown in. */
  home?: string | null;
  /** The projects its records name. */
  recorded: readonly string[];
}
/** A workstream ("" for a chosen Unassigned), else a project's general group, else Unassigned. */
export interface PlaceShown {
  source: "choice" | "match" | "work" | "automatic" | "folder" | "records" | "none";
  stream?: string;
  project?: string;
}

const only = <T>(values: readonly T[]) => (new Set(values).size === 1 ? values[0] : undefined);

/**
 * The owner's choice, else the engine's verified match, else the one workstream of its current claims and reviews, else
 * its automatic place, else a project's general group: the project its folder is in, or the one its records name.
 * Current work in several workstreams names none, and work in no workstream doesn't come before an automatic place.
 */
/** How many sessions with an automatic place are listed, the last placed first, beyond the newest of all. */
export const PLACED_LISTED = 1000;
/** How many sessions of an integration that keeps its own list are looked at, the newest first. */
export const EXTERNAL_LISTED = 500;

/** An integration's own list of its sessions: the newest, and those of `placed` that are older than these. */
export function listedBy<T extends { key: string }>(id: string, list: (limit: number, one?: string) => T[], limit: number, placed: readonly string[]): T[] {
  const newest = list(limit);
  const own = placed.filter((key) => key.startsWith(`${id}:`));
  if (!own.length) return newest;
  const there = new Set(newest.map((s) => s.key));
  return [...newest, ...own.filter((key) => !there.has(key)).flatMap((key) => list(1, key.slice(id.length + 1)))];
}

export function placeOf(f: PlaceFacts): PlaceShown {
  if (f.choice)
    return f.choice.kind === "general"
      ? { source: "choice", project: f.choice.project }
      : { source: "choice", stream: f.choice.kind === "workstream" ? f.choice.workstream : "" };
  if (f.match) return { source: "match", stream: f.match };
  const stream = only(f.work);
  if (stream) return { source: "work", stream };
  if (f.automatic) return { source: "automatic", stream: f.automatic };
  if (stream === null && f.unplaced) return { source: "work", stream: f.unplaced };
  if (f.home) return { source: "folder", project: f.home };
  const project = only(f.recorded);
  return project ? { source: "records", project } : { source: "none" };
}
