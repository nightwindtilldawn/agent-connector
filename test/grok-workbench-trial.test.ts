import assert from "node:assert/strict";
import { once } from "node:events";
import { copyFileSync, mkdirSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { Billing } from "../src/billing.ts";
import { config } from "../src/config.ts";
import { openDb } from "../src/db.ts";
import { Engine } from "../src/engine.ts";
import { grokLaunchers } from "../src/grok-profiles.ts";
import { operations, trialPrompt, trialConfig } from "../src/grok-native-policy.ts";
import { AgentAccess } from "../src/messaging/access.ts";
import { AgentTools } from "../src/messaging/agent-tools.ts";
import { BindLimiter, Grants } from "../src/messaging/grants.ts";
import { Integrations } from "../src/messaging/integration.ts";
import { grokIntegration } from "../src/messaging/integrations/grok.ts";
import { Messenger } from "../src/messaging/messenger.ts";
import { Projects } from "../src/messaging/projects.ts";
import { prepareRelease, recordRelease } from "../src/native-qualification.ts";
import { Registry } from "../src/registry/registry.ts";
import { Requests } from "../src/requests.ts";
import { startServer } from "../src/server.ts";
import { prepareNativeGrokFixture } from "./fixtures/native-grok.ts";
import { freePort, wb, WORKBENCH_INSTANCE, WORKBENCH_KEY } from "./workbench-client.ts";

const launch = "/api/v1/workbench/launchers",
  policy = "/api/v1/billing";
const windows = { skip: process.platform !== "win32" || process.arch !== "x64" };
// Exercise the installed path end to end with the existing test executable.
// No provider binary, user configuration, authentication service or model.
async function setup(t: TestContext, mode: string) {
  const f = await prepareNativeGrokFixture();
  const root = dirname(f.executable),
    profile = dirname(f.login),
    workspace = f.identity.workspace;
  const dataDir = join(root, "ledger"),
    installation = join(root, "grok.exe");
  const previous = { dataDir: config.dataDir, grokHome: config.grokHome };
  config.dataDir = dataDir;
  config.grokHome = join(root, "empty-monitor");
  mkdirSync(dataDir);
  const db = openDb(join(dataDir, "ledger.db"));
  let shutdown: (() => Promise<void>) | undefined;
  t.after(async () => {
    try {
      await shutdown?.();
    } finally {
      Object.assign(config, previous);
      db.close();
      await f.dispose();
    }
  });
  copyFileSync(f.executable, installation);
  writeFileSync(join(profile, "config.toml"), trialConfig);
  writeFileSync(f.login + ".mode", mode);
  const account = "offline-example",
    tenant = "personal";
  writeFileSync(
    join(profile, "auth.json"),
    JSON.stringify({
      ["https://auth.x.ai::" + account]: {
        key: "synthetic",
        refresh_token: "fixture",
        user_id: account,
        tenant_id: tenant,
        expires_at: Date.now() + 180000,
      },
    }),
  );
  const candidate = await prepareRelease({
    installation,
    home: dirname(profile),
    workspace,
    build: f.identity.build,
    version: "1.2.3",
    model: f.identity.model,
    account,
    tenant,
    expires: Date.now() + 120000,
  });
  await recordRelease(db, dataDir, {
    ...candidate,
    reviewedAt: Date.now(),
    reviewer: "fixture",
    results: Object.fromEntries(operations.map((op) => [op, { passed: true, evidence: "fixture-" + op }])),
  });
  const integrations = new Integrations({ billing: new Billing(db) }).register(grokIntegration(() => undefined, config.grokHome)),
    requests = new Requests(),
    engine = new Engine(db, []);
  const projects = new Projects(db),
    access = new AgentAccess(db);
  const { isolated, local, releases } = await grokLaunchers(
    { db, access, executable: installation, integrations, requests, dataDir, changed: () => engine.emit("change") },
    new Registry(db),
  );
  const port = await freePort();
  const server = startServer({
    db,
    engine,
    requests,
    integrations,
    port,
    dataDir,
    webDir: join(root, "empty-web"),
    nativeReleases: releases,
    launchers: [isolated, local],
    instance: WORKBENCH_INSTANCE,
    workbenchKey: WORKBENCH_KEY,
    messaging: {
      agentKey: () => "a".repeat(48),
      tools: new AgentTools(),
      projects,
      access,
      grants: new Grants(),
      bindLimiter: new BindLimiter(),
      messenger: new Messenger(db, integrations, { projects, access }),
    },
  });
  shutdown = async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await releases.active()?.shutdown();
  };
  await once(server, "listening");
  const origin = "http://127.0.0.1:" + port;
  async function request(path: string, body?: object, status = 200) {
    const res = await fetch(
      origin + path,
      wb({ headers: { origin, "content-type": "application/json" }, ...(body && { method: "POST", body: JSON.stringify(body) }) }),
    );
    const value = await res.json();
    assert.equal(res.status, status, path + " " + (value.error ?? ""));
    return value;
  }
  const events = () =>
    existsSync(f.login + ".events")
      ? readFileSync(f.login + ".events", "utf8")
          .trim()
          .split("\n")
      : [];
  const initial = await request(launch);
  assert.equal(initial.releases.selected, null);
  await request(launch + "/release", { revision: initial.releases.revision, id: candidate.id });
  const id = releases.active()!.info.id;
  const view = async () => (await request(launch)).launchers.find((l: { id: string }) => l.id === id);
  const start = async (status = 200) =>
    request(launch, { id, action: "open", workspace, confirmHostedStart: true, revision: (await view()).profile.revision }, status);
  assert.equal((await view()).native.billingReady, false);
  await start(409);
  const billing = await request(policy);
  assert.equal(billing.rule.mode, "subscription");
  await request(policy, {
    provider: "grok",
    revision: billing.revision,
    acceptProviderBilling: true,
    rule: { mode: "provider", monthlyCents: 0, taskCents: 0, stopPercent: 80, sources: [] },
  });
  await start(409);
  await request(launch + "/profile", {
    id,
    decision: { revision: (await view()).profile.revision, accept: true, options: { collaboration: false, gracefulRecovery: false, crashRecovery: false } },
  });
  await request(launch, { id, action: "open", workspace, revision: (await view()).profile.revision }, 409);
  assert.deepEqual(events(), []);
  async function close() {
    await request(launch, { id, action: "close" });
    assert.equal((await view()).profile.consented, false);
    assert.equal(integrations.get("grok-acp"), undefined);
    await start(409);
    const { releases } = await request(launch);
    await request(launch + "/release", { id: null, revision: releases.revision });
    assert.equal((await request(launch)).releases.choices[0].qualified, false);
  }
  return { request, start, events, close };
}

const refused = ["no-cache", "reject", "fields", "conflict"];
for (const mode of [...refused, "text", "pause", "empty", "ambiguous", "foreign", "newline", "suffix", "clipped"]) {
  test("installed Workbench trial with synthetic cached login — " + mode, windows, async (t) => {
    const { request, start, events, close } = await setup(t, mode);
    if (refused.includes(mode)) {
      await start(409);
      await close();
      assert.deepEqual(events(), mode === "no-cache" ? ["initialize"] : ["initialize", "authenticate", ...(mode === "conflict" ? ["session/new"] : [])]);
      return;
    }
    const { key } = await start();
    const session = "/api/sessions/" + encodeURIComponent(key);
    assert.equal((await request(session)).reply.kind, "composer");
    await request(session + "/reply", { text: "other" }, 409);
    await request(session + "/reply", { text: trialPrompt });
    await request(session + "/reply", { text: trialPrompt }, 409);
    const deadline = Date.now() + 8000;
    async function until(ready: () => Promise<boolean>) {
      while (!(await ready())) {
        assert.ok(Date.now() < deadline, "Timed out waiting for the Workbench");
        await delay(25);
      }
    }
    if (mode === "pause") {
      await until(async () => (await request(session + "/conversation")).at(-1)?.text === "AC_GROK_");
      const path = "/api/v1/sessions/" + encodeURIComponent(key) + "/stop";
      const { id } = await request(path, {});
      await until(async () => (await request(path + "/" + id)).state === "stopped");
    }
    await until(async () => (await request(session)).state === "idle");
    const footer = (await request(session)).reply;
    assert.equal(footer.kind, "readonly");
    assert.match(footer.title, mode === "text" || mode === "newline" ? /expected text and ended/ : mode === "pause" ? /cancelled/ : /incomplete/);
    const items = await request(session + "/conversation");
    const answer = "AC_GROK_OK_01";
    const replies: Record<string, string[]> = {
      empty: [],
      pause: ["AC_GROK_"],
      newline: [answer + " \t\r\n"],
      suffix: [answer + "\u00a0"],
      clipped: [answer.padEnd(32000)],
    };
    assert.deepEqual(
      items.map((item: { text: string }) => item.text),
      [trialPrompt, ...(replies[mode] ?? [answer])],
    );
    await close();
    assert.deepEqual(events(), ["initialize", "authenticate", "session/new", "session/prompt", ...(mode === "pause" ? ["session/cancel"] : [])]);
  });
}
