// Run explicitly on Windows with local process visibility. Uses only disposable local services.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { runInvocations } from "./invocation-driver.mjs";
import { startObserver } from "./invocation-engine.mjs";
import { correlate, evidenceAtCall } from "./invocation-evidence.mjs";
import { nativeUseForReceipt } from "./invocation-grader.mjs";
import { samePeer } from "./observe-peer.mjs";

assert.equal(process.platform, "win32");
const args = process.argv.slice(2);
assert.ok(
  args.every((arg) => arg === "--without-fixture-hook"),
  "Unknown fixture option.",
);
const observeHook = !args.includes("--without-fixture-hook");
const root = await mkdtemp(join(tmpdir(), "ac-invocations-"));
const sessionId = randomUUID();
const workspace = join(root, "workspace");
let observer;
let stopped = true;
try {
  await mkdir(workspace);
  await mkdir(join(root, "receipts"));
  observer = await startObserver(root, sessionId);
  const result = await runInvocations({
    root,
    workspace,
    sessionId,
    observeHook,
    onStart(harness) {
      stopped = false;
      observer.setHarness(harness);
    },
    onStopped() {
      stopped = true;
    },
    peers: [{ name: "observation", file: fileURLToPath(new URL("./invocation-relay.mjs", import.meta.url)), args: [observer.dataDir] }],
  });
  // Only the grader receives the scripted IDs and SDK stream. They never enter the endpoint's decision.
  const { calls, traffic, peak, overlap } = observer.report();
  const finished = evidenceAtCall(root, result.configDir, sessionId);
  const labels = new Map(Object.entries(result.expected).map(([label, id]) => [id, label]));
  const roles = result.stream.filter((e) => e.kind === "use" && e.name === "mcp__observation__sample");
  const results = result.stream.filter((e) => e.kind === "result" && !e.isError);
  assert.equal(result.resultSubtype, "success");
  assert.ok(
    roles.some((e) => e.parentToolUseId === null),
    "Missing top-level native tool use.",
  );
  assert.ok(
    roles.some((e) => e.parentToolUseId === result.expected.delegate),
    "Missing native subordinate tool use.",
  );
  assert.ok(
    roles.some((e) => e.parentToolUseId === result.expected.delegate2),
    "Missing second native subordinate.",
  );
  assert.equal(calls.length, roles.length, "Unaccounted-for invocation or dropped successful call.");
  assert.equal(new Set(roles.map((e) => e.id)).size, roles.length);
  const expectedUses = ["first", "batchA", "batchB", "mixed", "child", "child2", "last"].map((label) => result.expected[label]);
  assert.deepEqual(new Set(roles.map((e) => e.id)), new Set(expectedUses));
  assert.equal(new Set(calls.map((call) => call.receipt)).size, expectedUses.length);
  for (const role of roles) {
    assert.ok(
      results.some((e) => e.id === role.id),
      "Missing native result for fixture tool use.",
    );
    const expectedParent = role.id === result.expected.child ? result.expected.delegate : role.id === result.expected.child2 ? result.expected.delegate2 : null;
    assert.equal(role.parentToolUseId, expectedParent, "Native parent of the scripted sample changed.");
  }
  const rows = calls.map((call) => {
    const id = call.meta["claudecode/toolUseId"];
    const native = nativeUseForReceipt(call.receipt, result.stream, sessionId);
    const parent = native.parentToolUseId;
    const sdkPlacement = parent === null ? "main" : parent === result.expected.delegate || parent === result.expected.delegate2 ? "subagent" : "unavailable";
    const records = (data) => data.transcripts.filter((row) => row.use === id).map((row) => row.placement);
    const receipts = (data) => data.hooks.filter((row) => row.use === id).map((row) => (row.agent ? "agent ID present" : "no agent ID"));
    return {
      label: labels.get(native.id),
      sdkPlacement,
      metadataIdMatchesNative: native.id === id,
      connection: call.connection,
      atCall: correlate(call.meta, call.snapshot, sessionId),
      atEnd: correlate(call.meta, finished, sessionId),
      transcriptAtCall: records(call.snapshot),
      transcriptAtEnd: records(finished),
      hooksAtCall: receipts(call.snapshot),
      hooksAtEnd: receipts(finished),
      hookTypesAtCall: call.snapshot.hooks.filter((row) => row.use === id).map((row) => row.type),
      incompleteAtCall: call.snapshot.incomplete,
    };
  });
  assert.equal(new Set(rows.map((row) => row.label)).size, expectedUses.length, "Response receipts must cover every native tool use.");
  const observedOsPeers = calls.reduce((seen, call) => {
    if (!seen.some((peer) => samePeer(peer, call.peer))) seen.push(call.peer);
    return seen;
  }, []);
  const reusedAcrossCallers = rows.some(
    (row) => row.sdkPlacement === "main" && rows.some((other) => other.sdkPlacement === "subagent" && other.connection === row.connection),
  );
  if (!observeHook) assert.equal(finished.hooks.length, 0, "Unexpected fixture hook receipt.");
  const available = rows.filter((row) => row.atCall.placement !== "unavailable");
  const agents = new Map();
  const anonymize = (observation) => {
    if (!observation.agent) return observation;
    if (!agents.has(observation.agent)) agents.set(observation.agent, "agent-" + (agents.size + 1));
    return { ...observation, agent: agents.get(observation.agent) };
  };
  for (const row of rows) {
    row.atCall = anonymize(row.atCall);
    row.atEnd = anonymize(row.atEnd);
  }
  console.log(
    JSON.stringify(
      {
        fixtureHook: observeHook,
        availableAtCall: available.length,
        metadataDisagreements: rows.filter((row) => !row.metadataIdMatchesNative).length,
        identifiableDisagreements: available.filter((row) => !row.metadataIdMatchesNative || row.atCall.placement !== row.sdkPlacement).length,
        distinctSubordinateIdentitiesAtCall: new Set(available.filter((row) => row.atCall.placement === "subagent").map((row) => row.atCall.agent)).size,
        modelSteps: result.modelSteps,
        modelRequests: result.modelRequests,
        sdkUses: roles.map((e) => ({ label: labels.get(e.id) ?? "unknown", subordinate: !!e.parentToolUseId })),
        sampleCalls: calls.length,
        observedOsPeers: observedOsPeers.length,
        reusedAcrossCallers,
        distinctRelayIds: new Set(calls.map((call) => call.relay)).size,
        observedHarnessMatchesLaunch: calls.every((call) => call.peer.harnessPid === result.pid),
        metaKeys: [...new Set(calls.flatMap((call) => Object.keys(call.meta)))].sort(),
        peak,
        overlap,
        traffic,
        rows,
      },
      null,
      2,
    ),
  );
} finally {
  await observer?.close();
  // The driver owns subprocess shutdown; keep its isolated tree available if it could not complete.
  if (stopped) await rm(root, { recursive: true, force: true, maxRetries: 4, retryDelay: 200 });
  else console.error("Retained fixture directory:", root);
}
