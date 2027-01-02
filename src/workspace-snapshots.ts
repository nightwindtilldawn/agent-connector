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
import { type Changed, contentId, type LeftBehind, leftBehind } from "./branch-files.ts";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, parse, relative, resolve, sep } from "node:path";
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
  /** It wasn't deleted or changed: the checkout moved to another branch, and the one it was on still has it as it was. */
  branch?: true;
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
 * - `held`: a program has it open in a way that doesn't allow its deletion, as Git for Windows has its lock while it works.
 * - `unconfirmed`: it can't be told whether it is in use. It isn't a plain file, it couldn't be read, the programs
 *   that run couldn't be listed, the deletion wasn't answered, or the system is one on which none of that can be told.
 */
export type IndexLock = "none" | "removed" | "recent" | "running" | "held" | "unconfirmed";

/** A snapshot that wasn't taken: the store's index is locked, and the lock couldn't be taken for a leftover. */
export class SnapshotLocked extends Error {
  readonly lock: Exclude<IndexLock, "none" | "removed">;
  constructor(lock: SnapshotLocked["lock"], staleMs: number) {
    super(
      {
        held: "its snapshot store is locked, and a program has the lock open",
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
 * The git programs that run now, by their process ids, or null where that can't be told. Windows alone: a lock is
 * removed nowhere else. Whoever wrote a lock is one of them while it lives, whatever started it and whether or not it
 * still has the lock open. Only programs called git.exe count: that is what writes a store's index.
 *
 * It fails closed. Every program is listed, and the list counts only if each of its lines reads as one and this very
 * process is in it: an empty answer, a sentence in place of rows or a list cut short is no list.
 */
export function gitPrograms(): Promise<Set<number> | null> {
  if (process.platform !== "win32") return Promise.resolve(null);
  const tasklist = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "tasklist.exe");
  return new Promise((done) =>
    execFile(tasklist, ["/FO", "CSV", "/NH"], { timeout: 15_000, windowsHide: true, maxBuffer: 16 * 1024 * 1024 }, (error, out) =>
      done(error ? null : gitProgramsIn(out, process.pid)),
    ),
  );
}

/** `gitPrograms`, of what the list of programs said: null unless every line is a row and `self` is among them. */
export function gitProgramsIn(out: string, self: number): Set<number> | null {
  const ids = new Set<number>();
  let found = false;
  for (const line of out.split(/\r?\n/)) {
    if (!line.trim()) continue;
    // A row is all five fields, each in quotes: the name, the process id, the session's name and number, the memory.
    const row = /^"([^"]+)","(\d+)","[^"]*","\d+","[^"]*"$/.exec(line.trim());
    if (!row) return null;
    if (Number(row[2]) === self) found = true;
    if (row[1].toLowerCase() === "git.exe") ids.add(Number(row[2]));
  }
  return found ? ids : null;
}

/**
 * Deletes a file through one handle, and only if it is the file that is expected: the handle is opened, what it holds
 * is compared (the file's number on its volume, its size, and the times it was written and made), and the same handle
 * marks it for deletion. Nothing can stand in the file's place between the comparison and the deletion, since both are
 * made of what the handle holds, not of what a path names at that moment.
 *
 * The handle asks for the right to delete and lets every other program read, write, delete and move the file
 * meanwhile. So it can't be opened while a program has the file open without allowing its deletion, as Git for Windows
 * has its lock while it works (`held`), and where it is opened it keeps nobody from anything: a git command that puts
 * its lock in the index's place at that moment does so, and the file then isn't the one expected (`changed`).
 *
 * Node has no way to delete by a handle, so Windows PowerShell does it with the system's own calls. Anything it
 * doesn't answer in one of its four words, or in time, is `unknown`: what became of the lock isn't known then, and
 * nothing more is done. The next look finds what is there. `removed` says the file is marked: the system takes it
 * away once no handle is open on it, and until then no new lock can be written in its place.
 */
function deleteIfSame(path: string, id: FileId): Promise<"removed" | "held" | "gone" | "changed" | "unknown"> {
  const powershell = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  const script =
    "$ErrorActionPreference = 'Stop'; $ProgressPreference = 'SilentlyContinue'; Add-Type -TypeDefinition $env:AC_LOCK_CODE; [AcLock]::Remove($env:AC_LOCK_PATH, [uint64]$env:AC_LOCK_INDEX, [uint64]$env:AC_LOCK_SIZE, [int64]$env:AC_LOCK_WRITTEN, [int64]$env:AC_LOCK_MADE)";
  // Node's times count nanoseconds from 1970, the system's count 100 ns from 1601.
  const ticks = (ns: bigint) => String(ns / 100n + 116_444_736_000_000_000n);
  const env = {
    ...process.env,
    AC_LOCK_CODE: DELETE_IF_SAME,
    AC_LOCK_PATH: path,
    AC_LOCK_INDEX: String(id.ino),
    AC_LOCK_SIZE: String(id.size),
    AC_LOCK_WRITTEN: ticks(id.mtimeNs),
    AC_LOCK_MADE: ticks(id.birthtimeNs),
  };
  return new Promise((done) =>
    execFile(
      powershell,
      ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")],
      { env, timeout: 30_000, windowsHide: true },
      (error, out) => {
        const said = error ? "" : out.trim();
        done(said === "removed" || said === "held" || said === "gone" || said === "changed" ? said : "unknown");
      },
    ),
  );
}

/** `deleteIfSame`, in the system's own calls: open with the right to delete, compare what the handle holds, delete by the handle. */
const DELETE_IF_SAME = `
using System;
using System.Runtime.InteropServices;
using Microsoft.Win32.SafeHandles;
public static class AcLock {
  [StructLayout(LayoutKind.Sequential)]
  struct Time { public uint Low; public int High; }
  [StructLayout(LayoutKind.Sequential)]
  struct Info { public uint Attributes; public Time Made; public Time Read; public Time Written; public uint Volume; public uint SizeHigh; public uint SizeLow; public uint Links; public uint IndexHigh; public uint IndexLow; }
  [StructLayout(LayoutKind.Sequential)]
  struct Disposition { [MarshalAs(UnmanagedType.U1)] public bool Delete; }
  [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
  static extern SafeFileHandle CreateFileW(string name, uint access, uint share, IntPtr security, uint disposition, uint flags, IntPtr template);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool GetFileInformationByHandle(SafeFileHandle handle, out Info info);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool SetFileInformationByHandle(SafeFileHandle handle, int kind, ref Disposition info, uint size);
  static long Ticks(Time t) { return ((long)t.High << 32) | t.Low; }
  public static string Remove(string path, ulong index, ulong size, long written, long made) {
    // DELETE | FILE_READ_ATTRIBUTES; shared for reading, writing and deleting; an existing file; a link itself, not what it leads to.
    using (SafeFileHandle handle = CreateFileW(path, 0x00010000 | 0x0080, 7, IntPtr.Zero, 3, 0x00200000, IntPtr.Zero)) {
      if (handle.IsInvalid) {
        int error = Marshal.GetLastWin32Error();
        return error == 32 ? "held" : error == 2 || error == 3 ? "gone" : "error " + error;
      }
      Info info;
      if (!GetFileInformationByHandle(handle, out info)) return "error " + Marshal.GetLastWin32Error();
      // A folder or a link is no lock of git's.
      if ((info.Attributes & (0x10 | 0x400)) != 0) return "changed";
      if ((((ulong)info.IndexHigh << 32) | info.IndexLow) != index || (((ulong)info.SizeHigh << 32) | info.SizeLow) != size) return "changed";
      if (Ticks(info.Written) != written || Ticks(info.Made) != made) return "changed";
      Disposition gone = new Disposition { Delete = true };
      if (!SetFileInformationByHandle(handle, 4, ref gone, (uint)Marshal.SizeOf(typeof(Disposition)))) return "error " + Marshal.GetLastWin32Error();
      return "removed";
    }
  }
}
`;

/** Which file it is, by what stays as it is while nobody writes it: its number on its volume, its size, and when it was written and made. */
interface FileId {
  ino: bigint;
  size: bigint;
  mtimeNs: bigint;
  birthtimeNs: bigint;
}

/** A lock as it was first seen: which file it was, when (by a clock nobody sets), and the git programs that ran then. */
interface LockSeen {
  id: FileId;
  at: number;
  gits: Set<number>;
}

/**
 * Takes a leftover lock off a store's index, and only one that is surely a leftover. All of these must hold:
 * - It is the same file, unchanged, that was first seen `staleMs` ago or longer. That is longer than a git command
 *   of a snapshot may run, and it is counted on this process's own clock, not on the times the file carries.
 * - None of the git programs that ran when it was first seen still runs (`programs`). Whoever wrote the lock was
 *   one of them. So its writer has ended, also one that outlived the command that started it and no longer has the
 *   lock open because it is about to put it in the index's place.
 * - No program has it open in the way Git for Windows has its lock while it works, without allowing its deletion.
 * - The file that is deleted is the file that was watched: both are settled on one handle (`remove`, `deleteIfSame`),
 *   so a lock that another command wrote in its place meanwhile is neither deleted nor kept from anything.
 * Elsewhere than on Windows none of this can be told, and no lock is ever removed.
 *
 * Not exported, and called with a store's own index alone (`WorkspaceSnapshots.clearLeftoverLock`): the lock of a
 * project's own repository, or any other file, is never looked at. `seen`: what it knows of each index's lock from
 * the looks before.
 */
async function clearIndexLock(
  index: string,
  seen: Map<string, LockSeen>,
  staleMs: number,
  programs: (() => Promise<Set<number> | null>) | null,
  remove: typeof deleteIfSame = deleteIfSame,
): Promise<IndexLock> {
  const lock = `${index}.lock`;
  /** The file that stands at the lock's place. Null: none. Undefined: no plain file, or it can't be read. */
  const fileAt = (): FileId | null | undefined => {
    try {
      const found = lstatSync(lock, { bigint: true });
      return found.isFile() ? { ino: found.ino, size: found.size, mtimeNs: found.mtimeNs, birthtimeNs: found.birthtimeNs } : undefined;
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === "ENOENT" ? null : undefined;
    }
  };
  const same = (a: FileId, b: FileId) => a.ino === b.ino && a.size === b.size && a.mtimeNs === b.mtimeNs && a.birthtimeNs === b.birthtimeNs;
  const forget = <T>(said: T): T => {
    seen.delete(index);
    return said;
  };
  const id = fileAt();
  if (id === null) return forget("none");
  if (id === undefined) return forget("unconfirmed");
  if (process.platform !== "win32" || !programs) return forget("unconfirmed");
  const first = seen.get(index);
  if (!first || !same(first.id, id)) {
    // Seen for the first time, or written again since: the time begins here, with the git programs that run now.
    // Without their list nothing would say who may have written it, so nothing is kept and the next look begins.
    const gits = await programs();
    if (!gits) return forget("unconfirmed");
    seen.set(index, { id, at: performance.now(), gits });
    return "recent";
  }
  if (performance.now() - first.at < staleMs) return "recent";
  const now = await programs();
  if (!now) return "unconfirmed";
  for (const pid of first.gits) if (now.has(pid)) return "running";
  // Whatever happened at the lock's place while the programs were listed: only the file that was watched is deleted.
  const said = await remove(lock, first.id);
  if (said === "removed") return forget("removed");
  if (said === "gone") return forget("none");
  if (said === "changed") return forget("recent");
  return said === "held" ? "held" : "unconfirmed";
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
  /** What deletes a lock that is the one watched (`deleteIfSame`). A field so that a test can act right before it. */
  private removeLock: typeof deleteIfSame = deleteIfSame;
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
    const found = await clearIndexLock(this.store(cwd).env.GIT_INDEX_FILE, this.locksSeen, this.staleLockMs, this.gitPrograms, this.removeLock);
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

  /**
   * Of the files that differ between two snapshots of a workspace, those that went or came back with a branch it left and
   * weren't deleted or changed, and what was committed meanwhile that the folder doesn't show (src/branch-files.ts).
   * `marks`: where its HEAD stood right before the first, `tree`, and right after the second, `now`. `changed`: what
   * differs between the two. `since`: when the work began that this is asked for: what a branch had by then, others
   * did. `beside`: the files that were there at the first and that it left out. Each counts as held then with no id,
   * since nothing tells what it said: one that is taken out later was not missing already.
   */
  leftBehind(
    cwd: string,
    tree: string,
    marks: { from: string | null; to: string | null },
    changed: readonly Changed[],
    now: string,
    { since, beside }: { since?: number; beside?: { has(path: string): boolean } } = {},
  ): Promise<LeftBehind> {
    const ids = async (paths: readonly string[], look?: "second") => {
      if (look === "second") return this.heldIds(cwd, now, paths);
      const held = new Map(await this.heldIds(cwd, tree, paths));
      for (const path of paths) if (!held.has(path) && beside?.has(path)) held.set(path, []);
      return held;
    };
    return leftBehind(cwd, marks, changed, ids, { since });
  }

  /** For each of these files a snapshot holds, the ids git would give it: as it is there, and with the line endings a repository may keep. None for a link. */
  private heldIds(cwd: string, tree: string, paths: readonly string[]): Promise<ReadonlyMap<string, readonly string[]>> {
    return this.serial(cwd, async () => {
      const { env } = this.store(cwd);
      const wanted = new Set(paths);
      const ids = new Map<string, string>();
      const held = new Map<string, readonly string[]>();
      for (const entry of (await run(["ls-tree", "-r", "-z", tree], env)).split("\0")) {
        const at = entry.indexOf("\t");
        const [mode, , id] = entry.slice(0, at).split(" ");
        if (!wanted.has(entry.slice(at + 1))) continue;
        if (mode.startsWith("100")) ids.set(entry.slice(at + 1), id);
        else held.set(entry.slice(at + 1), []);
      }
      for (const [path, id] of ids) {
        // A repository can keep a text with other line endings than its checkout has.
        const text = await run(["cat-file", "blob", id], env).catch(() => null);
        held.set(path, text?.includes("\r\n") ? [id, contentId(Buffer.from(text.replaceAll("\r\n", "\n")))] : [id]);
      }
      return held;
    });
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
