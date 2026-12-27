// Projects and the authorization records between them (docs/stage-7-design.md
// §7.3): where a session's folder belongs, which directions the user allowed
// between projects, and which pairs of sessions the user approved.
//
// Canonical paths. Every path is resolved with realpath.native, which on
// Windows follows junctions, symbolic links and subst drives, expands 8.3 short
// names, drops the \\?\ prefix and gives each component the case it has on
// disk. Paths are then compared exactly, never case-folded: in a folder with
// case sensitivity turned on, Foo and foo are two folders, and folding would
// merge them. Two spellings of one folder resolve to the same text; a spelling
// that doesn't resolve (deleted, offline, wrong case in a case-sensitive
// folder, relative or drive-relative) matches nothing. UNC paths stay UNC.
// Containment is by whole components (C:\a doesn't contain C:\ab).
//
// Which project a folder is in: the deepest boundary that contains it.
//   - A git boundary is the root of the working tree the folder is in (the
//     nearest folder above it with a .git directory or file). Its project is
//     the main repository: a linked worktree (.git file → gitdir → commondir)
//     belongs to the repository it was added from, and keeps its own root as
//     its workspace. A submodule (a .git file without commondir) and a nested
//     repository are their own projects.
//   - A registered folder is a boundary at its own root; overlapping
//     registrations resolve to the deepest one containing the folder.
//   - Between the two, the deeper wins; at the same depth the registered
//     folder wins (the user's explicit choice).
// A folder belongs to exactly one project, and directions name projects
// exactly, so a nested project never inherits its parent's directions, and a
// parent never reaches into a nested project through its own.
import { lstatSync, readFileSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, parse, resolve, sep } from "node:path";
import { randomUUID } from "node:crypto";
import { AuditLog } from "./audit.ts";
import { checkoutAround, claims, follow, type Found, gitProject, type GitReads, isRepository, isShort, under } from "./git-project.ts";
import { ProjectConsents, contactWrite } from "./project-consent.ts";
import type { Db } from "../db.ts";
import { PROJECT_COLUMNS } from "../migrations.ts";

export interface ProjectRef {
  /** The project's identity: its canonical root (for a git project, the main repository's). */
  id: string;
  kind: "git" | "folder";
}

export interface Placement {
  /** The folder's canonical path. */
  workspace: string;
  project: ProjectRef | null;
}

/** A folder's place in its project, for a decision about what changed in it (Projects.onlyPlace). */
export interface FolderPlace {
  /** The folder's canonical path. */
  folder: string;
  project: string | null;
  /** Where the project's part of the checkout the folder is in begins: the checkout's root, or the registered folder it is in when that is deeper. Null with no project. */
  root: string | null;
  /** The root of the repository's checkout the folder is in, also when that is above a registered folder. Null in none. */
  repository: string | null;
}

/** Where a folder is now, for the Team rules (docs/adr/0007-team-coordination-loop.md): Projects.whereNow. */
export interface Whereabouts {
  /** The folder itself, by where its path leads (git-project.ts, `leads`). Null when there is none, or it isn't known. */
  folder: string | null;
  /** The strict lookup's answer, as Projects.projectNow gives it: null for no project, undefined when it can't be told. */
  project: string | null | undefined;
  /** The projects the folder may belong to: the ordinary placement's answer and the strict one's, which are nearly always the same. */
  projects: readonly string[];
  /**
   * Whether another project claims the folder all the same, from its own side: by its list of worktrees, or by
   * `counted`, that the last turn counted for the folder was counted there. A project the owner unregistered, or whose
   * folder is gone, claims nothing.
   */
  claimedBy(project: string, counted?: boolean): boolean;
  /**
   * Whether another project lies between the folder and `around`, a folder it is inside, also by where its path leads.
   * What is known of `around` says nothing of the folder then.
   */
  apart(around: string): boolean;
}

export interface FsDeps {
  directoryId?: (path: string) => string | null;
  realpath?: (p: string) => string;
  isDir?: (p: string) => boolean | null;
  read?: (p: string) => string | null;
}

const defaultRealpath = (p: string) => realpathSync.native(p);
const defaultIsDir = (p: string) => {
  try {
    const st = statSync(p, { throwIfNoEntry: false });
    return st ? st.isDirectory() : null;
  } catch {
    return null;
  }
};
const strictRead = (p: string) => {
  try {
    return readFileSync(p, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT" && basename(p) === "commondir") return null;
    throw e;
  }
};
const defaultRead = (p: string) => {
  try {
    return readFileSync(p, "utf8");
  } catch {
    return null;
  }
};

/**
 * Only a drive's full path (C:\...) or a UNC one (\\server\share, \\?\...). "C:" and "C:foo" are relative to that
 * drive's current folder, and "\foo" to the current drive: they are refused.
 */
const isFullPath = (p: string) => !p.includes("\0") && isAbsolute(p) && (/^[a-zA-Z]:[\\/]/.test(p) || /^[\\/]{2}[^\\/]/.test(p));

/** A folder's canonical path, or null when it isn't an absolute path that resolves. */
export function canonicalPath(p: unknown, realpath: (p: string) => string = defaultRealpath): string | null {
  if (typeof p !== "string" || !isFullPath(p)) return null;
  let real: string;
  try {
    real = realpath(p);
  } catch {
    return null;
  }
  if (real.startsWith("\\\\?\\UNC\\")) real = "\\" + real.slice(7);
  else if (real.startsWith("\\\\?\\")) real = real.slice(4);
  real = real.replace(/^([a-z]):/, (_, d: string) => `${d.toUpperCase()}:`);
  // No trailing separator, except a drive's root (C:\) or a share's (\\server\share\ stays \\server\share).
  while (real.length > 3 && (real.endsWith("\\") || real.endsWith("/"))) real = real.slice(0, -1);
  return real;
}

/** Whether canonical `child` is canonical `root` or inside it, by whole components. */
export function within(child: string, root: string): boolean {
  if (child === root) return true;
  const prefix = root.endsWith(sep) || root.endsWith("/") ? root : root + sep;
  return child.startsWith(prefix);
}

const shortKey = (parent: string, name: string) => join(parent, name).toLowerCase();

const depth = (p: string) => p.split(/[\\/]+/).filter(Boolean).length;

/** The git boundary of a canonical folder: its working tree's root and its project's root; null outside git. */
export function gitBoundary(folder: string, deps: FsDeps = {}, strict = false): { worktree: string; project: string } | null {
  const realpath = deps.realpath ?? defaultRealpath;
  const isDir = deps.isDir ?? defaultIsDir;
  const read = deps.read ?? defaultRead;
  for (let dir = folder; ; dir = dirname(dir)) {
    const dotGit = join(dir, ".git");
    const kind = isDir(dotGit);
    if (kind === true) return { worktree: dir, project: dir };
    if (kind === false) {
      // A .git file: "gitdir: <path>", for a linked worktree or a submodule.
      const m = /^gitdir:\s*(.+?)\s*$/m.exec(read(dotGit) ?? "");
      const gitDir = m ? canonicalPath(resolve(dir, m[1]), realpath) : null;
      if (gitDir) {
        const common = read(join(gitDir, "commondir"));
        if (common === null) return { worktree: dir, project: dir }; // a submodule: its own repository
        const commonDir = canonicalPath(resolve(gitDir, common.trim()), realpath);
        // A bare main repository is its common dir itself; otherwise the folder holding .git.
        if (commonDir) return { worktree: dir, project: basename(commonDir).toLowerCase() === ".git" ? dirname(commonDir) : commonDir };
      }
      if (strict) throw Error("Git boundary unavailable");
      // An unreadable or broken .git file names no repository: keep looking above it.
    }
    if (dirname(dir) === dir) return null;
  }
}

/** Every project the ledger names. One that was opened at an earlier version lacks the tables made since: it names none in them. */
function named(db: Db): string[] {
  const there = new Set(
    db
      .prepare("SELECT name FROM sqlite_schema WHERE type = 'table'")
      .all()
      .map((t) => String(t.name)),
  );
  const each = PROJECT_COLUMNS.flatMap(([table, column, key]) =>
    there.has(table) ? [`SELECT ${key ? `json_extract(${column}, '${key}')` : column} AS id FROM ${table}`] : [],
  );
  return db
    .prepare(`SELECT id FROM (${each.join(" UNION ")}) WHERE id <> ''`)
    .all()
    .map((r) => String(r.id));
}

/** Whether nothing is at a path any more, on a drive that is there. A drive or share that isn't says nothing about it. */
function isGone(path: string): boolean {
  try {
    const at = (p: string) => lstatSync(p, { throwIfNoEntry: false });
    return !at(path) && !!at(parse(path).root);
  } catch {
    return false;
  }
}

const RESOLVE_CACHE_MS = 10_000;
const RESOLVE_CACHE_MAX = 500;
const LONG_NAMES_MAX = 500;

export class Projects {
  onUnregister?: (project: string) => void;
  readonly consents: ProjectConsents;
  private readonly db: Db;
  private readonly deps: FsDeps;
  private readonly cache = new Map<string, { at: number; placement: Placement | null }>();
  /** The long name each short 8.3 one was last seen to stand for, by the folder it is in and that name. */
  private readonly longNames = new Map<string, string>();

  constructor(db: Db, deps: FsDeps = {}) {
    this.db = db;
    this.deps = deps;
    this.consents = new ProjectConsents(db, this, deps.directoryId);
  }

  private canonical(p: unknown) {
    const at = canonicalPath(p, this.deps.realpath ?? defaultRealpath);
    if (at && (p as string).includes("~")) this.learn(p as string);
    return at;
  }

  /**
   * Remembers what the short 8.3 names in a path that resolves stand for, each time it does. Only the folder itself
   * can say, so once it doesn't answer, or is gone, nothing else ties its short name to its long one.
   */
  private learn(path: string): void {
    const canonical = (p: string) => canonicalPath(p, this.deps.realpath ?? defaultRealpath);
    for (let at = resolve(path); dirname(at) !== at; at = dirname(at)) {
      if (!isShort(basename(at))) continue;
      const [own, parent] = [canonical(at), canonical(dirname(at))];
      // A link leads elsewhere: that isn't its own long name.
      if (!own || !parent || dirname(own) !== parent) continue;
      const key = shortKey(parent, basename(at));
      this.longNames.delete(key);
      this.longNames.set(key, basename(own));
      if (this.longNames.size > LONG_NAMES_MAX) this.longNames.delete(this.longNames.keys().next().value as string);
    }
  }

  // --- registered folders ---

  /** Registers a folder as a project, by its canonical path. */
  register(folder: unknown, now = Date.now()): { ok: true; root: string } | { ok: false; reason: string } {
    const root = this.canonical(folder);
    if (!root) return { ok: false, reason: "That folder doesn't exist, or isn't a full path." };
    if (this.isDir(root) !== true) return { ok: false, reason: "That isn't a folder." };
    this.db.prepare("INSERT OR IGNORE INTO agent_project_folders (root, display, created_at) VALUES (?, ?, ?)").run(root, String(folder), now);
    this.cache.clear();
    return { ok: true, root };
  }

  /** Removes a registration, named by its root or any spelling that still resolves to it. */
  unregister(folder: string): boolean {
    const roots = [...new Set([folder, this.canonical(folder)].filter((r): r is string => !!r))];
    let removed = false;
    contactWrite(this.db, () => {
      for (const root of roots) {
        if (this.db.prepare("SELECT 1 FROM agent_project_folders WHERE root=?").get(root)) this.onUnregister?.(root);
        this.consents.unregister(root);
        if (!Number(this.db.prepare("DELETE FROM agent_project_folders WHERE root = ?").run(root).changes)) continue;
        removed = true;
        // With a run open there, storage has now recorded that the owner did this. A repository is that project still.
        if (this.ownProject(root)) this.db.prepare("DELETE FROM agent_projects_unregistered WHERE root = ?").run(root);
      }
    });
    this.cache.clear();
    return removed;
  }

  registered(): Array<{ root: string; display: string; createdAt: number }> {
    return (this.db.prepare("SELECT root, display, created_at FROM agent_project_folders ORDER BY root").all() as any[]).map((r) => ({
      root: r.root,
      display: r.display,
      createdAt: r.created_at,
    }));
  }

  private isDir(p: string) {
    return (this.deps.isDir ?? defaultIsDir)(p);
  }

  // --- placement ---

  /** A folder's canonical path and project (cached briefly); null when the folder doesn't resolve. */
  place(folder: string | null | undefined, now = Date.now()): Placement | null {
    if (!folder) return null;
    const hit = this.cache.get(folder);
    if (hit && now - hit.at < RESOLVE_CACHE_MS) return hit.placement;
    const placement = this.placeUncached(folder);
    if (this.cache.size >= RESOLVE_CACHE_MAX) this.cache.delete(this.cache.keys().next().value as string);
    this.cache.set(folder, { at: now, placement });
    return placement;
  }

  // Consent must never fall through an unreadable nested boundary to an enclosing grant.
  contactProject(folder: string): ProjectRef | null {
    return this.contactPlacement(folder)?.project ?? null;
  }

  contactPlacement(folder: string): Placement | null {
    try {
      return this.placeUncached(folder, true);
    } catch {
      return null;
    }
  }

  /**
   * The id of the project a folder is in now, for the Team rules (docs/adr/0007-team-coordination-loop.md): null when
   * there is no folder or it is in no project, undefined when that can't be told. That is never "no project", nor the
   * project around it, nor one of its own: a folder that doesn't answer, or git files that can't be read or make no
   * sense (src/messaging/git-project.ts), where `place` may name another. Read now: `place`'s short memory isn't used
   * or changed. A caller must decide what undefined means for it, and not by treating it as null. What holds a
   * project's sessions asks `whereNow`, since a folder can belong to a project this doesn't name.
   */
  projectNow(folder: string | null): string | null | undefined {
    return folder ? this.findNow(folder).project : null;
  }

  /**
   * Every project a folder may belong to now, and which others claim it. Read now, like `projectNow`, and once. A
   * folder that isn't known at all (undefined) may be in any project that exists. A folder's short 8.3 name and its
   * long one are the same folder, also when it doesn't answer, as long as this engine once saw it do so.
   */
  whereNow(folder: string | null | undefined): Whereabouts {
    if (folder === undefined) return { folder: null, project: undefined, projects: [], claimedBy: (project) => this.stands(project), apart: () => false };
    if (!folder) return { folder: null, project: null, projects: [], claimedBy: () => false, apart: () => false };
    return this.whereabouts(folder, this.findNow(folder));
  }

  /**
   * Where a folder's path leads now, the same for every name of one folder: its short 8.3 one, its long one and a link
   * to it. `whereNow` gives this as the folder. What isn't a full path stays as it is written.
   */
  leadsTo(folder: string): string {
    return isFullPath(folder) ? follow(resolve(folder), this.reads()).path : folder;
  }

  /** `whereNow`, from what the strict lookup found. */
  private whereabouts(folder: string, found: Found): Whereabouts {
    const reads = this.reads();
    const { path: at, told } = follow(resolve(folder), reads);
    const around = checkoutAround(at, reads);
    let nearest: string | null | undefined;
    const apart = (around: string) => {
      if (nearest === undefined) nearest = this.nearest(at);
      return nearest !== null && !under(around, nearest);
    };
    return {
      folder: at,
      project: found.project,
      projects: [...new Set([found.project, this.ordinary(folder)].filter((p) => typeof p === "string"))],
      // By a short name that doesn't resolve and was never seen to, it isn't known at all either.
      claimedBy: (project, counted = false) => (counted || !told || claims(project, at, found, apart, reads, around)) && this.stands(project),
      apart,
    };
  }

  /**
   * The root of the nearest project around a folder: the deepest registered folder, whether or not it can be read now,
   * or the checkout the rest of the app finds, whether or not its repository is whole. Null when there is none.
   */
  private nearest(folder: string): string | null {
    let nearest: string | null = null;
    for (const { root } of this.registered()) if (under(folder, root) && (!nearest || depth(root) > depth(nearest))) nearest = root;
    try {
      const git = gitBoundary(folder, this.deps);
      if (git && (!nearest || depth(git.worktree) > depth(nearest))) nearest = git.worktree;
    } catch {
      // Nothing can be said of what is there: the registered folder is what is known.
    }
    return nearest;
  }

  private ordinary(folder: string): string | undefined {
    try {
      return this.placeUncached(folder)?.project?.id;
    } catch {
      return undefined;
    }
  }

  /** The strict lookup. */
  private findNow(folder: string): Found {
    const untold = { project: undefined, root: undefined };
    const workspace = this.canonical(folder);
    if (!workspace) return untold;
    let registered: string | null = null;
    for (const { root } of this.registered()) {
      if (!within(workspace, root)) continue;
      if (this.canonical(root) !== root) return untold;
      if (!registered || depth(root) > depth(registered)) registered = root;
    }
    // Nothing above the deepest registered folder can change the answer, so nothing there is read.
    const git = gitProject(workspace, registered, this.reads());
    if (git && (!registered || depth(git.worktree) > depth(registered))) return { ...git, root: git.worktree };
    return { project: registered, root: registered };
  }

  /**
   * `projectNow`, for what a session is given or shown on account of its project (a team leader's view, a plan it
   * proposes), or told of it: undefined also when another project may be the folder's (`whereNow`). A worktree whose
   * .git file is gone reads as part of the project around it, or as in none, and only its own project's list of
   * worktrees says otherwise. Asked of every project the ledger names (PROJECT_COLUMNS, src/migrations.ts); of one
   * it has never heard of, nothing can be asked.
   */
  onlyProject(folder: string | null): string | null | undefined {
    return folder ? this.onlyFound(folder)?.project : null;
  }

  /** `onlyProject`, with where in its project's checkout the folder is, from the same reading. Undefined when that can't be told. */
  onlyPlace(folder: string): FolderPlace | undefined {
    const found = this.onlyFound(folder);
    const at = found && this.canonical(folder);
    if (!found || !at) return undefined;
    // What is above a registered folder says nothing of its project, but a path is judged from the repository's root.
    return { folder: at, project: found.project, root: found.root, repository: gitBoundary(at, this.deps)?.worktree ?? null };
  }

  private onlyFound(folder: string): { project: string | null; root: string | null } | undefined {
    const found = this.findNow(folder);
    const { project, root = null } = found;
    if (project === undefined) return undefined;
    // Found at the folder itself, by a registration or by a .git that is whole and tied to it: nothing was passed over
    // (claims, git-project.ts). That is most sessions, and a project's list of worktrees can be long.
    if (root !== null && root === this.canonical(folder) && !found.names && !found.untied) return { project, root };
    const where = this.whereabouts(folder, found);
    if (where.projects.some((id) => id !== project)) return undefined;
    // A .git that names another project's own repository makes its folder a project apart, as git has it. It may also be
    // that project's worktree with its path cut off, and here that is enough not to tell.
    const itsOwn = (id: string) => found.names !== undefined && this.canonical(join(id, ".git")) === found.names;
    return named(this.db).some((id) => id !== project && isFullPath(id) && (itsOwn(id) || where.claimedBy(id))) ? undefined : { project, root };
  }

  /**
   * Whether a project the ledger names still exists. It is gone only by what someone did on purpose: the owner
   * unregistered it, or its folder isn't there any more, also when a link to another is there instead. A folder that
   * is there without the .git that made it a project, or with one that is damaged, only can't be read.
   */
  private stands(project: string): boolean {
    const at = this.canonical(project);
    if (at && at.toLowerCase() !== project.toLowerCase()) return false;
    if (this.ownProject(project)) return true;
    return !this.db.prepare("SELECT 1 FROM agent_projects_unregistered WHERE root = ?").get(project) && !isGone(project);
  }

  /** Whether a folder is a project of its own now: registered, or by its repository. Undefined when that can't be told. */
  private ownProject(root: string): boolean | undefined {
    const now = this.findNow(root).project;
    return now === undefined ? undefined : now === root || isRepository(root, this.reads());
  }

  private reads(): GitReads {
    return {
      canonical: (p) => this.canonical(p),
      isDir: this.deps.isDir,
      read: this.deps.read,
      longName: (parent, short) => this.longNames.get(shortKey(parent, short)),
    };
  }

  /** Common metadata for an ordinary repository or a submodule with a gitdir file. */
  commonDirectory(root: string): string | null {
    try {
      const dot = join(root, ".git");
      if (this.isDir(dot) === true) return this.canonical(dot);
      const pointer = (this.deps.read ?? defaultRead)(dot)?.match(/^gitdir:\s*(.+?)\s*$/m);
      if (!pointer) return null;
      const dir = this.canonical(resolve(root, pointer[1]));
      if (!dir) return null;
      const common = (this.deps.read ?? strictRead)(join(dir, "commondir"));
      return common === null ? dir : this.canonical(resolve(dir, common.trim()));
    } catch {
      return null;
    }
  }

  placeUncached(folder: string, strict = false): Placement | null {
    const workspace = this.canonical(folder);
    if (!workspace) return null;
    // The deepest registered folder containing it. A registration is canonicalized again when matched: one that no
    // longer resolves to itself (deleted, offline, replaced by a link) matches nothing.
    let registered: string | null = null;
    for (const { root } of this.registered()) {
      if (within(workspace, root) && (!registered || depth(root) > depth(registered))) {
        if (this.canonical(root) === root) registered = root;
        else if (strict) return null;
      }
    }
    const git = gitBoundary(
      workspace,
      strict
        ? {
            ...this.deps,
            isDir: this.deps.isDir ?? ((p) => statSync(p, { throwIfNoEntry: false })?.isDirectory() ?? null),
            read: this.deps.read ?? strictRead,
          }
        : this.deps,
      strict,
    );
    if (git && (!registered || depth(git.worktree) > depth(registered))) return { workspace, project: { id: git.project, kind: "git" } };
    return { workspace, project: registered ? { id: registered, kind: "folder" } : null };
  }

  // --- directions between projects ---

  /** Lets sessions in `from` start messages to sessions in `to`; `replies` lets `to` answer within those exchanges. */
  allow(from: string, to: string, replies = true, now = Date.now()): boolean {
    if (!from || !to || from === to) return false;
    this.db
      .prepare(
        `INSERT INTO agent_project_directions (from_project, to_project, replies, created_at) VALUES (?, ?, ?, ?)
         ON CONFLICT (from_project, to_project) DO UPDATE SET replies = excluded.replies`,
      )
      .run(from, to, replies ? 1 : 0, now);
    return true;
  }

  removeDirection(from: string, to: string): boolean {
    return Number(this.db.prepare("DELETE FROM agent_project_directions WHERE from_project = ? AND to_project = ?").run(from, to).changes) > 0;
  }

  directions(): Array<{ from: string; to: string; replies: boolean; createdAt: number }> {
    return (this.db.prepare("SELECT * FROM agent_project_directions ORDER BY from_project, to_project").all() as any[]).map((r) => ({
      from: r.from_project,
      to: r.to_project,
      replies: r.replies === 1,
      createdAt: r.created_at,
    }));
  }

  /**
   * Project authorization for starting a message from a session in `from` to one in `to`: the same project, or a
   * direction the user allowed. A session without a project has no automatic peers. Read from the ledger each time,
   * so a removed direction stops the next check.
   */
  reaches(from: ProjectRef | null, to: ProjectRef | null): boolean {
    if (!from || !to) return false;
    if (from.id === to.id) return true;
    return !!this.db.prepare("SELECT 1 FROM agent_project_directions WHERE from_project = ? AND to_project = ?").get(from.id, to.id);
  }

  /**
   * Whether a session in `replier` may answer, inside an exchange, a session in `starter` that wrote to it: the
   * same project, a direction back (`replier → starter`), or the direction `starter → replier` with `replies` on.
   */
  repliesReach(replier: ProjectRef | null, starter: ProjectRef | null): boolean {
    if (this.reaches(replier, starter)) return true;
    if (!replier || !starter) return false;
    return !!this.db.prepare("SELECT 1 FROM agent_project_directions WHERE from_project = ? AND to_project = ? AND replies = 1").get(starter.id, replier.id);
  }

  // --- pair approvals ---

  /** Approves an unordered pair of sessions ("<agent>:<id>"). Never grants project authorization. */
  approvePair(a: string, b: string, now = Date.now()): boolean {
    const pair = orderedPair(a, b);
    if (!pair) return false;
    return contactWrite(this.db, () => {
      this.db.prepare("DELETE FROM agent_pair_manual WHERE session_a=? AND session_b=?").run(...pair);
      this.db.prepare("INSERT OR IGNORE INTO agent_pair_approvals (session_a, session_b, created_at) VALUES (?, ?, ?)").run(...pair, now);
      new AuditLog(this.db).record({ kind: "user" }, "approve-pair", pair.join(" "), "approved", null, now);
      return true;
    });
  }

  revokePair(a: string, b: string, now = Date.now()): boolean {
    const pair = orderedPair(a, b);
    if (!pair) return false;
    return contactWrite(this.db, () => {
      this.db.prepare("DELETE FROM agent_pair_approvals WHERE session_a=? AND session_b=?").run(...pair);
      this.db.prepare("INSERT OR REPLACE INTO agent_pair_manual(session_a,session_b,created_at,revision) VALUES (?,?,?,?)").run(...pair, now, randomUUID());
      new AuditLog(this.db).record({ kind: "user" }, "ask-again", pair.join(" "), "manual", null, now);
      return true;
    });
  }

  manualRevision(a: string, b: string): string | null {
    const pair = orderedPair(a, b);
    return pair
      ? ((this.db.prepare("SELECT revision FROM agent_pair_manual WHERE session_a=? AND session_b=?").get(...pair)?.revision as string) ?? null)
      : null;
  }

  manualPairs() {
    return this.db.prepare("SELECT session_a AS a,session_b AS b,created_at AS createdAt FROM agent_pair_manual ORDER BY created_at").all();
  }

  pairApproved(a: string, b: string): boolean {
    const pair = orderedPair(a, b);
    return !!pair && !!this.db.prepare("SELECT 1 FROM agent_pair_approvals WHERE session_a = ? AND session_b = ?").get(...pair);
  }

  pairs(): Array<{ a: string; b: string; createdAt: number }> {
    return (this.db.prepare("SELECT * FROM agent_pair_approvals ORDER BY session_a, session_b").all() as any[]).map((r) => ({
      a: r.session_a,
      b: r.session_b,
      createdAt: r.created_at,
    }));
  }
}

const SESSION = /^[\w-]{1,40}:[\w-]{1,128}$/;

function orderedPair(a: string, b: string): [string, string] | null {
  if (!SESSION.test(a) || !SESSION.test(b) || a === b) return null;
  return a < b ? [a, b] : [b, a];
}
