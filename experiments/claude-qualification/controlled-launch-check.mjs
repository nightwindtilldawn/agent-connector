// Opt-in Windows check. Launch only fixture-owned Claude sessions, without the old PID markers.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { lookUpStartTimesAsync } from "../../src/live.ts";
import { bindLaunchedClaudeRelay } from "./controlled-launch-reference.mjs";
import { startHarness } from "./fixture-harness.mjs";
import { runInvocations } from "./invocation-driver.mjs";
import { startSampleEndpoint } from "./invocation-engine.mjs";
import { nativeUseForReceipt } from "./invocation-grader.mjs";
import { observePeer, samePeer } from "./observe-peer.mjs";
import { observationSample, siblingSample } from "./sibling-script.mjs";

const relayFile = fileURLToPath(new URL("../../src/relay/relay.ts", import.meta.url));
const relayArgs = ["--client", "claude", "--session-env", "CLAUDE_CODE_SESSION_ID"];
const nestedFile = fileURLToPath(new URL("./controlled-launch-nested.mjs", import.meta.url));
const prefix = "ac-controlled-launch-";

async function cleanup(root, temp) {
  const path = await realpath(root);
  assert.ok(path === root && dirname(path) === temp && basename(path).startsWith(prefix));
  await rm(path, { recursive: true, force: true, maxRetries: 4, retryDelay: 200 });
}

async function trial(nested) {
  const temp = await realpath(tmpdir());
  const root = await mkdtemp(join(temp, prefix));
  const workspace = join(root, "workspace");
  const sessionId = randomUUID();
  let harness, reference, endpoint;
  let stopped = true;
  try {
    await mkdir(workspace);
    endpoint = await startSampleEndpoint(root, async socket => {
      const peer = await observePeer(socket, [harness]);
      return { peer, matched: peer.depth === 1 && samePeer(reference, peer) };
    });
    const dataDir = endpoint.dataDir;
    const peers = [
      { name: "observation", file: relayFile, args: relayArgs, dataDir },
      nested ? { name: "sibling", file: nestedFile, args: [], dataDir } :
        { name: "sibling", file: relayFile, args: ["--client", "claude", "--session-env", "FIXTURE_SIBLING"], dataDir },
    ];
    const result = await runInvocations({
      root, workspace, sessionId, peers, scenario: "siblings", observeHook: false,
      async onStart(value) {
        stopped = false;
        harness = value;
        const starts = await lookUpStartTimesAsync([harness.pid]);
        const harnessStart = starts?.get(harness.pid)?.start;
        assert.ok(harnessStart);
        const expected = { sessionId, workspace, harnessStart, peers, relayFile, relayArgs };
        reference = await bindLaunchedClaudeRelay(harness, expected);
        await assert.rejects(bindLaunchedClaudeRelay(harness, { ...expected, peers: [...peers, peers[0]] }), /one designated relay/);
        await assert.rejects(bindLaunchedClaudeRelay(harness, { ...expected, harnessStart: (BigInt(harnessStart) + 1n).toString() }), /stale/);
        if (!nested) {
          const absent = { ...peers[0], args: [...relayArgs, "absent"] };
          await assert.rejects(bindLaunchedClaudeRelay(harness, { ...expected, relayArgs: absent.args, peers: [absent] }), /missing from direct children/);
        }
      },
      onStopped() { stopped = true; },
    });
    const { calls } = endpoint.report();
    assert.equal(calls.length, 4);
    const seen = new Set();
    for (const call of calls) {
      const use = nativeUseForReceipt(call.receipt, result.stream, sessionId, [observationSample, siblingSample]);
      const label = ["parentA", "childA", "parentB", "childB"].find(k => result.expected[k] === use.id);
      assert.ok(label && !seen.has(label));
      seen.add(label);
      const selected = label.endsWith("A");
      assert.equal(use.name, selected ? observationSample : siblingSample);
      assert.equal(use.parentToolUseId, label.startsWith("parent") ? null : result.expected["delegate" + label.at(-1)]);
      assert.equal(call.matched, selected);
      assert.equal(call.peer.depth, !selected && nested ? 2 : 1);
    }
    assert.equal(seen.size, 4);
    return { otherPath: nested ? "indirect identical argv" : "direct sibling", parentMatched: 1, workerMatched: 1, nonmatches: 2 };
  } finally {
    await endpoint?.close();
    if (stopped) await cleanup(root, temp);
    else console.error("Retained fixture directory:", root);
  }
}

async function identicalRelays() {
  const temp = await realpath(tmpdir());
  const root = await mkdtemp(join(temp, prefix));
  const workspace = join(root, "workspace");
  const sessionId = randomUUID();
  let harness, endpoint;
  try {
    await mkdir(workspace);
    endpoint = await startSampleEndpoint(root, () => { throw Error("Unexpected call in discovery-only control."); });
    const peers = ["observation", "sibling"].map(name => ({ name, file: relayFile, args: relayArgs, dataDir: endpoint.dataDir }));
    harness = await startHarness({ root, workspace, sessionId, peers });
    const starts = await lookUpStartTimesAsync([harness.pid]);
    const expected = { sessionId, workspace, harnessStart: starts?.get(harness.pid)?.start, peers, relayFile, relayArgs };
    await assert.rejects(bindLaunchedClaudeRelay(harness, expected), /one designated relay/);
    // Wait for the two configured MCP entries to complete discovery. Then deliberately withhold one
    // entry from the expected manifest to exercise duplicate detection in the OS scan independently.
    const until = performance.now() + 12000;
    while (new Set(endpoint.report().traffic.filter(t => t.request === "list").map(t => t.connection)).size < 2) {
      if (performance.now() > until) throw Error("Two MCP entries did not complete discovery.");
      await delay(100);
    }
    await assert.rejects(bindLaunchedClaudeRelay(harness, { ...expected, peers: peers.slice(0, 1) }), /Ambiguous launch inventory/);
    return { identicalDirectArgs: 2, ambiguousInventoryRejected: true };
  } finally {
    await endpoint?.close();
    await harness?.stop();
    await cleanup(root, temp);
  }
}

assert.equal(process.platform, "win32");
console.log(JSON.stringify([await identicalRelays(), await trial(false), await trial(true)], null, 2));
