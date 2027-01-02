// Team: what a turn changed that its own measurement can't show (docs/adr/0007-team-coordination-loop.md, "The change
// assessment"; docs/team.md). src/turn-changes.ts measures a turn from the moment the engine notices it, up to two
// seconds after it began, and a snapshot leaves files out: secrets, and whatever the project ignores. A file deleted
// in those two seconds, or a changed .env.local, would be in no measurement, and the measurement would still say
// that it is complete.
//
// So in a project with Team on, each folder is looked at in a chain of its own: before anything is handed over to a
// session there (a wake-up, an agent's message, the owner's: beforeHandoff), when a turn is noticed, and when it ends.
// The folder is the whole of the project's checkout the session works in, not only the part it stands in: a session
// started in one folder of a repository changes files in the next one too. Every path is judged and named from the
// repository's root, so that `ledger.ts` in the folder `billing` is `billing/ledger.ts`; where there is no
// repository, from the project's folder. A look is a snapshot, and beside it the size and the time of
// every file it leaves out whose path always needs the owner, and which of the other files git tracks and it leaves
// out are there: databases, large files, committed build output. One of those can change and ask nothing, but the
// deletion of any file under version control is the owner's. Each look is compared with the one before it. A turn's
// check begins at the latest look at its folder that was finished before the turn's own start mark, and is all that
// differs from one look to the next from there to its end: what a look in the middle saw counts, though it was put
// back since. It is the turn's, whoever changed it: nobody can tell afterwards, and the owner decides. With no look
// from before the turn there is nothing to compare with, and the turn is never said to have changed nothing.
//
// Where a session works has two answers, which differ while a move isn't in its log yet: the folder its log named
// last, and the one its client has it in now. Then it can be at work in either, and both are looked at (foldersOf).
//
// And a turn is not all there is. A turn whose log tells no time has no record; a script goes on after its turn; a
// person edits a file. So what the looks at a folder saw is also asked for each task by itself (follow).
// While a task is offered or held, every sensitive change and every deletion in a folder of its sessions goes to the
// owner, whoever made it, unless it was made in a turn that is assessed for the task itself, or for another task of
// the run. What isn't sensitive asks nothing, as in a turn. The folder is looked at right before an offer too, so
// that what was changed before isn't taken for the task's, and in the step that decides a completion. A look that
// failed is no look: whatever needed it waits, and it is tried again.
//
// The last look at each folder is in the ledger, so a restart loses neither the chain nor what the next turn is
// compared with. An earlier engine's look is before a turn only where the logs show it, not a clock: with the look
// goes the length of each log of the folder's sessions, and where the engine had read past that, all that the next
// engine reads there was written after the look. Where that can't be shown the turn has nothing before it. With each look
// goes what the check of every turn that goes on had seen by then, so the next engine goes on with it from that look:
// a turn the engine stopped in, or right after, is compared from before it began to the first look after the restart,
// and is assessed like any other. What was done there in between counts as the turn's, which hides nothing. The ledger
// also holds what each comparison found (team_turn_checks, team_task_strays), and only the files that need the owner.
// No file's content is stored here, and no hash of one: a watched file the snapshots leave out is a size and a time, or
// only that it is there.
// With Team off in a folder's project nothing is looked at and nothing is stored.
import { execFile } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import { lstat, readdir } from "node:fs/promises";
import { dirname, join, relative, resolve, sep } from "node:path";
import type { TeamFinding, TeamFolderBlocker } from "./api-types.ts";
import type { Db } from "./db.ts";
import type { TurnEvent } from "./engine.ts";
import { headMark } from "./branch-files.ts";
import { isArchive } from "./files.ts";
import { checkoutRoot } from "./messaging/git-project.ts";
import { canonicalPath, type FolderPlace } from "./messaging/projects.ts";
import { changedFile, sensitiveConcern } from "./team-sensitive.ts";
import { judgedBeside, workedBeside } from "./team-beside.ts";
import { type FoldersLooked, loggedFolder, noteFolders, type TeamFolders } from "./team-work.ts";
import type { Earlier } from "./turn-changes.ts";
import type { MarkTaken, TurnMeasurer } from "./turn-records.ts";
import { SKIPPED_FOLDERS, SNAPSHOT_MS, type WorkspaceSnapshots } from "./workspace-snapshots.ts";

type File = TeamFinding["files"][number];
/**
 * `early`: from between the look before the turn and its start, so it isn't shown to be the turn's. `soon`: from right
 * before the turn, with no other in the folder: around that turn. `anyone`: somebody else may have been at work there.
 */
type Checked = File & { early?: "soon" | "anyone" };

/** One finished look at a folder. `left`: the watched files its snapshot may have left out, each with its size and time, or as THERE. */
interface Look {
  /** Its place among this engine's looks, and how many had been begun when it was finished. Both 0 for an earlier engine's. */
  n: number;
  end: number;
  tree: string;
  left: ReadonlyMap<string, string>;
  /** Where its checkout's HEAD stood in git's record right after it (src/branch-files.ts), or null where that isn't known. */
  head: string | null;
  finished: number;
  /** What differs from the look before it at the folder and needs the owner. Null where that couldn't be told, or there was none. */
  since: File[] | null;
  /** An earlier engine's look: the logs of which all that this engine reads was written after it. */
  readTo?: ReadonlySet<string>;
}

/** What one look saw, in the checkout of that key, that differs from the look before it. `early`: up to the look at the turn's start. */
interface Step {
  key: string;
  files: File[] | null;
  early: boolean;
}

/** What a turn's check is written down with at each look, for the next engine to go on with (`takeUpTurns`). */
interface GoesOn {
  session: string;
  started: number;
  cwd: string;
  folder: string;
  before: { tree: string; head: string | null; finished: number };
  saw: Step[];
  early: Open["early"];
  at: string[];
  beside: string[];
  inside: boolean;
}

interface Open {
  session: string;
  started: number;
  /** The folder it began in, as the logs name it, and the checkout that is looked at for it. */
  cwd: string;
  folder: string;
  key: string;
  /** The checkouts, by key, its session may be at work in: that one, where its client has it, and each it was seen in since it was offered a task it still has. */
  at: Set<string>;
  record: number;
  /** How many looks had been begun when the turn was noticed: every later one was begun while it went on. */
  noticed: number;
  /** Whether the last look at its own folder was begun after that. */
  inside: boolean;
  /** The checkouts, by key, looked at since it ended, or all of them once its check is over: what changes there after that isn't this turn's. */
  over: Set<string>;
  /** The look before the turn, which its check begins at. */
  before: Look | undefined;
  /** What each look saw since that one, also of what was put back later. */
  saw: Step[];
  /** What is said of a change from before the look at its start. */
  early: "soon" | "anyone";
  /** The checkouts, by key, of other sessions that had a turn while this one went on. */
  beside: Set<string>;
  /** The looks at the turn's start: whether each was made. */
  start: Promise<boolean>;
}

/** A claim or an offer of a run's task whose session worked in a folder, until the folder was looked at after it ended. */
interface HoldIn {
  hold: string;
  /** As the ledger names it. */
  folder: string;
  /** The checkout whose looks show it. */
  key: string;
  seenAt: string;
  task: string;
  run: string;
  /** When the claim or the offer began. */
  began: number;
  ended: number;
}

export interface TeamBaselinesOptions {
  snapshots: WorkspaceSnapshots;
  /** Where a folder is now, with its project; undefined when that can't be told, also because another project may have a say (Projects.onlyPlace). */
  placeNow: (folder: string) => FolderPlace | undefined;
  /** Whether Team is on in a project now, or in any at all with none named: the settings as the ledger has them. */
  teamOn: (project?: string) => boolean;
  /** The folder its client has a session in now, where that can be told. The one its log named last is in the ledger. */
  folderNow?: (session: string) => string | null | undefined;
  /** A session's open turn that it is no longer at work in, and since when (`TeamWakes.left`). */
  left?: (session: string) => { turn: number; at: number } | null;
  /** A turn's check ended: what waited for it can go on. */
  onChange?: () => void;
  now?: () => number;
  /** Milliseconds on a clock nobody sets, to notice when the computer's was set back. */
  steady?: () => number;
  /** How much of a folder is looked through for watched files before that is given up. */
  limits?: ScanLimits;
  /** How long a message waits for the look before it. */
  waitMs?: number;
}

export interface ScanLimits {
  entries: number;
  ms: number;
}
export const SCAN_LIMITS: ScanLimits = { entries: 100_000, ms: 10_000 };

/**
 * How long a message waits for the look at its recipient's folder. Then it goes without one. Half of the time a paid
 * route's meter reading stays valid (src/billing-meter.ts), so the wait never makes a message refused.
 */
export const HANDOFF_WAIT_MS = 5_000;

/** How often in a row a wake-up is held back for a look that took too long. After that it goes without one. */
export const LOOK_TRIES = 3;

/** Looks kept for each folder: a turn is often noticed after a later one was finished, and needs the one before it. */
const LOOKS_KEPT = 8;
/** Folders whose last look is in the ledger, those looked at last. One that isn't is a folder nobody knows the state of. */
const FOLDERS_KEPT = 100;
/** Sessions of a folder whose logs' lengths go with a look at it, those that wrote last. Looked for among 40 times as many. */
const LOGS_KEPT = 50;
/** A turn that began this soon after a look, with no other in the folder, is the one the changes in between are said to be around. */
const SOON_MS = 10_000;
/** The clock is kept right in small steps all the time. One back by more than this is a clock that was set back. */
const SET_BACK_MS = 50;

const folderKey = (folder: string) => resolve(folder).toLowerCase();
/** A folder's path from the root its files' paths are judged from: '' there. */
const fromRoot = (at: FolderPlace, folder = at.folder) => relative(at.repository ?? at.root ?? at.folder, folder).replaceAll("\\", "/");
/** Whether a path is a folder or in it. Both by key. */
const inside = (path: string, folder: string) => path === folder || path.startsWith(folder.endsWith(sep) ? folder : folder + sep);
/** Whether one of two folders is the other or in it. */
const touch = (a: string, b: string) => inside(a, b) || inside(b, a);

const skipped = new Set([".git", ...SKIPPED_FOLDERS.filter((f) => f.indexOf("/") === f.length - 1).map((f) => f.slice(0, -1))]);
const skippedPaths = SKIPPED_FOLDERS.filter((f) => f.indexOf("/") !== f.length - 1).map((f) => f.slice(0, -1));
const skips = (path: string, name: string) => skipped.has(name) || skippedPaths.some((s) => path === s || path.endsWith(`/${s}`));

/** What is kept of a file that only has to stay: git tracks it, its snapshot leaves it out, and its path isn't sensitive. */
const THERE = "there";

/**
 * The files git tracks in a folder of a repository's checkout, those of its submodules too, by their path from the
 * folder. Names only, from the checkout's own index: no file is read and nothing is written. It throws when that can't
 * be read, or not in time. A repository further out never answers for this one.
 */
export function trackedFiles(folder: string, repository: string, ms = SCAN_LIMITS.ms): Promise<string[]> {
  const above = dirname(repository);
  const env = {
    ...process.env,
    ...{ GIT_DIR: undefined, GIT_WORK_TREE: undefined, GIT_INDEX_FILE: undefined, GIT_COMMON_DIR: undefined },
    GIT_CEILING_DIRECTORIES: above === repository ? undefined : above,
  };
  const options = { cwd: folder, env, maxBuffer: 50 * 1024 * 1024, timeout: Math.max(1, Math.ceil(ms)), windowsHide: true };
  // A repository can name a program that is run to tell what changed. Nothing here needs one.
  const args = ["-c", "core.fsmonitor=false", "ls-files", "-z", "--recurse-submodules"];
  return new Promise((done, fail) => execFile("git", args, options, (error, out) => (error ? fail(error) : done(out.split("\0").filter(Boolean)))));
}

/**
 * The submodules of a folder of a repository's checkout, by their path from the folder: the entries of its index that
 * are a commit of another repository, and those of each submodule that is checked out there, however deep. Read like
 * `trackedFiles`, each from the checkout's own index. A submodule is one whatever is in it: with a commit that holds
 * no file, git lists nothing under it.
 *
 * Git itself says what each one holds: a submodule that has a .git is asked, however its repository is set up, and
 * not only one this code would take for a checkout (`checkoutRoot` reads less than git does, on purpose). One without
 * a .git isn't checked out, and has no index to hold another. It throws when an index can't be read, or not all of
 * them in time: nothing is left out unsaid.
 */
export async function submoduleRoots(folder: string, repository: string, ms = SCAN_LIMITS.ms): Promise<string[]> {
  const until = performance.now() + ms;
  const found: string[] = [];
  let level = [{ at: folder, repository, prefix: "" }];
  while (level.length) {
    const next: typeof level = [];
    // A few at a time: each is a program of its own.
    for (let i = 0; i < level.length; i += 8) {
      const listed = await Promise.all(
        level.slice(i, i + 8).map(async (of) => ({ of, links: await gitlinks(of.at, of.repository, until - performance.now()) })),
      );
      for (const { of, links } of listed)
        for (const path of links) {
          found.push(of.prefix + path);
          const at = join(of.at, path);
          if (existsSync(join(at, ".git"))) next.push({ at, repository: at, prefix: `${of.prefix}${path}/` });
        }
    }
    level = next;
  }
  return found;
}

/** The entries of one index that are a commit of another repository, by their path from the folder. */
function gitlinks(folder: string, repository: string, ms: number): Promise<string[]> {
  const above = dirname(repository);
  const env = {
    ...process.env,
    ...{ GIT_DIR: undefined, GIT_WORK_TREE: undefined, GIT_INDEX_FILE: undefined, GIT_COMMON_DIR: undefined },
    GIT_CEILING_DIRECTORIES: above === repository ? undefined : above,
  };
  const options = { cwd: folder, env, maxBuffer: 50 * 1024 * 1024, timeout: Math.max(1, Math.ceil(ms)), windowsHide: true };
  const args = ["-c", "core.fsmonitor=false", "ls-files", "-s", "-z"];
  const links = (out: string) =>
    out.split("\0").flatMap((line) => (line.startsWith("160000 ") && line.includes("\t") ? [line.slice(line.indexOf("\t") + 1)] : []));
  return new Promise((done, fail) => execFile("git", args, options, (error, out) => (error ? fail(error) : done(links(out)))));
}

/**
 * Why a folder couldn't be looked at, so that the owner can be told which it is and what to do about it:
 * - `too-many-entries`: the walk met more files and folders than it may read (`limit`), outside what it passes by.
 *   `most`: the folder right inside it that held the most of what was read until then, which is where to look first.
 *   `nested`: the checkouts of their own inside the folder that were passed by until then, which is not what filled it.
 * - `too-slow`: a step took longer than it may: the walk (`files`), the snapshot's own git command (`snapshot`), or
 *   git's list of tracked files (`git`). `wait`: no step did, and nothing failed, but the last offer that waited for a
 *   look at the folder waited longer than an offer does, and none has been made on a look there since.
 * - `unreadable`: a folder inside it couldn't be read (`path`, from the folder; `error`: the system's code).
 * - `snapshot-failed`: git couldn't take the snapshot, for another reason than time (`error`: what git said).
 * - `failed`: anything else that kept the look from being made (`error`: its first line, or what git said).
 * - `unplaced`: which project the folder is in couldn't be read.
 */
export type LookBlocker = TeamFolderBlocker;

/** What the owner can do about a blocker, in one or two sentences, after `blockerSaid`. */
export function blockerRecovery(b: LookBlocker): string {
  const elsewhere = "open a session for it in a checkout of its own, such as a new Git worktree, and name that session";
  if (b.code === "too-many-entries") return `Move what fills the folder out of it, or ${elsewhere}.`;
  if (b.code === "too-slow") return `Team tries again by itself. If it stays so, ${elsewhere}.`;
  if (b.code === "unreadable") return "Check that the folder is there and that Agent Connector may read it. Team tries again by itself.";
  if (b.code === "unplaced") return "Check that the folder is in one of your projects.";
  return `Team tries again by itself. If it stays so, ${elsewhere}.`;
}

/** How long a plan's card goes by the last look at a folder before it looks again. */
const SUITABILITY_MS = 60_000;
/** How long a plan's card waits for a look it began. */
const SUITABILITY_WAIT_MS = 1_500;

/** A blocker in one sentence, for a card that is written here (the plan's). The page words a task's own from the codes. */
export function blockerSaid(b: LookBlocker): string {
  const seconds = (ms: number) => `${Math.max(1, Math.round(ms / 1000))} s`;
  if (b.code === "too-many-entries")
    return `${b.folder} holds more than ${b.limit.toLocaleString("en-US")} files and folders outside dependency folders, build output and other checkouts inside it${b.most ? `, most of those read under ${b.most.path}` : ""}.`;
  if (b.code === "too-slow")
    return b.step === "wait"
      ? `the last offer waited ${seconds(b.ms)} for a look at ${b.folder}, and the look wasn't over.`
      : `${b.step === "files" ? "reading" : b.step === "git" ? "git's list of the files in" : "the snapshot of"} ${b.folder} took longer than ${seconds(b.ms)}.`;
  if (b.code === "unreadable") return `${b.path ? `${b.path} in ` : ""}${b.folder} couldn't be read (${b.error}).`;
  if (b.code === "unplaced") return `which project ${b.folder} is in couldn't be read.`;
  if (b.code === "failed") return `the look at ${b.folder} failed (${b.error}).`;
  return `git couldn't take a snapshot of ${b.folder} (${b.error}).`;
}
/** A `LookBlocker` without its folder: what the walk itself can say. */
export type ScanStop =
  | { code: "too-many-entries"; limit: number; nested: number; most: { path: string; entries: number } | null }
  | { code: "too-slow"; step: "files"; ms: number }
  | { code: "unreadable"; path: string; error: string };
/** What a walk found: the watched files, how many entries it read, and the checkouts of their own it passed by. */
export interface Scan {
  found: Map<string, string>;
  entries: number;
  nested: string[];
}

/** How a walk reads what is on the disk. A test of a folder too large to make gives its own. */
export interface ScanReads {
  list(folder: string): Promise<ReadonlyArray<{ name: string; isDirectory(): boolean }>>;
  stat(file: string): Promise<{ size: number; mtimeMs: number }>;
  /** Whether a folder with a .git in it is a checkout of its own (`checkoutRoot`). */
  checkout(folder: string): boolean;
}
const DISK: ScanReads = { list: (folder) => readdir(folder, { withFileTypes: true }), stat: (file) => lstat(file), checkout: checkoutRoot };

/** A look that wasn't over when whoever waited for it had to go on. It may still end well. */
class TookTooLong extends Error {
  constructor() {
    super("it took too long");
    this.name = "TookTooLong";
  }
}

/** A look that failed, with why in a form that can be shown (`blocker`). */
export class LookFailure extends Error {
  readonly blocker: LookBlocker;
  constructor(blocker: LookBlocker, said: string) {
    super(said);
    this.name = "LookFailure";
    this.blocker = blocker;
  }
}

/** Whether a child process was ended because it ran out of its time (execFile's `timeout`). */
const ranOut = (error: unknown) => (error as { killed?: boolean }).killed === true || (error as NodeJS.ErrnoException).code === "ETIMEDOUT";
/**
 * An error in one line, for the owner. Of a git command that failed, that is what git said of it ("fatal: ..."), not
 * the command that was run: Node puts the command first and what it wrote after.
 */
export function firstLine(error: unknown): string {
  const lines = String((error as Error).message ?? error)
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  return (lines.find((line) => /^(fatal|error):/.test(line)) ?? lines[0] ?? "").slice(0, 200);
}

/**
 * Every file under a folder whose path always needs the owner (src/team-sensitive.ts), with its size and the time it
 * was modified. Dependency folders, build output, caches and .git are passed by, and links aren't followed. `place`:
 * the folder's own path from the repository's root, which its files' paths are judged from. `tracked`: files that are
 * looked for wherever they are, also in what is otherwise passed by. One whose path isn't sensitive is only THERE.
 *
 * A checkout of its own inside the folder is passed by, with everything in it: a linked worktree of this repository
 * or of another, or a repository cloned there. Git says which folders are (`checkoutRoot`), not their names. Its files
 * aren't this checkout's: a look at that checkout shows them, and it is looked at for the sessions that work there. A
 * submodule is no such thing, and is walked as ever: `submodules` names those git records for this checkout, and a
 * folder git tracks a file in (`tracked`) is never passed by either.
 *
 * Where it couldn't look through all the rest, it says which of three stopped it (`ScanStop`). The time counts for
 * every folder that is opened, also one that is then passed by.
 */
export async function scanWatched(
  root: string,
  limits: ScanLimits = SCAN_LIMITS,
  place = "",
  tracked: readonly string[] = [],
  { reads = DISK, submodules = [] }: { reads?: ScanReads; submodules?: readonly string[] } = {},
): Promise<Scan | ScanStop> {
  const found = new Map<string, string>();
  // By lower case, as Windows finds them: git keeps a name as it was added.
  const known = new Set(tracked.map((path) => path.toLowerCase()));
  const around = new Set<string>();
  for (const path of known)
    for (let end = path.lastIndexOf("/"); end > 0 && !around.has(path.slice(0, end)); end = path.lastIndexOf("/", end - 1)) around.add(path.slice(0, end));
  // A submodule's folder and those it is in, whether or not git lists a file there.
  for (const path of submodules.map((at) => at.toLowerCase()))
    for (let end = path.length; end > 0 && !around.has(path.slice(0, end)); end = path.lastIndexOf("/", end - 1)) around.add(path.slice(0, end));
  const began = performance.now();
  const late = (): ScanStop | null => (performance.now() > until ? { code: "too-slow", step: "files", ms: Math.round(performance.now() - began) } : null);
  const until = began + limits.ms;
  let left = limits.entries;
  const nested: string[] = [];
  const under = new Map<string, number>();
  const gone = (error: unknown) => (error as NodeJS.ErrnoException).code === "ENOENT";
  // `passed`: it is passed by, but for the tracked files in it.
  const folders = [{ at: "", passed: false }];
  for (let next = folders.pop(); next; next = folders.pop()) {
    const { at, passed } = next;
    try {
      const entries = await reads.list(join(root, at));
      const over = late();
      if (over) return over;
      // Another checkout's root, with no file in it that git tracks for this one: none of it is counted or read.
      if (at && !around.has(at.toLowerCase()) && entries.some((entry) => entry.name.toLowerCase() === ".git") && reads.checkout(join(root, at))) {
        nested.push(at);
        continue;
      }
      left -= entries.length;
      // Counted for the folder right inside the root that it is in, to say where most of it is.
      const top = at.split("/", 1)[0];
      if (top) under.set(top, (under.get(top) ?? 0) + entries.length);
      if (left < 0) {
        const [path, most] = [...under].reduce((a, b) => (b[1] > a[1] ? b : a), ["", 0]);
        return { code: "too-many-entries", limit: limits.entries, nested: nested.length, most: most ? { path, entries: most } : null };
      }
      for (const entry of entries) {
        const path = at ? `${at}/${entry.name}` : entry.name;
        const name = path.toLowerCase();
        if (entry.isDirectory()) {
          const passes = passed || skips(name, entry.name.toLowerCase());
          if (!passes || around.has(name)) folders.push({ at: path, passed: passes });
          continue;
        }
        if (passed && !known.has(name)) continue;
        if (sensitiveConcern(place ? `${place}/${path}` : path)) {
          const file = await reads.stat(join(root, path)).catch((error) => {
            if (gone(error)) return null;
            throw error;
          });
          if (file) found.set(path, `${file.size}:${file.mtimeMs}`);
        } else if (known.has(name)) found.set(path, THERE);
      }
    } catch (error) {
      // Removed while it was being looked through: what was in it is gone. Anything else can't be known.
      if (!at || !gone(error)) return { code: "unreadable", path: at, error: String((error as NodeJS.ErrnoException).code ?? "unknown") };
    }
  }
  return late() ?? { found, entries: limits.entries - left, nested };
}

/** `scanWatched`, for whoever only asks whether it could: the watched files, or null where it couldn't look through all of it. */
export async function watchedFiles(
  root: string,
  limits: ScanLimits = SCAN_LIMITS,
  place = "",
  tracked: readonly string[] = [],
): Promise<Map<string, string> | null> {
  const scan = await scanWatched(root, limits, place, tracked);
  return "found" in scan ? scan.found : null;
}

export class TeamBaselines implements TurnMeasurer, TeamFolders {
  private readonly db: Db;
  private readonly deps: TeamBaselinesOptions;
  private readonly now: () => number;
  private readonly steady: () => number;
  /** Turns from before this are history being read: nothing looked at their folder. */
  private readonly since: number;
  /** When the clock was last read, on both. */
  private read: { at: number; steady: number };
  /** The clock was set back from here: a time up to this one may be from before that or from after it. */
  private unclear = Number.NEGATIVE_INFINITY;
  /** Per folder, oldest first: the last one by the engine before this one, and this one's. */
  private readonly looks = new Map<string, Look[]>();
  /** Per folder: where it was when that could last be read. */
  private readonly places = new Map<string, FolderPlace>();
  /** Per folder a session's log names: its canonical path, by key, for which logs go with a look. Null: it can't be placed. */
  private readonly real = new Map<string, string | null>();
  /** Looks begun so far. */
  private begun = 0;
  /** How the last look at each checkout went, by its key: when (on the steady clock), how long it took, and what stopped it if anything did. */
  private readonly outcomes = new Map<string, { at: number; ms: number; blocker: LookBlocker | null }>();
  /** Per checkout, by its key: an offer waited for a look there longer than it may (for so many ms), and none has been made on a look there since. */
  private readonly waitedLong = new Map<string, number>();
  /** The sessions whose look before the last message to them took too long, and how often in a row a wake-up was held back for that (`unseen`). */
  private readonly slow = new Set<string>();
  private readonly heldFor = new Map<string, number>();
  /** Per folder: how many had been begun when a turn there last ended. */
  private readonly lastEnded = new Map<string, number>();
  /** Per folder: one look at a time, so each is of a later state than the one before it. `next` hasn't begun yet. */
  private readonly lines = new Map<string, { tail: Promise<unknown>; next: Promise<Look> | null }>();
  /** Trees of looks still being taken. */
  private readonly taking = new Map<object, { key: string; tree: string }>();
  /** Turns that haven't ended, by their record. */
  private readonly open = new Map<number, Open>();
  /** Turns that ended and are still being compared. */
  private readonly closing = new Set<Open>();
  /** Turns of the engine before this one whose check goes on, and which weren't looked at yet, by their record. */
  private readonly takenUp = new Set<number>();
  /** By record, for turns that engine was measuring too: their folder as it was before they began (`overRestart`). */
  private readonly bases = new Map<number, { cwd: string; tree: string; head: string | null }>();
  /** Turns being checked in the background, by their record. */
  private readonly checking = new Map<number, Promise<void>>();

  constructor(db: Db, deps: TeamBaselinesOptions) {
    this.db = db;
    this.deps = deps;
    this.now = deps.now ?? Date.now;
    this.steady = deps.steady ?? (() => performance.now());
    this.since = this.now();
    this.read = { at: this.since, steady: this.steady() };
    this.takeUp();
  }

  /**
   * The looks the engine before this one left, taken up before this one reads any log: how far each log had been read
   * is what the order rests on (Look.readTo). Their states stay in the snapshot store from here on.
   */
  private takeUp() {
    try {
      const rows = this.db.prepare("SELECT folder, tree, left_out, head, logs, at FROM team_folder_looks").all() as Array<{
        folder: string;
        tree: string;
        head: string | null;
        left_out: string;
        logs: string;
        at: number;
      }>;
      const read = this.db.prepare("SELECT offset FROM files WHERE path = ?");
      for (const row of rows) {
        const lengths = Object.entries(JSON.parse(row.logs) as Record<string, number>);
        const past = lengths.filter(([path, length]) => Number((read.get(path) as { offset: number } | undefined)?.offset ?? -1) >= length);
        const left = new Map(Object.entries(JSON.parse(row.left_out) as Record<string, string>));
        const look = { n: 0, end: 0, tree: row.tree, left, head: row.head, finished: Number(row.at), since: null, readTo: new Set(past.map(([path]) => path)) };
        this.looks.set(row.folder, [look]);
      }
      try {
        this.takeUpTurns();
      } finally {
        for (const row of rows) this.keep(row.folder);
      }
    } catch (error) {
      this.say("", "couldn't take up the last looks", error);
    }
  }

  /**
   * The turns whose check the engine before this one had under way, each from the last look it is written down with. That
   * is the last one at its folder, so the next look there is compared with it, and nothing between the two is missed.
   * One that can't be gone on with is left, and given up (`settle`): of an engine that wrote nothing down, or whose
   * folder or record isn't the one it was of any more.
   */
  private takeUpTurns() {
    const rows = this.db
      .prepare(
        `SELECT k.turn, k.state, k.goes_on, t.session, t.started_at, t.changes FROM team_turn_checks k JOIN turn_records t ON t.id = k.turn
          WHERE k.goes_on IS NOT NULL AND (k.state = 'under-way' OR t.changes = 'pending') ORDER BY k.turn`,
      )
      .all() as Array<{ turn: number; state: string; goes_on: string; session: string; started_at: number; changes: string }>;
    for (const row of rows) {
      const g = JSON.parse(row.goes_on) as GoesOn;
      const [record, key] = [Number(row.turn), folderKey(g.folder)];
      const last = this.looks.get(key)?.at(-1);
      if (g.session !== row.session || g.started !== Number(row.started_at) || !last || last.finished < g.before.finished) continue;
      // Measured from there too, unless another session was at work in the folder: its changes would be the turn's.
      if (row.changes === "pending" && folderKey(g.cwd) === key && !g.beside.includes(key))
        this.bases.set(record, { cwd: g.cwd, tree: g.before.tree, head: g.before.head });
      if (row.state !== "under-way") continue;
      const { session, started, cwd, folder, saw, early, inside } = g;
      const before: Look = { n: -1, end: -1, left: new Map(), since: null, ...g.before };
      const sets = { at: new Set(g.at), over: new Set<string>(), beside: new Set(g.beside) };
      // Against the last look, whose place is 0: whether it was begun while the turn went on.
      this.open.set(record, {
        session,
        started,
        cwd,
        folder,
        key,
        record,
        noticed: inside ? -1 : 0,
        inside,
        before,
        saw,
        early,
        ...sets,
        start: Promise.resolve(true),
      });
      this.takenUp.add(record);
    }
  }

  /** The records of the turns that the engine before this one was measuring, and whose measurement can go on. */
  goneOnWith(): number[] {
    return [...this.bases.keys()];
  }

  /**
   * For a turn that began before this engine ran: its folder as the engine before this one last saw it before the turn,
   * for the turn's own measurement (TurnChanges.overRestart). One it had under way is measured from where its check
   * began. One it never heard of began after its last look, where the session's log shows that, and while no other
   * session was at work there. Undefined for any other, and for one in a folder inside its checkout, whose snapshots
   * are kept apart.
   */
  overRestart(
    record: number,
    session: string,
    startedAt: number,
    cwd: string | null | undefined,
  ): { cwd: string; tree: string; head: string | null } | undefined {
    const known = this.bases.get(record);
    if (known || startedAt >= this.since || !this.looks.size) return known;
    try {
      const at = cwd === undefined ? loggedFolder(this.db, session)[0] : cwd;
      if (!at || !this.teamOn(at) || folderKey(this.rootOf(at)) !== folderKey(at)) return undefined;
      const key = folderKey(at);
      const before = this.before(session, at, startedAt);
      const others = [...this.open.values(), ...this.closing].some((t) => t.session !== session && [...t.at].some((k) => touch(k, key)));
      if (!before || others) return undefined;
      const base = { cwd: at, tree: before.tree, head: before.head };
      this.bases.set(record, base);
      return base;
    } catch (error) {
      this.say(session, "couldn't tell what was there before a turn", error);
      return undefined;
    }
  }

  /**
   * Looks at a session's folder now, so that the turn which begins next has something to be compared with. Awaited
   * right before anything is handed over to the session (beforeHandoff). True when a look was begun and finished in
   * this call. False when none was: Team is off there, the folder can't be tracked, it couldn't be looked through, or
   * that took longer than a message can wait. That stops no message. The turn is then `unassessed`, unless an earlier
   * look serves. It never throws.
   */
  async baselineFor(session: string, folder: string): Promise<boolean> {
    try {
      if (!this.teamOn(folder)) return false;
      await this.within(this.look(this.rootOf(folder)));
      return true;
    } catch (error) {
      if (error instanceof TookTooLong) this.slow.add(session);
      this.say(session, "no look at the folder before a message", error);
      return false;
    }
  }

  /** Waits for a look as long as a message can. One that takes longer is left to itself: finished only then, it is later than the turn and serves the next one. */
  private async within(look: Promise<unknown>): Promise<void> {
    look.catch(() => {});
    let late: NodeJS.Timeout | undefined;
    const waited = new Promise<never>((_, reject) => {
      late = setTimeout(() => reject(new TookTooLong()), this.deps.waitMs ?? HANDOFF_WAIT_MS);
    });
    try {
      await Promise.race([look, waited]);
    } finally {
      clearTimeout(late);
    }
  }

  /**
   * Looks at a folder a task's session works in. `never`: nothing there can be looked at (it is gone, too large, or
   * Team is off there), so nothing is compared either. It throws where that can't be told now, or the look fails.
   */
  private async lookNow(folder: string): Promise<"seen" | "never"> {
    if (this.deps.placeNow(folder) === undefined) {
      this.outcomes.set(this.keyOf(folder), { at: this.steady(), ms: 0, blocker: { code: "unplaced", folder } });
      throw new LookFailure({ code: "unplaced", folder }, "which project it is in couldn't be read");
    }
    // Asked first: that places the folder, so its checkout is known.
    const on = this.teamOn(folder);
    const root = this.rootOf(folder);
    if (!on || this.deps.snapshots.skipReason(root) !== undefined) return "never";
    await this.look(root);
    return "seen";
  }

  /** The folders a session may be at work in now: the one its log named last, and the one its client has it in. What can't be told is left out. */
  foldersOf(session: string): string[] {
    let now: string | null | undefined;
    try {
      now = this.deps.folderNow?.(session);
    } catch {
      // Not to be told now: the log's stands.
    }
    return [...new Set([...loggedFolder(this.db, session), ...(now ? [now] : [])])];
  }

  /**
   * Whether Team is on in a folder's project now. Where the folder can't be placed at this moment, it is in the project
   * it was in before: the setting is still the one that project has now. Undefined for a folder never placed.
   */
  private teamIn(folder: string): boolean | undefined {
    // With Team off everywhere, no folder is even placed.
    if (!this.deps.teamOn()) return false;
    const at = this.placeOf(folder);
    return at && at.project !== null && this.deps.teamOn(at.project);
  }

  /** Where a folder is now, or where it was when that could last be read. Undefined for one never placed. */
  private placeOf(folder: string): FolderPlace | undefined {
    const now = this.deps.placeNow(folder);
    if (now) {
      this.places.set(folderKey(folder), now);
      // Its checkout is in the same project, and is asked for by its own name from here on.
      if (now.root) this.places.set(folderKey(now.root), { ...now, folder: now.root });
    }
    return now ?? this.places.get(folderKey(folder));
  }

  /** The path of a folder that is looked at from the repository's root, and the key of a file in it that is named from there. */
  private placeIn(key: string): string {
    const at = this.places.get(key);
    return at ? fromRoot(at) : "";
  }
  private fileKey(key: string, path: string): string {
    const at = this.places.get(key);
    return folderKey(join(at?.repository ?? at?.root ?? key, path));
  }

  /** The key of the checkout a folder is in, as it is now. */
  private keyOf(folder: string): string {
    return folderKey(this.placeOf(folder)?.root ?? folder);
  }

  /**
   * What a session at work in one folder may have changed of what a turn in another shows: everything in the same
   * checkout, and in one inside the other only what is in both.
   */
  reaches(from: string, folder: string): (path?: string) => boolean {
    const [there, key] = [this.keyOf(from), this.keyOf(folder)];
    return (path) => there === key || (path !== undefined && touch(there, key) && inside(this.fileKey(key, path), there));
  }

  /** The folder that is looked at for one a session works in: the project's checkout around it. Its own, while that isn't known. */
  private rootOf(folder: string): string {
    return this.places.get(folderKey(folder))?.root ?? folder;
  }

  private teamOn(folder: string): boolean {
    return this.teamIn(folder) === true;
  }

  /**
   * Everything written here about a folder, in one transaction that reads first whether Team is on there: it can be
   * turned off while the folder is looked at. False, and nothing is written, where it isn't on.
   */
  private write(folder: string, what: () => void): boolean {
    this.db.exec("SAVEPOINT team_look");
    try {
      const on = this.teamOn(folder);
      if (on) what();
      this.db.exec("RELEASE team_look");
      return on;
    } catch (error) {
      this.db.exec("ROLLBACK TO team_look; RELEASE team_look");
      throw error;
    }
  }

  /**
   * The folders to look at for a session: where it may be at work now, and for each task it is offered or holds every
   * other one it was seen in since the offer, which this one is noted among. Its own way back to one isn't always told,
   * so all of them are looked at whenever one is. Each by the checkout whose looks show it (holds).
   */
  private setOf(session: string): string[] {
    noteFolders(this.db, (s) => this.foldersOf(s), { session });
    const held = this.holds({ session }).filter((h) => !h.ended);
    const folders = held.length ? held.map((h) => h.seenAt) : this.foldersOf(session);
    return [...new Map(folders.map((folder) => [this.keyOf(folder), folder])).values()];
  }

  /**
   * What a message to a session waits for right before it is handed over: a look at each of its folders. Undefined, at
   * once and with nothing to wait for, where Team is off or no folder is known.
   */
  beforeHandoff(session: string): Promise<unknown> | undefined {
    this.slow.delete(session);
    try {
      if (!this.deps.teamOn()) return undefined;
      const folders = this.setOf(session).filter((folder) => this.teamOn(folder));
      if (!folders.length) return undefined;
      return Promise.all(folders.map((folder) => this.baselineFor(session, folder))).then((made) => {
        if (!this.slow.has(session)) this.heldFor.delete(session);
        return made;
      });
    } catch {
      return undefined;
    }
  }

  /** A wake-up of the session begins, and has a look of its own before it is handed over: what the last one said is over. */
  looksAnew(session: string): void {
    this.slow.delete(session);
  }

  /**
   * Whether the engine's own wake-up of a session, about to be handed over, is better held back: the look before it has
   * just taken too long, so the turn it starts could count as `unassessed`, and its task would wait for the owner. Such
   * a wake-up isn't urgent and is tried again a little later, LOOK_TRIES times in a row at the most: a folder that
   * always takes long stops nobody. Asked once for each such look, which settles it, however long the client took to be
   * ready in between: the next message begins with a look of its own. Somebody's own message goes on without the look.
   */
  unseen(session: string): boolean {
    if (!this.slow.delete(session)) return false;
    const held = (this.heldFor.get(session) ?? 0) + 1;
    if (held > LOOK_TRIES) this.heldFor.delete(session);
    else this.heldFor.set(session, held);
    return held <= LOOK_TRIES;
  }

  // ---- what a completion and an offer ask of the folders (TeamFolders) ----

  /**
   * Looks now at every folder the sessions of a task worked in, for the step that decides whether it is completed.
   * `next`: the folders of the sessions that what this decision sets free is offered to, looked at in the same moment
   * (beforeOffer), so the transaction that completes the task can offer the next. A checkout that is both is looked
   * at once. Those looks are waited for as long as the task's own take, and at least as long as a call can wait. One
   * that was over well before the last is made once more, within that time, and nothing else is waited for.
   */
  async lookAt(task: string, next: readonly string[] = []): Promise<FoldersLooked> {
    noteFolders(this.db, (session) => this.foldersOf(session), { task });
    const holds = this.holds({ task });
    const came = new Map<string, "seen" | "never" | "failed">();
    const own = Promise.all(
      [...new Map(holds.map((h) => [h.key, h.seenAt]))].map(async ([key, folder]) => {
        try {
          came.set(key, await this.lookNow(folder));
        } catch (error) {
          came.set(key, "failed");
          this.say("", "couldn't look at a folder before a decision", error);
        }
      }),
    );
    // Begun before anything is waited for: whoever asks for a look at a checkout in one moment shares it.
    let over = false;
    const beside = new Map<string, number>();
    const others = this.lookAll(next, beside, (look) =>
      this.within(look).catch((late) => (over ? Promise.reject(late) : Promise.race([look, own.then(() => Promise.reject(late))]))),
    );
    await own;
    over = true;
    await others;
    await this.lookAll(this.early(beside), beside, (look) => this.within(look));
    // By the names the ledger has for them, which can be the same for two claims and be shown by different looks.
    const all = (what: "seen" | "never", some: boolean) => {
      const is = (folder: string) => {
        const each = holds.filter((h) => h.folder === folder).map((h) => came.get(h.key) === what);
        return some ? each.some(Boolean) : each.every(Boolean);
      };
      return new Set(holds.map((h) => h.folder).filter(is));
    };
    return { seen: all("seen", false), never: all("never", true), places: this.placesOf(task), next: new Set(beside.keys()) };
  }

  /** The path from the repository's root to each folder the sessions of a task worked in, closed ones too, where it is known. */
  private placesOf(task: string): Map<string, string> {
    const rows = this.db.prepare("SELECT DISTINCT f.folder FROM team_hold_folders f JOIN team_holds h ON h.hold = f.hold WHERE h.task = ?").all(task);
    return new Map(
      (rows as Array<{ folder: string }>).flatMap(({ folder }) => {
        const at = this.placeOf(folder);
        return at ? [[folder, fromRoot(at)] as const] : [];
      }),
    );
  }

  /**
   * Looks at the folders of sessions a task may be offered to next: what changed there before that isn't about the
   * task. `patient`: each look is waited for to its end. Where one took long, the folders whose looks were over well
   * before it are looked at once more.
   */
  async beforeOffer(folders: readonly string[], patient = false): Promise<ReadonlySet<string>> {
    const looked = new Map<string, number>();
    const waited = (look: Promise<unknown>) => (patient ? look : this.within(look));
    await this.lookAll(folders, looked, waited);
    if (patient) await this.lookAll(this.early(looked), looked, waited);
    return new Set(looked.keys());
  }

  /** Looks at each of these folders before an offer. `looked`: when each look that was `waited` for to its end was over; one that failed, or wasn't, is taken out. */
  private lookAll(folders: readonly string[], looked: Map<string, number>, waited: (look: Promise<unknown>) => Promise<unknown>): Promise<unknown> {
    return Promise.all(
      folders.map(async (folder) => {
        looked.delete(folder);
        try {
          await waited(this.lookNow(folder));
          looked.set(folder, this.steady());
          this.waitedLong.delete(this.keyOf(folder));
        } catch (error) {
          // The look may still end well: that this offer couldn't wait for it is kept until one can.
          if (error instanceof TookTooLong) this.waitedLong.set(this.keyOf(folder), this.deps.waitMs ?? HANDOFF_WAIT_MS);
          this.say("", "no look at a folder before an offer", error);
        }
      }),
    );
  }

  /** The folders whose look was over well before now, while another was waited for: something may have changed there since. */
  private early(looked: ReadonlyMap<string, number>): string[] {
    const old = this.steady() - (this.deps.waitMs ?? HANDOFF_WAIT_MS);
    return [...looked].flatMap(([folder, at]) => (at < old ? [folder] : []));
  }

  // ---- the turns, as src/turn-records.ts tells them (TurnMeasurer) ----

  onTurn(e: TurnEvent, taken?: MarkTaken) {
    if (taken?.old) return; // a line of long ago, written again: no turn of now
    const session = `${e.agent}:${e.sessionId}`;
    const begins = taken?.moves?.some((m) => m.endedAt === null);
    // A mark the records couldn't decide, or a start that only ended the turn before it: a turn with no record.
    if (!taken?.moves || (e.phase === "start" && taken.moves.length && !begins)) this.untold(session);
    for (const move of taken?.moves ?? []) {
      if (move.record === undefined) continue; // no record yet, so no check of it either: it will be unassessed
      if (move.endedAt !== null) this.finish(move.record);
      else this.begin(session, move.record, move.startedAt, e.cwd);
    }
  }

  end(...[, , , record]: Parameters<TurnMeasurer["end"]>) {
    if (record !== undefined) this.finish(record);
  }

  /**
   * On each pass, once every mark read so far was given: a turn whose end wasn't told here ends, one that an earlier
   * engine's check is gone on with is looked at, and a check it left that can't be gone on with is given up.
   */
  settle() {
    try {
      for (const record of [...this.open.keys()]) {
        const r = this.db.prepare("SELECT ended_at FROM turn_records WHERE id = ?").get(record) as { ended_at: number | null } | undefined;
        if (!r || r.ended_at !== null) this.finish(record);
      }
      for (const record of this.takenUp) {
        const turn = this.open.get(record);
        if (turn) turn.start = this.startLooks(turn, true);
      }
      this.takenUp.clear();
      const measured = this.db.prepare("SELECT 1 FROM turn_records WHERE id = ? AND changes = 'pending'");
      for (const record of this.bases.keys()) if (!measured.get(record)) this.bases.delete(record);
      // Only those a run that hasn't ended still asks about: with Team off there is none, and nothing is written.
      const left = this.db
        .prepare(
          `SELECT k.turn FROM team_turn_checks k WHERE k.state = 'under-way' AND EXISTS (
             SELECT 1 FROM team_hold_turns v JOIN team_ruled_tasks rt ON rt.task = v.task WHERE v.turn = k.turn)`,
        )
        .all() as Array<{ turn: number }>;
      const lost = left.map((k) => Number(k.turn)).filter((turn) => !this.open.has(turn) && !this.checking.has(turn));
      for (const turn of lost) this.store(turn, null);
      if (lost.length) this.deps.onChange?.();
    } catch (error) {
      this.say("", "couldn't settle the turns' checks", error);
    }
  }

  /** Resolves once nothing begun so far is still running. */
  async settled(): Promise<void> {
    while (this.checking.size) await Promise.all(this.checking.values());
    await Promise.all([...this.open.values()].map((t) => t.start));
    await this.deps.snapshots.settled();
  }

  // ---- one turn ----

  /** A session's log told of a turn that has no record: noted for each task it is offered or holds. */
  private untold(session: string) {
    try {
      this.db
        .prepare(
          `INSERT INTO team_task_strays(task, kind, session, at) SELECT DISTINCT h.task, 'mark', h.session, ? FROM team_holds h
             JOIN team_ruled_tasks rt ON rt.task = h.task WHERE h.session = ? AND h.ended IS NULL`,
        )
        .run(this.now(), session);
    } catch (error) {
      this.say(session, "couldn't note a turn that has no record", error);
    }
  }

  /** The folder a turn runs in, and any other its session may be in by now, are ones it worked in for every task the turn is about, wherever the ledger puts it. */
  private worksIn(turn: Pick<Open, "session" | "record" | "cwd">) {
    const note = this.db.prepare(
      `INSERT OR IGNORE INTO team_hold_folders(hold, folder) SELECT v.hold, ? FROM team_hold_turns v
         JOIN team_ruled_tasks rt ON rt.task = v.task WHERE v.turn = ?`,
    );
    for (const folder of [turn.cwd, ...this.foldersOf(turn.session)]) note.run(folder, turn.record);
  }

  /** The turns whose time a look at a checkout can still say something of: at the turn's own with none named, and at one its session was never seen in. */
  private going(key?: string): Open[] {
    return [...this.open.values(), ...this.closing].filter((t) => !t.over.has(key !== undefined && t.at.has(key) ? key : t.key));
  }

  /**
   * Looks at every folder of a turn's session, the turn's own first. It fails when one of them couldn't be: what was put
   * back since would never be known. One where nothing can ever be looked at is the completion's to say.
   */
  private async lookAround(turn: Open, own: boolean): Promise<void> {
    const others = this.setOf(turn.session).filter((folder) => this.keyOf(folder) !== turn.key);
    for (const folder of others) turn.at.add(this.keyOf(folder));
    await Promise.all([own ? this.look(turn.folder) : undefined, ...others.map((folder) => this.lookNow(folder))]);
  }

  private begin(session: string, record: number, startedAt: number, cwd: string | null | undefined) {
    // One from before this engine is history being read, unless it began after the last look of the engine before it.
    if (this.open.has(record) || (startedAt < this.since && !this.looks.size)) return;
    try {
      const at = cwd === undefined ? loggedFolder(this.db, session)[0] : cwd;
      const place = at && this.teamOn(at) ? this.places.get(folderKey(at)) : undefined;
      if (!at || !place) return;
      const folder = this.rootOf(at);
      const key = folderKey(folder);
      const before = this.before(session, folder, startedAt);
      if (startedAt < this.since && !before) return;
      const looks = this.looks.get(key) ?? [];
      const keys = new Set([key, ...this.foldersOf(session).map((f) => this.keyOf(f))]);
      const around = [...this.open.values(), ...this.closing].filter((t) => [...t.at].some((k) => touch(k, key)));
      const turn: Open = {
        session,
        started: startedAt,
        cwd: at,
        folder,
        key,
        at: keys,
        record,
        noticed: this.begun,
        inside: false,
        over: new Set(),
        before,
        // Looks finished since the turn began, before it was noticed. A later one tells it itself (follow).
        saw: before ? looks.slice(looks.indexOf(before) + 1).map((l) => ({ key, files: l.since, early: true })) : [],
        early: before && !around.length && startedAt - before.finished <= SOON_MS ? "soon" : "anyone",
        beside: new Set(around.flatMap((t) => (t.session === session ? [] : [...t.at]))),
        start: Promise.resolve(false),
      };
      const on = this.write(at, () => {
        this.worksIn(turn);
        this.db.prepare("DELETE FROM team_turn_checks WHERE turn NOT IN (SELECT id FROM turn_records)").run();
        // What nobody goes on with any more: the check is over, and so is the turn's own measurement.
        this.db
          .prepare(
            `UPDATE team_turn_checks SET goes_on = NULL WHERE goes_on IS NOT NULL AND state <> 'under-way'
               AND turn NOT IN (SELECT id FROM turn_records WHERE changes = 'pending')`,
          )
          .run();
        // With nothing to compare it with, that is all it says. Its end is still looked at: that is the next turn's baseline.
        this.db
          .prepare("INSERT INTO team_turn_checks(turn, state, place, goes_on) VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING")
          .run(record, before ? "under-way" : "none", fromRoot(place), this.goesOn(turn));
      });
      if (!on) return;
      this.open.set(record, turn);
      // With no look before it, its own folder has nothing to be compared with until it ends.
      turn.start = this.startLooks(turn, before !== undefined);
      for (const t of this.going()) if (t.session !== session) for (const k of turn.at) t.beside.add(k);
    } catch (error) {
      this.say(session, "couldn't begin a turn's check", error);
    }
  }

  private startLooks(turn: Open, own: boolean): Promise<boolean> {
    return this.lookAround(turn, own).then(
      () => true,
      (error) => {
        this.say(turn.session, "couldn't look at the folders at a turn's start", error);
        return false;
      },
    );
  }

  /** What a turn's check is written down with: as it stands, or as it does with one look more. Null where it compares with nothing. */
  private goesOn(turn: Open, { saw = turn.saw, inside = turn.inside }: Partial<Pick<Open, "saw" | "inside">> = {}): string | null {
    if (!turn.before) return null;
    const { session, started, cwd, folder, early } = turn;
    const { tree, head, finished } = turn.before;
    const all: GoesOn = { session, started, cwd, folder, before: { tree, head, finished }, saw, early, at: [...turn.at], beside: [...turn.beside], inside };
    return JSON.stringify(all);
  }

  /**
   * The state of a folder before a turn that is going on, from the look its check begins at: for the turn's own
   * measurement, where that began too late (TurnChanges.earlier). None where another session was at work around the
   * turn: what had changed since might be anybody's. One from longer before says so by `alone`, which is asked when the
   * turn is over: whether no other session was at work there since. None for a turn in a folder inside its checkout, whose
   * snapshots are kept apart.
   */
  stateBefore(record: number, folder: string): Earlier | undefined {
    const turn = this.open.get(record);
    const look = turn?.before;
    if (!look || folderKey(folder) !== turn.key) return undefined;
    const { tree, head, finished } = look;
    if (turn.early === "soon") return { tree, head };
    const by = { left: this.deps.left, foldersOf: (session: string) => this.foldersOf(session) };
    const here = (folders: string[] | null) => folders?.some((other) => touch(this.keyOf(other), turn.key)) ?? true;
    return { tree, head, alone: () => !turn.beside.has(turn.key) && !workedBeside(this.db, record, by, "end", finished).some((o) => here(o.folders)) };
  }

  /**
   * Notes whether another session was at work in the turn's own checkout during it, by the turns seen here and by what
   * the records and the logs say (src/team-beside.ts): then nobody can say which of them changed a file. One in a
   * checkout inside this one, or around it, may only have changed what is in both.
   */
  private besides(turn: Open) {
    const by = { left: this.deps.left, foldersOf: (session: string) => this.foldersOf(session) };
    for (const { folders } of workedBeside(this.db, turn.record, by, "end"))
      for (const key of folders?.map((folder) => this.keyOf(folder)) ?? [turn.key]) turn.beside.add(key);
    if (turn.beside.has(turn.key)) this.db.prepare("UPDATE team_turn_checks SET alone = 0 WHERE turn = ?").run(turn.record);
    // Noted while it is known: once such a session is at work again, its client's word that it had left its turn is gone.
    const left = judgedBeside(this.db, turn.record, by, "end").flatMap((j) => (j.over ? [j.other] : []));
    this.db.prepare("UPDATE team_turn_checks SET left_turns = ? WHERE turn = ?").run(left.length ? JSON.stringify(left) : null, turn.record);
  }

  private finish(record: number) {
    const turn = this.open.get(record);
    if (!turn) return;
    this.open.delete(record);
    this.closing.add(turn);
    const check = async () => {
      let files: Checked[] | null = null;
      try {
        const noted = () => {
          this.worksIn(turn);
          this.besides(turn);
        };
        if (!this.write(turn.folder, noted)) return;
        // Asked for at once: what is put back from here on must have been seen.
        const [started] = await Promise.all([turn.start, this.lookAround(turn, true)]);
        if (started) files = this.sawIn(turn);
      } catch (error) {
        this.say(turn.session, "couldn't look at the folders at a turn's end", error);
      }
      // Nothing a look tells from here on would be in it, so none leaves anything to it.
      for (const key of [turn.key, ...turn.at]) turn.over.add(key);
      if (!turn.before) return;
      this.write(turn.folder, () => {
        this.besides(turn);
        this.store(record, files && this.sawIn(turn));
      });
    };
    this.checking.set(
      record,
      check()
        .catch((error) => this.say(turn.session, "couldn't note a turn's check", error))
        .finally(() => {
          this.closing.delete(turn);
          this.checking.delete(record);
          this.tidy(turn);
          this.deps.onChange?.();
        }),
    );
    // Also those it was only just seen in: the check began with looking at them.
    for (const key of turn.at) this.lastEnded.set(key, this.begun);
  }

  /**
   * What the looks saw from the one before a turn to its end, or null where one couldn't be compared. A file from up to
   * its start changed around it, and one that is also in another checkout where another session was at work is anyone's.
   */
  private sawIn(turn: Open): Checked[] | null {
    const saw: Checked[] = [];
    for (const { key, files, early } of turn.saw) {
      if (!files) return null;
      for (const file of files) {
        const at = this.fileKey(key, file.path);
        const anyones = [...turn.beside].some((k) => k !== turn.key && inside(at, k));
        saw.push(anyones || early ? { ...file, early: anyones ? "anyone" : turn.early } : file);
      }
    }
    return saw;
  }

  /** What a turn's check came to, once: every file, since each of them is the owner's to see. Null: it couldn't be made. */
  private store(record: number, files: Checked[] | null) {
    const once = files && [...new Map(files.map((f) => [`${f.path}\0${f.status}`, f])).values()];
    this.db
      .prepare("UPDATE team_turn_checks SET state = ?, files = ? WHERE turn = ? AND state = 'under-way'")
      .run(once ? "complete" : "failed", once && JSON.stringify(once), record);
  }

  // ---- the looks ----

  /** The time now, noting whether the clock was set back since it was last read here. */
  private clock(): number {
    const [at, steady] = [this.now(), this.steady()];
    const expected = this.read.at + steady - this.read.steady;
    if (at < expected - SET_BACK_MS) this.unclear = Math.max(this.unclear, expected);
    this.read = { at, steady };
    return at;
  }

  /**
   * The latest look at a folder that was finished before a turn's start mark. None when the clock was set back and the
   * mark's time could be from either side of that: a look made after the turn began could then seem earlier than it.
   */
  private before(session: string, folder: string, startedAt: number): Look | undefined {
    if (startedAt > this.clock() || startedAt <= this.unclear) return undefined;
    const log = (this.db.prepare("SELECT file FROM sessions WHERE key = ?").get(session) as { file: string | null } | undefined)?.file;
    // The engine before this one read the clock for itself: of its look, the session's own log has to show the order.
    const known = (l: Look) => !l.readTo || (!!log && l.readTo.has(log));
    return this.looks.get(folderKey(folder))?.findLast((l) => l.finished < startedAt && known(l));
  }

  /** Whether a folder that a log names is in a checkout. There can be hundreds of folders, so each is resolved once and only those inside are placed. */
  private isIn(cwd: string, key: string): boolean {
    const name = folderKey(cwd);
    const known = this.places.get(name);
    if (known) return folderKey(known.root ?? known.folder) === key;
    if (!this.real.has(name)) {
      const real = canonicalPath(cwd);
      this.real.set(name, real && folderKey(real));
    }
    const real = this.real.get(name);
    if (!real || !inside(real, key)) return false;
    const at = this.placeOf(cwd);
    if (!at) this.real.set(name, null);
    return !!at && folderKey(at.root ?? at.folder) === key;
  }

  /**
   * How long each log of the sessions in a checkout is now. One that can't be told is left out, and so is that of a
   * session only its client has there: with its log not named, a look by this engine is before none of its turns for
   * the next one, and such a turn is `unassessed`.
   */
  private logsOf(key: string): Record<string, number> {
    const rows = this.db
      .prepare("SELECT cwd, file FROM sessions WHERE cwd IS NOT NULL AND file IS NOT NULL ORDER BY updated_at DESC LIMIT ?")
      .all(LOGS_KEPT * 40) as Array<{ cwd: string; file: string }>;
    const logs: Record<string, number> = {};
    let n = 0;
    for (const { cwd, file } of rows) {
      if (!this.isIn(cwd, key)) continue;
      try {
        // A compressed log is read as its text, so its size says nothing of how far that goes.
        if (!isArchive(file)) logs[file] = statSync(file).size;
      } catch {
        // Gone, or not to be read just now.
      }
      if (++n === LOGS_KEPT) break;
    }
    return logs;
  }

  /**
   * Looks at a folder, from now or later but never from before: one look at a time, and whoever asks while one is
   * under way shares the one after it. It fails rather than leave anything out unsaid.
   */
  private look(folder: string): Promise<Look> {
    const key = folderKey(folder);
    const line = this.lines.get(key) ?? { tail: Promise.resolve(), next: null };
    this.lines.set(key, line);
    if (line.next) return line.next;
    const mine = line.tail.then(() => {
      line.next = null;
      return this.timed(key, folder, () => this.take(folder, key));
    });
    line.next = mine;
    line.tail = mine.then(
      () => {},
      () => {},
    );
    return mine;
  }

  /**
   * Whether a look could be made at the folders a session is at work in, for a plan's card: why one failed, null when
   * none did, undefined when that can't be told: no folder of it is known, or the first look at one is still going.
   * `also`: a folder its client lists it in, which an offer looks at too. A look that takes long and ends well is no
   * failure: an offer can wait for it. A folder that wasn't looked at in the last minute is tried now (`tryNow`):
   * what a look does first, with nothing kept of it. The card waits a moment for that, not as long as an offer
   * would: the owner's page waits for the card. A try that is over later tells the page, which then reads the card
   * again. Only told: an offer goes by its own look, and nothing a card reads changes what a look is compared with.
   */
  async suitability(session: string, also: readonly string[] = []): Promise<LookBlocker | null | undefined> {
    const folders = [...new Map([...this.foldersOf(session), ...also].map((folder) => [this.keyOf(folder), folder])).values()];
    if (!folders.length) return undefined;
    let unknown = false;
    for (const folder of folders) {
      const last = this.outcomes.get(this.keyOf(folder));
      if (!last || this.steady() - last.at > SUITABILITY_MS) {
        const look = this.tryNow(folder).then(
          () => {},
          () => {},
        );
        let late: NodeJS.Timeout | undefined;
        const over = await Promise.race([
          look.then(() => true),
          new Promise<boolean>((done) => {
            late = setTimeout(() => done(false), SUITABILITY_WAIT_MS);
          }),
        ]);
        clearTimeout(late);
        if (!over) void look.then(() => this.deps.onChange?.());
        if (!over && !last) {
          unknown = true;
          continue;
        }
      }
      const failed = this.failureOf(folder);
      if (failed) return failed;
    }
    return unknown ? undefined : null;
  }

  /** A look, or a try at one, with how it went kept for whoever asks why a folder can't be looked at (`blockerOf`). */
  private async timed<T>(key: string, folder: string, run: () => Promise<T>): Promise<T> {
    const began = performance.now();
    try {
      const look = await run();
      this.outcomes.set(key, { at: this.steady(), ms: Math.round(performance.now() - began), blocker: null });
      return look;
    } catch (error) {
      const blocker: LookBlocker = error instanceof LookFailure ? error.blocker : { code: "failed", folder, error: firstLine(error) };
      this.outcomes.set(key, { at: this.steady(), ms: Math.round(performance.now() - began), blocker });
      throw error;
    }
  }

  /**
   * Why the last look at a folder's checkout failed: null when it didn't, undefined when none was made yet. A look
   * that ended well is none, however long it took.
   */
  failureOf(folder: string): LookBlocker | null | undefined {
    const last = this.outcomes.get(this.keyOf(folder));
    return last && last.blocker;
  }

  /**
   * What keeps an offer from being made on a look at a folder's checkout, for the owner to be told: why the last look
   * failed, or, where none did, that the last offer waited for one longer than it may. Null when neither, undefined
   * when no look was made yet.
   */
  blockerOf(folder: string): LookBlocker | null | undefined {
    const failed = this.failureOf(folder);
    if (failed) return failed;
    const ms = this.waitedLong.get(this.keyOf(folder));
    return ms === undefined ? failed : { code: "too-slow", step: "wait", ms, folder: this.rootOf(folder) };
  }

  /**
   * Tries whether a look at a folder could be made, for a plan's card, and keeps nothing of it: the snapshot and the
   * look through the folder, as a look does them and under the same limits, but no look is counted, compared with
   * the one before or held against anybody's turn, and nothing is written to the ledger. How it went is kept
   * (`failureOf`), as a look's is. In the folder's own line, so it never runs beside a look there.
   */
  private async tryNow(folder: string): Promise<void> {
    if (this.deps.placeNow(folder) === undefined) {
      this.outcomes.set(this.keyOf(folder), { at: this.steady(), ms: 0, blocker: { code: "unplaced", folder } });
      return;
    }
    const on = this.teamOn(folder);
    const root = this.rootOf(folder);
    if (!on || this.deps.snapshots.skipReason(root) !== undefined) return;
    const key = folderKey(root);
    const line = this.lines.get(key) ?? { tail: Promise.resolve(), next: null };
    this.lines.set(key, line);
    // A look that is waiting to begin says as much as a try would, and one try serves all who ask meanwhile.
    const under = line.next?.then(
      () => {},
      () => {},
    );
    const shared = under ?? this.tries.get(key);
    if (shared) return shared;
    const mine = line.tail
      .then(() => this.timed(key, root, () => this.reach(root, key, async () => {}, true)))
      .then(
        () => {},
        () => {},
      )
      .finally(() => this.tries.delete(key));
    this.tries.set(key, mine);
    line.tail = mine;
    await mine;
  }

  /** Per checkout, by its key: the try at a look that is waiting or under way (`tryNow`). */
  private readonly tries = new Map<string, Promise<void>>();

  /**
   * What every look begins with: the folder's snapshot, and the rest of the folder looked through, with the snapshot
   * held while that goes on, since the store may be tidied meanwhile. It fails with which of them stopped it.
   * `trial`: for a try, which decides nothing about the folder (`WorkspaceSnapshots.snapshot`).
   */
  private async reach<T>(folder: string, key: string, then: (tree: string, left: Look["left"]) => Promise<T>, trial = false): Promise<T> {
    const tree = await this.deps.snapshots.snapshot(folder, { whole: true, trial }).catch((error) => {
      const said = firstLine(error);
      throw new LookFailure(
        ranOut(error) ? { code: "too-slow", step: "snapshot", ms: SNAPSHOT_MS, folder } : { code: "snapshot-failed", folder, error: said },
        said,
      );
    });
    const taking = {};
    this.taking.set(taking, { key, tree });
    try {
      this.keep(folder);
      return await then(tree, await this.leftOut(folder, key, tree));
    } finally {
      this.taking.delete(taking);
      this.keep(folder);
    }
  }

  /** When the earliest of the work began that is watched in this checkout: a claim or an offer, or what came after its last look. */
  private workBegan(key: string, last: Look): number {
    return Math.min(last.finished, ...this.holds().flatMap((h) => (h.key === key ? [Number(h.began)] : [])));
  }

  /** `again`: HEAD moved while this look was made the first time. */
  private async take(folder: string, key: string, again = false): Promise<Look> {
    const n = ++this.begun;
    // What had ended by now changed nothing after this look.
    const ended = this.holds().filter((h) => h.key === key && h.ended);
    const finished = [...this.closing].filter((t) => t.at.has(key));
    const began = headMark(folder);
    const made = await this.reach(folder, key, async (tree, left) => {
      const head = headMark(folder);
      // The files may be those of the branch that was left meanwhile, and would read as deleted at the next look. So it
      // is made anew, once: nobody has seen this one.
      if (head !== began && !again) return null;
      // The logs after the clock: what is beyond these lengths was written after both.
      const look: Look = { n, end: this.begun, tree, left, head, finished: this.clock(), since: null };
      const logs = this.logsOf(key);
      const last = this.looks.get(key)?.at(-1);
      if (last)
        look.since = await this.between(folder, last, look, this.workBegan(key, last)).catch((error) => {
          this.say("", "couldn't compare two looks at a folder", error);
          return null;
        });
      this.follow(folder, key, last, look, ended, logs);
      for (const turn of finished) turn.over.add(key);
      return look;
    });
    return made ?? this.take(folder, key, true);
  }

  /** The watched files in a checkout that a snapshot of it may have left out, among them all that git tracks there and that snapshot doesn't hold. */
  private async leftOut(folder: string, key: string, tree: string): Promise<Look["left"]> {
    // Without its .git a checkout is a plain folder: what was tracked there counts as gone. One git can't read fails.
    const at = this.places.get(key)?.repository;
    const repository = at && existsSync(join(at, ".git")) ? at : null;
    const held = new Set(repository ? (await this.deps.snapshots.paths(folder, tree)).map((path) => path.toLowerCase()) : []);
    const { entries, ms } = this.deps.limits ?? SCAN_LIMITS;
    const until = performance.now() + ms;
    const [tracked, submodules] = repository
      ? await Promise.all([trackedFiles(folder, repository, ms), submoduleRoots(folder, repository, ms)]).catch((error) => {
          if (!ranOut(error)) throw error;
          throw new LookFailure({ code: "too-slow", step: "git", ms, folder }, "git took too long to list the files it tracks there");
        })
      : [[], []];
    const rest = tracked.filter((path) => !held.has(path.toLowerCase()));
    const scan = await scanWatched(folder, { entries, ms: until - performance.now() }, this.placeIn(key), rest, { submodules });
    if (!("found" in scan))
      throw new LookFailure(
        { ...scan, folder },
        scan.code === "too-many-entries"
          ? `the folder holds more than ${scan.limit} files and folders outside what is passed by`
          : scan.code === "too-slow"
            ? `the folder took longer than ${Math.round(ms)} ms to look through`
            : `a folder in it couldn't be read (${scan.path || "."}: ${scan.error})`,
      );
    return scan.found;
  }

  /**
   * The folders of runs' tasks that weren't looked at since the claim or the offer ended (also when the task's
   * completion was the run's end, team_watched_tasks), each with the checkout whose looks show it: its own, or the
   * outermost one of the same claim or offer it is inside, as a registered folder in a project's own is.
   */
  private holds(of: { task?: string; session?: string } = {}): HoldIn[] {
    const rows = this.db
      .prepare(
        `SELECT f.hold, f.folder, f.closed, h.task, rt.run, h.began, h.ended IS NOT NULL AS ended FROM team_hold_folders f JOIN team_holds h ON h.hold = f.hold
           JOIN team_watched_tasks rt ON rt.task = h.task
          WHERE f.hold IN (SELECT hold FROM team_hold_folders WHERE closed = 0) AND (?1 IS NULL OR h.task = ?1)
            AND (?2 IS NULL OR h.session = ?2)`,
      )
      .all(of.task ?? null, of.session ?? null) as unknown as Array<Omit<HoldIn, "key" | "seenAt"> & { closed: number }>;
    const places = new Map(rows.map((r) => [r.folder, this.placeOf(r.folder)]));
    return rows.flatMap((r) => {
      if (r.closed) return [];
      const own = places.get(r.folder);
      // One that can't be placed, and wasn't before, is shown by nothing else: it may have been a checkout of its own.
      const outer = rows
        .flatMap((o) => (o.hold === r.hold && places.get(o.folder)?.root) || [])
        .sort((x, y) => x.length - y.length)
        .find((root) => own?.root && inside(folderKey(own.root), folderKey(root)) && this.places.get(folderKey(root))?.repository === own.repository);
      const seenAt = outer ?? own?.root ?? r.folder;
      return [{ ...r, key: folderKey(seenAt), seenAt }];
    });
  }

  /**
   * What changed in a folder since the last look at it goes to each turn whose check that is a part of, whatever the
   * folder looks like when the turn ends: one compared from no later than the last look, for what is in its own
   * checkout. For each task that was offered or held there meanwhile it is noted too, unless such a turn accounts for
   * it: one that is assessed for the task itself, or that went on all the while and is assessed for another task of
   * the run. With no look before this one nobody can tell what changed, and that is noted too. This look then takes
   * the last one's place, in one write with the notes.
   *
   * All of it at once, as the turns are when the comparison is made: nothing else runs from here to the end, so a turn
   * that begins or ends meanwhile is either told of what this look saw, or accounts for none of it.
   */
  private follow(folder: string, key: string, last: Look | undefined, look: Look, ended: readonly HoldIn[], logs: Record<string, number>) {
    const files = look.since;
    // Whoever is here by now, by its client too, was seen here.
    noteFolders(this.db, (session) => this.foldersOf(session));
    const going = this.going(key);
    const throughout = (t: Open) => last !== undefined && t.noticed < last.n;
    // Its own check began no later than the last look and goes on at least to this one.
    const told = going.filter(
      (t) =>
        t.before !== undefined &&
        last !== undefined &&
        (t.before === last || t.before.end < last.n) &&
        (t.key === key || (touch(t.key, key) && this.open.has(t.record))),
    );
    const its = this.db.prepare("SELECT 1 FROM team_hold_turns WHERE turn = ? AND task = ?");
    const anothers = this.db.prepare(
      "SELECT 1 FROM team_hold_turns v JOIN team_run_tasks rt ON rt.task = v.task WHERE v.turn = ? AND v.task <> ? AND rt.run = ? LIMIT 1",
    );
    const left = [...new Map(this.holds().flatMap((h) => (h.key === key ? [[h.task, h.run] as const] : [])))].flatMap(([task, run]) => {
      const own = (t: Open) => its.get(t.record, task) !== undefined;
      // No look before this one, and none before its own turn: that turn's finding says so already.
      if (!last && going.some((t) => !t.before && touch(t.key, key) && own(t))) return [];
      const covered = told.filter((t) => own(t) || (throughout(t) && anothers.get(t.record, task, run) !== undefined)).map((t) => t.key);
      return covered.some((k) => inside(key, k)) ? [] : [{ task, covered }];
    });
    // Whose it was can be said only of a turn that went on all the while, with no other beside it.
    const near = going.filter((t) => [...t.at].some((k) => touch(k, key)));
    const beside = [...this.lastEnded].some(([k, n]) => k !== key && n >= (last?.n ?? 0) && touch(k, key));
    const whose = files && near.length === 1 && throughout(near[0]) && !beside ? near[0].session : null;
    // What this look tells each of those turns. Written down with it, so that no engine has the one without the other.
    const tells = told.map((turn) => ({
      turn,
      saw: [
        ...turn.saw,
        { key, files: files && files.filter((f) => turn.key === key || inside(this.fileKey(key, f.path), turn.key)), early: !throughout(turn) },
      ],
      inside: turn.key === key ? turn.noticed < look.n : turn.inside,
    }));
    const on = this.write(folder, () => {
      for (const { turn, ...now } of tells)
        this.db.prepare("UPDATE team_turn_checks SET goes_on = ? WHERE turn = ? AND state = 'under-way'").run(this.goesOn(turn, now), turn.record);
      for (const { task, covered } of left) {
        const strayed = files?.filter((f) => !covered.some((k) => inside(this.fileKey(key, f.path), k))) ?? null;
        if (strayed?.length === 0) continue;
        this.db
          .prepare("INSERT INTO team_task_strays(task, kind, session, files, at) VALUES (?, 'folder', ?, ?, ?)")
          .run(task, whose, strayed && JSON.stringify(strayed), look.finished);
      }
      for (const h of ended) this.db.prepare("UPDATE team_hold_folders SET closed = 1 WHERE hold = ? AND folder = ?").run(h.hold, h.folder);
      this.db
        .prepare(
          `INSERT INTO team_folder_looks(folder, tree, left_out, head, logs, at) VALUES (?, ?, ?, ?, ?, ?)
           ON CONFLICT(folder) DO UPDATE SET tree = excluded.tree, left_out = excluded.left_out, head = excluded.head, logs = excluded.logs, at = excluded.at`,
        )
        .run(key, look.tree, JSON.stringify(Object.fromEntries(look.left)), look.head, JSON.stringify(logs), look.finished);
      this.db
        .prepare("DELETE FROM team_folder_looks WHERE folder NOT IN (SELECT folder FROM team_folder_looks ORDER BY at DESC, folder = ? DESC LIMIT ?)")
        .run(key, FOLDERS_KEPT);
    });
    if (!on) throw new Error("Team isn't on there any more");
    for (const { turn, ...now } of tells) Object.assign(turn, now);
    this.looks.set(key, [...(this.looks.get(key) ?? []), look].slice(-LOOKS_KEPT));
  }

  /**
   * Lets the store drop what is no longer needed of a checkout. A turn's own measurement does that for the folder the
   * turn ran in (src/turn-changes.ts), so this is for a checkout looked at only for sessions further in, and never while
   * a turn is measured there: the store doesn't know what that one still compares with.
   */
  private tidy(turn: Open) {
    if (folderKey(turn.cwd) === turn.key) return;
    try {
      const measured = this.db
        .prepare("SELECT s.cwd FROM turn_records t JOIN sessions s ON s.key = t.session WHERE s.cwd IS NOT NULL AND (t.ended IS NULL OR t.changes = 'pending')")
        .all() as Array<{ cwd: string }>;
      const there = [...measured, ...this.open.values(), ...this.closing].some(({ cwd }) => folderKey(cwd) === turn.key);
      if (!there) this.deps.snapshots.tidy(turn.folder);
    } catch (error) {
      this.say(turn.session, "couldn't tidy the looks at a folder", error);
    }
  }

  /** Has the store hold every state of a folder that something may still be compared with. */
  private keep(folder: string) {
    const key = folderKey(folder);
    const looks = this.looks.get(key) ?? [];
    const taking = [...this.taking.values()].filter((t) => t.key === key).map((t) => t.tree);
    // And what the turns that go on are measured from, by this engine or the next one.
    const turns = [...this.open.values(), ...this.closing].flatMap((t) => (t.key === key && t.before ? [t.before.tree] : []));
    const bases = [...this.bases.values()].flatMap((b) => (folderKey(b.cwd) === key ? [b.tree] : []));
    this.deps.snapshots.keep(folder, [...looks.map((l) => l.tree), ...taking, ...turns, ...bases]);
  }

  /**
   * What differs between two looks at a folder that always needs the owner: any file that is gone, and any with a
   * sensitive path. Named, as it is judged, by its path from the repository's root. A file that left the folder with
   * its branch, when the session went on to another, isn't gone, and one that came back so didn't change. What was
   * committed meanwhile, on that branch, on the one it is on now or on any other, counts though the folder doesn't show
   * it (src/branch-files.ts). What the branch it went to had before `since`, others did.
   */
  private async between(folder: string, from: Look, to: Look, since?: number): Promise<File[]> {
    const place = this.placeIn(folderKey(folder));
    const files: File[] = [];
    const changed = await this.deps.snapshots.changed(folder, from.tree, to.tree);
    // (One the first snapshot only left out was there before. So it isn't one that came back.)
    const asked = changed.filter((f) => !(f.status === "A" && from.left.has(f.path)));
    const { went, committed } = await this.deps.snapshots.leftBehind(folder, from.tree, { from: from.head, to: to.head }, asked, to.tree, {
      since,
      beside: from.left,
    });
    for (const f of [...changed.map((f) => ({ ...f, branch: went.has(f.path) })), ...committed]) {
      const file = changedFile(f, place);
      if (file.concern && !files.some((other) => other.path === file.path && other.status === file.status)) files.push(file);
    }
    // A checkout of its own inside the folder is passed by, so a look holds no file of it, and none is compared. Where
    // a folder became one between two looks, the files seen in it before read as gone, which asks the owner: making
    // a repository of a folder hides nothing that was seen there. The same holds once for a look made by an engine
    // from before checkouts were passed by.
    const differ = [...new Set([...from.left.keys(), ...to.left.keys()])].filter((path) => from.left.get(path) !== to.left.get(path));
    if (!differ.length) return files;
    // A file the snapshots hold is compared by what it says, above: one written again with the same text didn't change.
    const held = new Set([...(await this.deps.snapshots.paths(folder, from.tree)), ...(await this.deps.snapshots.paths(folder, to.tree))]);
    for (const path of differ) {
      if (held.has(path)) continue;
      const status = !from.left.has(path) ? "A" : !to.left.has(path) ? "D" : "M";
      const file = changedFile({ path, status }, place);
      if (file.concern && !files.some((other) => other.path === file.path && other.status === file.status)) files.push(file);
    }
    return files;
  }

  private say(session: string, what: string, error: unknown) {
    console.log(`[team] ${session ? `${session.slice(0, 20)}: ` : ""}${what} (${(error as Error).message})`);
  }
}
