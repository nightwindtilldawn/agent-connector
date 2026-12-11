// Builds the scorer's file from one or more measured run logs, for when a case was aborted and rerun on its own.
//
//   node experiments/handoff-pilot/mask-answers.mjs --out <dir> [--accept <maskedId,...>] [--label <log>=<label.json>] [--failed-preparation <log>=<case>] <runs.jsonl> [...]
//
// The export passes the same gates as the runner's: exactly one valid measured attempt per frozen case, or nothing
// is written. An answer that still holds a possible condition term is listed for the coordinator's review; pass its
// masked ID to --accept only after reading it. A log written before entries named their revision and builds needs the
// coordinator's explicit --label: a JSON file { "revision": ..., "builds": { "claude": {...}, "codex": {...} } }.
// --failed-preparation names an attempt whose condition C preparation failed, which the owner decided to count as a
// failure of condition C: that attempt may fail only the prepare-C gate, and its C answer is scored as no answer.
// The scorer's file has masked answers in a random order and nothing else.
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { CASES, outsideCheckout, scorerExport } from "./pilot-validate.mjs";

const args = process.argv.slice(2);
const value = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
const logs = args.filter((a, i) => !a.startsWith("--") && !["--out", "--accept", "--label", "--failed-preparation"].includes(args[i - 1]));
// Every occurrence of a pair option needs its own "<log>=<value>" argument; a missing or malformed one is refused.
const pairs = (name) =>
  args.flatMap((a, i) => {
    if (a !== name) return [];
    const v = args[i + 1];
    const at = v?.lastIndexOf("=") ?? -1;
    if (!v || v.startsWith("--") || at <= 0 || at === v.length - 1) throw Error(`${name} needs <log>=<value>.`);
    return [[v.slice(0, at), v.slice(at + 1)]];
  });
const labels = new Map(pairs("--label").map(([log, file]) => [log, JSON.parse(readFileSync(file, "utf8"))]));
const failedPreparations = pairs("--failed-preparation").map(([log, n]) => {
  if (!CASES[n] || !logs.includes(log)) throw Error("--failed-preparation needs a log given on this command and a frozen case number.");
  return { log, case: Number(n) };
});
if (!value("--out") || !logs.length) throw Error("Usage: see the header of mask-answers.mjs.");
const out = outsideCheckout(value("--out"));
const accepted = value("--accept")?.split(",").filter(Boolean) ?? [];

const result = scorerExport(
  logs.map((log) => ({ log, label: labels.get(log), runs: readFileSync(log, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) })),
  {
    mode: "execute",
    accepted,
    failedPreparations,
  },
);
if (!result.ok) {
  console.error("No scorer's file:", JSON.stringify(result.errors.length ? result.errors : { review: result.review }, null, 2));
  process.exitCode = 1;
} else {
  writeFileSync(join(out, "masked-answers.json"), JSON.stringify(result.scorer, null, 2));
  writeFileSync(join(out, "coordinator-mapping.json"), JSON.stringify(result.mapping, null, 2));
  console.log(JSON.stringify({ answers: result.scorer.length, accepted }, null, 2));
}
