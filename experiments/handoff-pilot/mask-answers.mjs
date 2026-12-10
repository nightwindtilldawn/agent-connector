// Builds the scorer's file from one or more pilot run logs, for when a case was aborted and rerun on its own.
//
//   node experiments/handoff-pilot/mask-answers.mjs --out <dir> <runs.jsonl> [<runs.jsonl> ...]
//
// For each case, the latest log holding all three of its receiver runs is used. The scorer's file has masked answers
// in a random order and nothing else; which log and condition each came from stays in the coordinator's file.
import { randomInt } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { CASES, maskAnswer } from "./run-pilot.mjs";

const args = process.argv.slice(2);
const out = args[args.indexOf("--out") + 1];
const logs = args.filter((a, i) => a !== "--out" && args[i - 1] !== "--out");
if (!args.includes("--out") || !logs.length) throw Error("Usage: see the header of mask-answers.mjs.");

const chosen = new Map();
for (const log of logs) {
  const runs = readFileSync(log, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
  for (const n of Object.keys(CASES).map(Number)) {
    const receives = runs.filter((r) => r.case === n && r.role === "receive");
    if (receives.length === 3 && new Set(receives.map((r) => r.condition)).size === 3) chosen.set(n, { log, receives });
  }
}
const missing = Object.keys(CASES).filter((n) => !chosen.has(Number(n)));
if (missing.length) console.error(`No complete receiver runs for case ${missing.join(", ")}.`);

const masked = [...chosen.values()].flatMap(({ receives }) => receives.map((r) => ({ maskedId: r.maskedId, case: r.case, ...maskAnswer(r.answer) })));
for (let i = masked.length - 1; i > 0; i--) {
  const j = randomInt(i + 1);
  [masked[i], masked[j]] = [masked[j], masked[i]];
}
writeFileSync(join(out, "masked-answers.json"), JSON.stringify(masked.map(({ maskedId, case: c, masked: answer }) => ({ maskedId, case: c, answer })), null, 2));
writeFileSync(
  join(out, "coordinator-mapping.json"),
  JSON.stringify(
    [...chosen].map(([n, { log, receives }]) => ({
      case: n,
      log,
      runs: receives.map((r) => ({ maskedId: r.maskedId, condition: r.condition, outcome: r.outcome, replaced: masked.find((m) => m.maskedId === r.maskedId).replaced })),
    })),
    null,
    2,
  ),
);
console.log(JSON.stringify({ cases: [...chosen.keys()], answers: masked.length, missing }, null, 2));
