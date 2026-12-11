// Explicit live qualification. Only the generated peer, temporary project and agent API exist in this engine.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtempSync, writeFileSync, mkdirSync, rmSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { once } from "node:events";
import { setTimeout as wait } from "node:timers/promises";
import { openDb } from "../../src/db.ts";
import { Integrations } from "../../src/messaging/integration.ts";
import { Projects } from "../../src/messaging/projects.ts";
import { AgentAccess } from "../../src/messaging/access.ts";
import { Messenger } from "../../src/messaging/messenger.ts";
import { DEFAULT_POLICY } from "../../src/messaging/policy.ts";
import { SessionView } from "../../src/messaging/session-view.ts";
import { handleAgentApi } from "../../src/messaging/agent-api.ts";
import { Grants, BindLimiter } from "../../src/messaging/grants.ts";
import { ensureAgentKey } from "../../src/messaging/agent-key.ts";
import { AgentTools, whoamiTool } from "../../src/messaging/agent-tools.ts";
import { listSessionsTool, sendMessageTool, getRepliesTool } from "../../src/messaging/messaging-tools.ts";
import { publishPlanTool } from "../../src/plan-reports.ts";
import { startManagedGrok } from "../../src/grok-managed.ts";
import { Requests } from "../../src/requests.ts";

const [, , mode, executable] = process.argv;
assert.ok(
  process.platform === "win32" && ["--premium", "--discovery"].includes(mode) && executable,
  "Pass --premium or --discovery and the qualified Windows executable.",
);
const scratch = mkdtempSync(join(realpathSync(tmpdir()), "ac-peer-"));
const workspace = join(scratch, "workspace"),
  dataDir = join(scratch, "engine");
mkdirSync(workspace);
mkdirSync(dataDir);
const db = openDb(":memory:");
const integrations = new Integrations({ ownerOf: () => undefined });
const access = new AgentAccess(db),
  projects = new Projects(db),
  policy = () => ({ ...DEFAULT_POLICY, enabled: true, firstContactApproval: true });
assert.ok(projects.register(workspace).ok);
const messenger = new Messenger(db, integrations, { projects, access, policy });
const toolDeps = { integrations, messenger, view: new SessionView(integrations, projects, access), policy };
const tools = new AgentTools()
  .register(whoamiTool)
  .register(listSessionsTool(toolDeps))
  .register(sendMessageTool(toolDeps))
  .register(getRepliesTool(toolDeps))
  .register(publishPlanTool(db, () => {}));
const key = ensureAgentKey(dataDir);
const deps = {
  integrations,
  grants: new Grants(),
  bindLimiter: new BindLimiter(),
  access,
  projects,
  tools,
  messenger,
  agentKey: () => key,
  async readBody(req) {
    const chunks = [];
    let bytes = 0;
    for await (const chunk of req) {
      bytes += chunk.length;
      if (bytes > 65536) throw Error("body too large");
      chunks.push(chunk);
    }
    return JSON.parse(Buffer.concat(chunks));
  },
  json(res, status, body) {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(body));
  },
};
let discoveries = 0;
const server = createServer(async (req, res) => {
  res.on("finish", () => {
    console.log("Agent API", req.method, req.url, res.statusCode);
    if (req.url === "/api/v1/agent/tools" && res.statusCode === 200) discoveries++;
  });
  try {
    if (req.url.startsWith("/api/v1/agent/") && (await handleAgentApi(req, res, req.url, req.method, deps))) return;
    res.writeHead(404).end();
  } catch {
    if (!res.headersSent) res.writeHead(400);
    res.end();
  }
});
let host, received, parentId;
const peer = { agent: "fixture", sessionId: "peer", title: "Generated test peer", workspace };
integrations.register({
  id: "fixture",
  tools: ["send_message"],
  sessions: { eligibility: (id) => (id === peer.sessionId ? { ok: true, session: peer } : { ok: false, reason: "unknown" }), list: () => [peer] },
  delivery: {
    availability: () => ({ ok: true, needsWake: false }),
    async dispatch(_id, msg) {
      received = msg;
      return { state: "queued", receipt: msg.id };
    },
    observe: (_id, msg) => (received?.id === msg.id ? "observed" : "unknown"),
  },
});
const requests = new Requests();
requests.on("change", () =>
  queueMicrotask(() => {
    for (const card of requests.list()) {
      let args;
      try {
        args = JSON.parse(card.detail);
      } catch {}
      const input = args?.tool_input;
      const allowed =
        card.toolName === "agent_connector__send_message" &&
        args?.variant === "MCPTool" &&
        args?.tool_name === card.toolName &&
        Object.keys(args).length === 3 &&
        input?.reply_to === parentId &&
        input?.text === "PEER_OK" &&
        Object.keys(input).length === 2;
      console.log("Native permission", allowed ? "allowed scoped reply" : "declined");
      requests.decide(card.id, { kind: allowed ? "allow" : "deny" });
    }
  }),
);
try {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  writeFileSync(join(dataDir, "server.json"), JSON.stringify({ port: server.address().port, pid: process.pid }));
  host = startManagedGrok({ workspace, executable, dataDir, db, requests, integrations, changed: () => {} });
  await host.ready;
  const agent = integrations.get("grok-acp"),
    [session] = await agent.sessions.list();
  assert.equal(agent.workbench.list(1, session.sessionId)[0].state, "idle");
  const gate = await host.checkPremium();
  console.log("Premium-only turn preflight", gate ?? "allowed");
  const discoveryDeadline = Date.now() + 12000;
  while (discoveries < 2 && Date.now() < discoveryDeadline) await wait(100);
  assert.ok(discoveries >= 2, "Relay did not finish tool discovery");
  if (mode === "--premium") {
    assert.equal(gate, undefined);
    const result = await messenger.send({
      from: { kind: "agent-session", agent: peer.agent, sessionId: peer.sessionId, workspace, trust: "corroborated", evidence: [] },
      to: { agent: agent.id, sessionId: session.sessionId },
      requireReply: true,
      presenter: "fixture:peer",
      idempotencyKey: "once",
      text: "Reply using the Agent Connector send_message tool. Pass only reply_to with this message ID and text PEER_OK. Use no other tools.",
    });
    assert.equal(result.state, "held", result.reason);
    parentId = result.id;
    const approved = await messenger.approve(parentId);
    assert.equal(approved.state, "queued", approved.reason);
    const deadline = Date.now() + 78000;
    while ((await agent.delivery.turnActive(session.sessionId)) === true && Date.now() < deadline) {
      await wait(150);
      messenger.follow();
    }
    messenger.follow();
    const reply = received && messenger.journal.get(received.id);
    console.log(
      JSON.stringify({
        inbound: messenger.journal.get(parentId)?.state,
        peerReceived: !!reply,
        correlated: reply?.replyTo === parentId,
        replyState: reply?.state,
      }),
    );
    assert.equal(reply?.replyTo, parentId, "No authenticated MCP reply reached the peer");
    assert.equal(reply.from.agent, agent.id);
    assert.equal(reply.from.sessionId, session.sessionId);
    assert.equal(reply.text, "PEER_OK");
    assert.equal(reply.state, "observed");
  }
} finally {
  try {
    await host?.stop();
  } finally {
    server.closeAllConnections();
    if (server.listening) await new Promise((r) => server.close(r));
    db.close();
    if (realpathSync(scratch) === scratch && dirname(scratch) === realpathSync(tmpdir())) rmSync(scratch, { recursive: true, force: true });
  }
  console.log("Managed host stopped");
}
