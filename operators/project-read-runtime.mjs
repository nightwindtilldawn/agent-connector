import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdir, open } from "node:fs/promises";
import { createServer } from "node:net";
import { join } from "node:path";
import { appBearer } from "../app/engine.mjs";
import { openDb } from "../src/db.ts";
import { Engine } from "../src/engine.ts";
import { ClaudeMemoryAdmission } from "../src/knowledge/claude-admission.ts";
import { KnowledgeEnrollment } from "../src/knowledge/enrollment.ts";
import { isolatedClaudeEnvironment, pinnedClaudeExecutable } from "../src/knowledge/claude-read-launch.ts";
import { ClaudeReadPilot, registerClaudeMemoryReads } from "../src/knowledge/claude-read-pilot.ts";
import { dedicatedConfigDir, requireClaudeSubscriptionBilling, requirePersonalSubscription } from "../src/knowledge/claude-subscription.ts";
import { APPROVED_PROJECT_PROFILE, APPROVED_PROJECT_READ, createApprovedProjectReadLauncher } from "../src/knowledge/claude-task-launcher.ts";
import { AgentAccess } from "../src/messaging/access.ts";
import { ensureAgentKey } from "../src/messaging/agent-key.ts";
import { AgentTools } from "../src/messaging/agent-tools.ts";
import { AuditLog } from "../src/messaging/audit.ts";
import { BindLimiter, Grants } from "../src/messaging/grants.ts";
import { Integrations } from "../src/messaging/integration.ts";
import { Messenger } from "../src/messaging/messenger.ts";
import { canonicalPath, Projects } from "../src/messaging/projects.ts";
import { Requests } from "../src/requests.ts";
import { startServer } from "../src/server.ts";
import { runOwnerTask } from "../experiments/claude-qualification/owner-task-cleanup.mjs";
import { ApprovedProjectReads } from "./project-read-store.mjs";
import { approvedRepository, attemptStatus, MILESTONE, pilotParent, reserveAttempt } from "./project-read-reservation.mjs";

const control = "/api/v1/knowledge/claude-task";

async function availablePort() {
  const probe = createServer().listen(0, "127.0.0.1");
  await once(probe, "listening");
  const { port } = probe.address();
  await new Promise((resolve, reject) => probe.close(error => error ? reject(error) : resolve()));
  return port;
}

export async function runProjectRead(root, dataDir, signal, setStopped, claimed, phase) {
  phase("billing");
  requireClaudeSubscriptionBilling("launch");
  phase("project-selection");
  const projectRoot = canonicalPath(await approvedRepository(import.meta.dirname));
  assert.ok(projectRoot);
  const enrollment = randomUUID();
  const preview = openDb(":memory:");
  try {
    assert.deepEqual(new Projects(preview).register(projectRoot), { ok: true, root: projectRoot });
    const owner = new KnowledgeEnrollment(preview);
    assert.equal(owner.change({ action: "enroll", root: projectRoot, id: enrollment }).active?.available, true);
    createApprovedProjectReadLauncher({ root, dataDir, projectRoot, enrollment, profile: APPROVED_PROJECT_PROFILE,
      admission: new ClaudeMemoryAdmission(new AgentAccess(preview)) });
  } finally { preview.close(); }
  phase("account-location");
  const parent = await pilotParent();
  if (await attemptStatus(parent) !== "unused") return { state: "already-reserved" };
  phase("native-preflight");
  const preflight = join(root, "preflight");
  await mkdir(preflight);
  for (const name of ["workspace", "profile", "temp"]) await mkdir(join(preflight, name));
  const env = isolatedClaudeEnvironment(preflight, process.env.SystemRoot);
  env.CLAUDE_CONFIG_DIR = await dedicatedConfigDir();
  env.CLAUDE_CODE_DISABLE_AUTO_MEMORY = "1";
  signal.throwIfAborted();
  await requirePersonalSubscription(await pinnedClaudeExecutable(), env, join(preflight, "workspace"));
  const port = await availablePort();
  signal.throwIfAborted();

  // The atomic, retained reservation is consumed before the first possible model call.
  let dir;
  try { dir = await reserveAttempt(parent); }
  catch (error) { if (error.code === "EEXIST") return { state: "already-reserved" }; throw error; }
  claimed(dir);
  const file = join(dir, "pilot.sqlite");
  await (await open(file, "wx", 0o600)).close();
  const db = openDb(file);
  try {
    return await runReadWorkbench({ root, dataDir, db, port, projectRoot, enrollment, signal, setStopped, quote: MILESTONE, createLauncher: createApprovedProjectReadLauncher });
  } finally { db.close(); }
}

// Host composition only. The operator fixes the scope, record and launcher above. Offline
// verification supplies a new temporary ledger, generated record and loopback-only launcher.
export async function runReadWorkbench({ root, dataDir, db, port, projectRoot, enrollment = randomUUID(), signal, setStopped, quote, createLauncher }) {
  let server, pilot, owner, unit, stopping;
  let state = "incomplete";
  let running;
  const disconnect = new AbortController();
  function stop() {
    if (!unit || stopping) return;
    stopping = owner(control, { action: "stop", unit }).then(reply => {
      if (reply.status !== 200) disconnect.abort();
    }, () => disconnect.abort());
  }
  const audit = new AuditLog(db);
  const revision = randomUUID();
  const profile = APPROVED_PROJECT_PROFILE;
  for (const table of ["knowledge_enrollments", "knowledge_revisions", "knowledge_read_collections", "knowledge_read_items", "knowledge_read_units", "knowledge_read_debits", "audit_log"]) {
    assert.equal(db.prepare("SELECT count(*) AS n FROM " + table).get().n, 0, "The operator requires its own new ledger.");
  }
  try {
    db.exec("PRAGMA synchronous=FULL");
    audit.record({ kind: "user" }, "pilot-attempt", null, "reserved");
    const projects = new Projects(db), access = new AgentAccess(db), integrations = new Integrations(), tools = new AgentTools();
    const admission = new ClaudeMemoryAdmission(access);
    const store = new ApprovedProjectReads(db, revision, createHash("sha256").update(quote).digest("hex"));
    const launch = createLauncher({ root, dataDir, admission, projectRoot, enrollment, profile });
    class JoinedPilot extends ClaudeReadPilot {
      run(...args) { running = super.run(...args); return running; }
    }
    pilot = new JoinedPilot(db, store, profile, async task => {
      unit = task.unit;
      if (signal.aborted) { stop(); await stopping; throw Error("Stopped before launch."); }
      return await launch(task);
    });
    registerClaudeMemoryReads(tools, admission, store);
    const workbenchKey = randomBytes(24).toString("hex"), instance = randomBytes(16).toString("hex");
    const key = ensureAgentKey(dataDir);
    server = startServer({ db, dataDir, port, instance, workbenchKey, webDir: join(root, "web"), engine: new Engine(db, []),
      requests: new Requests(), integrations, claudeReadPilot: pilot, messaging: { agentKey: () => key, tools, projects, access,
        grants: new Grants(), bindLimiter: new BindLimiter(), memoryIntegration: admission.integration(), messenger: new Messenger(db, integrations, { projects, access }) } });
    await once(server, "listening");
    const base = "http://127.0.0.1:" + port;
    const headers = { origin: base, authorization: "Bearer " + appBearer(workbenchKey, { instance, pid: process.pid }), "content-type": "application/json" };
    owner = async (path, body, abort) => {
      const timeout = AbortSignal.timeout(abort ? 150000 : 10000);
      const response = await fetch(base + path, { headers, method: body ? "POST" : "GET", redirect: "error", body: body && JSON.stringify(body),
        signal: abort ? AbortSignal.any([abort, timeout]) : timeout });
      return { status: response.status, body: await response.json() };
    };
    const post = async (path, body) => { const reply = await owner(path, body); assert.equal(reply.status, 200); return reply.body; };
    signal.addEventListener("abort", stop);
    signal.throwIfAborted();
    const project = await post("/api/v1/messaging/projects", { action: "register", path: projectRoot });
    assert.equal(project.root, projectRoot);
    await post("/api/v1/knowledge/enrollment", { action: "enroll", root: projectRoot, id: enrollment });
    await post("/api/v1/knowledge/records", { action: "submit", enrollment, item: revision, id: revision, predecessor: null, body: quote });
    await post(control, { action: "trust", launchProfile: profile, epoch: null });
    await post(control, { action: "collection", enrollment, collection: null, name: "Task evidence", includeNew: false });
    const view = () => post(control + "?enrollment=" + enrollment + "&item=" + revision);
    await post(control, { action: "classify", enrollment, collection: (await view()).collection.id, items: [revision], share: true });
    const selected = await view();
    assert.deepEqual(selected.collection.classified, [revision]);
    assert.equal(selected.collection.includeNew, false);
    assert.deepEqual(store.view(enrollment).collection.classified, [revision]);
    signal.throwIfAborted();
    const result = await runOwnerTask(root, setStopped, () => owner(control, { action: "run", enrollment, collection: selected.collection.id,
      epoch: selected.epoch, prompt: APPROVED_PROJECT_READ }, disconnect.signal));
    const didStop = signal.aborted;
    if (didStop) { assert.equal(result.status, 409); }
    else {
      const usage = db.prepare("SELECT count(*) AS calls, sum(items) AS items, sum(bytes) AS bytes FROM knowledge_read_debits WHERE unit=?").get(unit);
      assert.ok(usage.calls === 2 && usage.items === 2 && usage.bytes > 0 && usage.bytes <= 4096);
      const reads = audit.recent().reverse().filter(r => r.actor.component === "knowledge-read" && r.outcome === "admitted");
      assert.deepEqual(reads.map(r => [r.action, r.subject]), [["search", unit], ["read", unit]]);
      assert.ok(result.status === 200 && result.body?.answer === quote);
      assert.equal(db.prepare("SELECT revoked FROM knowledge_read_units WHERE unit=?").get(unit)?.revoked, 1);
    }
    assert.deepEqual((await view()).units, []);
    await post(control, { action: "withdraw-trust", launchProfile: profile, epoch: selected.epoch });
    state = didStop ? "stopped" : "completed";
    return state === "completed" ? { state, exactAnswerVerified: true, debits: 2, activeUnits: 0 } : { state };
  } finally {
    signal.removeEventListener("abort", stop);
    await stopping;
    pilot?.close();
    await running?.catch(() => {});
    if (server?.listening) await new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });
    // Withdraw trust on failures as well. This store is private to the retained attempt.
    const settings = db.prepare("SELECT profile,epoch FROM knowledge_read_settings WHERE singleton=1").get();
    if (settings?.profile === profile) pilot?.change({ action: "withdraw-trust", launchProfile: profile, epoch: settings.epoch });
    audit.record({ kind: "system", component: "project-read-pilot" }, "pilot-attempt", null, state === "completed" ? "answer-verified" : state);
  }
}
