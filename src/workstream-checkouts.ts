// Checkout verification for Workbench workstreams, increment W2 (docs/workbench-workstreams-and-board-transition.md):
// whether a folder is, now, in a Git checkout the engine can identify exactly. Display only. It reads the file
// system and decides nothing: no authorization, billing, messaging, role or claim decision reads it, and it grants
// nothing.
//
// A checkout is verified only when everything agrees.
//   - The folder resolves, strictly, into a Git project (Projects.contactPlacement): never the nearest surviving
//     folder above one that is gone, and never through a boundary that can't be read or a registered folder inside.
//   - The nearest .git above it is the checkout's own entry, not a link to another.
//   - A main checkout holds its repository. A linked one is tied both ways: its .git file names an administrative
//     folder directly under the common repository's worktrees folder, that folder's commondir names the repository,
//     and its gitdir names this checkout's .git file back.
//   - That repository is the project the engine places the folder in.
//   - The checkout's root, its project's root, its administrative folder and the common repository each have a
//     file-system identity now.
// Anything missing, unreadable, ambiguous or of another shape (a submodule, a separate Git directory, a volume whose
// identity isn't supported) is not verified. Nothing is inferred from a name, a branch, a remote or a path used again:
// a checkout removed and made again at the same path has other identities, and is another checkout.
import { readFileSync, statSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { canonicalPath, type Projects, within } from "./messaging/projects.ts";

export interface Checkout {
  /** The checkout's canonical root: the folder that holds its .git. */
  root: string;
  /** The canonical Git project the engine places it in: the main repository's root. */
  project: string;
  /**
   * When this checkout was made, in ms: the latest creation among its root, its administrative folder and an entry in
   * it. It says nothing of when the checkout came to this path: one moved here keeps the times it had. Whether a
   * session at this path can be this checkout's is decided with the path's binding history (src/workstreams.ts).
   */
  since: number;
  /** Its folders and their file-system identities, as one text: equal only for the same checkout, never one made again. */
  identity: string;
}

export interface CheckoutDeps {
  projects: Pick<Projects, "contactPlacement">;
  /** A folder's file-system identity (directoryId, src/messaging/project-consent.ts), or null when it has none. */
  identify: (path: string) => string | null;
}

export interface Checkouts {
  /** The checkout a folder is in, verified now. Null when it isn't in one, or anything about it can't be verified. */
  verify(folder: string): Checkout | null;
  /** Whether a folder resolves, now, to one of these canonical roots or inside one. It verifies nothing. */
  inside(folder: string, roots: readonly string[]): boolean;
}

/** A file's only line. More than one line, or none, names nothing. A missing or unreadable file throws. */
const line = (file: string) => /^([^\r\n]+)\r?\n?$/.exec(readFileSync(file, "utf8"))?.[1] ?? null;

export function verifyCheckout({ projects, identify }: CheckoutDeps, folder: string): Checkout | null {
  try {
    const placed = projects.contactPlacement(folder);
    if (placed?.project?.kind !== "git") return null;
    let root = placed.workspace;
    while (!statSync(join(root, ".git"), { throwIfNoEntry: false })) {
      if (dirname(root) === root) return null;
      root = dirname(root);
    }
    const dot = join(root, ".git");
    if (canonicalPath(dot) !== dot) return null;
    let admin = dot;
    let common: string | null = dot;
    if (!statSync(dot).isDirectory()) {
      const pointer = /^gitdir: (.+)$/.exec(line(dot) ?? "")?.[1];
      const named = pointer ? canonicalPath(resolve(root, pointer)) : null;
      if (!named) return null;
      admin = named;
      // Without a commondir this is a submodule or a separate Git directory: the read throws, and it isn't verified.
      const shared = line(join(admin, "commondir"));
      const back = line(join(admin, "gitdir"));
      common = shared ? canonicalPath(resolve(admin, shared)) : null;
      if (!common || !back || canonicalPath(resolve(admin, back)) !== dot || dirname(admin) !== join(common, "worktrees")) return null;
    }
    // A bare main repository is its common directory itself; otherwise the folder holding .git (gitBoundary).
    const project = basename(common).toLowerCase() === ".git" ? dirname(common) : common;
    if (project !== placed.project.id) return null;
    if (![admin, common].every((dir) => statSync(join(dir, "HEAD")).isFile())) return null;
    const folders = [root, project, admin, common];
    // Each folder alone: `identify` is given the path and nothing else, never a map's index for a second argument.
    const identities = folders.map((dir) => identify(dir));
    // When it was made. A folder made again under the same name soon after the first was removed can be given the
    // first one's creation time (NTFS tunnelling), so an entry Git made inside the administrative folder counts too:
    // its parent is a new folder, and its own creation time is never one carried over.
    const made = [root, admin, join(admin, admin === dot ? "objects" : "commondir")];
    const since = Math.ceil(Math.max(...made.map((path) => statSync(path).birthtimeMs)));
    if (identities.some((id) => !id) || !(since > 0)) return null;
    return { root, project, since, identity: JSON.stringify([folders, identities, since]) };
  } catch {
    return null;
  }
}

export function checkouts(deps: CheckoutDeps): Checkouts {
  return {
    verify: (folder) => verifyCheckout(deps, folder),
    inside(folder, roots) {
      const at = canonicalPath(folder);
      return !!at && roots.some((root) => within(at, root));
    },
  };
}
