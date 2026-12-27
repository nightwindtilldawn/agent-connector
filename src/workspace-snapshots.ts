// Snapshots of a workspace's files, to see what a turn really changed however
// it changed them (edit tools, shell commands, scripts, git). Each workspace
// gets a "shadow" git store of its own in Agent Connector's data folder
// (snapshots/<hash>), with its own index: the project's own .git, index and
// files are never touched. A snapshot is `git add -A` + `git write-tree`
// into that store (only changed files are read again; ~80 ms on a small
// project); two snapshots compare with git's own diff (renames, binaries,
// deletions, exact line counts). Older snapshot data is dropped regularly:
// only the latest state of each workspace is kept, as the next turn's start.
//
// Skipped: what the project's .gitignore ignores, plus dependency folders,
// build output, secrets (.env*), logs and large binary types (below), and
// whole workspaces that are a drive, a home folder or one of its top folders,
// or too large (over MAX_FILES).
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, renameSync, rmdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, parse, relative, resolve, sep } from "node:path";
import { linkedWorktreeOf, repositoryAt, repositoryOf, sameFile } from "./messaging/git-project.ts";

const MAX_FILES = 20_000;
/** How long one git command of a snapshot may take. */
export const SNAPSHOT_MS = 30_000;
/**
 * How long the lock on a store's index must have been seen, unchanged, before it can be taken for a leftover: twice
 * what one git command of a snapshot may take, so the lock of a command that is within its time is never moved.
 */
export const STALE_LOCK_MS = 2 * SNAPSHOT_MS;
/** How long git may take to say which worktrees a repository has. Past that a snapshot is taken as before, with none left out. */
const WORKTREES_MS = 5_000;
/** Per file and in all, how much diff text a turn keeps for the page. */
const PATCH_FILE_LIMIT = 30_000;
const PATCH_TOTAL_LIMIT = 300_000;

/** Folders no snapshot takes in, wherever they stand: dependencies, build output and caches. */
export const SKIPPED_FOLDERS = [
  "node_modules/",
  "bower_components/",
  "vendor/bundle/",
  ".venv/",
  "venv/",
  "__pycache__/",
  ".tox/",
  ".mypy_cache/",
  ".pytest_cache/",
  "dist/",
  "build/",
  "out/",
  "target/",
  ".next/",
  ".nuxt/",
  ".svelte-kit/",
  ".turbo/",
  ".parcel-cache/",
  ".cache/",
  "coverage/",
  ".gradle/",
];

const EXCLUDE = [
  ...SKIPPED_FOLDERS,
  ".env",
  ".env.*",
  "*.pem",
  "*.key",
  "*.pfx",
  "*.p12",
  "id_rsa*",
  "*.log",
  "*.zip",
  "*.7z",
  "*.rar",
  "*.tar",
  "*.gz",
  "*.iso",
  "*.exe",
  "*.dll",
  "*.so",
  "*.dylib",
  "*.msi",
  "*.dmg",
  "*.mp4",
  "*.mov",
  "*.mkv",
  "*.avi",
  "*.mp3",
  "*.wav",
  "*.psd",
  "*.sqlite",
  "*.sqlite-*",
  "*.db",
  "*.db-*",
  "*.parquet",
  "*.onnx",
  "*.safetensors",
  "*.bin",
  "*.pt",
  "*.ckpt",
].join("\n");

export interface FileChange {
  path: string;
  /** A rename's earlier path. */
  old?: string;
  /** Added, Modified, Deleted, Renamed (git's letters). */
  status: "A" | "M" | "D" | "R";
  /** Exact line counts; undefined for a binary file. */
  added?: number;
  removed?: number;
  binary: boolean;
  /** The file's diff, clipped to a size the page can show (and `clipped` says so). */
  patch?: string;
  clipped?: boolean;
}

/** Why a workspace isn't tracked, or undefined when it can be. */
export function untrackable(cwd: string | null | undefined): string | undefined {
  if (!cwd) return "no folder";
  const dir = resolve(cwd);
  try {
    if (!statSync(dir).isDirectory()) return "not a folder";
  } catch {
    return "folder not found";
  }
  const lower = dir.toLowerCase().replace(/[\\/]+$/, "");
  const home = homedir().toLowerCase();
  if (
    parse(dir)
      .root.toLowerCase()
      .replace(/[\\/]+$/, "") === lower
  )
    return "a whole drive";
  if (lower === home) return "the home folder";
  if (["documents", "desktop", "downloads", "onedrive", "appdata", "pictures", "videos", "music"].some((f) => lower === join(home, f).toLowerCase()))
    return "a top-level folder of home";
  return undefined;
}

function run(args: string[], env: Record<string, string>, maxBuffer = 50 * 1024 * 1024, input?: string): Promise<string> {
  return new Promise((ok, fail) => {
    const child = execFile(
      "git",
      ["-c", "core.autocrlf=false", "-c", "core.safecrlf=false", "-c", "core.quotepath=off", ...args],
      { env: { ...process.env, ...env }, maxBuffer, timeout: SNAPSHOT_MS, windowsHide: true },
      (error, stdout) => (error ? fail(error) : ok(stdout)),
    );
    if (input !== undefined) {
      // Git may be gone before it has read it all: the command's own failure says so.
      child.stdin?.on("error", () => {});
      child.stdin?.end(input);
    }
  });
}

/**
 * The linked worktrees of a folder's own repository that lie inside the folder, each by its path from it. Git's own
 * list says which they are (`git worktree list`), whatever they are called and wherever in the folder they stand. Their
 * files are those of another checkout, which has snapshots of its own.
 *
 * One counts only while it is there: git keeps the record of a worktree whose folder was removed by hand (it calls
 * it prunable, unless something with a .git stands there), and the folder may hold the project's own files again, or
 * a submodule or a clone. So a record git doubts is left out, and so is a place that isn't a linked worktree of this
 * very repository now (`linkedWorktreeOf`). None where the folder is in no repository, git can't say (one from
 * before 2.36 has no way to name a path as it is), or that takes too long: the snapshot is then taken as it always was.
 */
export function nestedWorktrees(cwd: string, ms = WORKTREES_MS): Promise<string[]> {
  const root = resolve(cwd);
  // The folder's own repository, never the store a snapshot is taken into.
  const env = { ...process.env, GIT_DIR: undefined, GIT_WORK_TREE: undefined, GIT_INDEX_FILE: undefined, GIT_COMMON_DIR: undefined };
  return new Promise((done) =>
    execFile("git", ["worktree", "list", "--porcelain", "-z"], { cwd: root, env, timeout: ms, windowsHide: true }, (error, out) => {
      if (error) return done([]);
      // One record for each worktree, its lines ended by a NUL and the record by one more. The first is the main one.
      const records = out
        .split("\0\0")
        .map((record) => record.split("\0").filter(Boolean))
        .flatMap((lines) => {
          const at = lines.find((line) => line.startsWith("worktree "))?.slice(9);
          return at ? [{ at: resolve(at), lines }] : [];
        });
      const main = records[0];
      // Git names the main one by its repository's folder, less a last ".git": a checkout's root, or, for a bare
      // repository and for one kept elsewhere (a submodule's), the repository's own folder.
      const own = main ? (main.lines.includes("bare") ? main.at : (repositoryOf(main.at) ?? repositoryAt(main.at))) : null;
      if (!own) return done([]);
      const inside = records.flatMap(({ at, lines }) => {
        if (lines.some((line) => line === "prunable" || line.startsWith("prunable "))) return [];
        const path = relative(root, at);
        if (!path || path === ".." || path.startsWith(`..${sep}`) || isAbsolute(path)) return [];
        // What stands there is this repository's worktree: git keeps a record while any checkout's .git is there.
        const of = linkedWorktreeOf(at);
        return of && sameFile(of, own) ? [path.replaceAll("\\", "/")] : [];
      });
      done([...new Set(inside)].sort());
    }),
  );
}

/**
 * What was found of the lock on a store's index. Git writes `<index>.lock` while it changes the index and takes it
 * away when it is done. One stays behind when git is ended in the middle: the engine stopped, or the command ran out
 * of time. Every later snapshot of that folder then fails, since git won't write beside a lock.
 * - `none`: there is no lock.
 * - `removed`: it was a leftover and is gone.
 * - `recent`: this very lock was first seen less than the time a leftover must have stood (`STALE_LOCK_MS`) ago.
 * - `running`: a git program that was running when the lock was first seen still runs. It may be the one that wrote it.
 * - `held`: a program has it open: the system refused to move it.
 * - `unconfirmed`: it can't be told whether it is in use. It isn't a plain file, it couldn't be read or moved, the
 *   programs that run couldn't be listed, or the system is one on which none of that proves anything.
 */
export type IndexLock = "none" | "removed" | "recent" | "running" | "held" | "unconfirmed";

/** A snapshot that wasn't taken: the store's index is locked, and the lock couldn't be taken for a leftover. */
export class SnapshotLocked extends Error {
  readonly lock: Exclude<IndexLock, "none" | "removed">;
  constructor(lock: SnapshotLocked["lock"], staleMs: number) {
    super(
      {
        held: "its snapshot store is locked, and a program has the lock open: a git command is still at work there",
        running: "its snapshot store is locked, and a git program that was running when the lock was found still runs: it may be the one that wrote it",
        recent: `its snapshot store is locked, and the lock was found less than ${Math.round(staleMs / 1000)} s ago: the git command that wrote it may still be at work`,
        unconfirmed: "its snapshot store is locked, and it can't be told whether the lock is still in use",
      }[lock],
    );
    this.name = "SnapshotLocked";
    this.lock = lock;
  }
}

/**
 * The git programs that run now, by their process ids, or null where that can't be told: the list failed, or a line
 * of it couldn't be read. Windows alone: a lock is removed nowhere else. Whoever wrote a lock is one of them while
 * it lives, whatever started it and whether or not it still has the lock open.
 */
export function gitPrograms(): Promise<Set<number> | null> {
  if (process.platform !== "win32") return Promise.resolve(null);
  const tasklist = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "tasklist.exe");
  return new Promise((done) =>
    execFile(tasklist, ["/FI", "IMAGENAME eq git.exe", "/FO", "CSV", "/NH"], { timeout: 10_000, windowsHide: true }, (error, out) => {
      if (error) return done(null);
      const ids = new Set<number>();
      for (const line of out.split(/\r?\n/).map((l) => l.trim())) {
        const row = /^"git\.exe","(\d+)",/i.exec(line);
        if (row) ids.add(Number(row[1]));
        // With none running it says so in a sentence. A row that reads otherwise is no answer at all.
        else if (line.startsWith('"')) return done(null);
      }
      done(ids);
    }),
  );
}

/** A lock as it was first seen: which file it was, when (by a clock nobody sets), and the git programs that ran then. */
interface LockSeen {
  id: string;
  at: number;
  gits: Set<number> | null;
}

/**
 * Takes a leftover lock off a store's index, and only one that is surely a leftover. All of these must hold:
 * - It is the same file, unchanged, that was first seen `staleMs` ago or longer. That is longer than a git command
 *   of a snapshot may run, and it is counted on this process's own clock, not on the times the file carries.
 * - None of the git programs that ran when it was first seen still runs (`programs`). Whoever wrote the lock was
 *   one of them. So its writer has ended, also one that outlived the command that started it and no longer has the
 *   lock open because it is about to put it in the index's place.
 * - No program has it open. Git keeps its lock open while it works, and Windows moves no file that is open that
 *   way. So the lock is moved, into a folder made for it alone, where it can replace nothing. One that can't be
 *   moved stays.
 * - What was moved is the file that was watched. Anything else is put back, unless a lock is there again.
 * Elsewhere than on Windows a move says nothing, and no lock is ever removed.
 *
 * Not exported, and called with a store's own index alone (`WorkspaceSnapshots.clearLeftoverLock`): the lock of a
 * project's own repository, or any other file, is never looked at. `seen`: what it knows of each index's lock from
 * the looks before. `dir`: the folder the stores are in.
 */
async function clearIndexLock(
  index: string,
  seen: Map<string, LockSeen>,
  staleMs: number,
  programs: (() => Promise<Set<number> | null>) | null,
  dir: string,
): Promise<IndexLock> {
  const lock = `${index}.lock`;
  const code = (error: unknown) => (error as NodeJS.ErrnoException).code;
  /** Which file stands at a path, by what a move leaves as it is. Null: none. Undefined: no plain file, or unreadable. */
  const fileAt = (path: string): string | null | undefined => {
    try {
      const found = lstatSync(path, { bigint: true });
      return found.isFile() ? `${found.ino}:${found.size}:${found.mtimeNs}:${found.birthtimeNs}` : undefined;
    } catch (error) {
      return code(error) === "ENOENT" ? null : undefined;
    }
  };
  const forget = <T>(said: T): T => {
    seen.delete(index);
    return said;
  };
  const id = fileAt(lock);
  if (id === null) return forget("none");
  if (id === undefined) return forget("unconfirmed");
  const first = seen.get(index);
  if (first?.id !== id) {
    // Seen for the first time, or written again since: the time begins here, with the git programs that run now.
    seen.set(index, { id, at: performance.now(), gits: programs ? await programs() : null });
    return "recent";
  }
  if (performance.now() - first.at < staleMs) return "recent";
  if (process.platform !== "win32" || !programs) return "unconfirmed";
  // Without the list from when it was first seen nothing says who may have written it: the time begins anew.
  if (!first.gits) return forget("unconfirmed");
  const now = await programs();
  if (!now) return "unconfirmed";
  for (const pid of first.gits) if (now.has(pid)) return "running";
  // Time passed while the programs were listed.
  const still = fileAt(lock);
  if (still !== id) return forget(still === null ? "none" : "recent");
  let aside: string;
  try {
    aside = join(mkdtempSync(join(dir, "leftover-")), "index.lock");
  } catch {
    return "unconfirmed";
  }
  const tidy = () => {
    try {
      rmdirSync(dirname(aside));
    } catch {}
  };
  try {
    renameSync(lock, aside);
  } catch (error) {
    tidy();
    if (code(error) === "ENOENT") return forget("none");
    return code(error) === "EBUSY" ? "held" : "unconfirmed";
  }
  if (fileAt(aside) !== id) {
    // Not the file that was watched: back where it was, by a link, which never replaces a lock that is there again.
    try {
      linkSync(aside, lock);
      rmSync(aside);
    } catch {}
    tidy();
    return forget("unconfirmed");
  }
  // The index is free from here on. What was moved is nobody's: where it can't be deleted now, it stays in its folder.
  try {
    rmSync(aside);
  } catch {}
  tidy();
  return forget("removed");
}

/** A path named exactly, from the top of the folder. Where the system finds a file by any case, so does this. */
const exactly = (path: string, how = "") => `:(top${how}${process.platform === "win32" || process.platform === "darwin" ? ",icase" : ""},literal)${path}`;

type Named = Pick<FileChange, "status" | "path" | "old">;

/** What `diff-tree --name-status -z` says: a letter, then a path, or for a rename the old one and the new. */
function named(output: string): Named[] {
  const status = output.split("\0");
  const files: Named[] = [];
  for (let i = 0; i < status.length - 1; ) {
    const code = status[i++];
    if (!code) continue;
    const letter = code[0] as FileChange["status"] | "C" | "T";
    if (letter === "R" || letter === "C") files.push({ status: "R", old: status[i++], path: status[i++] });
    else files.push({ status: letter === "T" ? "M" : (letter as FileChange["status"]), path: status[i++] });
  }
  return files;
}

export class WorkspaceSnapshots {
  private root: string;
  /** Per workspace: one git command at a time. */
  private queues = new Map<string, Promise<unknown>>();
  /** Workspaces found too large, with why: not tried again this run. */
  private tooLarge = new Map<string, string>();
  /** How many files a workspace may hold and still be tracked. A field so that a test needn't write that many. */
  private maxFiles = MAX_FILES;
  /** How long a lock on a store's index must have been seen unchanged to be a leftover. A field so that a test needn't wait. */
  private staleLockMs = STALE_LOCK_MS;
  /** The git programs that run now (`gitPrograms`), or null where no lock can be told for a leftover. A field so that a test can say which run. */
  private gitPrograms: (() => Promise<Set<number> | null>) | null = process.platform === "win32" ? gitPrograms : null;
  /** Per store's index: the lock that was seen on it, and since when (`clearIndexLock`). */
  private locksSeen = new Map<string, LockSeen>();
  private lastGc = new Map<string, number>();
  /** Per workspace: earlier states something still compares with (keep). */
  private kept = new Map<string, readonly string[]>();

  constructor(dataDir: string) {
    this.root = join(dataDir, "snapshots");
  }

  private store(cwd: string) {
    const id = createHash("sha1").update(resolve(cwd).toLowerCase()).digest("hex").slice(0, 16);
    const gitDir = join(this.root, `${id}.git`);
    return { gitDir, env: { GIT_DIR: gitDir, GIT_WORK_TREE: resolve(cwd), GIT_INDEX_FILE: join(this.root, `${id}.index`) } };
  }

  private serial<T>(cwd: string, work: () => Promise<T>): Promise<T> {
    const key = resolve(cwd).toLowerCase();
    const next = (this.queues.get(key) ?? Promise.resolve()).then(work, work);
    this.queues.set(
      key,
      next.catch(() => {}),
    );
    return next;
  }

  /** Why this workspace isn't tracked, if it isn't. */
  skipReason(cwd: string | null | undefined): string | undefined {
    return untrackable(cwd) ?? (cwd ? this.tooLarge.get(resolve(cwd).toLowerCase()) : undefined);
  }

  /**
   * Takes a leftover lock off the index of a workspace's own store (`clearIndexLock`), and says what was found. Only
   * that one file in Agent Connector's data folder: never a lock of the project's repository, of another workspace's
   * store or inside the store's git folder. Call it where no git command of this workspace is under way (`serial`).
   */
  private async clearLeftoverLock(cwd: string): Promise<IndexLock> {
    const found = await clearIndexLock(this.store(cwd).env.GIT_INDEX_FILE, this.locksSeen, this.staleLockMs, this.gitPrograms, this.root);
    if (found === "removed") console.warn(`[snapshots] removed a leftover lock from the snapshot index of ${resolve(cwd)}`);
    return found;
  }

  /**
   * The workspace's files now, as a tree id in its shadow store. Files git can't take in (locked, or a nested
   * repository with no commit) stay as they were in the last one. `whole`: that is a failure instead, for whoever
   * may not take an unread file for an unchanged one. `trial`: a workspace that turns out to hold too many files
   * isn't noted as one that is skipped from then on: whoever only tries decides nothing for those who measure.
   *
   * A lock that an ended git command left on the store's index is taken off first (`clearLeftoverLock`). One that
   * may be in use stays, and git then fails as it always did. `whole`: that is said as it is (`SnapshotLocked`),
   * without asking git.
   */
  snapshot(cwd: string, { whole = false, trial = false } = {}): Promise<string> {
    return this.serial(cwd, async () => {
      const why = this.skipReason(cwd);
      if (why) throw new Error(`not tracked: ${why}`);
      const { gitDir, env } = this.store(cwd);
      if (!existsSync(join(gitDir, "HEAD"))) {
        mkdirSync(this.root, { recursive: true });
        await run(["init", "--bare", "-q", gitDir], {});
        mkdirSync(join(gitDir, "info"), { recursive: true });
        writeFileSync(join(gitDir, "info", "exclude"), EXCLUDE + "\n");
      }
      const lock = await this.clearLeftoverLock(cwd);
      if (whole && lock !== "none" && lock !== "removed") throw new SnapshotLocked(lock, this.staleLockMs);
      // Another checkout inside this one is left out: git would take it in as one entry that changes whenever
      // somebody commits there, and has to open each of them to do so. Named from the top (":(top)" alone is all of
      // the folder), since git reads a path from wherever it was started, and that is not the folder.
      const nested = await nestedWorktrees(cwd);
      const names = (how?: string) => `${nested.map((path) => exactly(path, how)).join("\0")}\0`;
      const added = nested.length
        ? run(["add", "-A", "--ignore-errors", "--pathspec-from-file=-", "--pathspec-file-nul"], env, undefined, `:(top)\0${names(",exclude")}`)
            // And what an earlier snapshot held there is taken out, so it reads as gone: the project's own files that
            // stood where the worktree now is were deleted, and a worktree is no entry of this folder. Out of the
            // store's index only (--cached): no file of the folder is touched. -f, since git otherwise refuses an
            // entry that differs from what stands there now, as a worktree that was committed to since does.
            .then(() => run(["rm", "--cached", "-f", "-r", "-q", "--ignore-unmatch", "--pathspec-from-file=-", "--pathspec-file-nul"], env, undefined, names()))
        : run(["add", "-A", "--ignore-errors"], env);
      await added.catch((error) => {
        if (whole) throw error;
      });
      const files = Number((await run(["ls-files", "--cached", "-z"], env)).split("\0").filter(Boolean).length);
      if (files > this.maxFiles) {
        if (!trial) this.tooLarge.set(resolve(cwd).toLowerCase(), `over ${this.maxFiles.toLocaleString()} files`);
        throw new Error(`not tracked: over ${this.maxFiles} files`);
      }
      return (await run(["write-tree"], env)).trim();
    });
  }

  /** Which files changed between two snapshots of a workspace, and how: diff without the counts and the text. */
  changed(cwd: string, from: string, to: string): Promise<Named[]> {
    return this.serial(cwd, async () => (from === to ? [] : named(await run(["diff-tree", "-r", "-M", "-z", "--name-status", from, to], this.store(cwd).env))));
  }

  /** The path of every file in a snapshot. */
  paths(cwd: string, tree: string): Promise<string[]> {
    return this.serial(cwd, async () => (await run(["ls-tree", "-r", "-z", "--name-only", tree], this.store(cwd).env)).split("\0").filter(Boolean));
  }

  /** The earlier states of a workspace that are still compared with, in place of those named before: tidy leaves them. */
  keep(cwd: string, trees: readonly string[]) {
    this.kept.set(resolve(cwd).toLowerCase(), [...new Set(trees)]);
  }

  /** What changed between two snapshots of a workspace. */
  diff(cwd: string, from: string, to: string): Promise<FileChange[]> {
    return this.serial(cwd, async () => {
      if (from === to) return [];
      const { env } = this.store(cwd);
      // Status and counts, NUL-separated: "<added>\t<removed>\t<path>" or, for a rename, "\t\0<old>\0<new>".
      const numstat = (await run(["diff-tree", "-r", "-M", "-z", "--numstat", from, to], env)).split("\0");
      const files: FileChange[] = named(await run(["diff-tree", "-r", "-M", "-z", "--name-status", from, to], env)).map((f) => ({ ...f, binary: false }));
      // Counts come in the same order.
      let f = 0;
      for (let i = 0; i < numstat.length - 1 && f < files.length; ) {
        const head = numstat[i++];
        if (!head) continue;
        const [a, r, path] = head.split("\t");
        if (path === "") i += 2; // a rename: old and new follow
        const file = files[f++];
        if (a === "-" && r === "-") file.binary = true;
        else {
          file.added = Number(a);
          file.removed = Number(r);
        }
      }
      // The diffs themselves, split per file, clipped.
      const patch = await run(["diff-tree", "-r", "-M", "-p", "--no-color", "--no-ext-diff", from, to], env, 200 * 1024 * 1024).catch(() => "");
      let total = 0;
      const chunks = patch.split(/^(?=diff --git )/m).filter((c) => c.startsWith("diff --git "));
      for (const [k, chunk] of chunks.entries()) {
        const file = files[k];
        if (!file || file.binary) continue;
        const room = Math.min(PATCH_FILE_LIMIT, PATCH_TOTAL_LIMIT - total);
        if (room <= 0) {
          file.clipped = true;
          continue;
        }
        const body = chunk.slice(chunk.indexOf("\n@@") + 1 || 0);
        file.patch = body.length > room ? body.slice(0, room) : body;
        file.clipped = body.length > room;
        total += file.patch.length;
      }
      return files;
    });
  }

  /** Drops snapshot data older than the latest state (the index keeps it) but what `keep` names, at most every few hours. */
  tidy(cwd: string) {
    const key = resolve(cwd).toLowerCase();
    if (Date.now() - (this.lastGc.get(key) ?? 0) < 3 * 60 * 60 * 1000) return;
    this.lastGc.set(key, Date.now());
    const { env } = this.store(cwd);
    this.serial(cwd, async () => {
      // A ref holds each state that is still needed. Those of the last tidy go with what only they held.
      const refs = (await run(["for-each-ref", "--format=%(refname)", "refs/kept"], env)).split("\n").filter(Boolean);
      for (const ref of refs) await run(["update-ref", "-d", ref], env);
      for (const tree of this.kept.get(key) ?? []) await run(["update-ref", `refs/kept/${tree}`, tree], env);
      await run(["gc", "--prune=now", "--quiet"], env);
    }).catch(() => {});
  }

  /**
   * Resolves once every git command queued so far, in every workspace, has
   * finished (including a tidy nobody waits for), and any queued meanwhile.
   */
  async settled(): Promise<void> {
    const over = new Set<Promise<unknown>>();
    for (let queues = [...this.queues.values()]; queues.length; queues = [...this.queues.values()].filter((q) => !over.has(q))) {
      await Promise.all(queues);
      for (const q of queues) over.add(q);
    }
  }
}
