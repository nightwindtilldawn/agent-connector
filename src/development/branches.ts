// The project's branches, whose they are, and where two of them meet (ADR 0010). One look reads Git, asks it for the
// merges it was never asked for, and records what it found in one transaction, each finding with the exact commits it is
// about. Nothing is held back by a finding: work goes on, and the sessions and the leader are told.
import { randomUUID } from "node:crypto";
import { statSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import type { Db } from "../db.ts";
import type { AgentAccess } from "../messaging/access.ts";
import { AuditLog } from "../messaging/audit.ts";
import { writeTransaction } from "../transaction.ts";
import type { AgentCaller } from "../working-claims.ts";
import { grantedActions } from "../working-roles.ts";
import {
  type Ask,
  type Change,
  type CheckoutAt,
  type FileTouched,
  gitFolder,
  type Head,
  type Merge,
  sideBySide,
  type SourceControl,
  type Touched,
  type Working,
} from "./git.ts";
import type { NoticeKind, Notices } from "./notices.ts";
import { candidates, type Finding, finding, type Rank, type Side, sooner } from "./overlap.ts";
import { BRANCH_NAME, DevelopmentError, type DevelopmentProjects } from "./settings.ts";
import type { BranchSource, BranchState, BranchView, CiSummary, OverlapView } from "./types.ts";

const DAY = 24 * 60 * 60_000;
/** A branch nobody registered and nobody works in is compared while its last commit is this recent. */
export const RECENT_MS = 7 * DAY;
/** The most branches one look compares, and the most checkouts it reads for uncommitted work. */
export const MOST_BRANCHES = 100;
const MOST_CHECKOUTS = 40;
/** A session's folder says where it works for this long after its last record. */
const AT_WORK_MS = DAY;
const PATHS_SHOWN = 20;
/** The branch everything is compared with. `chosen`: what Settings said when it was looked for. Null: nothing. */
type Target = Head & { chosen: string | null };
const TARGETS = ["refs/remotes/origin/main", "refs/heads/main", "refs/heads/master"];
/** Merges nobody asked about for this long are forgotten: they can be made again. */
const MERGES_KEPT_MS = 14 * DAY;

export interface BranchesDeps {
  projects: DevelopmentProjects;
  notices: Notices;
  source(project: string): SourceControl;
  access: Pick<AgentAccess, "check">;
  /** The project a session's folder is in, as the claims place it. */
  projectOf(workspace: string | null): string | null;
  /** Whether a designation reaches a task. None: one for a part of the project leads nothing here. */
  reaches?(designation: string, task: string): boolean;
  /** What is known of a commit's checks. */
  ci?: (project: string, commit: string) => CiSummary | null;
  clock?: () => number;
  onChange?: () => void;
}

export interface BranchRow {
  id: string;
  project: string;
  ref: string;
  checkout: string | null;
  session: string | null;
  source: BranchSource;
  task: string | null;
  pull: number | null;
  needs: string;
  state: BranchState;
  completed: string | null;
  commit_id: string;
  tree: string;
  base: string | null;
  files: number;
  work: string | null;
  committed_at: number;
  changed_at: number;
  seen_at: number;
}
interface OverlapRow {
  id: string;
  one: string;
  other: string | null;
  kind: "overlap" | "conflict";
  one_commit: string;
  other_commit: string;
  working: number;
  paths: string;
  count: number;
  told: string;
  turn: number;
  first: string | null;
  why: string;
  opened_at: number;
  at: number;
}

/** What one look did, also for the experiment's measurements. */
export interface Look {
  target: Head;
  branches: number;
  leftOut: number;
  /** Pairs there are, pairs that could meet, and merges Git was asked for now. */
  pairs: number;
  candidates: number;
  asked: number;
  conflicts: number;
  overlaps: number;
  ms: number;
}

/** A branch as this look sees it. */
interface Seen {
  id: string;
  head: Head;
  row: BranchRow | undefined;
  checkout: CheckoutAt | null;
  session: string | null;
  source: BranchSource;
  task: string | null;
  state: BranchState;
  change: Change;
  working: Working | null;
}

/** Who corrects a branch. `heldBy` null: nobody holds its task. */
interface Worker {
  sessions: readonly string[];
  heldBy?: null;
}

const PASSED = "Its task has passed to another session, and the branch with it.";
export const isOpen = (r: Pick<BranchRow, "state">) => r.state === "active" || r.state === "complete";

const lower = (path: string) => (process.platform === "win32" ? resolve(path).toLowerCase() : resolve(path));

export class Branches {
  private readonly db: Db;
  private readonly deps: BranchesDeps;
  private readonly clock: () => number;
  private readonly looking = new Map<string, Promise<Look>>();
  /**
   * Each project's changes by commit, and by the tree a branch gives on the target, against one target: the same two
   * never differ. Only the last look's are kept.
   */
  private readonly changes = new Map<string, { target: string; by: Map<string, Change>; on: Map<string, Touched> }>();
  private readonly looks = new Map<string, { at: number; look: Look | null; trouble: string | null }>();

  constructor(db: Db, deps: BranchesDeps) {
    this.db = db;
    this.deps = deps;
    this.clock = deps.clock ?? Date.now;
  }

  /** The branch everything is compared with, as it is now. */
  async target(project: string): Promise<Target> {
    const { target } = this.deps.projects.of(project);
    for (const name of target ? [`refs/heads/${target}`, `refs/remotes/${target}`] : TARGETS) {
      const found = await this.deps.source(project).commit(name);
      if (found) return { ...found, chosen: target, ref: name.replace(/^refs\/(heads|remotes)\//, "") };
    }
    throw new DevelopmentError("unknown", target ? `The project has no branch ${target}.` : "The project has no origin/main, main or master.");
  }

  /** What the last look compared with, whichever engine it was. Null: there was none. */
  lastTarget(project: string): Pick<Head, "ref" | "commit"> | null {
    const row = this.db.prepare("SELECT ref, commit_id FROM development_targets WHERE project = ?").get(project);
    return row ? { ref: String(row.ref), commit: String(row.commit_id) } : null;
  }
  /** Whether Settings say something else of the target than when it was last looked for. Which branch it is, the next look says. */
  retargeted(project: string): boolean {
    const row = this.db.prepare("SELECT chosen FROM development_targets WHERE project = ?").get(project);
    return row !== undefined && row.chosen !== this.deps.projects.of(project).target;
  }

  /** One look at a project. A call while one is running gets that one's answer. */
  observe(project: string): Promise<Look> {
    const running = this.looking.get(project);
    if (running) return running;
    const look = this.look(project)
      .then(
        (look) => {
          this.looks.set(project, { at: this.clock(), look, trouble: this.looks.get(project)?.trouble ?? null });
          return look;
        },
        (error: Error) => {
          const before = this.looks.get(project);
          if (before?.trouble !== error.message) this.deps.onChange?.();
          this.looks.set(project, { at: before?.at ?? this.clock(), look: before?.look ?? null, trouble: error.message });
          throw error;
        },
      )
      .finally(() => this.looking.delete(project));
    this.looking.set(project, look);
    return look;
  }

  /** A look that begins now: one that is under way may have read the branches before the caller's last commit. */
  async observeNow(project: string): Promise<Look> {
    await this.looking.get(project)?.catch(() => {});
    return this.observe(project);
  }

  private async look(project: string): Promise<Look> {
    const began = performance.now();
    const source = this.deps.source(project);
    const target = await this.target(project);
    const [{ branches, checkouts, merged }, rules] = await Promise.all([source.look(target.commit), source.rules(target.commit)]);
    const now = this.clock();
    const known = new Map(this.rows(project).map((r) => [r.ref, r]));
    const at = this.sessionsIn(checkouts, now);
    const checkoutOf = new Map(checkouts.flatMap((c) => (c.ref ? [[c.ref, c] as const] : [])));

    let leftOut = 0;
    const chosen: Array<{ head: Head; row: BranchRow | undefined; checkout: CheckoutAt | null; live: string[]; weight: number }> = [];
    for (const head of branches) {
      if (`origin/${head.ref}` === target.ref || head.ref === target.ref) continue;
      const row = known.get(head.ref);
      const checkout = checkoutOf.get(head.ref) ?? null;
      const live = checkout ? (at.get(checkout.path) ?? []) : [];
      const registered = row?.source === "registered";
      const old = now - head.at >= RECENT_MS;
      if (merged.has(head.ref) && !registered && !live.length && !(row && row.state !== "merged")) continue;
      if (!registered && !live.length && old) {
        if (!merged.has(head.ref)) leftOut++;
        continue;
      }
      chosen.push({ head, row, checkout, live, weight: registered ? 2 : live.length ? 1 : 0 });
    }
    chosen.sort((a, b) => b.weight - a.weight || b.head.at - a.head.at);
    leftOut += chosen.splice(MOST_BRANCHES).length;

    const changes = await this.read(
      project,
      source,
      target.commit,
      chosen.map((c) => c.head.commit),
      true,
    );
    let toRead = MOST_CHECKOUTS;
    const read = await sideBySide(chosen, 4, async ({ checkout, weight }) =>
      checkout && (weight > 0 || indexTouched(checkout, now)) && toRead-- > 0 ? source.working(checkout).catch(() => null) : null,
    );
    const seen = chosen.map(({ head, row, checkout, live }, i): Seen => {
      const [change, working] = [changes.get(head.commit)!, read[i]!];
      const registered = row?.source === "registered";
      const session = registered ? row.session : live.length === 1 ? live[0]! : null;
      // One that had commits of its own and has none now was merged. One that never had any only just began.
      const over = !change.commits.length && !working && !!row && (row.files > 0 || row.state === "merged");
      return {
        id: row?.id ?? `db-${randomUUID().slice(0, 12)}`,
        ...{ head, row, checkout, session, change, working },
        source: registered ? "registered" : live.length > 1 ? "several" : live.length ? "folder" : "unknown",
        task: registered && row.task ? row.task : session ? this.taskOf(session, project) : null,
        state: over ? "merged" : row?.completed === head.commit ? "complete" : "active",
      };
    });

    // A branch's side is its commit, or its uncommitted work on top of it. Work that couldn't be copied is known by name.
    const open = seen.filter((s) => s.state !== "merged");
    const works = await this.read(
      project,
      source,
      target.commit,
      open.flatMap((s) => s.working?.commit ?? []),
      false,
    );
    const sides = open.map((s) => {
      const work = s.working?.commit;
      return { id: s.id, commit: work ?? s.head.commit, change: work ? works.get(work)! : s.change, unread: s.working?.unread ?? [] };
    });
    const { found, failed, unmade, pairs, asked } = await this.compared(project, source, sides, target, rules);
    const changed = this.record(project, target, known, seen, merged, found, failed, now);
    this.looks.set(project, {
      at: now,
      look: this.looks.get(project)?.look ?? null,
      trouble: unmade ? `Git couldn't compare ${unmade} ${unmade === 1 ? "pair" : "pairs"} of branches. What was found of them before still stands.` : null,
    });
    if (changed) this.deps.onChange?.();
    return {
      target,
      branches: seen.length,
      leftOut,
      pairs: (sides.length * (sides.length - 1)) / 2,
      candidates: pairs,
      asked,
      conflicts: found.filter((x) => x.f.kind === "conflict").length,
      overlaps: found.filter((x) => x.f.kind === "overlap").length,
      ms: performance.now() - began,
    };
  }

  /** The commits' changes, from the last look where it read them. `renew`: forget the others. */
  private async read(project: string, source: SourceControl, target: string, commits: readonly string[], renew: boolean): Promise<Map<string, Change>> {
    const before = this.changes.get(project);
    const known = before?.target === target ? before.by : new Map<string, Change>();
    const missing = [...new Set(commits)].filter((c) => !known.has(c));
    const changes = await source.changes(missing, target);
    const by = new Map(renew ? commits.flatMap((c) => (known.has(c) ? [[c, known.get(c)!] as const] : [])) : known);
    for (const [i, change] of changes.entries()) by.set(missing[i]!, change);
    this.changes.set(project, { target, by, on: before?.target === target ? before.on : new Map() });
    return by;
  }

  /** What each of these trees has that the target doesn't, from the last look where it asked. The others are forgotten. */
  private async onTarget(project: string, source: SourceControl, target: Head, trees: readonly string[]): Promise<Map<string, Touched>> {
    const known = this.changes.get(project)!;
    const missing = [...new Set(trees)].filter((tree) => !known.on.has(tree));
    const answers = await source.differences(missing.map((tree) => [target.tree, tree] as const));
    const on = new Map([...known.on, ...answers.map((touched, i) => [missing[i]!, touched] as const)].filter(([tree]) => trees.includes(tree)));
    this.changes.set(project, { ...known, on });
    return on;
  }

  /**
   * Where the sides meet the target and each other. Two of them are compared as they would be integrated: each on the
   * target as it is now. Merged as they are, a branch that is behind would seem to conflict with every newer one, over
   * what the target changed between them.
   */
  private async compared(
    project: string,
    source: SourceControl,
    known: ReadonlyArray<Omit<Side, "on"> & { unread: readonly FileTouched[] }>,
    { commit: target, ...at }: Head,
    rules: string,
  ) {
    const base: Side = { id: "", commit: target, change: { base: null, tree: at.tree, files: [], emptied: [], commits: [] }, on: { files: [], emptied: [] } };
    const behind = known.filter((side) => side.change.base !== target && side.change.files.length > 0);
    const alone = await this.merged(
      source,
      behind.map((side) => ({ one: side.commit, other: target, base: null })),
      rules,
      target,
    );
    // Each side's tree on the target. None: it doesn't merge with the target itself, which is a finding of its own.
    const placed = new Map<string, string | null>(known.map((side) => [side.id, side.change.tree]));
    const stopped = new Map<string, string[]>();
    /** What Git makes of each on the target. Where it stopped, that is still where it put every file. */
    const given = new Map<string, string>();
    for (const [i, side] of behind.entries()) {
      const merge = alone.merges[i]!;
      placed.set(side.id, "clean" in merge && merge.clean ? merge.tree : null);
      if ("tree" in merge) given.set(side.id, merge.tree);
      if ("conflicts" in merge)
        stopped.set(
          side.id,
          merge.conflicts.map((c) => c.path),
        );
    }
    const touched = await this.onTarget(project, source, { commit: target, ...at }, [...given.values()]);
    const sides = known.map(({ unread, ...side }): Side => {
      const on = touched.get(given.get(side.id) ?? "");
      const [files, emptied] = [on?.files ?? side.change.files, on?.emptied ?? side.change.emptied];
      // One that doesn't merge with the target is compared by its own names too.
      if (placed.get(side.id) !== null) return { ...side, on: { files: [...files, ...unread], emptied } };
      const names = new Map([...side.change.files, ...files, ...unread].map((f) => [f.path, f]));
      return { ...side, on: { files: [...names.values()], emptied: [...new Set([...side.change.emptied, ...emptied])] } };
    });
    const byId = new Map(sides.map((side) => [side.id, side]));
    const pairs = candidates(sides);
    const joined = new Map<string, Promise<string>>();
    const onTarget = (side: Side) => {
      if (side.change.base === target) return side.commit;
      if (!joined.has(side.id)) joined.set(side.id, source.combined(placed.get(side.id)!, [target, side.commit]));
      return joined.get(side.id)!;
    };
    const asks = await sideBySide(pairs, 4, async ({ a, b, shares }): Promise<Ask> => {
      const [one, other] = [placed.get(a.id), placed.get(b.id)];
      if (!one || !other) return { one: a.commit, other: b.commit, base: null };
      // What they share isn't a change of either: only their commits say so.
      return shares ? { one: await onTarget(a), other: await onTarget(b), base: null } : { one, other, base: target };
    });
    const together = await this.merged(source, asks, rules, target);
    const results = [
      ...behind.map(({ id }, i) => ({ a: byId.get(id)!, b: base, merge: alone.merges[i]!, known: undefined })),
      ...pairs.map(({ a, b }, i) => {
        const raw = !placed.get(a.id) || !placed.get(b.id);
        return { a, b, merge: together.merges[i]!, known: raw ? new Set([a, b].flatMap((side) => stopped.get(side.id) ?? [])) : undefined };
      }),
    ];
    const unmade = results.filter((r) => "failed" in r.merge);
    return {
      found: results.flatMap(({ a, b, merge, known }) => {
        const f = finding(merge, a, b, known);
        return f ? [{ a, b, f }] : [];
      }),
      failed: new Set(unmade.map(({ a, b }) => pairKey(a.id, b.id))),
      unmade: unmade.length,
      pairs: pairs.length,
      asked: alone.asked + together.asked,
    };
  }

  /** The merges, from what Git said before where it was asked before. */
  private async merged(source: SourceControl, asks: readonly Ask[], rules: string, target: string) {
    const known = this.db.prepare("SELECT result FROM development_merges WHERE one = ? AND other = ? AND rules = ?");
    const named = asks.map(({ one, other, base }) => {
      const [first, second] = one < other ? [one, other] : [other, one];
      return { ask: { one: first, other: second, base }, key: [first, second, base ? `${rules} ${base}` : rules] as const };
    });
    const merges = named.map(({ key }) => {
      const row = known.get(...key) as { result: string } | undefined;
      return row ? (JSON.parse(row.result) as Merge) : null;
    });
    const wanted = [...new Map(named.flatMap((n, i) => (merges[i] ? [] : [[n.key.join("|"), n] as const]))).values()];
    const answers = new Map(
      (
        await source.merges(
          wanted.map((n) => n.ask),
          target,
        )
      ).map((merge, i) => [wanted[i]!.key.join("|"), merge]),
    );
    const now = this.clock();
    writeTransaction(this.db, () => {
      const add = this.db.prepare("INSERT OR REPLACE INTO development_merges (one, other, rules, result, used_at) VALUES (?, ?, ?, ?, ?)");
      // One that couldn't be made isn't an answer: it is asked again.
      for (const { key } of wanted) {
        const merge = answers.get(key.join("|"))!;
        if (!("failed" in merge)) add.run(...key, JSON.stringify(merge), now);
      }
      const used = this.db.prepare("UPDATE development_merges SET used_at = ? WHERE one = ? AND other = ? AND rules = ? AND used_at < ?");
      for (const [i, { key }] of named.entries()) if (merges[i]) used.run(now, ...key, now - DAY);
      this.db.prepare("DELETE FROM development_merges WHERE used_at < ?").run(now - MERGES_KEPT_MS);
    });
    return { merges: merges.map((m, i) => m ?? answers.get(named[i]!.key.join("|"))!), asked: wanted.length };
  }

  private record(
    project: string,
    target: Target,
    known: ReadonlyMap<string, BranchRow>,
    seen: readonly Seen[],
    merged: ReadonlySet<string>,
    found: ReadonlyArray<{ a: Side; b: Side; f: Finding }>,
    failed: ReadonlySet<string>,
    now: number,
  ) {
    return writeTransaction(this.db, () => {
      const last = this.lastTarget(project);
      let changed = last?.ref !== target.ref || last.commit !== target.commit || this.retargeted(project);
      this.db
        .prepare("INSERT OR REPLACE INTO development_targets (project, chosen, ref, commit_id, seen_at) VALUES (?, ?, ?, ?, ?)")
        .run(project, target.chosen, target.ref, target.commit, now);
      const before = new Map(this.rows(project).map((r) => [r.ref, r]));
      const put = this.db.prepare(
        `INSERT INTO development_branches (id, project, ref, checkout, session, source, task, pull, needs, state, completed, commit_id, tree, base, files, work, committed_at, changed_at, seen_at)
         VALUES ($id, $project, $ref, $checkout, $session, $source, $task, NULL, '[]', $state, $completed, $commit, $tree, $base, $files, $work, $committed, $now, $now)
         ON CONFLICT(project, ref) DO UPDATE SET checkout = $checkout, session = $session, source = $source, task = $task, state = $state,
           commit_id = $commit, tree = $tree, base = $base, files = $files, work = $work, committed_at = $committed, seen_at = $now,
           changed_at = CASE WHEN commit_id IS $commit AND work IS $work THEN changed_at ELSE $now END`,
      );
      const current = new Map<string, Seen>();
      for (const s of seen) {
        const row = before.get(s.head.ref);
        // Registered, released or completed while this look was reading: what the session said stands.
        const said = row && (row.source !== s.row?.source || row.session !== s.row?.session || row.task !== s.row?.task || row.completed !== s.row?.completed);
        const its =
          said && row.source === "registered"
            ? { session: row.session, source: row.source, task: row.task }
            : { session: s.session, source: s.source, task: s.task };
        const state: BranchState = s.state === "merged" ? "merged" : (row?.completed ?? null) === s.head.commit ? "complete" : "active";
        const work = s.working && JSON.stringify({ paths: s.working.files.length, commit: s.working.commit });
        const id = row?.id ?? s.id;
        if (row?.commit_id !== s.head.commit || row.work !== work || row.state !== state || row.session !== its.session) changed = true;
        put.run({
          $id: id,
          $project: project,
          $ref: s.head.ref,
          $checkout: s.checkout?.path ?? null,
          $session: its.session,
          $source: its.source,
          $task: its.task,
          $state: state,
          $completed: row?.completed ?? null,
          $commit: s.head.commit,
          $tree: s.head.tree,
          $base: s.change.base,
          $files: state === "merged" ? (row?.files ?? 0) : s.change.files.length,
          $work: work,
          $committed: s.head.at,
          $now: now,
        });
        // With what its session says it builds on now, and not when this look began.
        current.set(id, { ...s, id, ...its, state, row });
      }
      // One that is deleted, or isn't compared any more, keeps its row and its history. One written since this look
      // began was registered meanwhile: the next look sees it.
      const stays = (row: BranchRow) => row.state === "gone" || (row.state === "merged" && merged.has(row.ref));
      for (const row of before.values())
        if (!current.has(row.id) && !stays(row) && known.get(row.ref)?.seen_at === row.seen_at) {
          this.db.prepare("UPDATE development_branches SET state = 'gone', session = NULL, source = 'unknown', completed = NULL WHERE id = ?").run(row.id);
          changed = true;
        }
      return this.recordOverlaps(project, current, found, failed, now) || changed;
    });
  }

  private recordOverlaps(
    project: string,
    current: ReadonlyMap<string, Seen>,
    found: ReadonlyArray<{ a: Side; b: Side; f: Finding }>,
    failed: ReadonlySet<string>,
    now: number,
  ): boolean {
    let changed = false;
    const tells = this.deps.projects.of(project).mode === "coordinate";
    const audience = this.audience(project);
    const degree = new Map<string, number>();
    for (const { a, b, f } of found) if (f.kind === "conflict") for (const { id } of [a, b]) degree.set(id, (degree.get(id) ?? 0) + 1);
    const refIds = new Map([...current.values()].map((s) => [s.head.ref, s.id]));
    const rank = (s: Seen): Rank => ({
      id: s.id,
      after: (s.row ? (JSON.parse(s.row.needs) as string[]) : []).flatMap((ref) => refIds.get(ref) ?? []),
      // Checks speak for commits of its own. One that only has work nobody committed yet still stands on the target's.
      complete: s.state === "complete" || (!s.working && s.change.base !== s.head.commit && this.deps.ci?.(project, s.head.commit)?.state === "passed"),
      conflicts: degree.get(s.id) ?? 0,
      files: Math.max(s.change.files.length, s.working ? s.working.files.length + s.working.unread.length : 0),
      at: s.head.at,
    });
    const open = new Map(this.overlapRows(project).map((r) => [pairKey(r.one, r.other ?? ""), r]));
    const still = new Set<string>(failed);
    for (const { a, b, f } of found) {
      const [one, other] = !b.id || a.id < b.id ? [a, b] : [b, a];
      const [s, t] = [current.get(one.id)!, other.id ? current.get(other.id)! : null];
      let [first, why]: [string | null, string] = [null, "the target already has it"];
      if (t) {
        const [r, q] = [rank(s), rank(t)];
        const needs = r.after.includes(q.id) ? q : q.after.includes(r.id) ? r : null;
        const best = needs ? { first: needs, why: "the other builds on it" } : sooner(r, q);
        [first, why] = [best.first.id, best.why];
      }
      const name = pairKey(one.id, other.id);
      still.add(name);
      const row = open.get(name);
      const paths = JSON.stringify(f.paths.slice(0, PATHS_SHOWN));
      const working = Number([s, t].some((x) => x?.working));
      const id = row?.id ?? `do-${randomUUID().slice(0, 12)}`;
      // Another kind, or a further path, is something new to tell.
      const told = new Set<string>(row?.kind === f.kind ? JSON.parse(row.told) : []);
      const turn = !row ? 0 : Number(row.turn) + Number(f.paths.some((p) => !told.has(p.path)));
      const allTold = JSON.stringify([...new Set([...told, ...f.paths.map((p) => p.path)])].slice(0, 500));
      if (!row)
        this.db
          .prepare(
            `INSERT INTO development_overlaps (id, project, one, other, kind, one_commit, other_commit, working, paths, count, told, first, why, opened_at, at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(id, project, one.id, other.id || null, f.kind, one.commit, other.commit, working, paths, f.paths.length, allTold, first, why, now, now);
      else
        this.db
          .prepare(
            "UPDATE development_overlaps SET kind = ?, turn = ?, one_commit = ?, other_commit = ?, working = ?, paths = ?, count = ?, told = ?, first = ?, why = ?, at = ? WHERE id = ?",
          )
          .run(f.kind, turn, one.commit, other.commit, working, paths, f.paths.length, allTold, first, why, now, id);
      if (!row || row.kind !== f.kind || row.paths !== paths) changed = true;
      if (row && row.kind !== f.kind) this.deps.notices.withdraw(id);
      const refs = [s.head.ref, t?.head.ref ?? null];
      const facts = {
        branches: refs,
        commits: [one.commit, other.commit],
        paths: f.paths.slice(0, PATHS_SHOWN),
        count: f.paths.length,
        uncommitted: !!working,
      };
      const all = { ...facts, order: { first: first ? current.get(first)!.head.ref : null, why } };
      // One nobody has read yet says what is so now, and not what was when it was written.
      if (row && row.kind === f.kind) this.deps.notices.renew(id, f.kind, all);
      // Said at every look, and heard once: whoever takes a branch on, or leads, since the last look is told now.
      if (!tells) continue;
      const about = refs.filter((ref) => ref !== null);
      this.deps.notices.tell(project, audience(f.kind, about)!, f.kind, id, `${f.kind}:${id}:${turn}`, about, all);
    }
    for (const [name, row] of open)
      if (!still.has(name)) {
        this.db.prepare("UPDATE development_overlaps SET closed_at = ?, at = ? WHERE id = ?").run(now, now, row.id);
        this.deps.notices.withdraw(row.id);
        changed = true;
      }
    return changed;
  }

  // ---- whose they are ----

  /** The top sessions at work in each checkout, by its path: each in the innermost checkout its folder is in. */
  private sessionsIn(checkouts: readonly CheckoutAt[], now: number): Map<string, string[]> {
    const roots = checkouts.map((c) => ({ path: c.path, at: lower(c.path) })).sort((a, b) => b.at.length - a.at.length);
    const rows = this.db
      .prepare("SELECT key, cwd FROM sessions WHERE cwd IS NOT NULL AND updated_at > ? AND parent IS NULL ORDER BY key")
      .all(now - AT_WORK_MS) as Array<{ key: string; cwd: string }>;
    const at = new Map<string, string[]>();
    for (const { key, cwd } of rows) {
      const folder = lower(cwd);
      const root = roots.find((r) => folder === r.at || folder.startsWith(r.at + sep));
      if (root) at.set(root.path, [...(at.get(root.path) ?? []), key]);
    }
    return at;
  }

  /** The task a session holds, when it holds exactly one. */
  private taskOf(session: string, project: string): string | null {
    const rows = this.db.prepare("SELECT task FROM work_claims WHERE session = ? AND project = ? AND state = 'active' LIMIT 2").all(session, project);
    return rows.length === 1 ? String(rows[0]!.task) : null;
  }

  /** The last claim on each task that a branch is registered for: the one that holds it, or where nobody does, the one before. */
  private claims(project: string): Map<string, { session: string; state: string }> {
    const rows = this.db
      .prepare(
        `SELECT task, session, state FROM work_claims WHERE project = $project
           AND task IN (SELECT task FROM development_branches WHERE project = $project AND source = 'registered') ORDER BY state = 'active', acquired_at, rowid`,
      )
      .all({ $project: project }) as Array<{ task: string; session: string; state: string }>;
    return new Map(rows.map((c) => [c.task, c]));
  }
  /**
   * The session that had a registered branch's task last, where that is another one than registered it. The branch went to
   * that one with the task, and the earlier session has no say in it any more: not while that one holds the task, and not
   * once it is through with it either. Null where its own session had the task last.
   */
  passed(project: string): (b: Pick<BranchRow, "source" | "session" | "task">) => string | null {
    const claims = this.claims(project);
    return ({ source, session, task }) => {
      const last = source === "registered" && task ? claims.get(task)?.session : undefined;
      return last && last !== session ? last : null;
    };
  }
  /** The branches whose task this session holds and another one registered. */
  toTakeOver(project: string, session: string): Array<{ branch: string; task: string }> {
    const [claims, passed] = [this.claims(project), this.passed(project)];
    return this.rows(project).flatMap((r) =>
      isOpen(r) && passed(r) === session && claims.get(r.task!)!.state === "active" ? [{ branch: r.ref, task: r.task! }] : [],
    );
  }
  /**
   * Who corrects a branch: whoever holds its task now. `heldBy` null: nobody holds it. Then it is for those who lead to
   * decide, and for the session that had the task last only where that finished it and still knows the branch best.
   */
  worker(project: string, { session, source, task }: BranchRow, leaders: readonly string[], claims = this.claims(project)): Worker {
    if (!session) return { sessions: leaders };
    if (source !== "registered" || !task) return { sessions: [session] };
    const last = claims.get(task);
    if (last?.state === "active") return { sessions: [last.session] };
    return { sessions: last?.state === "completed" ? [last.session, ...leaders] : leaders, heldBy: null };
  }
  /**
   * Whom a finding about some branches is for now, by what it is. It is asked when the finding is written down and again
   * whenever it is handed over: a task passes on in between, and seeing a branch doesn't make it a session's to correct.
   * Null: the finding goes by something else than who works on a branch or leads there.
   */
  audience(project: string): (kind: NoticeKind, refs: readonly string[]) => readonly string[] | null {
    const [rows, claims, roles] = [new Map(this.rows(project).map((r) => [r.ref, r])), this.claims(project), this.roles(project)];
    return (kind, refs) => {
      const its = refs.flatMap((ref) => rows.get(ref) ?? []);
      const leaders = roles.flatMap((role) => (role.whole || its.some((r) => role.reaches(r.task)) ? [role.session] : []));
      const workers = (leading: readonly string[]) => its.flatMap((r) => this.worker(project, r, leading, claims).sessions);
      if (kind === "ci-silent") return leaders;
      if (kind === "ci-failed" || kind === "ci-verified") return workers(leaders);
      if (kind === "overlap") return workers([]);
      return kind === "conflict" || kind === "ci-escalated" || kind === "integration-failed" ? [...workers([]), ...leaders] : null;
    };
  }

  /** Every live leading role in the project, and what it reaches: all of it, or only the tasks of a workstream or of one run. */
  private roles(project: string) {
    const rows = this.db
      .prepare(
        `SELECT id, session, schema, actions, scope = '' AND NOT EXISTS (SELECT 1 FROM team_autonomy_standbys s WHERE s.designation = d.id) AS whole
           FROM work_designations d WHERE project = ? AND state = 'live'`,
      )
      .all(project) as Array<{ id: string; session: string; schema: string; actions: string; whole: number }>;
    return rows
      .filter((r) => grantedActions(r)?.includes("offer"))
      .map((r) => ({ session: r.session, whole: !!r.whole, reaches: (task: string | null) => !!r.whole || (!!task && !!this.deps.reaches?.(r.id, task)) }));
  }
  /** The sessions that lead in the project, and with `tasks` also those that lead only a part of it with one of these in it. */
  leaders(project: string, tasks: ReadonlyArray<string | null> = []): string[] {
    return [...new Set(this.roles(project).flatMap((r) => (r.whole || tasks.some(r.reaches) ? [r.session] : [])))];
  }
  /** What concerns a session now, by the names of branches: its own ones, those it leads, or all of them where it leads the project. */
  concerns(project: string, session: string): (refs: readonly string[]) => boolean {
    const its = this.roles(project).filter((r) => r.session === session);
    if (its.some((r) => r.whole)) return () => true;
    const passed = this.passed(project);
    const rows = this.rows(project).filter((r) => (passed(r) ?? r.session) === session || its.some((role) => role.reaches(r.task)));
    return (refs) => rows.some((r) => refs.includes(r.ref));
  }
  /** The tasks whose review this session has open now. */
  reviewing(project: string, session: string): Set<string> {
    const its = this.db.prepare("SELECT DISTINCT task FROM work_reviews WHERE session = ? AND project = ? AND state = 'active'").all(session, project);
    return new Set(its.map((r) => String(r.task)));
  }
  /** Every session that holds, held or registered the work of these tasks. */
  workersOf(project: string, tasks: ReadonlySet<string>): string[] {
    const rows = this.db.prepare(
      `SELECT session FROM work_claims WHERE project = $project AND task IN (SELECT value FROM json_each($tasks))
       UNION SELECT session FROM development_branches WHERE project = $project AND session IS NOT NULL AND task IN (SELECT value FROM json_each($tasks))`,
    );
    return rows.all({ $project: project, $tasks: JSON.stringify([...tasks]) }).map((r) => String(r.session));
  }
  /** Of the names of branches, whether one is of such a task. The reviewer reads that branch and its checks, and decides nothing about it. */
  reviews(project: string, session: string): (refs: readonly string[]) => boolean {
    const tasks = this.reviewing(project, session);
    const rows = tasks.size ? this.rows(project).filter((r) => r.task !== null && tasks.has(r.task)) : [];
    return (refs) => rows.some((r) => refs.includes(r.ref));
  }
  /** Whether a session leads each of these tasks. With none named: the whole project. A branch without a task is the project's. */
  leads(project: string, session: string, tasks: ReadonlyArray<string | null> = []): boolean {
    const its = this.roles(project).filter((r) => r.session === session);
    return its.some((r) => r.whole) || (tasks.length > 0 && tasks.every((task) => its.some((r) => r.reaches(task))));
  }

  // ---- what a session says of its own branch ----

  /** The caller's project, if it may take part: its grant and access hold, and the owner lets agents take part there. */
  admitted(caller: AgentCaller): { project: string; session: string } {
    const allowed = (!caller.current || caller.current()) && this.deps.access.check(caller.principal, caller.integration).ok;
    const project = allowed ? this.deps.projectOf(caller.principal.workspace) : null;
    if (!project || this.deps.projects.of(project).mode !== "coordinate")
      throw new DevelopmentError("refused", "Development coordination isn't on for agents in this session's project.");
    return { project, session: `${caller.principal.agent}:${caller.principal.sessionId}` };
  }

  /** Asked again after a wait, where something is written or gone on with: it counts for the project it was begun in, and no other. */
  still(caller: AgentCaller, project: string): void {
    if (this.admitted(caller).project !== project) throw new DevelopmentError("refused", "The session works in another project now.");
  }

  /**
   * Says that a branch is the caller's own. It never takes a branch another session registered or works in, but for one:
   * that whose task the caller holds now, named as the branch's. Then the claim has passed already, and the branch follows.
   */
  async register(caller: AgentCaller, input: { branch?: unknown; task?: unknown; pull?: unknown; needs?: unknown }): Promise<BranchView> {
    const { project, session } = this.admitted(caller);
    const { branch: ref, task = null, pull = null, needs = [] } = input;
    if (typeof ref !== "string" || !BRANCH_NAME.test(ref)) throw new DevelopmentError("invalid", "Name the branch.");
    if (pull !== null && (!Number.isSafeInteger(pull) || (pull as number) < 1)) throw new DevelopmentError("invalid", "A pull request is named by its number.");
    if (!Array.isArray(needs) || needs.length > 20 || !needs.every((n) => typeof n === "string" && BRANCH_NAME.test(n) && n !== ref))
      throw new DevelopmentError("invalid", "Name up to 20 other branches this one builds on.");
    const target = await this.target(project);
    if (ref === target.ref || `origin/${ref}` === target.ref) throw new DevelopmentError("refused", "That is the branch others are integrated on.");
    const source = this.deps.source(project);
    const head = await source.commit(`refs/heads/${ref}`);
    if (!head) throw new DevelopmentError("unknown", `The project has no branch ${ref}.`);
    const [change] = (await source.changes([head.commit], target.commit)) as [Change];
    const now = this.clock();
    const row = writeTransaction(this.db, () => {
      this.still(caller, project);
      const holds = this.db.prepare("SELECT 1 FROM work_claims WHERE task = ? AND project = ? AND session = ? AND state = 'active'");
      if (task !== null && !holds.get(String(task), project, session)) throw new DevelopmentError("refused", "This session doesn't hold that task.");
      const row = this.row(project, ref);
      const its = row?.session && isOpen(row) ? row : null;
      const passed = its && this.passed(project)(its);
      if (its?.session === session && passed) throw new DevelopmentError("refused", PASSED);
      if (its && its.session !== session) {
        if (passed !== session) throw new DevelopmentError("refused", "Another session works on that branch.");
        if (task !== its.task)
          throw new DevelopmentError(
            "refused",
            "Its task passed to you. While you hold that task, name it to take the branch over from the session that registered it.",
          );
        this.audit(caller, "development-take-over", project, `${ref}, from ${its.session}`, now);
      }
      this.db
        .prepare(
          `INSERT INTO development_branches (id, project, ref, session, source, task, pull, needs, state, commit_id, tree, base, files, committed_at, changed_at, seen_at)
           VALUES (?, ?, ?, ?, 'registered', ?, ?, ?, 'active', ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(project, ref) DO UPDATE SET session = excluded.session, source = 'registered', task = excluded.task, pull = coalesce(excluded.pull, pull),
             needs = excluded.needs, state = CASE WHEN completed IS excluded.commit_id THEN 'complete' ELSE 'active' END,
             commit_id = excluded.commit_id, tree = excluded.tree, base = excluded.base, files = excluded.files, committed_at = excluded.committed_at, seen_at = excluded.seen_at`,
        )
        .run(
          ...([row?.id ?? `db-${randomUUID().slice(0, 12)}`, project, ref, session, task as string | null, pull as number | null] as const),
          ...([JSON.stringify([...new Set(needs)]), head.commit, head.tree, change.base, change.files.length, head.at, now, now] as const),
        );
      this.audit(caller, "development-register", project, ref, now);
      return this.row(project, ref)!;
    });
    this.deps.onChange?.();
    return this.shown(row);
  }

  /** Reports the caller's branch finished at one exact commit, or, with none, takes that back. */
  async complete(caller: AgentCaller, ref: unknown, commit: unknown): Promise<BranchView> {
    const { project, session } = this.admitted(caller);
    const head = typeof ref === "string" && BRANCH_NAME.test(ref) ? await this.deps.source(project).commit(`refs/heads/${ref}`) : null;
    // Reported right after its last commit: that one is looked at first.
    if (head && commit === head.commit && this.row(project, String(ref))?.commit_id !== commit) await this.observeNow(project);
    const row = writeTransaction(this.db, () => {
      this.still(caller, project);
      const row = this.row(project, String(ref));
      if (row?.source !== "registered" || row.session !== session) throw new DevelopmentError("refused", "Register the branch first.");
      if (this.passed(project)(row)) throw new DevelopmentError("refused", PASSED);
      if (commit !== null && head?.commit !== commit) throw new DevelopmentError("stale", "The branch isn't at that commit now.");
      if (commit !== null && row.commit_id !== commit) throw new DevelopmentError("stale", "The branch moved while it was looked at. Try again.");
      this.db
        .prepare("UPDATE development_branches SET completed = ?, state = ? WHERE id = ?")
        .run(commit as string | null, commit === null ? "active" : "complete", row.id);
      this.audit(caller, "development-complete", project, `${ref}@${commit ?? "open"}`, this.clock());
      return this.row(project, String(ref))!;
    });
    this.deps.onChange?.();
    return this.shown(row);
  }

  release(caller: AgentCaller, ref: unknown): void {
    const { project, session } = this.admitted(caller);
    writeTransaction(this.db, () => {
      const row = this.row(project, String(ref));
      if (row?.source !== "registered" || row.session !== session) throw new DevelopmentError("refused", "This session didn't register that branch.");
      if (this.passed(project)(row)) throw new DevelopmentError("refused", PASSED);
      this.db.prepare("UPDATE development_branches SET session = NULL, source = 'unknown', task = NULL WHERE id = ?").run(row.id);
      this.audit(caller, "development-release", project, String(ref), this.clock());
    });
    this.deps.onChange?.();
  }

  private audit(caller: AgentCaller, action: string, project: string, reason: string, at: number) {
    new AuditLog(this.db).record(caller.principal, action, project, "done", reason, at);
  }

  // ---- what is known ----

  rows(project: string): BranchRow[] {
    return this.db.prepare("SELECT * FROM development_branches WHERE project = ? ORDER BY ref").all(project) as unknown as BranchRow[];
  }
  row(project: string, ref: string): BranchRow | undefined {
    return this.db.prepare("SELECT * FROM development_branches WHERE project = ? AND ref = ?").get(project, ref) as BranchRow | undefined;
  }
  private overlapRows(project: string): OverlapRow[] {
    return this.db
      .prepare("SELECT * FROM development_overlaps WHERE project = ? AND closed_at IS NULL ORDER BY kind, opened_at, id")
      .all(project) as unknown as OverlapRow[];
  }

  shown(r: BranchRow, passed = this.passed(r.project)): BranchView {
    const work = r.work === null ? null : (JSON.parse(r.work) as { paths: number; commit: string | null });
    const checks = this.deps.ci?.(r.project, r.commit_id) ?? null;
    const own = r.base !== r.commit_id;
    return {
      ...{ id: r.id, ref: r.ref, checkout: r.checkout, session: r.session, source: r.source, task: r.task, passedTo: passed(r) },
      pull: r.pull === null ? null : Number(r.pull),
      needs: JSON.parse(r.needs),
      ...{ state: r.state, commit: r.commit_id, tree: r.tree, base: r.base, files: Number(r.files) },
      uncommitted: work && { paths: work.paths, compared: work.commit !== null },
      committedAt: Number(r.committed_at),
      changedAt: Number(r.changed_at),
      ...{ ci: own ? checks : null, startsFrom: own ? null : checks },
    };
  }

  /** The branches that are open, and where they meet. */
  view(project: string) {
    const passed = this.passed(project);
    const looked = this.looks.get(project);
    return {
      target: this.lastTarget(project),
      lookedAt: looked?.at ?? null,
      trouble: looked?.trouble ?? null,
      leftOut: looked?.look?.leftOut ?? 0,
      branches: this.rows(project).flatMap((r) => (isOpen(r) ? [this.shown(r, passed)] : [])),
      overlaps: this.overlaps(project),
    };
  }

  overlaps(project: string): OverlapView[] {
    return this.overlapRows(project).map((r) => ({
      ...{ id: r.id, kind: r.kind, one: r.one, other: r.other, commits: [r.one_commit, r.other_commit] as [string, string], uncommitted: !!r.working },
      ...{ paths: JSON.parse(r.paths), count: Number(r.count), first: r.first, why: r.why, openedAt: Number(r.opened_at), at: Number(r.at) },
    }));
  }
}

const pairKey = (a: string, b: string) => (!a || !b ? `${a || b} ` : a < b ? `${a} ${b}` : `${b} ${a}`);

/** Whether somebody used git in a checkout within a day, by its own index file: two reads, and no command. */
function indexTouched(checkout: CheckoutAt, now: number): boolean {
  try {
    return now - statSync(join(gitFolder(checkout.path), "index")).mtimeMs < AT_WORK_MS;
  } catch {
    return false;
  }
}
