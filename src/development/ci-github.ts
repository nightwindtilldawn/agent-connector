// GitHub Actions as a source of checks, through the owner's own signed-in `gh`: no token is read or kept here. It reads
// runs, jobs, pull requests and the log of a failed job. The one thing it changes is to run failed jobs again, which the
// monitor asks for only as often as the owner's setting allows.
import { execFile } from "node:child_process";
import type { CiRun, CiSource } from "./ci.ts";
import { type Log, readLog } from "./ci-rules.ts";

export type Gh = (args: readonly string[]) => Promise<string>;
const GH_MS = 30_000;
const PAGE = 100;
/** Commits that aren't among the repository's latest runs are asked for by name: this many in one pass, */
const BY_NAME = 5;
/** and each again only after this long. */
const BY_NAME_MS = 10 * 60_000;

export const gh: Gh = (args) =>
  new Promise((done, fail) =>
    execFile(
      "gh",
      [...args],
      { env: { ...process.env, GH_PROMPT_DISABLED: "1", NO_COLOR: "1" }, encoding: "utf8", maxBuffer: 64 * 1024 * 1024, timeout: GH_MS, windowsHide: true },
      // Only its first line: the rest may repeat what was asked.
      (error, out, said) => (error ? fail(new Error(`GitHub didn't answer: ${(said || error.message).trim().split("\n")[0]}`)) : done(out)),
    ),
  );

/** `owner/name` of a GitHub remote, or null. */
export const repositoryOf = (remote: string | null): string | null => /github\.com[:/]([\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/i.exec(remote ?? "")?.[1] ?? null;

interface RunData {
  id: number;
  name: string | null;
  head_sha: string;
  status: string;
  conclusion: string | null;
  run_attempt: number;
  updated_at: string;
  run_started_at: string | null;
  html_url: string;
}
interface JobData {
  id: number;
  name: string;
  run_attempt: number;
  status: string;
  conclusion: string | null;
  started_at: string | null;
  completed_at: string | null;
  html_url: string | null;
  steps?: Array<{ name: string; conclusion: string | null }>;
}
interface PullData {
  number: number;
  head: { ref: string; repo: { full_name: string } | null };
}

const FAILED = new Set(["failure", "timed_out", "startup_failure", "action_required"]);
const stateOf = (status: string, conclusion: string | null): CiRun["state"] => {
  if (status !== "completed") return "pending";
  if (conclusion === "success") return "passed";
  // Cancelled, skipped, neutral or stale: it says nothing of the commit.
  return FAILED.has(conclusion ?? "") ? "failed" : "skipped";
};
const time = (at: string | null) => (at ? Date.parse(at) || null : null);

export class GithubActions implements CiSource {
  readonly id = "github";
  private readonly gh: Gh;
  private readonly remote: (project: string) => Promise<string | null>;
  private readonly clock: () => number;
  /**
   * Runs as each project was given them last, so that one that hasn't changed costs no second request, and since when a
   * commit was asked for by name. Two projects may be clones of one repository: each is given everything.
   */
  private readonly seen = new Map<string, Map<string, string>>();
  private readonly asked = new Map<string, Map<string, number>>();

  constructor(remote: (project: string) => Promise<string | null>, call: Gh = gh, clock: () => number = Date.now) {
    this.remote = remote;
    this.gh = call;
    this.clock = clock;
  }

  private async repository(project: string): Promise<string> {
    const name = repositoryOf(await this.remote(project));
    if (!name) throw new Error("The project's origin isn't on GitHub.");
    return name;
  }
  private async read<T>(path: string): Promise<T> {
    return JSON.parse(await this.gh(["api", "-H", "Accept: application/vnd.github+json", path])) as T;
  }

  async runs(project: string, commits: readonly string[], may = () => true): Promise<CiRun[]> {
    const repository = await this.repository(project);
    const wanted = new Set(commits);
    // The latest hundred of the whole repository in one request, however many branches there are.
    const { workflow_runs: latest } = await this.read<{ workflow_runs: RunData[] }>(`repos/${repository}/actions/runs?per_page=100&exclude_pull_requests=true`);
    const runs = latest.filter((r) => wanted.has(r.head_sha));
    const now = this.clock();
    const [seen, asked] = [this.seen.get(project) ?? new Map<string, string>(), this.asked.get(project) ?? new Map<string, number>()];
    this.seen.set(project, seen);
    this.asked.set(project, asked);
    const missing = commits.filter((c) => !runs.some((r) => r.head_sha === c) && now - (asked.get(c) ?? -Infinity) > BY_NAME_MS).slice(0, BY_NAME);
    for (const commit of missing) {
      if (!may()) break;
      runs.push(...(await this.read<{ workflow_runs: RunData[] }>(`repos/${repository}/actions/runs?head_sha=${commit}&per_page=20`)).workflow_runs);
      asked.set(commit, now);
    }
    const out: CiRun[] = [];
    const read = new Map<string, string>();
    for (const run of runs) {
      const version = `${run.run_attempt} ${run.status} ${run.conclusion} ${run.updated_at}`;
      if (seen.get(String(run.id)) === version) continue;
      if (!may()) break; // what was read until now is given, and the rest is read another time
      const jobs = await this.jobs(`repos/${repository}/actions/runs/${run.id}/jobs?filter=all`);
      const workflow = run.name ?? "Workflow";
      const about = { run: String(run.id), commit: run.head_sha };
      for (const job of jobs)
        out.push({
          ...about,
          attempt: job.run_attempt,
          name: `${workflow} / ${job.name}`,
          job: String(job.id),
          state: stateOf(job.status, job.conclusion),
          conclusion: job.conclusion,
          step: job.steps?.find((s) => s.conclusion !== null && FAILED.has(s.conclusion))?.name ?? null,
          url: job.html_url ?? run.html_url,
          startedAt: time(job.started_at),
          endedAt: time(job.completed_at),
        });
      // A workflow GitHub couldn't start has no job to show for it.
      if (!jobs.length && run.status === "completed")
        out.push({
          ...about,
          ...{ attempt: run.run_attempt, name: workflow, job: null, state: stateOf(run.status, run.conclusion), conclusion: run.conclusion, step: null },
          ...{ url: run.html_url, startedAt: time(run.run_started_at), endedAt: time(run.updated_at) },
        });
      read.set(String(run.id), version);
    }
    // Only now: after an error in between nobody was given what was read before it, and it is read again.
    for (const [id, version] of read) seen.set(id, version);
    return out;
  }

  private async jobs(path: string): Promise<JobData[]> {
    const all: JobData[] = [];
    for (let page = 1; ; page++) {
      const { jobs } = await this.read<{ jobs: JobData[] }>(`${path}&per_page=${PAGE}&page=${page}`);
      all.push(...jobs);
      if (jobs.length < PAGE) return all;
    }
  }

  async log(project: string, run: CiRun): Promise<Log> {
    if (!run.job) return { named: [], machine: null, repeats: false };
    // Not `gh api .../logs`: that refuses a log with terminal codes in it, and most have some.
    return readLog(await this.gh(["run", "view", "--repo", await this.repository(project), "--job", run.job, "--log-failed"]));
  }

  async again(project: string, run: Pick<CiRun, "run">): Promise<void> {
    await this.gh(["api", "-X", "POST", `repos/${await this.repository(project)}/actions/runs/${run.run}/rerun-failed-jobs`]);
  }

  async pulls(project: string): Promise<Array<{ number: number; ref: string }>> {
    const repository = await this.repository(project);
    const open = await this.read<PullData[]>(`repos/${repository}/pulls?state=open&per_page=100`);
    // A fork's branch may have the name of one here.
    return open.filter((p) => p.head.repo?.full_name.toLowerCase() === repository.toLowerCase()).map((p) => ({ number: p.number, ref: p.head.ref }));
  }

  /** Forgets what it gave a project, so its next pass reads every run again: what it told wasn't kept. */
  forget(project: string): void {
    this.seen.delete(project);
  }
}
