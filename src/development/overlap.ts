// Which branches get in each other's way, from Git's evidence alone. Pure: nothing here reads the ledger or runs Git, so
// the engine and the experiment (experiments/development/overlap.ts) go by the same rules.
import type { Change, ConflictAt, FileTouched, Merge } from "./git.ts";
import type { OverlapKind } from "./types.ts";

/** One side of a comparison: a branch's commit, or its uncommitted work committed on top of it. */
export interface Side {
  id: string;
  commit: string;
  change: Change;
}

/** Every folder a path is in. */
function above(path: string): string[] {
  const folders: string[] = [];
  for (let at = path.lastIndexOf("/"); at > 0; at = path.lastIndexOf("/", at - 1)) folders.push(path.slice(0, at));
  return folders;
}

/** What of a change decides whether another can touch it. */
interface Reach {
  side: Side;
  paths: Set<string>;
  /** Folders it took a file out of: Git may take the whole folder for renamed, and move what others add there. */
  emptied: Set<string>;
  own: Set<string>;
}
function reach(side: Side): Reach {
  const gone = side.change.files.filter((f) => f.how === "D");
  return {
    side,
    paths: new Set(side.change.files.map((f) => f.path)),
    emptied: new Set(gone.flatMap((f) => above(f.path))),
    own: new Set(side.change.commits),
  };
}
const addsUnder = (files: readonly FileTouched[], folders: ReadonlySet<string>) =>
  folders.size > 0 && files.some((f) => f.how === "A" && above(f.path).some((folder) => folders.has(folder)));
/** A file on one side stands where the other has a folder. */
const inTheWay = (files: readonly FileTouched[], paths: ReadonlySet<string>) => files.some((f) => above(f.path).some((folder) => paths.has(folder)));

/**
 * The pairs whose merge has to be asked of Git: every pair that can conflict, and few others. Two changes can only
 * meet at a path both touched, at a folder one emptied and the other added to, or where a file of one is a folder of
 * the other. Two branches that share commits the target lacks started from there and not from the target, so what each
 * did since isn't in these lists: they are always asked about. One that is the other's own beginning can't conflict.
 */
export function candidates(sides: readonly Side[]): Array<[Side, Side]> {
  const reaches = sides.map(reach);
  // By path first: most branches share nothing, and looking at every pair's lists would cost more than the merges.
  const holders = new Map<string, number[]>();
  for (const [i, r] of reaches.entries())
    for (const path of r.paths) {
      const at = holders.get(path);
      if (at) at.push(i);
      else holders.set(path, [i]);
    }
  const meeting = new Set<number>();
  const n = sides.length;
  for (const at of holders.values()) for (let i = 0; i < at.length; i++) for (let j = i + 1; j < at.length; j++) meeting.add(at[i]! * n + at[j]!);
  const pairs: Array<[Side, Side]> = [];
  for (let i = 0; i < n; i++)
    for (let j = i + 1; j < n; j++) {
      const [a, b] = [reaches[i]!, reaches[j]!];
      if (a.side.commit === b.side.commit || a.own.has(b.side.commit) || b.own.has(a.side.commit)) continue;
      const may =
        meeting.has(i * n + j) ||
        a.side.change.commits.some((c) => b.own.has(c)) ||
        addsUnder(b.side.change.files, a.emptied) ||
        addsUnder(a.side.change.files, b.emptied) ||
        inTheWay(b.side.change.files, a.paths) ||
        inTheWay(a.side.change.files, b.paths);
      if (may) pairs.push([a.side, b.side]);
    }
  return pairs;
}

export interface Finding {
  kind: OverlapKind;
  paths: ConflictAt[];
}
/** What a merge says of two sides. Null: they have nothing to do with each other, or it couldn't be made. */
export function finding(merge: Merge, a: Side, b: Side): Finding | null {
  if ("failed" in merge) return null;
  if (!merge.clean) return { kind: "conflict", paths: merge.conflicts };
  const theirs = new Set(b.change.files.map((f) => f.path));
  const both = a.change.files.filter((f) => theirs.has(f.path)).map((f) => ({ path: f.path, kind: "both changed it" }));
  return both.length ? { kind: "overlap", paths: both } : null;
}

/** What an order goes by. */
export interface Rank {
  id: string;
  /** Ids it has to come after. */
  after: readonly string[];
  /** Its work is finished: reported complete, or its checks passed on this commit. */
  complete: boolean;
  /** How many others it conflicts with. */
  conflicts: number;
  files: number;
  at: number;
}

/** Which of two goes first by itself, and why. Dependencies are the caller's: see `ordered`. */
export function sooner(a: Rank, b: Rank): { first: Rank; why: string } {
  if (a.complete !== b.complete) return { first: a.complete ? a : b, why: "its work is finished" };
  if (a.conflicts !== b.conflicts) return { first: a.conflicts < b.conflicts ? a : b, why: "it conflicts with fewer branches" };
  if (a.files !== b.files) return { first: a.files < b.files ? a : b, why: "it changes fewer files" };
  if (a.at !== b.at) return { first: a.at < b.at ? a : b, why: "it is older" };
  return { first: a.id < b.id ? a : b, why: "nothing sets them apart" };
}

/**
 * All of them in the order they are best integrated: what something builds on first, then as `sooner` has it. A name in
 * `after` that isn't among them is left to the caller. Those that wait for each other in a circle are in no order.
 */
export function ordered(ranks: readonly Rank[]): { order: Array<{ id: string; why: string }>; circle: string[] } {
  const left = new Map(ranks.map((r) => [r.id, r]));
  const order: Array<{ id: string; why: string }> = [];
  while (left.size) {
    const free = [...left.values()].filter((r) => !r.after.some((id) => id !== r.id && left.has(id)));
    if (!free.length) return { order, circle: [...left.keys()].sort() };
    let best = free[0]!;
    let why = "the only one that is free to go";
    for (const r of free.slice(1)) {
      const s = sooner(best, r);
      best = s.first;
      why = s.why;
    }
    const waited = [...left.values()].filter((r) => r.after.includes(best.id)).length;
    order.push({ id: best.id, why: waited ? `${waited === 1 ? "another builds" : `${waited} others build`} on it` : why });
    left.delete(best.id);
  }
  return { order, circle: [] };
}
