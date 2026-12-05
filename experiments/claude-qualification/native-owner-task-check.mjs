// Select disposable homes before importing any engine module that caches its registry paths.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SmokeRefusal, subscriptionOwnerMode } from "../../src/knowledge/claude-subscription.ts";
import { removeOwnerFixture } from "./owner-task-cleanup.mjs";

assert.equal(process.platform, "win32");
const args = process.argv.slice(2);
const subscription = subscriptionOwnerMode(args);
const localMode = args.length === 1 ? new Map([["--loopback-owner-stop", "stop"], ["--loopback-owner-expiry", "expiry"]]).get(args[0]) : null;
if (!subscription && !localMode && args.length) throw Error("Unrecognized owner-task qualification command.");
const boundary = subscription === "healthy" ? null : subscription || localMode;
const temp = await realpath(tmpdir());
const root = await mkdtemp(join(temp, "ac-pilot-native-"));
Object.assign(process.env, {
  AGENT_CONNECTOR_DATA: join(root, "engine"),
  CLAUDE_CONFIG_DIR: join(root, "empty-claude"),
  CODEX_HOME: join(root, "empty-codex"),
  DSH_HOME: join(root, "empty-dsh"),
  GROK_HOME: join(root, "empty-grok"),
  GROK_BOT_DIR: join(root, "empty-grok-bot"),
  ANTIGRAVITY_HOME: join(root, "empty-antigravity"),
});
let stopped = true;
try {
  await mkdir(process.env.AGENT_CONNECTOR_DATA);
  const { trial } = await import("./native-owner-task-trial.mjs");
  await trial(root, process.env.AGENT_CONNECTOR_DATA, value => { stopped = value; }, !!subscription, boundary);
} catch (error) {
  if (!subscription) throw error;
  // Assertions and native errors may contain a raw model answer or account metadata.
  console.error(error instanceof SmokeRefusal ? error.message : "Subscription owner-task qualification incomplete.");
  process.exitCode = 1;
} finally {
  await removeOwnerFixture(root, temp, stopped);
}
