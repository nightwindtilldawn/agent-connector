// Opt-in D5 experiment. The assertion is about these controlled processes only.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { lookUpStartTimesAsync } from "../../src/live.ts";
import { processTableAsync } from "../../src/messaging/process-tree.ts";
import { canonicalPath } from "../../src/messaging/projects.ts";
import { runInvocations } from "./invocation-driver.mjs";
import { startSampleEndpoint } from "./invocation-engine.mjs";
import { nativeUseForReceipt } from "./invocation-grader.mjs";
import { observePeer, samePeer } from "./observe-peer.mjs";

// The known fixture relay writes its own PID before serving MCP. This is test setup under a trusted launcher.
// Independently check the direct OS parent, executable and creation times before sending the first prompt.
async function launchReference(harness, marker, workspace, sessionId) {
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

assert.equal(process.platform, "win32");
const root = await mkdtemp(join(tmpdir(), "ac-unit-"));
const workspace = join(root, "workspace");
const active = new Set();
const references = new Map();
const ready = Promise.withResolvers();
ready.promise.catch(() => {}); // Either of the concurrent setups can fail before the other begins to wait.
let endpoint;
let recoveryStarted = false;

async function compare(socket, candidates) {
  const reference = references.get("A");
  if (!reference) return { decision: "unavailable" };
  let peer;
  try {
    peer = await observePeer(socket, candidates);
  } catch {
    return { decision: "unavailable" };
  }
  if (peer.depth !== 1) return { decision: "unavailable" };
  return { peer, decision: samePeer(reference, peer) ? "match" : "nonmatch" };
}

async function inspect(socket) {
  const start = performance.now();
  const observed = await compare(socket, [...active]);
  const ms = Math.round(performance.now() - start);
  assert.notEqual(observed.decision, "unavailable", "Missing observation on an ordinary sample.");
  if (observed.decision === "match" && !recoveryStarted) {
    recoveryStarted = true;
    // A separate counterfactual on this same held socket. No request or grant is replayed.
    assert.equal((await compare(socket, [])).decision, "unavailable");
    const recovered = await compare(socket, [...active]);
    assert.equal(recovered.decision, "match");
    assert.ok(samePeer(observed.peer, recovered.peer));
  }
  return { ...observed, ms };
}

async function launch(label, sessionId) {
  let harness;
  try {
    const dir = await mkdtemp(join(root, "launch-"));
    const marker = join(dir, "fixture-relay.pid");
    const peer = fileURLToPath(new URL("./invocation-relay.mjs", import.meta.url));
    const result = await runInvocations({
      root: dir, workspace, sessionId, observeHook: false,
      peers: [{ name: "observation", file: peer, args: [endpoint.dataDir, marker] }],
      async onStart(value) {
        harness = value;
        active.add(harness);
        references.set(label, await launchReference(harness, marker, workspace, sessionId));
        if (references.has("A") && references.has("B")) ready.resolve();
        await ready.promise;
      },
      onStopped() { active.delete(harness); },
    });
    return { label, sessionId, result };
  } catch (error) {
    ready.reject(error);
    throw error;
  }
}

// The SDK tool-result receipt identifies the launch and native use only AFTER the OS comparison is fixed.
function grade(calls, runs) {
  const owner = [];
  const summaries = [];
  for (const { label, sessionId, result } of runs) {
    assert.equal(result.resultSubtype, "success");
    const { expected, stream } = result;
    const expectedParents = new Map([
      [expected.first, null], [expected.batchA, null], [expected.batchB, null], [expected.mixed, null], [expected.last, null],
      [expected.child, expected.delegate], [expected.child2, expected.delegate2],
    ]);
    const seen = new Set();
    const ms = [];
    let childSamples = 0;
    for (const [index, call] of calls.entries()) {
      if (!stream.some(event => event.kind === "result" && event.receipt === call.receipt)) continue;
      assert.ok(!owner[index], "One response was consumed by two runs.");
      owner[index] = label;
      const use = nativeUseForReceipt(call.receipt, stream, sessionId);
      assert.ok(expectedParents.has(use.id) && !seen.has(use.id), "Unexpected or repeated native sample.");
      seen.add(use.id);
      assert.equal(use.parentToolUseId, expectedParents.get(use.id));
      if (use.parentToolUseId !== null) childSamples++;
      assert.ok(samePeer(references.get(label), call.peer), "OS evidence disagrees with the independently graded launch.");
      assert.equal(call.peer.depth, 1);
      assert.equal(call.decision, label === "A" ? "match" : "nonmatch");
      ms.push(call.ms);
    }
    assert.equal(seen.size, expectedParents.size);
    summaries.push({ launch: label, decision: label === "A" ? "match" : "nonmatch",
      nativeParentSamples: seen.size - childSamples, nativeChildSamples: childSamples, observationMs: ms });
  }
  assert.equal(new Set(calls.map(call => call.receipt)).size, calls.length);
  assert.ok(calls.every((_, index) => owner[index]), "Ungraded response.");
  return { owner, summaries };
}

try {
  await mkdir(workspace);
  endpoint = await startSampleEndpoint(root, inspect);
  const firstSession = randomUUID();
  const pair = await Promise.allSettled([launch("A", firstSession), launch("B", randomUUID())]);
  for (const run of pair) if (run.status === "rejected") throw run.reason;
  assert.equal(active.size, 0, "The original launch pair must be stopped before the restart.");
  const restart = await launch("A restart", firstSession);
  const a = references.get("A");
  const b = references.get("B");
  const later = references.get("A restart");
  assert.equal(a.workspace, b.workspace);
  assert.notEqual(a.sessionId, b.sessionId);
  assert.notEqual(a.harnessPid, b.harnessPid);
  assert.notEqual(a.relayPid, b.relayPid);
  assert.equal(a.workspace, later.workspace);
  assert.equal(a.sessionId, later.sessionId);
  assert.notEqual(a.harnessStart, later.harnessStart);
  assert.notEqual(a.relayStart, later.relayStart);

  const { calls, overlap } = endpoint.report();
  const { owner, summaries } = grade(calls, [pair[0].value, pair[1].value, restart]);
  const crossSessionOverlap = overlap.filter(([i, j]) => owner[i] !== owner[j]).length;
  assert.ok(crossSessionOverlap > 0, "The two original runs must have overlapping sample requests.");
  assert.ok(recoveryStarted);
  console.log(JSON.stringify({
    samples: calls.length, crossSessionOverlappingPairs: crossSessionOverlap, sharedWorkspace: true,
    restartPreservedSessionIdAndWorkspace: true, unavailableThenRecoveredOnSameSocket: true, runs: summaries,
  }, null, 2));
} finally {
  await endpoint?.close();
  if (active.size === 0) await rm(root, { recursive: true, force: true, maxRetries: 4, retryDelay: 200 });
  else console.error("Retained fixture directory:", root);
}
