// Workbench authentication and the separation of credentials (docs/stage-7-design.md §7.11, §12):
// default deny for every workbench route, reads included; agent, grant and hook credentials can't climb;
// pairing; cross-site requests; what server.json holds.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { request } from "node:http";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { freePort, WORKBENCH_KEY, WORKBENCH_INSTANCE as INSTANCE } from "./workbench-client.ts";
import { WorkClaims } from "../src/working-claims.ts";
import { WorkingState } from "../src/working-state.ts";
import { DEFAULT_LIMITS, LimitStore } from "../src/session-limits.ts";
import { SessionLauncher } from "../src/session-launcher.ts";
import { ExecutionProfile, profileQuery } from "../src/execution-profile.ts";
import { coreCapabilities } from "../src/execution-profile-types.ts";
import { AuditLog } from "../src/messaging/audit.ts";
import { Registry } from "../src/registry/registry.ts";

const root = mkdtempSync(join(tmpdir(), "ac-workbench-auth-"));
after(() => rmSync(root, { recursive: true, force: true }));
const dataDir = join(root, "data");
process.env.CLAUDE_CONFIG_DIR = join(root, "claude");
process.env.CODEX_HOME = join(root, "codex");
process.env.AGENT_CONNECTOR_DATA = dataDir;
process.env.AGENT_CONNECTOR_NO_CODEX_TRUST = "1";
process.env.GROK_BOT_DIR = join(root, "grok-bot-none");
process.env.GROK_HOME ??= join(root, "grok");
process.env.DSH_HOME ??= join(root, "dsh");
mkdirSync(join(root, "claude"), { recursive: true });
mkdirSync(join(root, "web"), { recursive: true });
writeFileSync(join(root, "web", "index.html"), "<!doctype html><title>workbench</title>");

const { audienceOf, WorkbenchAuth, SESSION_MS, PAIR_CODE_MS, workbenchKeyPath } = await import("../src/workbench-auth.ts");
const { appBearer } = await import("../app/engine.mjs");
const { openDb } = await import("../src/db.ts");
const { Engine } = await import("../src/engine.ts");
const { Requests } = await import("../src/requests.ts");
const { startServer } = await import("../src/server.ts");
const { readServerFile } = await import("../src/server-file.ts");
const { Integrations } = await import("../src/messaging/integration.ts");
const { BindLimiter, Grants } = await import("../src/messaging/grants.ts");
const { AgentAccess } = await import("../src/messaging/access.ts");
const { Projects } = await import("../src/messaging/projects.ts");
const { AgentTools, whoamiTool } = await import("../src/messaging/agent-tools.ts");
const { Messenger } = await import("../src/messaging/messenger.ts");
const { ensureAgentKey } = await import("../src/messaging/agent-key.ts");

test("the route table: only named routes leave the workbench's audience", () => {
  assert.equal(audienceOf("GET", "/api/v1/engine"), "public");
  assert.equal(audienceOf("POST", "/api/v1/engine"), "workbench");
  assert.equal(audienceOf("POST", "/api/v1/workbench/pair"), "public");
  assert.equal(audienceOf("POST", "/api/v1/workbench/pair-codes"), "workbench");
  assert.equal(audienceOf("POST", "/api/hook/claude/permission"), "hook");
  assert.equal(audienceOf("GET", "/api/hook/claude/permission"), "workbench");
  assert.equal(audienceOf("POST", "/api/v1/agent/bind"), "agent");
  for (const path of ["/api/sessions", "/api/requests", "/api/token", "/api/v1/messages", "/api/anything-new", "/api/v1/agentx"]) {
    assert.equal(audienceOf("GET", path), "workbench", path);
  }
});

test("sessions: signed with the key, tied to the page's bind value, expire, survive a restart, end with a new key; codes work once", () => {
  let now = 1_000_000;
  const bind = "a".repeat(64);
  const other = "b".repeat(64);
  const auth = new WorkbenchAuth({ key: WORKBENCH_KEY, port: 4321, instance: INSTANCE, now: () => now });
  const value = auth.issueSession(bind);
  assert.equal(auth.verifySession(value, bind), now);
  assert.equal(auth.verifySession(value, other), null, "a cookie is worthless without its page's bind value");
  // Another engine run with the same key accepts it; a new key doesn't.
  assert.equal(new WorkbenchAuth({ key: WORKBENCH_KEY, port: 4321, instance: INSTANCE, now: () => now }).verifySession(value, bind), now);
  assert.equal(new WorkbenchAuth({ key: "f".repeat(48), port: 4321, instance: INSTANCE, now: () => now }).verifySession(value, bind), null);
  // Tampered, malformed, expired.
  const [t, n, h, mac] = value.split(".");
  assert.equal(auth.verifySession(`${Number(t) + 1}.${n}.${h}.${mac}`, bind), null);
  assert.equal(auth.verifySession(`${t}.${n}.${"0".repeat(32)}.${mac}`, bind), null);
  assert.equal(auth.verifySession(`${t}.${n}.${h}.${"0".repeat(64)}`, bind), null);
  for (const bad of ["", "x", `${t}.${n}.${h}`, `${value}.x`]) assert.equal(auth.verifySession(bad, bind), null);
  assert.equal(auth.verifySession(value, "short"), null);
  now += SESSION_MS;
  assert.equal(auth.verifySession(value, bind), null);

  const { code, expiresAt } = auth.issuePairCode();
  assert.equal(expiresAt, now + PAIR_CODE_MS);
  assert.equal(auth.redeemPairCode(code, "not-a-bind"), null, "no bind value, no session (and the code isn't used up)");
  assert.ok(auth.redeemPairCode(code, bind));
  assert.equal(auth.redeemPairCode(code, bind), null, "a code works once");
  const late = auth.issuePairCode().code;
  now += PAIR_CODE_MS;
  assert.equal(auth.redeemPairCode(late, bind), null, "a code expires");
  assert.equal(auth.redeemPairCode(undefined, bind), null);
  assert.match(auth.cookie("v"), /^ac_workbench_4321=v; Path=\/; HttpOnly; SameSite=Strict; Max-Age=\d+$/);
});

test("sign out browsers invalidates sessions across restart and unused links, preserving the app credential", () => {
  const opts = { key: WORKBENCH_KEY, port: 4321, instance: INSTANCE, dataDir: mkdtempSync(join(root, "sign-out-")) };
  const auth = new WorkbenchAuth(opts);
  const bind = "a".repeat(64);
  const cookie = auth.issueSession(bind);
  const link = auth.issuePairCode();
  auth.signOutBrowsers();
  assert.equal(auth.redeemPairCode(link.code, bind), null);
  const restarted = new WorkbenchAuth(opts);
  assert.equal(restarted.verifySession(cookie, bind), null);
  assert.ok(restarted.verifySession(auth.issueSession(bind), bind));
  assert.deepEqual(
    restarted.check({ headers: { authorization: "Bearer " + appBearer(opts.key, { pid: process.pid, instance: INSTANCE }) }, method: "GET" } as any),
    { ok: true, via: "app" },
  );
});

test("the app's bearer is derived from the key and the engine run: the key itself, another run's bearer, or a reused pid's, isn't accepted", () => {
  const run = { pid: 1234, instance: INSTANCE };
  const auth = new WorkbenchAuth({ key: WORKBENCH_KEY, port: 4321, ...run });
  const req = (authorization: string) => ({ headers: { authorization }, method: "GET" }) as any;
  assert.deepEqual(auth.check(req(`Bearer ${appBearer(WORKBENCH_KEY, run)}`)), { ok: true, via: "app" });
  const reusedPid = { pid: 1234, instance: "f".repeat(32) }; // an earlier run Windows gave the same pid
  for (const wrong of [
    `Bearer ${WORKBENCH_KEY}`,
    `Bearer ${appBearer(WORKBENCH_KEY, { ...run, pid: 1235 })}`,
    `Bearer ${appBearer(WORKBENCH_KEY, reusedPid)}`,
    `Bearer ${appBearer("f".repeat(48), run)}`,
    "Basic x",
  ]) {
    assert.equal(auth.check(req(wrong)).ok, false, wrong.slice(0, 20));
  }
});

/** A raw request (fetch can't set Host, Origin or Sec-Fetch-Site). */
function raw(port: number, method: string, path: string, headers: Record<string, string> = {}, body?: string) {
  return new Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: string }>((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port, method, path, headers: { host: `127.0.0.1:${port}`, ...headers } }, (res) => {
      let text = "";
      res.on("data", (c) => (text += c));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: text }));
    });
    req.on("error", reject);
    if (method === "GET") req.end();
    else req.end(body ?? "{}");
  });
}

test("the server: default deny, credentials that can't climb, pairing, cross-site checks, server.json", async () => {
  const port = await freePort();
  const db = openDb(":memory:");
  const integrations = new Integrations();
  const agentKey = ensureAgentKey(dataDir);
  const grants = new Grants();
  const messaging = {
    grants,
    access: new AgentAccess(db),
    bindLimiter: new BindLimiter(),
    projects: new Projects(db),
    tools: new AgentTools().register(whoamiTool),
    messenger: new Messenger(db, integrations, { projects: new Projects(db), access: new AgentAccess(db) }),
    agentKey: () => agentKey,
  };
  const workingState = new WorkingState(db);
  const workClaims = new WorkClaims(db, workingState, { access: messaging.access, projectOf: (w) => messaging.projects.place(w)?.project?.id ?? null });
  let launched = false,
    bookmarked = true;
  const launcher = new SessionLauncher(
    { id: "fake", name: "Fake", help: "A test launcher." },
    () => {
      launched = true;
      return {
        ready: Promise.resolve(),
        stop: async () => {
          launched = false;
        },
        release() {},
        ended: () => !launched,
        key: () => (launched ? "fake:1" : undefined),
      };
    },
    new LimitStore(join(root, "launcher.json")),
    {
      candidate: () => (bookmarked ? { workspace: root, token: "selection" } : undefined),
      forget() {
        bookmarked = false;
      },
    },
  );
  const descriptor = {
    id: "fixture-local",
    provider: "fixture",
    executionEnvironment: "Trusted Local",
    installation: "private-path",
    installationIdentity: "test-machine",
    configuration: "fixed",
    harness: "fixture",
    harnessVersion: "1",
    build: "synthetic",
    destination: "loopback",
    disclosure: "Fixture only",
  };
  const registry = new Registry(db);
  for (const op of coreCapabilities) registry.observe({ ...profileQuery(descriptor, op), source: { kind: "qualification", id: "test" }, value: true });
  const profile = new ExecutionProfile(descriptor, registry, new AuditLog(db));
  const protectedLauncher = new SessionLauncher(
    { id: descriptor.id, name: "Fixture", help: "" },
    (_folder, _limits, _token, authorized) => {
      assert.ok(authorized());
      const release = integrations.enroll({
        id: "fixture-local",
        workbench: { desktopOnly: true, conversation: () => [{ id: "1", role: "user", text: "private" }] },
        replies: { send: () => ({ id: "sent" }), status: () => undefined },
      });
      return { ready: Promise.resolve(), key: () => "fixture-local:1", ended: () => false, stop: async () => {}, release };
    },
    undefined,
    undefined,
    { profile },
  );
  const server = startServer({
    db,
    engine: new Engine(db, []),
    requests: new Requests(),
    webDir: join(root, "web"),
    dataDir,
    port,
    integrations,
    messaging,
    workingState,
    workClaims,
    launchers: [launcher, protectedLauncher],
  });
  await new Promise((ok) => server.once("listening", ok));
  const base = `http://127.0.0.1:${port}`;
  const origin = { origin: base };
  try {
    // The workbench key is made in the data folder; server.json holds port, pid and the hook key, nothing else.
    const workbenchKey = readFileSync(workbenchKeyPath(dataDir), "utf8").trim();
    const info = readServerFile(dataDir)!;
    assert.deepEqual(Object.keys(JSON.parse(readFileSync(join(dataDir, "server.json"), "utf8"))).sort(), ["hookKey", "instance", "pid", "port"]);
    assert.match(info.instance, /^[0-9a-f]{32}$/);
    assert.notEqual(info.hookKey, workbenchKey);
    assert.ok(!readFileSync(join(dataDir, "server.json"), "utf8").includes(workbenchKey));
    const key = { authorization: `Bearer ${appBearer(workbenchKey, info)}` };
    // The owner's working-state routes: a project's agent setting, and decisions that must name something that exists.
    const owner = async (route: string, body: unknown) =>
      raw(port, "POST", `/api/v1/working-state/${route}`, { ...key, origin: `http://127.0.0.1:${port}` }, JSON.stringify(body));
    assert.equal((await owner("projects", { project: join(root, "fixture-project"), mode: "ask" })).status, 200);
    assert.equal((await owner("projects", { project: join(root, "fixture-project"), mode: "always" })).status, 409);
    assert.equal((await owner("requests", { action: "approve", request: "missing" })).status, 409);
    assert.equal((await owner("claims", { action: "promote", claim: "missing" })).status, 400);
    assert.equal((await owner("claims", { action: "revoke", claim: "missing" })).status, 409);
    assert.equal((await owner("proposals", { action: "confirm", proposal: "missing" })).status, 409);

    // Session launchers: the page lists what this engine can open; the owner opens and closes one by its id.
    const launch = async (body: unknown) =>
      raw(port, "POST", "/api/v1/workbench/launchers", { ...key, origin: `http://127.0.0.1:${port}` }, JSON.stringify(body));
    const launchable = async () => JSON.parse((await raw(port, "GET", "/api/v1/workbench/launchers", key)).body).launchers;
    assert.equal((await launchable())[0].recovery.token, "selection");
    assert.equal((await launch({ id: "fake", action: "recover" })).status, 400);
    assert.equal((await launch({ id: "fake", action: "recover", token: "stale" })).status, 409);
    assert.equal((await launch({ id: "fake", action: "recover", token: "selection" })).status, 200);
    assert.equal((await launch({ id: "fake", action: "close" })).status, 200);
    bookmarked = true;
    assert.equal((await launch({ id: "fake", action: "open", workspace: root })).status, 409);
    assert.equal((await launch({ id: "fake", action: "discard", token: "stale" })).status, 409);
    assert.equal((await launch({ id: "fake", action: "discard", token: "selection" })).status, 200);
    assert.equal((await launchable())[0].recovery, undefined);
    const config = (await launchable())[0].limits;
    assert.equal(config.editable, true);
    assert.deepEqual(config.values, DEFAULT_LIMITS);
    const limitPath = "/api/v1/workbench/launchers/limits";
    const saveBody = JSON.stringify({ id: "fake", limits: { ...DEFAULT_LIMITS, modelTurns: 3 } });
    const saveLimits = () => raw(port, "POST", limitPath, { ...key, origin: "http://127.0.0.1:" + port }, saveBody);
    assert.equal((await saveLimits()).status, 200);
    assert.equal((await launchable())[0].limits.values.modelTurns, 3);
    assert.equal((await launch({ id: "grok-acp", action: "open", workspace: root })).status, 404, "a kind this engine has no launcher for");
    assert.equal((await launch({ id: "fake", action: "open", workspace: "relative" })).status, 400);
    assert.equal((await launch({ id: "fake", action: "open" })).status, 400);
    assert.equal((await launch({ id: "fake", action: "restart", workspace: root })).status, 400);
    assert.equal((await launch({ id: "fake", action: "open", workspace: join(root, "missing") })).status, 409);
    assert.equal(launched, false);
    const opened = await launch({ id: "fake", action: "open", workspace: root });
    assert.deepEqual([opened.status, JSON.parse(opened.body)], [200, { key: "fake:1" }]);
    assert.deepEqual((await launchable())[0].session.state, "open");
    assert.equal((await saveLimits()).status, 400);
    assert.equal((await launch({ id: "fake", action: "close" })).status, 200);
    assert.deepEqual([launched, (await launchable())[0].session], [false, null]);

    // Public: which engine this is, and the page itself.
    assert.deepEqual(JSON.parse((await raw(port, "GET", "/api/v1/engine")).body), { name: "agent-connector", pid: process.pid, instance: info.instance });
    assert.equal((await fetch(`${base}/`)).status, 200);
    assert.equal((await raw(port, "GET", "/api/v1/engine", { host: "evil.example" })).status, 403);

    // Every workbench route, read or write, refuses a caller with no credential. /api/token is gone.
    const reads = [
      "/api/v1/billing",
      "/api/token",
      "/api/sessions",
      "/api/sessions/claude%3As1",
      "/api/summary",
      "/api/stats?edges=1,2",
      "/api/requests",
      "/api/hooks",
      "/api/quotas",
      "/api/registry",
      "/api/integrations",
      "/api/sessions/claude%3As1/conversation",
      "/api/sessions/claude%3As1/changes",
      "/api/sessions/claude%3As1/reply/abc",
      "/api/v1/messages",
      "/api/v1/messages/held",
      "/api/v1/knowledge/enrollment",
      "/api/v1/knowledge/records",
      "/api/v1/knowledge/candidates",
      "/api/v1/working-state/board",
      "/api/v1/working-state/events?task=t1",
      "/api/v1/working-state/designations/candidates?project=C%3A%5Cx",
      "/api/v1/sessions/claude%3As1/stop/abc",
      "/api/v1/workbench/session",
      "/api/v1/workbench/launchers",
      "/api/v1/messaging/contact",
      "/api/v1/messaging/policy",
      "/api/v1/messaging/cleanup",
      "/api/v1/messaging/access",
      "/api/v1/messaging/projects",
      "/api/v1/messaging/pairs",
      "/api/stream",
      "/api/not-a-route",
    ];
    const nativePath = "/api/v1/workbench/native-sessions";
    const nativeLookup = "/api/sessions/test%3Ablank?nativeRoot=missing";
    assert.equal((await raw(port, "GET", nativeLookup, key)).status, 404);
    const writes = [
      "/api/v1/workbench/launchers/profile",
      nativePath,
      limitPath,
      "/api/v1/workbench/launchers",
      "/api/v1/billing",
      "/api/v1/knowledge/search",
      "/api/v1/knowledge/candidates",
      "/api/v1/working-state/tasks",
      "/api/v1/working-state/requests",
      "/api/v1/working-state/claims",
      "/api/v1/working-state/proposals",
      "/api/v1/working-state/projects",
      "/api/v1/working-state/designations",
      "/api/requests/r1/decision",
      "/api/v1/knowledge/records",
      "/api/v1/knowledge/enrollment",
      "/api/sessions/claude%3As1/open",
      "/api/sessions/claude%3As1/reply",
      "/api/v1/sessions/claude%3As1/stop",
      "/api/v1/dev/messages",
      "/api/v1/messages/m-0123456789ab/approve",
      "/api/v1/messages/m-0123456789ab/decline",
      "/api/quotas/refresh",
      "/api/hooks/claude",
      "/api/v1/workbench/pair-codes",
      "/api/v1/messaging/contact",
      "/api/v1/messaging/policy",
      "/api/v1/messaging/cleanup",
      "/api/v1/messaging/access",
      "/api/v1/messaging/purge",
      "/api/v1/messaging/sign-out-browsers",
      "/api/v1/messaging/messages/m-0123456789ab/resend",
      "/api/v1/messaging/exchanges/m-0123456789ab/extend",
      "/api/v1/messaging/exchanges/m-0123456789ab/stop",
      "/api/v1/messaging/access/reset",
      "/api/v1/messaging/projects",
      "/api/v1/messaging/directions",
      "/api/v1/messaging/pairs",
    ];
    for (const path of reads) assert.equal((await raw(port, "GET", path)).status, 401, `GET ${path}`);
    for (const path of writes) assert.equal((await raw(port, "POST", path, origin)).status, 401, `POST ${path}`);
    assert.equal((await raw(port, "GET", "/api/token", key)).status, 404, "no route hands out a credential");
    assert.equal((await raw(port, "GET", "/api/v1/knowledge/enrollment", key)).status, 200);

    const policyPath = "/api/v1/billing";
    const initial = JSON.parse((await raw(port, "GET", policyPath, key)).body);
    assert.equal(initial.rule.mode, "subscription");
    assert.equal(initial.editable, true);
    const off = { provider: null, revision: 0, rule: { ...initial.rule, mode: "strict" } };
    const save = (body: object) => raw(port, "POST", policyPath, { ...key, ...origin }, JSON.stringify(body));
    assert.equal((await save({ revision: 0, subscriptionOnly: false, issuedBy: "owner" })).status, 409);
    assert.equal(JSON.parse((await save(off)).body).rule.mode, "strict");
    assert.equal((await save(off)).status, 409);
    assert.equal(JSON.parse((await save({ revision: 1, provider: null, rule: initial.rule })).body).rule.mode, "subscription");
    // Agent, grant and hook credentials, however presented, are not workbench credentials.
    const impostors: Record<string, string>[] = [
      { "x-agent-key": agentKey },
      { authorization: `Bearer ${agentKey}` },
      { "x-agent-grants": "whatever" },
      { "x-hook-key": info.hookKey },
      { authorization: `Bearer ${info.hookKey}` },
      { authorization: `Bearer ${workbenchKey}` }, // the raw key: never accepted, it never travels
      { authorization: `Bearer ${appBearer(workbenchKey, { ...info, pid: process.pid + 1 })}` }, // another engine run's
      { authorization: `Bearer ${appBearer(workbenchKey, { ...info, instance: "0".repeat(32) })}` }, // an earlier run with this pid
    ];
    const change = JSON.stringify({ ...off, revision: 2 });
    for (const headers of impostors) {
      assert.equal((await raw(port, "POST", "/api/v1/billing", { ...headers, ...origin }, change)).status, 401);
      assert.equal((await raw(port, "POST", "/api/v1/knowledge/search", { ...headers, ...origin }, JSON.stringify({ query: "fixture" }))).status, 401);
      assert.equal((await raw(port, "GET", "/api/requests", headers)).status, 401, JSON.stringify(Object.keys(headers)));
      assert.equal((await raw(port, "POST", "/api/v1/workbench/pair-codes", { ...headers, ...origin })).status, 401);
      // An agent can't revoke, restore, register or approve anything: those are workbench actions.
      const revoke = JSON.stringify({ action: "restore", session: "claude:s1" });
      assert.equal((await raw(port, "POST", "/api/v1/messaging/access", { ...headers, ...origin }, revoke)).status, 401);
      // Nor write a task record or read the board: Shared Working State is owner-only in this increment.
      const task = JSON.stringify({ action: "import", file: { schema: "tasks/1", tasks: [{ id: "t1", title: "x", objective: "x", acceptance: ["x"] }] } });
      assert.equal((await raw(port, "POST", "/api/v1/working-state/tasks", { ...headers, ...origin }, task)).status, 401);
      assert.equal((await raw(port, "GET", "/api/v1/working-state/board", headers)).status, 401);
      assert.equal((await raw(port, "GET", "/api/v1/working-state/designations/candidates?project=C%3A%5Cx", headers)).status, 401);
      // Nor approve its own claim request, confirm its own completion, or turn on claiming for a project.
      for (const [route, body] of [
        ["requests", { action: "approve", request: "r1" }],
        ["proposals", { action: "confirm", proposal: "p1" }],
        ["projects", { project: "C:\\x", mode: "allow" }],
        ["designations", { action: "designate", project: "C:\\x", session: "claude:s1", role: "any" }],
      ] as const)
        assert.equal((await raw(port, "POST", `/api/v1/working-state/${route}`, { ...headers, ...origin }, JSON.stringify(body))).status, 401, route);
      // Nor approve its own held message.
      assert.equal((await raw(port, "POST", "/api/v1/messages/m-0123456789ab/approve", { ...headers, ...origin })).status, 401);
      assert.equal((await raw(port, "GET", "/api/v1/messages/held", headers)).status, 401);
      assert.equal(
        (await raw(port, "POST", "/api/v1/messaging/pairs", { ...headers, ...origin }, JSON.stringify({ action: "approve", a: "claude:a", b: "codex:b" })))
          .status,
        401,
      );
    }
    // The other way: the agent API takes no workbench credential, and the hook route only the hook key.
    assert.equal((await raw(port, "POST", "/api/v1/agent/bind", key)).status, 403);
    assert.equal((await raw(port, "POST", "/api/hook/claude/permission", key)).status, 403);
    assert.equal((await raw(port, "POST", "/api/hook/claude/permission", { "x-agent-key": agentKey })).status, 403);
    assert.equal(
      (await raw(port, "POST", "/api/hook/claude/permission", { "x-hook-key": info.hookKey })).status,
      400,
      "the hook key passes (an empty request is then refused)",
    );

    // The key's holder (the app) reads and changes.
    assert.equal((await fetch(`${base}/api/requests`, { headers: key })).status, 200);
    // Revoking a session's access through the workbench ends its live grants and is recorded; restoring lifts it.
    grants.issue("claude", "relay-1", "claude", { kind: "agent-session", agent: "claude", sessionId: "s1", workspace: null, evidence: [], trust: "routing" });
    const post = (path: string, body: object) =>
      fetch(`${base}${path}`, { method: "POST", headers: { ...key, "content-type": "application/json" }, body: JSON.stringify(body) });
    const enrollPath = "/api/v1/knowledge/enrollment",
      recordsPath = "/api/v1/knowledge/records";
    assert.equal((await post(enrollPath, { action: "invalid" })).status, 409);
    assert.equal((await post(recordsPath, { action: "submit" })).status, 409);
    assert.equal((await fetch(base + recordsPath, { method: "DELETE", headers: key })).status, 404);
    if (process.platform === "win32") {
      const reg = messaging.projects.register(root);
      assert.ok(reg.ok);
      const enrollment = crypto.randomUUID(),
        item = crypto.randomUUID();
      assert.equal((await post(enrollPath, { action: "enroll", root: reg.root, id: enrollment })).status, 200);
      assert.equal(
        (await post(recordsPath, { action: "submit", id: item, item, enrollment, predecessor: null, body: "Example citation https://example.org/spec" }))
          .status,
        200,
      );
      const page = (await (await fetch(base + recordsPath + "?enrollment=" + enrollment, { headers: key })).json()) as {
        rows: Array<{ id: string }>;
        next: string | null;
      };
      assert.equal(page.rows[0].id, item);
      assert.equal(page.next, null);
      const searchPath = "/api/v1/knowledge/search";
      const search = () => post(searchPath, { enrollment, query: "CITATION" });
      const found = await search();
      assert.equal(found.status, 200);
      assert.equal(found.headers.get("cache-control"), "no-store");
      assert.equal((await found.json()).rows[0].revision, item);
      const terms = { enrollment, query: "spec CITATION", match: "all" };
      assert.equal((await raw(port, "POST", searchPath, { "x-agent-key": agentKey, ...origin }, JSON.stringify(terms))).status, 401);
      const matched = await post(searchPath, terms);
      assert.equal(matched.status, 200);
      assert.equal(matched.headers.get("cache-control"), "no-store");
      assert.equal((await matched.json()).rows[0].revision, item);
      assert.equal((await post(searchPath, { ...terms, match: "unknown" })).status, 409);
      const candidatesPath = "/api/v1/knowledge/candidates";
      const candidates = await fetch(base + candidatesPath + "?enrollment=" + enrollment, { headers: key });
      assert.equal(candidates.status, 200);
      assert.deepEqual(await candidates.json(), { rows: [], next: null });
      assert.equal((await post(candidatesPath, { action: "dismiss", enrollment, id: crypto.randomUUID() })).status, 409);
      assert.equal((await post(candidatesPath, { action: "accept", enrollment, id: crypto.randomUUID() })).status, 400);
      assert.equal((await post(enrollPath, { action: "withdraw", id: enrollment })).status, 200);
      assert.equal((await search()).status, 409);
      assert.equal((await post(searchPath, terms)).status, 409);
      assert.equal((await fetch(base + candidatesPath + "?enrollment=" + enrollment, { headers: key })).status, 409);
      assert.equal((await fetch(base + recordsPath + "?enrollment=" + enrollment, { headers: key })).status, 409);
      assert.equal((await post(enrollPath, { action: "erase", id: enrollment })).status, 200);
    }

    assert.deepEqual(await (await post("/api/v1/messaging/access", { action: "revoke", session: "claude:s1", reason: "test" })).json(), {
      revoked: true,
      grantsEnded: 1,
    });
    assert.equal(grants.size, 0);
    const listed = (await (await fetch(`${base}/api/v1/messaging/access`, { headers: key })).json()) as any;
    assert.deepEqual(
      listed.revocations.map((r: any) => r.subject),
      [{ kind: "session", agent: "claude", sessionId: "s1" }],
    );
    assert.deepEqual(await (await post("/api/v1/messaging/access", { action: "restore", session: "claude:s1" })).json(), { restored: true });
    assert.equal((await post("/api/v1/messaging/access", { action: "revoke", session: "../etc" })).status, 400);
    assert.equal((await post("/api/v1/messaging/projects", { action: "register", path: "relative" })).status, 400);
    assert.equal((await post("/api/v1/messaging/directions", { action: "allow", from: "project-a", to: "project-b" })).status, 200);
    assert.equal((await post("/api/v1/messaging/pairs", { action: "approve", a: "claude:a", b: "codex:b" })).status, 200);
    assert.equal((await raw(port, "POST", "/api/quotas/refresh", key)).status, 200);
    // The registry page is read-only, and an engine started without a registry says so.
    assert.equal((await raw(port, "GET", "/api/registry", key)).status, 404);

    // Pairing: the app mints a code; the page (its own origin) trades it once, with its bind value, for a session.
    const bind = "c".repeat(64);
    const { code } = (await (await fetch(`${base}/api/v1/workbench/pair-codes`, { method: "POST", headers: key })).json()) as { code: string };
    assert.match(code, /^[0-9a-f]{32}$/);
    const pair = (headers: Record<string, string>, body: object) => raw(port, "POST", "/api/v1/workbench/pair", headers, JSON.stringify(body));
    assert.equal((await pair({}, { code, bind })).status, 403, "no Origin: not the page");
    assert.equal((await pair({ origin: "http://localhost:3000" }, { code, bind })).status, 403);
    assert.equal((await pair(origin, { code })).status, 403, "no bind value");
    const paired = await pair(origin, { code, bind });
    assert.equal(paired.status, 200);
    const setCookie = String(paired.headers["set-cookie"]);
    assert.match(setCookie, new RegExp(`^ac_workbench_${port}=[^;]+; Path=/; HttpOnly; SameSite=Strict; Max-Age=\\d+`));
    assert.equal((await pair(origin, { code, bind })).status, 403, "a code works once");
    const cookie = { cookie: setCookie.split(";")[0] };
    const page = { ...cookie, "x-workbench-bind": bind };
    assert.equal((await raw(port, "POST", limitPath, { ...page, ...origin }, saveBody)).status, 403);
    const launcherPath = "/api/v1/workbench/launchers";
    {
      const profilePath = launcherPath + "/profile";
      const current = async () => (await launchable()).find((l: { id: string }) => l.id === descriptor.id).profile;
      const decide = (decision: object, headers = key as Record<string, string>) =>
        raw(port, "POST", profilePath, { ...headers, ...origin }, JSON.stringify({ id: descriptor.id, decision }));
      const initial = await current();
      assert.equal(initial.consented, false);
      assert.equal(JSON.parse((await raw(port, "GET", launcherPath, page)).body).launchers.length, 1);
      const decision = { revision: initial.revision, accept: true, options: { collaboration: false, gracefulRecovery: false, crashRecovery: false } };
      assert.equal((await decide(decision, page)).status, 403);
      const start = { id: descriptor.id, action: "open", workspace: root };
      assert.equal((await launch(start)).status, 409);
      assert.equal((await decide(decision)).status, 200);
      assert.equal((await decide(decision)).status, 409);
      const revision = (await current()).revision;
      assert.equal((await launch({ ...start, revision: initial.revision })).status, 409);
      assert.equal((await raw(port, "POST", launcherPath, { ...page, ...origin }, JSON.stringify({ ...start, revision }))).status, 403);
      assert.equal((await launch({ ...start, revision })).status, 200);
      const sessionPath = "/api/sessions/fixture-local%3A1";
      assert.equal((await raw(port, "GET", sessionPath + "/conversation", page)).status, 404);
      assert.match((await raw(port, "GET", sessionPath + "/conversation", key)).body, /private/);
      assert.equal((await raw(port, "POST", sessionPath + "/reply", { ...page, ...origin }, JSON.stringify({ text: "test" }))).status, 403);
      assert.equal((await raw(port, "POST", "/api/v1/sessions/fixture-local%3A1/stop", { ...page, ...origin })).status, 403);
      assert.equal((await decide({ revision, accept: false })).status, 200);
      assert.equal(integrations.get("fixture-local"), undefined);
      assert.equal((await current()).consented, false);
      assert.equal((await launch({ ...start, revision })).status, 409);
    }
    bookmarked = true;
    assert.equal(JSON.parse((await raw(port, "GET", launcherPath, page)).body).launchers[0].recovery, undefined);
    assert.equal(
      (await raw(port, "POST", launcherPath, { ...page, ...origin }, JSON.stringify({ id: "fake", action: "discard", token: "selection" }))).status,
      403,
    );
    assert.ok(bookmarked);
    assert.equal(
      (await raw(port, "POST", launcherPath, { ...page, ...origin }, JSON.stringify({ id: "fake", action: "recover", token: "selection" }))).status,
      403,
    );
    assert.equal((await raw(port, "GET", nativeLookup, page)).status, 403);
    for (const action of ["preview", "create"])
      assert.equal((await raw(port, "POST", nativePath, { ...page, ...origin }, JSON.stringify({ action }))).status, 403);
    assert.equal(JSON.parse((await raw(port, "GET", policyPath, page)).body).editable, false);
    assert.equal((await raw(port, "POST", policyPath, { ...page, ...origin }, change)).status, 403);
    assert.equal(JSON.parse((await raw(port, "GET", policyPath, key)).body).rule.mode, "subscription");

    // Review finding 1: the browser sends this cookie to any server on 127.0.0.1, whatever its port. Replayed
    // without the page's bind value (which lives in that port's own storage), or with another, it's worthless.
    assert.equal((await raw(port, "GET", "/api/requests", cookie)).status, 401);
    assert.equal((await raw(port, "POST", "/api/quotas/refresh", { ...cookie, ...origin })).status, 401);
    assert.equal((await raw(port, "GET", "/api/requests", { ...cookie, "x-workbench-bind": "d".repeat(64) })).status, 401);

    // The page reads and changes; never across sites, never a change without the page's Origin.
    assert.equal((await raw(port, "GET", "/api/requests", page)).status, 200);
    assert.equal((await raw(port, "GET", "/api/requests", { ...page, "sec-fetch-site": "same-origin" })).status, 200);
    for (const site of ["cross-site", "same-site"])
      assert.equal((await raw(port, "GET", "/api/requests", { ...page, "sec-fetch-site": site })).status, 403, site);
    assert.equal((await raw(port, "POST", "/api/quotas/refresh", page)).status, 403, "a change needs the page's Origin");
    assert.equal((await raw(port, "POST", "/api/quotas/refresh", { ...page, origin: "http://localhost:3000" })).status, 403);
    assert.equal((await raw(port, "POST", "/api/quotas/refresh", { ...page, ...origin })).status, 200);
    // The event stream can't send headers: its bind value comes in the address, and only there.
    assert.equal((await raw(port, "GET", "/api/requests?bind=" + bind, cookie)).status, 401, "only the stream takes it from the address");
    const stream = await new Promise<number>((resolve, reject) => {
      const r = request({ host: "127.0.0.1", port, path: `/api/stream?bind=${bind}`, headers: { host: `127.0.0.1:${port}`, ...cookie } }, (res) => {
        resolve(res.statusCode ?? 0);
        res.destroy();
      });
      r.on("error", reject);
      r.end();
    });
    assert.equal(stream, 200);
    assert.equal((await raw(port, "GET", "/api/v1/workbench/session", page)).status, 200);
    // A page session can't mint codes (it can't sign in other browsers).
    assert.equal((await raw(port, "POST", "/api/v1/workbench/pair-codes", { ...page, ...origin })).status, 403);
    // A forged cookie is no session.
    assert.equal(
      (
        await raw(port, "GET", "/api/requests", {
          cookie: `ac_workbench_${port}=1.${"a".repeat(32)}.${"b".repeat(32)}.${"c".repeat(64)}`,
          "x-workbench-bind": bind,
        })
      ).status,
      401,
    );
    // Browser sign-out invalidates a previously paired browser while the app, hook and agent remain usable.
    const grant = grants.issue("claude", "relay-1", "claude", {
      kind: "agent-session",
      agent: "claude",
      sessionId: "s1",
      workspace: null,
      evidence: [],
      trust: "routing",
    });
    assert.ok(grant.ok);
    assert.deepEqual(await (await post("/api/v1/messaging/sign-out-browsers", { confirmed: true })).json(), { signedOut: true });
    assert.equal((await raw(port, "GET", "/api/v1/workbench/session", page)).status, 401);
    assert.equal((await raw(port, "GET", "/api/v1/workbench/session", key)).status, 200);
    assert.equal((await raw(port, "GET", "/api/v1/agent/tools", { "x-agent-key": agentKey })).status, 200);
    assert.equal(grants.pick([grant.grant.token], "relay-1", "claude")?.token, grant.grant.token);
    assert.equal(
      (await raw(port, "POST", "/api/hook/claude/permission", { "x-hook-key": info.hookKey })).status,
      400,
      "hook authentication still passes before payload validation",
    );
  } finally {
    server.close();
    server.closeAllConnections();
    db.close();
  }
});
