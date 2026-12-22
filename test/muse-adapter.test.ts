import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { test, type TestContext } from "node:test";
import { clientAdapters } from "../src/agents/client-adapters.ts";
import { museCode } from "../src/agents/native-locations.ts";
import { Billing } from "../src/billing.ts";
import { inspectClient } from "../src/client-compatibility.ts";
import { clientView } from "../src/registry/client-view.ts";
import { sample } from "./fixtures/sample-client.ts";

const channel = "muse-native";
const entry = () => clientAdapters.find((a) => a.channel === channel)!;

// Every test selects a synthetic path. Nothing looks for an installed client.
function withEnvironment(t: TestContext, values: Record<string, string | undefined>) {
  const previous = Object.fromEntries(Object.keys(values).map((key) => [key, process.env[key]]));
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  for (const [key, value] of Object.entries(values)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
}

test("the Muse entry is passive and names no release, digest, size or version contract", () => {
  const adapter = entry();
  assert.deepEqual(Object.keys(adapter).sort(), ["binary", "channel", "locate", "provider", "publisher"]);
  assert.equal(adapter.provider, "Muse Code");
  assert.equal(adapter.binary, "muse.exe");
  assert.equal(adapter.publisher, "Meta Platforms, Inc.");
  assert.equal(clientAdapters.filter((a) => a.provider === adapter.provider).length, 1);
  assert.doesNotMatch(JSON.stringify(adapter), /\d+\.\d+|[a-f0-9]{32}/);
});

test("Muse passive diagnostics follow image replacement without executing, enrolling an account or granting access", async (t) => {
  const f = sample(t);
  f.machine.file = "C:\\mock\\muse.exe";
  const adapter = { ...entry(), locate: async () => f.machine.file };
  const inspect = (digest?: string) => inspectClient(f.db, adapter, f.signal.signal, digest, f.checks);
  // The synthetic signer is not the expected publisher.
  await assert.rejects(inspect(), /Unverified/);
  f.machine.publisher = "Meta Platforms, Inc.";
  const first = await inspect();
  assert.equal(first.provider, "Muse Code");
  assert.equal(first.channel, channel);
  assert.equal(first.imageX64, true);
  assert.equal(first.stageIntegrity, true);
  assert.equal(first.fileVersion, null);
  assert.equal(first.isolatedVersion, null);
  const installed = () => clientView(f.registry).installations.find((i) => i.harness === channel + "/image");
  assert.equal(installed()?.state, "recorded");
  assert.equal(installed()?.version, "unreported");
  // A verified digest cannot request an execution. There is no version contract.
  await assert.rejects(inspect(first.sha256), /authorization/);
  await assert.rejects(inspectClient(f.db, adapter, f.signal.signal, first.sha256, f.checks, first.identity), /authorization/);
  // Windows metadata reporting a newer release is recorded, never compared with a list.
  f.machine.version = "1.5.0.0";
  const reported = await inspect();
  assert.equal(reported.fileVersion, "1.5.0.0");
  assert.notEqual(reported.identity, first.identity);
  f.machine.id = "replacement";
  f.machine.sha = "d".repeat(64);
  const second = await inspect();
  assert.notEqual(second.identity, reported.identity);
  assert.notEqual(second.sha256, first.sha256);
  assert.equal(f.counts.stage, 3);
  assert.equal(f.counts.runs, 0);
  assert.equal(f.registry.list({ kind: "account" }).length, 0);
  const sources = f.registry.list({ kind: "route-capability" }).map((q) => f.registry.history(q)[0].source.id);
  assert.deepEqual(new Set(sources), new Set(["isolated/image-x64/1", "isolated/stage-integrity/1"]));
  // File evidence is not billing authority for any Muse route.
  const billing = new Billing(f.db);
  const capability = { provider: "muse", providerManaged: true, ownerLaunch: true } as const;
  assert.equal(billing.providerReady("muse", capability), false);
  assert.ok(billing.admitQueue("muse", "start", capability));
  // A moved or renamed image is unavailable, and a stale file stops qualifying.
  f.machine.file = "C:\\mock\\muse-preview.exe";
  await assert.rejects(inspect(), /unavailable/);
  assert.equal(installed()?.state, "retired");
  f.machine.file = "C:\\mock\\muse.exe";
  f.machine.current = false;
  await assert.rejects(inspect());
});

test("a failed staging check is recorded as a failure and never retried as an execution", async (t) => {
  const f = sample(t);
  f.machine.file = "C:\\mock\\muse.exe";
  f.machine.publisher = "Meta Platforms, Inc.";
  f.machine.stage = false;
  const report = await inspectClient(f.db, { ...entry(), locate: async () => f.machine.file }, f.signal.signal, undefined, f.checks);
  assert.equal(report.stageIntegrity, false);
  assert.equal(report.imageX64, true);
  assert.equal(f.counts.runs, 0);
});

test("discovery uses only an explicit override or a drive path entry and reports a missing client as unavailable", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "muse-locate-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "muse.exe");
  writeFileSync(file, "not an executable");
  withEnvironment(t, { AGENT_CONNECTOR_MUSE_EXE: undefined, PATH: ["\\\\server\\share", "relative", dir].join(delimiter) });
  assert.equal(museCode(), file);
  assert.equal(await entry().locate(new AbortController().signal), file);
  process.env.PATH = join(tmpdir(), randomUUID());
  assert.equal(museCode(), undefined);
  const f = sample(t);
  await assert.rejects(inspectClient(f.db, entry(), f.signal.signal, undefined, f.checks), /unavailable/);
  assert.deepEqual(f.counts, { layout: 0, stage: 0, runs: 0 });
  process.env.AGENT_CONNECTOR_MUSE_EXE = "C:\\mock\\other.exe";
  assert.equal(museCode(), "C:\\mock\\other.exe");
  // An override naming another binary is refused before any measurement.
  await assert.rejects(inspectClient(f.db, entry(), f.signal.signal, undefined, f.checks), /unavailable/);
  assert.deepEqual(f.counts, { layout: 0, stage: 0, runs: 0 });
});
