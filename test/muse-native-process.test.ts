import assert from "node:assert/strict";
import type { ChildProcess } from "node:child_process";
import { channel } from "node:diagnostics_channel";
import { appendFileSync, copyFileSync, existsSync, mkdirSync, readdirSync, renameSync } from "node:fs";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { Billing } from "../src/billing.ts";
import { openDb } from "../src/db.ts";
import { profileQuery, type ProfileOperation } from "../src/execution-profile.ts";
import { coreCapabilities } from "../src/execution-profile-types.ts";
import { fileSha256 } from "../src/knowledge/qualified-builds.ts";
import { Integrations } from "../src/messaging/integration.ts";
import { MspClient } from "../src/msp-client.ts";
import { MUSE_SERVE, museData, museEnvironment, museProcessPipes, type MuseApproval } from "../src/muse-native-process.ts";
import { Registry } from "../src/registry/registry.ts";
import { LaunchSlot } from "../src/session-launcher.ts";
import { prepareNativeMuseFixture } from "./fixtures/native-muse.ts";

// A local test program stands in for the host. Nothing here locates, installs or starts Muse Code.
const windows = { skip: process.platform !== "win32" || process.arch !== "x64" };
const delegated = { mode: "provider", monthlyCents: 0, taskCents: 0, sources: [], stopPercent: 80 };
async function until(ok: () => boolean) {
  const end = Date.now() + 8000;
  while (!ok()) {
    if (Date.now() > end) assert.fail("Native process event timed out.");
    await delay(20);
  }
}
/** Folders where a job helper was compiled, and folders where one was started. */
function watchJobs(t: TestContext) {
  const jobs: string[] = [],
    preparing: string[] = [];
  const hooks: { staging?: () => void } = {};
  const events = channel("child_process");
  const capture = (event: unknown) => {
    const child = (event as { process: ChildProcess }).process;
    child.once("spawn", () => {
      if (child.spawnfile.endsWith("grok-job.exe")) jobs.push(dirname(child.spawnfile));
      const output = child.spawnargs.find((a) => a.startsWith("/out:") && a.endsWith("grok-job.exe"));
      if (output) {
        preparing.push(dirname(output.slice(5)));
        hooks.staging?.();
      }
    });
  };
  events.subscribe(capture);
  t.after(() => events.unsubscribe(capture));
  return { jobs, preparing, hooks };
}
async function setup(t: TestContext, startTimeoutMs?: number) {
  const f = await prepareNativeMuseFixture();
  const db = openDb(":memory:");
  const registry = new Registry(db),
    billing = new Billing(db),
    integrations = new Integrations({ billing });
  const watched = watchJobs(t);
  const { launcher, descriptor } = f.launcher(
    { db, registry, integrations, slot: new LaunchSlot(), changed() {} },
    {
      read: () => ({ ...f.identity, at: Date.now(), expires: Date.now() + 5000, authentication: "native", alternateCredentials: false }),
      authenticated: (_, id) => /^[0-9a-f-]{36}$/.test(id),
    },
    startTimeoutMs,
  );
  t.after(async () => {
    await launcher.shutdown();
    await f.dispose();
    db.close();
  });
  const observe = (operation: ProfileOperation, value = true, target = descriptor) =>
    registry.observe({ ...profileQuery(target, operation), value, source: { kind: "qualification", id: "fixture" } });
  const qualify = () => {
    for (const capability of [...coreCapabilities, "billing" as const]) observe(capability);
  };
  const revision = () => launcher.view(true).profile!.revision!;
  const consent = () =>
    launcher.decide({ accept: true, revision: revision(), options: { collaboration: false, gracefulRecovery: false, crashRecovery: false } });
  const targets = [{ id: launcher.info.id, billing: launcher.billing }];
  const override = (provider = "muse", enable = true, list = targets) =>
    billing.change(
      { kind: "user" },
      { provider, revision: billing.view(list).revision, ...(enable ? { rule: delegated, acceptProviderBilling: true } : { rule: null }) },
      list,
    );
  async function open() {
    await launcher.open(f.identity.workspace, revision());
    const route = integrations.get("muse-managed")!;
    const id = route.workbench!.list!(1)[0].sessionId;
    const last = () => route.workbench!.conversation!(id, 20)?.at(-1)?.text;
    const idle = () => route.workbench!.list!(1)[0]?.state === "idle";
    return {
      route,
      id,
      idle,
      last,
      send: (text: string) => route.replies!.send(id, text),
      async ask(text: string) {
        assert.ok("id" in (await route.replies!.send(id, text)), text);
        await until(() => idle() && last() !== text);
        return last();
      },
    };
  }
  /** Both owner decisions and the Registry evidence the launcher requires. */
  const ready = async () => {
    qualify();
    assert.equal(override(), undefined);
    await consent();
  };
  return { ...f, ...watched, db, registry, billing, integrations, launcher, descriptor, observe, qualify, consent, override, open, ready, targets };
}

test("the Windows host process requires both decisions, streams owner replies, cancels and closes the whole job", windows, async (t) => {
  const f = await setup(t);
  f.qualify();
  await assert.rejects(f.open(), /Review/);
  await f.consent();
  await assert.rejects(f.open(), /Provider Managed/);
  assert.equal(f.preparing.length, 0);
  assert.equal(f.override(), undefined);
  await f.consent();
  const { route, id, send, ask, idle, last } = await f.open();
  for (const key of ["delivery", "sessions", "identity", "tools"] as const) assert.equal(route[key], undefined);
  assert.equal(await ask("ping"), "first second");
  // The whole command line, the working folder and the staged copy.
  assert.equal(await ask("args"), MUSE_SERVE.join(" "));
  assert.equal(await ask("cwd"), f.identity.workspace);
  assert.equal(await ask("image"), "client.exe");
  assert.ok("id" in (await send("pause")));
  await until(() => last() === "waiting");
  assert.ok("error" in (await send("ping")));
  const cancel = await route.interrupt!.request(id);
  assert.ok("id" in cancel);
  await until(() => route.interrupt!.status(id, cancel.id)?.state === "stopped" && idle());
  assert.match((await ask("child")) ?? "", /^\d+$/);
  assert.equal(f.jobs.length, 1);
  assert.ok(existsSync(join(f.jobs[0], "child.lock")));
  await f.launcher.close();
  // The descendant held a lock in the launch folder. Removing the folder proves the whole job ended.
  assert.ok(!existsSync(f.jobs[0]));
  assert.equal(f.integrations.get("muse-managed"), undefined);
  assert.equal(f.launcher.view(true).profile?.consented, false);
  assert.ok(existsSync(f.login));
});

test("the host gets fourteen explicit variables and four the process launcher fills in, never a provider or engine variable", windows, async (t) => {
  const home = "C:\\private\\home";
  assert.deepEqual(Object.keys(museEnvironment(home, "C:\\scratch")).sort(), [
    "APPDATA",
    "HOME",
    "HOMEDRIVE",
    "HOMEPATH",
    "LOCALAPPDATA",
    "MUSE_HOME",
    "PATH",
    "SystemRoot",
    "TEMP",
    "TMP",
    "USERPROFILE",
    "WINDIR",
    "XDG_CONFIG_HOME",
    "XDG_DATA_HOME",
  ]);
  assert.equal(museEnvironment(home, "C:\\scratch").MUSE_HOME, museData(home));
  assert.equal(museEnvironment(home, "C:\\scratch").PATH, join(process.env.SystemRoot!, "System32"));
  // Synthetic values that must never reach the host: a key, an endpoint, a proxy, a profile override and an engine variable.
  const planted = {
    META_API_KEY: "synthetic",
    MUSE_API_BASE_URL: "http://127.0.0.1:9",
    HTTPS_PROXY: "http://127.0.0.1:9",
    MUSE_CONFIG: "C:\\other",
    AGENT_CONNECTOR_SYNTHETIC: "synthetic",
  };
  for (const [name, value] of Object.entries(planted)) process.env[name] = value;
  t.after(() => {
    for (const name of Object.keys(planted)) delete process.env[name];
  });
  const f = await setup(t);
  await f.ready();
  const { ask } = await f.open();
  const names = ((await ask("env")) ?? "").split("|");
  for (const name of Object.keys(planted)) assert.equal(names.includes(name), false, name);
  // Every explicit entry arrives. Node's Windows process launcher copies these four from the engine's
  // own environment when a map leaves them out. Any other name fails here.
  const explicit = Object.keys(museEnvironment(home, "C:\\scratch")).map((n) => n.toUpperCase());
  const filledIn = ["LOGONSERVER", "SYSTEMDRIVE", "USERDOMAIN", "USERNAME"];
  assert.equal(explicit.length, 14);
  assert.deepEqual(
    explicit.filter((name) => !names.includes(name)),
    [],
  );
  assert.deepEqual(
    names.filter((name) => !explicit.includes(name) && !filledIn.includes(name)),
    [],
  );
  assert.deepEqual(
    names.filter((name) => /^(META|AGENT_CONNECTOR)_|KEY|TOKEN|PROXY|^MUSE_(?!HOME$)/.test(name)),
    [],
  );
  // Nothing was written beside the synthetic sign-in, and the launch folder is not inside the profile or the workspace.
  assert.deepEqual(readdirSync(f.data), ["synthetic-login"]);
  assert.deepEqual(readdirSync(f.identity.workspace), []);
  assert.equal(f.jobs[0].startsWith(f.root), false);
});

for (const mode of ["other-home", "exit", "garbage", "silent", "other-account", "signed-out"]) {
  test("a host that fails its start never becomes a session and leaves nothing running: " + mode, windows, async (t) => {
    const f = await setup(t, mode === "silent" ? 4000 : undefined);
    await f.mode(mode);
    await f.ready();
    const started = Date.now();
    await assert.rejects(f.open(), /unconfirmed/);
    // A silent host is stopped by the start timeout, well before the handshake's own deadline.
    if (mode === "silent") assert.ok(Date.now() - started < 12_000);
    assert.equal(f.integrations.get("muse-managed"), undefined);
    await f.launcher.close().catch(() => {});
    assert.equal(f.preparing.length, 1);
    await until(() => !existsSync(f.preparing[0]));
    assert.equal(f.launcher.view(true).profile?.consented, false);
    await assert.rejects(f.open(), /Review/);
  });
}

test("an account change during a turn stops the host process, removes the launch folder and retires consent", windows, async (t) => {
  const f = await setup(t);
  await f.ready();
  const { ask, send, route, id } = await f.open();
  assert.equal(await ask("ping"), "first second");
  assert.ok("id" in (await send("account")));
  await until(() => !existsSync(f.jobs[0]));
  assert.equal(f.jobs.length, 1);
  assert.notEqual(route.workbench!.list!(1, id)[0]?.state, "running");
  assert.ok("error" in (await send("ping")));
  assert.equal(f.launcher.view(true).session?.state, "closed");
  assert.equal(f.launcher.view(true).recovery, undefined);
  assert.equal(f.launcher.view(true).profile?.consented, false);
  await assert.rejects(f.open(), /Review/);
  await f.launcher.close();
});

test("an unexpected exit closes the session, ends a descendant, retires consent and offers no recovery", windows, async (t) => {
  const f = await setup(t);
  await f.ready();
  const { ask, send } = await f.open();
  await ask("child");
  assert.ok(existsSync(join(f.jobs[0], "child.lock")));
  await send("crash");
  await until(() => !existsSync(f.jobs[0]));
  assert.equal(f.launcher.view(true).session?.state, "closed");
  assert.equal(f.launcher.view(true).recovery, undefined);
  assert.equal(f.launcher.view(true).profile?.consented, false);
  await assert.rejects(f.open(), /Review/);
  await f.launcher.close();
});

test("an upgraded or replaced installation cannot reuse the qualification, even with the same bytes", windows, async (t) => {
  const replaced = await setup(t);
  await replaced.ready();
  renameSync(replaced.executable, replaced.executable + ".old");
  copyFileSync(replaced.executable + ".old", replaced.executable);
  await assert.rejects(replaced.open());
  assert.equal(replaced.preparing.length, 0);

  const upgraded = await setup(t);
  await upgraded.ready();
  appendFileSync(upgraded.executable, "\0");
  await assert.rejects(upgraded.open());
  assert.equal(upgraded.preparing.length, 0);
  assert.equal(upgraded.jobs.length, 0);

  // An image that changes after the launch was admitted is caught on the staged copy, before anything starts.
  const swapped = await setup(t);
  const context = { key: {} as never, signal: new AbortController().signal, promptWindowMs: 30_000, current: () => true, disconnected() {} };
  const pipes = museProcessPipes(
    { executable: swapped.executable, home: swapped.home, build: "0".repeat(64), current: () => true, kind: "windows-fixture" },
    swapped.identity.workspace,
  );
  await assert.rejects(pipes.open(context), /build changed/);
  assert.equal(swapped.jobs.length, 0);
  await pipes.stop();
  assert.ok(!existsSync(swapped.preparing[0]));
});

test("revoked authority stops the running host: sign-in, billing and qualification", windows, async (t) => {
  const signIn = await setup(t);
  await signIn.ready();
  const first = await signIn.open();
  renameSync(signIn.login, signIn.login + ".old");
  copyFileSync(signIn.login + ".old", signIn.login);
  assert.ok("error" in (await first.send("ping")));
  await until(() => !existsSync(signIn.jobs[0]));
  assert.equal(signIn.launcher.view(true).profile?.consented, false);

  const billing = await setup(t);
  await billing.ready();
  const second = await billing.open();
  assert.equal(billing.override("muse", false), undefined);
  assert.ok("error" in (await second.send("ping")));
  await until(() => !existsSync(billing.jobs[0]));
  // Putting the override back does not revive the session or the consent.
  assert.equal(billing.override(), undefined);
  assert.equal(
    billing.integrations
      .get("muse-managed")
      ?.workbench?.list?.(1)
      .some((row) => row.reachable) ?? false,
    false,
  );
  await assert.rejects(billing.open(), /Review/);

  const evidence = await setup(t);
  await evidence.ready();
  const third = await evidence.open();
  evidence.observe("message", false);
  assert.ok("error" in (await third.send("ping")));
  await until(() => !existsSync(evidence.jobs[0]));

  // Withdrawing during staging: nothing starts and the partial launch folder is removed.
  const staging = await setup(t);
  await staging.ready();
  let closing: Promise<void> | undefined;
  staging.hooks.staging = () => {
    closing = staging.launcher.close();
  };
  await assert.rejects(staging.open());
  await closing;
  assert.equal(staging.jobs.length, 0);
  assert.ok(!existsSync(staging.preparing[0]));
});

test("file checks, a version result and another route's evidence or billing never open the process", windows, async (t) => {
  const f = await setup(t);
  const refused = async (pattern: RegExp) => {
    await assert.rejects(f.consent().then(f.open), pattern);
    assert.equal(f.preparing.length, 0);
  };
  assert.equal(f.override(), undefined);
  // Every passive or signed-out result, recorded as true for this exact profile.
  for (const operation of ["image-x64", "stage-integrity", "isolated-version", "account-status", "quota-read", "hosted-execution"] as const)
    f.observe(operation);
  await refused(/Review|qualif/i);
  // The optional capabilities without the core ones.
  for (const operation of ["collaboration", "gracefulRecovery", "crashRecovery"] as const) f.observe(operation);
  await refused(/Review|qualif/i);
  // Full evidence for the in-memory route, and for this route under another provider's name.
  for (const other of [
    { ...f.descriptor, id: "muse-provider-check", destination: "In-memory MSP responder" },
    { ...f.descriptor, provider: "Grok Build" },
    { ...f.descriptor, build: "0".repeat(64) },
  ])
    for (const capability of [...coreCapabilities, "billing" as const]) f.observe(capability, true, other);
  await refused(/Review|qualif/i);
  // Core evidence without billing evidence.
  for (const capability of coreCapabilities) f.observe(capability);
  await refused(/Review|qualif|unconfirmed/i);
  f.observe("billing");
  // Another provider's override is not this provider's.
  assert.equal(f.override("muse", false), undefined);
  const grok = [{ id: "grok-check", billing: { provider: "grok", providerManaged: true as const, ownerLaunch: true as const } }];
  assert.equal(f.override("grok", true, grok), undefined);
  await refused(/Provider Managed/);
  assert.equal(f.jobs.length, 0);
});

test("only a test program starts without an approval, and an approval opens only its exact image, folders and build", windows, async (t) => {
  const f = await setup(t);
  const build = f.identity.build;
  const workspace = f.identity.workspace;
  const context = { key: {} as never, signal: new AbortController().signal, promptWindowMs: 30_000, current: () => true, disconnected() {} };
  // A stand-in for an installed client: the same test program under the installed file name, in a disposable folder.
  const folder = join(f.root, "installed");
  mkdirSync(folder);
  const installation = join(folder, "muse.exe");
  copyFileSync(f.executable, installation);
  assert.equal(await fileSha256(installation), build);
  const approval: MuseApproval = { installation, home: f.home, workspace, build, expires: Date.now() + 60_000 };
  const base = { executable: installation, home: f.home, build, current: () => true, kind: "installed" as const };
  const refusals = {
    "an installed image as a fixture": { ...base, kind: "windows-fixture" as const },
    "a fixture that carries an approval": { ...base, executable: f.executable, kind: "windows-fixture" as const, approval },
    "an installed image without an approval": base,
    "an expired approval": { ...base, approval: { ...approval, expires: Date.now() - 1 } },
    "an approval without an expiry": { ...base, approval: { ...approval, expires: Number.POSITIVE_INFINITY } },
    "an approval for another image": { ...base, approval: { ...approval, installation: f.executable } },
    "an approval for another build": { ...base, approval: { ...approval, build: "0".repeat(64) } },
    "an approval for another home": { ...base, approval: { ...approval, home: f.root } },
    "an approval for another workspace": { ...base, approval: { ...approval, workspace: f.root } },
    "an approved image under another file name": { ...base, executable: f.executable, approval: { ...approval, installation: f.executable } },
  };
  for (const [name, installed] of Object.entries(refusals)) {
    const pipes = museProcessPipes(installed, workspace);
    await assert.rejects(pipes.open(context), /execution is disabled/, name);
    await pipes.stop();
  }
  // Authority that was withdrawn before the launch, or by the caller's own check.
  await assert.rejects(museProcessPipes({ ...base, approval, current: () => false }, workspace).open(context), /authority changed/);
  await assert.rejects(museProcessPipes({ ...base, approval }, workspace).open({ ...context, current: () => false }), /authority changed/);
  assert.equal(f.preparing.length, 0);
  assert.equal(f.jobs.length, 0);

  // With the exact approval the same path starts the stand-in, and stopping removes it.
  const pipes = museProcessPipes({ ...base, approval }, workspace);
  const { input, output } = await pipes.open(context);
  await assert.rejects(pipes.open(context), /already started/);
  const client = new MspClient(input, output);
  const host = await client.request("initialize", { clientInfo: { name: "agent-connector", version: "0.1.0" } }, 5000);
  assert.equal(host.museHome, pipes.home);
  assert.equal(pipes.home, f.data);
  assert.equal(f.jobs.length, 1);
  assert.ok(existsSync(join(f.jobs[0], "muse.exe")));
  client.close();
  await pipes.stop();
  assert.ok(!existsSync(f.jobs[0]));
});

// One pipes object owns one launch at a time. These call it directly, without the shared launcher
// above it, with the host set to exit at once and every launch folder created in a private folder.
async function direct(t: TestContext) {
  const f = await setup(t);
  await f.mode("exit");
  const launches = join(f.root, "launches");
  mkdirSync(launches);
  const previous = { TEMP: process.env.TEMP, TMP: process.env.TMP };
  process.env.TEMP = process.env.TMP = launches;
  const pipes = museProcessPipes(
    { executable: f.executable, home: f.home, build: f.identity.build, current: f.current, kind: "windows-fixture" },
    f.identity.workspace,
  );
  const lifetime = new AbortController();
  let exited = 0;
  const context = {
    key: {} as never,
    signal: lifetime.signal,
    promptWindowMs: 30_000,
    current: () => true,
    disconnected() {
      exited++;
    },
  };
  return {
    ...f,
    pipes,
    context,
    lifetime,
    exited: () => exited,
    open: () => pipes.open(context),
    folders: () => readdirSync(launches),
    /** Give a launch that should not exist the time a job helper takes to compile and start. */
    quiet: () => delay(2500),
    async release() {
      Object.assign(process.env, previous);
      await pipes.stop().catch(() => {});
    },
  };
}
const outcome = (results: PromiseSettledResult<unknown>[]) => results.map((r) => (r.status === "fulfilled" ? "opened" : String(r.reason.message))).sort();

test("two simultaneous opens are one launch and one refusal, and stop removes the only launch folder", windows, async (t) => {
  const f = await direct(t);
  try {
    assert.deepEqual(outcome(await Promise.allSettled([f.open(), f.open()])), ["Native launch already started.", "opened"]);
    await until(() => f.jobs.length === 1);
    assert.equal(f.folders().length, 1);
    await f.pipes.stop();
    assert.deepEqual(f.folders(), []);
    await f.quiet();
    assert.equal(f.jobs.length, 1);
    assert.deepEqual(f.folders(), []);
  } finally {
    await f.release();
  }
});

test("simultaneous opens that are aborted at once start no host and leave no launch folder", windows, async (t) => {
  const f = await direct(t);
  try {
    const both = [f.open(), f.open()];
    f.lifetime.abort();
    assert.deepEqual(new Set((await Promise.allSettled(both)).map((r) => r.status)), new Set(["rejected"]));
    await f.pipes.stop();
    assert.deepEqual(f.folders(), []);
    await f.quiet();
    assert.equal(f.jobs.length, 0);
    assert.deepEqual(f.folders(), []);
  } finally {
    await f.release();
  }
});

test("a stop that follows an open at once ends the start before it returns, and nothing is started afterwards", windows, async (t) => {
  const f = await direct(t);
  try {
    let settled: string | undefined;
    const pending = f.open().then(
      () => (settled = "opened"),
      (error) => (settled = String(error.message)),
    );
    await f.pipes.stop();
    // The start has ended by the time stop reports success. It cannot spawn a host later.
    assert.equal(settled, "Native startup cancelled.");
    assert.equal(f.jobs.length, 0);
    assert.deepEqual(f.folders(), []);
    await pending;
    await f.quiet();
    assert.equal(f.jobs.length, 0);
    assert.deepEqual(f.folders(), []);
  } finally {
    await f.release();
  }
});

test("a stop during staging waits for it, starts no host and removes the launch folder", windows, async (t) => {
  const f = await direct(t);
  try {
    let settled: string | undefined;
    let stopping: Promise<void> | undefined;
    let settledAtStop: string | undefined;
    // The helper's compile has begun: the launch folder exists and the image is not staged yet.
    f.hooks.staging = () => {
      stopping ??= f.pipes.stop().then(() => {
        settledAtStop = settled ?? "still starting";
      });
    };
    await f.open().then(
      () => (settled = "opened"),
      (error) => (settled = String(error.message)),
    );
    assert.ok(stopping);
    await stopping;
    assert.equal(settled, "Native startup cancelled.");
    assert.equal(settledAtStop, "Native startup cancelled.");
    assert.equal(f.preparing.length, 1);
    assert.equal(f.jobs.length, 0);
    assert.deepEqual(f.folders(), []);
    await f.quiet();
    assert.equal(f.jobs.length, 0);
    assert.deepEqual(f.folders(), []);
  } finally {
    await f.release();
  }
});

test("a second open is refused while stopping, a failed cleanup can be retried, and a clean stop allows a new launch", windows, async (t) => {
  const f = await direct(t);
  try {
    await f.open();
    await until(() => f.exited() > 0);
    const [folder] = f.jobs;
    const moved = folder + ".moved";
    // The host has exited. Take the launch folder away so cleanup cannot be confirmed.
    await until(() => {
      try {
        renameSync(folder, moved);
        return true;
      } catch {
        return false;
      }
    });
    await assert.rejects(f.pipes.stop());
    await assert.rejects(f.open(), /already started/);
    assert.equal(f.jobs.length, 1);
    renameSync(moved, folder);
    // A stop in progress still owns the launch.
    const stopping = f.pipes.stop();
    await assert.rejects(f.open(), /already started/);
    await stopping;
    assert.deepEqual(f.folders(), []);
    // After a clean stop the same object starts a new launch in a new folder.
    await f.open();
    await until(() => f.jobs.length === 2);
    assert.notEqual(f.jobs[1], folder);
    await f.pipes.stop();
    assert.deepEqual(f.folders(), []);
  } finally {
    await f.release();
  }
});
