import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { join } from "node:path";
import { appBearer } from "../../app/engine.mjs";

export function fixtureHomes(root) {
  return {
    AGENT_CONNECTOR_DATA: join(root, "engine"), AGENT_CONNECTOR_LOG: "0",
    CLAUDE_CONFIG_DIR: join(root, "claude"), CODEX_HOME: join(root, "codex"),
    GROK_HOME: join(root, "grok"), DSH_HOME: join(root, "deepseek"),
    GROK_BOT_DIR: join(root, "grok-bot"), ANTIGRAVITY_HOME: join(root, "antigravity"),
    APPDATA: join(root, "appdata"), LOCALAPPDATA: join(root, "local"),
  };
}

export function client(base, bearer) {
  return async (path, body, authenticated = true) => {
    const headers = { origin: base, "content-type": "application/json" };
    if (authenticated) headers.authorization = "Bearer " + bearer;
    const response = await fetch(base + path, { headers, method: body ? "POST" : "GET",
      body: body && JSON.stringify(body), redirect: "error", signal: AbortSignal.timeout(body?.action === "run" ? 120000 : 5000) });
    return { status: response.status, body: await response.json() };
  };
}

export async function startFixtureWorkbench({ root, db, port, offline, deployment, externalShutdown = false }) {
  const dataDir = join(root, "engine");
  let reads;
  const { Engine } = await import("../../src/engine.ts");
  const { createWorkbenchClaudeReads } = await import("../../src/knowledge/workbench-claude-reads.ts");
  const { AgentAccess } = await import("../../src/messaging/access.ts");
  const { ensureAgentKey } = await import("../../src/messaging/agent-key.ts");
  const { AgentTools } = await import("../../src/messaging/agent-tools.ts");
  const { BindLimiter, Grants } = await import("../../src/messaging/grants.ts");
  const { Integrations } = await import("../../src/messaging/integration.ts");
  const { Messenger } = await import("../../src/messaging/messenger.ts");
  const { Projects } = await import("../../src/messaging/projects.ts");
  const { Requests } = await import("../../src/requests.ts");
  const { startServer } = await import("../../src/server.ts");
  const shutdown = externalShutdown && await import("../../src/engine-shutdown.ts");
  const projects = new Projects(db), access = new AgentAccess(db), tools = new AgentTools(), integrations = new Integrations();
  const instance = randomUUID().replaceAll("-", ""), workbenchKey = randomUUID().replaceAll("-", "");
  const key = ensureAgentKey(dataDir);
  const server = startServer({ db, dataDir, port, instance, workbenchKey, engine: new Engine(db, []), webDir: join(root, "web"),
      requests: new Requests(), integrations, externalShutdown,
      startClaudeReads: () => (reads = createWorkbenchClaudeReads({ db, dataDir, tools, access, deployment }, offline)),
      messaging: { tools, projects, access, agentKey: () => key,
        bindLimiter: new BindLimiter(), grants: new Grants(), messenger: new Messenger(db, integrations, { projects, access }) } });
  if (shutdown) shutdown.installEngineShutdown(server, () => reads.shutdown());
  await once(server, "listening");
  const bearer = appBearer(workbenchKey, { instance, pid: process.pid });
  return { server, owner: client("http://127.0.0.1:" + port, bearer), bearer };
}
