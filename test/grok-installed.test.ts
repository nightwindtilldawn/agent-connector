import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { before, test } from "node:test";
import { grokNativePrincipal } from "../src/agents/grok-quota.ts";
import { Billing } from "../src/billing.ts";
import { openDb } from "../src/db.ts";
import { profileQuery } from "../src/execution-profile.ts";
import { discoverInstalledGrok, installedAccount, plainGrokProfile } from "../src/grok-installed.ts";
import { GROK_BUILD } from "../src/grok-build.ts";
import { installedDestination, operations, releaseProfile, releaseSchema, trialConfig } from "../src/grok-native-policy.ts";
import { privateEnvironment, processPipes } from "../src/grok-native-process.ts";
import { grokPipeSession } from "../src/grok-native-session.ts";
import { grokLaunchers } from "../src/grok-profiles.ts";
import { Integrations } from "../src/messaging/integration.ts";
import { Registry } from "../src/registry/registry.ts";
import { Requests } from "../src/requests.ts";
import { LaunchSlot } from "../src/session-launcher.ts";
import { askAboutTempDrive } from "./temp-drive.ts";

before(askAboutTempDrive);

const key = { provider: "grok", operation: randomUUID(), scope: "synthetic" };
const account = "synthetic";
const issuer = "https://auth.x.ai::" + account;
const entry = { user_id: account, key: "placeholder", refresh_token: "fake-refresh", expires_at: Date.now() + 120000 };
const login = { [issuer]: entry };
const selection = { account, home: "C:\\synthetic", workspace: "C:\\empty", tenant: "one", file: "example", signIn: "generation", expires: Date.now() + 60000 };
const identity = {
  account,
  tenant: selection.tenant,
  workspace: selection.workspace,
  model: "grok-4.7",
  configuration: "test",
  build: GROK_BUILD.sha256,
  installationIdentity: "unqualified",
  signIn: selection.signIn,
  destination: installedDestination,
};

test("installed discovery fails closed on relative paths, UNC paths, missing or renamed binaries and lookalikes", async (t) => {
  const temp = mkdtempSync(join(tmpdir(), "ac-discovery-"));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const path = join(temp, "grok.exe");
  for (const candidate of ["grok.exe", "", String.raw`\\unused\share\grok.exe`, join(temp, "other.exe"), path])
    assert.equal(await discoverInstalledGrok(candidate, GROK_BUILD.sha256), undefined);
  writeFileSync(path, "not a client");
  assert.equal(await discoverInstalledGrok(path, GROK_BUILD.sha256), undefined);
});

test("no environment or legacy launcher selection enables installed discovery, billing or owner startup", async (t) => {
  const db = openDb(":memory:");
  t.after(() => db.close());
  const registry = new Registry(db);
  const integrations = new Integrations({ billing: new Billing(db) });
  const options = { db, registry, integrations, slot: new LaunchSlot(), changed() {} };
  const previous = process.env.AGENT_CONNECTOR_GROK_SUPERVISED;
  process.env.AGENT_CONNECTOR_GROK_SUPERVISED = "1";
  t.after(() => {
    if (previous === undefined) delete process.env.AGENT_CONNECTOR_GROK_SUPERVISED;
    else process.env.AGENT_CONNECTOR_GROK_SUPERVISED = previous;
  });
  const launchers = await grokLaunchers({ ...options, requests: new Requests(), dataDir: process.cwd(), executable: import.meta.filename }, registry);
  assert.deepEqual(Object.keys(launchers).sort(), ["local", "releases"]);
  const { local, releases } = launchers;
  assert.equal(releases.active(), undefined);
  assert.equal(local.info.id, "grok-local");
  assert.equal(integrations.get("grok-acp"), undefined);
  const fail = (): never => assert.fail("disabled adapter was reached");
  assert.throws(
    () =>
      grokPipeSession(
        { ...options, identity, funding: "provider" },
        { read: fail, authenticated: fail },
        { installation: "example", harness: "example", disclosure: "example", open: fail, stop: fail },
      ),
    /disabled/,
  );
  for (const kind of ["installed", "windows-fixture"] as const) {
    const pipes = processPipes(
      { kind, home: selection.home, current: fail, executable: "grok.exe", build: GROK_BUILD.sha256 },
      selection.workspace,
      identity.model,
    );
    await assert.rejects(pipes.open({ key, signal: new AbortController().signal, promptWindowMs: 30_000, current: fail, disconnected: fail }), /disabled/);
    await pipes.stop();
  }
});

test("native login is a single unexpired first-party principal without key or tenant conflicts", () => {
  assert.deepEqual(grokNativePrincipal(login, "one"), { account, expires: entry.expires_at, route: "xai" });
  const exp = Math.floor(Date.now() / 1000) + 600;
  const key = "fixture." + Buffer.from(JSON.stringify({ exp })).toString("base64url") + ".fixture";
  const principal = (expires_at: unknown) => grokNativePrincipal({ [issuer]: { ...entry, key, expires_at } }, "one");
  const earlier = Date.now() + 60_000;
  assert.deepEqual(principal(earlier), { account, expires: earlier, route: "xai" });
  assert.deepEqual(principal(earlier + 900_000), { account, expires: exp * 1000, route: "xai" });
  assert.equal(principal(Date.now() - 1), undefined);
  assert.equal(principal("invalid"), undefined);
  for (const patch of [
    { user_id: "other" },
    { expires_at: 0 },
    { expires_at: null },
    { key: "" },
    { api_key: "other" },
    { apiKey: "other" },
    { refresh_token: undefined },
    { team_id: "other" },
  ]) {
    assert.equal(grokNativePrincipal({ [issuer]: { ...entry, ...patch } }, "one"), undefined);
  }
  for (const invalid of [null, {}, [], { ...login, additional: {} }, { "https://other::synthetic": entry }])
    assert.equal(grokNativePrincipal(invalid, "one"), undefined);
});

test("a Cursor login is accepted only in its measured form", () => {
  const user = "auth0|user_SYNTHETIC";
  const linked = { ...entry, auth_mode: "oidc", user_id: user, email: null, coding_data_retention_opt_out: true, oidc_issuer: "https://cursor.com" };
  const principal = (patch = {}, name = "cursor::session") => grokNativePrincipal({ [name]: { ...linked, ...patch } }, "one");
  assert.deepEqual(principal(), { account: user, expires: entry.expires_at, route: "cursor" });
  for (const patch of [
    { oidc_issuer: "https://cursor.com.example" },
    { oidc_issuer: undefined },
    { auth_mode: "api_key" },
    { user_id: "user_SYNTHETIC" },
    { user_id: "auth0|" },
    { user_id: "a|b|c" },
    { user_id: "auth0|" + "u".repeat(128) },
    { refresh_token: undefined },
    { api_key: "other" },
    { expires_at: 0 },
    { team_id: "other" },
  ])
    assert.equal(principal(patch), undefined, JSON.stringify(patch));
  for (const name of ["cursor::other", "cursor::session::xai-subscription", "https://auth.x.ai::" + user]) assert.equal(principal({}, name), undefined, name);
  assert.equal(grokNativePrincipal({ "cursor::session": linked, ...login }, "one"), undefined);
});

test("the sign-in check needs the selected account and an unexpired selection, and fails closed", () => {
  const ready = (readLogin: () => unknown, patch = {}, current = () => true) =>
    installedAccount({ ...selection, ...patch }, identity, current, readLogin).ready!();
  assert.equal(
    ready(() => login),
    true,
  );
  assert.equal(
    ready(() => ({ "cursor::session": entry })),
    false,
  );
  assert.equal(
    ready(() => assert.fail("unreadable")),
    false,
  );
  assert.equal(
    ready(() => login, { account: "other" }),
    false,
  );
  assert.equal(
    ready(() => login, { expires: 0 }),
    false,
  );
  assert.equal(
    ready(
      () => login,
      {},
      () => false,
    ),
    false,
  );
});

test("installed account checks the qualified generation, operation and native session without retaining login contents", () => {
  let current = true,
    reads = 0;
  const source = installedAccount(
    selection,
    identity,
    () => current,
    () => {
      reads++;
      return login;
    },
  );
  const id = randomUUID();
  assert.equal(source.authenticated(key, id), false);
  const evidence = source.read(key)!;
  assert.equal(evidence.authentication, "native");
  assert.equal(evidence.expires, selection.expires);
  assert.doesNotMatch(JSON.stringify(evidence), /placeholder|fake-refresh/);
  assert.equal(source.authenticated(key, "arbitrary"), false);
  assert.equal(source.authenticated(key, id), true);
  assert.equal(source.authenticated({ ...key }, id), false);
  assert.equal(source.authenticated(key, randomUUID()), false);
  current = false;
  assert.equal(source.read(key), undefined);
  assert.equal(source.authenticated(key, id), false);
  assert.equal(reads, 1);
  for (const patch of [{ expires: 0 }, { signIn: "new" }, { tenant: "other" }, { account: "other" }, { workspace: "other" }])
    assert.equal(
      installedAccount(
        { ...selection, ...patch },
        identity,
        () => true,
        () => assert.fail(),
      ).read(key),
      undefined,
    );
  assert.equal(
    installedAccount(
      selection,
      identity,
      () => true,
      () => ({ [issuer]: { ...entry, user_id: "other" } }),
    ).read(key),
    undefined,
  );
});

test("native profile stays dedicated and process environment contains no key or endpoint overrides", () => {
  const env = privateEnvironment(selection.home, "scratch");
  assert.equal(env.GROK_HOME, join(selection.home, ".grok"));
  assert.equal(env.USERPROFILE, selection.home);
  assert.deepEqual(
    Object.keys(env).filter((k) => /KEY|TOKEN|BASE_URL|PROXY|AUTH|AGENT_CONNECTOR/.test(k)),
    [],
  );
});

test("native launch turns off repeated prompts and turn summaries whatever the parent environment says", (t) => {
  const names = ["GROK_TURN_TRANSIENT_RETRY", "GROK_TURN_SUMMARY"] as const;
  for (const name of names) {
    const previous = process.env[name];
    process.env[name] = "1";
    t.after(() => {
      if (previous === undefined) delete process.env[name];
      else process.env[name] = previous;
    });
  }
  const env = privateEnvironment(selection.home, "scratch");
  for (const name of names) assert.equal(env[name], "0");
});

test("native admission refuses config overrides in the dedicated home and workspace", (t) => {
  const temp = realpathSync.native(mkdtempSync(join(tmpdir(), "ac-settings-")));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const home = join(temp, "profile"),
    project = join(temp, "project"),
    workspace = join(project, "empty");
  mkdirSync(home);
  mkdirSync(workspace, { recursive: true });
  assert.equal(plainGrokProfile(home, workspace), false);
  writeFileSync(join(home, "config.toml"), trialConfig);
  assert.equal(plainGrokProfile(home, workspace), true);
  // The retry setting alone no longer passes, and no other setting may be loosened.
  for (const other of ["synthetic", "[models]\nmax_retries=0\n", trialConfig.replace('ask=["*"]', "ask=[]"), trialConfig + "[ui]\n"]) {
    writeFileSync(join(home, "config.toml"), other);
    assert.equal(plainGrokProfile(home, workspace), false);
  }
  writeFileSync(join(home, "config.toml"), trialConfig);
  mkdirSync(join(workspace, ".grok"));
  assert.equal(plainGrokProfile(home, workspace), false);
});

test("the installed trial opens a session only when the client's sign-in answer fits the login on disk", async () => {
  const personal = { auth_mode: "Oidc", team_id: null, is_team_principal: false, is_organization_principal: false, gate: null };
  const cursor = "auth0|user_SYNTHETIC";
  const logins = {
    xai: login,
    cursor: { "cursor::session": { ...entry, auth_mode: "oidc", user_id: cursor, email: null, oidc_issuer: "https://cursor.com" } },
  };
  async function methods(service: keyof typeof logins, answer: unknown) {
    const db = openDb(":memory:");
    const registry = new Registry(db);
    const billing = new Billing(db);
    const release = Object.freeze(
      releaseSchema.parse({
        installation: "C:\\synthetic\\grok.exe",
        home: selection.home,
        workspace: process.cwd(),
        version: "2.0.15",
        build: GROK_BUILD.sha256,
        model: "grok-4.6",
        account: service === "cursor" ? cursor : account,
        tenant: "one",
        expires: Date.now() + 60_000,
        file: "1".repeat(64),
        signIn: "2".repeat(64),
        directories: "3".repeat(64),
      }),
    );
    const { identity, base, descriptor } = releaseProfile(release);
    for (const operation of operations)
      registry.observe({
        ...profileQuery(descriptor, operation),
        value: true,
        validUntil: release.expires,
        source: { kind: "qualification", id: "native-review/1", locator: "fixture" },
        evidence: "fixture",
      });
    const sent: string[] = [];
    const { launcher } = grokPipeSession(
      { db, registry, integrations: new Integrations({ billing }), slot: new LaunchSlot(), changed() {}, identity, funding: "provider" },
      installedAccount(
        release,
        identity,
        () => true,
        () => logins[service],
      ),
      {
        release,
        installation: release.installation,
        harness: base.harness,
        disclosure: base.disclosure,
        async open() {
          const input = new PassThrough(),
            output = new PassThrough();
          input.on("data", (chunk) => {
            const { id, method } = JSON.parse(chunk.toString());
            sent.push(method);
            const result = method === "initialize" ? { protocolVersion: 1, authMethods: [{ id: "cached_token" }] } : method === "authenticate" ? answer : {};
            output.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\n");
          });
          return { input, output };
        },
        async stop() {},
      },
    );
    try {
      const targets = [{ id: launcher.info.id, billing: launcher.billing }];
      const rule = { mode: "provider" as const, monthlyCents: 0, taskCents: 0, stopPercent: 80, sources: [] };
      billing.change({ kind: "user" }, { provider: "grok", revision: billing.view(targets).revision, rule, acceptProviderBilling: true }, targets);
      const revision = () => launcher.view(true).profile!.revision ?? undefined;
      await launcher.decide({ revision: revision(), accept: true, options: { collaboration: false, gracefulRecovery: false, crashRecovery: false } });
      // The stand-in never returns a session, so every start ends in a refusal.
      await assert.rejects(launcher.open(release.workspace, revision()));
      return sent;
    } finally {
      await launcher.shutdown();
      db.close();
    }
  }
  const refused = ["initialize", "authenticate"];
  const opened = [...refused, "session/new"];
  assert.deepEqual(await methods("cursor", { _meta: personal }), opened);
  assert.deepEqual(await methods("cursor", {}), refused, "an empty answer confirms nothing about a Cursor account");
  assert.deepEqual(await methods("cursor", { _meta: { ...personal, is_team_principal: true } }), refused);
  assert.deepEqual(await methods("xai", {}), opened);
  assert.deepEqual(await methods("xai", { _meta: personal }), refused, "the login on disk isn't Cursor's");
});
