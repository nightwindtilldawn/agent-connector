import assert from "node:assert/strict";
import type { ChildProcess } from "node:child_process";
import { channel } from "node:diagnostics_channel";
import { copyFileSync, existsSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { Billing } from "../src/billing.ts";
import { openDb } from "../src/db.ts";
import { profileQuery } from "../src/execution-profile.ts";
import { coreCapabilities } from "../src/execution-profile-types.ts";
import { prepareNativeGrokFixture } from "../src/grok-native-process.ts";
import { Integrations } from "../src/messaging/integration.ts";
import { Registry } from "../src/registry/registry.ts";
import { LaunchSlot } from "../src/session-launcher.ts";

const windows = { skip: process.platform !== "win32" || process.arch !== "x64" };
async function until(ok: () => boolean) {
  const end = Date.now() + 8000;
  while (!ok()) {
    if (Date.now() > end) assert.fail("Native process event timed out.");
    await delay(20);
  }
}
async function setup(t: TestContext) {
  const f = await prepareNativeGrokFixture();
  const db = openDb(":memory:");
  const registry = new Registry(db),
    billing = new Billing(db),
    integrations = new Integrations({ billing });
  const jobs: string[] = [],
    preparing: string[] = [];
  const hooks: { staging?: () => void } = {};
  const channelEvents = channel("child_process");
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
  channelEvents.subscribe(capture);
  const { launcher, descriptor } = f.launcher(
    { db, registry, integrations, slot: new LaunchSlot(), funding: "provider", changed() {} },
    {
      read: () => ({ ...f.identity, at: Date.now(), expires: Date.now() + 5000, authentication: "native", alternateCredentials: false }),
      authenticated: (_, id) => id === "fixture-session",
    },
  );
  t.after(async () => {
    channelEvents.unsubscribe(capture);
    await launcher.shutdown();
    await f.dispose();
    db.close();
  });
  for (const capability of [...coreCapabilities, "billing" as const])
    registry.observe({ ...profileQuery(descriptor, capability), value: true, source: { kind: "qualification", id: "fixture" } });
  const revision = () => launcher.view(true).profile!.revision!;
  const consent = () =>
    launcher.decide({ accept: true, revision: revision(), options: { collaboration: false, gracefulRecovery: false, crashRecovery: false } });
  const targets = [{ id: launcher.info.id, billing: launcher.billing }];
  const accept = () =>
    assert.equal(
      billing.change(
        { kind: "user" },
        {
          provider: "grok",
          revision: billing.view(targets).revision,
          rule: { mode: "provider", monthlyCents: 0, taskCents: 0, sources: [], stopPercent: 80 },
          acceptProviderBilling: true,
        },
        targets,
      ),
      undefined,
    );
  async function open() {
    await launcher.open(f.identity.workspace, revision());
    const route = integrations.get("grok-acp")!;
    const id = route.workbench!.list!(1)[0].sessionId;
    return {
      route,
      id,
      send: (text: string) => route.replies!.send(id, text),
      idle: () => route.workbench!.list!(1)[0]?.state === "idle",
      last: () => route.workbench!.conversation!(id, 20)?.at(-1)?.text,
    };
  }
  return { ...f, integrations, open, consent, accept, jobs, preparing, launcher, hooks };
}

test("Windows native pipes require both decisions, stream owner replies, cancel and close the whole job", windows, async (t) => {
  const f = await setup(t);
  await assert.rejects(f.open(), /Review/);
  await f.consent();
  await assert.rejects(f.open(), /Provider Managed/);
  assert.equal(f.preparing.length, 0);
  f.accept();
  await f.consent();
  const { route, id, send, idle, last } = await f.open();
  assert.equal(route.delivery, undefined);
  assert.ok("id" in (await send("ping")));
  await until(() => idle() && last() === "first second");
  assert.ok("id" in (await send("pause")));
  await until(() => last() === "waiting");
  assert.ok("error" in (await send("ping")));
  const cancel = await route.interrupt!.request(id);
  assert.ok("id" in cancel);
  await until(() => route.interrupt!.status(id, cancel.id)?.state === "stopped" && idle());
  assert.ok("id" in (await send("child")));
  await until(() => idle() && /^\d+$/.test(last() ?? ""));
  assert.equal(f.jobs.length, 1);
  assert.ok(existsSync(join(f.jobs[0], "child.lock")));
  await f.launcher.close();
  assert.ok(!existsSync(f.jobs[0]));
  assert.equal(f.integrations.get("grok-acp"), undefined);
  assert.equal(f.launcher.view(true).profile?.consented, false);
  assert.ok(existsSync(f.login));
});

test("client exit closes the job even with a descendant, retires trust and offers no recovery", windows, async (t) => {
  const f = await setup(t);
  f.accept();
  await f.consent();
  const { send, idle } = await f.open();
  await send("child");
  await until(() => idle() && existsSync(join(f.jobs[0], "child.lock")));
  await send("crash");
  await until(() => !existsSync(f.jobs[0]));
  assert.equal(f.launcher.view(true).session?.state, "closed");
  assert.equal(f.launcher.view(true).recovery, undefined);
  await assert.rejects(f.open(), /Review/);
  await f.launcher.close();
});

test("replacing synthetic sign-in during staging prevents launch and cleans the partial job", windows, async (t) => {
  const f = await setup(t);
  f.accept();
  await f.consent();
  f.hooks.staging = () => writeFileSync(f.login, "fixture-" + "a".repeat(32));
  await assert.rejects(f.open());
  assert.equal(f.preparing.length, 1);
  assert.equal(f.jobs.length, 0);
  assert.ok(!existsSync(f.preparing[0]));
});

test("same bytes at a replaced installation cannot reuse qualification", windows, async (t) => {
  const f = await setup(t);
  f.accept();
  await f.consent();
  renameSync(f.executable, f.executable + ".old");
  copyFileSync(f.executable + ".old", f.executable);
  await assert.rejects(f.open());
  assert.equal(f.preparing.length, 0);
  assert.equal(f.jobs.length, 0);
});

test("owner Close during helper preparation never starts a client", windows, async (t) => {
  const f = await setup(t);
  f.accept();
  await f.consent();
  let closing: Promise<void> | undefined;
  f.hooks.staging = () => {
    closing = f.launcher.close();
  };
  await assert.rejects(f.open());
  assert.ok(closing);
  await closing;
  assert.equal(f.jobs.length, 0);
  assert.ok(!existsSync(f.preparing[0]));
  assert.equal(f.launcher.view(true).session, null);
});

test("changed sign-in blocks the next owner turn and stops the running client", windows, async (t) => {
  const f = await setup(t);
  f.accept();
  await f.consent();
  const { send } = await f.open();
  renameSync(f.login, f.login + ".old");
  copyFileSync(f.login + ".old", f.login);
  assert.ok("error" in (await send("ping")));
  await until(() => !existsSync(f.jobs[0]));
  assert.equal(f.launcher.view(true).profile?.consented, false);
});
