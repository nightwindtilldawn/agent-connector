// A GitHub that isn't there: runs, jobs, logs and pull requests in memory, answered as `gh` answers them. It has the
// shape of the real answers (runs with attempts, jobs of every attempt, steps, the log of a failed job as
// `gh run view --log-failed` prints it), and it can fail as the real one does. Nothing here reaches the network.
import { type Gh, GithubActions } from "../src/development/ci-github.ts";

export interface Job {
  name: string;
  conclusion?: string | null;
  step?: string;
  log?: string;
  /** Seconds after its run began. */
  from?: number;
  to?: number;
}
interface Run {
  id: number;
  commit: string;
  branch: string;
  /** Set: the repository its branch is in, where that is a fork and not this one. */
  fork?: string;
  attempts: Job[][];
  at: number;
  version: number;
  /** Set: what GitHub says of the run itself while it goes on, whatever its jobs listed so far say. */
  going?: string;
}

export const REPOSITORY = "example/project";
/** The id of a run's job, by its attempt and its place there, both from 0. */
export const jobId = (run: { id: number }, attempt: number, place: number) => run.id * 1e6 + attempt * 1000 + place;

export class FakeGithub {
  readonly calls: string[] = [];
  readonly runs: Run[] = [];
  pulls: Array<{ number: number; ref: string; repository?: string }> = [];
  /** Set: every request fails with this. */
  down: string | null = null;
  /** What it says to one request alone, or null to answer it. */
  refuses: ((request: string) => string | null) | null = null;
  /** Told of each moment of a pass: when it looks up which repository to ask, and each request as it leaves. */
  at: ((moment: string) => void) | null = null;
  /** Jobs whose log is gone. */
  readonly lost = new Set<string>();
  /** What a run that is asked for again gives. Unset: the same as before. */
  onAgain: ((run: Run) => Job[]) | null = null;
  private readonly clock: () => number;
  private next = 100;

  constructor(clock: () => number = Date.now) {
    this.clock = clock;
  }

  /** A run of a commit. A job with no conclusion hasn't ended. */
  run(commit: string, jobs: Job[], branch = "any"): Run {
    const run = { id: this.next++, commit, branch, attempts: [jobs], at: this.clock(), version: 0 };
    this.runs.push(run);
    return run;
  }
  /** The jobs of its last attempt are now these. */
  now(run: Run, jobs: Job[]) {
    run.attempts[run.attempts.length - 1] = jobs;
    run.version++;
  }
  /** The run goes on, or with null it is over, with the jobs it has. */
  goes(run: Run, going: string | null) {
    if (going === null) delete run.going;
    else run.going = going;
    run.version++;
  }
  again(run: Run, jobs: Job[]) {
    run.attempts.push(jobs);
    run.version++;
  }

  readonly gh: Gh = async (args) => {
    this.calls.push(args.join(" "));
    this.at?.(args.join(" "));
    if (this.down) throw new Error(this.down);
    const refused = this.refuses?.(args.join(" "));
    if (refused) throw new Error(refused);
    if (args[0] === "run") return this.log(args[args.indexOf("--job") + 1]!);
    const path = args.at(-1)!;
    const [, rerun] = /actions\/runs\/(\d+)\/rerun-failed-jobs$/.exec(path) ?? [];
    if (rerun) {
      const run = this.runs.find((r) => r.id === Number(rerun))!;
      this.again(run, this.onAgain?.(run) ?? run.attempts.at(-1)!);
      return "";
    }
    const [, jobsOf] = /actions\/runs\/(\d+)\/jobs/.exec(path) ?? [];
    if (jobsOf) {
      const [size, page] = [/per_page=(\d+)/, /[?&]page=(\d+)/].map((p) => Number(p.exec(path)![1])) as [number, number];
      const all = this.jobs(this.runs.find((r) => r.id === Number(jobsOf))!);
      return JSON.stringify({ total_count: all.length, jobs: all.slice((page - 1) * size, page * size) });
    }
    if (path.includes("/pulls?"))
      return JSON.stringify(this.pulls.map((p) => ({ number: p.number, head: { ref: p.ref, repo: { full_name: p.repository ?? REPOSITORY } } })));
    const [, commit] = /head_sha=(\w+)/.exec(path) ?? [];
    const runs = this.runs.filter((r) => !commit || r.commit === commit).toReversed();
    return JSON.stringify({ workflow_runs: runs.slice(0, 100).map((r) => this.shape(r)) });
  };

  source(remote: string | null = `https://github.com/${REPOSITORY}.git`): GithubActions {
    const look = async () => {
      this.at?.("which repository");
      return remote;
    };
    return new GithubActions(look, this.gh, this.clock);
  }

  private shape(r: Run) {
    const jobs = r.attempts.at(-1)!;
    const open = r.going !== undefined || jobs.some((j) => !j.conclusion);
    return {
      ...{
        id: r.id,
        name: "CI",
        head_sha: r.commit,
        head_branch: r.branch,
        head_repository: { full_name: r.fork ?? REPOSITORY },
        run_attempt: r.attempts.length,
        html_url: `https://github.com/${REPOSITORY}/actions/runs/${r.id}`,
      },
      status: open ? (r.going ?? "in_progress") : "completed",
      conclusion: open ? null : jobs.some((j) => j.conclusion === "failure") ? "failure" : "success",
      updated_at: `${new Date(r.at).toISOString()}${r.version}`,
      run_started_at: new Date(r.at).toISOString(),
    };
  }
  private jobs(r: Run) {
    return r.attempts.flatMap((jobs, n) =>
      jobs.map((j, i) => ({
        ...{
          id: jobId(r, n, i),
          name: j.name,
          run_attempt: n + 1,
          status: j.conclusion ? "completed" : "in_progress",
          conclusion: j.conclusion ?? null,
        },
        started_at: new Date(r.at + n * 600_000 + (j.from ?? 0) * 1000).toISOString(),
        completed_at: j.conclusion ? new Date(r.at + n * 600_000 + (j.to ?? 60) * 1000).toISOString() : null,
        html_url: `https://github.com/${REPOSITORY}/actions/runs/${r.id}/job/${jobId(r, n, i)}`,
        steps: [
          { name: "Set up job", conclusion: j.step === "Set up job" ? j.conclusion : "success" },
          { name: j.step ?? "Tests", conclusion: j.conclusion ?? null },
        ],
      })),
    );
  }
  private log(id: string): string {
    const [run, attempt, i] = [Math.floor(Number(id) / 1e6), Math.floor((Number(id) % 1e6) / 1000), Number(id) % 1000];
    if (this.lost.has(id)) throw new Error("HTTP 410: Gone");
    const job = this.runs.find((r) => r.id === run)!.attempts[attempt]![i]!;
    const lines = [...(job.log ?? "").split("\n"), "##[error]Process completed with exit code 1."];
    return lines.map((l) => `${job.name}\tUNKNOWN STEP\t2026-12-27T06:36:36.7586836Z ${l}`).join("\n");
  }
}

/** A job that only gathers the others: it begins when they have ended, and its command is given what they said. */
export const gathers = (name = "check"): Job => ({
  ...{ name, conclusion: "failure", from: 90, to: 95 },
  log: '##[group]Run test "failure success" = "success success"\n\u001b[36;1mtest "failure success" = "success success"\u001b[0m\n##[endgroup]',
});
export const passes = (name = "tests"): Job => ({ name, conclusion: "success" });
/** A job that fails naming these tests, as node's own reporter does, colours included. */
export const fails = (name: string, ...tests: string[]): Job => ({
  name,
  conclusion: "failure",
  log: tests.map((t) => `\u001b[31m✖ ${t} (12.5ms)\u001b[39m`).join("\n"),
});
