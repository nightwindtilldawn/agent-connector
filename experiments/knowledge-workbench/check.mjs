import electron from "electron";
import { spawn } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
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
new Projects(db).register(project);
const engine = new Engine(db, []);
// Isolated UI fixture. The ordinary engine has no qualified launch adapter.
const observationsPreview = process.argv.includes("--claude-observations");
const pilotPreview = process.argv.includes("--claude-pilot") || observationsPreview;
const { ClaudeReadPilot } = await import("../../src/knowledge/claude-read-pilot.ts");
const { ClaudeTaskReads } = await import("../../src/knowledge/task-reads.ts");
const reads = pilotPreview ? new ClaudeTaskReads(db) : undefined;
const pilot = pilotPreview ? new ClaudeReadPilot(db, reads, "a".repeat(64), async task => {
  task.ready(randomUUID(), () => true);
  if (observationsPreview) {
    // Stands in for the model: cite the first word of the first shared match. Only a task the owner opted in can propose.
    const caller = { unit: task.unit, audience: task.audience, profile: task.profile };
    const hit = reads.search(caller, "synthetic", randomUUID(), () => true)?.matches[0];
    const filed = hit && reads.propose(caller, { revision: hit.revision, digest: hit.digest, start: 0, end: 7 }, randomUUID(), () => true);
    return filed ? "Synthetic observation filed." : "Synthetic task had no observation authority.";
  }
  return "Synthetic workbench task finished.";
}, undefined, undefined, observationsPreview) : undefined;
const server = startServer({
  claudeReadPilot: pilot,
  db,
  port,
  instance,
  workbenchKey,
  dataDir: process.env.AGENT_CONNECTOR_DATA,
  integrations: new Integrations(),
  engine,
  requests: new Requests(),
  webDir: resolve("dist/web"),
});
await new Promise((r) => server.once("listening", r));
// Exercise the same background refreshes a live workbench receives during a running session.
const changes = setInterval(() => engine.emit("change"), 500);
try {
  const origin = "http://127.0.0.1:" + port;
  const paired = await fetch(origin + "/api/v1/workbench/pair-codes", {
    method: "POST",
    headers: { authorization: "Bearer " + appBearer(workbenchKey, { pid: process.pid, instance }), origin },
  });
  if (!paired.ok) throw Error("Isolated pairing failed");
  const { code } = await paired.json();
  const child = spawn(electron, ["experiments/knowledge-workbench/window.cjs"], {
    stdio: "inherit",
    windowsHide: true,
    env: { ...process.env, KNOWLEDGE_PREVIEW_URL: origin + "/#pair=" + code, KNOWLEDGE_PREVIEW_PROFILE: join(dir, "profile"), KNOWLEDGE_PILOT_PREVIEW: String(pilotPreview), KNOWLEDGE_OBSERVATIONS_PREVIEW: String(observationsPreview) },
  });
  const killed = setTimeout(() => child.kill(), 45000);
  const result = await new Promise((r) => child.on("close", r));
  clearTimeout(killed);
  if (result !== 0) throw Error("UI acceptance failed");
} finally {
  clearInterval(changes);
  server.closeAllConnections();
  server.close();
  db.close();
  rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 });
}
