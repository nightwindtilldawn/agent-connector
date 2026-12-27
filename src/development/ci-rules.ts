// What a failed check means, from commits, attempts, steps and the target's own results (ADR 0010, decision 6). Pure:
// nothing here reads the ledger, the network or a clock, and no model is asked. Where the evidence doesn't decide, the
// answer is `unknown`.
import type { CiClass } from "./types.ts";

/** The most lines kept of what a failed run names, to compare it with another, and how long one may be. */
export const NAMED = 200;
const LINE = 240;

/** Steps that aren't the project's own: getting a machine, the code and the tools. */
const MACHINE_STEP =
  /^(Set up job|Set up runner|Initialize containers|Complete (job|runner)|Post |Run actions\/(checkout|setup-|cache|upload-artifact|download-artifact))/;
/** The machine's own last words, wherever they stand. */
const MACHINE_GONE =
  /The runner has received a shutdown signal|(hosted runner|self-hosted runner).{0,80}lost communication|No space left on device|There is not enough space on the disk|The job was not acquired by Runner/i;
/** The network's. They count only where the run names nothing of the project's: a test may well print one. */
const NETWORK =
  /\b(ECONNRESET|ETIMEDOUT|EAI_AGAIN|ENOTFOUND|ECONNREFUSED)\b|\b50[234] (Bad Gateway|Service Unavailable|Gateway Time-?out)|socket hang up|network timeout/i;

// biome-ignore lint/suspicious/noControlCharactersInRegex: terminal codes are what it takes out
const TERMINAL = /\u001b\[[0-9;?]*[ -/]*[@-~]|[\u0000-\u0008\u000b-\u001f\u007f]/g;
/** `job<tab>step<tab>time text`, as `gh run view --log` prints a line, or `time text`, as the service keeps it. */
const PREFIX = /^(?:[^\t]*\t[^\t]*\t)?\ufeff?(?:\d{4}-\d\d-\d\dT[\d:.]+Z ?)?/;
const DURATION = / \(\d+(\.\d+)?m?s\)$/;

/** What the log of a failed run says. */
export interface Log {
  named: string[];
  /** The machine's or the network's last words, where one of them ended it. */
  machine: string | null;
  /** Its own command was given that another job failed, as that of a job is which only gathers what the others said. */
  repeats: boolean;
}
/** All of it is the run's text: data. */
export function readLog(log: string): Log {
  const named = new Set<string>();
  let machine: string | null = null;
  let network: string | null = null;
  let [command, repeats] = [false, false];
  for (const raw of log.split("\n")) {
    const line = raw.replace(PREFIX, "").replace(TERMINAL, "").trim();
    if (!line) continue;
    if (line.startsWith("##[group]")) command = line.startsWith("##[group]Run ");
    if (line.startsWith("##[endgroup]")) command = false;
    if (command && /\bfailure\b/.test(line)) repeats = true;
    if (!machine && MACHINE_GONE.test(line)) machine = line.slice(0, LINE);
    if (!network && NETWORK.test(line)) network = line.slice(0, LINE);
    if (named.size >= NAMED) continue;
    const name =
      /^✖ (?!failing tests:)(.+)$/.exec(line)?.[1]?.replace(DURATION, "") ??
      /^not ok \d+ -? ?(.+)$/.exec(line)?.[1] ??
      /^(FAIL .+)$/.exec(line)?.[1] ??
      /^(\S+\(\d+,\d+\): error .+)$/.exec(line)?.[1] ??
      /^##\[error\](?!Process completed with exit code)(.+)$/.exec(line)?.[1];
    if (name) named.add(name.trim().slice(0, LINE));
  }
  return { named: [...named], machine: machine ?? (named.size ? null : network), repeats: repeats && !named.size };
}

/** What a run names that another one, which failed too, doesn't. Null: neither its name nor the other's says. */
export function beyond(named: readonly string[], known: readonly string[]): string[] | null {
  // A list that was cut may leave out the very one that is asked about.
  if (!named.length || !known.length || named.length >= NAMED || known.length >= NAMED) return null;
  return named.filter((name) => !known.includes(name));
}

/** One finished run of one check. */
export interface Outcome {
  name: string;
  commit: string;
  conclusion: string | null;
  step: string | null;
  /** What it names. Null: its log hasn't been read. */
  evidence: string[] | null;
  /** The machine's or the network's last words. */
  machine: string | null;
}
export interface Known {
  /** Another attempt of the very same run passed: the same code, once failing and once not. */
  passedAgain: boolean;
  /** How often this very commit has failed it. */
  failures: number;
  /** The target's last finished run of this check, where the branch left it or as the target is now. */
  target: (Outcome & { passed: boolean }) | null;
}

export function classify(run: Outcome, known: Known): { class: CiClass; why: string; evidence: string[] } {
  const evidence = run.evidence ?? [];
  const as = (c: CiClass, why: string, named = evidence) => ({ class: c, why, evidence: named });
  if (run.conclusion === "startup_failure") return as("infrastructure", "The run never began.");
  if (run.machine) return as("infrastructure", "The machine or the network ended it.");
  if (run.step && MACHINE_STEP.test(run.step)) return as("infrastructure", `It failed at "${run.step}", before anything of the project ran.`);
  if (known.passedAgain) return as("flaky", "Another attempt of the same run passed.");
  const { target } = known;
  if (target && !target.passed) {
    // The same step is no evidence of the same failure: only what both of them name is.
    const news = beyond(evidence, target.evidence ?? []);
    if (news && !news.length) return as("pre-existing", "The target fails the same.");
    if (news) return as("regression", "The target fails others, but not these.", news);
    return as("unknown", "The target fails it too, and what they have in common isn't clear.");
  }
  if (run.conclusion === "timed_out") return as("unknown", "It ran out of time, which a slow machine and an endless loop both do.");
  if (target?.passed)
    return as(
      "regression",
      known.failures > 1 ? `The target passes it, and this commit failed it ${known.failures} times.` : "The target passes it. This commit has failed it once.",
    );
  return as("unknown", "The target has no result of this check to compare with.");
}

/**
 * A check that failed only because others did: it was told of a failure, names nothing of its own, and began when every
 * other failed one of its run had ended. It passes when they do. One that was only queued behind them is its own.
 */
export function follows(run: { startedAt: number | null; repeats: boolean }, others: ReadonlyArray<{ endedAt: number | null }>): boolean {
  return others.length > 0 && run.repeats && run.startedAt !== null && others.every((o) => o.endedAt !== null && o.endedAt <= run.startedAt!);
}
