import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { lookUpStartTimesAsync } from "../../src/live.ts";
import { processTableAsync } from "../../src/messaging/process-tree.ts";
import { canonicalPath } from "../../src/messaging/projects.ts";

// The known fixture relay writes its own PID before serving MCP. This is test setup under a trusted launcher.
// Independently check the direct OS parent, executable and creation times before sending the first prompt.
export async function launchReference(harness, marker, workspace, sessionId) {
  const until = performance.now() + 15000;
  let relayPid;
  while (performance.now() < until) {
    try {
      relayPid = Number(await readFile(marker, "utf8"));
      if (Number.isSafeInteger(relayPid) && relayPid > 0) break;
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
    await delay(100);
  }
  assert.ok(Number.isSafeInteger(relayPid) && relayPid > 0, "The expected fixture relay did not report startup.");
  const table = await processTableAsync();
  assert.equal(table?.get(relayPid)?.parent, harness.pid, "The launched relay must be a direct child of the designated harness.");
  const starts = await lookUpStartTimesAsync([harness.pid, relayPid]);
  const harnessStart = starts?.get(harness.pid)?.start;
  const relay = starts?.get(relayPid);
  assert.ok(harnessStart && relay?.start && BigInt(harnessStart) <= BigInt(relay.start), "Fixture process lifetimes unavailable or inconsistent.");
  const image = canonicalPath(relay.path);
  assert.ok(image && image === canonicalPath(process.execPath), "Unexpected relay executable.");
  const canonical = canonicalPath(workspace);
  assert.ok(canonical);
  return Object.freeze({ sessionId, workspace: canonical, harnessPid: harness.pid, harnessStart, relayPid, relayStart: relay.start });
}
