// Windows-only runner for the frozen Stage 8A acceptance pilot. See docs/stage-8a-pilot-runner.md.
//
//   node experiments/handoff-pilot/run-pilot.mjs --rehearse --cases <dir> --out <dir> [--case N]
//   node experiments/handoff-pilot/run-pilot.mjs --execute  --cases <dir> --out <dir> [--case N]
//
// `--cases` is the folder holding the frozen case-N.zip archives. Each is verified against its frozen digest.
// `--rehearse` uses scripted models on 127.0.0.1. `--execute` uses the owner's dedicated Claude subscription and
// ChatGPT sign-in; paid Codex credits only with `--codex-credits`, which needs the owner's explicit approval.
// Raw answers, the condition mapping and timings go to `--out`, which must be
// outside this checkout; only the masked answers file is for the scorer. The answer key is never read here.
import { randomInt, randomUUID } from "node:crypto";
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { startPilotEngine } from "./pilot-engine.mjs";
import { boundedHandoff, CreditsChanged, enrollSources, markedSpans, pilotTasks, removeEngine, sha } from "./pilot-tasks.mjs";
import { PILOT_PROMPTS } from "./prompts.mjs";
import { startClaudeScripted, startCodexScripted } from "./scripted-agents.mjs";

/** Frozen 3 December 2026: the case archive digests, receivers and condition order. */
export const CASES = Object.freeze({
  1: { sha256: "8f6d3699b350f6542cbc1689d39dc5d3b4d2db0fbac90d151917c4f17dcd4239", receiver: "codex", order: ["A", "B", "C"] },
  2: { sha256: "3650a4536fa565a8f990681816b2e2ece22c8adeaa80bd3cc2cf3ba643688765", receiver: "claude", order: ["B", "C", "A"] },
  3: { sha256: "2482cfc3a22c4f31c4b18f2190ca202970194f6ca0d8938b4627ab2d68c85a01", receiver: "codex", order: ["C", "A", "B"] },
  4: { sha256: "d060affb51155af7fb3f37822a62518d53605303121a80fa6435f51fc5b3a4a8", receiver: "claude", order: ["A", "C", "B"] },
});
const RECEIVE_MS = 20 * 60 * 1000;
const PREPARE_MS = 10 * 60 * 1000;

/**
 * Condition-revealing references in an answer, replaced before scoring: the handoff file, the memory tools and
 * marked observations. Returns the masked text and how many replacements were made, which only the coordinator keeps.
 */
export function maskAnswer(text) {
  let replaced = 0;
  const masked = [
    [/\bhandoff\.md\b/gi, "[packet file]"],
    [/\b(?:the |a )?(?:prepared |previous |prior )?hand-?off(?: note| file| document)?s?\b/gi, "[context]"],
    [/\bmemory_(?:search|get_source|propose)\b/gi, "[tool]"],
    [/\b(?:shared |project )?memory\b/gi, "[context]"],
    [/\b(?:unverified |marked )?observations?\b/gi, "[context]"],
    [/\bcase_(?:list|read)\b/gi, "[tool]"],
  ].reduce(
    (t, [pattern, label]) =>
      t.replace(pattern, () => {
        replaced++;
        return label;
      }),
    text ?? "",
  );
  return { masked, replaced };
}

const args = process.argv.slice(2);
const flag = (name) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};
const mode = args.includes("--execute") ? "execute" : args.includes("--rehearse") ? "rehearse" : undefined;
const main = process.argv[1] === fileURLToPath(import.meta.url);
if (main) await run();

async function run() {
  const casesDir = flag("--cases");
  const outDir = flag("--out");
  const only = flag("--case");
  const repo = fileURLToPath(new URL("../../", import.meta.url));
  if (process.platform !== "win32" || !mode || !casesDir || !outDir || (only && !CASES[only])) throw Error("Usage: see the header of run-pilot.mjs.");
  if (resolve(outDir).toLowerCase().startsWith(resolve(repo).toLowerCase())) throw Error("--out must be outside this checkout.");
  const genuine = mode === "execute";
  const { loadCasePacket } = await import("../../src/knowledge/case-packet.ts");
  if (genuine) await preflight();

  mkdirSync(outDir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const runLog = join(outDir, `${mode}-${stamp}-runs.jsonl`);
  // The prompts are fixed before any run, and their digests are recorded with every attempt.
  writeFileSync(
    join(outDir, `${mode}-${stamp}-prompts.json`),
    JSON.stringify(Object.fromEntries(Object.entries(PILOT_PROMPTS).map(([k, v]) => [k, { sha256: sha(v), text: v }])), null, 2),
  );
  const models = genuine ? {} : { claude: await startClaudeScripted(), codex: await startCodexScripted() };
  // Purchased Codex credits only with the owner's explicit approval, named on the command line.
  const credits = genuine && args.includes("--codex-credits");
  const { runTask } = pilotTasks({ genuine, models, credits });
  const other = (harness) => (harness === "codex" ? "claude" : "codex");
  const answers = [];

  async function runCase(n) {
    const frozen = CASES[n];
    const packet = loadCasePacket(join(casesDir, `case-${n}.zip`), frozen.sha256);
    const engine = await startPilotEngine();
    const log = (entry) => {
      const { answer, ...rest } = entry;
      const full = { mode, case: Number(n), maskedId: randomUUID(), sourceZipSha256: frozen.sha256, ...rest };
      if (entry.role === "receive") answers.push({ maskedId: full.maskedId, case: Number(n), answer });
      appendFileSync(runLog, `${JSON.stringify({ ...full, answer })}\n`);
      // Logged first, then stopped: no further task starts once purchased credits may have been used.
      if (entry.creditsChanged) throw new CreditsChanged(entry.creditBalance);
      // A refused task never ran its condition. The case stops, is reported as aborted, and can be rerun whole.
      if (entry.outcome === "refused") throw Error(`Case ${n} aborted: the ${entry.role} task was refused (${entry.refusal}).`);
    };
    try {
      const setup = await enrollSources(engine, packet);
      const receiver = frozen.receiver;
      const preparer = other(receiver);
      // Preparation by the other harness: the handoff for B, observations on the enrolled sources for C.
      const prepB = await runTask(engine, preparer, "prepare-B", packet, PILOT_PROMPTS.prepareB, PREPARE_MS, setup);
      const { handoff, withinLimit } = boundedHandoff(prepB.outcome === "answer" ? prepB.answer : "");
      log({ role: "prepare-B", harness: preparer, ...prepB, handoffSha256: sha(handoff), handoffBytes: Buffer.byteLength(handoff), withinLimit });
      writeFileSync(join(outDir, `${mode}-${stamp}-case-${n}-handoff.md`), handoff);
      const prepC = await runTask(engine, preparer, "prepare-C", packet, PILOT_PROMPTS.prepareC, PREPARE_MS, setup);
      log({ role: "prepare-C", harness: preparer, ...prepC, ...markedSpans(engine, setup.enrollment) });
      for (const condition of frozen.order) {
        const p = condition === "B" ? packet.withHandoff(handoff) : packet;
        const result = await runTask(engine, receiver, condition, p, PILOT_PROMPTS[`receive${condition}`], RECEIVE_MS, setup);
        log({ role: "receive", condition, harness: receiver, sender: preparer, ...result });
      }
      return { case: Number(n), records: setup.records };
    } finally {
      await removeEngine(engine);
    }
  }

  const summary = [];
  try {
    for (const n of only ? [only] : Object.keys(CASES)) summary.push(await runCase(n));
  } finally {
    await models.claude?.close();
    await models.codex?.close();
  }
  // The scorer's file: masked answers in a random order, with no condition, harness, timing or tool record.
  const masked = answers.map((a) => ({ maskedId: a.maskedId, case: a.case, ...maskAnswer(a.answer) }));
  for (let i = masked.length - 1; i > 0; i--) {
    const j = randomInt(i + 1);
    [masked[i], masked[j]] = [masked[j], masked[i]];
  }
  writeFileSync(join(outDir, `${mode}-${stamp}-masked-answers.json`), JSON.stringify(masked.map(({ maskedId, case: c, masked: answer }) => ({ maskedId, case: c, answer })), null, 2));
  writeFileSync(join(outDir, `${mode}-${stamp}-masking.json`), JSON.stringify(masked.map(({ maskedId, replaced }) => ({ maskedId, replaced })), null, 2));
  console.log(JSON.stringify({ mode, stamp, summary }, null, 2));
}

/** A genuine run needs both registries to list the pilot capability, so no task starts on an unqualified build. */
async function preflight() {
  const { QUALIFIED_CLAUDE_BUILDS, installedClaudeExecutable } = await import("../../src/knowledge/claude-read-launch.ts");
  const { QUALIFIED_CODEX_SUBSCRIPTION_BUILDS } = await import("../../src/knowledge/codex-task-launcher.ts");
  const { sha256 } = await installedClaudeExecutable();
  const claude = QUALIFIED_CLAUDE_BUILDS.find((b) => b.sha256 === sha256);
  if (!claude?.profiles.includes("pilot") || !claude.profiles.includes("observe")) throw Error("The installed Claude build is not qualified for the pilot.");
  if (!QUALIFIED_CODEX_SUBSCRIPTION_BUILDS.some((b) => b.profiles.includes("pilot") && b.profiles.includes("observe")))
    throw Error("No Codex subscription build is qualified for the pilot.");
}
