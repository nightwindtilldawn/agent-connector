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
// And so is one that was changed by a commit on the branch that stays checked out, where the folder held the very same
// before, from the branch it was on: both looks have it, and the branch has something it didn't have. Nor does the folder
// show a commit that was put on another branch, or sent away, before its own was set back: what some branch still has of
// it is told, wherever this checkout stands by then.
import { execFile, type ExecFileException } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, fstatSync, openSync, readSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { checkoutRoot, headFolderOf } from "./messaging/git-project.ts";
import { sensitiveConcern } from "./team-sensitive.ts";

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
  /** Of the files that differ, those that only went, or came back, with a branch that was left and is as it was. */
  went: ReadonlySet<string>;
  /**
   * What was committed on a branch before it was left, and differs from what the folder held at the first look. What
   * commits made here changed on the branch that is still checked out, or on any other that has them now, where the folder
   * doesn't show it. And each file that neither look can have shown: gone by a commit made here, or from the folder
   * alone, though the branch had it.
   */
  committed: readonly Changed[];
}
const NOTHING: LeftBehind = { went: new Set(), committed: [] };
/** The ids git would give what the folder held at each of these paths, at the first look or at the second. */
type Held = (paths: readonly string[], look?: "second") => Promise<ReadonlyMap<string, readonly string[]>>;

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
 * Where a folder's checkout stands in git's record of its HEAD: how long that is, and the commit it ends at. A look at the
 * folder takes a while, and HEAD can move meanwhile. So what came after a look goes by the mark read right before it, and
 * what came before it by the one right after. Null where there is no checkout, or git keeps no such record for it: then
 * nothing is ever said to have gone with a branch.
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

/** A folder's path from the root of its checkout: '' there. */
const fromRoot = (folder: string) => relative(checkoutOf(folder) ?? folder, folder).replaceAll("\\", "/");

/** The id of what each commit has at each path of the folder, or null where it has no file there. */
async function filesAt(
  folder: string,
  commits: readonly string[],
  paths: readonly string[],
  ms: number,
): Promise<(commit: string, path: string) => string | null> {
  const inside = fromRoot(folder);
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
  /** The commits by which other branches were merged into it here, whether git made them by itself or not. */
  merges: string[];
  /** Where the other branches and tags are at now that have some of those commits, and not all that the end has of them. */
  kept: readonly string[];
}

/** Where HEAD stayed between two marks. What only came in, with a merge or a reset, others had committed. */
function staysOf(folder: string, from: string, to: string): Stay[] {
  const at = from.split(" ")[1];
  const stays: Stay[] = [{ start: at, end: at, made: [], merges: [], kept: [] }];
  let was: string | undefined;
  for (const move of moves(folder, from, to)) {
    if (/^checkout: moving from /.test(move.said)) stays.push({ start: move.to, end: move.to, made: [], merges: [], kept: [] });
    const stay = stays.at(-1)!;
    stay.end = move.to;
    if (/^commit \(merge\)|^(?:merge|pull)\b.*: Merge made by /.test(move.said)) stay.merges.push(move.to);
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

/**
 * Where the branches, local and remote, and the tags are at that have a commit made in this stay which its end hasn't, or
 * has with more on top of it. One that has the end as well has only what others added there since.
 */
async function keptAt(folder: string, { made, end }: Stay, ms: number): Promise<string[]> {
  const commits = [...new Set(made.map((m) => m.commit))];
  if (!commits.length) return [];
  const beyond = new Set((await ask(folder, ["rev-list", ...commits, "--not", end], ms)).split("\n"));
  const at = new Set<string>();
  for (const lost of [true, false]) {
    const has = commits.flatMap((commit) => (beyond.has(commit) === lost ? ["--contains", commit] : []));
    if (!has.length) continue;
    const which = [...has, ...(lost ? [] : ["--no-contains", end]), "--format=%(objectname) %(*objectname)"];
    // (Of a tag with a text of its own, the commit it names.)
    for (const line of (await ask(folder, ["for-each-ref", ...which, "refs/heads", "refs/remotes", "refs/tags"], ms)).split("\n"))
      if (line) at.add(line.trim().split(" ").at(-1)!);
  }
  return [...at];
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

/** What differs between two commits in the folder. */
async function changedIn(folder: string, from: string, to: string, ms: number): Promise<Changed[]> {
  const parts = (await ask(folder, ["diff-tree", "-r", "-M", "-z", "--no-ext-diff", "--relative", "--name-status", from, to], ms)).split("\0");
  const its: Changed[] = [];
  for (let i = 0; i + 1 < parts.length; ) {
    const letter = parts[i++][0];
    if (letter === "R" || letter === "C") its.push({ status: "R", old: parts[i++], path: parts[i++] });
    else its.push({ status: letter === "A" || letter === "D" ? letter : "M", path: parts[i++] });
  }
  return its;
}

/**
 * What commits made here changed on the branch that is still checked out, as it stands there now, and on every other that
 * has one of them by now (`kept`): one they were put on or sent to before their own was set back. `renamed` are the paths
 * that renamed files had before, by the stay. What only came in, with a merge or a reset, others had committed. A commit
 * that was only put on another base changed nothing where the branch had the same before. And what the folder held at the
 * first look, in no commit yet, was only committed since.
 */
async function changedHere(
  folder: string,
  stays: readonly Stay[],
  by: ReadonlyMap<string, readonly Changed[]>,
  held: Held,
  ms: number,
): Promise<{ files: Changed[]; renamed: ReadonlyMap<Stay, ReadonlySet<string>> }> {
  const files: Changed[] = [];
  const renamed = new Map<Stay, ReadonlySet<string>>();
  const first = stays[0].start;
  for (const stay of stays) {
    // For each path the branch's commit before each replay of a commit that changed it, or nothing for a new commit.
    const touched = new Map<string, Array<string | undefined>>();
    for (const made of stay.made)
      for (const f of by.get(made.commit) ?? [])
        for (const path of f.old ? [f.path, f.old] : [f.path]) touched.set(path, [...(touched.get(path) ?? []), made.was]);
    // All that differs where a branch was left is told already (`leftBehind`).
    const ends = [...(stay === stays.at(-1) ? [stay.end] : []), ...stay.kept].filter((end) => touched.size && end !== stay.start);
    const net: Array<{ end: string; f: Changed }> = [];
    for (const end of ends)
      for (const f of await changedIn(folder, stay.start, end, ms))
        if (f.status !== "D" && [f.path, f.old].some((p) => p && touched.has(p))) net.push({ end, f });
    // A name that can't be asked about is told, and so is every one past the most.
    const names = [...new Set(net.map(({ f }) => f.path))].filter((path) => !/[\r\n]/.test(path)).slice(0, ASKED_MOST);
    const [had, at] = [await held(names), await filesAt(folder, [first, ...ends, ...stay.made.flatMap((m) => m.was ?? [])], names, ms)];
    for (const { end, f } of net) {
      const now = at(end, f.path);
      const before = now !== null && touched.get(f.path)?.every((was) => was && at(was, f.path) === now);
      const carried = now !== null && had.get(f.path)?.includes(now) && at(first, f.path) !== now;
      if (!before && !carried) files.push(f);
    }
    renamed.set(stay, new Set(net.flatMap(({ f }) => f.old ?? [])));
  }
  return { files, renamed };
}

/**
 * What the merges made here left out of the branch they took: a file that one changed or added since the two parted, and
 * that the merge has as its own side had it. The folder shows nothing of that, and merged back it takes the other's work
 * away. Where its own side had renamed the file, git puts the other's change into the file's new place, and that is no
 * omission. Every branch or tag that has the merge is asked, this one and any other: what one of them has by now after all
 * it didn't leave out, and a merge that nothing has any more left out nothing.
 */
async function leftOut(folder: string, stays: readonly Stay[], ms: number): Promise<Changed[]> {
  const out: Changed[] = [];
  for (const stay of stays) {
    // A merge that was made anew, with other words or on another base, is told by git's record as any other commit.
    const made = [...new Set([...stay.merges, ...stay.made.map((m) => m.commit)])];
    const found = made.length ? await ask(folder, ["rev-list", "--no-walk", "--min-parents=2", "--parents", ...made], ms) : "";
    for (const line of found.split("\n").filter(Boolean)) {
      const [merge, own, ...others] = line.split(" ");
      // The end of this stay, where it has the merge and is checked out or a branch has it still. Then the others.
      const has = !(await ask(folder, ["rev-list", "--max-count=1", merge, "--not", stay.end], ms)).trim();
      const refs = ["for-each-ref", "--count=1", "--contains", stay.end, "refs/heads", "refs/remotes", "refs/tags"];
      const here = has && (stay === stays.at(-1) || !!(await ask(folder, refs, ms)).trim());
      const kept = await keptAt(folder, { ...stay, made: [{ commit: merge, from: merge, merge: true }] }, ms);
      const tips = [...(here ? [stay.end] : []), ...kept];
      if (!tips.length) continue;
      for (const other of others) {
        const base = (await ask(folder, ["merge-base", own, other], ms).catch(() => "")).trim();
        if (!base) continue;
        const theirs = (await changedIn(folder, base, other, ms)).filter((f) => f.status !== "D");
        // A name that can't be asked about isn't compared: as with any other, a deletion of it shows in the folder.
        const names = theirs.flatMap((f) => (/[\r\n]/.test(f.path) ? [] : [f.path]));
        const renames = new Map((await changedIn(folder, base, own, ms)).flatMap((f) => (f.old && !/[\r\n]/.test(f.path) ? [[f.old, f.path] as const] : [])));
        const at = await filesAt(folder, [merge, own, other, ...tips], [...new Set([...names, ...renames.values()])], ms);
        for (const path of names) {
          const place = at(own, path) === null ? renames.get(path) : undefined;
          if (place && at(merge, place) !== at(own, place)) continue;
          const [now, had, its] = [at(merge, path), at(own, path), at(other, path)];
          const without = its !== null && now === had && now !== its ? tips.filter((tip) => at(tip, path) !== its) : [];
          if (without.length) out.push({ status: without.some((tip) => at(tip, path) === null) ? "D" : "M", path });
        }
      }
    }
  }
  return out;
}

/**
 * The files that commits made here took out of a branch, and those missing from the folder alone while its branch has
 * them. Two looks don't show one that came in between them, with a branch or a merge, nor one that the folder still
 * has. `told`: those that are known to be gone already. `renamed`: the paths that renamed files had before, in each stay
 * and between the looks (null).
 */
async function goneUnseen(
  folder: string,
  stays: readonly Stay[],
  by: ReadonlyMap<string, readonly Changed[]>,
  told: ReadonlySet<string>,
  renamed: ReadonlyMap<Stay | null, ReadonlySet<string>>,
  held: Held,
  ms: number,
): Promise<string[]> {
  const last = stays.at(-1)!;
  const missing = await ask(folder, ["diff-index", "-z", "--no-ext-diff", "--relative", "--name-only", "--diff-filter=D", last.end], ms);
  const found: Array<{ path: string; stay?: Stay; was?: string }> = missing.split("\0").flatMap((path) => (path ? [{ path }] : []));
  for (const stay of stays) {
    // What was made here first and taken out again was never anybody's. But once the commit that made it was dropped, a
    // file of that name is another's.
    const own = new Set<string>();
    let last: string | undefined;
    for (const made of stay.made) {
      if (own.size && last !== made.from && (await ask(folder, ["rev-list", "--max-count=1", last!, "--not", made.from], ms)).trim()) own.clear();
      last = made.commit;
      for (const f of by.get(made.commit) ?? []) {
        const gone = f.status === "D" ? f.path : f.status === "R" ? f.old! : null;
        const mine = gone !== null && own.delete(gone);
        if (f.status === "A" || (f.status === "R" && mine)) own.add(f.path);
        // A file that has another name now is told under that one, if at all. It wasn't deleted.
        const named = f.status === "R" && [null, stay].some((of) => renamed.get(of)?.has(f.old!));
        if (gone !== null && !mine && !named) found.push({ path: gone, stay, was: made.was });
      }
    }
  }
  const asked = found.filter((f) => !told.has(f.path));
  // A name that can't be asked about is told.
  const names = [...new Set(asked.map((f) => f.path))].filter((path) => !/[\r\n]/.test(path));
  const ends = (stay?: Stay) => (stay ? [stay.end, ...stay.kept] : []);
  const [had, at] = [await held(names), await filesAt(folder, [stays[0].start, ...asked.flatMap((f) => [...ends(f.stay), f.was ?? []].flat())], names, ms)];
  const gone = asked.filter(({ path, stay, was }) => {
    // It was missing at the first look already, though its branch had it.
    if (!had.has(path) && at(stays[0].start, path) !== null) return false;
    // The branch has it again, with every other that has such a commit, or hadn't it before it was put on another base.
    return !(stay && ends(stay).every((end) => at(end, path) !== null)) && !(was && names.includes(path) && at(was, path) === null);
  });
  return [...new Set(gone.map((f) => f.path))];
}

/**
 * Which of the files that differ between two looks went with the branch of the first, or came back as it was left, and
 * weren't changed: the rules are at `leftBehind`. `away`: what commits took out of that branch before it was left.
 * `since`: when the work that is looked at began.
 */
async function wentWith(
  folder: string,
  stays: readonly Stay[],
  changed: readonly Changed[],
  away: ReadonlySet<string>,
  held: Held,
  ms: number,
  since?: number,
): Promise<ReadonlySet<string>> {
  const [first, last, went] = [stays[0], stays.at(-1)!, new Set<string>()];
  const place = fromRoot(folder);
  const names = (f: Changed) => [f.path, ...(f.old ? [f.old] : [])];
  // One that is still there is asked about only where somebody is to hear of it.
  const matters = (f: Changed) => names(f).some((path) => away.has(path) || sensitiveConcern(place ? `${place}/${path}` : path));
  const asked = [changed.filter((f) => f.status === "D"), changed.filter((f) => f.status !== "D" && matters(f))]
    .flatMap((files) => (files.length > ASKED_MOST ? [] : files))
    .filter((f) => !names(f).some((path) => /[\r\n]/.test(path)));
  if (first === last || !asked.length) return went;
  if (!(await ask(folder, ["for-each-ref", "--count=1", "--contains", first.end, "refs/heads", "refs/remotes"], ms)).trim()) return went;
  const paths = asked.flatMap(names);
  const there = asked.some((f) => f.status !== "D");
  // The commit both branches come from. With none, or where git can't say, nothing only went with a branch.
  const both = (await ask(folder, ["merge-base", first.end, last.start], ms).catch(() => "")).trim();
  if (!both) return went;
  // Where the present branch stood when the work began, if it is from after that commit. By its commits' own times: one
  // from the same second is taken for a later one.
  const then =
    since === undefined
      ? ""
      : (await ask(folder, ["rev-list", "--first-parent", "--max-count=1", `--before=${Math.floor(since / 1000) - 1}`, last.start], ms)).trim();
  const stoodAt = then && !(await ask(folder, ["rev-list", "--max-count=1", both, "--not", then], ms)).trim() ? then : both;
  const at = await filesAt(folder, [first.start, first.end, last.start, both, stoodAt], paths, ms);
  const [had, has] = [await held(paths), there ? await held(paths, "second") : new Map<string, readonly string[]>()];
  const same = (look: typeof had, path: string, id: string | null) => (id === null ? !look.has(path) : look.get(path)?.includes(id) === true);
  const stood = (path: string) => same(had, path, at(first.end, path)) && same(has, path, at(last.start, path)) && at(both, path) === at(last.start, path);
  for (const f of asked) {
    const left = at(first.end, f.path);
    const gone =
      left !== null && at(last.start, f.path) === null && at(stoodAt, f.path) === null && (had.get(f.path)?.includes(left) || left !== at(first.start, f.path));
    if (f.status === "D" ? gone : names(f).every(stood)) went.add(f.path);
  }
  return went;
}

/**
 * What the branches show that a checkout left between two looks at its folder. `marks`: where its HEAD stood (`headMark`)
 * right before the first of them and right after the second. `changed`: what differs between the two looks. `held`: the
 * ids git would give what the folder held then.
 *
 * A file that is gone went with its branch only where all of this holds:
 * - The commit at which the branch of the first look was left has it. So nobody had taken it out of that branch.
 * - It is there as the folder held it, or what was committed since is told (`committed`). So nothing of it was dropped.
 * - A branch of the repository still has that commit.
 * - The commit at which the checkout came to its present branch doesn't have it, and neither has the one that both
 *   branches come from, or else this one had lost it by the time the work began (`since`). So nobody took it out of this
 *   one meanwhile, also not in another worktree, of which the record of this HEAD says nothing.
 *
 * One that was changed there, or taken out, is back as it was before only where that commit has just what the folder held
 * at the first look, a branch still has it, and the folder now holds what the present branch had when the checkout came
 * to it. And that is what both branches began with: what the present one changed since comes with it, and is told.
 *
 * It throws where git can't say what happened between the looks, or not in time.
 */
export async function leftBehind(
  folder: string,
  { from, to }: { from: string | null; to: string | null },
  changed: readonly Changed[],
  held: Held,
  { ms = 10_000, since }: { ms?: number; since?: number } = {},
): Promise<LeftBehind> {
  if (from === null || to === null || from === to) return NOTHING;
  const all = staysOf(folder, from, to);
  const [first] = all;
  const nets = new Map<Stay, Changed[]>();
  for (const stay of all.slice(0, -1)) if (stay.start !== stay.end) nets.set(stay, await changedIn(folder, stay.start, stay.end, ms));
  const away = new Set(nets.get(first)?.flatMap((f) => (f.status === "D" ? [f.path] : [])));
  const went = await wentWith(folder, all, changed, away, held, ms, since);

  const committed: Changed[] = [];
  const before = (files: readonly Changed[]) => files.flatMap((f) => f.old ?? []);
  const renamed = new Map<Stay | null, ReadonlySet<string>>([[null, new Set(before(changed))]]);
  for (const [stay, its] of nets) {
    if (stay !== first) {
      committed.push(...its);
      continue;
    }
    // What the folder held at the first look and was only committed since didn't change. Nor did a file that was gone by
    // then, and is back now with the branch.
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
    committed.push(...its.filter((f) => !same.has(f) && !(f.status === "D" && went.has(f.path))));
  }

  const by = await changedBy(
    folder,
    all.flatMap((s) => s.made),
    ms,
  );
  for (const stay of all) stay.kept = await keptAt(folder, stay, ms);
  const here = await changedHere(folder, all, by, held, ms);
  const shown = new Set(changed.flatMap((f) => (went.has(f.path) ? [] : [f.path, f.old ?? []].flat())));
  committed.push(...here.files.filter((f) => !shown.has(f.path) || (f.old && !shown.has(f.old))));
  // The folder may show such a file as another thing: as new, where it was fetched back and not committed yet, or as the
  // old name of one that was never this file. Only a deletion that the folder shows says the same.
  const deleted = new Set(changed.flatMap((f) => (f.status === "D" && !went.has(f.path) ? [f.path] : [])));
  committed.push(...(await leftOut(folder, all, ms)).filter((f) => !(f.status === "D" ? deleted : shown).has(f.path)));
  for (const stay of all) renamed.set(stay, new Set([...before(nets.get(stay) ?? []), ...(here.renamed.get(stay) ?? [])]));
  const told = new Set(committed.flatMap((f) => (f.status === "D" ? [f.path] : [])));
  for (const path of await goneUnseen(folder, all, by, told, renamed, held, ms)) committed.push({ status: "D", path });
  return { went, committed };
}
