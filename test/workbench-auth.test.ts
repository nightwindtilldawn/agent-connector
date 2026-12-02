// Workbench authentication and the separation of credentials (docs/stage-7-design.md §7.11, §12):
// default deny for every workbench route, reads included; agent, grant and hook credentials can't climb;
// pairing; cross-site requests; what server.json holds.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { request } from "node:http";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WORKBENCH_KEY } from "./workbench-client.ts";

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
const { openDb } = await import("../src/db.ts");
const { Engine } = await import("../src/engine.ts");
const { Requests } = await import("../src/requests.ts");
const { startServer } = await import("../src/server.ts");
const { readServerFile } = await import("../src/server-file.ts");
const { Integrations } = await import("../src/messaging/integration.ts");
const { Grants } = await import("../src/messaging/grants.ts");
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

test("sessions: signed with the key, expire, survive a restart, end with a new key; codes work once and expire", () => {
  let now = 1_000_000;
  const auth = new WorkbenchAuth({ key: WORKBENCH_KEY, port: 4321, now: () => now });
  const value = auth.issueSession();
  assert.equal(auth.verifySession(value), now);
  // Another engine run with the same key accepts it; a new key doesn't.
  assert.equal(new WorkbenchAuth({ key: WORKBENCH_KEY, port: 4321, now: () => now }).verifySession(value), now);
  assert.equal(new WorkbenchAuth({ key: "f".repeat(48), port: 4321, now: () => now }).verifySession(value), null);
  // Tampered, malformed, expired.
  const [t, n, mac] = value.split(".");
  assert.equal(auth.verifySession(`${Number(t) + 1}.${n}.${mac}`), null);
  assert.equal(auth.verifySession(`${t}.${n}.${"0".repeat(64)}`), null);
  for (const bad of ["", "x", `${t}.${n}`, `${value}.x`]) assert.equal(auth.verifySession(bad), null);
  now += SESSION_MS;
  assert.equal(auth.verifySession(value), null);

  const { code, expiresAt } = auth.issuePairCode();
  assert.equal(expiresAt, now + PAIR_CODE_MS);
  assert.ok(auth.redeemPairCode(code));
  assert.equal(auth.redeemPairCode(code), null, "a code works once");
  const late = auth.issuePairCode().code;
  now += PAIR_CODE_MS;
  assert.equal(auth.redeemPairCode(late), null, "a code expires");
  assert.equal(auth.redeemPairCode(undefined), null);
  assert.match(auth.cookie("v"), /^ac_workbench_4321=v; Path=\/; HttpOnly; SameSite=Strict; Max-Age=\d+$/);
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
  const port = 49000 + Math.floor(Math.random() * 900);
  const db = openDb(":memory:");
  const integrations = new Integrations();
  const agentKey = ensureAgentKey(dataDir);
  const grants = new Grants();
  const messaging = {
    integrations,
    grants,
    tools: new AgentTools().register(whoamiTool),
    messenger: new Messenger(db, integrations),
    agentKey: () => agentKey,
  };
  const server = startServer({ db, engine: new Engine(db, []), requests: new Requests(), webDir: join(root, "web"), dataDir, port, messaging });
  await new Promise((ok) => server.once("listening", ok));
  const base = `http://127.0.0.1:${port}`;
  const origin = { origin: base };
  try {
    // The workbench key is made in the data folder; server.json holds port, pid and the hook key, nothing else.
    const workbenchKey = readFileSync(workbenchKeyPath(dataDir), "utf8").trim();
    const info = readServerFile(dataDir)!;
    assert.deepEqual(Object.keys(JSON.parse(readFileSync(join(dataDir, "server.json"), "utf8"))).sort(), ["hookKey", "pid", "port"]);
    assert.notEqual(info.hookKey, workbenchKey);
    assert.ok(!readFileSync(join(dataDir, "server.json"), "utf8").includes(workbenchKey));
    const key = { authorization: `Bearer ${workbenchKey}` };

    // Public: which engine this is, and the page itself.
    assert.deepEqual(JSON.parse((await raw(port, "GET", "/api/v1/engine")).body), { name: "agent-connector", pid: process.pid });
    assert.equal((await fetch(`${base}/`)).status, 200);
    assert.equal((await raw(port, "GET", "/api/v1/engine", { host: "evil.example" })).status, 403);

    // Every workbench route, read or write, refuses a caller with no credential. /api/token is gone.
    const reads = [
      "/api/token",
      "/api/sessions",
      "/api/sessions/claude%3As1",
      "/api/summary",
      "/api/stats?edges=1,2",
      "/api/requests",
      "/api/hooks",
      "/api/quotas",
      "/api/integrations",
      "/api/sessions/claude%3As1/conversation",
      "/api/sessions/claude%3As1/changes",
      "/api/sessions/claude%3As1/reply/abc",
      "/api/v1/messages",
      "/api/v1/sessions/claude%3As1/stop/abc",
      "/api/v1/workbench/session",
      "/api/stream",
      "/api/not-a-route",
    ];
    const writes = [
      "/api/requests/r1/decision",
      "/api/sessions/claude%3As1/open",
      "/api/sessions/claude%3As1/reply",
      "/api/v1/sessions/claude%3As1/stop",
      "/api/v1/dev/messages",
      "/api/quotas/refresh",
      "/api/hooks/claude",
      "/api/v1/workbench/pair-codes",
    ];
    for (const path of reads) assert.equal((await raw(port, "GET", path)).status, 401, `GET ${path}`);
    for (const path of writes) assert.equal((await raw(port, "POST", path, origin)).status, 401, `POST ${path}`);
    assert.equal((await raw(port, "GET", "/api/token", key)).status, 404, "no route hands out a credential");

    // Agent, grant and hook credentials, however presented, are not workbench credentials.
    const impostors: Record<string, string>[] = [
      { "x-agent-key": agentKey },
      { authorization: `Bearer ${agentKey}` },
      { "x-agent-grants": "whatever" },
      { "x-hook-key": info.hookKey },
      { authorization: `Bearer ${info.hookKey}` },
      { authorization: `Bearer ${workbenchKey}x` },
    ];
    for (const headers of impostors) {
      assert.equal((await raw(port, "GET", "/api/requests", headers)).status, 401, JSON.stringify(Object.keys(headers)));
      assert.equal((await raw(port, "POST", "/api/v1/workbench/pair-codes", { ...headers, ...origin })).status, 401);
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
    assert.equal((await raw(port, "POST", "/api/quotas/refresh", key)).status, 200);

    // Pairing: the key mints a code; the page (its own origin) trades it once for an HttpOnly, SameSite=Strict session.
    const { code } = (await (await fetch(`${base}/api/v1/workbench/pair-codes`, { method: "POST", headers: key })).json()) as { code: string };
    assert.match(code, /^[0-9a-f]{32}$/);
    assert.equal((await raw(port, "POST", "/api/v1/workbench/pair", {}, JSON.stringify({ code }))).status, 403, "no Origin: not the page");
    assert.equal((await raw(port, "POST", "/api/v1/workbench/pair", { origin: "http://localhost:3000" }, JSON.stringify({ code }))).status, 403);
    const paired = await raw(port, "POST", "/api/v1/workbench/pair", origin, JSON.stringify({ code }));
    assert.equal(paired.status, 200);
    const setCookie = String(paired.headers["set-cookie"]);
    assert.match(setCookie, new RegExp(`^ac_workbench_${port}=[^;]+; Path=/; HttpOnly; SameSite=Strict; Max-Age=\\d+`));
    assert.equal((await raw(port, "POST", "/api/v1/workbench/pair", origin, JSON.stringify({ code }))).status, 403, "a code works once");
    const cookie = { cookie: setCookie.split(";")[0] };

    // The session reads and changes from the page; never across sites, never a change without the page's Origin.
    assert.equal((await raw(port, "GET", "/api/requests", cookie)).status, 200);
    assert.equal((await raw(port, "GET", "/api/requests", { ...cookie, "sec-fetch-site": "same-origin" })).status, 200);
    for (const site of ["cross-site", "same-site"])
      assert.equal((await raw(port, "GET", "/api/requests", { ...cookie, "sec-fetch-site": site })).status, 403, site);
    assert.equal((await raw(port, "POST", "/api/quotas/refresh", cookie)).status, 403, "a change needs the page's Origin");
    assert.equal((await raw(port, "POST", "/api/quotas/refresh", { ...cookie, origin: "http://localhost:3000" })).status, 403);
    assert.equal((await raw(port, "POST", "/api/quotas/refresh", { ...cookie, ...origin })).status, 200);
    // A page session can't mint codes (it can't sign in other browsers).
    assert.equal((await raw(port, "POST", "/api/v1/workbench/pair-codes", { ...cookie, ...origin })).status, 403);
    // A wrong cookie is no session.
    assert.equal((await raw(port, "GET", "/api/requests", { cookie: `ac_workbench_${port}=1.${"a".repeat(32)}.${"b".repeat(64)}` })).status, 401);
  } finally {
    server.close();
    server.closeAllConnections();
    db.close();
  }
});
