// `npm run team:scenarios`: runs exactly the tests that the register of the owner's 36 scenarios names
// (test/team/scenarios.ts), and writes what each scenario showed, as Markdown and as JSON. With numbers, only those:
// `npm run team:scenarios -- 9 26`. `--out <folder>` says where to write, `--lanes <n>` how many test files run at once.
//
// It reports what the test runner reported of each test and adds nothing. A test that isn't there, was skipped or
// didn't run leaves its scenario "not proven", as does anything the register calls missing. The exit code is 0 only when
// every scenario that was asked for passed.
import { REAL_ENV } from "./homes.ts";
import { execFileSync, spawn } from "node:child_process";
import { createWriteStream, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { finished } from "node:stream/promises";
import { pathToFileURL } from "node:url";
import { type Proof, SCENARIOS, type Scenario } from "./scenarios.ts";
import type { Measured } from "./scenarios-evidence.ts";
import { type Outcome, type Result, resultOf } from "./scenarios-result.ts";

const ROOT = resolve(import.meta.dirname, "..", "..");
const LANES = 3;

interface Evidence extends Proof {
  outcome: "passed" | "failed" | "skipped" | "didn't run";
  ms: number | null;
  error?: string;
  measured: Array<Omit<Measured, "test">>;
  /** The output of the test file's process, beside the record. */
  log: string;
}
interface Shown extends Omit<Scenario, "tests"> {
  result: Result;
  evidence: Evidence[];
}
export interface ScenarioRecord {
  schema: "team-scenarios/1";
  commit: string;
  /** The checkout had changes that aren't in the commit. */
  changed: boolean;
  started: string;
  finished: string;
  node: string;
  platform: string;
  scenarios: Shown[];
}

/** The lines of JSON in a file, and none where there is no file. */
const jsonLines = <T>(file: string): T[] =>
  existsSync(file)
    ? readFileSync(file, "utf8")
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line) as T)
    : [];

/** One test file in a process of its own, with only the tests that are named. Answers what was reported of each. */
async function runFile(file: string, names: string[], folder: string) {
  const reported = join(folder, "tests.jsonl");
  const log = join(folder, "log.txt");
  const measures = join(folder, "measured");
  mkdirSync(measures, { recursive: true });
  const args = [
    join(ROOT, "test", "run.ts"),
    "--test",
    `--test-reporter=${pathToFileURL(join(import.meta.dirname, "scenarios-reporter.mjs"))}`,
    `--test-reporter-destination=${reported}`,
    "--test-reporter=spec",
    "--test-reporter-destination=stdout",
    ...names.map((name) => `--test-name-pattern=^${name.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&")}$`),
    file,
  ];
  // The user's own environment: each test file makes its own empty homes. Node marks a process that a test started.
  const env = { ...REAL_ENV, AC_SCENARIO_EVIDENCE: measures };
  delete (env as NodeJS.ProcessEnv).NODE_TEST_CONTEXT;
  const out = createWriteStream(log);
  const child = spawn(process.execPath, args, { cwd: ROOT, env, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
  child.stdout.pipe(out, { end: false });
  child.stderr.pipe(out, { end: false });
  await new Promise<void>((done, failed) => {
    child.once("error", failed);
    child.once("close", () => done());
  });
  out.end();
  await finished(out);
  const tests = jsonLines<Outcome & { name: string; nesting: number }>(reported).filter((t) => t.nesting === 0);
  const measured = readdirSync(measures).flatMap((f) => jsonLines<Measured>(join(measures, f)));
  return (proof: Proof) => {
    // Two tests of one name can't be told apart, so what one of them didn't do counts.
    const mine = tests.filter((t) => t.name === proof.test);
    const outcome = mine.find((t) => !t.passed) ?? mine.find((t) => t.skipped) ?? mine[0] ?? null;
    return { outcome, measured: measured.filter((m) => m.test === proof.test).map(({ what, value }) => ({ what, value })), log };
  };
}

/** Runs the scenarios' tests and writes the record to the folder. */
export async function runScenarios(
  scenarios: readonly Scenario[],
  folder: string,
  { lanes = LANES, say = (_line: string) => {} } = {},
): Promise<ScenarioRecord> {
  const git = (...args: string[]) => execFileSync("git", args, { cwd: ROOT, encoding: "utf8", windowsHide: true }).trim();
  const head = { commit: git("rev-parse", "HEAD"), changed: git("status", "--porcelain") !== "", started: new Date().toISOString() };
  const names = new Map<string, Set<string>>();
  for (const { file, test } of scenarios.flatMap((s) => s.tests)) names.set(file, (names.get(file) ?? new Set()).add(test));
  // The files with the most to run go first, so that none of them is left to run alone at the end.
  const files = [...names].sort(([, a], [, b]) => b.size - a.size);
  const waiting = [...files];
  const answers = new Map<string, Awaited<ReturnType<typeof runFile>>>();
  const lane = async () => {
    for (let next = waiting.shift(); next; next = waiting.shift()) {
      const [file, tests] = next;
      const own = join(folder, "raw", relative(ROOT, resolve(ROOT, file)).replace(/[^\w.-]+/g, "_"));
      mkdirSync(own, { recursive: true });
      answers.set(file, await runFile(file, [...tests], own));
      say(`${answers.size} of ${files.length} test files: ${file}`);
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, lanes) }, lane));

  const shown = scenarios.map(({ tests, ...scenario }): Shown => {
    const ran = tests.map((proof) => ({ proof, ...answers.get(proof.file)!(proof) }));
    return {
      ...scenario,
      result: resultOf(
        { tests, missing: scenario.missing },
        ran.map((r) => r.outcome),
      ),
      evidence: ran.map(({ proof, outcome, measured, log }) => ({
        ...proof,
        outcome: !outcome ? "didn't run" : !outcome.passed ? "failed" : outcome.skipped ? "skipped" : "passed",
        ms: outcome?.ms ?? null,
        ...(outcome?.error && { error: outcome.error }),
        measured,
        log: relative(folder, log).replaceAll("\\", "/"),
      })),
    };
  });
  const record: ScenarioRecord = {
    schema: "team-scenarios/1",
    ...head,
    finished: new Date().toISOString(),
    node: process.version,
    platform: `${process.platform} ${process.arch}`,
    scenarios: shown,
  };
  writeFileSync(join(folder, "scenarios.json"), `${JSON.stringify(record, null, 2)}\n`);
  writeFileSync(join(folder, "scenarios.md"), markdown(record));
  return record;
}

const number = (n: number) => String(n).padStart(2, "0");
const seconds = (ms: number | null) => (ms === null ? "" : `, ${(ms / 1000).toFixed(1)} s`);
/** A value on one line, cut where it would fill the page. The JSON record has all of it. */
const brief = (value: unknown) => {
  const text = typeof value === "string" ? value : JSON.stringify(value);
  return `\`${(text.length > 700 ? `${text.slice(0, 700)}…` : text).replaceAll("`", "'")}\``;
};
const counted = (shown: readonly Shown[]) =>
  (["pass", "fail", "not proven"] as const).map((r) => `${shown.filter((s) => s.result === r).length} ${r}`).join(", ");

export function markdown(record: ScenarioRecord): string {
  const { scenarios } = record;
  const partial = scenarios.length < SCENARIOS.length ? ` Only ${scenarios.length} of the ${SCENARIOS.length} scenarios were asked for.` : "";
  return `${[
    "# Team scenarios: evidence",
    "",
    `Commit \`${record.commit}\`${record.changed ? ", with changes that aren't committed" : ""}. ${record.started} to ${record.finished}, Node ${record.node}, ${record.platform}.`,
    "",
    `**${counted(scenarios)}.**${partial} "Not proven" means that a named test didn't run or was skipped, or that part of the expected behaviour has no test yet. It is no pass. The agents are test agents, the engine and its server are real.`,
    "",
    "| # | Scenario | Result |",
    "|---|---|---|",
    ...scenarios.map((s) => `| ${number(s.n)} | ${s.title} | ${s.result} |`),
    ...scenarios.flatMap(section),
  ].join("\n")}\n`;
}

function section(s: Shown): string[] {
  const ok = s.evidence.filter((e) => e.outcome === "passed");
  const measured = ok.flatMap((e) => e.measured);
  return [
    "",
    `## ${number(s.n)}. ${s.title}`,
    "",
    `**Result: ${s.result}.**`,
    "",
    `- **Initial state:** ${s.initial}`,
    `- **Expected behavior:** ${s.expected}`,
    `- **Actual behavior:** ${ok.map((e) => e.shows).join(" ") || "Nothing was shown."}`,
    ...s.evidence.filter((e) => e.outcome !== "passed").map((e) => `  - ${e.outcome}: "${e.test}"${e.error ? `: ${brief(e.error)}` : ""}`),
    ...(s.missing ?? []).map((m) => `  - Not shown${m.gap ? ` (${m.gap})` : ""}: ${m.what}`),
    ...measured.map((m) => `  - Measured. ${m.what}: ${brief(m.value)}`),
    `- **Recovery action:** ${s.recovery}`,
    `- **Final state:** ${s.result === "pass" ? s.final : `Expected and not proven: ${s.final}`}`,
    ...(s.limits ?? []).map((l) => `- **Limit:** ${l}`),
    "- **Evidence:**",
    ...(s.evidence.length ? s.evidence.map((e) => `  - ${e.outcome}${seconds(e.ms)}: \`${e.file}\`, "${e.test}" ([log](${e.log}))`) : ["  - No test."]),
  ];
}

/** What was asked for on the command line. Anything that isn't understood stops it: a typing error must not run less than was meant. */
export function asked(args: readonly string[]) {
  const [numbers, rest] = [new Set<number>(), [...args]];
  const said: { out?: string; lanes?: number } = {};
  for (let arg = rest.shift(); arg !== undefined; arg = rest.shift()) {
    if (arg === "--out" && rest[0]) said.out = rest.shift();
    else if (arg === "--lanes" && /^[1-9]$/.test(rest[0] ?? "")) said.lanes = Number(rest.shift());
    else if (/^\d+$/.test(arg) && SCENARIOS.some((s) => s.n === Number(arg))) numbers.add(Number(arg));
    else throw new Error(`Not understood: ${arg}. Give scenario numbers from 1 to ${SCENARIOS.length}, --out <folder> or --lanes <1 to 9>.`);
  }
  return { ...said, scenarios: SCENARIOS.filter((s) => !numbers.size || numbers.has(s.n)) };
}

if (import.meta.main) {
  const { scenarios, out, lanes } = asked(process.argv.slice(2));
  const folder = resolve(out ?? join(ROOT, "dist", "team-scenarios", new Date().toISOString().slice(0, 19).replaceAll(":", "-")));
  // A record is never mixed with an earlier one.
  if (existsSync(folder) && readdirSync(folder).length) throw new Error(`${folder} isn't empty. Name a new folder.`);
  mkdirSync(folder, { recursive: true });
  const record = await runScenarios(scenarios, folder, { lanes, say: (line) => console.log(line) });
  for (const s of record.scenarios) console.log(`${number(s.n)} ${s.result.padEnd(10)} ${s.title}`);
  console.log(`${counted(record.scenarios)}. ${join(folder, "scenarios.md")}`);
  process.exitCode = record.scenarios.every((s) => s.result === "pass") ? 0 : 1;
}
