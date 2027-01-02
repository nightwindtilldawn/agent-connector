import "./empty-homes.ts";
import assert from "node:assert/strict";
import { once } from "node:events";
import { cachePath, component, grokBotDir } from "../src/agents/grok-bot.ts";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { LauncherView, NativeReleaseView } from "../src/api-types.ts";
import { cursorQuota } from "../src/grok-usage.ts";
import { openDb } from "../src/db.ts";
import { Engine } from "../src/engine.ts";
import { Integrations } from "../src/messaging/integration.ts";
import { Requests } from "../src/requests.ts";
import { startServer } from "../src/server.ts";
import { SessionLauncher } from "../src/session-launcher.ts";
import { freePort, wb, WORKBENCH_INSTANCE, WORKBENCH_KEY } from "./workbench-client.ts";

const launch = "/api/v1/workbench/launchers";
const release = launch + "/release";

async function fixture(t: TestContext) {
  const workspace = realpathSync.native(mkdtempSync(join(tmpdir(), "ac-release-http-")));
  const db = openDb(":memory:");
  const port = await freePort();
  const origin = "http://127.0.0.1:" + port;
  const starts: string[] = [];
  const decisions: unknown[] = [];
  // No executable, profile, real sign-in, or billing adapter. Test the HTTP gates independently.
  const inert = (id: string) =>
    new SessionLauncher({ id, name: id, help: "Synthetic" }, () => {
      starts.push(id);
      return { ready: Promise.resolve(), stop: async () => {}, release() {}, key: () => id + ":synthetic", ended: () => false };
    });
  const installed = inert("installed");
  const ordinary = inert("ordinary");
  const identity = { account: "private-example", tenant: "private-tenant", model: "fixture", workspace, expires: Date.now() + 60000 };
  const choice = { ...identity, id: "build-a", version: "1", installation: "private-path", build: "example", qualified: true };
  const state: NativeReleaseView = { provider: "example", revision: "first", selected: null, choices: [choice] };
  const status: LauncherView["native"] = { ...identity, billingReady: true, current: true };
  const nativeReleases = {
    legacy: true,
    revision: () => state.revision,
    view: () => state,
    active: () => (state.selected ? installed : undefined),
    status: () => (state.selected ? status : undefined),
    async change(raw: unknown) {
      decisions.push(raw);
      const { revision, id } = raw as { revision: string; id: string | null };
      if (revision !== state.revision || (id !== null && id !== choice.id)) throw Error("Invalid selection");
      state.selected = id;
      state.revision += "-next";
    },
  };
  const server = startServer({
    db,
    port,
    engine: new Engine(db, []),
    requests: new Requests(),
    integrations: new Integrations(),
    webDir: workspace,
    dataDir: workspace,
    workbenchKey: WORKBENCH_KEY,
    instance: WORKBENCH_INSTANCE,
    launchers: [ordinary],
    nativeReleases: [nativeReleases],
  });
  t.after(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await installed.shutdown();
    await ordinary.shutdown();
    db.close();
    rmSync(workspace, { recursive: true, force: true });
  });
  await once(server, "listening");
  const call = (path: string, body?: object, browser?: Record<string, string>) => {
    const init = { headers: { origin, "content-type": "application/json", ...browser }, ...(body && { method: "POST", body: JSON.stringify(body) }) };
    return fetch(origin + path, browser ? init : wb(init));
  };
  const bind = "a".repeat(64);
  const { code } = await (await call("/api/v1/workbench/pair-codes", {})).json();
  const pair = await call("/api/v1/workbench/pair", { code, bind }, {});
  assert.equal(pair.status, 200);
  const browser = { cookie: pair.headers.get("set-cookie")!.split(";")[0], "x-workbench-bind": bind };
  const select = { revision: state.revision, id: choice.id };
  const open = { id: installed.info.id, action: "open", workspace };
  return { call, browser, starts, decisions, state, status, select, open };
}

test("only desktop can see and change the installed release, including after selection", async (t) => {
  const f = await fixture(t);
  const read = async (browser?: Record<string, string>) => {
    const result = await f.call(launch, undefined, browser);
    assert.equal(result.status, 200);
    return result.json();
  };
  const initial = await read();
  assert.deepEqual(initial.releases, f.state);
  assert.deepEqual(initial.releaseLists, [f.state]);
  assert.equal(initial.launchers.length, 1);
  assert.equal((await read(f.browser)).releases, undefined);
  assert.equal((await f.call(release, f.select, f.browser)).status, 403);
  assert.deepEqual(f.decisions, []);
  assert.equal((await f.call(release, f.select)).status, 200);
  assert.deepEqual(f.decisions, [f.select]);
  const selected = await read();
  assert.deepEqual(selected.releases, f.state);
  assert.deepEqual(selected.releaseLists, [f.state]);
  assert.deepEqual(selected.launchers.find((l: LauncherView) => l.id === "installed").native, f.status);
  assert.equal(selected.launchers.find((l: LauncherView) => l.id === "ordinary").native, undefined);
  const paired = await read(f.browser);
  assert.equal(paired.releases, undefined);
  assert.equal(paired.releaseLists, undefined);
  assert.deepEqual(paired.launchers, initial.launchers);
  assert.equal((await f.call(release, f.select)).status, 409);
  const clear = { revision: f.state.revision, id: null };
  assert.equal((await f.call(release, clear, f.browser)).status, 403);
  assert.equal((await f.call(release, clear)).status, 200);
  assert.deepEqual((await read()).launchers, initial.launchers);
  assert.equal((await f.call(launch, { ...f.open, confirmHostedStart: true })).status, 404);
  assert.deepEqual(f.starts, []);
});

test("an installed release requires a desktop confirmation on each open, never on close or ordinary start", async (t) => {
  const f = await fixture(t);
  const confirmed = { ...f.open, confirmHostedStart: true };
  assert.equal((await f.call(launch, confirmed)).status, 404);
  assert.equal((await f.call(release, f.select)).status, 200);
  assert.equal((await f.call(launch, confirmed, f.browser)).status, 403);
  for (const confirmHostedStart of [undefined, false, "true", 1]) {
    const denied = await f.call(launch, { ...f.open, confirmHostedStart });
    assert.equal(denied.status, 409);
  }
  assert.deepEqual(f.starts, []);
  const opened = await f.call(launch, confirmed);
  assert.equal(opened.status, 200);
  assert.deepEqual(await opened.json(), { key: "installed:synthetic" });
  const close = { id: f.open.id, action: "close" };
  assert.equal((await f.call(launch, close, f.browser)).status, 403);
  f.status.current = false;
  f.status.billingReady = false;
  assert.equal((await f.call(launch, close)).status, 200);
  f.status.current = true;
  f.status.billingReady = true;
  assert.equal((await f.call(launch, f.open)).status, 409);
  assert.equal((await f.call(launch, { ...f.open, id: "ordinary" })).status, 200);
  assert.deepEqual(f.starts, ["installed", "ordinary"]);
});

test("desktop confirmation cannot override stale qualification, unavailable billing or a different workspace", async (t) => {
  const f = await fixture(t);
  assert.equal((await f.call(release, f.select)).status, 200);
  const confirmed = { ...f.open, confirmHostedStart: true };
  f.status.current = false;
  assert.equal((await f.call(launch, confirmed)).status, 409);
  f.status.current = true;
  f.status.billingReady = false;
  assert.equal((await f.call(launch, confirmed)).status, 409);
  f.status.billingReady = true;
  // Keep the requested directory valid, so a missing-directory error can't mask a missing workspace check.
  f.status.workspace = join(f.open.workspace, "different");
  assert.equal((await f.call(launch, confirmed)).status, 409);
  assert.deepEqual(f.starts, []);
});

test("an account allowance is desktop-only and never sticks to the release catalog after a change of account", async (t) => {
  const f = await fixture(t);
  const account = "auth0|fixture";
  Object.assign(f.state.choices[0], { account, tenant: "personal", mode: "owner" });
  const before = structuredClone(f.state);
  const now = Date.now();
  const put = (key: string, schemaVersion: number, value: unknown) =>
    writeFileSync(cachePath(grokBotDir(), key), JSON.stringify(key) + "\n" + JSON.stringify({ schemaVersion, value }));
  const slot = "sand.client.slice.client-meta.account-slot";
  put(slot, 1, account);
  put("sand.client.slice.account." + component(account) + ".weekly-usage.cache", 3, {
    kind: "present",
    selectedTeamId: null,
    expiresAtMs: now + 60000,
    reading: {
      readAtMs: now,
      usage: { unifiedPlanName: "Plus", isTeamSeat: false, isSandTrial: false, hasNonZeroIncludedLimit: true, percentUsed: 17, nextResetMs: now + 86400000 },
    },
  });
  const read = async (browser?: Record<string, string>) => (await f.call(launch, undefined, browser)).json();
  const owner = await read();
  assert.equal(owner.releases.weeklyAllowance.usedPercent, 17);
  assert.deepEqual(owner.releaseLists, [owner.releases]);
  const quota = async (browser?: Record<string, string>, refresh = false) =>
    (await f.call("/api/quotas" + (refresh ? "/refresh" : ""), refresh ? {} : undefined, browser)).json();
  const expected = [cursorQuota(owner.releases.weeklyAllowance)];
  for (const refresh of [false, true]) {
    const desktop = await quota(undefined, refresh);
    assert.deepEqual(desktop, expected);
    assert.doesNotMatch(JSON.stringify(desktop), /fixture|private|build-a/);
    assert.deepEqual(await quota(f.browser, refresh), []);
  }
  assert.deepEqual(f.starts, []);
  assert.deepEqual(f.state, before);
  const paired = await read(f.browser);
  assert.equal(paired.releases, undefined);
  assert.equal(paired.releaseLists, undefined);
  f.state.choices[0].qualified = false;
  assert.deepEqual(await quota(), []);
  f.state.choices[0].qualified = true;
  assert.deepEqual(await quota(), expected);
  // A legitimate cache entry outlives the usage period. Its numeric evidence
  // is historical only, never returned in a current quota window.
  const observedAt = now - 27 * 3600_000;
  put("sand.client.slice.account." + component(account) + ".weekly-usage.cache", 3, {
    kind: "present",
    selectedTeamId: null,
    expiresAtMs: now - 3600_000,
    reading: {
      readAtMs: observedAt,
      usage: { unifiedPlanName: "Premium", isTeamSeat: false, isSandTrial: false, hasNonZeroIncludedLimit: true, percentUsed: 0, nextResetMs: now - 1 },
    },
  });
  for (const refresh of [false, true]) {
    const [history] = await quota(undefined, refresh);
    assert.deepEqual(history.windows, []);
    assert.equal(history.lastUsedPercent, 0);
    assert.equal(history.observedAt, observedAt);
    assert.deepEqual(await quota(f.browser, refresh), []);
  }
  f.state.choices[0].qualified = false;
  assert.deepEqual(await quota(), []);
  f.state.choices[0].qualified = true;
  put(slot, 1, "other|fixture");
  assert.deepEqual(await quota(), []);
  assert.deepEqual((await read()).releases, before);
});
