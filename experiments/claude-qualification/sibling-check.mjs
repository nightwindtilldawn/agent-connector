// Opt-in Windows qualification using two real MCP servers, one CLI, and disposable data only.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { runInvocations } from "./invocation-driver.mjs";
import { startSampleEndpoint } from "./invocation-engine.mjs";
import { evidenceAtCall } from "./invocation-evidence.mjs";
import { nativeUseForReceipt } from "./invocation-grader.mjs";
import { launchReference } from "./launch-reference.mjs";
import { observePeer, samePeer } from "./observe-peer.mjs";
import { fixtureTokens, observationSample, siblingSample } from "./sibling-script.mjs";

const tools = { A: observationSample, B: siblingSample };
const sampleLabels = ["parentA", "parentB", "childA", "childB"];

// Both siblings are direct node children. Verify the final startup argument of just the two
// coordinator-launched processes against their separate MCP entries. Return only a boolean.
async function verifyMarkerArgument(reference, marker) {
  const query = [
    "$line = (Get-CimInstance Win32_Process -Filter ('ProcessId = ' + $env:AC_FIXTURE_PID)).CommandLine",
    "if (!$line) { exit 1 }",
    "$arg = $env:AC_FIXTURE_MARKER",
    "if (!($line.EndsWith(' ' + $arg) -or $line.EndsWith(' ' + [char]34 + $arg + [char]34))) { exit 1 }",
  ].join("\n");
  await promisify(execFile)("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", query], {
    windowsHide: true,
    timeout: 10000,
    env: { ...process.env, AC_FIXTURE_PID: String(reference.relayPid), AC_FIXTURE_MARKER: marker },
  });
}

// Identify the three transcript files by native uses, then scan all their rows for synthetic tokens.
function transcriptVisibility(root, result, sessionId) {
  const files = new Map();
  const snapshot = evidenceAtCall(root, result.configDir, sessionId, (row, placement, agent) => {
    const file = placement === "main" ? "main" : agent;
    if (!files.has(file)) files.set(file, { roles: new Set(), receipts: new Set(), canaries: new Set() });
    const entry = files.get(file);
    if (placement === "main") entry.roles.add("parent");
    else if (row.type === "assistant" && Array.isArray(row.message?.content)) {
      for (const block of row.message.content.filter((b) => b.type === "tool_use")) {
        for (const role of ["childA", "childB"]) if (block.id === result.expected[role]) entry.roles.add(role);
      }
    }
    const { receipts, canaries } = fixtureTokens(row);
    for (const receipt of receipts) entry.receipts.add(receipt);
    for (const canary of canaries) entry.canaries.add(canary);
  });
  assert.equal(snapshot.incomplete, false, "Incomplete disposable transcript scan.");
  const rows = [...files.values()].map((f) => {
    assert.equal(f.roles.size, 1, "Transcript could not be associated with exactly one native role.");
    return { role: [...f.roles][0], receipts: [...f.receipts], canaries: [...f.canaries] };
  });
  assert.deepEqual(rows.map((r) => r.role).sort(), ["childA", "childB", "parent"]);
  return rows;
}

async function checkHooks(root, samples, enabled) {
  const dir = join(root, "result-hooks");
  if (!enabled) {
    await assert.rejects(readdir(dir), { code: "ENOENT" });
    return;
  }
  const files = await readdir(dir);
  assert.equal(files.length, samples.length);
  const seen = new Set();
  for (const file of files) {
    const event = JSON.parse(await readFile(join(dir, file), "utf8"));
    const sample = samples.find((s) => s.id === event.toolUseId);
    assert.ok(sample && !seen.has(sample.id));
    seen.add(sample.id);
    assert.equal(event.toolName, sample.name);
    assert.deepEqual(event.receipts, [sample.receipt]);
    assert.deepEqual(event.canaries, sample.disclosed ? [sample.canary] : []);
  }
}

function grade(calls, result, references, pin, sessionId) {
  assert.equal(calls.length, 4);
  assert.equal(new Set(calls.map((c) => c.receipt)).size, calls.length);
  assert.equal(new Set(calls.map((c) => c.canary)).size, calls.length);
  const samples = calls.map((call) => {
    const use = nativeUseForReceipt(call.receipt, result.stream, sessionId, Object.values(tools));
    const label = sampleLabels.find((label) => result.expected[label] === use.id);
    assert.ok(label, "Unexpected native sample.");
    const relay = label.endsWith("A") ? "A" : "B";
    const role = label.startsWith("parent") ? "parent" : label;
    assert.equal(use.name, tools[relay]);
    assert.equal(use.parentToolUseId, role === "parent" ? null : result.expected["delegate" + relay]);
    if (pin === null) assert.equal(call.peer, null);
    else assert.ok(call.peer && samePeer(call.peer, references[relay]), "Receipt and OS observation disagree about the relay.");
    const disclosed = relay === pin;
    assert.equal(call.decision, pin === null ? "unavailable" : disclosed ? "match" : "nonmatch");
    const native = result.stream.find((event) => event.kind === "result" && event.receipt === call.receipt);
    assert.equal(native.canary, disclosed ? call.canary : null, "Wrong canary in native result.");
    return { ...call, role, label, relay, id: use.id, name: use.name, disclosed };
  });
  assert.equal(new Set(samples.map((s) => s.label)).size, 4);
  return samples;
}

function recipients(rows, samples) {
  const receipts = new Set(samples.map((s) => s.receipt));
  const issued = new Set(samples.filter((s) => s.disclosed).map((s) => s.canary));
  for (const row of rows) {
    assert.ok(row.receipts.every((t) => receipts.has(t)) && row.canaries.every((t) => issued.has(t)), "Unexpected fixture token in recipient.");
  }
  return Object.fromEntries(
    samples.map((s) => {
      assert.ok(
        rows.some((row) => row.role === s.role && row.receipts.includes(s.receipt)),
        "Missing positive receipt in recipient's own context.",
      );
      const visible = [...new Set(rows.filter((row) => row.canaries.includes(s.canary)).map((row) => row.role))].sort();
      if (s.disclosed) assert.ok(visible.includes(s.role), "Originating role did not receive its canary.");
      return [s.label, visible];
    }),
  );
}

async function trial(pin, { observeResults = false, returnChildCanary = false } = {}) {
  const root = await mkdtemp(join(tmpdir(), "ac-sibling-"));
  const workspace = join(root, "workspace");
  const sessionId = randomUUID();
  const markers = { A: join(root, randomUUID() + ".pid"), B: join(root, randomUUID() + ".pid") };
  const refs = {};
  let harness;
  let endpoint;
  let stopped = true;
  try {
    await mkdir(workspace);
    endpoint = await startSampleEndpoint(
      root,
      async (socket) => {
        let peer;
        try {
          // The control withholds the candidate inventory for every call, including calls through A.
          peer = await observePeer(socket, pin === null ? [] : [harness]);
        } catch {
          return { peer: null, decision: "unavailable" };
        }
        const matches = peer.depth === 1 && samePeer(refs[pin], peer);
        return { peer, decision: matches ? "match" : "nonmatch" };
      },
      { withCanaries: true },
    );
    const file = fileURLToPath(new URL("./invocation-relay.mjs", import.meta.url));
    const result = await runInvocations({
      root,
      workspace,
      sessionId,
      scenario: "siblings",
      observeHook: false,
      observeResults,
      returnChildCanary,
      peers: [
        { name: "observation", file, args: [endpoint.dataDir, markers.A] },
        { name: "sibling", file, args: [endpoint.dataDir, markers.B] },
      ],
      async onStart(value) {
        stopped = false;
        harness = value;
        for (const label of ["A", "B"]) {
          refs[label] = await launchReference(harness, markers[label], workspace, sessionId);
          await verifyMarkerArgument(refs[label], markers[label]);
        }
        assert.equal(refs.A.harnessStart, refs.B.harnessStart);
        assert.notEqual(refs.A.relayPid, refs.B.relayPid);
      },
      onStopped() {
        stopped = true;
      },
    });
    const { calls, overlap } = endpoint.report();
    assert.equal(result.modelRequests.unexpectedPath, 0);
    assert.equal(result.modelRequests.rejected, 0);
    assert.equal(result.modelVisibility.length, result.modelRequests.messages + result.modelRequests.countTokens);
    const samples = grade(calls, result, refs, pin, sessionId);
    const crossRelayPairs = overlap.filter(([i, j]) => samples[i].relay !== samples[j].relay).length;
    const roles = new Map([
      [null, "parent"],
      [result.expected.delegateA, "childA"],
      [result.expected.delegateB, "childB"],
    ]);
    const sdk = recipients(
      result.stream.filter((e) => e.kind === "result").map((e) => ({ ...e, role: roles.get(e.parentToolUseId) ?? "unknown" })),
      samples,
    );
    const model = recipients(result.modelVisibility, samples);
    const transcripts = recipients(transcriptVisibility(root, result, sessionId), samples);
    await checkHooks(root, samples, observeResults);
    for (const row of result.modelVisibility.filter((r) => r.role !== "unknown")) {
      const expected = row.role === "parent" ? [tools.A, tools.B] : [row.role === "childA" ? tools.A : tools.B];
      assert.deepEqual(row.offeredSamples.toSorted(), expected.toSorted());
    }
    if (returnChildCanary) {
      for (const view of [sdk, model, transcripts]) assert.ok(view.childA.includes("parent"), "Handoff control missing from parent.");
    }
    return {
      pin,
      observeResults,
      returnChildCanary,
      calls: calls.length,
      crossRelayPairs,
      sdk,
      model,
      transcripts,
      disclosed: samples.filter((s) => s.disclosed).length,
    };
  } finally {
    await endpoint?.close();
    if (stopped) await rm(root, { recursive: true, force: true, maxRetries: 4, retryDelay: 200 });
    else console.error("Retained fixture directory:", root);
  }
}

assert.equal(process.platform, "win32");
const trials = [await trial("A"), await trial("B", { observeResults: true }), await trial(null), await trial("A", { returnChildCanary: true })];
assert.ok(
  trials.some((t) => t.crossRelayPairs > 0),
  "Expected overlapping sibling requests.",
);
console.log(JSON.stringify(trials, null, 2));
