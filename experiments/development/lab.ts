// What the development coordination experiments share: a seeded source of chance, a synthetic repository of any size,
// measurements, and a report. Everything is made in the temporary folder and removed at the end. No experiment reads or
// writes the owner's data, calls a provider or reaches the network.
import { execFile, spawn } from "node:child_process";
import { channel } from "node:diagnostics_channel";
import { mkdirSync, writeFileSync } from "node:fs";
import { availableParallelism, cpus, homedir, release } from "node:os";
import { dirname, join } from "node:path";
import { monitorEventLoopDelay } from "node:perf_hooks";
import { ending } from "../../test/development-repo.ts";

/** Runs an experiment with a scope that ends last-begun first, also when it fails. */
export async function lab<T>(run: (scope: { after(fn: () => void): void }) => Promise<T>): Promise<T> {
  const ends: Array<() => void> = [];
  const scope = ending({ after: (fn) => void ends.push(fn) });
  try {
    return await run(scope);
  } catch (error) {
    console.error(error); // said first: other parts of it may still hold what is removed now, and that fails too
    throw error;
  } finally {
    for (const end of ends)
      try {
        end();
      } catch (error) {
        // A folder that Windows still holds doesn't change what was measured. It is named, so it can be removed.
        console.error(`Left behind: ${(error as Error).message}`);
      }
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

const text = (path: string, count = 40) => Array.from({ length: count }, (_, i) => `${path} line ${i + 1}\n`);

/**
 * A project of `files` files and branches that change it as agents do: mostly edits in a few files, some additions,
 * deletions, renamed files and folders, files that take a folder's place, and branches built on other branches.
 * `still`: the target doesn't move meanwhile.
 */
export function history(c: Chance, files: number, branches: number, hot: number, still = false) {
  const folders = Math.max(4, Math.round(files / 25));
  const names = Array.from({ length: files }, (_, i) => `src/area${i % folders}/file${i}.ts`);
  const base = new Map(names.map((n) => [n, text(n)]));
  const now = Math.floor(Date.now() / 1000);
  const commits: Planned[] = [{ ref: "main", from: null, files: Object.fromEntries([...base].map(([n, t]) => [n, t.join("")])), at: now - 90_000 }];
  const states = new Map([["main", base]]);
  for (let b = 0; b < branches; b++) {
    // The target moves on while branches are made, so they start from different commits of it.
    if (b % 4 === 3 && !still) {
      const main = new Map(states.get("main")!);
      const files: Record<string, string | null> = {};
      for (let n = 0; n < 3; n++) {
        const [which, at] = [c.whole(hot), c.whole(40)];
        const name = names[which]!;
        main.set(name, main.get(name)!.map((l, i) => (i === at ? `main changed line ${i + 1} before b${b}\n` : l)));
        // Now and then it renames one: a branch from before still knows it by its old name, and one from after doesn't.
        const to = name.replace(/(\.main\d+)?\.ts$/, `.main${b}.ts`);
        if (c.next() < 0.25 && to !== name) {
          main.set(to, main.get(name)!);
          main.delete(name);
          files[name] = null;
          names[which] = to;
        }
        files[names[which]!] = main.get(names[which]!)!.join("");
      }
      states.set("main", main);
      commits.push({ ref: "main", from: "refs/heads/main", files, at: now - 80_000 + b });
    }
    const ref = `b${b}`;
    const from = b > 2 && c.next() < 0.15 ? `b${c.whole(b)}` : "main";
    const state = new Map(states.get(from)!);
    const changed: Record<string, string | null> = {};
    const put = (name: string, lines: string[] | null) => {
      if (lines) state.set(name, lines);
      else state.delete(name);
      changed[name] = lines && lines.join("");
    };
    // Some files are touched by many branches, as a changelog, a schema or an index is.
    const file = () => (c.next() < 0.5 ? names[c.whole(hot)]! : c.pick(names));
    for (let n = 1 + c.whole(5); n > 0; n--) {
      const [name, how] = [file(), c.next()];
      const lines = state.get(name);
      if (how < 0.72 && lines) {
        const at = c.whole(lines.length);
        // A few make the very same change, which merges.
        put(name, lines.map((l, i) => (i === at ? (c.next() < 0.1 ? `the same change ${at}\n` : `${ref} changed line ${i + 1}\n`) : l)));
      } else if (how < 0.82) put(`${name.slice(0, name.lastIndexOf("/"))}/new-${c.whole(6)}.ts`, text(`${ref} new`, 5));
      else if (how < 0.88 && lines) put(name, null);
      else if (how < 0.93 && lines) {
        put(name, null);
        put(name.replace(".ts", "-renamed.ts"), lines);
      } else if (how < 0.97) {
        const folder = name.slice(0, name.lastIndexOf("/") + 1);
        const to = `src/moved${c.whole(3)}/`;
        for (const [n, l] of [...state])
          if (n.startsWith(folder)) {
            put(n, null);
            put(n.replace(folder, to), l);
          }
      } else if (![...state.keys()].some((n) => n.startsWith(`docs/place${c.whole(3)}`))) put(c.next() < 0.5 ? "docs/place" : "docs/place/inside.md", text(ref, 3));
    }
    states.set(ref, state);
    commits.push({ ref, from: `refs/heads/${from}`, files: changed, at: now - 80_000 + b });
  }
  return commits;
}

/** A command and all it says. `code` is null when it never began. */
export function run(command: string, args: readonly string[], cwd: string): Promise<{ code: number | null; out: string; err: string }> {
  return new Promise((done) =>
    execFile(command, args, { cwd, encoding: "utf8", windowsHide: true, maxBuffer: 1 << 28 }, (error, out, err) =>
      done({ code: !error ? 0 : typeof error.code === "number" ? error.code : null, out, err: err || (error?.message ?? "") }),
    ),
  );
}

const WHO = ["-c", "user.name=T", "-c", "user.email=t@example.invalid"];
/** A real `git merge` in a checkout: whether it went in. A command that fails for another reason than a conflict ends the experiment. */
export async function merges(at: string, ref: string): Promise<boolean> {
  const said = await run("git", [...WHO, "merge", "-q", "--no-edit", ref], at);
  if (said.code === 0) return true;
  if (said.code !== 1 || !(await run("git", ["ls-files", "--unmerged"], at)).out) throw new Error(`git merge ${ref} failed without a conflict: ${said.err}`);
  const undone = await run("git", ["reset", "-q", "--hard"], at);
  const cleaned = await run("git", ["clean", "-fdq"], at);
  if (undone.code !== 0 || cleaned.code !== 0) throw new Error(undone.err + cleaned.err);
  return false;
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
  /** Says that there was something to judge. Where it doesn't hold, the others say nothing, however well they hold. */
  covers?: true;
}
/** The claim that each of these came up at least once. */
export function reached<T>(all: readonly T[], what: Record<string, (o: T) => boolean>): Verdict {
  const measured = Object.fromEntries(Object.entries(what).map(([name, is]) => [name, all.filter(is).length]));
  return { what: "each of these came up, so there was something to judge", held: Object.values(measured).every((n) => n > 0), measured, covers: true };
}
/** Writes the results beside the experiment and says which expectations held. One that didn't fails the run: with 1, or with 2 where nothing is wrong and too little came up. */
export function report(name: string, results: Record<string, unknown>, verdicts: readonly Verdict[]) {
  const machine = { node: process.version, windows: release(), processor: cpus()[0]?.model.trim(), threads: availableParallelism() };
  const file = join(import.meta.dirname, "results", `${name}.json`);
  mkdirSync(dirname(file), { recursive: true });
  // What a command said can name this computer's folders. Whose they are is nobody's business.
  const parts = homedir().split(/[\\/]+/);
  const home = new RegExp(parts.map((p) => p.replace(/[^\w]/g, "\\$&")).join("[\\\\/]+"), "gi");
  writeFileSync(file, `${JSON.stringify({ experiment: name, machine, verdicts, results }, null, 2).replace(home, "~")}\n`);
  for (const v of verdicts) console.log(`${v.held ? "held  " : v.covers ? "INCONCLUSIVE" : "FAILED"} ${v.what}: ${JSON.stringify(v.measured)}`);
  if (verdicts.some((v) => !v.held && !v.covers)) process.exitCode = 1;
  else if (verdicts.some((v) => !v.held)) process.exitCode ||= 2;
}
