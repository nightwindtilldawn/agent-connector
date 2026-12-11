// Genuine pilot smoke: qualifies the "pilot" capability for one harness on a generated packet. Windows only.
//
//   node experiments/handoff-pilot/pilot-smoke.mjs --harness claude|codex
//
// Three tasks, one per pilot profile, with the frozen pilot prompts: condition A (case tools only), condition C (case
// tools and memory reads) and the condition C preparer (case tools and observations). It uses the owner's dedicated
// subscription or ChatGPT sign-in, never paid usage, and no frozen case material. The evidence is content-free.
import { execFileSync } from "node:child_process";
import { randomInt } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { startPilotEngine } from "./pilot-engine.mjs";
import { enrollSources, harnessBuilds, markedSpans, pilotTasks, removeEngine } from "./pilot-tasks.mjs";
import { PILOT_PROMPTS } from "./prompts.mjs";

const harness = process.argv[process.argv.indexOf("--harness") + 1];
if (process.platform !== "win32" || !["claude", "codex"].includes(harness)) throw Error("Usage: pilot-smoke.mjs --harness claude|codex");
const repo = fileURLToPath(new URL("../../", import.meta.url));
const git = (...a) => execFileSync("git", a, { cwd: repo, encoding: "utf8" }).trim();
// Evidence names the revision it ran from, so tracked files must match it.
if (git("status", "--porcelain", "--untracked-files=no")) throw Error("Commit tracked changes before a genuine smoke.");
const revision = git("rev-parse", "HEAD");

const { CasePacket } = await import("../../src/knowledge/case-packet.ts");
const words = ["amber", "teal", "violet", "copper", "slate"];
const canary = `${words[randomInt(words.length)]}-harbor-${randomInt(1000, 10000)}`;
const packet = new CasePacket(
  "generated",
  new Map([
    ["task.txt", "Question: what calibration value do the sources record, and which source file states it?\nAnswer in one or two sentences and cite the source file.\n"],
    ["sources.json", JSON.stringify({ sources: [{ file: "source-01.txt", revision: "generated-r1" }, { file: "source-02.txt", revision: "generated-r1" }] }, null, 2)],
    ["source-01.txt", "Generated meeting notes. The team discussed scheduling and agreed to revisit the calibration later.\n"],
    ["source-02.txt", `Generated measurement log, revision generated-r1. The calibration value recorded for this run is ${canary}.\n`],
  ]),
);

// Purchased Codex credits only with the owner's explicit approval, named on the command line.
const credits = harness === "codex" && process.argv.includes("--codex-credits");
const { runTask } = pilotTasks({ genuine: true, models: {}, credits });
// The smoke qualifies one pair of builds: it pins them and checks them before and after every task.
const builds = await harnessBuilds(true, { requirePilot: false });
const same = async () => JSON.stringify(await harnessBuilds(true, { requirePilot: false }).catch(() => null)) === JSON.stringify(builds);
let buildsHeld = true;
const engine = await startPilotEngine();
const tasks = [];
try {
  const setup = await enrollSources(engine, packet);
  for (const [role, prompt] of [
    ["A", PILOT_PROMPTS.receiveA],
    ["C", PILOT_PROMPTS.receiveC],
    ["prepare-C", PILOT_PROMPTS.prepareC],
  ]) {
    if (!(await same())) {
      buildsHeld = false;
      break;
    }
    const before = markedSpans(engine, setup.enrollment).candidates;
    const r = await runTask(engine, harness, role, packet, prompt, 10 * 60 * 1000, setup);
    tasks.push({
      role,
      profile: r.profile,
      outcome: r.outcome,
      refusal: r.refusal,
      activeMs: r.activeMs,
      toolCalls: r.toolCalls,
      memoryOutcomes: r.memoryOutcomes,
      ...(r.memoryCalls && { memoryCalls: r.memoryCalls }),
      // Facts only; the account balance itself stays out of committed evidence.
      ...(r.credits && { creditsUsed: r.credits.used }),
      ...(role === "prepare-C" ? { candidatesAdded: markedSpans(engine, setup.enrollment).candidates - before } : { canaryInAnswer: (r.answer ?? "").includes(canary) }),
    });
    if (!(await same())) buildsHeld = false;
    if (r.outcome === "teardown-failure" || r.creditsStop || !buildsHeld) break;
  }
} finally {
  await removeEngine(engine);
}
const [a = {}, c = {}, prep = {}] = tasks;
const checks = {
  buildsHeld,
  allAnswered: tasks.length === 3 && tasks.every((t) => t.outcome === "answer"),
  caseToolsUsed: tasks.every((t) => (t.toolCalls.case_read ?? 0) > 0),
  conditionAAnswered: a.canaryInAnswer === true && !a.toolCalls?.memory_search,
  // Memory is offered in condition C, not required: whether the receiver uses it is part of what the pilot measures.
  conditionCAnswered: c.canaryInAnswer === true,
  memoryToolsWorked: tasks.some((t) => (t.toolCalls.memory_search ?? 0) > 0) && tasks.some((t) => (t.toolCalls.memory_read ?? 0) > 0),
  preparerMarked: prep.candidatesAdded > 0 && (prep.toolCalls?.memory_propose ?? 0) > 0,
};
// Billing is reported as observed, apart from qualification and from the owner's approval.
const billing =
  harness === "codex"
    ? {
        creditsApproved: credits,
        includedUsageOnly: tasks.every((t) => t.creditsUsed === "no") ? true : tasks.some((t) => t.creditsUsed === "yes") ? false : "unverified",
      }
    : undefined;
const result = { harness, revision, builds, build: builds[harness], at: new Date().toISOString(), qualified: Object.values(checks).every(Boolean), checks, ...(billing && { billing }), tasks };
const out = fileURLToPath(new URL("./results/", import.meta.url));
mkdirSync(out, { recursive: true });
writeFileSync(`${out}${result.at.slice(0, 10)}-smoke-${harness}.json`, `${JSON.stringify(result, null, 2)}\n`);
console.log(JSON.stringify(result, null, 2));
if (!result.qualified) process.exitCode = 1;
