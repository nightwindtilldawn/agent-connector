import electron from "electron";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { randomBytes, randomUUID } from "node:crypto";
const dir = mkdtempSync(join(tmpdir(), "ac-knowledge-ui-"));
for (const variable of ["CLAUDE_CONFIG_DIR", "CODEX_HOME", "AGENT_CONNECTOR_DATA", "GROK_HOME", "DSH_HOME", "GROK_BOT_DIR"]) {
  process.env[variable] = join(dir, variable);
  mkdirSync(process.env[variable]);
}
process.env.AGENT_CONNECTOR_NO_CODEX_TRUST = "1";
const { openDb } = await import("../../src/db.ts");
const { Engine } = await import("../../src/engine.ts");
const { Requests } = await import("../../src/requests.ts");
const { Integrations } = await import("../../src/messaging/integration.ts");
const { Projects } = await import("../../src/messaging/projects.ts");
const { startServer } = await import("../../src/server.ts");
const { freePort } = await import("../../test/workbench-client.ts");
const { appBearer } = await import("../../app/engine.mjs");
const db = openDb(":memory:"),
  instance = randomBytes(16).toString("hex"),
  workbenchKey = randomBytes(32).toString("hex"),
  port = await freePort();
const project = join(dir, "synthetic-project");
mkdirSync(project);
const projects = new Projects(db);
const registration = projects.register(project);
if (!registration.ok) throw Error("Fixture project failed to register.");
const { SessionMemory } = await import("../../src/knowledge/session-memory.ts");
const sessionMemory = new SessionMemory(db, () => engine.emit("change"), () => [
  { agent: "codex", name: "Codex", profile: "codex-fixture-v1", recipient: "Synthetic Codex thread and local client" },
  { agent: "claude", name: "Claude Code", profile: "claude-fixture-v1", recipient: "Synthetic Claude Code process and local client" },
]);
const sessionPreview = process.argv.includes("--session-memory");

// Stand in for one MCP connection. Only its display code crosses into the owner UI
// fixture. No provider is involved.
async function sessionFixture(child) {
  const sleep = () => new Promise((resolve) => setTimeout(resolve, 60));
  async function wait(ready) {
    while (!ready()) {
      if (child.exitCode !== null || child.signalCode !== null) throw Error("Window closed before session checks finished.");
      await sleep();
    }
  }
  await wait(() => db.prepare("SELECT id FROM knowledge_enrollments WHERE withdrawn_at IS NULL").get());
  const root = registration.root;
  const principal = {
    kind: "agent-session", agent: "codex", sessionId: randomUUID(), workspace: root,
    project: {kind: "folder", id: root}, trust: "routing", evidence: [],
  };
  const sessionBinding = {};
  const grantExpiresAt = Date.now() + 600000;
  const call = (name, args) => sessionMemory.tools().find(t => t.name === "project_memory_" + name).run({
    principal, integration: principal.agent, sessionWorkspace: root, sessionBinding, sessionChannel:"a".repeat(64), grantExpiresAt, args, projectProfile:"codex-fixture-v1",
    idempotencyKey: randomUUID(), transportCurrent: () => true, sessionExpiresAt: () => grantExpiresAt,
  });
  await wait(() => existsSync(join(dir,"manual-policy")));
  const { code } = await call("request", {});
  if (!code) throw Error("Expected a project memory request.");
  writeFileSync(join(dir,"display-code"), code, {flag:"wx"});
  await wait(() => existsSync(join(dir,"approved")));
  if (!(await call("search",{query:"synthetic"})).error) throw Error("Write-only grant allowed a read.");
  const finding = {body:"Synthetic contribution",grounds:"Synthetic test evidence"};
  if (!(await call("contribute",finding)).revision) throw Error("Missing synthetic contribution.");
  await wait(() => existsSync(join(dir,"disconnect")));
  // Simulate a directory identity mismatch without unregistering (which would withdraw the enrollment).
  const enrollment = db.prepare("SELECT id,directory_identity FROM knowledge_enrollments WHERE withdrawn_at IS NULL").get();
  const identity = db.prepare("UPDATE knowledge_enrollments SET directory_identity=? WHERE id=?");
  identity.run("synthetic-outage", enrollment.id);
  await wait(() => existsSync(join(dir,"revoked")));
  identity.run(enrollment.directory_identity, enrollment.id);
  if (!(await call("contribute",finding)).error) throw Error("Revoked session could still contribute.");
  writeFileSync(join(dir,"checked"),"",{flag:"wx"});
  await wait(() => existsSync(join(dir,"project-policy")));
  if ((await call("status",{})).read) throw Error("Manual revocation was lost on a mode change.");
  writeFileSync(join(dir,"blocked"),"",{flag:"wx"});
  await wait(() => existsSync(join(dir,"restored")));
  const inherited = await call("status",{});
  if(!inherited.read || inherited.contribute) throw Error("Unexpected inherited rights.");
  if (!(await call("contribute",finding)).error) throw Error("Inherited read-only grant allowed a write.");
  await wait(() => existsSync(join(dir,"excluded")));
  if (!(await call("search",{query:"synthetic"})).error) throw Error("Excluded session could still read.");
  writeFileSync(join(dir,"finished"),"",{flag:"wx"});
  await wait(() => existsSync(join(dir,"policy-outage")));
  identity.run("policy-outage", enrollment.id);
  await wait(() => existsSync(join(dir,"disabled")));
  identity.run(enrollment.directory_identity, enrollment.id);
  if ((await call("status",{})).read) throw Error("Session regained access after disabling project trust.");
}
const engine = new Engine(db, []);
// Isolated UI fixture. The ordinary engine has no qualified launch adapter.
const observationsPreview = process.argv.includes("--claude-observations");
const pilotPreview = process.argv.includes("--claude-pilot") || observationsPreview;
const { ClaudeReadPilot } = await import("../../src/knowledge/claude-read-pilot.ts");
const { ClaudeTaskReads } = await import("../../src/knowledge/task-reads.ts");
const reads = pilotPreview ? new ClaudeTaskReads(db) : undefined;
const pilot = pilotPreview ? new ClaudeReadPilot(db, reads, "a".repeat(64), async task => {
  task.ready(randomUUID(), () => true);
  // Simulate only the model's choice of operations. Exercise the task's actual scoped read path.
  const caller = { unit: task.unit, audience: task.audience, profile: task.profile };
  const current = () => !task.signal.aborted;
  const result = reads.search(caller, "synthetic", randomUUID(), current);
  const hit = result?.matches[0];
  if (result?.authorizedEnrollment !== task.enrollment || result.matches.length !== 1 || !hit) throw Error("Expected one scoped search hit.");
  const evidence = reads.read(caller, hit.revision, hit.digest, randomUUID(), current);
  if (evidence?.authorizedEnrollment !== task.enrollment || evidence.source.quote !== "Revised synthetic observation" ||
      evidence.source.revision !== hit.revision || evidence.source.digest !== hit.digest || evidence.observations.length)
    throw Error("Expected the corrected revision with no outstanding observations.");
  if (observationsPreview) {
    // Cite the first word of the first shared match. Only a task the owner opted in can propose.
    const filed = reads.propose(caller, { revision: hit.revision, digest: hit.digest, start: 0, end: 7 }, randomUUID(), current);
    return filed ? "Synthetic observation filed." : "Synthetic task had no observation authority.";
  }
  return "Synthetic workbench task finished.";
}, undefined, undefined, observationsPreview) : undefined;
const integrations = new Integrations();
const blocked = process.argv.includes("--billing-blocked");
let host;
let blockedOptions;
if (blocked) {
  if (pilotPreview) throw Error("Use a separate run for the billing-blocked host.");
  const { createWorkbenchClaudeReads } = await import("../../src/knowledge/workbench-claude-reads.ts");
  const { AgentAccess } = await import("../../src/messaging/access.ts");
  const { AgentTools } = await import("../../src/messaging/agent-tools.ts");
  const { BindLimiter, Grants } = await import("../../src/messaging/grants.ts");
  const { Messenger } = await import("../../src/messaging/messenger.ts");
  const access = new AgentAccess(db);
  const tools = new AgentTools();
  const key = randomBytes(32).toString("hex");
  blockedOptions = {
    messaging: {
      projects, tools, access, grants: new Grants(), bindLimiter: new BindLimiter(),
      messenger: new Messenger(db, integrations, { projects, access }), agentKey: () => key,
    },
    startClaudeReads() {
      // Exercise the real host's refusal path with no deployment marker or offline provider.
      host = createWorkbenchClaudeReads({ db, dataDir: process.env.AGENT_CONNECTOR_DATA, tools, access });
      if (!host.billingBlocked) throw Error("Expected a billing-blocked host.");
      return host;
    },
  };
}
const viewer = process.argv.includes("--viewer");
const baseline = viewer && process.argv.includes("--before");
const server = startServer({
  sessionMemory,
  ...blockedOptions,
  claudeReadPilot: pilot,
  db,
  port,
  instance,
  workbenchKey,
  dataDir: process.env.AGENT_CONNECTOR_DATA,
  integrations,
  engine,
  requests: new Requests(),
  webDir: resolve(baseline ? "dist/before/dist/web" : "dist/web"),
});
await new Promise((r) => server.once("listening", r));
// Exercise the same background refreshes a live workbench receives during a running session.
const changes = setInterval(() => engine.emit("change"), 500);
try {
  const origin = "http://127.0.0.1:" + port;
  if (viewer) {
    const { rehearse } = await import("./viewer.mjs");
    await rehearse({ db, project, origin, dir, bearer: appBearer(workbenchKey, { pid: process.pid, instance }), baseline });
  } else await runKnowledge(origin);
} finally {
  clearInterval(changes);
  server.closeAllConnections();
  server.close();
  await host?.shutdown();
  db.close();
  rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 });
}

async function runKnowledge(origin) {
  if (blocked) {
    // Exercise a complete owner request while trust and the collection are current, before testing the UI.
    const { KnowledgeEnrollment } = await import("../../src/knowledge/enrollment.ts");
    const owner = new KnowledgeEnrollment(db);
    const enrollment = randomUUID();
    owner.change({ action: "enroll", id: enrollment, root: project });
    const control = host.claudeReadPilot;
    const { launchProfile } = control.view(enrollment);
    control.change({ action: "trust", launchProfile, epoch: null });
    control.change({ action: "collection", enrollment, collection: null, name: "Task evidence", includeNew: false });
    const { epoch, collection } = control.view(enrollment);
    if (!epoch || !collection) throw Error("Expected a trusted fixture and collection.");
    const refused = await fetch(origin + "/api/v1/knowledge/claude-task", {
      method: "POST",
      headers: { authorization: "Bearer " + appBearer(workbenchKey, { pid: process.pid, instance }), origin, "content-type": "application/json" },
      body: JSON.stringify({ action: "run", enrollment, epoch, collection: collection.id, prompt: "Synthetic refusal check" }),
    });
    if (refused.status !== 403 || !(await refused.json()).error?.includes("Billing cannot be verified")) throw Error("Expected billing refusal.");
    control.change({ action: "withdraw-trust", launchProfile, epoch });
    owner.change({ action: "withdraw", id: enrollment });
  }
  const paired = await fetch(origin + "/api/v1/workbench/pair-codes", {
    method: "POST",
    headers: { authorization: "Bearer " + appBearer(workbenchKey, { pid: process.pid, instance }), origin },
  });
  if (!paired.ok) throw Error("Isolated pairing failed");
  const { code } = await paired.json();
  const child = spawn(electron, ["experiments/knowledge-workbench/window.cjs"], {
    stdio: "inherit",
    windowsHide: true,
    env: {
      ...process.env, KNOWLEDGE_PREVIEW_URL: origin + "/#pair=" + code, KNOWLEDGE_PREVIEW_PROFILE: join(dir, "profile"),
      KNOWLEDGE_PILOT_PREVIEW: String(pilotPreview), KNOWLEDGE_OBSERVATIONS_PREVIEW: String(observationsPreview),
      KNOWLEDGE_BILLING_BLOCKED: String(blocked),
      KNOWLEDGE_SESSION_PREVIEW: sessionPreview ? dir : "",
    },
  });
  const killed = setTimeout(() => child.kill(), 45000);
  const closed = new Promise((r) => child.on("close", r));
  const result = await (async () => {
    try {
      if (sessionPreview) await sessionFixture(child);
      return await closed;
    } finally {
      clearTimeout(killed);
      if (child.exitCode === null && child.signalCode === null) child.kill();
      await closed;
    }
  })();
  if (result !== 0) throw Error("UI acceptance failed");
  if (blocked) {

    if (db.prepare("SELECT COUNT(*) n FROM audit_log WHERE action='billing-task' AND outcome='denied'").get().n !== 1)
      throw Error("Expected one audited denial.");
    for (const table of ["knowledge_read_units", "knowledge_read_debits", "billing_tasks"]) {
      if (db.prepare(`SELECT 1 FROM ${table} LIMIT 1`).get()) throw Error("Unexpected task activity in " + table);
    }
    console.log("Billing-blocked host preserved search and withdrawal without running a task.");
  }
}
