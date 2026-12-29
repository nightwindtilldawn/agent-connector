// Which branches get in each other's way, from Git's evidence alone. Pure: nothing here reads the ledger or runs Git, so
// the engine and the experiment (experiments/development/overlap.ts) go by the same rules.
import { above, type Change, type ConflictAt, type FileTouched, type Merge, type Touched } from "./git.ts";
import type { OverlapKind } from "./types.ts";

/** One side of a comparison: a branch's commit, or its uncommitted work committed on top of it. */
export interface Side {
  id: string;
  commit: string;
  /** What it did since it left the target. */
  change: Change;
  /**
   * What it does to the target as it is now, and by the names files have there: where the target renamed a file the
   * branch changed, that is its new name. Two that never named one file the same may still meet in it.
   */
  on: Touched;
}
/** Two that may meet. `shares`: they have commits in common that the target lacks. */
export interface Pair {
  a: Side;
  b: Side;
  shares: boolean;
}

/** What of a change decides whether another can touch it. */
interface Reach {
  paths: Set<string>;
  emptied: Set<string>;
  own: Set<string>;
}
const reach = ({ change, on }: Side): Reach => ({ paths: new Set(on.files.map((f) => f.path)), emptied: new Set(on.emptied), own: new Set(change.commits) });
const addsUnder = (files: readonly FileTouched[], folders: ReadonlySet<string>) =>
  folders.size > 0 && files.some((f) => f.how === "A" && above(f.path).some((folder) => folders.has(folder)));
/** A file on one side stands where the other has a folder. */
const inTheWay = (files: readonly FileTouched[], paths: ReadonlySet<string>) => files.some((f) => above(f.path).some((folder) => paths.has(folder)));

/**
 * The pairs whose merge has to be asked of Git: every pair that can conflict, and few others. Two changes of the target
 * can only meet at a path both touched, at a folder one emptied and the other added to, or where a file of one is a
 * folder of the other. Two branches that share commits the target lacks started from there and not from the target, so what each
 * did since isn't in these lists: they are always asked about. One that is the other's own beginning can't conflict.
 */
export function candidates(sides: readonly Side[]): Pair[] {
  const reaches = sides.map(reach);
  // By path first: most branches share nothing, and looking at every pair's lists would cost more than the merges.
  const holders = new Map<string, number[]>();
  for (const [i, r] of reaches.entries())
    for (const path of r.paths) {
      const at = holders.get(path);
      if (at) at.push(i);
      else holders.set(path, [i]);
    }
  const n = sides.length;
  const meeting = new Set<number>();
  for (const at of holders.values()) for (let i = 0; i < at.length; i++) for (let j = i + 1; j < at.length; j++) meeting.add(at[i]! * n + at[j]!);
  const pairs: Pair[] = [];
  for (let i = 0; i < n; i++)
    for (let j = i + 1; j < n; j++) {
      const [a, b, ra, rb] = [sides[i]!, sides[j]!, reaches[i]!, reaches[j]!];
      if (a.commit === b.commit || ra.own.has(b.commit) || rb.own.has(a.commit)) continue;
      const shares = a.change.commits.some((c) => rb.own.has(c));
      const may =
        shares ||
        meeting.has(i * n + j) ||
        addsUnder(b.on.files, ra.emptied) ||
        addsUnder(a.on.files, rb.emptied) ||
        inTheWay(b.on.files, ra.paths) ||
        inTheWay(a.on.files, rb.paths);
      if (may) pairs.push({ a, b, shares });
    }
  return pairs;
}

/** Every name of what a side touched: its own, and the target's. */
const named = ({ change, on }: Side) => new Set([...change.files, ...on.files].map((f) => f.path));

export interface Finding {
  kind: OverlapKind;
  paths: ConflictAt[];
}
/**
 * What a merge says of two sides. Null: they have nothing to do with each other, or it couldn't be made. `withTarget`:
 * one of them doesn't merge with the target itself, at these paths, so the two were merged as they are, and what the
 * target changed is in it. A conflict is theirs only at another path, one both of them touched: at these, all that is
 * known of the two is that both changed it.
 */
export function finding(merge: Merge, a: Side, b: Side, withTarget?: ReadonlySet<string>): Finding | null {
  if ("failed" in merge) return null;
  if (!merge.clean) {
    const [mine, theirs] = [named(a), named(b)];
    const paths = withTarget ? merge.conflicts.filter((c) => mine.has(c.path) && theirs.has(c.path) && !withTarget.has(c.path)) : merge.conflicts;
    if (paths.length) return { kind: "conflict", paths };
  }
  const theirs = new Set(b.on.files.map((f) => f.path));
  const both = a.on.files.filter((f) => theirs.has(f.path)).map((f) => ({ path: f.path, kind: "both changed it" }));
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
