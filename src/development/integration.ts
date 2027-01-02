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
import { beyond, readLog } from "./ci-rules.ts";
import type { Runner } from "./command.ts";
import type { Ask, Change, Head, Merge, SourceControl } from "./git.ts";
import type { Notices } from "./notices.ts";
import { ordered } from "./overlap.ts";
import { BRANCH_NAME, DevelopmentError, type DevelopmentProjects } from "./settings.ts";
import type { CheckCommand, CheckFailure, CheckResult, IntegrationInput, IntegrationState, IntegrationView, ResolutionView } from "./types.ts";

/** The most branches one integration takes, and the most times it runs a check to find out why one failed. */
const MOST_INPUTS = 20;
const MOST_RUNS = 24;
/** A check that passed on a tree isn't run on it again in the same project for this long. After that the machine may have changed. */
const REUSE_MS = 24 * 60 * 60_000;
/** How many an agent may start in an hour in one project: each runs the owner's checks. */
const PER_HOUR = 12;
const SHOWN = 10;
const SETUP = "setup";
/** Why one is stopped where the engine itself ends, and nobody decided that it should. */
export const ENGINE_ENDS = new Error("The engine is ending.");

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
  /**
   * What the checks said of single commits by themselves: they count like any other source's (src/development/ci.ts).
   * Recorded inside the transaction that finishes the integration, so neither is there without the other.
   */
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
/** Who started one, and whether they still may: asked where it is accepted, and before each command it runs. */
interface Starter {
  principal: Principal;
  session: string | null;
  /** Throws when they may not, or no longer. `chosen`: the branches, once it is known which. */
  allowed(chosen?: readonly string[]): void;
}
/** A combination of some of the branches on the target. */
interface Combined {
  refs: string[];
  commit: string;
  tree: string;
}

/** What an integration works with from its start to its end, as it was when it was accepted. */
interface Work {
  /** Each one's outcome is filled in as it goes. */
  inputs: IntegrationInput[];
  needs: ReadonlyMap<string, readonly string[]>;
  checks: readonly CheckCommand[];
  setup: CheckCommand | null;
  approved: readonly ResolutionView[];
}
type Input = Pick<IntegrationInput, "ref" | "commit" | "complete">;
/** The two branches a resolution has in it, each at its commit. */
const partsOf = (row: { parts: string }) => Object.entries(JSON.parse(row.parts) as Record<string, string>).map(([ref, commit]) => ({ ref, commit }));
const UNPLACED = "another target was chosen, and the branches haven't been compared with it yet";
const CHANGED = "the checks, an approved resolution or what a branch builds on changed";

/** What a branch builds on, directly or not. */
function under(needs: ReadonlyMap<string, readonly string[]>, ref: string, found = new Set<string>()): Set<string> {
  for (const need of needs.get(ref) ?? [])
    if (!found.has(need)) {
      found.add(need);
      under(needs, need, found);
    }
  return found;
}

const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const clean = (merge: Merge | undefined): merge is Extract<Merge, { clean: true }> => !!merge && "clean" in merge && merge.clean;
const ask = (one: string, other: string): Ask => ({ one, other, base: null });

export class IntegrationManager {
  private readonly db: Db;
  private readonly deps: IntegrationDeps;
  private readonly clock: () => number;
  private readonly running = new Map<string, { id: string; stop: AbortController; still: () => void; done: Promise<void> }>();

  constructor(db: Db, deps: IntegrationDeps) {
    this.db = db;
    this.deps = deps;
    this.clock = deps.clock ?? Date.now;
  }

  // ---- starting one ----

  /** The owner's own start. Answers at once: the work goes on by itself. */
  start(project: string, refs: unknown = null): Promise<IntegrationView> {
    return this.begin(project, refs, { principal: { kind: "user" }, session: null, allowed: () => this.on(project) });
  }
  private on(project: string): void {
    if (this.deps.projects.of(project).mode === "off") throw new DevelopmentError("refused", "Development coordination is off in this project.");
  }

  /** A start by a session: one that leads all of what it combines, or where nobody leads any of it, one whose finished branch is in it. */
  async startAs(caller: AgentCaller, refs: unknown = null): Promise<IntegrationView> {
    const { project, session } = this.deps.branches.admitted(caller);
    const allowed = (asked: AgentCaller, chosen = Array.isArray(refs) ? (refs as readonly string[]) : null) => {
      const { branches } = this.deps;
      branches.still(asked, project);
      const combined = branches.rows(project).filter((r) => (chosen ? chosen.includes(r.ref) : r.state === "complete"));
      const tasks = combined.map((r) => r.task);
      const led = branches.leaders(project, tasks).length > 0;
      const passed = branches.passed(project);
      const its = combined.filter((r) => r.session === session && r.source === "registered" && !passed(r));
      // Its own branch on the target concerns nobody else. Several together are the leader's to start, where one leads.
      const alone = Array.isArray(refs) && refs.length === 1 && its.some((r) => r.ref === refs[0]);
      if (!alone && !branches.leads(project, session, tasks) && (led || !its.some((r) => r.state === "complete")))
        throw new DevelopmentError(
          "refused",
          led
            ? "Only the session that leads all of them integrates several branches. You can check your own."
            : "Report your own branch complete first. It has to be one of those you combine.",
        );
    };
    allowed(caller);
    this.room(project);
    // Its request is answered before the checks run: from then on its access is asked about, and not the request's.
    let asked = caller;
    const view = await this.begin(project, refs, { principal: caller.principal, session, allowed: (chosen) => allowed(asked, chosen) }, () => {
      asked = { principal: caller.principal, integration: caller.integration, request: caller.request };
    });
    return view;
  }

  /** Whether sessions may start one more. Asked at once, and where it is written: others start theirs in between. */
  private room(project: string): void {
    const recent = this.db
      .prepare("SELECT count(*) AS n FROM development_integrations WHERE project = ? AND by_session IS NOT NULL AND at > ?")
      .get(project, this.clock() - 60 * 60_000);
    if (Number(recent?.n) >= PER_HOUR) throw new DevelopmentError("refused", `Sessions start at most ${PER_HOUR} integrations an hour here.`);
  }

  private async begin(project: string, refs: unknown, by: Starter, accepted = () => {}): Promise<IntegrationView> {
    if (refs !== null && (!Array.isArray(refs) || !refs.length || !refs.every((r) => typeof r === "string" && BRANCH_NAME.test(r))))
      throw new DevelopmentError("invalid", "Name the branches to integrate.");
    by.allowed();
    // As they are now, not as the last look saw them. The target is the one this look compared with.
    const { target } = await this.deps.branches.observeNow(project);
    // What that look found counts at once. One that is running on something older ends now, and isn't waited for.
    this.refresh(project);
    if (this.running.get(project)?.stop.signal.aborted) await this.settled(project);
    const chosen = this.chosen(project, refs as string[] | null);
    if (!chosen.length) throw new DevelopmentError("refused", "No branch is reported complete.");
    if (chosen.length > MOST_INPUTS) throw new DevelopmentError("invalid", `An integration takes at most ${MOST_INPUTS} branches.`);
    const refsOf = chosen.map((r) => r.ref);
    const commits = chosen.map((r) => ({ ref: r.ref, commit: r.commit_id, complete: r.state === "complete" }));
    const changes = await this.deps.source(project).changes(
      commits.map((c) => c.commit),
      target.commit,
    );
    const id = `di-${randomUUID().slice(0, 12)}`;
    // Nothing is waited for from here to its record. Who starts it, whether these are still the commits, what builds on
    // what, the order and the checks are all as they are at this one moment: so it is made from what its key says.
    const { same, ...work } = writeTransaction(this.db, () => {
      by.allowed(refsOf);
      const why = this.moved(project, target, commits);
      if (why) throw new DevelopmentError("stale", `${why[0]!.toUpperCase()}${why.slice(1)} just now. Start it again.`);
      const order = this.order(project, target, refsOf, changes);
      const terms = this.terms(project, target, order.inputs);
      const made = { ...order, ...terms };
      // Made from the very same, it gives the same answer, which is there already. All that could make that one stale is in
      // the key or was asked just now. Still, it is given only if it is shown as one that counts.
      const same = this.db
        .prepare("SELECT * FROM development_integrations WHERE project = ? AND key = ? AND stale IS NULL AND state <> 'interrupted' ORDER BY at DESC LIMIT 1")
        .get(project, terms.key) as Row | undefined;
      if (same && !this.shown(same).stale) return { ...made, same };
      if (this.db.prepare("SELECT 1 FROM development_integrations WHERE project = ? AND ended_at IS NULL").get(project))
        throw new DevelopmentError("refused", "An integration is running in this project.");
      if (by.session !== null) this.room(project);
      const at = this.clock();
      this.db
        .prepare(
          `INSERT INTO development_integrations (id, project, key, state, target, target_commit, inputs, engine, by_session, at)
           VALUES (?, ?, ?, 'merging', ?, ?, ?, ?, ?, ?)`,
        )
        .run(id, project, terms.key, target.ref, target.commit, JSON.stringify(made.inputs), this.deps.engine, by.session, at);
      new AuditLog(this.db).record(by.principal, "development-integrate", project, "started", id, at);
      return { ...made, same: null };
    });
    if (same) return this.shown(same);
    accepted();
    const stop = new AbortController();
    const still = () => {
      stop.signal.throwIfAborted();
      const why = this.outdated(project, target, work.inputs, work.key);
      if (why) throw new DevelopmentError("stale", why);
      by.allowed(refsOf);
    };
    const done = this.work(id, project, target, work, stop.signal, still)
      .catch((error: Error) => {
        // Stopped, or something here failed: either way it has no result.
        const refused = error instanceof DevelopmentError;
        if (!stop.signal.aborted && !refused) console.error(`[development] integration ${id} failed: ${error.message}`);
        this.update(id, { state: "interrupted", ended_at: this.clock(), ...(refused ? { stale: error.message } : {}) }, () => {
          // Nobody decided these: the engine ends, or something in it failed.
          if (stop.signal.reason === ENGINE_ENDS || (!stop.signal.aborted && !refused)) this.cutShort(this.row(id)!);
        });
      })
      .finally(() => this.running.delete(project));
    this.running.set(project, { id, stop, still, done });
    this.deps.onChange?.();
    return this.view(id)!;
  }

  /**
   * Asked whenever the owner saves the settings and at each turn of the timer, whatever a pass is waiting for: one that
   * may not go on, since the owner turned this off or its session may not run it any more, ends now with the command it
   * is running, and not only before its next check.
   */
  halt(): void {
    for (const { stop, still } of this.running.values())
      try {
        still();
      } catch (error) {
        stop.abort(error);
      }
  }

  /** The projects one runs in now. */
  busy(): string[] {
    return [...this.running.keys()];
  }

  /** Until what runs in a project has ended. */
  async settled(project: string): Promise<void> {
    await this.running.get(project)?.done;
  }

  stop(project: string, why?: Error): boolean {
    const running = this.running.get(project);
    running?.stop.abort(why);
    return !!running;
  }

  /** Tells the session that asked for one that it was cut short and nobody decided that. In the transaction that records it, and so once. */
  private cutShort(row: Row): void {
    if (this.deps.projects.of(row.project).mode !== "coordinate") return;
    const refs = (JSON.parse(row.inputs) as IntegrationInput[]).map((i) => i.ref);
    this.deps.notices.tell(row.project, [row.by_session], "integration-interrupted", row.id, `integration:${row.id}:interrupted`, refs, {
      integration: row.id,
      branches: refs,
    });
  }
  /** Whether the session that asked for one still waits for its answer: it hasn't started another since. */
  unanswered(id: string): boolean {
    const row = this.row(id);
    const later = this.db.prepare("SELECT 1 FROM development_integrations WHERE project = ? AND by_session = ? AND at > ?");
    return !!row && !later.get(row.project, row.by_session, row.at);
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

  /**
   * The order they go in, and what each builds on: what its session said, the tasks its task waits for, and the commits
   * it contains. By the ledger as it is now. `changes`: what each commit has that the target doesn't, in the refs' order.
   */
  private order(project: string, target: Head, refs: readonly string[], changes: readonly Change[]) {
    const rows = this.deps.branches.rows(project);
    const chosen = refs.map((ref) => rows.find((r) => r.ref === ref)!);
    const needs = new Map<string, string[]>();
    for (const [i, row] of chosen.entries()) {
      const own = new Set(changes[i]!.commits);
      const built = chosen.filter((r) => r !== row && own.has(r.commit_id)).map((r) => r.ref);
      needs.set(row.ref, [...new Set([...this.said(row, rows, target.ref), ...built])]);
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
    const row = new Map(chosen.map((r) => [r.ref, r]));
    const input = (ref: string, why: string, outcome: IntegrationInput["outcome"]): IntegrationInput => ({
      ...{ ref, commit: row.get(ref)!.commit_id, complete: row.get(ref)!.state === "complete", why, outcome },
      ...{ conflicts: [], against: null, resolution: null },
    });
    const inputs = [
      ...order.map(({ id, why }) => input(id, why, "pending")),
      ...circle.map((ref) => input(ref, `it and ${circle.filter((r) => r !== ref).join(", ")} wait for each other`, "waiting")),
    ];
    return { inputs, needs };
  }

  /** What a branch builds on by its session's word, and by the tasks its own task waits for. What was merged is there already. */
  private said(row: BranchRow, rows: readonly BranchRow[], target: string): string[] {
    const tasks = new Set(row.task ? this.deps.taskNeeds(row.task) : []);
    const refs = [...(JSON.parse(row.needs) as string[]), ...rows.flatMap((r) => (r.task && tasks.has(r.task) ? [r.ref] : []))];
    return [...new Set(refs)].filter((ref) => ref !== row.ref && ref !== target && rows.find((r) => r.ref === ref)?.state !== "merged");
  }

  /**
   * What a result goes by, as it is now, and all of it as one key: which branch is the target and its commit, the commits
   * in their order and whether each is reported finished, what each is said to build on, the checks, and the resolutions
   * the owner approved for them. What a commit contains follows from it. Whatever `moved` compares is in it too.
   */
  private terms(project: string, target: { ref: string; commit: string }, inputs: readonly Input[]) {
    const { checks, setup } = this.deps.projects.of(project);
    const at = new Map(inputs.map((i) => [i.ref, i.commit]));
    const approved = this.resolutions(project).filter((r) => r.state === "approved" && r.parts.every((p) => at.get(p.ref) === p.commit));
    const rows = this.deps.branches.rows(project);
    const needs = inputs.map(({ ref }) => {
      const row = rows.find((r) => r.ref === ref);
      return row ? this.said(row, rows, target.ref).sort() : [];
    });
    const from = inputs.map((i) => [i.ref, i.commit, i.complete]);
    const key = digest([target.ref, target.commit, from, needs, checks, setup, approved.map((r) => r.commit).sort()]);
    return { checks, setup, approved, key };
  }

  /**
   * Why what was made from these is no longer about how things are, or null. By the ledger and the last look alone, so it
   * can be asked inside a transaction and wherever a result is shown: whoever looked last, an old result never passes
   * for a present one.
   */
  private outdated(project: string, target: { ref: string; commit: string }, inputs: readonly Input[], key: string): string | null {
    return this.moved(project, target, inputs) ?? (this.terms(project, target, inputs).key === key ? null : CHANGED);
  }

  /** The same of the commits alone: which of them, or that the target, isn't where it was. */
  private moved(project: string, target: { ref: string; commit: string }, inputs: readonly Input[]): string | null {
    if (this.deps.branches.retargeted(project)) return UNPLACED;
    const seen = this.deps.branches.lastTarget(project);
    if (seen && seen.ref !== target.ref) return `the target is ${seen.ref} now`;
    if (seen && seen.commit !== target.commit) return `${target.ref} moved on`;
    return this.left(project, inputs);
  }

  /** The same of branches alone: which of them isn't at that commit any more, or was finished and isn't. */
  private left(project: string, parts: ReadonlyArray<{ ref: string; commit: string; complete?: boolean }>): string | null {
    const rows = new Map(this.deps.branches.rows(project).map((r) => [r.ref, r]));
    for (const { ref, commit, complete } of parts) {
      const row = rows.get(ref);
      if (!row || row.state === "gone") return `${ref} is gone`;
      if (row.state === "merged") return `${ref} was merged`;
      if (row.commit_id !== commit) return `${ref} moved on`;
      if (complete && row.state !== "complete") return `${ref} was opened again`;
    }
    return null;
  }

  // ---- the work ----

  private async work(id: string, project: string, target: Head, on: Work, signal: AbortSignal, still: () => void) {
    const source = this.deps.source(project);
    // The checks are those its key was made from, to its end: others are another integration's.
    const { inputs, needs, checks, setup, approved } = on;
    const combined = await this.combine(source, target, inputs, needs, approved, () => {
      still();
      this.update(id, { inputs: JSON.stringify(inputs) });
    });
    await source.keep(`integration/${id}`, combined.commit);
    this.update(id, { inputs: JSON.stringify(inputs), commit_id: combined.commit, tree: combined.tree, state: "checking" });
    signal.throwIfAborted();
    const failures: CheckFailure[] = [];
    if (checks.length && combined.refs.length) {
      const lab = new Lab(this, { id, project, source, folder: this.deps.folder, run: this.deps.run, setup, signal, still });
      const some = new Parts(this, source, target, on, combined, lab);
      for (const { check, passed } of await lab.all(checks, combined))
        if (!passed) for (const cause of await this.causes(lab, target, check, combined, some)) failures.push({ check: check.id, ...cause });
      // One whose own failure is still open is tried by itself too. That the whole passes may be another's doing.
      for (const { ref, name } of this.failing(project)) {
        const check = checks.find((c) => c.id === name);
        if (!check || !combined.refs.includes(ref)) continue;
        const alone = await some.of((r) => r === ref || some.under(ref).has(r));
        if (alone) await lab.result(check, alone).catch(unlessSpent);
      }
    }
    still();
    const left = inputs.some((i) => i.outcome === "conflict" || i.outcome === "waiting");
    // Whose it is and whether it passed are two things: a check the target fails too hasn't passed here either.
    const state = failures.some((f) => f.cause !== "flaky") ? "failed" : left ? "conflict" : "passed";
    this.update(id, { state, failures: JSON.stringify(failures), ended_at: this.clock() }, () => {
      // Nothing may have changed since it was asked last, a line ago. Still, it is this transaction that everyone goes by.
      still();
      this.deps.checked(project, id, this.ofEach(id, target, on));
      this.tell(project, id, failures, inputs);
    });
  }

  /** The checks of the owner's that single branches still fail by themselves. */
  private failing(project: string): Array<{ ref: string; name: string }> {
    return this.db
      .prepare(
        "SELECT b.ref, f.name FROM development_failures f JOIN development_branches b ON b.id = f.branch WHERE f.project = ? AND f.source = 'local' AND f.closed_at IS NULL",
      )
      .all(project) as Array<{ ref: string; name: string }>;
  }

  /**
   * What was seen of single commits: the target as it is, and a branch on it with what it builds on and nothing else.
   * What a combination does says nothing of one that is in it: another may have brought what it lacks, or broken it.
   */
  private ofEach(id: string, target: Head, { checks, inputs, needs }: Work): LocalResult[] {
    const { results } = this.view(id)!;
    const seen = (check: string, refs: ReadonlySet<string>) =>
      results.findLast((r) => r.check === check && r.passed !== null && r.of.length === refs.size && r.of.every((ref) => refs.has(ref)));
    return checks.flatMap((check): LocalResult[] =>
      [
        { commit: target.commit, refs: new Set<string>() },
        ...inputs.map((i) => ({ commit: i.commit, refs: new Set([i.ref, ...under(needs, i.ref)]) })),
      ].flatMap(({ commit, refs }) => {
        const result = seen(check.id, refs);
        return result ? [{ commit, check: check.id, passed: result.passed!, tail: result.tail }] : [];
      }),
    );
  }

  /** Puts them in one by one. One that can't go in is left out with what needs it, and the others go on. */
  async combine(
    source: SourceControl,
    target: Head,
    inputs: IntegrationInput[],
    needs: ReadonlyMap<string, readonly string[]>,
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
   *
   * Where the target fails the check too, only what a combination names beyond that is theirs. What a run that couldn't
   * be made would have said is never assumed: then it isn't known whose it is.
   */
  private async causes(lab: Lab, target: Head, check: CheckCommand, all: Combined, parts: Parts): Promise<Array<Omit<CheckFailure, "check">>> {
    const found: Array<Omit<CheckFailure, "check">> = [];
    let rest = all;
    try {
      if ((await lab.result(check, all, true)).passed) return [{ cause: "flaky", refs: [] }];
      const own = await lab.result(check, { refs: [], commit: target.commit, tree: target.tree });
      /** Whether a combination fails at anything the target doesn't. Null: their output doesn't say. */
      const worse = async (part: Combined): Promise<boolean | null> => {
        const { passed, named } = await lab.result(check, part);
        if (passed || own.passed) return !passed;
        const more = beyond(named, own.named);
        return more && more.length > 0;
      };
      const first = await worse(all);
      if (!first) return [{ cause: first === null ? "unknown" : "target", refs: [] }];
      for (;;) {
        let failing = rest.refs;
        let sure = true;
        for (let size = Math.ceil(failing.length / 2); failing.length > 1; size = Math.ceil(size / 2)) {
          sure = true; // only what was tried of the last and smallest parts says that none can be left out
          for (let at = 0; at < failing.length && failing.length > 1; ) {
            const part = await parts.without(failing, new Set(failing.slice(at, at + size)));
            const fails = part && part.refs.length > 0 ? await worse(part) : part && false;
            if (fails === null) sure = false;
            if (fails) failing = part!.refs;
            else at += size;
          }
          if (size === 1) break;
        }
        // Of one and what it builds on, it is the one's.
        const tops = failing.filter((ref) => !failing.some((other) => parts.under(other).has(ref)));
        if (!sure && tops.length > 1) return [...found, { cause: "unknown", refs: failing }];
        found.push({ cause: tops.length > 1 ? "together" : "branch", refs: tops });
        const next = await parts.without(rest.refs, new Set(tops));
        if (!next?.refs.length || !(await worse(next))) return found;
        rest = next;
      }
    } catch (error) {
      unlessSpent(error);
      return [...found, { cause: "unknown", refs: rest.refs }];
    }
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

  /** Whether this check passed on this tree in this project lately, whoever's integration ran it. Another project's says nothing here. */
  passedBefore(project: string, tree: string, command: string): boolean {
    return !!this.db
      .prepare(
        `SELECT 1 FROM development_checks c JOIN development_integrations i ON i.id = c.integration
         WHERE c.tree = ? AND c.command = ? AND c.passed = 1 AND c.reused = 0 AND c.at > ? AND i.project = ?`,
      )
      .get(tree, command, this.clock() - REUSE_MS, project);
  }

  private tell(project: string, id: string, failures: readonly CheckFailure[], inputs: readonly IntegrationInput[]) {
    if (this.deps.projects.of(project).mode !== "coordinate") return;
    const key = this.row(id)!.key;
    const rows = new Map(this.deps.branches.rows(project).map((r) => [r.ref, r]));
    const sessions = (refs: readonly string[]) => refs.flatMap((ref) => rows.get(ref) ?? []).flatMap((r) => this.deps.branches.worker(project, r, []).sessions);
    const leading = (refs: readonly string[]) =>
      this.deps.branches.leaders(
        project,
        refs.map((ref) => rows.get(ref)?.task ?? null),
      );
    for (const f of failures) {
      // One branch's own failure reaches its worker as any failed check does.
      if (f.cause === "flaky" || f.cause === "branch") continue;
      // What only fails together is its workers' to divide. Where nobody knows whose it is, whoever leads finds out.
      const [whose, leaders] = [sessions(f.refs), leading(f.refs)];
      const told = f.cause === "together" || !leaders.length ? [...whose, ...leaders] : leaders;
      this.deps.notices.tell(project, told, "integration-failed", id, `integration:${key}:${f.check}`, f.refs, { integration: id, ...f });
    }
    for (const i of inputs.filter((i) => i.outcome === "conflict")) {
      const both = [i.ref, ...(i.against ? [i.against] : [])];
      const facts = { integration: id, ref: i.ref, against: i.against, conflicts: i.conflicts.slice(0, 20) };
      this.deps.notices.tell(project, [...sessions(both), ...leading(both)], "integration-failed", id, `integration:${key}:conflict:${i.ref}`, both, facts);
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

  // ---- whether it still counts ----

  /** After a look: what no longer matches it is stale, and one that is running on it is stopped. */
  refresh(project: string): void {
    // Which branch the target is now, only a look can say. Until then nothing counts (outdated), and nothing is settled.
    if (this.deps.branches.retargeted(project)) return;
    const open = this.db.prepare("SELECT * FROM development_integrations WHERE project = ? AND stale IS NULL ORDER BY at").all(project) as unknown as Row[];
    const waiting = this.resolutions(project).filter((r) => r.state === "proposed" || r.state === "approved");
    if (!open.length && !waiting.length) return;
    let changed = false;
    writeTransaction(this.db, () => {
      // Resolutions first: one that no longer fits is part of what an integration was made from.
      for (const r of waiting)
        if (this.left(project, r.parts)) {
          this.db.prepare("UPDATE development_resolutions SET state = 'stale' WHERE id = ?").run(r.id);
          changed = true;
        }
      for (const row of open) {
        const why = this.outdated(project, { ref: row.target, commit: row.target_commit }, JSON.parse(row.inputs), row.key);
        if (!why) {
          // Said at every look, and heard once: whoever holds a branch's task, or leads, since it ended is told now.
          if (row.state === "failed" || row.state === "conflict") this.tell(project, row.id, JSON.parse(row.failures), JSON.parse(row.inputs));
          continue;
        }
        this.db.prepare("UPDATE development_integrations SET stale = ? WHERE id = ?").run(why, row.id);
        // What it found doesn't count any more. That one was cut short stays so: whoever asked for it still has no answer.
        this.deps.notices.withdraw(row.id, ["integration-failed"]);
        if (this.running.get(project)?.id === row.id) this.stop(project);
        changed = true;
      }
    });
    if (changed) this.deps.onChange?.();
  }

  /**
   * At the start of an engine: what an earlier run left unfinished is interrupted, which is told to the session that
   * asked for it, and the checkouts it left are removed. Its finished checks stay, so starting the same integration
   * again doesn't repeat them.
   */
  async recover(): Promise<void> {
    const left = writeTransaction(this.db, () => {
      const ended = this.db
        .prepare("UPDATE development_integrations SET state = 'interrupted', ended_at = ? WHERE ended_at IS NULL AND engine IS NOT ? RETURNING *")
        .all(this.clock(), this.deps.engine) as unknown as Row[];
      for (const row of ended) this.cutShort(row);
      return ended;
    });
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
    const inputs = row ? (JSON.parse(row.inputs) as IntegrationInput[]) : [];
    // Another project's, or one it has no part in, is as unknown as one that doesn't exist. Nothing else is said of it.
    if (row?.project !== project || !this.deps.branches.concerns(project, session)(inputs.map((i) => i.ref)))
      throw new DevelopmentError("unknown", "There is no such integration here.");
    const current = () => {
      const { stale } = this.shown(this.row(row.id)!);
      if (stale) throw new DevelopmentError("stale", `That integration is out of date: ${stale}. Start it again.`);
    };
    current();
    const source = this.deps.source(project);
    const named = typeof commit === "string" && /^[0-9a-f]{40,64}$/.test(commit) ? await source.commit(commit) : null;
    if (named?.commit !== commit || !named) throw new DevelopmentError("invalid", "Name the resolution's full commit id.");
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
    const allowed = () => {
      this.deps.branches.still(caller, project);
      if (!this.deps.branches.concerns(project, session)([input.ref, against.ref]))
        throw new DevelopmentError("refused", "One of the two branches' own sessions, or one that leads there, proposes a resolution.");
    };
    allowed();
    // What it does beside Git's own merge is what the owner has to look at.
    const [merge] = await source.merges([ask(against.commit, input.commit)], row.target_commit);
    if (!merge || "failed" in merge) throw new DevelopmentError("stale", "Git can no longer merge the two.");
    const [changed] = await source.differences([[merge.tree, named.tree]]);
    const asked = new Set("conflicts" in merge ? merge.conflicts.map((c) => c.path) : []);
    const files = changed!.files.map(({ path }) => ({ path, asked: asked.has(path) }));
    const id = `dr-${randomUUID().slice(0, 12)}`;
    await source.keep(`resolution/${id}`, named.commit);
    const made = writeTransaction(this.db, () => {
      // Git took a while. All of it is asked again where it is written: whose it is first, since the rest is only for them.
      allowed();
      current();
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

  /**
   * The owner's decision, on the exact commit they were shown. An approval counts for the two commits it was made for, so
   * where the branches are is looked at first, and nothing is approved while nobody can say. It starts the integration it
   * was made for again: only while that approval holds, and not with a branch that was finished then and isn't now.
   */
  async decide(id: unknown, approve: unknown, shown: unknown): Promise<ResolutionView> {
    const about = approve === true && this.db.prepare("SELECT project FROM development_resolutions WHERE id = ?").get(String(id));
    if (about) {
      const project = String(about.project);
      this.on(project);
      await this.deps.branches.observeNow(project);
      this.refresh(project);
    }
    const row = writeTransaction(this.db, () => {
      const row = this.db.prepare("SELECT * FROM development_resolutions WHERE id = ?").get(String(id)) as ResolutionRow | undefined;
      if (!row) throw new DevelopmentError("unknown", "There is no such resolution.");
      if (row.commit_id !== shown) throw new DevelopmentError("stale", "This isn't the commit you were shown.");
      if (row.state !== "proposed") throw new DevelopmentError("stale", `This resolution is ${row.state} already.`);
      if (approve === true) {
        this.on(row.project); // the look took a while
        const why = this.deps.branches.retargeted(row.project) ? UNPLACED : this.left(row.project, partsOf(row));
        if (why) throw new DevelopmentError("stale", `Nothing was approved: ${why}. Try it again.`);
      }
      const now = this.clock();
      this.db.prepare("UPDATE development_resolutions SET state = ?, decided_at = ? WHERE id = ?").run(approve === true ? "approved" : "declined", now, row.id);
      new AuditLog(this.db).record({ kind: "user" }, "development-resolution", row.project, approve === true ? "approved" : "declined", `${id}@${shown}`, now);
      return row;
    });
    this.refresh(row.project); // the approval is part of what the old one was made from
    this.deps.onChange?.();
    if (approve === true) {
      const inputs = JSON.parse(this.row(row.integration)!.inputs) as IntegrationInput[];
      const allowed = () => {
        this.on(row.project);
        const { state } = this.db.prepare("SELECT state FROM development_resolutions WHERE id = ?").get(row.id)!;
        const finished = new Set(this.deps.branches.rows(row.project).flatMap((r) => (r.state === "complete" ? [r.ref] : [])));
        if (state !== "approved" || this.left(row.project, partsOf(row)) || inputs.some((i) => i.complete && !finished.has(i.ref)))
          throw new DevelopmentError("stale", "It isn't what the owner approved the resolution for any more.");
      };
      const refs = inputs.map((i) => i.ref);
      // One may be running already, or this one may not start by itself: then it is the owner's to start.
      await this.begin(row.project, refs, { principal: { kind: "user" }, session: null, allowed }).catch(() => {});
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
    const [target, inputs] = [{ ref: r.target, commit: r.target_commit }, JSON.parse(r.inputs) as IntegrationInput[]];
    return {
      // Also between a look and the pass that records what follows from it.
      ...{ id: r.id, state: r.state, stale: r.stale ?? this.outdated(r.project, target, inputs, r.key), target, inputs },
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
      parts: partsOf(r),
      files: JSON.parse(r.files),
    }));
  }
}

/** Smaller combinations of the branches that went in, on the same target and under the same approvals. */
class Parts {
  private readonly o: { manager: IntegrationManager; source: SourceControl; target: Head; on: Work; all: Combined; lab: Lab };

  constructor(manager: IntegrationManager, source: SourceControl, target: Head, on: Work, all: Combined, lab: Lab) {
    this.o = { manager, source, target, on, all, lab };
  }

  under(ref: string): Set<string> {
    return under(this.o.on.needs, ref);
  }

  /** The named ones alone. Null: they can't be put together without others. */
  async of(wanted: (ref: string) => boolean): Promise<Combined | null> {
    const { manager, source, target, on, all, lab } = this.o;
    const some = on.inputs.filter((i) => all.refs.includes(i.ref) && wanted(i.ref)).map((i): IntegrationInput => ({ ...i, outcome: "pending" }));
    const combined = await manager.combine(source, target, some, on.needs, on.approved, lab.still);
    return combined.refs.length === some.length ? combined : null;
  }

  /** Those of `from` that can go in without `without`: not what builds on one of them. */
  without(from: readonly string[], without: ReadonlySet<string>): Promise<Combined | null> {
    return this.of((ref) => from.includes(ref) && !without.has(ref) && ![...this.under(ref)].some((need) => without.has(need)));
  }
}

interface LabOptions {
  id: string;
  project: string;
  source: SourceControl;
  folder: string;
  run: Runner;
  setup: CheckCommand | null;
  signal: AbortSignal;
  /** Throws when nothing more may be started. */
  still(): void;
}
/** An integration ran as often as it may. What it didn't find out isn't known. */
class Spent extends Error {}
const unlessSpent = (error: unknown): void => {
  if (!(error instanceof Spent)) throw error;
};
const who = (check: CheckCommand, { refs }: Pick<Combined, "refs">) => [check.id, ...[...refs].sort()].join("\0");
interface Seen {
  passed: boolean;
  /** What its output names. */
  named: string[];
  tail: string;
}
/** Runs checks on trees, each in a new checkout that is gone afterwards, so nothing of one run is left for the next. */
class Lab {
  readonly still: () => void;
  private readonly id: string;
  private readonly manager: IntegrationManager;
  private readonly o: LabOptions;
  private runs = 0;
  /** Of this integration: a check that failed on a tree isn't run on it again to find out who is to blame. */
  private readonly known = new Map<string, Seen>();
  /** Which branches there is a line for already, by check. */
  private readonly said = new Set<string>();

  constructor(manager: IntegrationManager, options: LabOptions) {
    this.manager = manager;
    this.o = options;
    this.id = options.id;
    this.still = options.still;
  }

  /** Every check of the combination, in one checkout. */
  async all(checks: readonly CheckCommand[], of: Combined): Promise<Array<{ check: CheckCommand; passed: boolean }>> {
    return this.within(of, checks, async (at) => {
      const out: Array<{ check: CheckCommand; passed: boolean }> = [];
      for (const check of checks) out.push({ check, passed: await this.one(check, of, at) });
      return out;
    });
  }

  /** What a check says of a combination. Throws `Spent` when this integration has run as many as it may. */
  async result(check: CheckCommand, of: Combined, again = false): Promise<Seen> {
    const known = this.known.get(`${check.id} ${of.tree}`);
    if (known && !again) {
      // Other branches, and the same files: it is said of these too.
      const about = { tree: of.tree, of: of.refs, passed: known.passed, exit: null, ms: null, tail: known.tail, reused: true };
      if (!this.said.has(who(check, of))) this.ran(about, check);
      return known;
    }
    if (this.runs++ >= MOST_RUNS) throw new Spent();
    await this.within(of, [check], (at) => this.one(check, of, at));
    return this.known.get(`${check.id} ${of.tree}`)!;
  }

  private ran(result: Omit<CheckResult, "check" | "label">, check: CheckCommand): void {
    this.said.add(who(check, { refs: result.of }));
    this.known.set(`${check.id} ${result.tree}`, { passed: !!result.passed, named: readLog(result.tail).named, tail: result.tail });
    this.manager.ran(this.id, result, check, this.command(check));
  }

  private command = (check: CheckCommand) => digest([this.o.setup?.command ?? null, check.command]);

  private async within<T>(of: Combined, checks: readonly CheckCommand[], work: (at: Checkout) => Promise<T>): Promise<T> {
    this.still();
    const needed = checks.some((c) => !this.manager.passedBefore(this.o.project, of.tree, this.command(c)));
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
    if (this.manager.passedBefore(this.o.project, of.tree, command)) {
      this.ran({ ...about, passed: true, exit: 0, ms: null, tail: "", reused: true }, check);
      return true;
    }
    // Without its setup a check says nothing, but the combination isn't fit to be integrated either.
    const { passed, exit, ms, tail } = at.ready ? await this.run(check, at) : { passed: false, exit: null, ms: null, tail: "Its setup failed." };
    this.ran({ ...about, passed, exit, ms, tail, reused: false }, check);
    return passed;
  }

  private async run(check: CheckCommand, at: Checkout) {
    this.still();
    const ran = await this.o.run(check.command, { cwd: at.path, ms: check.minutes * 60_000, signal: this.o.signal });
    this.o.signal.throwIfAborted();
    return ran;
  }
}
interface Checkout {
  path: string;
  ready: boolean;
}
