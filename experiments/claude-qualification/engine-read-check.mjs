// Isolate the engine's registry and data directory before its configuration module is imported.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";

assert.equal(process.platform, "win32");
const mode = process.argv[2] ?? "baseline";
assert.ok(["baseline", "workspace-default", "workspace-added", "workspace-nested", "workspace-worktree", "project-remap",
  "topology-registration", "topology-git", "roots-added", "roots-nested", "roots-settings", "roots-settings-remove",
  "worker-stay", "worker-move", "parent-move", "task-collection", "task-proposals", "task-proposal-retry", "task-proposal-durable"].includes(mode));
assert.ok(process.argv.length <= 3);
const temp = await realpath(tmpdir());
const root = await mkdtemp(join(temp, "ac-engine-read-"));
process.env.CLAUDE_CONFIG_DIR = join(root, "claude");
process.env.AGENT_CONNECTOR_DATA = join(root, "fixture-engine");
process.env.GROK_HOME = join(root, "unused-grok");
process.env.GROK_BOT_DIR = join(root, "unused-bot");
process.env.ANTIGRAVITY_HOME = join(root, "unused-antigravity");
let stopped = true;
try {
  await mkdir(process.env.AGENT_CONNECTOR_DATA);
  const { trial } = mode.startsWith("task-") ? await import("./native-task-read-trial.mjs") : await import("./engine-read-trial.mjs");
  await trial(root, value => { stopped = value; }, mode);
} finally {
  if (stopped) {
    const target = await realpath(root);
    assert.ok(target === root && dirname(target) === temp && basename(target).startsWith("ac-engine-read-"));
    await rm(target, { recursive: true, force: true, maxRetries: 4, retryDelay: 200 });
  } else console.error("Retained disposable profile because CLI shutdown was not confirmed:", root);
}
