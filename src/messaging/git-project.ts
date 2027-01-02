// Which Git project a folder is in, for a decision that must not be wrong: the strict lookup of Projects.whereNow,
// which the Team rules ask beside the ordinary one (docs/adr/0007-team-coordination-loop.md). A pause or a turn limit
// holds a project's sessions, so a worktree taken for a project of its own, or for no project, would pass both.
//
// Git's files must make sense here, not only be readable, since a file can be empty, cut off, half written or name some
// other folder that exists:
//   - A .git folder is a repository only with what git itself needs of one: HEAD, objects and refs.
//   - A .git file and a commondir each hold one line that isn't blank. A .git file's starts with "gitdir: ", as git
//     requires. A .git that is a link is read as the folder it leads to.
//   - A linked worktree's administrative folder is directly under the repository's worktrees folder, and its commondir
//     names that repository. So a commondir cut off names nothing here.
//   - A .git that names a repository itself, with no commondir, makes the checkout a project of its own: a submodule,
//     or a checkout whose Git folder is kept elsewhere (git init --separate-git-dir).
// Anything else can't be told. For every checkout git makes, the answer is `gitBoundary`'s (projects.ts).
//
// The files can also be gone, or name a genuine repository wrongly, and then the answer looks as good as any. What
// shows it is the other side: a project's own list of worktrees (`claims`).
import { existsSync, lstatSync, readdirSync, readFileSync, readlinkSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, join, parse, resolve, sep } from "node:path";

export interface GitProject {
  /** The checkout's root: the folder that holds its .git. */
  worktree: string;
  /** Its project's id, as gitBoundary gives it; undefined when what is there can't be read or makes no sense. */
  project: string | undefined;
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
  /** The long name last seen for a short 8.3 one in this folder, for when it doesn't resolve (Projects.learn). */
  longName?: (parent: string, short: string) => string | undefined;
}
/** What `leads` reads. */
type PathReads = Pick<GitReads, "canonical" | "longName">;

const unsure = (what: string) => new Error(`Git boundary unavailable: ${what}`);

/** A folder, a file, or nothing. A link is what it leads to; one that leads nowhere can't be told. */
function entry(path: string): boolean | null {
  const here = lstatSync(path, { throwIfNoEntry: false });
  if (!here) return null;
  const found = here.isSymbolicLink() ? statSync(path) : here;
  if (!found.isDirectory() && !found.isFile()) throw unsure(path);
  return found.isDirectory();
}

/** The checkout a canonical folder is in, with its project, looking no higher than `stop`. Null when it is in none. */
export function gitProject(folder: string, stop: string | null, reads: GitReads): GitProject | null {
  const git = new Reading(reads);
  for (let dir = folder; dir !== stop; dir = dirname(dir)) {
    try {
      const project = git.at(dir);
      if (project) return project;
    } catch {
      return { worktree: dir, project: undefined };
    }
    if (dirname(dir) === dir) break;
  }
  return null;
}

/**
 * Whether a folder is the root of a checkout of its own, by what git itself goes by, whatever the folder is called.
 * Three things are one:
 * - a folder with a .git folder that is a repository: a HEAD that names a branch or a commit, and objects and refs;
 * - a linked worktree: its .git is a file that names the record git keeps of it, and that record names this folder's
 *   .git back (`gitdir`) and a repository it belongs to (`commondir`);
 * - a folder whose repository is kept elsewhere, as a submodule's is: its .git is a file that names a repository, and
 *   that repository says this folder is its work tree (`core.worktree`).
 * A .git that is a link is what it leads to.
 *
 * Each needs something that is written in a Git folder and names this very folder. So a file that says "gitdir:" and
 * points somewhere, at nothing, at a folder with a file called HEAD or at a repository that is another folder's, is
 * no checkout. Each file is read as git reads it, from its first byte: one that starts with an empty line, or says
 * more than git takes, is none. Never more is taken for a checkout than git takes; less is, where a repository kept
 * elsewhere doesn't name its work tree. False too where something can't be read. Whoever walks the checkout around
 * it then reads the folder as a part of that, which leaves nothing out.
 */
export function checkoutRoot(dir: string): boolean {
  return attempt(() => standing(dir) !== null) === true;
}

/** The Git folder of the repository a linked worktree belongs to, or null where the folder is no linked worktree. */
export function linkedWorktreeOf(dir: string): string | null {
  const stands = attempt(() => standing(dir));
  return stands?.linked ? stands.repository : null;
}

/** The Git folder of the repository a checkout's root belongs to (for a linked worktree, the one it shares), or null where the folder is no checkout's root. */
export function repositoryOf(dir: string): string | null {
  return attempt(() => standing(dir))?.repository ?? null;
}

/** The folder that holds HEAD, and git's record of it, for a checkout's root: a linked worktree has one of its own. Null for any other folder. */
export function headFolderOf(dir: string): string | null {
  return attempt(() => standing(dir))?.head ?? null;
}

/** A folder that is itself a repository's Git folder (a HEAD, objects and refs), or null. */
export function repositoryAt(dir: string): string | null {
  return attempt(() => repositoryFolder(dir)) === true ? dir : null;
}

/** A folder as a checkout's root (`checkoutRoot`): its repository's Git folder, whether it is a linked worktree of it, and the folder of its own HEAD. Null for any other folder. */
function standing(dir: string): { linked: boolean; repository: string; head: string } | null {
  const git = join(dir, ".git");
  const here = entry(git);
  if (here === null) return null;
  if (here) return repositoryFolder(git) ? { linked: false, repository: git, head: git } : null;
  const named = oneLine(git, "gitdir: ");
  if (named === null) return null;
  const at = resolve(dir, named);
  if (entry(at) !== true) return null;
  // A linked worktree's record: it names this folder's .git, and the repository whose worktree this is.
  if (entry(join(at, "commondir")) === false && entry(join(at, "gitdir")) === false) {
    const [back, common] = [oneLine(join(at, "gitdir"), ""), oneLine(join(at, "commondir"), "")];
    if (back === null || common === null) return null;
    const repository = resolve(at, common);
    return headNames(join(at, "HEAD")) && sameFile(resolve(at, back), git) && repositoryFolder(repository) ? { linked: true, repository, head: at } : null;
  }
  // A repository kept elsewhere: it is one, and its work tree is this folder.
  const tree = repositoryFolder(at) ? workTree(join(at, "config")) : null;
  return tree !== null && sameFile(resolve(at, tree), dir) ? { linked: false, repository: at, head: at } : null;
}

/**
 * What a file of one line says after what it has to start with, as git reads such a file: from its first byte, with
 * only the line's end taken off. Null when it starts otherwise, says nothing, or goes on after the line.
 */
function oneLine(file: string, start: string): string | null {
  const text = readFileSync(file, "utf8");
  if (!text.startsWith(start)) return null;
  const rest = text.slice(start.length).replace(/[\r\n]+$/, "");
  return rest && !/[\r\n\0]/.test(rest) ? rest : null;
}

/** Whether a HEAD is one, as git checks it: a file that from its first byte names a ref under refs/, or a commit. */
const headNames = (file: string) => entry(file) === false && /^(ref:[ \t\n\v\f\r]*refs\/[^\s\0]|[0-9a-f]{40})/.test(readFileSync(file, "utf8"));

/** Whether a folder holds what git needs of a repository. */
const repositoryFolder = (dir: string) => entry(join(dir, "objects")) === true && entry(join(dir, "refs")) === true && headNames(join(dir, "HEAD"));

/**
 * The work tree a repository's own config names (`core.worktree`), or null: the last one in a section that is
 * `[core]` and nothing more, as git takes it. One set by a file the config includes isn't found, so that folder is
 * read as no checkout.
 */
function workTree(config: string): string | null {
  if (entry(config) !== false) return null;
  let [core, found]: [boolean, string | null] = [false, null];
  for (const line of readFileSync(config, "utf8").split(/\r?\n/)) {
    if (/^\s*\[/.test(line)) core = /^\s*\[core\]\s*([#;].*)?$/i.test(line);
    const value = core ? /^\s*worktree\s*=\s*(.+?)\s*$/i.exec(line) : null;
    if (value) found = value[1].replace(/^"(.*)"$/, "$1").replaceAll("\\\\", "\\");
  }
  return found;
}

/** Whether two paths are one file or folder, as the system finds them. */
export function sameFile(a: string, b: string): boolean {
  const as = (path: string) => (process.platform === "win32" ? path.toLowerCase() : path);
  if (as(resolve(a)) === as(resolve(b))) return true;
  const real = (path: string) => attempt(() => realpathSync.native(path));
  const [one, other] = [real(a), real(b)];
  return one !== undefined && other !== undefined && as(one) === as(other);
}

/** Whether a folder is itself a repository, by what git needs of one: a bare one, or a Git folder kept elsewhere. */
export const isRepository = (dir: string, reads: GitReads) => attempt(() => new Reading(reads).repository(dir)) === true;

/** What the strict lookup says of a folder. */
export interface Found extends Pick<GitProject, "names" | "untied"> {
  /** Null when it is in none, undefined when that can't be told. */
  project: string | null | undefined;
  /** The checkout or registered folder that says so. Null when nothing does; undefined when the folder itself can't be looked at. */
  root: string | null | undefined;
}

/**
 * Whether a project's own side claims a folder that a lookup didn't place there. Its list of worktrees does when it
 * names a checkout the folder is in, unless something at that checkout, or deeper, settles that it is another's:
 *   - An answer found above that checkout settles nothing: the .git there is missing, and was passed over.
 *   - Nor does a .git there which names a folder above its entry in the list (it was cut off), or an administrative
 *     folder that belongs to another checkout.
 * A project also claims a folder inside it when the answer was found above it, since its own .git is missing then, or
 * when the folder can't be told. A folder that can't be told is claimed by the project whose list its .git file names
 * too. But lying inside something is evidence only for the nearest project: with one between (`apart`), that one's
 * answer stands. What can't be read claims nothing. Every path counts by where it leads (`leads`), as `folder` does
 * already; so a project on record by another name of its folder, such as its short 8.3 one, is that project too.
 * `around` is that folder's own, for a caller that asks about many projects (`checkoutAround`).
 */
export function claims(
  named: string,
  folder: string,
  found: Found,
  apart: (around: string) => boolean,
  reads: PathReads,
  around: (checkout: string) => string | null = checkoutAround(folder, reads),
): boolean {
  const { canonical } = reads;
  const project = leads(named, reads);
  const { root, names, untied } = found;
  const unsure = found.project === undefined;
  /** The .git at a checkout was passed over: the answer was found above it, or nowhere. */
  const passed = (checkout: string) => (unsure ? !apart(checkout) : !root || !under(root, checkout));
  // A project that is a Git folder itself has its sessions in its worktrees, never inside it.
  if (under(folder, project) && passed(project) && (unsure || !isRepository(project, { canonical }))) return true;
  // Its repository: its .git, or the project itself (a bare repository, a submodule's Git folder).
  const own = join(project, ".git");
  // A .git that is a link leads to a Git folder kept elsewhere, and the worktrees are that one's project.
  if (!under(leads(own, reads), own)) return false;
  const list = join(attempt(() => statSync(own).isDirectory()) ? own : project, "worktrees");
  for (const { entry, written } of listed(list)) {
    const checkout = around(written);
    if (!checkout) continue;
    if (passed(checkout)) return true;
    if (!unsure && under(checkout, root!) && (untied || (names !== undefined && under(entry, names)))) return true;
  }
  const text = unsure && root ? attempt(() => readFileSync(join(root, ".git"), "utf8")) : undefined;
  const pointer = /gitdir:\s*(\S.*)/.exec(text ?? "")?.[1];
  if (!pointer) return false;
  const its = leads(resolve(root!, pointer.trim()), reads);
  // The list may be gone with the .git it was in.
  return [list, join(own, "worktrees")].some((l) => under(its, leads(l, reads)));
}

/** Whether a name has the form of a short 8.3 one, which Windows also gives a folder with a long name. */
export const isShort = (name: string) => /^[^~]{1,6}~\d{1,6}(\.[^.]{1,3})?$/.test(name);

/** Where a path leads (`follow`). */
export const leads = (path: string, reads: PathReads) => follow(path, reads).path;

/**
 * Where a path leads: its canonical form, and nothing else once it resolves. When it doesn't resolve now, the part of
 * it that does, with the rest as it is written: a link there is followed by what it says, and a short 8.3 name is the
 * long one it was last seen to be. `told` is false when one was never seen: the path may then lead to any folder.
 */
export function follow(path: string, reads: PathReads, links = 10): { path: string; told: boolean } {
  const found = reads.canonical(path);
  if (found) return { path: found, told: true };
  // On a drive or share that isn't there nothing more can be learned, and every look may take long.
  const there = existsSync(parse(path).root);
  const link = there && links > 0 ? attempt(() => readlinkSync(path)) : undefined;
  if (link) return follow(resolve(dirname(path), link), reads, links - 1);
  const up = dirname(path);
  if (up === path) return { path, told: true };
  const around = follow(up, there ? reads : { ...reads, canonical: () => null }, links);
  const name = basename(path);
  const long = isShort(name) ? reads.longName?.(around.path, name) : name;
  return { path: join(around.path, long ?? name), told: around.told && long !== undefined };
}

/** Whether a path that `leads` gave is a folder, or inside it. */
export function under(path: string, dir: string): boolean {
  const [p, d] = [path.toLowerCase(), dir.toLowerCase()];
  return p === d || p.startsWith(d.endsWith(sep) ? d : d + sep);
}

/**
 * Where the path of a checkout leads when `folder` is in it, or null when it isn't. One of these is made for one
 * question about a folder, and asked of every worktree of every project it concerns.
 *
 * Resolving a path takes many times as long as looking at it, and a project can have hundreds of worktrees. So a path
 * is resolved only where it could matter: when what is there is one of the folders around this one.
 */
export function checkoutAround(folder: string, reads: PathReads): (checkout: string) => string | null {
  let around: Set<bigint | null | undefined> | undefined;
  return (checkout) => {
    around ??= new Set(upwards(folder).map(numbered));
    const number = numbered(checkout);
    if (number !== null && !around.has(number) && !around.has(null)) return null;
    const at = leads(checkout, reads);
    return under(folder, at) ? at : null;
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

/** What each entry of a list of worktrees said when it was read, and the stamp of its file then, by the list's folder. */
const lists = new Map<string, Map<string, { stamp: string; back: string }>>();
/** A file written this lately can be written again and keep its stamp, since a disk's clock moves in steps: it is read again. */
const SETTLED_MS = 2_000;

/**
 * The checkouts a repository's list of worktrees names, as they are written, each with its entry there. Reading a file
 * takes a hundred times as long as looking at it, so an entry that was read is read again only once its file changed.
 * Which entries there are, and whether one changed, is looked at each time: git rewrites an entry in place when a
 * worktree is moved, and no folder shows that.
 */
function listed(list: string): Array<{ entry: string; written: string }> {
  const [before, now] = [lists.get(list), new Map<string, { stamp: string; back: string }>()];
  const found = (attempt(() => readdirSync(list)) ?? []).flatMap((name) => {
    const entry = join(list, name);
    const file = join(entry, "gitdir");
    const at = attempt(() => statSync(file, { bigint: true }));
    const stamp = at && [at.ino, at.size, at.mtimeNs, at.ctimeNs].join(" ");
    const kept = before?.get(name);
    const back = kept && kept.stamp === stamp ? kept.back : attempt(() => readFileSync(file, "utf8").trim());
    if (stamp && back !== undefined && Date.now() - Number(at.mtimeMs) > SETTLED_MS) now.set(name, { stamp, back });
    // The .git file of a checkout, and nothing shorter: a path cut off could name a folder around everything.
    const dot = back && resolve(entry, back);
    return dot && basename(dot).toLowerCase() === ".git" ? [{ entry, written: dirname(dot) }] : [];
  });
  if (now.size) lists.set(list, now);
  else lists.delete(list);
  return found;
}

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

  /** The project of the checkout whose root is `dir`; null when `dir` holds no .git. Throws when that can't be told. */
  at(dir: string): GitProject | null {
    const dot = join(dir, ".git");
    const kind = this.isDir(dot);
    if (kind === null) return null;
    const git = this.named(dir, kind ? dot : /^gitdir: (.+)$/.exec(this.line(dot))?.[1], dot);
    if (kind && git.toLowerCase() === dot.toLowerCase()) return this.whole(git) && { worktree: dir, project: dir };
    if (this.isDir(join(git, "commondir")) !== null) return this.linked(git, dir, dot);
    return this.whole(git) && { worktree: dir, project: dir, names: git };
  }

  /** A linked worktree's project is its repository's. */
  private linked(admin: string, dir: string, dot: string): GitProject {
    const common = this.named(admin, this.line(join(admin, "commondir")), admin);
    if (dirname(admin) !== join(common, "worktrees")) throw unsure(admin);
    this.whole(common);
    // The checkout its .git folder is in, or the repository itself when that has none of its own.
    const project = basename(common).toLowerCase() === ".git" ? dirname(common) : common;
    const tied = attempt(() => this.named(admin, this.line(join(admin, "gitdir")), admin) === dot);
    return { worktree: dir, project, ...(tied ? {} : { untied: true }) };
  }

  /** Whether a folder holds what git needs of a repository. */
  repository(dir: string): boolean {
    return this.isDir(join(dir, "HEAD")) === false && this.isDir(join(dir, "objects")) === true && this.isDir(join(dir, "refs")) === true;
  }

  private whole(dir: string): true {
    if (!this.repository(dir)) throw unsure(dir);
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
