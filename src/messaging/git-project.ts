// Which Git project a folder is in, for a decision that must not be wrong: Projects.projectNow, which the Team rules
// ask (docs/adr/0007-team-coordination-loop.md). A pause or a turn limit holds a project's sessions, so a worktree
// taken for a project of its own, or for no project, would pass both.
//
// For every layout git works in, the answer is the one the rest of the app goes by (`gitBoundary`, projects.ts).
// Git's files must also make sense here, not only be readable, since a file can be empty, cut off, half written or name
// some other folder that exists:
//   - A .git folder is a repository only with what git itself needs of one: HEAD, objects and refs.
//   - A .git file and a commondir each hold one line that isn't blank. A .git file's starts with "gitdir: ", as git
//     requires. A .git that is a link is read as the folder it leads to.
//   - A linked worktree's administrative folder is directly under the repository's worktrees folder, and its commondir
//     names that repository. So a commondir cut off names nothing here.
//   - A .git that names a repository itself, with no commondir, settles it too: a submodule's Git folder, or one kept
//     elsewhere (git init --separate-git-dir), makes the checkout a project of its own. When that repository's list of
//     worktrees has this checkout, the .git was cut off there, and the project is the repository's.
// Anything else throws: it can't be told.
//
// The files can also be gone, or name a genuine repository wrongly, and then the answer looks as good as any. What
// shows it is the other side: a project's own list of worktrees (`mayBeCheckoutOf`, `passedOver`).
import { lstatSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, dirname, join, resolve, sep } from "node:path";

export interface GitProject {
  /** The checkout's root: the folder that holds its .git. */
  worktree: string;
  /** Its project's id, as gitBoundary gives it. */
  project: string;
  /** The repository its .git names directly, as that of a submodule or of a checkout whose Git folder is kept elsewhere. */
  names?: string;
  /** A linked worktree whose entry in the repository's list names another folder, or nothing: moved by hand, or copied. */
  untied?: true;
}

export interface GitReads {
  /** A path's canonical form, or null when it doesn't resolve (canonicalPath, projects.ts). */
  canonical: (path: string) => string | null;
  /** Whether it is a folder; null when nothing is there. Throws when that can't be told. */
  isDir?: (path: string) => boolean | null;
  /** The file's text; null or a throw when it can't be read. */
  read?: (path: string) => string | null;
}

const unsure = (what: string) => new Error(`Git boundary unavailable: ${what}`);

/** A folder, a file, or nothing. A link is what it leads to; one that leads nowhere can't be told. */
function entry(path: string): boolean | null {
  const here = lstatSync(path, { throwIfNoEntry: false });
  if (!here) return null;
  const found = here.isSymbolicLink() ? statSync(path) : here;
  if (!found.isDirectory() && !found.isFile()) throw unsure(path);
  return found.isDirectory();
}

/** The project of the checkout a canonical folder is in, looking no higher than `stop`. Null when it is in none. Throws when that can't be told. */
export function gitProject(folder: string, stop: string | null, reads: GitReads): GitProject | null {
  const git = new Reading(reads);
  for (let dir = folder; dir !== stop; dir = dirname(dir)) {
    const project = git.at(dir);
    if (project) return project;
    if (dirname(dir) === dir) break;
  }
  return null;
}

/** Whether a path is a folder or inside it (`compared`). */
export type Inside = (path: string, dir: string) => boolean;

/**
 * Whether a folder whose project can't be told may be in this one, as far as that project's own side says: the folder
 * is inside it, or in a checkout its list of worktrees names, or in one whose .git file names an entry of that list.
 * What can't be read says nothing here. A path that doesn't resolve now is compared as it is written.
 */
export function mayBeCheckoutOf(folder: string, project: string, inside: Inside): boolean {
  if (inside(folder, project)) return true;
  const own = repositoriesOf(project);
  if (own.some((repository) => listed(repository).some(({ checkout }) => inside(folder, checkout)))) return true;
  for (let dir = resolve(folder); ; dir = dirname(dir)) {
    const dot = join(dir, ".git");
    if (attempt(() => lstatSync(dot))) {
      const named = /gitdir:\s*(\S.*)/.exec(attempt(() => readFileSync(dot, "utf8")) ?? "")?.[1];
      return !!named && own.some((repository) => inside(resolve(dir, named.trim()), join(repository, "worktrees")));
    }
    if (dirname(dir) === dir) return false;
  }
}

/** Where a folder's project was found: at the .git or the registered folder at `root`, or nowhere (null). */
export type Found = { root: string | null } & Pick<GitProject, "names" | "untied">;

/**
 * Whether a folder found to be in no project, or in another one, may be in this one all the same, because what would
 * have said so is gone or wrong. A project whose .git, or whose registered folder, is at the checkout itself settles
 * it. These don't:
 *   - An answer found above a checkout this project's list of worktrees names, or above the project's own folder: the
 *     .git there is missing, and was passed over.
 *   - A .git, at a checkout that list names, which names a folder above its entry there (it was cut off), or an
 *     administrative folder that belongs to another checkout.
 *   - A .git that names this project's own repository directly.
 */
export function passedOver(folder: string, project: string, found: Found, inside: Inside): boolean {
  const { root, names, untied } = found;
  const above = (dir: string) => root === null || !inside(root, dir);
  if (names && inside(names, join(project, ".git")) && inside(join(project, ".git"), names)) return true;
  // A Git folder with no checkout there is its project's id, and a session inside it is in none of its checkouts.
  if (inside(folder, project) && above(project) && !attempt(() => isRepository(project, entry))) return true;
  return repositoriesOf(project)
    .flatMap(listed)
    .some(
      ({ entry, checkout }) =>
        inside(folder, checkout) && (above(checkout) || (inside(checkout, root!) && (untied || (names !== undefined && inside(entry, names))))),
    );
}

/**
 * Whether a path is a folder or inside it: by their canonical forms, or as they are written when one doesn't resolve.
 * One of these is made for one question about a folder, and asked of every project and every worktree it concerns: the
 * folder itself is read once.
 *
 * Resolving a path takes many times as long as looking at it, and a project can have hundreds of worktrees. So a
 * folder's canonical form is asked for only where it could matter: when that folder is one of those around the path.
 */
export function compared(canonical: GitReads["canonical"]): Inside {
  const known = new Map<string, { forms: string[]; around: Set<bigint | null | undefined> }>();
  const read = (path: string) => {
    const before = known.get(path);
    if (before) return before;
    const forms = [canonical(path), resolve(path)].flatMap((p) => (p === null ? [] : [p]));
    const found = { forms: forms.map((p) => p.toLowerCase()), around: new Set(forms.flatMap(upwards).map(numbered)) };
    known.set(path, found);
    return found;
  };
  return (path, dir) => {
    const { forms, around } = read(path);
    const holds = (d: string) => forms.some((p) => p === d || p.startsWith(d.endsWith(sep) ? d : d + sep));
    if (holds(resolve(dir).toLowerCase())) return true;
    const number = numbered(dir);
    if (number === undefined || (number !== null && !around.has(number) && !around.has(null))) return false;
    const real = canonical(dir);
    return real !== null && holds(real.toLowerCase());
  };
}

/** A path and every folder above it. */
const upwards = (path: string): string[] => (dirname(path) === path ? [path] : [path, ...upwards(dirname(path))]);

/** The number the disk knows a file or folder by, whatever path leads to it: undefined when nothing is there, null when that can't be told. */
function numbered(path: string): bigint | null | undefined {
  try {
    const found = statSync(path, { bigint: true, throwIfNoEntry: false });
    return found && (found.ino || null);
  } catch {
    return null;
  }
}

/** Where a project's repository can be: its .git, and, when that is no folder, the project itself (a bare repository, a submodule's). */
function repositoriesOf(project: string): string[] {
  const own = join(project, ".git");
  return attempt(() => statSync(own).isDirectory()) ? [own] : [own, project];
}

/** What each entry of a list of worktrees said when it was read, and the stamp of its file then, by the list's folder. */
const lists = new Map<string, Map<string, { stamp: string; back: string }>>();
/** A file written this lately can be written again and keep its stamp, since a disk's clock moves in steps: it is read again. */
const SETTLED_MS = 2_000;

/**
 * The checkouts a repository's list of worktrees names, each with its entry there. Reading a file takes a hundred times
 * as long as looking at it, so an entry that was read is read again only once its file changed. Which entries there are,
 * and whether one changed, is looked at each time: git rewrites an entry in place when a worktree is moved, and no
 * folder shows that.
 */
function listed(repository: string): Array<{ entry: string; checkout: string }> {
  const list = join(repository, "worktrees");
  const [before, now] = [lists.get(list), new Map<string, { stamp: string; back: string }>()];
  const found = (attempt(() => readdirSync(list)) ?? []).flatMap((name) => {
    const file = join(list, name, "gitdir");
    const at = attempt(() => statSync(file, { bigint: true }));
    const stamp = at && [at.ino, at.size, at.mtimeNs, at.ctimeNs].join(" ");
    const kept = before?.get(name);
    const back = kept && kept.stamp === stamp ? kept.back : attempt(() => readFileSync(file, "utf8").trim());
    if (stamp && back !== undefined && Date.now() - Number(at.mtimeMs) > SETTLED_MS) now.set(name, { stamp, back });
    // The .git file of a checkout, and nothing shorter: a path cut off could name a folder around everything.
    const dot = back && resolve(join(list, name), back);
    return dot && basename(dot).toLowerCase() === ".git" ? [{ entry: join(list, name), checkout: dirname(dot) }] : [];
  });
  if (now.size) lists.set(list, now);
  else lists.delete(list);
  return found;
}

/** Whether a folder holds what git needs of a repository. */
const isRepository = (dir: string, isDir: (path: string) => boolean | null) =>
  isDir(join(dir, "HEAD")) === false && isDir(join(dir, "objects")) === true && isDir(join(dir, "refs")) === true;

/** What a read gives, or undefined when it fails. */
function attempt<T>(read: () => T): T | undefined {
  try {
    return read();
  } catch {
    return undefined;
  }
}

class Reading {
  private readonly canonical: GitReads["canonical"];
  private readonly isDir: (path: string) => boolean | null;
  private readonly read: (path: string) => string | null;

  constructor(reads: GitReads) {
    this.canonical = reads.canonical;
    this.isDir = reads.isDir ?? entry;
    this.read = reads.read ?? ((path) => readFileSync(path, "utf8"));
  }

  /** The project of the checkout whose root is `dir`; null when `dir` holds no .git. */
  at(dir: string): GitProject | null {
    const dot = join(dir, ".git");
    const kind = this.isDir(dot);
    if (kind === null) return null;
    const git = this.named(dir, kind ? dot : /^gitdir: (.+)$/.exec(this.line(dot))?.[1], dot);
    if (kind && git.toLowerCase() === dot.toLowerCase()) return this.whole(git) && { worktree: dir, project: dir };
    if (this.isDir(join(git, "commondir")) !== null) return this.linked(git, dir, dot);
    this.whole(git);
    const cutOff = listed(git).some(({ checkout }) => this.canonical(checkout) === dir);
    return cutOff ? { worktree: dir, project: idOf(git) } : { worktree: dir, project: dir, names: git };
  }

  /** A linked worktree's project is its repository's. */
  private linked(admin: string, dir: string, dot: string): GitProject {
    const common = this.named(admin, this.line(join(admin, "commondir")), admin);
    if (dirname(admin) !== join(common, "worktrees")) throw unsure(admin);
    this.whole(common);
    const tied = attempt(() => this.named(admin, this.line(join(admin, "gitdir")), admin) === dot);
    return { worktree: dir, project: idOf(common), ...(tied ? {} : { untied: true }) };
  }

  private whole(dir: string): true {
    if (!isRepository(dir, this.isDir)) throw unsure(dir);
    return true;
  }

  /** The canonical path a file names, from the folder it is relative to. */
  private named(from: string, path: string | undefined, by: string): string {
    const found = path ? this.canonical(resolve(from, path)) : null;
    if (!found) throw unsure(by);
    return found;
  }

  /** What a file of one line says. */
  private line(file: string): string {
    const said = /^([^\r\n]*[^\s][^\r\n]*)[\r\n]*$/.exec(this.read(file) ?? "")?.[1];
    if (!said) throw unsure(file);
    return said;
  }
}

/** A repository's project: the checkout its .git folder is in, or the repository itself when that has none of its own. */
const idOf = (repository: string) => (basename(repository).toLowerCase() === ".git" ? dirname(repository) : repository);
