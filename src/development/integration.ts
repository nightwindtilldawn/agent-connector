// Integrations: finished branches combined with the target as it is now, in the engine's own store and in checkouts that
// are thrown away (ADR 0010). It answers three questions with commits and trees anyone can check: in which order they go
// in, where Git can't merge them, and whether the owner's checks pass on all of them together. A failure is taken apart
// until it is known whose it is: the target's, one branch's, or that of several that only fail as one.
//
// Nothing here pushes, moves a branch or merges into the target. A result counts only for the exact commits it was made
// from, and is stale as soon as one of them, the target or the checks change.
import { createHash, randomUUID } from "node:crypto";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import type { Db } from "../db.ts";
import { AuditLog } from "../messaging/audit.ts";
import type { Principal } from "../messaging/principal.ts";
import { writeTransaction } from "../transaction.ts";
import type { AgentCaller } from "../working-claims.ts";
import type { BranchRow, Branches } from "./branches.ts";
import type { LocalResult } from "./ci.ts";
import type { Runner } from "./command.ts";
import type { Ask, Head, Merge, SourceControl } from "./git.ts";
import type { Notices } from "./notices.ts";
import { ordered } from "./overlap.ts";
import { BRANCH_NAME, DevelopmentError, type DevelopmentProjects } from "./settings.ts";
import type { CheckCommand, CheckFailure, CheckResult, IntegrationInput, IntegrationState, IntegrationView, ResolutionView } from "./types.ts";

/** The most branches one integration takes, and the most times it runs a check to find out why one failed. */
const MOST_INPUTS = 20;
const MOST_RUNS = 24;
/** A check that passed on a tree isn't run on it again for this long. After that the machine may have changed. */
const REUSE_MS = 24 * 60 * 60_000;
/** How many an agent may start in an hour in one project: each runs the owner's checks. */
const PER_HOUR = 12;
const SHOWN = 10;
const SETUP = "setup";

export interface IntegrationDeps {
  projects: DevelopmentProjects;
  branches: Branches;
  notices: Notices;
  source(project: string): SourceControl;
  /** The folder its checkouts are made in: the engine's own. */
  folder: string;
  /** This run of the engine. What another run left unfinished is interrupted. */
  engine: string;
  run: Runner;
  /** What the checks said of single branches' own commits: they count like any other source's (src/development/ci.ts). */
  checked(project: string, id: string, results: LocalResult[]): void;
  /** The tasks a task waits for. */
  taskNeeds(task: string): readonly string[];
  clock?: () => number;
  onChange?: () => void;
}

interface Row {
  id: string;
  project: string;
  key: string;
  state: IntegrationState;
  target: string;
  target_commit: string;
  inputs: string;
  commit_id: string | null;
  tree: string | null;
  failures: string;
  stale: string | null;
  by_session: string | null;
  at: number;
  ended_at: number | null;
}
interface ResolutionRow {
  id: string;
  project: string;
  integration: string;
  parts: string;
  commit_id: string;
  tree: string;
  files: string;
  by_session: string;
  state: ResolutionView["state"];
  at: number;
}
/** A combination of some of the branches on the target. */
interface Combined {
  refs: string[];
  commit: string;
  tree: string;
}

const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const clean = (merge: Merge | undefined): merge is Extract<Merge, { clean: true }> => !!merge && "clean" in merge && merge.clean;
const ask = (one: string, other: string): Ask => ({ one, other, base: null });

export class IntegrationManager {
  private readonly db: Db;
  private readonly deps: IntegrationDeps;
  private readonly clock: () => number;
  private readonly running = new Map<string, { id: string; stop: AbortController; done: Promise<void> }>();

  constructor(db: Db, deps: IntegrationDeps) {
    this.db = db;
    this.deps = deps;
    this.clock = deps.clock ?? Date.now;
  }

  // ---- starting one ----

  /** The owner's own start. Answers at once: the work goes on by itself. */
  start(project: string, refs: unknown = null): Promise<IntegrationView> {
    return this.begin(project, refs, { kind: "user" }, null);
  }

  /** A start by a session: one the owner designated to lead, or where nobody leads, one whose branch is in it. */
  async startAs(caller: AgentCaller, refs: unknown = null): Promise<IntegrationView> {
    const { project, session } = this.deps.branches.admitted(caller);
    const leaders = this.deps.branches.leaders(project);
    const its = this.deps.branches.rows(project).filter((r) => r.session === session && r.source === "registered");
    // Its own branch on the target concerns nobody else. Several together are the leader's to start, where one leads.
    const alone = Array.isArray(refs) && refs.length === 1 && its.some((r) => r.ref === refs[0]);
    if (!alone && !leaders.includes(session) && (leaders.length || !its.some((r) => r.state === "complete")))
      throw new DevelopmentError(
        "refused",
        leaders.length ? "Only the session that leads here integrates several branches. You can check your own." : "Report your own branch complete first.",
      );
    const recent = this.db
      .prepare("SELECT count(*) AS n FROM development_integrations WHERE project = ? AND by_session IS NOT NULL AND at > ?")
      .get(project, this.clock() - 60 * 60_000);
    if (Number(recent?.n) >= PER_HOUR) throw new DevelopmentError("refused", `Sessions start at most ${PER_HOUR} integrations an hour here.`);
    return this.begin(project, refs, caller.principal, session);
  }

  private async begin(project: string, refs: unknown, principal: Principal, session: string | null): Promise<IntegrationView> {
    if (refs !== null && (!Array.isArray(refs) || !refs.length || !refs.every((r) => typeof r === "string" && BRANCH_NAME.test(r))))
      throw new DevelopmentError("invalid", "Name the branches to integrate.");
    // As they are now, not as the last look saw them.
    await this.deps.branches.observe(project);
    const target = await this.deps.branches.target(project);
    const chosen = this.chosen(project, refs as string[] | null);
    if (!chosen.length) throw new DevelopmentError("refused", "No branch is reported complete.");
    if (chosen.length > MOST_INPUTS) throw new DevelopmentError("invalid", `An integration takes at most ${MOST_INPUTS} branches.`);
    const { inputs, needs } = await this.order(project, target, chosen);
    const key = this.key(project, target.commit, inputs);
    // The same commits, checks and resolutions give the same answer: it is there already.
    const same = this.db
      .prepare("SELECT * FROM development_integrations WHERE project = ? AND key = ? AND stale IS NULL AND state <> 'interrupted' ORDER BY at DESC LIMIT 1")
      .get(project, key) as Row | undefined;
    if (same) return this.shown(same);
    const id = `di-${randomUUID().slice(0, 12)}`;
    writeTransaction(this.db, () => {
      if (this.db.prepare("SELECT 1 FROM development_integrations WHERE project = ? AND ended_at IS NULL").get(project))
        throw new DevelopmentError("refused", "An integration is running in this project.");
      const at = this.clock();
      this.db
        .prepare(
          `INSERT INTO development_integrations (id, project, key, state, target, target_commit, inputs, engine, by_session, at)
           VALUES (?, ?, ?, 'merging', ?, ?, ?, ?, ?, ?)`,
        )
        .run(id, project, key, target.ref, target.commit, JSON.stringify(inputs), this.deps.engine, session, at);
      new AuditLog(this.db).record(principal, "development-integrate", project, "started", id, at);
    });
    const stop = new AbortController();
    const done = this.work(id, project, target, inputs, needs, stop.signal)
      .catch((error: Error) => {
        // Stopped, or something here failed: either way it has no result.
        if (!stop.signal.aborted) console.error(`[development] integration ${id} failed: ${error.message}`);
        this.finish(id, "interrupted");
      })
      .finally(() => this.running.delete(project));
    this.running.set(project, { id, stop, done });
    this.deps.onChange?.();
    return this.view(id)!;
  }

  /** Until what runs in a project has ended. */
  async settled(project: string): Promise<void> {
    await this.running.get(project)?.done;
  }

  stop(project: string): boolean {
    const running = this.running.get(project);
    running?.stop.abort();
    return !!running;
  }

  private chosen(project: string, refs: string[] | null): BranchRow[] {
    const rows = this.deps.branches.rows(project);
    if (!refs) return rows.filter((r) => r.state === "complete");
    return [...new Set(refs)].map((ref) => {
      const row = rows.find((r) => r.ref === ref);
      if (!row || row.state === "gone" || row.state === "merged") throw new DevelopmentError("unknown", `${ref} isn't a branch with open work here.`);
      return row;
    });
  }

  /** What each builds on: what its session said, the tasks its task waits for, and the commits it contains. */
  private async order(project: string, target: Head, chosen: readonly BranchRow[]) {
    const rows = this.deps.branches.rows(project);
    const changes = await this.deps.source(project).changes(
      chosen.map((r) => r.commit_id),
      target.commit,
    );
    const byTask = new Map(rows.flatMap((r) => (r.task ? [[r.task, r] as const] : [])));
    const needs = new Map<string, string[]>();
    for (const [i, row] of chosen.entries()) {
      const own = new Set(changes[i]!.commits);
      const said = [...(JSON.parse(row.needs) as string[]), ...(row.task ? this.deps.taskNeeds(row.task).flatMap((task) => byTask.get(task)?.ref ?? []) : [])];
      const built = chosen.filter((r) => r !== row && own.has(r.commit_id)).map((r) => r.ref);
      // What was merged into the target is there already.
      const open = said.filter((ref) => ref !== row.ref && rows.find((r) => r.ref === ref)?.state !== "merged" && ref !== target.ref);
      needs.set(row.ref, [...new Set([...open, ...built])]);
    }
    const conflicts = this.deps.branches.overlaps(project).filter((o) => o.kind === "conflict" && o.other);
    const ids = new Set(chosen.map((r) => r.id));
    const { order, circle } = ordered(
      chosen.map((r, i) => ({
        id: r.ref,
        after: needs.get(r.ref)!,
        complete: r.state === "complete",
        conflicts: conflicts.filter((o) => (o.one === r.id && ids.has(o.other!)) || (o.other === r.id && ids.has(o.one))).length,
        files: changes[i]!.files.length,
        at: Number(r.committed_at),
      })),
    );
    const commit = new Map(chosen.map((r) => [r.ref, r.commit_id]));
    const input = (ref: string, why: string, outcome: IntegrationInput["outcome"]): IntegrationInput => ({
      ...{ ref, commit: commit.get(ref)!, why, outcome },
      ...{ conflicts: [], against: null, resolution: null },
    });
    const inputs = [
      ...order.map(({ id, why }) => input(id, why, "pending")),
      ...circle.map((ref) => input(ref, `it and ${circle.filter((r) => r !== ref).join(", ")} wait for each other`, "waiting")),
    ];
    return { inputs, needs };
  }

  /** Everything the result depends on. The order follows from it. */
  private key(project: string, target: string, inputs: ReadonlyArray<{ ref: string; commit: string }>): string {
    const { checks, setup } = this.deps.projects.of(project);
    const at = new Map(inputs.map((i) => [i.ref, i.commit]));
    const approved = this.resolutions(project)
      .filter((r) => r.state === "approved" && r.parts.every((p) => at.get(p.ref) === p.commit))
      .map((r) => r.commit)
      .sort();
    return digest([target, [...at].sort(), checks, setup, approved]);
  }

  // ---- the work ----

  private async work(id: string, project: string, target: Head, inputs: IntegrationInput[], needs: ReadonlyMap<string, string[]>, signal: AbortSignal) {
    const source = this.deps.source(project);
    const approved = this.resolutions(project).filter((r) => r.state === "approved");
    const combined = await this.combine(source, target, inputs, needs, approved, () => {
      signal.throwIfAborted();
      this.update(id, { inputs: JSON.stringify(inputs) });
    });
    await source.keep(`integration/${id}`, combined.commit);
    this.update(id, { inputs: JSON.stringify(inputs), commit_id: combined.commit, tree: combined.tree, state: "checking" });
    signal.throwIfAborted();
    const { checks, setup } = this.deps.projects.of(project);
    const failures: CheckFailure[] = [];
    if (checks.length && combined.refs.length) {
      const lab = new Lab(this, { id, source, folder: this.deps.folder, run: this.deps.run, setup, signal });
      for (const { check, passed } of await lab.all(checks, combined)) {
        if (passed) continue;
        for (const cause of await this.causes(lab, source, target, check, combined, needs)) failures.push({ check: check.id, ...cause });
      }
    }
    signal.throwIfAborted();
    const left = inputs.some((i) => i.outcome === "conflict" || i.outcome === "waiting");
    // A check that also passed on the same tree, or that the target fails without any of them, isn't a failure of theirs.
    const theirs = failures.filter((f) => f.cause !== "flaky" && f.cause !== "target");
    // Before it counts as finished: an engine that stops in between finds it interrupted, and records these again.
    this.deps.checked(project, id, this.ofEach(id, checks, failures, inputs));
    this.finish(id, theirs.length ? "failed" : left ? "conflict" : "passed", failures, () => this.tell(project, id, theirs, inputs));
  }

  /** What is known of each branch by itself: all of them pass what the whole passes, and a failure of one's own is its. */
  private ofEach(id: string, checks: readonly CheckCommand[], failures: readonly CheckFailure[], inputs: readonly IntegrationInput[]): LocalResult[] {
    const { results } = this.view(id)!;
    return checks.flatMap(({ id: check, label }): LocalResult[] => {
      const its = failures.filter((f) => f.check === check);
      const inside = inputs.filter((i) => i.outcome === "merged" || i.outcome === "resolved");
      if (!results.some((r) => r.check === check)) return [];
      if (!its.length) return inside.map(({ commit }) => ({ commit, check, label, passed: true, tail: "" }));
      return its.flatMap((f) => {
        const input = f.cause === "branch" && inside.find((i) => i.ref === f.refs[0]);
        const failed = input && results.findLast((r) => r.check === check && r.passed === false && r.of.includes(input.ref));
        return failed ? [{ commit: input.commit, check, label, passed: false, tail: failed.tail }] : [];
      });
    });
  }

  /** Puts them in one by one. One that can't go in is left out with what needs it, and the others go on. */
  private async combine(
    source: SourceControl,
    target: Head,
    inputs: IntegrationInput[],
    needs: ReadonlyMap<string, string[]>,
    approved: readonly ResolutionView[],
    step: () => void,
  ): Promise<Combined> {
    let at: Combined = { refs: [], commit: target.commit, tree: target.tree };
    const inside = new Set<string>();
    for (const input of inputs) {
      if (input.outcome === "waiting") continue;
      step();
      const missing = (needs.get(input.ref) ?? []).filter((ref) => !inside.has(ref));
      if (missing.length) {
        Object.assign(input, { outcome: "waiting", why: `it builds on ${missing.join(", ")}, which isn't in` });
        continue;
      }
      let commit = input.commit;
      let [merge] = await source.merges([ask(at.commit, commit)], target.commit);
      if (merge && "conflicts" in merge) {
        const { conflicts } = merge;
        const at2 = new Map(inputs.map((i) => [i.ref, i.commit]));
        // An approval is for these very commits, and only once the other one is in.
        const fits = approved.find(
          (r) => r.parts.some((p) => p.ref === input.ref) && r.parts.every((p) => at2.get(p.ref) === p.commit && (p.ref === input.ref || inside.has(p.ref))),
        );
        const with_ = fits && (await source.merges([ask(at.commit, fits.commit)], target.commit))[0];
        if (fits && clean(with_)) {
          Object.assign(input, { outcome: "resolved", resolution: fits.id });
          [merge, commit] = [with_, fits.commit];
        } else {
          Object.assign(input, { outcome: "conflict", conflicts, against: await this.against(source, target, input, inputs, inside) });
          continue;
        }
      }
      if (!clean(merge)) {
        Object.assign(input, { outcome: "waiting", why: "Git couldn't merge it: its commit may be gone" });
        continue;
      }
      if (input.outcome === "pending") input.outcome = "merged";
      inside.add(input.ref);
      at = { refs: [...at.refs, input.ref], commit: await source.combined(merge.tree, [at.commit, commit]), tree: merge.tree };
    }
    return at;
  }

  /** What a branch that doesn't go in conflicts with: the target, or the first of the others that is enough by itself. */
  private async against(source: SourceControl, target: Head, input: IntegrationInput, inputs: readonly IntegrationInput[], inside: ReadonlySet<string>) {
    const others = inputs.filter((i) => inside.has(i.ref));
    const alone = await source.merges([ask(target.commit, input.commit), ...others.map((o) => ask(target.commit, o.commit))], target.commit);
    if (!clean(alone[0])) return target.ref;
    const placed = await Promise.all(
      others.map((o, i) => {
        const merge = alone[i + 1];
        return clean(merge) ? source.combined(merge.tree, [target.commit, o.commit]) : null;
      }),
    );
    const asks = placed.flatMap((commit, i) => (commit ? [{ ref: others[i]!.ref, ask: ask(commit, input.commit) }] : []));
    const merges = await source.merges(
      asks.map((a) => a.ask),
      target.commit,
    );
    return asks.find((_, i) => !clean(merges[i]))?.ref ?? null;
  }

  /**
   * Whose failure it is. Run again on the same tree first: one that passes now is flaky. Then the target without any of
   * them. Then with ever smaller parts left out (delta debugging, by halves), until none can be: what remains fails as
   * one. The others are tried without it, since a second failure may hide behind the first. Every tree is tried once.
   */
  private async causes(
    lab: Lab,
    source: SourceControl,
    target: Head,
    check: CheckCommand,
    all: Combined,
    needs: ReadonlyMap<string, string[]>,
  ): Promise<Array<Omit<CheckFailure, "check">>> {
    if (await lab.passes(check, all, true)) return [{ cause: "flaky", refs: [] }];
    if ((await lab.passes(check, { refs: [], commit: target.commit, tree: target.tree })) === false) return [{ cause: "target", refs: [] }];
    const inputs = this.view(lab.id)!.inputs.filter((i) => all.refs.includes(i.ref));
    const approved = this.resolutions(this.row(lab.id)!.project).filter((r) => r.state === "approved");
    /** What a branch builds on, directly or not. */
    const under = (ref: string, found = new Set<string>()): Set<string> => {
      for (const need of needs.get(ref) ?? [])
        if (!found.has(need)) {
          found.add(need);
          under(need, found);
        }
      return found;
    };
    /** Those of `from` that can go in without `without`: not what builds on one of them. */
    const less = async (from: readonly string[], without: ReadonlySet<string>): Promise<Combined | null> => {
      const refs = from.filter((ref) => !without.has(ref) && ![...under(ref)].some((need) => without.has(need)));
      if (!refs.length) return null;
      const some = inputs.filter((i) => refs.includes(i.ref)).map((i): IntegrationInput => ({ ...i, outcome: "pending" }));
      const combined = await this.combine(source, target, some, needs, approved, () => lab.signal.throwIfAborted());
      return combined.refs.length === refs.length ? combined : null;
    };
    const found: Array<Omit<CheckFailure, "check">> = [];
    for (let rest: Combined | null = all; rest; ) {
      let failing = rest.refs;
      let sure = true;
      for (let size = Math.ceil(failing.length / 2); failing.length > 1; size = Math.ceil(size / 2)) {
        for (let at = 0; at < failing.length && failing.length > 1; ) {
          const part = await less(failing, new Set(failing.slice(at, at + size)));
          const passes = part && (await lab.passes(check, part));
          if (part && passes === null) sure = false;
          if (part && passes === false) failing = part.refs;
          else at += size;
        }
        if (size === 1) break;
      }
      // Of one and what it builds on, it is the one's.
      const tops = failing.filter((ref) => !failing.some((other) => under(other).has(ref)));
      found.push(sure ? { cause: tops.length > 1 ? "together" : "branch", refs: tops } : { cause: "unknown", refs: failing });
      if (!sure) break;
      rest = await less(rest.refs, new Set(tops));
      if (!rest || (await lab.passes(check, rest)) !== false) break;
    }
    return found;
  }

  /** One line of what an integration ran. */
  ran(id: string, result: Omit<CheckResult, "check" | "label">, check: { id: string; label: string }, command: string): void {
    writeTransaction(this.db, () => {
      const seq = Number(this.db.prepare("SELECT coalesce(max(seq), 0) + 1 AS n FROM development_checks WHERE integration = ?").get(id)!.n);
      this.db
        .prepare(
          "INSERT INTO development_checks (integration, seq, name, label, command, tree, parts, passed, code, ms, tail, reused, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        )
        .run(
          ...([id, seq, check.id, check.label, command, result.tree, JSON.stringify(result.of)] as const),
          ...([result.passed === null ? null : Number(result.passed), result.exit, result.ms, result.tail, Number(result.reused), this.clock()] as const),
        );
    });
    this.deps.onChange?.();
  }

  /** Whether this check passed on this tree lately, whoever's integration ran it. */
  passedBefore(tree: string, command: string): boolean {
    return !!this.db
      .prepare("SELECT 1 FROM development_checks WHERE tree = ? AND command = ? AND passed = 1 AND reused = 0 AND at > ?")
      .get(tree, command, this.clock() - REUSE_MS);
  }

  private tell(project: string, id: string, failures: readonly CheckFailure[], inputs: readonly IntegrationInput[]) {
    if (this.deps.projects.of(project).mode !== "coordinate") return;
    const key = this.row(id)!.key;
    const session = new Map(this.deps.branches.rows(project).map((r) => [r.ref, r.session]));
    const leaders = this.deps.branches.leaders(project);
    for (const f of failures) {
      // One branch's own failure reaches its worker as any failed check does. This is for the workers and the leader of
      // what only fails together, or isn't known: somebody has to divide it.
      if (f.cause === "branch") continue;
      const whose = f.refs.map((ref) => session.get(ref) ?? null);
      this.deps.notices.tell(project, [...whose, ...leaders], "integration-failed", id, `integration:${key}:${f.check}`, { integration: id, ...f });
    }
    for (const i of inputs.filter((i) => i.outcome === "conflict")) {
      const whose = [i.ref, ...(i.against ? [i.against] : [])].map((ref) => session.get(ref) ?? null);
      const facts = { integration: id, ref: i.ref, against: i.against, conflicts: i.conflicts.slice(0, 20) };
      this.deps.notices.tell(project, [...whose, ...leaders], "integration-failed", id, `integration:${key}:${i.ref}`, facts);
    }
  }

  private update(id: string, to: Partial<Row>, also?: () => void) {
    const names = Object.keys(to) as Array<keyof Row>;
    writeTransaction(this.db, () => {
      const { changes } = this.db
        .prepare(`UPDATE development_integrations SET ${names.map((n) => `${n} = ?`).join(", ")} WHERE id = ? AND ended_at IS NULL`)
        .run(...names.map((n) => to[n] ?? null), id);
      if (Number(changes)) also?.();
    });
    this.deps.onChange?.();
  }
  private finish(id: string, state: IntegrationState, failures: readonly CheckFailure[] = [], also?: () => void) {
    this.update(id, { state, failures: JSON.stringify(failures), ended_at: this.clock() }, also);
  }

  // ---- whether it still counts ----

  /** After a look: what no longer matches it is stale, and one that is running on it is stopped. */
  async refresh(project: string): Promise<void> {
    const open = this.db.prepare("SELECT * FROM development_integrations WHERE project = ? AND stale IS NULL ORDER BY at").all(project) as unknown as Row[];
    const waiting = this.resolutions(project).filter((r) => r.state === "proposed" || r.state === "approved");
    if (!open.length && !waiting.length) return;
    const target = await this.deps.branches.target(project);
    const now = new Map(this.deps.branches.rows(project).map((r) => [r.ref, r]));
    const moved = (part: { ref: string; commit: string }) => {
      const row = now.get(part.ref);
      return row?.state === "merged" ? `${part.ref} was merged` : row?.state === "gone" ? `${part.ref} is gone` : row?.commit_id !== part.commit;
    };
    let changed = false;
    writeTransaction(this.db, () => {
      // Resolutions first: one that no longer fits is part of what an integration was made from.
      for (const r of waiting)
        if (r.parts.some(moved)) {
          this.db.prepare("UPDATE development_resolutions SET state = 'stale' WHERE id = ?").run(r.id);
          changed = true;
        }
      for (const row of open) {
        const inputs = JSON.parse(row.inputs) as IntegrationInput[];
        const which = inputs.find(moved);
        const said = which && moved(which);
        const why =
          target.commit !== row.target_commit
            ? `${row.target} moved on`
            : which
              ? typeof said === "string"
                ? said
                : `${which.ref} moved on`
              : this.key(project, target.commit, inputs) !== row.key
                ? "the checks or the approved resolutions changed"
                : null;
        if (!why) continue;
        this.db.prepare("UPDATE development_integrations SET stale = ? WHERE id = ?").run(why, row.id);
        this.deps.notices.withdraw(row.id);
        if (this.running.get(project)?.id === row.id) this.stop(project);
        changed = true;
      }
    });
    if (changed) this.deps.onChange?.();
  }

  /**
   * At the start of an engine: what an earlier run left unfinished is interrupted, and the checkouts it left are
   * removed. Its finished checks stay, so starting the same integration again doesn't repeat them.
   */
  async recover(): Promise<void> {
    const left = writeTransaction(this.db, () =>
      this.db
        .prepare("UPDATE development_integrations SET state = 'interrupted', ended_at = ? WHERE ended_at IS NULL AND engine IS NOT ? RETURNING project")
        .all(this.clock(), this.deps.engine),
    ) as Array<{ project: string }>;
    if (left.length) this.deps.onChange?.();
    let folders: string[] = [];
    try {
      folders = readdirSync(this.deps.folder);
    } catch {}
    const mine = new Set([...this.running.values()].map((r) => r.id));
    const any = left[0]?.project ?? this.deps.projects.on()[0];
    // One that a program still holds is tried again at the next start.
    if (any)
      for (const name of folders)
        if (!mine.has(name.slice(0, 15)))
          await this.deps
            .source(any)
            .discard(join(this.deps.folder, name))
            .catch(() => {});
  }

  // ---- resolutions ----

  /**
   * A session's own answer to a conflict: a commit that has both branches in it. It is a proposal. Only the owner's
   * approval lets an integration use it, and only while both branches are at the commits it was made for.
   */
  async resolve(caller: AgentCaller, integration: unknown, commit: unknown): Promise<ResolutionView> {
    const { project, session } = this.deps.branches.admitted(caller);
    const row = typeof integration === "string" ? this.row(integration) : undefined;
    if (!row || row.project !== project) throw new DevelopmentError("unknown", "There is no such integration here.");
    if (row.stale) throw new DevelopmentError("stale", `That integration is out of date: ${row.stale}. Start it again.`);
    const source = this.deps.source(project);
    const named = typeof commit === "string" && /^[0-9a-f]{40,64}$/.test(commit) ? await source.commit(commit) : null;
    if (named?.commit !== commit || !named) throw new DevelopmentError("invalid", "Name the resolution's full commit id.");
    const inputs = JSON.parse(row.inputs) as IntegrationInput[];
    const at = new Map(inputs.map((i) => [i.ref, i]));
    const open = inputs.filter((i) => i.outcome === "conflict" && i.against !== null && at.has(i.against));
    let fits: { input: IntegrationInput; against: IntegrationInput } | undefined;
    for (const input of open) {
      const against = at.get(input.against!)!;
      if ((await source.contains(named.commit, input.commit)) && (await source.contains(named.commit, against.commit))) fits = { input, against };
      if (fits) break;
    }
    if (!fits) throw new DevelopmentError("invalid", "A resolution is a commit that has both conflicting branches in it, at the integration's commits.");
    const { input, against } = fits;
    const rows = this.deps.branches.rows(project);
    const theirs = [input.ref, against.ref].map((ref) => rows.find((r) => r.ref === ref)?.session);
    if (!theirs.includes(session) && !this.deps.branches.leaders(project).includes(session))
      throw new DevelopmentError("refused", "One of the two branches' own sessions, or the one that leads, proposes a resolution.");
    // What it does beside Git's own merge is what the owner has to look at.
    const [merge] = await source.merges([ask(against.commit, input.commit)], row.target_commit);
    if (!merge || "failed" in merge) throw new DevelopmentError("stale", "Git can no longer merge the two.");
    const [changed] = await source.differences([[merge.tree, named.tree]]);
    const asked = new Set("conflicts" in merge ? merge.conflicts.map((c) => c.path) : []);
    const files = changed!.map(({ path }) => ({ path, asked: asked.has(path) }));
    const id = `dr-${randomUUID().slice(0, 12)}`;
    await source.keep(`resolution/${id}`, named.commit);
    const made = writeTransaction(this.db, () => {
      this.deps.branches.admitted(caller); // asked again where it is written
      const now = this.clock();
      const before = this.db.prepare("SELECT id FROM development_resolutions WHERE integration = ? AND commit_id = ?").get(row.id, named.commit);
      if (before) return String(before.id);
      this.db
        .prepare(
          "INSERT INTO development_resolutions (id, project, integration, parts, commit_id, tree, files, by_session, state, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'proposed', ?)",
        )
        .run(
          ...([id, project, row.id, JSON.stringify({ [input.ref]: input.commit, [against.ref]: against.commit })] as const),
          ...([named.commit, named.tree, JSON.stringify(files.slice(0, 500)), session, now] as const),
        );
      new AuditLog(this.db).record(caller.principal, "development-resolve", project, "proposed", `${id}@${named.commit}`, now);
      return id;
    });
    this.deps.onChange?.();
    return this.resolutions(project).find((r) => r.id === made)!;
  }

  /** The owner's decision, on the exact commit they were shown. An approval starts the integration it was made for again. */
  async decide(id: unknown, approve: unknown, shown: unknown): Promise<ResolutionView> {
    const row = writeTransaction(this.db, () => {
      const row = this.db.prepare("SELECT * FROM development_resolutions WHERE id = ?").get(String(id)) as ResolutionRow | undefined;
      if (!row) throw new DevelopmentError("unknown", "There is no such resolution.");
      if (row.commit_id !== shown) throw new DevelopmentError("stale", "This isn't the commit you were shown.");
      if (row.state !== "proposed") throw new DevelopmentError("stale", `This resolution is ${row.state} already.`);
      const now = this.clock();
      this.db.prepare("UPDATE development_resolutions SET state = ?, decided_at = ? WHERE id = ?").run(approve === true ? "approved" : "declined", now, row.id);
      new AuditLog(this.db).record({ kind: "user" }, "development-resolution", row.project, approve === true ? "approved" : "declined", `${id}@${shown}`, now);
      return row;
    });
    await this.refresh(row.project); // the approval is part of what the old one was made from
    this.deps.onChange?.();
    if (approve === true) {
      const refs = (JSON.parse(this.row(row.integration)!.inputs) as IntegrationInput[]).map((i) => i.ref);
      // One may be running already: then the owner starts it when that has ended.
      await this.start(row.project, refs).catch(() => {});
    }
    return this.resolutions(row.project).find((r) => r.id === row.id)!;
  }

  // ---- what is known ----

  private row(id: string): Row | undefined {
    return this.db.prepare("SELECT * FROM development_integrations WHERE id = ?").get(id) as Row | undefined;
  }
  view(id: string): IntegrationView | null {
    const row = this.row(id);
    return row ? this.shown(row) : null;
  }
  list(project: string): IntegrationView[] {
    const rows = this.db
      .prepare("SELECT * FROM development_integrations WHERE project = ? ORDER BY at DESC, id LIMIT ?")
      .all(project, SHOWN) as unknown as Row[];
    return rows.map((r) => this.shown(r));
  }
  private shown(r: Row): IntegrationView {
    const results = this.db.prepare("SELECT * FROM development_checks WHERE integration = ? ORDER BY seq").all(r.id) as unknown as Array<
      Record<"name" | "label" | "tree" | "parts" | "tail", string> & Record<"passed" | "code" | "ms" | "reused", number | null>
    >;
    return {
      ...{ id: r.id, state: r.state, stale: r.stale, target: { ref: r.target, commit: r.target_commit }, inputs: JSON.parse(r.inputs) },
      ...{ commit: r.commit_id, tree: r.tree, failures: JSON.parse(r.failures), by: r.by_session },
      results: results.map((c) => ({
        ...{ check: c.name, label: c.label, tree: c.tree, of: JSON.parse(c.parts), passed: c.passed === null ? null : !!c.passed },
        ...{ exit: c.code, ms: c.ms, tail: c.tail, reused: !!c.reused },
      })),
      at: Number(r.at),
      endedAt: r.ended_at === null ? null : Number(r.ended_at),
    };
  }
  resolutions(project: string): ResolutionView[] {
    const rows = this.db.prepare("SELECT * FROM development_resolutions WHERE project = ? ORDER BY at DESC, id").all(project) as unknown as ResolutionRow[];
    return rows.map((r) => ({
      ...{ id: r.id, integration: r.integration, commit: r.commit_id, tree: r.tree, by: r.by_session, state: r.state, at: Number(r.at) },
      parts: Object.entries(JSON.parse(r.parts) as Record<string, string>).map(([ref, commit]) => ({ ref, commit })),
      files: JSON.parse(r.files),
    }));
  }
}

interface LabOptions {
  id: string;
  source: SourceControl;
  folder: string;
  run: Runner;
  setup: CheckCommand | null;
  signal: AbortSignal;
}
/** Runs checks on trees, each in a new checkout that is gone afterwards, so nothing of one run is left for the next. */
class Lab {
  readonly id: string;
  readonly signal: AbortSignal;
  private readonly manager: IntegrationManager;
  private readonly o: LabOptions;
  private runs = 0;
  /** Of this integration: a check that failed on a tree isn't run on it again to find out who is to blame. */
  private readonly known = new Map<string, boolean>();

  constructor(manager: IntegrationManager, options: LabOptions) {
    this.manager = manager;
    this.o = options;
    this.id = options.id;
    this.signal = options.signal;
  }

  /** Every check of the combination, in one checkout. */
  async all(checks: readonly CheckCommand[], of: Combined): Promise<Array<{ check: CheckCommand; passed: boolean }>> {
    return this.within(of, checks, async (at) => {
      const out: Array<{ check: CheckCommand; passed: boolean }> = [];
      for (const check of checks) out.push({ check, passed: await this.one(check, of, at) });
      return out;
    });
  }

  /** Whether a check passes on a combination. Null: this integration has run as many as it may. */
  async passes(check: CheckCommand, of: Combined, again = false): Promise<boolean | null> {
    const known = this.known.get(`${check.id} ${of.tree}`);
    if (known !== undefined && !again) return known;
    if (this.runs++ >= MOST_RUNS) return null;
    return this.within(of, [check], (at) => this.one(check, of, at));
  }

  private command = (check: CheckCommand) => digest([this.o.setup?.command ?? null, check.command]);

  private async within<T>(of: Combined, checks: readonly CheckCommand[], work: (at: Checkout) => Promise<T>): Promise<T> {
    this.signal.throwIfAborted();
    const needed = checks.some((c) => !this.manager.passedBefore(of.tree, this.command(c)));
    const at: Checkout = { path: join(this.o.folder, `${this.id}-${randomUUID().slice(0, 8)}`), ready: true };
    if (!needed) return work(at);
    try {
      await this.o.source.checkout(of.commit, at.path);
      const { setup } = this.o;
      if (setup) {
        const { passed, exit, ms, tail } = await this.run(setup, at);
        this.manager.ran(
          this.id,
          { tree: of.tree, of: of.refs, passed, exit, ms, tail, reused: false },
          { id: SETUP, label: setup.label },
          digest([setup.command]),
        );
        at.ready = passed;
      }
      return await work(at);
    } finally {
      // A program that is still ending may hold it: then the next start of the engine removes it.
      await this.o.source.discard(at.path).catch(() => {});
    }
  }

  private async one(check: CheckCommand, of: Combined, at: Checkout): Promise<boolean> {
    const command = this.command(check);
    const about = { tree: of.tree, of: of.refs };
    if (this.manager.passedBefore(of.tree, command)) {
      this.manager.ran(this.id, { ...about, passed: true, exit: 0, ms: null, tail: "", reused: true }, check, command);
      this.known.set(`${check.id} ${of.tree}`, true);
      return true;
    }
    // Without its setup a check says nothing, but the combination isn't fit to be integrated either.
    const { passed, exit, ms, tail } = at.ready ? await this.run(check, at) : { passed: false, exit: null, ms: null, tail: "Its setup failed." };
    this.manager.ran(this.id, { ...about, passed, exit, ms, tail, reused: false }, check, command);
    this.known.set(`${check.id} ${of.tree}`, passed);
    return passed;
  }

  private async run(check: CheckCommand, at: Checkout) {
    this.signal.throwIfAborted();
    const ran = await this.o.run(check.command, { cwd: at.path, ms: check.minutes * 60_000, signal: this.signal });
    this.signal.throwIfAborted();
    return ran;
  }
}
interface Checkout {
  path: string;
  ready: boolean;
}
