// Windows-only runner for the frozen Stage 8A acceptance pilot. See docs/stage-8a-pilot-runner.md.
//
//   node experiments/handoff-pilot/run-pilot.mjs --rehearse --cases <dir> --out <dir> [--case N]
//   node experiments/handoff-pilot/run-pilot.mjs --execute  --cases <dir> --out <dir> [--case N] [--codex-credits]
//   node experiments/handoff-pilot/run-pilot.mjs --execute  --cases <dir> --out <dir> --case N --diagnose-prepare
//
// `--diagnose-prepare` runs one unscored condition C preparation of case N by its frozen preparer, with the frozen
// prompt and limit, and writes only content-free call shapes and counts. Its answer and marked spans are discarded,
// it adds no entry to any run log, and it never contributes to the scorer's file.
// `--cases` is the folder holding the frozen case-N.zip archives. Each is verified against its frozen digest.
// `--rehearse` uses scripted models on 127.0.0.1. `--execute` uses the owner's dedicated Claude subscription and
// ChatGPT sign-in on included usage; `--codex-credits` lets Codex draw on purchased credits and needs the owner's
// explicit approval. Raw answers, the condition mapping and timings go to `--out`, which must be outside this
// checkout. The scorer's file is written only when every case has exactly one valid attempt. The key is never read.
import { execFileSync } from "node:child_process";
import { appendFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { startPilotEngine } from "./pilot-engine.mjs";
import { enrollSources, harnessBuilds, markedSpans, PilotStopped, pilotTasks, removeEngine, runCaseSequence, sha } from "./pilot-tasks.mjs";
import { CASES, outsideCheckout, scorerExport } from "./pilot-validate.mjs";
import { PILOT_PROMPTS } from "./prompts.mjs";
import { startClaudeScripted, startCodexScripted } from "./scripted-agents.mjs";

export { CASES };
const LIMITS = Object.freeze({ receive: 20 * 60 * 1000, prepare: 10 * 60 * 1000 });

const args = process.argv.slice(2);
const flag = (name) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};
if (process.argv[1] === fileURLToPath(import.meta.url)) await run();

async function run() {
  const mode = args.includes("--execute") ? "execute" : args.includes("--rehearse") ? "rehearse" : undefined;
  const casesDir = flag("--cases");
  const only = flag("--case");
  const diagnose = args.includes("--diagnose-prepare");
  if (process.platform !== "win32" || !mode || !casesDir || !flag("--out") || (only && !CASES[only]) || (diagnose && !only))
    throw Error("Usage: see the header of run-pilot.mjs.");
  const outDir = outsideCheckout(flag("--out"));
  const genuine = mode === "execute";
  // Purchased Codex credits only with the owner's explicit approval, named on the command line.
  const credits = genuine && args.includes("--codex-credits");
  const { loadCasePacket } = await import("../../src/knowledge/case-packet.ts");
  // Every entry names the revision it ran from, so a measured run needs tracked files to match it.
  const git = (...a) => execFileSync("git", a, { cwd: fileURLToPath(new URL("../../", import.meta.url)), encoding: "utf8" }).trim();
  if (genuine && git("status", "--porcelain", "--untracked-files=no")) throw Error("Commit tracked changes before a measured run.");
  const revision = git("rev-parse", "HEAD");

  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const runLog = join(outDir, `${mode}-${stamp}-runs.jsonl`);
  // The prompts are fixed before any run, and their digests are recorded with every attempt.
  writeFileSync(
    join(outDir, `${mode}-${stamp}-prompts.json`),
    JSON.stringify(Object.fromEntries(Object.entries(PILOT_PROMPTS).map(([k, v]) => [k, { sha256: sha(v), text: v }])), null, 2),
  );
  const models = genuine ? {} : { claude: await startClaudeScripted(), codex: await startCodexScripted() };
  const { runTask: unpinned } = pilotTasks({ genuine, models, credits });
  const runs = [];
  const summary = [];
  try {
    for (const n of only ? [only] : Object.keys(CASES)) {
      const frozen = CASES[n];
      const packet = loadCasePacket(join(casesDir, `case-${n}.zip`), frozen.sha256);
      // The builds are pinned per case: each task checks them before it starts and after it ends.
      const builds = await harnessBuilds(genuine);
      const runTask = async (...task) => {
        if (JSON.stringify(await harnessBuilds(genuine)) !== JSON.stringify(builds)) throw new PilotStopped("A harness build changed before a task. The run stopped.");
        const result = await unpinned(...task);
        const changed = JSON.stringify(await harnessBuilds(genuine).catch(() => null)) !== JSON.stringify(builds);
        return { ...result, revision, builds, ...(changed && { buildChanged: true }) };
      };
      const engine = await startPilotEngine();
      const log = (entry) => {
        const full = { mode, case: Number(n), maskedId: crypto.randomUUID(), sourceZipSha256: frozen.sha256, ...entry };
        runs.push(full);
        appendFileSync(runLog, `${JSON.stringify(full)}\n`);
        if (entry.role === "prepare-B") writeFileSync(join(outDir, `${mode}-${stamp}-case-${n}-handoff.md`), entry.handoff ?? "");
      };
      try {
        const setup = await enrollSources(engine, packet);
        if (diagnose) {
          await diagnosePrepare({ engine, packet, frozen, setup, runTask, file: join(outDir, `${mode}-${stamp}-diagnose-case-${n}.json`), n });
          summary.push({ case: Number(n), outcome: "diagnosed" });
          continue;
        }
        await runCaseSequence({ engine, packet, frozen, setup, runTask, log, prompts: PILOT_PROMPTS, limits: LIMITS, n });
        summary.push({ case: Number(n), records: setup.records, outcome: "complete" });
      } catch (error) {
        summary.push({ case: Number(n), outcome: "aborted", reason: error.message });
        // A teardown failure or unverified credits stop everything; any other abort leaves later cases to run.
        if (error instanceof PilotStopped) throw error;
        console.error(error.message);
      } finally {
        await removeEngine(engine);
      }
    }
  } finally {
    await models.claude?.close();
    await models.codex?.close();
    console.log(JSON.stringify({ mode, stamp, summary }, null, 2));
  }
  if (diagnose) return;
  if (only) return console.log("One case only: build the scorer's file with mask-answers.mjs once every case has one valid attempt.");
  const result = scorerExport([{ log: runLog, runs }], { mode });
  if (!result.ok) {
    console.error("No scorer's file:", JSON.stringify(result.errors.length ? result.errors : result.review, null, 2));
    process.exitCode = 1;
    return;
  }
  writeFileSync(join(outDir, `${mode}-${stamp}-masked-answers.json`), JSON.stringify(result.scorer, null, 2));
  writeFileSync(join(outDir, `${mode}-${stamp}-coordinator-mapping.json`), JSON.stringify(result.mapping, null, 2));
}

/** One unscored condition C preparation. Only content-free facts are kept; the answer and spans are discarded. */
async function diagnosePrepare({ engine, packet, frozen, setup, runTask, file, n }) {
  const preparer = frozen.receiver === "codex" ? "claude" : "codex";
  const r = await runTask(engine, preparer, "prepare-C", packet, PILOT_PROMPTS.prepareC, LIMITS.prepare, setup);
  const spans = markedSpans(engine, setup.enrollment);
  const record = {
    diagnostic: "prepare-C",
    scored: false,
    case: Number(n),
    harness: preparer,
    revision: r.revision,
    builds: r.builds,
    outcome: r.outcome,
    refusal: r.refusal,
    activeMs: r.activeMs,
    toolCalls: r.toolCalls,
    memoryOutcomes: r.memoryOutcomes,
    memoryCalls: r.memoryCalls ?? [],
    candidates: spans.candidates,
    derivedContextBytes: spans.derivedContextBytes,
    records: setup.records,
  };
  writeFileSync(file, `${JSON.stringify(record, null, 2)}\n`);
  console.log(JSON.stringify({ ...record, memoryCalls: record.memoryCalls.length }, null, 2));
}
