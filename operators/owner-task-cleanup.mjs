import assert from "node:assert/strict";
import { readdir, realpath, rm } from "node:fs/promises";
import { basename, dirname } from "node:path";

async function confirmTaskDirectoriesReleased(root) {
  // Only the launcher removes a task directory after accounting for the child and its relay.
  // A retained directory outweighs any HTTP result, including an expected revocation refusal.
  const entries = await readdir(root);
  assert.ok(!entries.some(name => name.startsWith("task-")), "Retained fixture because native shutdown was unconfirmed: " + root);
}

export async function runOwnerTask(root, setStopped, run) {
  setStopped(false);
  const reply = await run();
  await confirmTaskDirectoriesReleased(root);
  setStopped(true);
  return reply;
}

export async function removeOwnerFixture(root, temp, stopped) {
  const target = await realpath(root);
  assert.ok(target === root && dirname(target) === temp && basename(target).startsWith("ac-pilot-native-"));
  await confirmTaskDirectoriesReleased(target);
  assert.ok(stopped, "Retained fixture because native shutdown was unconfirmed: " + root);
  await rm(target, { recursive: true, force: true, maxRetries: 4, retryDelay: 200 });
}
