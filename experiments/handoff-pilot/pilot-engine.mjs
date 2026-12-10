// The pilot runner's private engine: its own folder under TEMP, ledger, keys and trust. See
// docs/stage-8a-pilot-runner.md. It registers the memory tools and the case-file tools for Claude's relay, and
// nothing from the owner's engine, marker or data is used.
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appBearer } from "../../app/engine.mjs";
import { freePort } from "../../test/workbench-client.ts";
import { client } from "../claude-qualification/workbench-read-fixture.mjs";

export async function startPilotEngine() {
  const temp = await realpath(tmpdir());
  const root = await mkdtemp(join(temp, "ac-pilot-run-"));
  const dataDir = join(root, "engine");
  const workspace = join(root, "project");
  await mkdir(dataDir);
  await mkdir(workspace);
  const { openDb } = await import("../../src/db.ts");
  const { Engine } = await import("../../src/engine.ts");
  const { ClaudeMemoryAdmission } = await import("../../src/knowledge/claude-admission.ts");
  const { registerCaseTools, registerClaudeMemoryReads } = await import("../../src/knowledge/claude-read-pilot.ts");
  const { ClaudeTaskReads } = await import("../../src/knowledge/task-reads.ts");
  const { AgentAccess } = await import("../../src/messaging/access.ts");
  const { ensureAgentKey } = await import("../../src/messaging/agent-key.ts");
  const { AgentTools } = await import("../../src/messaging/agent-tools.ts");
  const { BindLimiter, Grants } = await import("../../src/messaging/grants.ts");
  const { Integrations } = await import("../../src/messaging/integration.ts");
  const { Messenger } = await import("../../src/messaging/messenger.ts");
  const { Projects } = await import("../../src/messaging/projects.ts");
  const { Requests } = await import("../../src/requests.ts");
  const { startServer } = await import("../../src/server.ts");
  const db = openDb(join(dataDir, "ledger.db"));
  const projects = new Projects(db);
  const access = new AgentAccess(db);
  const tools = new AgentTools();
  const integrations = new Integrations();
  const store = new ClaudeTaskReads(db);
  const admission = new ClaudeMemoryAdmission(access, { proposals: true, cases: true });
  // Each run binds its own packet to its unit; the case tools serve nothing else.
  const packets = new Map();
  // Content-free: how many case calls each unit made, by tool.
  const caseCalls = new Map();
  registerClaudeMemoryReads(tools, admission, store, { proposals: true });
  registerCaseTools(tools, admission, (unit, _profile, tool) => {
    const packet = packets.get(unit);
    if (packet) {
      const counts = caseCalls.get(unit) ?? {};
      counts[tool] = (counts[tool] ?? 0) + 1;
      caseCalls.set(unit, counts);
    }
    return packet;
  });
  const instance = randomUUID().replaceAll("-", "");
  const workbenchKey = randomUUID().replaceAll("-", "");
  const key = ensureAgentKey(dataDir);
  const port = await freePort();
  const server = startServer({
    db,
    dataDir,
    port,
    instance,
    workbenchKey,
    engine: new Engine(db, []),
    webDir: join(root, "web"),
    requests: new Requests(),
    integrations,
    startClaudeReads: () => ({ claudeReadPilot: undefined, memoryIntegration: admission.integration(), admission, shutdown: async () => {} }),
    messaging: {
      tools,
      projects,
      access,
      agentKey: () => key,
      bindLimiter: new BindLimiter(),
      grants: new Grants(),
      messenger: new Messenger(db, integrations, { projects, access }),
    },
  });
  await once(server, "listening");
  const owner = client(`http://127.0.0.1:${port}`, appBearer(workbenchKey, { instance, pid: process.pid }));
  return {
    root,
    dataDir,
    workspace,
    db,
    store,
    admission,
    packets,
    caseCalls,
    owner,
    async close() {
      if (server.listening) await new Promise((resolve) => (server.close(resolve), server.closeAllConnections()));
      db.close();
    },
  };
}
