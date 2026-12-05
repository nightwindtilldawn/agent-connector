// Select disposable homes before importing any engine module that caches its registry paths.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { removeOwnerFixture } from "./owner-task-cleanup.mjs";

assert.equal(process.platform, "win32");
assert.equal(process.argv.length, 2);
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
  await trial(root, process.env.AGENT_CONNECTOR_DATA, value => { stopped = value; });
} finally {
  await removeOwnerFixture(root, temp, stopped);
}
