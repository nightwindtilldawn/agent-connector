// Files that left a folder because its checkout moved to another branch, and not because anybody deleted them. A
// session that finishes one task on its branch and begins the next one's branch from `main` leaves the first task's
// files behind: they are gone from the folder and stand in the repository as they were. Without this every such file was
// called deleted, and a deletion is the owner's, so a worker with more than one branch couldn't finish a task by itself.
//
// That a branch has such a file somewhere in its history shows nothing: somebody may have deleted it there, or have
// deleted a copy of it here. What shows it is git's own record of where this checkout's HEAD went (its reflog). Between
// two looks at a folder it says at which commit each branch was left, and that commit says whether the file was still
// there. What was committed on a branch before it was left is told too: the folder doesn't show it any more. So is a file
// that came in between two looks, with a branch or a merge, and was taken out again before the second: neither look had it.
import { execFile, type ExecFileException } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, fstatSync, openSync, readSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { checkoutRoot, headFolderOf } from "./messaging/git-project.ts";

/** How many files are asked about at once. With more gone than that nothing is said of any. */
export const ASKED_MOST = 1000;
/** More than this was never written to a checkout's record between two looks. */
const LOG_MOST = 4 * 1024 * 1024;

/** The id git gives a file with this text. */
export const contentId = (text: Buffer) => createHash("sha1").update(`blob ${text.length}\0`).update(text).digest("hex");

/** What changed, as git names it: `old` is the path a renamed file had before. */
export interface Changed {
  status: "A" | "M" | "D" | "R";
  path: string;
  old?: string;
}

/** What the branches that a checkout left between two looks at it show. */
export interface LeftBehind {
  /** Of the files that are gone, those that went with a branch which still has them. */
  went: ReadonlySet<string>;
  /**
   * What was committed on a branch before it was left, and differs from what the folder held at the first look. And each
   * file that neither look can have shown: gone by a commit made here, or from the folder alone, though the branch had it.
   */
  committed: readonly Changed[];
}
const NOTHING: LeftBehind = { went: new Set(), committed: [] };

interface Move {
  from: string;
  to: string;
  said: string;
}

function checkoutOf(folder: string): string | null {
  for (let dir = folder; ; dir = dirname(dir)) {
    if (checkoutRoot(dir)) return dir;
    if (dirname(dir) === dir) return null;
  }
}

/** A part of the record of a checkout's HEAD, from `at` on and a line more before it, or null where there is none. */
function record(folder: string, at?: number): { text: string; size: number } | null {
  const root = checkoutOf(folder);
  const place = root && headFolderOf(root);
  if (!place) return null;
  let file: number;
  try {
    file = openSync(join(place, "logs", "HEAD"), "r");
  } catch {
    return null;
  }
  try {
    const { size } = fstatSync(file);
    const start = Math.max(0, (at ?? size) - 8192);
    if (size - start > LOG_MOST) throw new Error("the record of the checkout's branches grew too much");
    const bytes = Buffer.alloc(Math.max(0, size - start));
    readSync(file, bytes, 0, bytes.length, start);
    return { text: bytes.toString("latin1"), size };
  } finally {
    closeSync(file);
  }
}

const moveOf = (line: string): Move | null => {
  const m = /^([0-9a-f]{40,64}) ([0-9a-f]{40,64}) [^\t]*(?:\t(.*))?$/.exec(line);
  return m && { from: m[1], to: m[2], said: m[3] ?? "" };
};

/**
 * Where a folder's checkout stands in git's record of its HEAD: how long that is, and the commit it ends at. Read right
 * after a look at the folder, so that whatever it says later happened after the look. Null where there is no checkout,
 * or git keeps no such record for it: then nothing is ever said to have gone with a branch.
 */
export function headMark(folder: string): string | null {
  try {
    const found = record(folder);
    const last = found && moveOf(found.text.trimEnd().split("\n").at(-1)!);
    return last ? `${found.size} ${last.to}` : null;
  } catch {
    return null;
  }
}

/** Where HEAD went between two marks. It throws where the record isn't the one they were taken from any more. */
function moves(folder: string, from: string, to: string): Move[] {
  const [[start, commit], [end, last]] = [from, to].map((mark) => mark.split(" "));
  const length = Number(end) - Number(start);
  const found = length < 0 ? null : record(folder, Number(start));
  if (!found || found.size < Number(end)) throw new Error("git's record of the checkout's branches was written anew");
  const text = found.text.slice(0, found.text.length - (found.size - Number(end)));
  const lines = (part: string) => part.split("\n").filter(Boolean).map(moveOf);
  const before = lines(text.slice(0, text.length - length)).at(-1);
  const since = length ? lines(text.slice(text.length - length)) : [];
  let at = commit;
  for (const move of since) {
    if (move?.from !== at) throw new Error("git's record of the checkout's branches can't be followed");
    at = move.to;
  }
  if (before?.to !== commit || at !== last) throw new Error("git's record of the checkout's branches was written anew");
  return since as Move[];
}

/** One answer of the folder's own repository. Nothing is fetched, and no program is run that a repository or its owner named. */
function ask(folder: string, args: readonly string[], ms: number, stdin = ""): Promise<string> {
  const env = {
    ...process.env,
    ...{ GIT_DIR: undefined, GIT_WORK_TREE: undefined, GIT_INDEX_FILE: undefined, GIT_COMMON_DIR: undefined },
    GIT_NO_LAZY_FETCH: "1",
    GIT_OPTIONAL_LOCKS: "0",
  };
  const safe = ["--literal-pathspecs", "-c", "core.fsmonitor=false", "-c", "core.quotepath=off"];
  return new Promise((done, fail) => {
    const ended = (error: ExecFileException | null, out: string) => (error ? fail(error) : done(out));
    const child = execFile("git", [...safe, ...args], { cwd: folder, env, maxBuffer: 50 * 1024 * 1024, timeout: ms, windowsHide: true }, ended);
    child.stdin?.on("error", () => {}); // git may be gone before it has read it all: its own failure says so
    child.stdin?.end(stdin);
  });
}

/** The id of what each commit has at each path of the folder, or null where it has no file there. */
async function filesAt(
  folder: string,
  commits: readonly string[],
  paths: readonly string[],
  ms: number,
): Promise<(commit: string, path: string) => string | null> {
  const inside = relative(checkoutOf(folder) ?? folder, folder).replaceAll("\\", "/");
  const names = [...new Set(commits)].flatMap((c) => paths.map((p) => [c, p] as const));
  const asked = names.map(([c, p]) => `${c}:${inside ? `${inside}/` : ""}${p}\n`).join("");
  const said = names.length ? (await ask(folder, ["cat-file", "--batch-check=%(objecttype) %(objectname)"], ms, asked)).split("\n") : [];
  const ids = new Map(names.map(([c, p], i) => [`${c}:${p}`, /^blob ([0-9a-f]{40,64})$/.exec(said[i] ?? "")?.[1] ?? null]));
  return (commit, path) => ids.get(`${commit}:${path}`) ?? null;
}

/** A commit that was made here, as git's record tells it: where HEAD stood before, and for one put on another base again, where its branch stood before that. */
interface Made {
  commit: string;
  from: string;
  merge: boolean;
  was?: string;
}

/** One stay on a branch: the commit it began at, the one it was left at, and the commits made in it. */
interface Stay {
  start: string;
  end: string;
  made: Made[];
}

/** Where HEAD stayed between two marks. What only came in, with a merge or a reset, others had committed. */
function staysOf(folder: string, from: string, to: string): Stay[] {
  const at = from.split(" ")[1];
  const stays: Stay[] = [{ start: at, end: at, made: [] }];
  let was: string | undefined;
  for (const move of moves(folder, from, to)) {
    if (/^checkout: moving from /.test(move.said)) stays.push({ start: move.to, end: move.to, made: [] });
    const stay = stays.at(-1)!;
    stay.end = move.to;
    const again = /^(?:rebase|pull)\b[^:]*\(([a-z]+)\)/.exec(move.said)?.[1];
    if (again === "start") was = move.from;
    else if (again === "finish" || again === "abort") was = undefined;
    // A commit that is only put on another base says nothing new. What was decided by hand on the way does.
    else if (again) stay.made.push({ commit: move.to, from: move.from, merge: false, ...(again !== "continue" && again !== "edit" && was && { was }) });
    else if (/^(commit|cherry-pick|revert|am)\b/.test(move.said))
      stay.made.push({ commit: move.to, from: move.from, merge: /^commit \(merge\)/.test(move.said) });
  }
  return stays;
}

/** What each of these commits changed in the folder. Of a merge: what differs there from every branch it took. */
async function changedBy(folder: string, made: readonly Made[], ms: number): Promise<ReadonlyMap<string, readonly Changed[]>> {
  const of = new Map<string, Changed[]>();
  if (!made.length) return of;
  const args = ["diff-tree", "--stdin", "-r", "-c", "-M", "-z", "--no-ext-diff", "--relative", "--name-status"];
  const asked = made.map((m) => (m.merge ? m.commit : `${m.commit} ${m.from}`)).join("\n");
  const parts = (await ask(folder, args, ms, `${asked}\n`)).split("\0");
  // For each commit its id, and then each file's letters, one for each branch, with its path. A renamed one has both paths.
  let its: Changed[] = [];
  for (let i = 0; i + 1 < parts.length; ) {
    const head = parts[i++];
    if (/^[0-9a-f]{40,64}$/.test(head)) of.set(head, (its = []));
    else if (/^[RC]\d+$/.test(head)) its.push({ status: "R", old: parts[i++], path: parts[i++] });
    else its.push({ status: /^D+$/.test(head) ? "D" : /^A+$/.test(head) ? "A" : "M", path: parts[i++] });
  }
  return of;
}

/**
 * The files that commits made here took out of a branch, and those missing from the folder alone while its branch has
 * them. Two looks don't show one that came in between them, with a branch or a merge, nor one that the folder still
 * has. `told`: those that are known to be gone already.
 */
async function goneUnseen(
  folder: string,
  stays: readonly Stay[],
  told: ReadonlySet<string>,
  held: (paths: readonly string[]) => Promise<ReadonlyMap<string, readonly string[]>>,
  ms: number,
): Promise<string[]> {
  const by = await changedBy(
    folder,
    stays.flatMap((s) => s.made),
    ms,
  );
  const last = stays.at(-1)!;
  const missing = await ask(folder, ["diff-index", "-z", "--no-ext-diff", "--relative", "--name-only", "--diff-filter=D", last.end], ms);
  const found: Array<{ path: string; stay?: Stay; was?: string }> = missing.split("\0").flatMap((path) => (path ? [{ path }] : []));
  for (const stay of stays) {
    // What was made here first and taken out again was never anybody's.
    const own = new Set<string>();
    for (const made of stay.made)
      for (const f of by.get(made.commit) ?? []) {
        if (f.status === "A" || (f.status === "R" && own.delete(f.old!))) own.add(f.path);
        if (f.status === "D" && !own.delete(f.path)) found.push({ path: f.path, stay, was: made.was });
      }
  }
  const asked = found.filter((f) => !told.has(f.path));
  // A name that can't be asked about is told.
  const names = [...new Set(asked.map((f) => f.path))].filter((path) => !/[\r\n]/.test(path));
  const [had, at] = [await held(names), await filesAt(folder, [stays[0].start, ...asked.flatMap((f) => [f.stay?.end ?? [], f.was ?? []].flat())], names, ms)];
  const gone = asked.filter(({ path, stay, was }) => {
    // It was missing at the first look already, though its branch had it.
    if (!had.has(path) && at(stays[0].start, path) !== null) return false;
    // The branch has it again, or hadn't it before it was put on another base.
    return !(stay && at(stay.end, path) !== null) && !(was && names.includes(path) && at(was, path) === null);
  });
  return [...new Set(gone.map((f) => f.path))];
}

/**
 * What the branches show that a checkout left between two looks at its folder (`headMark`, taken after each).
 * `held`: the ids git would give what the folder held at the first look at each of these paths.
 *
 * A file that is gone went with its branch only where all of this holds:
 * - The commit at which the branch of the first look was left has it. So nobody had taken it out of that branch.
 * - It is there as the folder held it, or what was committed since is told (`committed`). So nothing of it was dropped.
 * - A branch of the repository still has that commit.
 * - The commit at which the checkout came to its present branch doesn't have it. So it wasn't taken out of this one.
 *
 * It throws where git can't say what happened between the looks, or not in time.
 */
export async function leftBehind(
  folder: string,
  marks: { from: string | null; to: string | null },
  gone: readonly string[],
  held: (paths: readonly string[]) => Promise<ReadonlyMap<string, readonly string[]>>,
  ms = 10_000,
): Promise<LeftBehind> {
  const { from, to } = marks;
  if (from === null || to === null || from === to) return NOTHING;
  const all = staysOf(folder, from, to);
  const [stays, last] = [all.slice(0, -1), all.at(-1)!];
  const [first] = all;

  const committed: Changed[] = [];
  for (const stay of stays) {
    if (stay.start === stay.end) continue;
    const args = ["diff-tree", "-r", "-M", "-z", "--no-ext-diff", "--relative", "--name-status", stay.start, stay.end];
    const parts = (await ask(folder, args, ms)).split("\0");
    const its: Changed[] = [];
    for (let i = 0; i + 1 < parts.length; ) {
      const letter = parts[i++][0];
      if (letter === "R" || letter === "C") its.push({ status: "R", old: parts[i++], path: parts[i++] });
      else its.push({ status: letter === "A" || letter === "D" ? letter : "M", path: parts[i++] });
    }
    if (stay !== first) {
      committed.push(...its);
      continue;
    }
    // What the folder held at the first look and was only committed since didn't change.
    const there = its.filter((f) => f.status !== "D" && !/[\r\n]/.test(f.path)).slice(0, ASKED_MOST);
    const [had, now] = [
      await held(there.map((f) => f.path)),
      await filesAt(
        folder,
        [stay.end],
        there.map((f) => f.path),
        ms,
      ),
    ];
    const same = new Set(there.filter((f) => had.get(f.path)?.includes(now(stay.end, f.path) ?? "")));
    committed.push(...its.filter((f) => !same.has(f)));
  }

  const told = new Set(committed.flatMap((f) => (f.status === "D" ? [f.path] : [])));
  for (const path of await goneUnseen(folder, all, told, held, ms)) committed.push({ status: "D", path });

  const asked = gone.length > ASKED_MOST ? [] : gone.filter((path) => !/[\r\n]/.test(path));
  const went = new Set<string>();
  if (stays.length && asked.length && (await ask(folder, ["for-each-ref", "--count=1", "--contains", first.end, "refs/heads", "refs/remotes"], ms)).trim()) {
    const [had, at] = [await held(asked), await filesAt(folder, [first.start, first.end, last.start], asked, ms)];
    for (const path of asked) {
      const left = at(first.end, path);
      if (left === null || at(last.start, path) !== null) continue;
      if (had.get(path)?.includes(left) || left !== at(first.start, path)) went.add(path);
    }
  }
  return { went, committed };
}
