// Checks of the branches' commits, from any source, and what follows from a failure (ADR 0010). A pass reads what the
// sources have, records each run once, and settles every branch by the runs of the commit it is at now: whose failure it
// is (src/development/ci-rules.ts), who is told, and whether a correction held. It costs no model anything.
//
// A failure is one row for one check of one branch, through all its corrections. Its worker is told once for each commit
// that failed. A correction counts only once a run of the new commit says so. After as many failed corrections as the
// owner allows it is escalated, and its worker is told no more. That count goes on whenever the same check fails again
// after its worker was told of it, corrected or not: so neither two failures that take turns nor a test that fails now and
// then can go on for ever. A run of a commit the branch has left never tells anybody anything.
import { randomUUID } from "node:crypto";
import type { Db } from "../db.ts";
import { AuditLog } from "../messaging/audit.ts";
import { writeTransaction } from "../transaction.ts";
import type { BranchRow, Branches } from "./branches.ts";
import { classify, follows, type Known, type Log, type Outcome, readLog } from "./ci-rules.ts";
import { sideBySide } from "./git.ts";
import type { Notices } from "./notices.ts";
import type { DevelopmentProjects } from "./settings.ts";
import type { CiClass, CiSummary, FailureView, SilentView } from "./types.ts";

export interface CiRun {
  run: string;
  attempt: number;
  /** The check's name, the same for every commit. */
  name: string;
  commit: string;
  /** The branch it was run for, where its service says so. Unset or null: it doesn't, and the run is of its commit alone. */
  branch?: string | null;
  /** What its log is asked for by, or null when it has none. */
  job: string | null;
  state: "pending" | "passed" | "failed" | "skipped";
  conclusion: string | null;
  step: string | null;
  url: string | null;
  startedAt: number | null;
  endedAt: number | null;
}
/** Whether a request may still be made. The owner can turn it off at any moment, and one answer can take many requests. */
export type May = () => boolean;
/** The owner turned it off while something was being asked. Nothing went wrong, and what is missing is asked another time. */
export class TurnedOff extends Error {}
/**
 * A service that runs checks. It is asked, and never asks: the monitor decides when. Right before each request, after
 * whatever it waited for itself, it asks `may`. Where that says no it makes none any more, and throws `TurnedOff`.
 */
export interface CiSource {
  readonly id: string;
  /** The runs of these commits that are new or changed since it was last asked. Turned off in between: those read whole by then. */
  runs(project: string, commits: readonly string[], may: May): Promise<CiRun[]>;
  log(project: string, run: CiRun, may: May): Promise<Log>;
  /** Runs what failed of a run again. */
  again?(project: string, run: Pick<CiRun, "run">, may: May): Promise<void>;
  /** The open pull requests, by their branches. */
  pulls?(project: string, may: May): Promise<Array<{ number: number; ref: string }>>;
  /** What was answered wasn't kept: it is to be answered again. */
  forget(project: string): void;
}

/** A result of one of the owner's own checks, from an integration. */
export interface LocalResult {
  commit: string;
  /** The check's id: what it is called may change, and two may be called the same. */
  check: string;
  passed: boolean;
  tail: string;
}

/** The most logs read in one pass, and at once. The others are read in the next. */
const LOGS = 40;
const AT_ONCE = 5;
const LOG_TRIES = 3;
/** How much of what a failure names is told. */
const TOLD = 12;
/** A run that was asked for again, by the engine or by anybody, is waited for this long. Then its failure is told as it is. */
export const AGAIN_MS = 15 * 60_000;
/** Finished work waits this long for a check to say something of it, or for its checks to be readable. Then those who lead are told. */
export const SILENT_MS = 60 * 60_000;
/** What the audit log has of a source that can't be read, and that it can be again. */
const READ = "development-ci-read";
/** After an error a source is left alone for a while, twice as long each time. */
const REST_MS = 60_000;
const MOST_REST_MS = 30 * 60_000;
const LOCAL = "local";

interface RunRow {
  source: string;
  run: string;
  attempt: number;
  name: string;
  commit_id: string;
  branch: string | null;
  job: string | null;
  state: CiRun["state"];
  conclusion: string | null;
  step: string | null;
  evidence: string | null;
  repeats: number;
  machine: string | null;
  url: string | null;
  started_at: number | null;
  ended_at: number | null;
  at: number;
}
interface FailureRow {
  id: string;
  project: string;
  branch: string;
  source: string;
  name: string;
  commit_id: string;
  run: string;
  attempt: number;
  class: CiClass;
  why: string;
  step: string | null;
  evidence: string;
  url: string | null;
  corrections: number;
  state: FailureView["state"];
  opened_at: number;
  at: number;
}
type Again = { source: string; run: string; attempt: number; failure: string };
type Whose = ReturnType<Branches["worker"]> & { leaders: readonly string[] };

const outcome = (r: RunRow): Outcome => ({
  ...{ name: r.name, commit: r.commit_id, conclusion: r.conclusion, step: r.step, machine: r.machine },
  evidence: r.evidence === null ? null : (JSON.parse(r.evidence) as string[]),
});
const begun = (r: RunRow) => r.started_at ?? r.at;
const later = (a: RunRow, b: RunRow) => begun(a) - begun(b) || a.attempt - b.attempt;

export interface CiDeps {
  projects: DevelopmentProjects;
  branches: Branches;
  notices: Notices;
  sources: readonly CiSource[];
  clock?: () => number;
  onChange?: () => void;
}

export class CiMonitor {
  private readonly db: Db;
  private readonly deps: CiDeps;
  private readonly clock: () => number;
  private readonly passing = new Map<string, Promise<void>>();
  private readonly unread = new Map<string, number>();
  private readonly rests = new Map<string, { until: number; ms: number; why: string; since: number }>();
  /** Each source's outage that is on record, by its project. Null: none. Unset: nobody has looked yet. */
  private readonly outages = new Map<string, { since: number; why: string } | null>();
  /** What was silent when it was last asked: whoever shows it is told when that changes. */
  private readonly quiet = new Map<string, string>();

  constructor(db: Db, deps: CiDeps) {
    this.db = db;
    this.deps = deps;
    this.clock = deps.clock ?? Date.now;
  }

  /** One pass over a project's checks. A call while one is running gets that one. */
  pass(project: string): Promise<void> {
    const running = this.passing.get(project);
    if (running) return running;
    const pass = this.look(project).finally(() => this.passing.delete(project));
    this.passing.set(project, pass);
    return pass;
  }

  private async look(project: string): Promise<void> {
    if (this.deps.projects.asksGithub(project)) {
      const target = await this.deps.branches.target(project);
      for (const source of this.deps.sources) await this.read(project, source, target.commit);
    }
    const again = this.settle(project, await this.targetCommit(project));
    for (const ask of again) {
      const source = this.deps.sources.find((s) => s.id === ask.source);
      let state = "refused";
      try {
        // Asked again right before it is done, by the source itself: it changes something there, and time has passed.
        await source!.again!(project, { run: ask.run }, () => this.mayAsk(project, ask));
        state = "asked";
      } catch (error) {
        // It was reserved before it was asked, so it is never asked twice. What it was to find out is told as it is.
        if (!(error instanceof TurnedOff)) console.error(`[development] couldn't run checks again: ${(error as Error).message}`);
      }
      this.db
        .prepare("UPDATE development_reruns SET state = ? WHERE project = ? AND source = ? AND run = ? AND attempt = ?")
        .run(state, project, ask.source, ask.run, ask.attempt);
    }
  }

  /** Whether the owner still lets the engine run failed checks again here, this often, and the branch is still where they failed. */
  private mayAsk(project: string, ask: Again): boolean {
    const { mode, github, reruns } = this.deps.projects.of(project);
    // Its own reservation is among them.
    const asked = this.db.prepare("SELECT count(*) AS n FROM development_reruns WHERE project = ? AND source = ? AND run = ?");
    const { n } = asked.get(project, ask.source, ask.run) as { n: number };
    const f = this.failure(ask.failure);
    const branch = this.open(project).find((r) => r.id === f?.branch);
    return mode === "coordinate" && github && reruns >= n && f?.run === ask.run && branch?.commit_id === f.commit_id;
  }

  private async targetCommit(project: string): Promise<string | null> {
    return this.deps.branches.target(project).then(
      (t) => t.commit,
      () => null,
    );
  }

  private async read(project: string, source: CiSource, target: string): Promise<void> {
    const name = `${source.id} ${project}`;
    const rest = this.rests.get(name);
    if (rest && this.clock() < rest.until) return;
    const may: May = () => this.deps.projects.asksGithub(project);
    if (!may()) return;
    try {
      const rows = this.open(project);
      // The branches' own commits, the target's, and where a failing branch left it: what it failed there is compared.
      const failing = new Set(
        (this.db.prepare("SELECT branch FROM development_failures WHERE project = ? AND closed_at IS NULL").all(project) as Array<{ branch: string }>).map(
          (f) => f.branch,
        ),
      );
      const commits = new Set([...rows.map((r) => r.commit_id), target, ...rows.flatMap((r) => (r.base && failing.has(r.id) ? [r.base] : []))]);
      const runs = await source.runs(project, [...commits], may);
      if (runs.length) {
        try {
          this.keep(project, source.id, runs);
        } catch (error) {
          source.forget(project);
          throw error;
        }
      }
      // Only what is asked about now: the last attempt, of a commit that is looked at.
      const unread = this.db
        .prepare(
          `SELECT * FROM development_runs r WHERE project = ? AND source = ? AND state = 'failed' AND evidence IS NULL AND commit_id IN (SELECT value FROM json_each(?))
             AND NOT EXISTS (SELECT 1 FROM development_runs l WHERE l.project = r.project AND l.source = r.source AND l.run = r.run AND l.name = r.name AND l.attempt > r.attempt)
           ORDER BY at DESC, run, name LIMIT ?`,
        )
        .all(project, source.id, JSON.stringify([...commits]), LOGS) as unknown as RunRow[];
      await sideBySide(unread, AT_ONCE, async (r) => {
        const at = `${name} ${r.run} ${r.attempt} ${r.name}`;
        const log = await source.log(project, { ...r, commit: r.commit_id, startedAt: r.started_at, endedAt: r.ended_at }, may).catch((error) => {
          if (error instanceof TurnedOff) return null;
          // The service just answered, so it is this log that is missing: it is asked for a few times, and then done without.
          const tries = (this.unread.get(at) ?? 0) + 1;
          this.unread.set(at, tries);
          return tries < LOG_TRIES ? null : { named: [], machine: null, repeats: false };
        });
        if (!log) return;
        this.unread.delete(at);
        this.db
          .prepare(
            "UPDATE development_runs SET evidence = ?, machine = ?, repeats = ? WHERE project = ? AND source = ? AND run = ? AND attempt = ? AND name = ?",
          )
          .run(JSON.stringify(log.named), log.machine, Number(log.repeats), project, source.id, r.run, r.attempt, r.name);
      });
      const pulls = await source.pulls?.(project, may);
      if (pulls) {
        const link = this.db.prepare("UPDATE development_branches SET pull = ? WHERE project = ? AND ref = ? AND pull IS NOT ?");
        writeTransaction(this.db, () => {
          for (const p of pulls) link.run(p.number, project, p.ref, p.number);
        });
      }
      this.rests.delete(name);
      if (this.outage(name)) this.note(name, null);
    } catch (error) {
      if (error instanceof TurnedOff) return;
      const ms = Math.min(MOST_REST_MS, rest ? rest.ms * 2 : REST_MS);
      const [now, why] = [this.clock(), (error as Error).message];
      const since = this.outage(name)?.since ?? rest?.since ?? now;
      this.rests.set(name, { until: now + ms, ms, why, since });
      // From the second failure in a row on, with the time of the first: one lost request isn't worth a line.
      if (rest && !this.outage(name)) this.note(name, { since, why });
    }
  }

  /**
   * Since when a source can't be read. It is asked of the audit log once: an engine that starts while it lasts goes on
   * from there, so nobody waits another hour for the word, or is told twice.
   */
  private outage(name: string): { since: number; why: string } | null {
    const known = this.outages.get(name);
    if (known !== undefined) return known;
    const last = this.db.prepare("SELECT at, outcome, reason FROM audit_log WHERE action = ? AND subject = ? ORDER BY id DESC LIMIT 1").get(READ, name);
    const found = last?.outcome === "failing" ? { since: Number(last.at), why: String(last.reason) } : null;
    this.outages.set(name, found);
    return found;
  }
  private note(name: string, outage: { since: number; why: string } | null): void {
    const outcome = outage ? "failing" : "read";
    new AuditLog(this.db).record({ kind: "system", component: "development" }, READ, name, outcome, outage?.why ?? null, outage?.since ?? this.clock());
    this.outages.set(name, outage);
  }

  /** Records runs. One that is finished keeps what it said: only a pending one changes. */
  private keep(project: string, source: string, runs: readonly CiRun[]): void {
    const now = this.clock();
    const put = this.db.prepare(
      `INSERT INTO development_runs (project, source, run, attempt, name, commit_id, job, state, conclusion, step, url, started_at, ended_at, at, branch)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(project, source, run, attempt, name) DO UPDATE SET state = excluded.state, conclusion = excluded.conclusion, step = excluded.step, job = excluded.job,
         url = excluded.url, started_at = excluded.started_at, ended_at = excluded.ended_at, branch = coalesce(excluded.branch, branch),
         at = CASE WHEN state IS excluded.state THEN at ELSE excluded.at END WHERE state = 'pending'`, // since when it is what it is
    );
    // That a run goes on as a whole, with none of its jobs open, is a row of its own, and says nothing once it isn't so.
    const whole = this.db.prepare(
      "SELECT attempt, name FROM development_runs WHERE project = ? AND source = ? AND run = ? AND job IS NULL AND state = 'pending'",
    );
    const drop = this.db.prepare("DELETE FROM development_runs WHERE project = ? AND source = ? AND run = ? AND attempt = ? AND name = ?");
    writeTransaction(this.db, () => {
      for (const run of new Set(runs.map((r) => r.run)))
        for (const { attempt, name } of whole.all(project, source, run) as Array<{ attempt: number; name: string }>)
          if (!runs.some((r) => r.run === run && r.attempt === Number(attempt) && r.name === name)) drop.run(project, source, run, attempt, name);
      for (const r of runs) {
        const times = [r.startedAt, r.endedAt, now] as const;
        put.run(...([project, source, r.run, r.attempt, r.name, r.commit, r.job, r.state, r.conclusion, r.step, r.url, ...times, r.branch ?? null] as const));
      }
    });
    this.deps.onChange?.();
  }

  /**
   * The owner's own checks, as an integration ran them: they count for these very commits, like any other source's. Inside
   * the caller's transaction.
   */
  local(project: string, run: string, results: readonly LocalResult[]): void {
    const now = this.clock();
    const put = this.db.prepare(
      `INSERT OR IGNORE INTO development_runs (project, source, run, attempt, name, commit_id, state, conclusion, evidence, started_at, ended_at, at)
       VALUES (?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    for (const r of results) {
      const evidence = r.passed ? null : JSON.stringify(readable(r.tail));
      put.run(...([project, LOCAL, `${run} ${r.commit}`, r.check, r.commit, r.passed ? "passed" : "failed", null, evidence, now, now, now] as const));
    }
  }

  private open(project: string): BranchRow[] {
    return this.deps.branches.rows(project).filter((r) => r.state === "active" || r.state === "complete");
  }

  /** Each check's latest run of a commit, by source and name. */
  private latest(project: string, commit: string): Map<string, RunRow> {
    return this.latestOf(this.db.prepare("SELECT * FROM development_runs WHERE project = ? AND commit_id = ?").all(project, commit) as unknown as RunRow[]);
  }

  /** The same among the runs given. `each`: of every run by itself, so that only a run's own later attempt takes an earlier one's place. */
  private latestOf(rows: readonly RunRow[], each = false): Map<string, RunRow> {
    const by = new Map<string, RunRow>();
    for (const r of rows) {
      const name = `${r.source}\0${r.name}${each ? `\0${r.run}` : ""}`;
      const before = by.get(name);
      // A run that was cancelled or skipped doesn't take back what an earlier one said.
      if (!before || (r.state !== "skipped" && (before.state === "skipped" || later(r, before) > 0))) by.set(name, r);
    }
    return by;
  }

  /**
   * What stands while a check runs again: nothing yet, until that is overdue. Then what the attempt before it said: one
   * that hangs doesn't take it back.
   */
  private standing(project: string, run: RunRow, now: number): RunRow {
    if (run.state !== "pending" || run.attempt < 2 || now - run.at < AGAIN_MS) return run;
    const before = this.db
      .prepare(
        "SELECT * FROM development_runs WHERE project = ? AND source = ? AND run = ? AND name = ? AND attempt < ? AND state IN ('passed', 'failed') ORDER BY attempt DESC LIMIT 1",
      )
      .get(project, run.source, run.run, run.name, run.attempt) as RunRow | undefined;
    return before ?? run;
  }

  /** Every branch by the runs of the commit it is at. Gives the runs that are to be made again, each counted already. */
  settle(project: string, target: string | null): Again[] {
    let changed = false;
    const again: Again[] = [];
    writeTransaction(this.db, () => {
      const settings = this.deps.projects.of(project);
      const rows = this.deps.branches.rows(project);
      const now = this.clock();
      for (const f of this.failures(project)) {
        const branch = rows.find((r) => r.id === f.branch);
        if (branch && (branch.state === "active" || branch.state === "complete")) continue;
        this.close(f, "superseded", "Its branch was merged, or is gone.");
        changed = true;
      }
      for (const branch of this.open(project)) {
        const leaders = this.deps.branches.leaders(project, [branch.task]);
        const whose = { ...this.deps.branches.worker(project, branch, leaders), leaders };
        const latest = new Map([...this.latest(project, branch.commit_id)].map(([name, run]) => [name, this.standing(project, run, now)] as const));
        const failures = new Map(this.failures(project, branch.id).map((f) => [`${f.source}\0${f.name}`, f]));
        for (const [name, f] of failures) {
          const run = latest.get(name);
          if (run?.state === "passed") {
            const same = f.commit_id === branch.commit_id;
            // Another run of the same commit may have been on another target: only another attempt is the very same code.
            const flaky = same && run.run === f.run && f.class !== "infrastructure";
            const why = flaky ? "The same run passed when it was tried again." : `Commit ${branch.commit_id.slice(0, 8)} passes it${same ? " now" : ""}.`;
            this.close(f, same ? "excused" : "verified", why, flaky ? "flaky" : f.class);
            this.tell(project, branch.session ? whose.sessions : [], "ci-verified", f, `ci:${f.id}:${branch.commit_id}:passed`, branch, { flaky });
            changed = true;
          } else if (run?.state !== "failed" && f.commit_id !== branch.commit_id && f.state === "open") {
            this.db.prepare("UPDATE development_failures SET state = 'correcting', at = ? WHERE id = ?").run(now, f.id);
            this.deps.notices.withdraw(f.id, ["ci-failed"]);
            changed = true;
          }
        }
        for (const [name, run] of latest) {
          // At a commit of the target's, with none of its own: what failed there is nobody's to correct on this branch.
          if (branch.base === branch.commit_id) break;
          if (run.state !== "failed" || this.only(latest, run)) continue;
          // Its log is read first: what it names decides most of it.
          if (run.evidence === null && run.source !== LOCAL && !this.resting(project, run.source)) continue;
          const before = failures.get(name);
          let f = before;
          if (!before || before.commit_id !== run.commit_id || before.run !== run.run || Number(before.attempt) !== Number(run.attempt)) {
            f = this.failed(project, branch, run, before, target);
            changed ||= f !== undefined;
          }
          if (f) again.push(...this.follow(project, branch, f, settings, whose, now));
        }
      }
      changed = this.tellSilent(project) || changed;
    });
    if (changed) this.deps.onChange?.();
    return again;
  }

  // ---- checks that say nothing ----

  /**
   * Finished work that has waited an hour for its checks: nothing was ever said of its commit, or (`why`) a service can't
   * be read for so long. Only where a service is read at all. It is asked each time, so it ends by itself.
   */
  silent(project: string): SilentView[] {
    if (!this.deps.projects.asksGithub(project)) return [];
    const now = this.clock();
    const failing = this.deps.sources.flatMap((s) => this.outage(`${s.id} ${project}`) ?? this.rests.get(`${s.id} ${project}`) ?? []);
    const outage = failing.sort((a, b) => a.since - b.since)[0];
    const runs = this.db.prepare(
      "SELECT coalesce(sum(state = 'pending'), 0) AS running, coalesce(sum(state <> 'pending'), 0) AS ended FROM development_runs WHERE project = ? AND commit_id = ? AND source <> ?",
    );
    return this.open(project).flatMap((b): SilentView[] => {
      const at = b.base === b.commit_id ? null : this.proposedAt(b);
      if (at === null) return [];
      const { running, ended } = runs.get(project, b.commit_id, LOCAL) as { running: number; ended: number };
      const about = { branch: b.id, ref: b.ref, commit: b.commit_id, task: b.task, running: Number(running) };
      // While a service can't be read, what it said until then is all there is.
      if (!ended && (outage?.since ?? now) - at >= SILENT_MS) return [{ ...about, since: at, why: null }];
      if (outage && now - outage.since >= SILENT_MS && (running || !ended)) return [{ ...about, since: outage.since, why: outage.why }];
      return [];
    });
  }

  /** Since when the work on a branch is proposed at the commit it is at: reported finished there, or its task handed in. Null: it isn't. */
  private proposedAt(b: BranchRow): number | null {
    const changed = Number(b.changed_at);
    const said = this.db.prepare("SELECT min(at) AS at FROM audit_log WHERE at >= ? AND action = 'development-complete' AND subject = ? AND reason = ?");
    const finished = b.state === "complete" ? (said.get(changed, b.project, `${b.ref}@${b.commit_id}`)?.at ?? changed) : null;
    // One of an earlier claim says nothing once another session is at the task again.
    const handed = this.db
      .prepare(
        `SELECT p.at FROM work_proposals p WHERE p.task = ? AND p.state IN ('pending', 'confirmed')
           AND NOT EXISTS (SELECT 1 FROM work_claims c WHERE c.task = p.task AND c.state = 'active' AND c.id <> p.claim) ORDER BY p.at DESC LIMIT 1`,
      )
      .get(b.task)?.at;
    const times = [finished, handed ?? null].filter((at) => at !== null).map(Number);
    return times.length ? Math.max(changed, Math.min(...times)) : null;
  }

  /** Each is told once to those who lead: of a commit that nothing was said of, and of a service for as long as it can't be read. */
  private tellSilent(project: string): boolean {
    const { branches, notices } = this.deps;
    const silent = this.silent(project);
    if (this.deps.projects.of(project).mode === "coordinate") {
      const about = new Set<string>();
      const unread = new Map<string, SilentView[]>();
      for (const s of silent) {
        const { branch, ref, commit, task, since, running, why } = s;
        const leaders = branches.leaders(project, [task]);
        about.add(why === null ? branch : `ci-unread:${since}`);
        if (why === null)
          notices.tell(project, leaders, "ci-silent", branch, `ci-silent:${branch}:${commit}`, [ref], { branch: ref, commit, task, since, running });
        else for (const leader of leaders) unread.set(leader, [...(unread.get(leader) ?? []), s]);
      }
      for (const [leader, its] of unread) {
        const [id, refs] = [`ci-unread:${its[0]!.since}`, its.map((s) => s.ref)];
        notices.tell(project, [leader], "ci-silent", id, id, refs, { branches: refs, since: its[0]!.since, why: its[0]!.why });
      }
      notices.only(project, "ci-silent", [...about]);
    }
    const [before, now] = [this.quiet.get(project) ?? "", silent.map((s) => `${s.branch} ${s.commit} ${s.since}`).join()];
    this.quiet.set(project, now);
    return before !== now;
  }

  /** Whether it failed only because others of the same run did. */
  private only(latest: ReadonlyMap<string, RunRow>, run: RunRow): boolean {
    const others = [...latest.values()].filter((r) => r !== run && r.source === run.source && r.run === run.run && r.state === "failed");
    return follows(
      { startedAt: run.started_at, repeats: run.repeats === 1 },
      others.map((r) => ({ endedAt: r.ended_at })),
    );
  }

  /** Records that a run failed: a new failure, or the next commit or attempt of one that is open. */
  private failed(project: string, branch: BranchRow, run: RunRow, before: FailureRow | undefined, target: string | null): FailureRow | undefined {
    const prior = this.db
      .prepare(
        "SELECT * FROM development_failures WHERE branch = ? AND source = ? AND name = ? AND closed_at IS NOT NULL ORDER BY closed_at DESC, corrections DESC LIMIT 1",
      )
      .get(branch.id, run.source, run.name) as FailureRow | undefined;
    // Judged already, and closed: what was excused isn't looked at again.
    if (!before && prior && prior.commit_id === run.commit_id && prior.run === run.run && Number(prior.attempt) === Number(run.attempt)) return undefined;
    const verdict = this.judge(project, branch, run, target);
    const now = this.clock();
    const excused = verdict.class === "flaky" || verdict.class === "pre-existing";
    const id = before?.id ?? `df-${randomUUID().slice(0, 12)}`;
    const values = [
      run.commit_id,
      run.run,
      run.attempt,
      verdict.class,
      verdict.why,
      run.step,
      JSON.stringify(verdict.evidence.slice(0, TOLD)),
      run.url,
    ] as const;
    if (before) {
      const machines = before.class === "infrastructure";
      // What a machine ended says nothing of a correction. And where only machines had ended it, its worker was told of
      // nothing to correct.
      const counts = before.commit_id !== run.commit_id && verdict.class !== "infrastructure" && (!machines || this.toldWorker(before));
      // It was escalated as nothing that a change of the branch corrects. Now it is: what follows is decided anew.
      const anew = machines && verdict.class !== "infrastructure";
      this.db
        .prepare(
          `UPDATE development_failures SET commit_id = ?, run = ?, attempt = ?, class = ?, why = ?, step = ?, evidence = ?, url = ?,
             corrections = corrections + ?, state = CASE WHEN state = 'escalated' AND ? = 0 THEN state ELSE 'open' END, at = ? WHERE id = ?`,
        )
        .run(...values, Number(counts), Number(anew), now, id);
      if (excused) this.close(this.failure(id)!, "excused", verdict.why, verdict.class);
    } else
      this.db
        .prepare(
          `INSERT INTO development_failures (id, project, branch, source, name, first_commit, commit_id, run, attempt, class, why, step, evidence, url, corrections, state, opened_at, at, closed_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          ...([id, project, branch.id, run.source, run.name, run.commit_id, ...values] as const),
          ...([this.countedOn(prior), excused ? "excused" : "open", now, now, excused ? now : null] as const),
        );
    return excused ? undefined : this.failure(id);
  }

  /**
   * The corrections a check that fails anew begins with: those before it, and one more where its worker was told of the
   * last failure or corrected it. Whether that passed in the end, or was only flaky, a word each time has to end too.
   * One that only machines had ended was nobody's to correct.
   */
  private countedOn(prior: FailureRow | undefined): number {
    if (!prior) return 0;
    return Number(prior.corrections) + Number((prior.state === "verified" && prior.class !== "infrastructure") || this.toldWorker(prior));
  }
  /** Whether somebody was told to correct this failure. */
  private toldWorker(f: FailureRow): boolean {
    return !!this.db.prepare("SELECT 1 FROM development_notices WHERE about = ? AND kind = 'ci-failed'").get(f.id);
  }

  /** What a failed run means. Where a machine ended it, an earlier attempt of the same run may have said more. */
  private judge(project: string, branch: BranchRow, run: RunRow, target: string | null) {
    const known = this.known(project, branch, run, target);
    const verdict = classify(outcome(run), known);
    if (verdict.class !== "infrastructure") return verdict;
    const earlier = this.db
      .prepare(
        `SELECT * FROM development_runs WHERE project = ? AND source = ? AND run = ? AND name = ? AND attempt < ? AND state = 'failed' AND evidence IS NOT NULL ORDER BY attempt DESC`,
      )
      .all(project, run.source, run.run, run.name, run.attempt) as unknown as RunRow[];
    return earlier.map((r) => classify(outcome(r), known)).find((v) => v.class !== "infrastructure") ?? verdict;
  }

  private known(project: string, branch: BranchRow, run: RunRow, target: string | null): Known {
    const same = this.db
      .prepare("SELECT * FROM development_runs WHERE project = ? AND source = ? AND name = ? AND commit_id = ?")
      .all(project, run.source, run.name, run.commit_id) as unknown as RunRow[];
    const theirs = this.db
      .prepare("SELECT * FROM development_runs WHERE project = ? AND source = ? AND name = ? AND commit_id IN (?, ?) AND state IN ('passed', 'failed')")
      .all(project, run.source, run.name, target ?? "", branch.base ?? "") as unknown as RunRow[];
    const last = theirs.sort(later).at(-1);
    return {
      // Another run of a pull request may have been of another merge with the target. Another attempt never is.
      passedAgain: same.some((r) => r.run === run.run && r.state === "passed"),
      failures: same.filter((r) => r.state === "failed").length,
      target: last ? { ...outcome(last), passed: last.state === "passed" } : null,
    };
  }

  /**
   * What follows from an open failure: another run, a word to its worker, or an escalation. Each happens once. Said at
   * every pass, and heard once: whoever holds the branch's task, or leads, since the last one is told now.
   */
  private follow(project: string, branch: BranchRow, f: FailureRow, settings: ReturnType<DevelopmentProjects["of"]>, whose: Whose, now: number): Again[] {
    const machines = f.class === "infrastructure";
    if (f.state !== "escalated" && (machines || f.corrections < settings.corrections)) {
      const again = this.again(project, f, settings, now);
      if (again === "wait") return [];
      if (again) return [again];
    }
    if (f.state === "escalated" || machines || f.corrections >= settings.corrections) this.escalate(project, branch, f, whose, now);
    else {
      // That nobody has to correct it isn't so any more.
      this.deps.notices.withdraw(f.id, ["ci-escalated"]);
      this.tell(project, whose.sessions, "ci-failed", f, `ci:${f.id}:${f.commit_id}`, branch, { corrections: f.corrections, allowed: settings.corrections });
    }
    return [];
  }

  /**
   * Another try of the run it failed in, where the owner allows one: reserved here, once for the whole run, whichever of
   * its jobs failed and whosever branch it is of. `wait`: one is on its way. Null: there is none to wait for.
   */
  private again(project: string, f: FailureRow, settings: ReturnType<DevelopmentProjects["of"]>, now: number): Again | "wait" | null {
    const asked = this.db
      .prepare("SELECT attempt, state, at FROM development_reruns WHERE project = ? AND source = ? AND run = ? ORDER BY attempt")
      .all(project, f.source, f.run) as Array<{ attempt: number; state: string; at: number }>;
    const last = asked.at(-1);
    if (last && last.attempt >= f.attempt) return last.state !== "refused" && now - last.at < AGAIN_MS ? "wait" : null;
    const source = this.deps.sources.find((s) => s.id === f.source);
    if (settings.mode !== "coordinate" || !settings.github || !source?.again || asked.length >= settings.reruns) return null;
    const { attempt, open } = this.db
      .prepare("SELECT max(attempt) AS attempt, sum(state = 'pending') AS open FROM development_runs WHERE project = ? AND source = ? AND run = ?")
      .get(project, f.source, f.run) as { attempt: number; open: number };
    // Only a run that has ended can be run again. One that doesn't end holds nothing back for long.
    if (open) return now - f.at < AGAIN_MS ? "wait" : null;
    this.db
      .prepare("INSERT INTO development_reruns (project, source, run, attempt, state, at) VALUES (?, ?, ?, ?, 'reserved', ?)")
      .run(project, f.source, f.run, attempt, now);
    return { source: f.source, run: f.run, attempt, failure: f.id };
  }

  /**
   * That the corrections are used up is told once for a check of a branch, also when it passes for a while and is escalated
   * again: a word each time would start the very loop this ends. That a machine caused it is told once, and once more for
   * each word its worker had to correct it since: those are bounded, so this is.
   */
  private escalate(project: string, branch: BranchRow, f: FailureRow, { sessions, leaders }: Whose, now: number) {
    const machines = f.class === "infrastructure";
    const why = machines ? "No change of the branch corrects this." : `It failed again after its worker was told ${f.corrections} times.`;
    const as = machines ? `infrastructure:${Number(f.corrections) + Number(this.toldWorker(f))}` : "escalated";
    const check = `ci:${branch.id}:${f.source}:${f.name}:`;
    this.deps.notices.withdraw(f.id, ["ci-failed"]);
    // While it stays escalated nothing new is to be said, whatever the next commits come to. This is for whoever came since.
    const heard = f.state === "escalated" ? this.toldOf(f) : new Set<string>();
    const whom = [...sessions, ...leaders].filter((session) => !heard.has(session));
    this.tell(project, whom, "ci-escalated", f, `${check}${as}`, branch, { corrections: f.corrections, escalated: why });
    if (f.state === "escalated") return;
    this.db.prepare("UPDATE development_failures SET state = 'escalated', at = ? WHERE id = ?").run(now, f.id);
    new AuditLog(this.db).record({ kind: "system", component: "development" }, "development-escalate", project, "escalated", `${f.name}: ${why}`, now);
    this.deps.onChange?.();
  }

  /** Who was told of an escalation of this very check of a branch, in any failure of it. One that was withdrawn before it was read told nobody. */
  private toldOf({ branch, source, name }: FailureRow): Set<string> {
    const rows = this.db
      .prepare(
        `SELECT n.session FROM development_notices n JOIN development_failures f ON f.id = n.about
          WHERE n.kind = 'ci-escalated' AND n.state <> 'void' AND f.branch = ? AND f.source = ? AND f.name = ?`,
      )
      .all(branch, source, name);
    return new Set(rows.map((r) => String(r.session)));
  }

  private close(f: FailureRow, state: "verified" | "superseded" | "excused", why: string, as: CiClass = f.class) {
    const now = this.clock();
    this.db.prepare("UPDATE development_failures SET state = ?, class = ?, why = ?, at = ?, closed_at = ? WHERE id = ?").run(state, as, why, now, now, f.id);
    this.deps.notices.withdraw(f.id);
  }

  private tell(
    project: string,
    sessions: Iterable<string | null>,
    kind: "ci-failed" | "ci-verified" | "ci-escalated",
    f: FailureRow,
    key: string,
    branch: BranchRow,
    more: object,
  ) {
    if (this.deps.projects.of(project).mode !== "coordinate") return;
    const about = { branch: branch.ref, commit: branch.commit_id, check: this.called(project, f), class: f.class, why: f.why };
    const facts = kind === "ci-verified" ? { ...about, ...more } : { ...about, step: f.step, evidence: JSON.parse(f.evidence), url: f.url, ...more };
    this.deps.notices.tell(project, sessions, kind, f.id, key, [branch.ref], facts);
  }

  /** What a check is called now: one of the owner's own is known by its id. */
  private called(project: string, f: Pick<FailureRow, "source" | "name">): string {
    return (f.source === LOCAL && this.deps.projects.of(project).checks.find((c) => c.id === f.name)?.label) || f.name;
  }

  private resting(project: string, source: string): boolean {
    return this.clock() < (this.rests.get(`${source} ${project}`)?.until ?? 0);
  }
  private failure(id: string): FailureRow | undefined {
    return this.db.prepare("SELECT * FROM development_failures WHERE id = ?").get(id) as FailureRow | undefined;
  }
  private failures(project: string, branch: string | null = null): FailureRow[] {
    return this.db
      .prepare("SELECT * FROM development_failures WHERE project = ? AND closed_at IS NULL AND (? IS NULL OR branch = ?) ORDER BY opened_at, id")
      .all(project, branch, branch) as unknown as FailureRow[];
  }

  // ---- what is known ----

  /** What the checks say of one exact commit. Null: nothing yet. */
  summary(project: string, commit: string): CiSummary | null {
    return this.summed(project, commit, this.latest(project, commit));
  }

  /**
   * The checks a service ran for this very branch at one commit, by name (`found`), or null with none. One that ran
   * twice and ended differently is named in both. A failed one that only failed because another did has no failure of its
   * own to correct (`follows`), and is among them. `unattributed`: others ran of the commit, and nobody says for which branch.
   */
  named(
    project: string,
    commit: string,
    branch: string,
  ): { state: CiSummary["state"]; unattributed: boolean; passed: string[]; pending: string[]; failed: string[]; excused: number } | null {
    const all = this.db.prepare("SELECT * FROM development_runs WHERE project = ? AND commit_id = ? AND source <> ?").all(project, commit, LOCAL);
    const rows = all as unknown as RunRow[];
    const latest = this.latestOf(
      rows.filter((r) => r.branch === branch),
      true,
    );
    const summary = this.summed(project, commit, latest);
    const unattributed = rows.some((r) => r.branch === null);
    if (!summary && !unattributed) return null;
    const of = (state: CiRun["state"]) => [...new Set([...latest.values()].filter((r) => r.state === state).map((r) => r.name))].sort();
    return {
      ...{ state: summary?.state ?? "none", unattributed, excused: summary?.excused ?? 0 },
      ...{ passed: of("passed"), pending: of("pending"), failed: of("failed") },
    };
  }

  /**
   * Whether the failed checks of a branch at one commit are ones this session is told nothing more of: each is decided on,
   * and its last word of it is from `since` or before. That is so where the same commit is run again and fails as before,
   * and after its failures were escalated: a word each time would start a loop. What waits for the checks has to say it
   * then (src/team-waits.ts). One that isn't decided on yet, or is to be run again, is told of in a moment, or passes.
   */
  untold(project: string, commit: string, branch: string, session: string, since: number): boolean {
    const row = this.deps.branches.row(project, branch);
    if (!row || row.commit_id !== commit) return false;
    const latest = this.latest(project, commit);
    const failed = [...latest.values()].filter((r) => r.source !== LOCAL && r.state === "failed" && !this.only(latest, r));
    const found = failed.map(
      (r) =>
        this.db
          .prepare("SELECT * FROM development_failures WHERE branch = ? AND source = ? AND name = ? AND commit_id = ? AND run = ? AND attempt = ?")
          .get(row.id, r.source, r.name, commit, r.run, r.attempt) as FailureRow | undefined,
    );
    const word = this.db.prepare(
      `SELECT max(at) AS at FROM development_notices WHERE about = ? AND session = ? AND kind IN ('ci-failed', 'ci-escalated') AND state <> 'void'
         AND json_extract(facts, '$.commit') = ?`,
    );
    let untold = false;
    for (const f of found) {
      if (f?.state === "excused") continue;
      const at = f && word.get(f.id, session, commit)?.at;
      if (!f || (at ? Number(at) > since : f.state !== "escalated")) return false;
      untold = true;
    }
    return untold;
  }

  /** Whether a failure is of a check that a service ran for this very branch, and not one of the owner's own. */
  hosted(failure: string, branch: string): boolean {
    const f = this.failure(failure);
    if (!f || f.source === LOCAL) return false;
    return (
      this.db
        .prepare("SELECT 1 FROM development_runs WHERE project = ? AND source = ? AND run = ? AND attempt = ? AND name = ? AND commit_id = ? AND branch = ?")
        .get(f.project, f.source, f.run, f.attempt, f.name, f.commit_id, branch) !== undefined
    );
  }

  /** What these runs of a commit say together. */
  private summed(project: string, commit: string, latest: ReadonlyMap<string, RunRow>): CiSummary | null {
    const runs = [...latest.values()];
    if (!runs.length) return null;
    const of = (state: CiRun["state"]) => runs.filter((r) => r.state === state).length;
    const [passed, failed, pending] = [of("passed"), of("failed"), of("pending")];
    const first = runs.find((r) => r.state === "failed") ?? runs.find((r) => r.state === "pending") ?? runs[0]!;
    const state = failed ? "failed" : pending ? "pending" : passed ? "passed" : "none";
    return { state, commit, passed, failed, pending, excused: failed ? this.excused(project, latest) : 0, url: first.url };
  }

  /**
   * What a service's checks say now of one exact commit **of one branch**, for what waits on them (src/team-waits.ts). A
   * read of what is on record: nothing is asked of any service, and nothing follows from it here. The summary of a
   * commit, which everything of development coordination's own goes by, is every run of the commit, whatever branch it
   * was for. That isn't enough here: two branches can be at one commit, and a run for one says nothing of the other.
   *
   * - `read`: whether the owner lets the engine read a service's checks in the project now, and each run that is on
   *   record of the commit is of one it reads. What a service said before it was turned off stays on record, and nobody
   *   looks whether it is still so.
   * - `unattributed`: a service's run of the commit is on record without the branch it was for (its service didn't say,
   *   or it was recorded before that was kept). It may be this branch's or another's, so nothing can be said of the branch.
   * - `checks`: what the runs for this very branch say together, or null with none. `at`: when the last of them was
   *   found as it is, by the engine's clock: that is when it was looked at, which can be long after it happened.
   *   `endedAt`: when the last of them ended, by its service's own word, null while one runs or where one doesn't say.
   *   Each run counts by itself, by its own last attempt: two runs of one check can go at once (one for a push and one
   *   for its pull request), and the one begun later says nothing of the other. The commit's summary goes by the later.
   *
   * The owner's own checks (`local`) are of a commit and of no branch, and aren't a service's: they are left out.
   */
  found(
    project: string,
    commit: string,
    branch: string,
  ): { read: boolean; unattributed: boolean; checks: (CiSummary & { at: number; endedAt: number | null }) | null } {
    const all = this.db.prepare("SELECT * FROM development_runs WHERE project = ? AND commit_id = ? AND source <> ?").all(project, commit, LOCAL);
    const rows = all as unknown as RunRow[];
    const sources = this.deps.sources.map((s) => s.id);
    const read = this.deps.projects.asksGithub(project) && sources.length > 0 && rows.every((r) => sources.includes(r.source));
    const latest = this.latestOf(
      rows.filter((r) => r.branch === branch),
      true,
    );
    const summary = this.summed(project, commit, latest);
    const runs = [...latest.values()];
    const ended = runs.some((r) => r.state === "pending" || r.ended_at === null) ? null : Math.max(...runs.map((r) => Number(r.ended_at)));
    return {
      read,
      unattributed: rows.some((r) => r.branch === null),
      checks: summary && { ...summary, at: Math.max(...runs.map((r) => Number(r.at))), endedAt: ended },
    };
  }

  /** How many of a commit's failed checks nobody has to correct. One that only gathers the others is as they are. */
  private excused(project: string, latest: ReadonlyMap<string, RunRow>): number {
    const failed = [...latest.values()].filter((r) => r.state === "failed");
    const own = failed.filter((r) => !this.only(latest, r));
    const row = this.db.prepare(
      "SELECT 1 FROM development_failures WHERE project = ? AND commit_id = ? AND source = ? AND name = ? AND run = ? AND attempt = ? AND state = 'excused'",
    );
    const excused = own.filter((r) => row.get(project, r.commit_id, r.source, r.name, r.run, r.attempt)).length;
    return own.length && excused === own.length ? failed.length : excused;
  }

  /** The failures that are open, and the last ones that were settled. */
  view(project: string): FailureView[] {
    const rows = this.db
      .prepare("SELECT * FROM development_failures WHERE project = ? ORDER BY closed_at IS NOT NULL, at DESC, id LIMIT 30")
      .all(project) as unknown as FailureRow[];
    return rows.map((f) => ({
      ...{
        id: f.id,
        branch: f.branch,
        commit: f.commit_id,
        check: this.called(project, f),
        step: f.step,
        class: f.class,
        why: f.why,
        evidence: JSON.parse(f.evidence),
      },
      ...{ url: f.url, attempt: Number(f.attempt), corrections: Number(f.corrections), state: f.state, at: Number(f.at) },
    }));
  }

  /** Why a source isn't read now, or null. */
  trouble(project: string): string | null {
    for (const source of this.deps.sources) {
      const rest = this.rests.get(`${source.id} ${project}`);
      if (rest) return rest.why;
    }
    return null;
  }
}

/** What a local command's output names, or its last line where it names nothing. */
function readable(tail: string): string[] {
  const { named } = readLog(tail);
  const last = tail.trim().split("\n").at(-1)?.trim().slice(0, 240);
  return named.length ? named : last ? [last] : [];
}
