// Explicit operator entry point. No default run, account values, user paths or task arguments.
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { isolatedClaudeEnvironment, pinnedClaudeExecutable } from "../../src/knowledge/claude-read-launch.ts";
import { dedicatedConfigDir, requireClaudeSubscriptionBilling, requirePersonalSubscription, SmokeRefusal } from "../../src/knowledge/claude-subscription.ts";

async function preflight() {
  const temp = await realpath(tmpdir());
  const root = await mkdtemp(join(temp, "ac-subscription-preflight-"));
  try {
    for (const name of ["workspace", "profile", "temp"]) await mkdir(join(root, name));
    const env = isolatedClaudeEnvironment(root, process.env.SystemRoot);
    env.CLAUDE_CONFIG_DIR = await dedicatedConfigDir();
    env.CLAUDE_CODE_DISABLE_AUTO_MEMORY = "1";
    await requirePersonalSubscription(await pinnedClaudeExecutable(), env, join(root, "workspace"));
    console.log("Subscription, policy and enabled builtin preflight passed. No model prompt was submitted.");
  } finally {
    const target = await realpath(root);
    if (target === root && dirname(target) === temp && basename(target).startsWith("ac-subscription-preflight-"))
      await rm(target, { recursive: true, force: true, maxRetries: 4, retryDelay: 200 });
  }
}

if (import.meta.main) {
  try {
    if (process.argv.length !== 3) throw new SmokeRefusal("Choose --preflight or --run-subscription-smoke without other arguments.");
    if (process.argv[2] === "--preflight") await preflight();
    else if (process.argv[2] === "--run-subscription-smoke") {
      requireClaudeSubscriptionBilling("launch");
      const { runGeneratedSubscriptionSmoke } = await import("./rollout-admission-check.mjs");
      const result = await runGeneratedSubscriptionSmoke();
      console.log(JSON.stringify(result));
    } else throw new SmokeRefusal("Choose --preflight or --run-subscription-smoke without other arguments.");
  } catch (err) {
    // A native subprocess error may include its raw status/doctor output or account metadata.
    console.error(err instanceof SmokeRefusal ? err.message : "Subscription smoke incomplete. No qualification was recorded.");
    process.exitCode = 1;
  }
}
