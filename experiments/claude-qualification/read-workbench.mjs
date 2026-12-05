// Shared disposable engine used by the pinned-source and task-collection experiments.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { join } from "node:path";
import { appBearer } from "../../app/engine.mjs";
import { Engine } from "../../src/engine.ts";
import { AgentAccess } from "../../src/messaging/access.ts";
import { ensureAgentKey } from "../../src/messaging/agent-key.ts";
import { BindLimiter, Grants } from "../../src/messaging/grants.ts";
import { Integrations } from "../../src/messaging/integration.ts";
import { claudeIntegration } from "../../src/messaging/integrations/claude.ts";
import { Messenger } from "../../src/messaging/messenger.ts";
import { Requests } from "../../src/requests.ts";
import { startServer } from "../../src/server.ts";
import { ledgerOwners } from "../../src/session-hierarchy.ts";
import { freePort } from "../../test/workbench-client.ts";

export async function startReadWorkbench(root, db, projects, tools) {
  const dataDir = join(root, "fixture-engine");
  assert.equal(process.env.AGENT_CONNECTOR_DATA, dataDir);
  const names = tools.list().map(tool => tool.name);
  const adapter = claudeIntegration();
  assert.ok(names.every(name => !adapter.tools.includes(name)));
  const integrations = new Integrations({ ownerOf: ledgerOwners(db) }).register({ ...adapter, tools: names });
  const access = new AgentAccess(db);
  const key = ensureAgentKey(dataDir);
  const workbenchKey = randomBytes(24).toString("hex");
  const instance = randomBytes(16).toString("hex");
  const port = await freePort();
  const base = "http://127.0.0.1:" + port + "/api/v1/knowledge/";
  const headers = { authorization: "Bearer " + appBearer(workbenchKey, { instance, pid: process.pid, port }), "content-type": "application/json" };
  const server = startServer({
    db, engine: new Engine(db, []), requests: new Requests(), webDir: join(root, "web"), dataDir, port,
    integrations, workbenchKey, instance, messaging: { tools, grants: new Grants(), projects, access, agentKey: () => key,
      bindLimiter: new BindLimiter(), messenger: new Messenger(db, integrations, { projects, access }) },
  });
  return {
    server,
    ready: once(server, "listening"),
    async post(path, body) {
      const res = await fetch(base + path, { method: "POST", headers, body: JSON.stringify(body) });
      assert.equal(res.status, 200, "Disposable owner operation failed: " + path);
      await res.body?.cancel();
    },
    async records(enrollment) {
      const res = await fetch(base + "records?enrollment=" + enrollment, { headers });
      assert.equal(res.status, 200);
      return (await res.json()).rows;
    },
  };
}
