// Private qualification engine. The optional Codex route check reads live session metadata and stops before inference.
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { dataDirOf } from "../../app/engine.mjs";
import { workbenchIntegrations } from "../../src/messaging/integrations/index.ts";
import { RelayClient } from "../../src/relay/relay.ts";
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
import { DEFAULT_POLICY, PolicyStore } from "../../src/messaging/policy.ts";
import { SessionView } from "../../src/messaging/session-view.ts";
import { handleAgentApi } from "../../src/messaging/agent-api.ts";
import { Grants, BindLimiter } from "../../src/messaging/grants.ts";
import { ensureAgentKey } from "../../src/messaging/agent-key.ts";
import { AgentTools, whoamiTool } from "../../src/messaging/agent-tools.ts";
import { listSessionsTool, sendMessageTool, getRepliesTool } from "../../src/messaging/messaging-tools.ts";
import { publishPlanTool } from "../../src/plan-reports.ts";
import { startManagedGrok } from "../../src/grok-managed.ts";
import { localHost } from "./local-host.mjs";
import { SessionLauncher } from "../../src/session-launcher.ts";
import { GROK_LAUNCH } from "../../src/grok-managed.ts";
import { Requests } from "../../src/requests.ts";

const [, , mode, executable] = process.argv;
assert.ok(
  process.platform === "win32" && ["--loopback", "--premium", "--discovery", "--codex-route"].includes(mode) && executable,
  "Pass --loopback, --premium, --discovery or --codex-route and the qualified Windows executable.",
);
const loopback = mode === "--loopback";
const realCodex = mode === "--codex-route";
const thread = process.env.CODEX_THREAD_ID;
if (realCodex) assert.ok(thread, "Run from the Codex chat checking its own route.");
const liveDir = dataDirOf();
const liveDb = realCodex ? new DatabaseSync(join(liveDir, "ledger.db"), { readOnly: true }) : undefined;
const db = openDb(":memory:");
const integrations = liveDb ? workbenchIntegrations(liveDb) : new Integrations({ ownerOf: () => undefined });
let codexWorkspace;
if (liveDb) {
  const eligible = await integrations.get("codex").sessions.eligibility(thread);
  assert.ok(eligible.ok, eligible.reason);
  codexWorkspace = realpathSync(eligible.session.workspace);
}
const scratch = mkdtempSync(join(realpathSync(tmpdir()), "ac-peer-"));
const workspace = codexWorkspace ? mkdtempSync(join(codexWorkspace, ".grok-route-")) : join(scratch, "workspace");
if (!codexWorkspace) mkdirSync(workspace);
const dataDir = join(scratch, "engine");
mkdirSync(dataDir);
const livePolicy = liveDb && new PolicyStore(liveDir);
const access = new AgentAccess(liveDb ?? db),
  projects = new Projects(liveDb ?? db);
const policy = () => ({ ...((livePolicy && livePolicy.get()) ?? { ...DEFAULT_POLICY, enabled: true }), firstContactApproval: true });
if (!liveDb) assert.ok(projects.register(workspace).ok);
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
let permissionCount = 0;
const peer = { agent: "fixture", sessionId: "peer", title: "Generated test peer", workspace };
if (!realCodex)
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
      permissionCount++;
      let args;
      try {
        args = JSON.parse(card.detail);
      } catch {}
      const input = args?.tool_input;
      const allowed =
        (loopback || mode === "--premium") &&
        typeof parentId === "string" &&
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
  const launch = { workspace, executable, dataDir, db, requests, integrations, changed: () => {} };
  host = loopback ? await localHost(launch, scratch, () => parentId) : startManagedGrok(launch);
  await host.ready;
  const agent = integrations.get("grok-acp"),
    [session] = await agent.sessions.list();
  assert.equal(agent.workbench.list(1, session.sessionId)[0].state, "idle");
  const gate = await host.checkPremium();
  console.log(loopback ? "Disposable loopback fixture" : "Premium-only turn preflight", gate ?? "allowed");
  const discoveryDeadline = Date.now() + 12000;
  while (discoveries < 2 && Date.now() < discoveryDeadline) await wait(100);
  assert.ok(discoveries >= 2, "Relay did not finish tool discovery");
  if (mode === "--discovery") {
    await host.stop();
    host.release();
    assert.equal(integrations.get(agent.id), undefined);
    const launcher = new SessionLauncher(GROK_LAUNCH, (folder, limits) => startManagedGrok({ ...launch, workspace: folder, limits }));
    host = { stop: () => launcher.close() };
    const reopened = await launcher.open(workspace);
    assert.notEqual(reopened, agent.id + ":" + session.sessionId);
    assert.equal(await launcher.open(workspace), reopened);
    await launcher.close();
    assert.equal(integrations.get(agent.id), undefined);
    console.log("New session, same-folder reuse and close verified");
  }
  if (realCodex) {
    const relay = new RelayClient({ client: "codex" }, { AGENT_CONNECTOR_DATA: dataDir });
    const meta = { threadId: thread };
    const listed = await relay.call("list_sessions", {}, meta);
    assert.ok(listed.ok, JSON.stringify(listed.result));
    assert.ok(
      listed.result.sessions.some((s) => s.self && s.id === "codex:" + thread),
      "Codex relay did not bind to this chat",
    );
    const to = agent.id + ":" + session.sessionId;
    const target = listed.result.sessions.find((s) => s.id === to);
    assert.ok(target, "Managed Grok was missing from discovery");
    assert.equal(target.canReceive, !gate);
    if (gate) assert.equal(target.reason, gate);
    const inbound = integrations.get("codex").delivery.availability(thread);
    assert.ok(inbound.ok && !inbound.needsWake, "This Codex chat cannot currently receive a native reply");
    const sent = await relay.call("send_message", { to, text: "Generated route check. No response needed.", require_reply: false }, meta);
    assert.ok(sent.ok, JSON.stringify(sent.result));
    if (gate) {
      assert.equal(sent.result.state, "denied", sent.result.reason);
      assert.ok(sent.result.reason.includes(gate), sent.result.reason);
      console.log("Real Codex relay discovered Managed Grok and received its Premium refusal before first-contact approval.");
    } else {
      assert.equal(sent.result.state, "held", sent.result.reason);
      const row = messenger.journal.get(sent.result.id);
      assert.equal(row.from.sessionId, thread);
      assert.equal(row.to.sessionId, session.sessionId);
      assert.equal(messenger.decline(row.id).state, "denied");
      console.log("Real Codex relay reached first-contact approval. The test declined the message before inference.");
    }
  }
  if (loopback || mode === "--premium") {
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
    if (loopback) {
      const summary = agent.workbench.list(1)[0];
      assert.equal(summary.state, "idle");
      assert.equal(summary.tokens.calls, 2);
      assert.equal(summary.tokens.total, 18);
      console.log("Verified two reported model calls and 18 fixture tokens");
      const prompt = async (name) => {
        host.scenario(name);
        assert.ok("id" in (await agent.replies.send(session.sessionId, "Generated " + name + " test.")));
      };
      const idle = async () => {
        const until = Date.now() + 12000;
        while (agent.workbench.list(1)[0].state !== "idle" && Date.now() < until) await wait(25);
        assert.equal(agent.workbench.list(1)[0].state, "idle");
      };
      await prompt("interrupt");
      await Promise.race([
        host.stalled,
        wait(10000, null, { ref: false }).then(() => {
          throw Error("Local model did not receive the cancellation probe");
        }),
      ]);
      const stop = await agent.interrupt.request(session.sessionId);
      assert.ok("id" in stop);
      await idle();
      assert.equal(agent.interrupt.status(session.sessionId, stop.id)?.state, "stopped");
      console.log("Native Stop confirmed and same session idle");
      const before = permissionCount;
      await prompt("sibling");
      await idle();
      // A provider update that mediates or blocks this read is a change to requalify.
      assert.equal(host.readResult(), true, "Check whether native read behavior changed");
      assert.equal(permissionCount, before);
      console.log("Generated sibling read without an ACP permission card");
      await prompt("threshold");
      const until = Date.now() + 15000;
      while (agent.workbench.list(1)[0].reachable && Date.now() < until) await wait(25);
      const ended = agent.workbench.list(1)[0];
      assert.equal(ended.state, "closed");
      assert.match(agent.workbench.footer(ended).title, /model turn limit/);
      console.log("Follow-up cancelled at second intermediate response");
      await host.stop();
      host = undefined;
      assert.equal(integrations.get(agent.id), undefined);
      const timed = join(scratch, "deadline");
      mkdirSync(timed);
      // A fresh client with a short fixture-only deadline and a stalled local response.
      host = await localHost(launch, timed, () => parentId, 3000);
      await host.ready;
      const reopened = integrations.get(agent.id);
      const [again] = await reopened.sessions.list();
      assert.notEqual(again.sessionId, session.sessionId);
      assert.equal(reopened.delivery.availability(session.sessionId).ok, false);
      host.scenario("interrupt");
      assert.ok("id" in (await reopened.replies.send(again.sessionId, "Generated deadline check.")));
      await Promise.race([
        host.stalled,
        wait(6000, null, { ref: false }).then(() => {
          throw Error("Deadline probe did not reach the local model");
        }),
      ]);
      const deadlineEnd = Date.now() + 6000;
      while (reopened.workbench.list(1)[0].reachable && Date.now() < deadlineEnd) await wait(25);
      assert.match(reopened.workbench.footer(reopened.workbench.list(1)[0]).title, /overall time limit/);
      assert.equal(requests.list().length, 0);
      console.log("Fresh session rejected the old ID and timed out a stalled local prompt");
    }
  }
} finally {
  try {
    await host?.stop();
    if (loopback) assert.equal(integrations.get("grok-acp"), undefined);
  } finally {
    server.closeAllConnections();
    if (server.listening) await new Promise((r) => server.close(r));
    db.close();
    liveDb?.close();
    if (codexWorkspace && realpathSync(workspace) === workspace && dirname(workspace) === codexWorkspace) rmSync(workspace, { recursive: true, force: true });
    if (realpathSync(scratch) === scratch && dirname(scratch) === realpathSync(tmpdir())) rmSync(scratch, { recursive: true, force: true });
  }
  console.log("Managed host stopped");
}
