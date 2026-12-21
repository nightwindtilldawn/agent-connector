import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { clientAdapters } from "../src/agents/client-adapters.ts";
import { inspectClient, type ClientAdapter, type OfflineChecks } from "../src/client-compatibility.ts";
import { openDb } from "../src/db.ts";
import { DiagnosticLifecycle, installationQuery } from "../src/diagnostics.ts";
import { Registry } from "../src/registry/registry.ts";

function fixture(t: TestContext) {
  const db = openDb(":memory:");
  t.after(() => db.close());
  const registry = new Registry(db);
  const signal = new AbortController().signal;
  function client(channel: string, prefix: string) {
    const entry = clientAdapters.find((a) => a.channel === channel);
    assert.ok(entry?.version);
    const adapter: ClientAdapter = { ...entry, locate: async () => "C:\\fixture\\" + entry.binary };
    const machine = { sha: "a".repeat(64), output: prefix + " 1.0.0", probes: 0 };
    const checks: OfflineChecks = {
      parent: () => ({ id: "dir", current: () => true }),
      measure: async (exe, use) =>
        use({ exe, sha256: machine.sha, identity: "file", current: () => true, version: "", publisher: adapter.publisher, product: "" }),
      layout: async () => true,
      stage: async () => true,
      probe: async () => {
        machine.probes++;
        return { code: 0, output: machine.output };
      },
    };
    const scan = (digest?: string) => inspectClient(db, adapter, signal, digest, checks);
    const version = () => scan(machine.sha);
    const inventory = () =>
      JSON.parse(String(registry.resolve(installationQuery({ provider: adapter.provider, harness: channel + "/version", installation: channel })).value));
    const opposeStage = () => {
      const query = registry
        .list({ kind: "route-capability" })
        .find((q) => q.scope?.harness === channel + "/image" && registry.history(q)[0].source.id === "isolated/stage-integrity/1");
      assert.ok(query);
      registry.observe({ ...query, value: false, source: { kind: "qualification", id: "independent-denial" } });
    };
    return { machine, checks, scan, version, inventory, opposeStage };
  }
  return { db, registry, codex: client("codex-native", "codex-cli"), grok: client("grok-native", "grok") };
}

test("identical digests cannot share version formats, staging conflicts or grants across providers", async (t) => {
  const { codex, grok, registry } = fixture(t);
  assert.equal(codex.machine.sha, grok.machine.sha);
  const output = grok.machine.output;
  grok.machine.output = codex.machine.output;
  codex.machine.output = output;
  await assert.rejects(grok.version());
  await assert.rejects(codex.version());
  grok.opposeStage();
  codex.machine.output = "codex-cli 1.0.0";
  grok.machine.output = output;
  assert.equal((await grok.scan()).stageIntegrity, false);
  await assert.rejects(grok.version());
  assert.equal(grok.machine.probes, 1);
  assert.equal((await codex.version()).isolatedVersion, "1.0.0");
  assert.equal(registry.list({ kind: "account" }).length, 0);
  assert.deepEqual(
    registry
      .list({ kind: "route-capability" })
      .map((q) => registry.history(q)[0].source.id)
      .sort(),
    ["isolated/image-x64/1", "isolated/image-x64/1", "isolated/isolated-version/1", "isolated/stage-integrity/1", "isolated/stage-integrity/1"],
  );
});

test("a metadata-free upgrade preserves its version floor across rollback, repack and restoration", async (t) => {
  const { grok, registry } = fixture(t);
  assert.equal((await grok.version()).isolatedVersion, "1.0.0");
  const initial = grok.machine.sha;
  const upgrade = "b".repeat(64);
  grok.machine.sha = upgrade;
  grok.machine.output = "grok 2.0.0";
  assert.equal((await grok.version()).isolatedVersion, "2.0.0");
  const before = grok.inventory();
  grok.machine.sha = initial;
  grok.machine.output = "grok 1.0.0";
  await assert.rejects(grok.version(), /review/);
  grok.machine.sha = "c".repeat(64);
  grok.machine.output = "grok 2.0.0";
  await assert.rejects(grok.version(), /review/);
  assert.equal(grok.inventory().version, "2.0.0");
  assert.equal(grok.inventory().build, upgrade);
  assert.equal(grok.inventory().fingerprint, "");
  grok.machine.sha = upgrade;
  assert.equal((await grok.version()).isolatedVersion, "2.0.0");
  assert.notEqual(grok.inventory().generation, before.generation);
  assert.equal(registry.list({ kind: "route-capability" }).filter((q) => q.scope?.harness === "grok-native/version").length, 3);
});

test("a staging conflict during an isolated check blocks publication of the version", async (t) => {
  const { codex, registry } = fixture(t);
  const probe = codex.checks.probe;
  codex.checks.probe = async (...args) => {
    const result = await probe(...args);
    codex.opposeStage();
    return result;
  };
  await assert.rejects(codex.version());
  assert.equal(codex.machine.probes, 1);
  assert.equal(codex.inventory().fingerprint, "");
  assert.ok(registry.list({ kind: "route-capability" }).every((q) => q.scope?.harness === "codex-native/image"));
});

test("a numeric release cannot mix an isolated version check with account or quota permissions", async (t) => {
  const { db, registry } = fixture(t);
  const lifecycle = new DiagnosticLifecycle(db);
  let calls = 0;
  const run = async () => {
    calls++;
    return true;
  };
  for (const harness of ["fixture/version", "fixture/image", "fixture"]) {
    for (const operation of ["account-status", "quota-read"] as const) {
      await assert.rejects(
        lifecycle.refresh({
          profile: {
            provider: "fixture",
            harness,
            installation: "slot",
            id: "fixture",
            harnessVersion: "2.0.0",
            build: "a".repeat(64),
            installationIdentity: "file",
            executionEnvironment: "local",
            configuration: "empty",
            destination: "fixture",
            disclosure: "none",
          },
          current: () => true,
          checks: [
            { operation: "isolated-version", contract: "version/1", run },
            { operation, contract: "fixture/1", run },
          ],
        }),
      );
    }
  }
  assert.equal(calls, 0);
  assert.equal(registry.list({ kind: "route-capability" }).length, 0);
});
