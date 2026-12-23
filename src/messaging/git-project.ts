// Which Git project a folder is in, for a decision that must not be wrong: Projects.projectNow, which the Team rules
// ask (docs/adr/0007-team-coordination-loop.md). A pause or a turn limit holds a project's sessions, so a worktree
// taken for a project of its own, or for no project, would pass both.
//
// Git's files must make sense here, not only be readable. A file can be empty, cut off, half written or name some
// other folder that exists. Whatever they hold, the answer is the project the folder is truly in, or this throws:
//   - A .git folder is a repository only with what git itself needs of one: HEAD, objects and refs.
//   - A .git file, commondir and gitdir each hold one line that isn't blank. A .git file's starts with "gitdir: ", as
//     git requires. What the line names is never enough by itself, since a line cut off names something else:
//   - A linked worktree is tied both ways: its administrative folder is directly under the repository's worktrees
//     folder, the folder's commondir names that repository, and its gitdir names this .git file back.
//   - A Git folder without a commondir is a submodule's, or one kept elsewhere (git init --separate-git-dir). It is
//     this checkout's own when its core.worktree names this folder. Git sets that for every submodule, but not for a
//     folder kept elsewhere: nothing in such a folder says whose it is, so it can't be told until the owner sets it.
//   - A link where .git should be, or a folder inside a repository that has no checkout there, can't be told.
//
// `gitBoundary` (projects.ts) is what everything else goes by, and is unchanged: it takes some of these for a project
// of their own, or looks further up. For a checkout that is whole, both name the same project.
import { lstatSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, dirname, join, resolve, sep } from "node:path";

export interface GitProject {
  /** The checkout's root: the folder that holds its .git. */
  worktree: string;
  /** Its project's id, as gitBoundary gives it. */
  project: string;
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

/** A folder, a file, or nothing. A link is none of them: what it names may be another repository's. */
function entry(path: string): boolean | null {
  const found = lstatSync(path, { throwIfNoEntry: false });
  if (!found) return null;
  if (!found.isDirectory() && !found.isFile()) throw unsure(path);
  return found.isDirectory();
}

/** The project of the checkout a canonical folder is in, looking no higher than `stop`. Null when it is in none. Throws when that can't be told. */
export function gitProject(folder: string, stop: string | null, reads: GitReads): GitProject | null {
  const git = new Reading(reads);
  for (let dir = folder; dir !== stop; dir = dirname(dir)) {
    const project = git.at(dir);
    if (project) return { worktree: dir, project };
    if (dirname(dir) === dir) break;
  }
  return null;
}

/**
 * Whether a folder whose project can't be told may be in this one, as far as that project's own side says: the folder
 * is inside it, or in a checkout its list of worktrees names, or in one whose .git file names an entry of that list.
 * What can't be read says nothing here. A path that doesn't resolve now is compared as it is written.
 */
export function mayBeCheckoutOf(folder: string, project: string, canonical: GitReads["canonical"]): boolean {
  const forms = (path: string) => [canonical(path), resolve(path)].flatMap((p) => (p === null ? [] : [p.toLowerCase()]));
  const inside = (path: string, dir: string) => forms(path).some((p) => forms(dir).some((d) => p === d || p.startsWith(d.endsWith(sep) ? d : d + sep)));
  if (inside(folder, project)) return true;
  const own = join(project, ".git");
  const list = join(attempt(() => statSync(own).isDirectory()) ? own : project, "worktrees");
  for (const name of attempt(() => readdirSync(list)) ?? []) {
    const back = attempt(() => readFileSync(join(list, name, "gitdir"), "utf8").trim());
    // The .git file of a checkout, and nothing shorter: a path cut off could name a folder around everything.
    const dot = back && resolve(join(list, name), back);
    if (dot && basename(dot).toLowerCase() === ".git" && inside(folder, dirname(dot))) return true;
  }
  for (let dir = resolve(folder); ; dir = dirname(dir)) {
    const dot = join(dir, ".git");
    if (attempt(() => lstatSync(dot))) {
      const named = /gitdir:\s*(\S.*)/.exec(attempt(() => readFileSync(dot, "utf8")) ?? "")?.[1];
      return !!named && inside(resolve(dir, named.trim()), list);
    }
    if (dirname(dir) === dir) return false;
  }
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

  /** The project of the checkout whose root is `dir`; null when `dir` holds no .git. */
  at(dir: string): string | null {
    const dot = join(dir, ".git");
    const kind = this.isDir(dot);
    if (kind === null) {
      // A Git folder itself, with no checkout here. A checkout's own .git is found from the folder that holds it.
      if (basename(dir).toLowerCase() !== ".git" && this.repository(dir)) throw unsure(dir);
      return null;
    }
    if (kind) return this.whole(dot) && dir;
    const own = this.named(dir, /^gitdir: (.+)$/.exec(this.line(dot))?.[1], dot);
    return this.isDir(join(own, "commondir")) === null ? this.ownFolder(own, dir) : this.linked(own, dot);
  }

  /** A linked worktree's project: its repository's checkout, or the repository itself when that has none of its own. */
  private linked(admin: string, dot: string): string {
    const common = this.named(admin, this.line(join(admin, "commondir")), admin);
    if (dirname(admin) !== join(common, "worktrees")) throw unsure(admin);
    if (this.named(admin, this.line(join(admin, "gitdir")), admin) !== dot) throw unsure(admin);
    this.whole(common);
    return basename(common).toLowerCase() === ".git" ? dirname(common) : common;
  }

  /** A checkout whose Git folder is kept elsewhere is a project of its own, once that folder names it back. */
  private ownFolder(own: string, dir: string): string {
    this.whole(own);
    const more = join(own, "config.worktree");
    const config = this.text(join(own, "config")) + (this.isDir(more) === null ? "" : `\n${this.text(more)}`);
    if (this.named(own, coreWorktree(config), own) !== dir) throw unsure(own);
    return dir;
  }

  /** Whether a folder holds what git needs of a repository. */
  private repository(dir: string): boolean {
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

  private text(file: string): string {
    const text = this.read(file);
    if (text === null) throw unsure(file);
    return text;
  }

  /** What a file of one line says. Cut off, it names something else, which the ties above then refuse. */
  private line(file: string): string {
    const said = /^([^\r\n]*[^\s][^\r\n]*)[\r\n]*$/.exec(this.text(file))?.[1];
    if (!said) throw unsure(file);
    return said;
  }
}

/**
 * core.worktree in a git config file's text: the last one counts. It reads what git writes, not all a config can say.
 * A value read wrongly names some other folder, and the caller then can't tell.
 */
function coreWorktree(text: string): string | undefined {
  let found: string | undefined;
  let core = false;
  for (const row of text.split(/\r?\n/)) {
    const section = /^\s*\[([^\]]*)\](.*)$/.exec(row);
    if (section) core = section[1]!.trim().toLowerCase() === "core";
    const value = core && /^\s*worktree\s*=\s*(.*)$/i.exec(section ? section[2]! : row)?.[1];
    // Quotes may hold a comment's sign; a backslash takes the next character as it is.
    if (value)
      found = value
        .match(/^(?:"(?:[^"\\]|\\.)*"|\\.|[^"\\#;])*/)![0]
        .trim()
        .replace(/\\(.)|"/g, "$1");
  }
  return found;
}
