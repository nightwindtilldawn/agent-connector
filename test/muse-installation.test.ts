import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { clientAdapters } from "../src/agents/client-adapters.ts";
import { Billing } from "../src/billing.ts";
import { inspectClient } from "../src/client-compatibility.ts";
import { openDb } from "../src/db.ts";
import { profileQuery } from "../src/execution-profile.ts";
import { coreCapabilities } from "../src/execution-profile-types.ts";
import { Integrations } from "../src/messaging/integration.ts";
import { canonicalPath } from "../src/messaging/projects.ts";
import { museFixtureDestination, musePipeSession } from "../src/muse-native-session.ts";
import { clientView } from "../src/registry/client-view.ts";
import { Registry } from "../src/registry/registry.ts";
import { LaunchSlot } from "../src/session-launcher.ts";
import { installationState, offlineState } from "../web/src/registry-view.ts";
import { sample } from "./fixtures/sample-client.ts";

// What Settings receives about a Muse Code installation, from the shared lifecycle and the
// Registry only. Synthetic files and a synthetic signer. Nothing looks for an installed client.
const channel = "muse-native";
const entry = () => clientAdapters.find((a) => a.channel === channel)!;
const path = "C:\\mock\\muse.exe";

function machine(t: TestContext) {
  const f = sample(t);
  f.machine.file = path;
  f.machine.publisher = "Meta Platforms, Inc.";
  const located = { file: path as string | undefined };
  const adapter = { ...entry(), locate: async () => located.file };
  const shown = (now = Date.now()) => {
    const view = clientView(f.registry, now);
    return {
      view,
      installations: view.installations.filter((i) => i.harness.startsWith(channel + "/")),
      checks: view.checks.filter((c) => c.harness.startsWith(channel + "/")),
    };
  };
  return { ...f, located, adapter, shown, inspect: (checks = f.checks) => inspectClient(f.db, adapter, f.signal.signal, undefined, checks) };
}

test("Settings has nothing to show for a Muse Code that was never found, and shows one that disappeared as unverified", async (t) => {
  const f = machine(t);
  f.located.file = undefined;
  await assert.rejects(f.inspect(), /unavailable/);
  assert.deepEqual(f.shown().installations, []);
  assert.deepEqual(f.shown().checks, []);
  assert.deepEqual(f.counts, { layout: 0, stage: 0, runs: 0 });
  f.located.file = path;
  await f.inspect();
  assert.equal(f.shown().installations[0].state, "recorded");
  f.located.file = undefined;
  await assert.rejects(f.inspect(), /unavailable/);
  const [gone] = f.shown().installations;
  assert.equal(installationState(gone, Date.now()), "retired");
  // The retired record keeps no fingerprint or build that a later file could match.
  assert.equal(gone.fingerprint, undefined);
  assert.equal(gone.build, undefined);
  assert.equal(f.counts.runs, 0);
});

test("a signed x64 Muse Code is shown as recorded with both file checks passed, by hashes only", async (t) => {
  const f = machine(t);
  const report = await f.inspect();
  assert.equal(report.executable, path);
  assert.equal(report.imageX64, true);
  assert.equal(report.stageIntegrity, true);
  const { view, installations, checks } = f.shown();
  assert.equal(installations.length, 1);
  assert.equal(installations[0].harness, channel + "/image");
  assert.equal(installationState(installations[0], Date.now()), "recorded");
  assert.equal(installations[0].version, "unreported");
  assert.equal(installations[0].build, report.sha256);
  assert.deepEqual(checks.map((c) => [c.operation, offlineState(c, Date.now())]).sort(), [
    ["image-x64", "passed"],
    ["stage-integrity", "passed"],
  ]);
  // The page receives one-way identities. The location and the signer stay in the operator's report.
  assert.doesNotMatch(JSON.stringify(view), /mock|muse\.exe|Meta Platforms/);
  // A pass is shown for a week, then as expired. Neither is a permission.
  const later = Date.now() + 8 * 86_400_000;
  assert.deepEqual(new Set(f.shown(later).checks.map((c) => offlineState(c, later))), new Set(["expired"]));
  assert.equal(f.counts.runs, 0);
  assert.equal(f.registry.list({ kind: "account" }).length, 0);
});

test("an image that is not x64, or a copy that does not match, is shown as a failed check and never as a missing client", async (t) => {
  const f = machine(t);
  const report = await f.inspect({ ...f.checks, layout: async () => false });
  assert.equal(report.imageX64, false);
  assert.equal(f.shown().installations[0].state, "recorded");
  assert.deepEqual(
    f
      .shown()
      .checks.map((c) => [c.operation, c.state])
      .sort(),
    [
      ["image-x64", "failed"],
      ["stage-integrity", "passed"],
    ],
  );
  const g = machine(t);
  g.machine.stage = false;
  assert.equal((await g.inspect()).stageIntegrity, false);
  assert.deepEqual(
    g
      .shown()
      .checks.map((c) => [c.operation, c.state])
      .sort(),
    [
      ["image-x64", "passed"],
      ["stage-integrity", "failed"],
    ],
  );
});

test("another signer's file named muse.exe is never recorded, and a replaced image is a new installation", async (t) => {
  const f = machine(t);
  f.machine.publisher = "Example";
  await assert.rejects(f.inspect(), /Unverified/);
  assert.deepEqual(f.shown().installations, []);
  f.machine.publisher = "Meta Platforms, Inc.";
  const first = await f.inspect();
  const before = f.shown().installations[0];
  f.machine.id = "replacement";
  f.machine.sha = "e".repeat(64);
  const second = await f.inspect();
  const after = f.shown().installations[0];
  assert.notEqual(second.identity, first.identity);
  assert.equal(after.slot, before.slot);
  assert.notEqual(after.fingerprint, before.fingerprint);
  assert.equal(after.build, "e".repeat(64));
  // The earlier image's passes belong to its own check profile and are not carried over.
  const subjects = f.shown().checks.map((c) => c.subject);
  assert.equal(new Set(subjects).size, subjects.length);
  assert.equal(subjects.length, 4);
});

test("the real signature check refuses an unsigned file named muse.exe without running it", {
  skip: process.platform !== "win32" || process.arch !== "x64",
}, async (t) => {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "muse-unsigned-")));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "muse.exe");
  writeFileSync(file, "synthetic file, not a program");
  const db = openDb(":memory:");
  t.after(() => db.close());
  const registry = new Registry(db);
  // The measuring helper ends without a report for a file Windows cannot verify.
  await assert.rejects(inspectClient(db, { ...entry(), locate: async () => file }, AbortSignal.timeout(60_000)), /Image verification unavailable/);
  assert.deepEqual(clientView(registry).installations, []);
  assert.deepEqual(clientView(registry).checks, []);
  assert.equal(registry.list({ kind: "route-capability" }).length, 0);
});

// The launcher card is the only place a qualified client appears. Its descriptor is bound to one
// measured image, so the page shows another image, or the passive file checks, as unqualified.
test("the launcher card shows a present client as unqualified until its five operations are recorded, and file checks never qualify it", async (t) => {
  const f = machine(t);
  const report = await f.inspect();
  const workspace = canonicalPath(mkdtempSync(join(tmpdir(), "muse-card-")))!;
  t.after(() => rmSync(workspace, { recursive: true, force: true }));
  const billing = new Billing(f.db);
  const card = (installationIdentity: string, build: string) =>
    musePipeSession(
      {
        db: f.db,
        registry: f.registry,
        integrations: new Integrations({ billing }),
        slot: new LaunchSlot(),
        changed() {},
        identity: {
          account: "offline-example",
          tenant: "personal",
          signIn: "synthetic",
          workspace,
          model: "muse-test-1",
          configuration: "Windows x64 · MSP text v1 · fresh private pipes",
          installationIdentity,
          build,
          destination: museFixtureDestination,
        },
      },
      { read: () => undefined, authenticated: () => false },
      {
        installation: "Synthetic installation",
        harness: "Windows native MSP fixture",
        disclosure: "View only.",
        home: workspace,
        open: async () => assert.fail("The card never starts a process."),
        stop: async () => {},
      },
    );
  const first = card(report.identity, report.sha256);
  const qualification = (c: typeof first) => Object.values(c.launcher.view(true).profile!.capabilities).map((v) => v.qualification);
  // Present, both file checks passed, nothing recorded for the launcher: unqualified.
  assert.deepEqual(new Set(f.shown().checks.map((c) => c.state)), new Set(["passed"]));
  assert.deepEqual(new Set(qualification(first)), new Set(["unknown"]));
  assert.equal(first.launcher.view(true).profile!.build, report.sha256);
  assert.equal(first.launcher.view(true).session, null);
  // Present and qualified: a reviewed result for each operation of this exact descriptor.
  const operations = [...coreCapabilities, "billing"] as const;
  for (const operation of operations)
    f.registry.observe({ ...profileQuery(first.descriptor, operation), value: true, source: { kind: "qualification", id: "fixture" } });
  const shown = first.launcher.view(true).profile!;
  assert.deepEqual(
    operations.map((k) => shown.capabilities[k].qualification),
    operations.map(() => "confirmed"),
  );
  // Qualified is not trusted: the owner's decision and the billing override are still separate.
  assert.equal(shown.consented, false);
  assert.equal(billing.providerReady("muse", first.launcher.billing), false);
  // A replaced image is a different descriptor, and none of the first one's results appear on it.
  f.machine.id = "replacement";
  f.machine.sha = "e".repeat(64);
  const replaced = await f.inspect();
  const second = card(replaced.identity, replaced.sha256);
  assert.notEqual(second.descriptor.installationIdentity, first.descriptor.installationIdentity);
  assert.deepEqual(new Set(qualification(second)), new Set(["unknown"]));
  assert.equal(f.counts.runs, 0);
});
