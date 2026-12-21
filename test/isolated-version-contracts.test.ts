import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { openDb } from "../src/db.ts";
import { Registry } from "../src/registry/registry.ts";
import { inspectClient } from "../src/client-compatibility.ts";
import { DiagnosticLifecycle } from "../src/diagnostics.ts";
import { versionFixture } from "./fixtures/version-client.ts";

function fixture(t: TestContext, channel: string) {
  const db = openDb(":memory:");
  t.after(() => db.close());
  const registry = new Registry(db);
  const { adapter, checks, machine } = versionFixture(channel, "");
  async function check(output: string, letter: string) {
    machine.output = output;
    machine.sha = letter.repeat(64);
    const report = await inspectClient(db, adapter, new AbortController().signal, machine.sha, checks);
    return report.isolatedVersion;
  }
  return { registry, check };
}

test("Codex isolated versions keep numeric prerelease order, then stable, without replay", async (t) => {
  const { registry, check } = fixture(t, "codex-native");
  const verify = (version: string, letter: string) => check("codex-cli " + version, letter);
  assert.equal(await verify("0.179.0-alpha.5.1", "a"), "0.179.0-alpha.5.1");
  assert.equal(await verify("0.179.0-alpha.5.10", "b"), "0.179.0-alpha.5.10");
  await assert.rejects(verify("0.179.0-alpha.5.2", "c"), /review/);
  await assert.rejects(verify("0.179.0-alpha.5", "d"), /review/);
  await assert.rejects(verify("0.179.0-alpha.5.10", "e"), /review/);
  assert.equal(await verify("0.179.0", "f"), "0.179.0");
  await assert.rejects(verify("0.179.0-alpha.6", "b"), /review/);
  assert.equal(await verify("0.180.0-alpha.1", "c"), "0.180.0-alpha.1");
  assert.equal(registry.list({ kind: "account" }).length, 0);
});

test("Grok build metadata is bound to evidence but does not order a repack", async (t) => {
  const { registry, check } = fixture(t, "grok-standalone");
  const first = "grok 1.0.106 (f5c6f2a85b5a)";
  assert.equal(await check(first, "a"), "1.0.106+f5c6f2a85b5a");
  await assert.rejects(check("grok 1.0.106 (000000000000)", "a"), /review/);
  await assert.rejects(check("grok 1.0.106", "a"), /review/);
  await assert.rejects(check("grok 1.0.106 (ffffffffffff)", "b"), /review/);
  await assert.rejects(check(first, "b"), /review/);
  assert.equal(await check("grok 1.0.107 (000000000000)", "c"), "1.0.107+000000000000");
  const rows = registry.list({ kind: "route-capability" }).filter((q) => q.scope.harness === "grok-native/version");
  assert.deepEqual(rows.map((q) => q.scope.harnessVersion).sort(), ["1.0.106+f5c6f2a85b5a", "1.0.107+000000000000"]);
});

test("malformed, extra or crossed suffixes remain unqualified", async (t) => {
  const codex = fixture(t, "codex-native"),
    grok = fixture(t, "grok-standalone");
  for (const suffix of ["-alpha.01", "-alpha.1.02", "-alpha.1.2.3", "-alpha.1000000000", "-beta.1", " (f5c6f2a85b5a)", "-alpha.1\nextra"]) {
    await assert.rejects(codex.check("codex-cli 1.0.0" + suffix, "a"));
  }
  for (const suffix of ["-alpha.1", " (123)", " (f5c6f2a85b5g)", " (f5c6f2a85b5a) more", "+f5c6f2a85b5a"]) {
    await assert.rejects(grok.check("grok 1.0.0" + suffix, "b"));
  }
  for (const { registry } of [codex, grok]) assert.ok(registry.list({ kind: "route-capability" }).every((q) => q.scope.harness?.endsWith("/image")));
});

test("an isolated release label cannot enter an automatic diagnostic", async (t) => {
  const db = openDb(":memory:");
  t.after(() => db.close());
  const lifecycle = new DiagnosticLifecycle(db);
  for (const harnessVersion of ["0.179.0-alpha.5.1", "1.0.106+f5c6f2a85b5a"]) {
    await assert.rejects(
      lifecycle.refresh({
        profile: {
          provider: "fixture",
          harness: "native",
          installation: "slot",
          id: "fixture",
          harnessVersion,
          build: "b".repeat(64),
          installationIdentity: "file",
          configuration: "empty",
          executionEnvironment: "local",
          destination: "local",
          disclosure: "none",
        },
        current: () => true,
        checks: [{ operation: "account-status", contract: "status/1", run: async () => assert.fail() }],
      }),
      /Unrecognized version/,
    );
  }
});
