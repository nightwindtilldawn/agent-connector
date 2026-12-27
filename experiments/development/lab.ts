// What the development coordination experiments share: a seeded source of chance, a synthetic repository of any size,
// measurements, and a report. Everything is made in the temporary folder and removed at the end. No experiment reads or
// writes the owner's data, calls a provider or reaches the network.
import { execFile, spawn } from "node:child_process";
import { channel } from "node:diagnostics_channel";
import { mkdirSync, writeFileSync } from "node:fs";
import { availableParallelism, cpus, release } from "node:os";
import { dirname, join } from "node:path";
import { monitorEventLoopDelay } from "node:perf_hooks";
import { ending } from "../../test/development-repo.ts";

/** Runs an experiment with a scope that ends last-begun first, also when it fails. */
export async function lab<T>(run: (scope: { after(fn: () => void): void }) => Promise<T>): Promise<T> {
  const ends: Array<() => void> = [];
  const scope = ending({ after: (fn) => void ends.push(fn) });
  try {
    return await run(scope);
  } finally {
    for (const end of ends) end();
  }
}

/** Chance that is the same at every run with the same seed (mulberry32). */
export function chance(seed: number) {
  let a = seed >>> 0;
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const whole = (below: number) => Math.floor(next() * below);
  return { next, whole, pick: <T>(from: readonly T[]) => from[whole(from.length)]! };
}
export type Chance = ReturnType<typeof chance>;

/** One commit for `git fast-import`: a branch, the commit it is made on (null: none) and what it changes. */
export interface Planned {
  ref: string;
  from: string | null;
  files: Record<string, string | null>;
  /** Seconds since 1970. */
  at: number;
}
/** Writes many commits at once. A thousand files take well under a second, where a commit each would take minutes. */
export function importCommits(repo: string, commits: readonly Planned[]): Promise<void> {
  return new Promise((done, fail) => {
    const child = spawn("git", ["fast-import", "--quiet", "--force"], { cwd: repo, stdio: ["pipe", "ignore", "pipe"], windowsHide: true });
    let said = "";
    child.stderr.on("data", (d) => (said += d));
    child.on("error", fail);
    child.on("close", (code) => (code === 0 ? done() : fail(new Error(said))));
    const data = (text: string) => `data ${Buffer.byteLength(text)}\n${text}\n`;
    for (const { ref, from, files, at } of commits) {
      const who = `Test <test@example.invalid> ${at} +0000`;
      child.stdin.write(`commit refs/heads/${ref}\nauthor ${who}\ncommitter ${who}\n${data(`Work on ${ref}`)}`);
      // One that goes on from the branch's own last commit in this stream says nothing: it is what follows by itself.
      if (from && from !== `refs/heads/${ref}`) child.stdin.write(`from ${from}\n`);
      for (const [path, text] of Object.entries(files)) child.stdin.write(text === null ? `D ${path}\n` : `M 100644 inline ${path}\n${data(text)}`);
      child.stdin.write("\n");
    }
    child.stdin.end();
  });
}

export function run(command: string, args: readonly string[], cwd: string): Promise<{ code: number; out: string }> {
  return new Promise((done) =>
    execFile(command, args, { cwd, encoding: "utf8", windowsHide: true, maxBuffer: 1 << 28 }, (error, out) => done({ code: error ? Number(error.code ?? 1) : 0, out })),
  );
}

/** What some work costs: its time, the programs it started, this process's own processor time and its longest pause. */
export async function measured<T>(work: () => Promise<T>) {
  let started = 0;
  const count = () => started++;
  channel("child_process").subscribe(count);
  const loop = monitorEventLoopDelay({ resolution: 1 });
  loop.enable();
  const [cpu, began] = [process.cpuUsage(), performance.now()];
  try {
    const value = await work();
    const ms = performance.now() - began;
    const used = process.cpuUsage(cpu);
    return { value, ms: round(ms), programs: started, cpuMs: round((used.user + used.system) / 1000), longestPauseMs: round(loop.max / 1e6) };
  } finally {
    loop.disable();
    channel("child_process").unsubscribe(count);
  }
}

export const round = (n: number, digits = 1) => Math.round(n * 10 ** digits) / 10 ** digits;
export function spread(values: readonly number[]) {
  const sorted = [...values].sort((a, b) => a - b);
  const at = (q: number) => round(sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))] ?? 0);
  return { n: sorted.length, median: at(0.5), p95: at(0.95), max: at(1) };
}

/** How well a detector's yes and no agree with the truth. */
export function agreement(truth: ReadonlySet<string>, said: ReadonlySet<string>, all: number) {
  const right = [...said].filter((x) => truth.has(x)).length;
  return {
    all,
    truth: truth.size,
    said: said.size,
    falsePositives: said.size - right,
    missed: truth.size - right,
    precision: said.size ? round(right / said.size, 3) : 1,
    recall: truth.size ? round(right / truth.size, 3) : 1,
  };
}

export interface Verdict {
  what: string;
  held: boolean;
  measured: unknown;
}
/** Writes the results beside the experiment and says which expectations held. One that didn't fails the run. */
export function report(name: string, results: Record<string, unknown>, verdicts: readonly Verdict[]) {
  const machine = { node: process.version, windows: release(), processor: cpus()[0]?.model.trim(), threads: availableParallelism() };
  const file = join(import.meta.dirname, "results", `${name}.json`);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, `${JSON.stringify({ experiment: name, machine, verdicts, results }, null, 2)}\n`);
  for (const v of verdicts) console.log(`${v.held ? "held  " : "FAILED"} ${v.what}: ${JSON.stringify(v.measured)}`);
  if (verdicts.some((v) => !v.held)) process.exitCode = 1;
}
