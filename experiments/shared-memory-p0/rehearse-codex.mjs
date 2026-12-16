// No user cases, provider selection, authenticated mode or real-effectiveness switch.
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { qualifiedCodexExecutable } from "../../src/knowledge/codex-task-launcher.ts";
import { runStudyReceiver, studyFailureSnapshot } from "../codex-qualification/study-receiver.mjs";
import { studySurface } from "../codex-qualification/study-tools.ts";
import { runSchedule } from "./codex-execution.ts";
import { privateStudyDirectory, readStudyJournal } from "./codex-journal.ts";
import { practiceReader, preparePractice, replayPractice } from "./codex-rehearsal.ts";
import { trialDigest } from "./trial.ts";

const [mode, folder, root, ...extra] = process.argv.slice(2);
if (
  !folder ||
  folder.startsWith("-") ||
  extra.length ||
  !((mode === "--generated" && root === undefined) || (mode === "--replay" && /^[0-9a-f]{64}$/.test(root ?? "")))
)
  throw Error("Expected --generated NEW_PRIVATE_DIRECTORY or --replay PRIVATE_DIRECTORY RETAINED_ROOT");
const out = mode === "--generated" ? privateStudyDirectory(folder) : resolve(folder),
  path = join(out, "journal");
const source = new URL("../../", import.meta.url);
const git = (...args) => execFileSync("git", args, { cwd: source, encoding: "utf8", windowsHide: true }).trim();
function identify() {
  if (git("status", "--porcelain")) throw Error("Use a clean dedicated worktree and keep private output outside it");
  return { revision: git("rev-parse", "HEAD"), tree: git("rev-parse", "HEAD^{tree}") };
}
const code = identify();
const write = (name, value) => writeFileSync(join(out, name), JSON.stringify(value) + "\n", { flag: "wx", mode: 0o600, flush: true });
const controller = new AbortController();
process.once("SIGINT", () => controller.abort());

async function run() {
  const { build } = await qualifiedCodexExecutable();
  if (build.toolSurface !== studySurface || !build.profiles.includes("read")) throw Error("Generated study build not registered");
  const seed = randomBytes(32).toString("hex");
  const batch = preparePractice(build.version, build.sha256, trialDigest(code.tree), seed);
  const retained = { plan: batch.plan.digest, execution: batch.digest };
  mkdirSync(out, { mode: 0o700 });
  if (identify().tree !== code.tree) throw Error("Source changed");
  const descriptor = { ...code, version: build.version, sha256: build.sha256, seed, ...retained };
  write("practice.json", descriptor);
  const check = practiceReader(batch);
  const journal = await runSchedule(batch.input, retained, path, controller.signal, {
    receive: runStudyReceiver,
    validate(index, issued, result) {
      check(index, issued, result);
      return { issued, result };
    },
    failure(error, returned) {
      if (!returned) return studyFailureSnapshot(error);
      const events = returned.observations;
      return {
        returned: true,
        modelRequests: returned.modelRequests,
        calls: events.filter((e) => e.type === "call").length,
        nativeTokens: events.findLast((e) => e.method === "thread/tokenUsage/updated")?.params?.tokenUsage?.total?.totalTokens ?? null,
      };
    },
  });
  write("seal.json", { journal });
  return trialDigest({ descriptor, journal });
}

function replay(retainedRoot) {
  const descriptor = JSON.parse(readFileSync(join(out, "practice.json"), "utf8"));
  const { journal } = JSON.parse(readFileSync(join(out, "seal.json"), "utf8"));
  if (trialDigest({ descriptor, journal }) !== retainedRoot || identify().tree !== descriptor.tree) throw Error("Practice receipt mismatch");
  const { version, sha256, seed, tree, revision } = descriptor;
  const batch = preparePractice(version, sha256, trialDigest(tree), seed);
  if (batch.digest !== descriptor.execution || batch.plan.digest !== descriptor.plan) throw Error("Preflight changed");
  const view = readStudyJournal(path, batch.plan, descriptor.plan, journal);
  if (view.state !== "complete") throw Error("Unsettled journal");
  const report = replayPractice(batch, view.finished);
  return {
    ...report,
    revision,
    tree,
    version,
    sha256,
    surface: studySurface,
    toolsDigest: batch.input.runtime.toolsDigest,
    settingsDigest: batch.input.runtime.settingsDigest,
    root: retainedRoot,
  };
}

try {
  const retained = mode === "--generated" ? await run() : root;
  console.log(JSON.stringify(replay(retained), null, 2));
} catch (error) {
  // Preserve the journal without logging private observations or host paths.
  const tag = error?.name === "CodexTaskProtocolRefusal" ? error.reason : null;
  console.error("Generated check stopped. Retain the private directory. No retry or scoring.", tag ?? "");
  process.exitCode = 1;
}
