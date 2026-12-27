// CI monitoring against a simulated GitHub whose truth is known (docs/development-coordination.md).
//
//   node experiments/development/ci.ts            every part but `real`
//   node experiments/development/ci.ts whose      one part: whose, loops, load, crash or real
//
// `real` reads this repository's own past failures through the owner's `gh`: it reads only, and keeps counts and run
// numbers. Everywhere else GitHub is test/development-github.ts, in memory. What a failure is due to is decided by the
// simulation before the monitor sees anything, and compared at the end. Two baselines are measured with it: telling
// every failed run, and telling whatever fails where the target passes.
import { execFileSync, fork } from "node:child_process";
import { appendFileSync, copyFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { openDb } from "../../src/db.ts";
import { type Gh, GithubActions, gh, repositoryOf } from "../../src/development/ci-github.ts";
import { follows, readLog } from "../../src/development/ci-rules.ts";
import { sideBySide } from "../../src/development/git.ts";
import { FakeGithub, fails, type Job, passes, REPOSITORY } from "../../test/development-github.ts";
import { Repo } from "../../test/development-repo.ts";
import { development, engineOn } from "../../test/development-world.ts";
import { freshLedger } from "../../test/ledger.ts";
import { tempDir } from "../../test/temp-dir.ts";
import { type Chance, chance, history, importCommits, lab, measured, report, round, run, spread, type Verdict } from "./lab.ts";

const MACHINE = "The runner has received a shutdown signal. This can happen when the runner service is stopped.";
/** Branches with a fault, among as many without, in `crash`. */
const FAULTS = 4;
const JOBS = ["lint", "unit", "integration", "windows"];
type Cause = "regression" | "pre-existing" | "flaky" | "infrastructure";
/** One attempt of a job as the simulation decided it: what it failed of, nothing where it passed, and whether its log names it. */
interface Attempt {
  causes: Cause[];
  named: boolean;
}

const parts: Record<string, () => Promise<{ results: unknown; verdicts: Verdict[] }>> = {
  /** Sixty branches, each with its own faults, on a target with a broken test, flaky tests and machines that die. */
  whose: () =>
    lab(async (scope) => {
      const matrix: Record<string, Record<string, number>> = {};
      const missing: string[] = [];
      const twice: string[] = [];
      /** What the attempts really were of those that are told for nothing. */
      const attempts: Record<string, number> = {};
      const contrary: string[] = [];
      const told = { monitor: { right: 0, wrong: 0 }, everyFailure: { right: 0, wrong: 0 }, targetPasses: { right: 0, wrong: 0 } };
      let [regressions, excused] = [0, 0];
      // What each notice called it as the worker read it. A later look may know better, and then says so in the ledger.
      const asTold: Record<string, number> = {};
      const later: Record<string, number> = {};
      const passesUntilTold: number[] = [];
      const turn = async (seed: number) => {
        const c = chance(seed);
        const refs = Array.from({ length: 60 }, (_, i) => `b${i}`);
        let clock = Date.now;
        const github = new FakeGithub(() => clock());
        const w = development(scope, { settings: { github: true, reruns: 1 }, sources: [github.source()] });
        clock = w.clock;
        await importCommits(w.repo.path, history(c, 80, refs.length, 5, true));
        // The truth. A regression fails every time, a flaky test sometimes, and a machine dies whatever it runs.
        const broken = new Map(refs.map((ref) => [ref, c.next() < 0.3 ? c.pick(JOBS) : null]));
        const attempt = (ref: string | null, c: Chance): Array<Job & { causes: Cause[] }> =>
          JOBS.map((name) => {
            const causes: Cause[] = [];
            const tests: string[] = [];
            if (ref && broken.get(ref) === name) causes.push("regression") && tests.push(`${name} breaks by ${ref}`);
            if (name === "windows") causes.push("pre-existing") && tests.push("always broken here");
            if (name === "integration" && c.next() < 0.25) causes.push("flaky") && tests.push(c.pick(["waits for a file", "closes a socket"]));
            if (c.next() < 0.06) return { name, conclusion: "failure", log: MACHINE, causes: ["infrastructure"] };
            if (!causes.length) return { ...passes(name), causes };
            // One log in twenty names nothing.
            return { ...(c.next() < 0.05 ? { name, conclusion: "failure", log: "exited" } : fails(name, ...tests)), causes };
          });
        // The target's own results, where the machines held.
        github.run(w.repo.head("main"), JOBS.map((name) => (name === "windows" ? fails(name, "always broken here") : passes(name))));
        const tries = new Map<string, Attempt[]>();
        const tried = (key: string, job: Job & { causes: Cause[] }) => tries.set(key, [...(tries.get(key) ?? []), { causes: job.causes, named: job.log !== "exited" }]);
        for (const ref of refs) {
          await w.branches.register(w.caller(`claude:${ref}`), { branch: ref });
          const jobs = attempt(ref, c);
          github.run(w.repo.head(ref), jobs, ref);
          for (const j of jobs) if (j.causes.length) tried(`${ref} ${j.name}`, j);
        }
        // Run again, a failed job is tried anew: what fails now has what it fails of now. Its chances are the branch's own,
        // so they don't depend on which request came first.
        github.onAgain = (r) =>
          attempt(r.branch, chance(seed * 1000 + refs.indexOf(r.branch!) * 10 + r.attempts.length)).map((job, i) => {
            const before = r.attempts.at(-1)![i]!;
            if (before.conclusion !== "failure") return before;
            tried(`${r.branch} ${job.name}`, job);
            return job;
          });
        const notices = () => Number(w.db.prepare("SELECT count(*) n FROM development_notices WHERE kind = 'ci-failed'").get()!.n);
        const notes: Array<{ who: string; check: string; class: string }> = [];
        for (let i = 1, before = 0; i <= 8; i++) {
          w.later(60_000);
          await w.look();
          const now = notices();
          for (const ref of refs)
            for (const n of w.told(`claude:${ref}`))
              if (n.kind === "ci-failed") notes.push({ who: `claude:${ref}`, check: String(n.facts.check), class: String(n.facts.class) });
          for (; before < now; before++) passesUntilTold.push(i);
        }
        const by = new Map(w.branches.rows(w.repo.path).map((r) => [r.id, r.ref]));
        const failures = w.db.prepare("SELECT branch, name, class, state FROM development_failures").all() as Array<{ branch: string; name: string; class: string; state: string }>;
        const truths = new Map<string, Cause>();
        for (const [key, all] of tries) {
          const [ref, job] = key.split(" ") as [string, string];
          const f = failures.find((x) => by.get(x.branch) === ref && x.name === `CI / ${job}`);
          // What its attempts failed of. A machine is the truth only where nothing else was: it hides what it interrupts.
          const of = new Set(all.flatMap((x) => x.causes));
          const truth = (["regression", "pre-existing", "flaky", "infrastructure"] as const).find((x) => of.has(x))!;
          matrix[truth] ??= {};
          matrix[truth]![f?.class ?? "nothing"] = (matrix[truth]![f?.class ?? "nothing"] ?? 0) + 1;
          if (truth === "regression") regressions++;
          if (truth === "regression" && f?.state === "excused") excused++;
          truths.set(key, truth);
          const count = (who: { right: number; wrong: number }) => (truth === "regression" ? who.right++ : who.wrong++);
          count(told.everyFailure);
          if (job !== "windows") count(told.targetPasses);
        }
        const reached = new Set<string>();
        for (const ref of refs)
          for (const n of notes.filter((n) => n.who === `claude:${ref}`)) {
            const job = n.check.slice(5);
            const key = `${ref} ${job}`;
            if (broken.get(ref) === job) {
              if (reached.has(key)) twice.push(`${seed} ${key}`);
              reached.add(key);
              continue;
            }
            told.monitor.wrong++;
            const what = `${truths.get(key)}, told as ${n.class}`;
            asTold[what] = (asTold[what] ?? 0) + 1;
            // By the attempts themselves, and not by what they have in common.
            const all = tries.get(key)!;
            const were = `${all.map((x) => (x.causes.length ? `${x.causes.join(" and ")}${x.named ? "" : ", unnamed"}` : "passed")).join(", then ")}; told as ${n.class}`;
            attempts[were] = (attempts[were] ?? 0) + 1;
            const failedTwice = all.length === 2 && all.every((x) => x.causes.length > 0);
            const why = n.class === "regression" ? all.some((x) => x.causes.includes("flaky")) : n.class === "unknown" && all.some((x) => !x.named);
            if (!failedTwice || !why) contrary.push(`${seed} ${key}: ${were}`);
            const now = failures.find((x) => by.get(x.branch) === ref && x.name === n.check)!.class;
            if (now !== n.class) later[`${what}, later ${now}`] = (later[`${what}, later ${now}`] ?? 0) + 1;
          }
        told.monitor.right += reached.size;
        for (const [ref, job] of broken) if (job && !reached.has(`${ref} ${job}`)) missing.push(`${seed} ${ref} ${job}`);
      };
      await Promise.all([21, 22, 23].map(turn));
      return {
        results: { truthThenClass: matrix, workersTold: told, regressions, toldForNothing: asTold, attemptsOfThose: attempts, corrected: later, passesUntilTold: spread(passesUntilTold) },
        verdicts: [
          { what: "no real regression is excused", held: excused === 0 && regressions > 30, measured: { regressions, excused } },
          {
            what: "every real regression reaches its worker, each of them by its own branch and check, and once",
            held: !missing.length && !twice.length && told.monitor.right === regressions,
            measured: { told: `${told.monitor.right} of ${regressions}`, missing, twice, passes: spread(passesUntilTold) },
          },
          {
            what: "workers are troubled for nothing less often than with either baseline",
            held: told.monitor.wrong < told.targetPasses.wrong && told.targetPasses.wrong < told.everyFailure.wrong,
            measured: told,
          },
          {
            what: "what is told for nothing failed in both attempts: as new where a flaky test failed in at least one of them, as unknown where a log named nothing",
            held: !contrary.length,
            measured: { asTold, attempts, contrary, later },
          },
        ],
      };
    }),

  /** Workers that never manage, that break one thing by mending another, and that manage in the end. */
  loops: () =>
    lab(async (scope) => {
      const allowed = 3;
      let clock = Date.now;
      const github = new FakeGithub(() => clock());
      const w = development(scope, { settings: { github: true, corrections: allowed }, sources: [github.source()] });
      clock = w.clock;
      const kinds: Record<string, (n: number) => Job[]> = {
        never: (n) => [fails("a", `case ${n}`), passes("b")],
        "in turns": (n) => (n % 2 ? [fails("a", "a"), passes("b")] : [passes("a"), fails("b", "b")]),
        "the third time": (n) => [n < 3 ? fails("a", "a") : passes("a"), passes("b")],
      };
      github.run(w.repo.head("main"), [passes("a"), passes("b")]);
      const at = Object.keys(kinds).map((kind, i) => ({ kind, ref: `w${i}`, path: w.repo.branch(`w${i}`, { [`f${i}.txt`]: "0\n" }) }));
      for (const { ref } of at) await w.branches.register(w.caller(`claude:${ref}`), { branch: ref });
      const rounds = 24;
      const told: Record<string, Record<string, number>> = {};
      for (let n = 0; n < rounds; n++) {
        for (const { ref, path, kind } of at)
          github.run(n ? w.repo.commit({ [`${ref}.txt`]: `${n}\n` }, `Attempt ${n}`, path) : w.repo.head(ref), kinds[kind]!(n), ref);
        w.later(60_000);
        await w.look();
        for (const { ref, kind } of at)
          for (const x of w.told(`claude:${ref}`)) {
            told[kind] ??= {};
            told[kind]![x.kind] = (told[kind]![x.kind] ?? 0) + 1;
          }
      }
      const failed = (kind: string) => told[kind]?.["ci-failed"] ?? 0;
      return {
        results: { rounds, allowed, told },
        verdicts: [
          { what: "a worker who never manages is told as often as allowed, then once more", held: failed("never") === allowed && told.never!["ci-escalated"] === 1, measured: told.never },
          {
            what: "two failures in turns are bounded for each check (baseline: one word a round)",
            held: failed("in turns") === 2 * allowed && told["in turns"]!["ci-escalated"] === 2,
            measured: { ...told["in turns"], baseline: rounds },
          },
          { what: "one who manages is told of it, and nothing is escalated", held: told["the third time"]!["ci-verified"] === 1 && !told["the third time"]!["ci-escalated"], measured: told["the third time"] },
        ],
      };
    }),

  /** This repository's size: a hundred active branches, most of them with a run, and other people's runs besides. */
  load: () =>
    lab(async (scope) => {
      let clock = Date.now;
      const github = new FakeGithub(() => clock());
      const w = development(scope, { settings: { github: true }, sources: [github.source()] });
      clock = w.clock;
      const c = chance(5);
      await importCommits(w.repo.path, history(c, 1500, 100, 12, true));
      const jobs = (bad: boolean) => Array.from({ length: 10 }, (_, i) => (bad && i === 3 ? fails(`tests ${i}`, "a test") : passes(`tests ${i}`)));
      github.run(w.repo.head("main"), jobs(false));
      for (let i = 0; i < 100; i++) {
        if (i % 3 === 0) github.run(w.repo.git(["rev-parse", `b${i}`]), jobs(i % 6 === 0), `b${i}`);
        await w.branches.register(w.caller(`claude:s${i}`), { branch: `b${i}` });
      }
      await w.branches.observe(w.repo.path);
      const cost = async (what: () => Promise<void> = () => w.ci.pass(w.repo.path)) => {
        const before = github.calls.length;
        const { ms, cpuMs, longestPauseMs, programs } = await measured(what);
        return { ms, cpuMs, longestPauseMs, programs, requests: github.calls.length - before };
      };
      const first = await cost();
      const quiet: Array<Awaited<ReturnType<typeof cost>>> = [];
      for (let i = 0; i < 30; i++) {
        w.later(60_000);
        quiet.push(await cost());
      }
      github.run(w.repo.git(["rev-parse", "b1"]), jobs(true), "b1");
      w.later(60_000);
      const one = await cost();
      const perHour = round((quiet.reduce((n, q) => n + q.requests, 0) / quiet.length) * 60);
      return {
        results: {
          first,
          quiet: { ms: spread(quiet.map((q) => q.ms)), requests: spread(quiet.map((q) => q.requests)), longestPauseMs: spread(quiet.map((q) => q.longestPauseMs)) },
          one,
          perHour,
          baselinePerHour: 100 * 60,
        },
        verdicts: [
          { what: "an hour of passes stays far under GitHub's 5,000 requests (baseline: one request for each branch)", held: perHour < 1000, measured: { perHour, baseline: 6000 } },
          { what: "the engine never pauses long", held: Math.max(first.longestPauseMs, ...quiet.map((q) => q.longestPauseMs)) < 150, measured: { first: first.longestPauseMs } },
          { what: "one new run costs its own requests only", held: one.requests <= 12, measured: one.requests },
        ],
      };
    }),

  /** The engine killed at every single call to GitHub in turn, before or after it was answered, then started again. */
  crash: () =>
    lab(async (scope) => {
      const repo = new Repo(scope);
      await importCommits(repo.path, history(chance(9), 60, FAULTS * 2, 5, true));
      const data = tempDir(scope, "ac-lab-");
      const first = freshLedger(join(data, "ledger.db"));
      const add = first.prepare("INSERT INTO sessions (key, agent, session_id, cwd, updated_at) VALUES (?, 'claude', ?, ?, ?)");
      for (let i = 0; i < FAULTS * 2; i++) {
        const at = join(repo.root, `at-b${i}`);
        repo.git(["worktree", "add", "-q", at, `b${i}`]);
        add.run(`claude:s${i}`, `s${i}`, at, Date.now());
      }
      first.close();
      const engine = async (at: string, dies: string) => {
        const child = fork(import.meta.filename, ["child", repo.path, at, dies], { stdio: ["ignore", "ignore", "inherit", "ipc"] });
        return new Promise<number>((done) => child.once("exit", (code) => done(code ?? -1)));
      };
      const one = async (dies: string) => {
        const at = join(data, `at-${dies}`);
        mkdirSync(at);
        copyFileSync(join(data, "ledger.db"), join(at, "ledger.db"));
        const died = (await engine(at, dies)) !== 0;
        const db = openDb(join(at, "ledger.db"));
        const sound = db.prepare("PRAGMA integrity_check").get()!.integrity_check === "ok";
        db.close();
        await engine(at, "never");
        const last = openDb(join(at, "ledger.db"));
        const told = last.prepare("SELECT session, facts FROM development_notices WHERE kind = 'ci-failed'").all().map((r) => `${r.session} ${JSON.parse(String(r.facts)).commit}`);
        const failures = Number(last.prepare("SELECT count(*) n FROM development_failures").get()!.n);
        last.close();
        const asked = existsSync(join(at, "again.txt")) ? readFileSync(join(at, "again.txt"), "utf8").trim().split("\n") : [];
        return { dies, died, sound, failures, asked: asked.length, askedTwice: asked.length - new Set(asked).size, told: told.length, toldTwice: told.length - new Set(told).size };
      };
      // One that isn't killed says how many calls there are to die at.
      await one("never");
      const calls = Number(readFileSync(join(data, "at-never", "calls.txt"), "utf8"));
      const points = Array.from({ length: calls }, (_, i) => [`before-${i + 1}`, `after-${i + 1}`]).flat();
      const outcomes = await sideBySide(points, 8, one);
      const odd = outcomes.filter((o) => !o.sound || o.askedTwice || o.toldTwice || o.told !== FAULTS || o.failures !== FAULTS);
      return {
        results: { calls, points: points.length, lived: outcomes.filter((o) => !o.died).map((o) => o.dies), neverAsked: spread(outcomes.map((o) => FAULTS - o.asked)), odd },
        verdicts: [
          { what: "it was killed at every call", held: outcomes.every((o) => o.died) && calls > 15, measured: `${points.length} points around ${calls} calls` },
          { what: "the ledger is sound, no run is asked for twice, and everybody is told exactly once", held: !odd.length, measured: { faults: FAULTS, odd } },
        ],
      };
    }),

  /** This repository's own last failed runs, read only: what their logs name, by the same reader. */
  real: async () => {
    const root = join(import.meta.dirname, "../..");
    const repository = repositoryOf((await run("git", ["remote", "get-url", "origin"], root)).out.trim())!;
    type Failed = { workflow_runs: Array<{ id: number; run_attempt: number }> };
    const { workflow_runs: runs } = JSON.parse(await gh(["api", `repos/${repository}/actions/runs?status=failure&per_page=30`])) as Failed;
    const seen: Array<{ run: number; job: string; step: string | null; named: number; machine: boolean; follows: boolean }> = [];
    await Promise.all(
      runs.map(async ({ id }) => {
        type Jobs = { jobs: Array<{ id: number; name: string; conclusion: string; started_at: string; completed_at: string; steps: Array<{ name: string; conclusion: string }> }> };
        const failed = (JSON.parse(await gh(["api", `repos/${repository}/actions/runs/${id}/jobs?per_page=100`])) as Jobs).jobs.filter((j) => j.conclusion === "failure");
        for (const j of failed) {
          const log = await gh(["run", "view", "--repo", repository, "--job", String(j.id), "--log-failed"]).catch(() => null);
          if (log === null) continue;
          const { named, machine, repeats } = readLog(log);
          const others = failed.filter((o) => o !== j).map((o) => ({ endedAt: Date.parse(o.completed_at) }));
          const only = follows({ startedAt: Date.parse(j.started_at), repeats }, others);
          seen.push({ run: id, job: j.name, step: j.steps.find((s) => s.conclusion === "failure")?.name ?? null, named: named.length, machine: !!machine, follows: only });
        }
      }),
    );
    const own = seen.filter((s) => !s.follows);
    const named = own.filter((s) => s.named || s.machine);
    return {
      results: { runs: runs.length, jobs: seen.length, onlyFollow: seen.length - own.length, named: named.length, unnamed: own.filter((s) => !s.named && !s.machine) },
      verdicts: [{ what: "the logs of real failures say what failed, nine times in ten", held: own.length > 10 && named.length / own.length >= 0.9, measured: `${named.length} of ${own.length} jobs` }],
    };
  },
};

/** An engine that dies at one call to GitHub, or never. Its GitHub is the same for each one that follows. */
async function child(project: string, data: string, dies: string) {
  const db = openDb(join(data, "ledger.db"));
  const head = (ref: string) => execFileSync("git", ["rev-parse", ref], { cwd: project, encoding: "utf8", windowsHide: true }).trim();
  const github = new FakeGithub(() => 1_798_000_000_000);
  github.run(head("main"), [passes("a"), passes("b")]);
  for (let i = 0; i < FAULTS * 2; i++) github.run(head(`b${i}`), [i % 2 ? fails("a", `fault ${i}`) : passes("a"), passes("b")], `b${i}`);
  // What was asked of it before is in a file, as GitHub would still know it.
  const list = join(data, "again.txt");
  if (existsSync(list)) for (const id of readFileSync(list, "utf8").trim().split("\n")) github.runs.filter((r) => String(r.id) === id).forEach((r) => github.again(r, r.attempts.at(-1)!));
  github.onAgain = (r) => {
    appendFileSync(list, `${r.id}\n`);
    return r.attempts.at(-1)!;
  };
  let calls = 0;
  const call: Gh = async (args) => {
    const n = ++calls;
    if (dies === `before-${n}`) process.kill(process.pid, "SIGKILL");
    const answer = await github.gh(args);
    if (dies === `after-${n}`) process.kill(process.pid, "SIGKILL");
    return answer;
  };
  let now = Date.now();
  const w = engineOn(db, project, join(data, "development-data"), { sources: [new GithubActions(async () => `https://github.com/${REPOSITORY}.git`, call, () => now)], clock: () => now });
  if (!w.projects.on().length) w.projects.save(project, { mode: "coordinate", target: "main", github: true, reruns: 1 }, 0);
  // Longer than a run that was asked for again is waited for.
  for (let i = 0; i < 4; i++) {
    await w.look();
    now += 6 * 60_000;
  }
  appendFileSync(join(data, "calls.txt"), dies === "never" && !existsSync(join(data, "calls.txt")) ? String(calls) : "");
  db.close();
}

if (process.argv[2] === "child") await child(process.argv[3]!, process.argv[4]!, process.argv[5]!);
else {
  const only = process.argv[2];
  if (only && !parts[only]) throw new Error(`There is no part ${only}: ${Object.keys(parts).join(", ")}`);
  for (const name of only ? [only] : Object.keys(parts).filter((p) => p !== "real")) {
    const began = performance.now();
    const { results, verdicts } = await parts[name]!();
    console.log(`${name}: ${round((performance.now() - began) / 1000)} s`);
    report(`ci-${name}`, results as Record<string, unknown>, verdicts);
  }
}
