// Windows-only native integration check. Every ledger, profile and model response is disposable.
import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, readdir, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { appBearer, readServerFile, readWorkbenchKey, stopEngine } from "../../app/engine.mjs";
import { freePort } from "../../test/workbench-client.ts";
import { startScriptedModel } from "./scripted-model.mjs";

const control = "/api/v1/knowledge/claude-task";
const deployed = fileURLToPath(new URL("../../src/main.ts", import.meta.url));

function fixtureHomes(root) {
  return {
    AGENT_CONNECTOR_DATA: join(root, "engine"), AGENT_CONNECTOR_LOG: "0",
    CLAUDE_CONFIG_DIR: join(root, "claude"), CODEX_HOME: join(root, "codex"),
    GROK_HOME: join(root, "grok"), DSH_HOME: join(root, "deepseek"),
    GROK_BOT_DIR: join(root, "grok-bot"), ANTIGRAVITY_HOME: join(root, "antigravity"),
    APPDATA: join(root, "appdata"), LOCALAPPDATA: join(root, "local"),
  };
}

function client(base, bearer) {
  return async (path, body, authenticated = true) => {
    const headers = { origin: base, "content-type": "application/json" };
    if (authenticated) headers.authorization = "Bearer " + bearer;
    const response = await fetch(base + path, { headers, method: body ? "POST" : "GET",
      body: body && JSON.stringify(body), redirect: "error", signal: AbortSignal.timeout(body?.action === "run" ? 120000 : 5000) });
    return { status: response.status, body: await response.json() };
  };
}

async function checkStartup(root, enabled) {
  const port = await freePort(), homes = fixtureHomes(root), dataDir = homes.AGENT_CONNECTOR_DATA;
  await mkdir(dataDir, { recursive: true });
  const env = { ...homes, AGENT_CONNECTOR_PORT: String(port), HOME: root, USERPROFILE: root,
    PATH: join(process.env.SystemRoot, "System32"), SystemRoot: process.env.SystemRoot, TEMP: root, TMP: root };
  const child = fork(deployed, enabled ? ["--claude-memory-reads"] : [], { cwd: root, env, execArgv: [], stdio: ["ignore", "ignore", "ignore", "ipc"], windowsHide: true });
  const exit = once(child, "exit");
  try {
    let info;
    for (let i = 0; i < 100 && child.exitCode === null; i++) {
      info = readServerFile(dataDir);
      if (info?.pid === child.pid) break;
      await delay(50);
    }
    assert.equal(info?.pid, child.pid, "engine did not publish readiness");
    const owner = client("http://127.0.0.1:" + port, appBearer(readWorkbenchKey(dataDir), info));
    assert.equal((await owner(control, undefined, false)).status, 401);
    const view = await owner(control);
    assert.equal(view.status, 200);
    assert.equal(view.body.available, enabled);
    if (enabled) {
      assert.equal(view.body.profile, null);
      assert.equal(view.body.taskMs, 90000);
      assert.deepEqual(view.body.units, []);
      assert.match(view.body.launchProfile, /^[0-9a-f]{64}$/);
    } else assert.equal((await owner(control, { action: "trust" })).status, 403);
  } finally {
    assert.equal(await stopEngine({ child, dataDir, exit }), "clean");
    assert.equal(readServerFile(dataDir), null);
  }
}

async function checkTask(root, localTemp) {
  const { openDb } = await import("../../src/db.ts");
  const { Engine } = await import("../../src/engine.ts");
  const { createWorkbenchClaudeReads } = await import("../../src/knowledge/workbench-claude-reads.ts");
  const { nativeReadTools } = await import("../../src/knowledge/claude-read-launch.ts");
  const { AgentAccess } = await import("../../src/messaging/access.ts");
  const { ensureAgentKey } = await import("../../src/messaging/agent-key.ts");
  const { AgentTools } = await import("../../src/messaging/agent-tools.ts");
  const { AuditLog } = await import("../../src/messaging/audit.ts");
  const { BindLimiter, Grants } = await import("../../src/messaging/grants.ts");
  const { Integrations } = await import("../../src/messaging/integration.ts");
  const { Messenger } = await import("../../src/messaging/messenger.ts");
  const { Projects } = await import("../../src/messaging/projects.ts");
  const { Requests } = await import("../../src/requests.ts");
  const { startServer } = await import("../../src/server.ts");
  const enrollment = randomUUID(), revision = randomUUID(), withheld = randomUUID();
  const query = "Generated fixture " + randomUUID(), visible = query + " shared " + randomUUID(), hidden = query + " owner-only " + randomUUID();
  const viewPath = control + "?enrollment=" + enrollment + "&item=" + revision + "&item=" + withheld;
  const workspace = join(root, "project"), dataDir = join(root, "engine");
  await mkdir(workspace); await mkdir(dataDir);
  let phase = 0, unit, server, owner;
  const db = openDb(join(dataDir, "ledger.db"));
  const model = await startScriptedModel(false, false, undefined, undefined, async req => {
    const stage = phase++, history = JSON.stringify(req.messages);
    const text = value => [{ type: "text", text: value }];
    const tool = (id, name, input) => [{ type: "tool_use", id, name, input }];
    assert.ok(!history.includes(hidden));
    if (stage < 3) assert.ok(!history.includes(visible));
    if (stage === 0) {
      assert.equal((await readdir(localTemp)).filter(name => name.startsWith("ac-workbench-claude-")).length, 1);
      assert.deepEqual((await owner(viewPath)).body.units, []);
      return text("Ready.");
    }
    if (stage === 1) return tool("toolu_generated_search", nativeReadTools[0], { query });
    const input = req.messages.filter(m => m.role === "user").at(-1).content.find(b => b.type === "tool_result");
    assert.ok(input && !input.is_error);
    const result = JSON.parse(typeof input.content === "string" ? input.content : input.content[0].text);
    const view = (await owner(viewPath)).body;
    assert.equal(view.units.length, 1);
    assert.equal(view.units[0].unit, view.active.unit);
    assert.equal(view.units[0].enrollment, enrollment);
    unit = view.active.unit;
    if (stage === 2) {
      assert.deepEqual(result.matches, [{ revision, digest: createHash("sha256").update(visible).digest("hex") }]);
      return tool("toolu_generated_read", nativeReadTools[1], result.matches[0]);
    }
    assert.equal(stage, 3);
    assert.equal(result.source.quote, visible);
    return text(result.source.quote);
  });
  try {
    const projects = new Projects(db), access = new AgentAccess(db), tools = new AgentTools(), integrations = new Integrations();
    const port = await freePort(), instance = randomUUID().replaceAll("-", ""), workbenchKey = randomUUID().replaceAll("-", "");
    const key = ensureAgentKey(dataDir);
    server = startServer({ db, dataDir, port, instance, workbenchKey, engine: new Engine(db, []), webDir: join(root, "web"),
      requests: new Requests(), integrations,
      startClaudeReads: () => createWorkbenchClaudeReads({ db, dataDir, tools, access }, { modelUrl: model.url, modelToken: model.token }),
      messaging: { tools, projects, access, agentKey: () => key,
        bindLimiter: new BindLimiter(), grants: new Grants(), messenger: new Messenger(db, integrations, { projects, access }) } });
    await once(server, "listening");
    owner = client("http://127.0.0.1:" + port, appBearer(workbenchKey, { instance, pid: process.pid }));
    const ok = async (path, body) => { const reply = await owner(path, body); assert.equal(reply.status, 200); return reply.body; };
    const project = await ok("/api/v1/messaging/projects", { action: "register", path: workspace });
    await ok("/api/v1/knowledge/enrollment", { action: "enroll", id: enrollment, root: project.root });
    for (const [id, body] of [[revision, visible], [withheld, hidden]]) {
      await ok("/api/v1/knowledge/records", { action: "submit", enrollment, item: id, id, predecessor: null, body });
    }
    const initial = await ok(viewPath);
    assert.equal(initial.profile, null); assert.equal(initial.collection, null);
    const trust = { action: "trust", launchProfile: initial.launchProfile, epoch: null };
    assert.equal((await owner(control, trust, false)).status, 401);
    await ok(control, trust);
    await ok(control, { action: "collection", enrollment, collection: null, name: "Generated selection", includeNew: false });
    const before = await ok(viewPath);
    assert.deepEqual(before.collection.classified, []);
    await ok(control, { action: "classify", enrollment, collection: before.collection.id, items: [revision], share: true });
    const selected = await ok(viewPath);
    assert.deepEqual(selected.collection.classified, [revision]); assert.equal(selected.collection.includeNew, false);
    const result = await ok(control, { action: "run", enrollment, collection: selected.collection.id, epoch: selected.epoch,
      prompt: "Find the generated fixture and return its complete quote." });
    assert.equal(result.answer, visible); assert.equal(phase, 4); assert.equal(model.failure(), undefined);
    const after = await ok(viewPath);
    assert.deepEqual(after.units, []); assert.equal(after.active, null);
    assert.equal(db.prepare("SELECT revoked FROM knowledge_read_units WHERE unit=?").get(unit).revoked, 1);
    assert.equal(db.prepare("SELECT count(*) AS n FROM knowledge_read_debits WHERE unit=?").get(unit).n, 2);
    const audit = new AuditLog(db).recent().reverse().filter(r => r.outcome === "admitted");
    assert.deepEqual(audit.map(r => [r.action, r.subject]), [["search", unit], ["read", unit]]);
    assert.ok(!(await readdir(localTemp)).some(name => name.startsWith("ac-workbench-claude-")), "unconfirmed native task cleanup");
    await ok(control, { action: "withdraw-trust", launchProfile: initial.launchProfile, epoch: selected.epoch });
    assert.equal((await ok(viewPath)).profile, null);
  } finally {
    if (server?.listening) await new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });
    await model.close(); db.close();
  }
}

if (process.platform !== "win32" || process.argv.length !== 2) throw Error("Run this offline fixture on Windows without arguments.");
const temp = await realpath(tmpdir()), isolated = await mkdtemp(join(temp, "ac-workbench-offline-"));
let safeToRemove = true;
try {
  process.env.TEMP = isolated;
  process.env.TMP = isolated;
  const root = await mkdtemp(join(await realpath(tmpdir()), "ac-workbench-test-"));
  Object.assign(process.env, fixtureHomes(root));
  await checkStartup(join(root, "default"), false);
  await checkStartup(join(root, "enabled"), true);
  safeToRemove = false;
  await checkTask(root, isolated);
  safeToRemove = true;
} finally {
  // A failed assertion after the launcher confirmed teardown can release the fixture.
  // If any native workspace remains, retain it for inspection.
  if (!safeToRemove) safeToRemove = !(await readdir(isolated)).some(name => name.startsWith("ac-workbench-claude-"));
  if (safeToRemove && await realpath(isolated) === isolated && dirname(isolated) === temp && basename(isolated).startsWith("ac-workbench-offline-")) {
    await rm(isolated, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  } else console.error("Retained generated fixture directory under TEMP:", basename(isolated));
}
console.log(JSON.stringify({ defaultAvailable: false, flaggedAvailable: true, unauthenticatedStatus: 401,
  generatedRecords: 2, sharedSearchMatches: 1, exactSharedQuote: true, admittedOperations: ["search", "read"],
  debits: 2, activeUnitsAfterReturn: 0, grantRevoked: true, trustWithdrawn: true, scratchRemoved: true }));
