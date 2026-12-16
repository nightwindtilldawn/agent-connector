// The two MCP clients and both ordinary relay processes talk only to this ephemeral
// engine. Synthetic fixtures stand in for provider runtime observations. No client
// launcher, provider account, inference request or experiment harness is involved.
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { Billing } from "../src/billing.ts";
import { openDb } from "../src/db.ts";
import { Engine } from "../src/engine.ts";
import { SessionMemory } from "../src/knowledge/session-memory.ts";
import { AgentAccess } from "../src/messaging/access.ts";
import { ensureAgentKey } from "../src/messaging/agent-key.ts";
import { AgentTools, PROJECT_MEMORY_TOOLS, whoamiTool } from "../src/messaging/agent-tools.ts";
import { BindLimiter, Grants } from "../src/messaging/grants.ts";
import { Integrations } from "../src/messaging/integration.ts";
import { claudeIntegration } from "../src/messaging/integrations/claude.ts";
import { codexIntegration } from "../src/messaging/integrations/codex.ts";
import { Messenger } from "../src/messaging/messenger.ts";
import { parseProcessTable } from "../src/messaging/process-tree.ts";
import { Projects } from "../src/messaging/projects.ts";
import { Requests } from "../src/requests.ts";
import { startServer } from "../src/server.ts";
import { ledgerOwners } from "../src/session-hierarchy.ts";
import { APP_BEARER, freePort, WORKBENCH_INSTANCE, WORKBENCH_KEY } from "./workbench-client.ts";

test("ordinary MCP sessions pair independently, share a finding across providers and lose access on revocation", {
  skip: process.platform !== "win32",
  timeout: 60_000,
}, async (t) => {
  const temp = realpathSync.native(tmpdir());
  const root = mkdtempSync(join(temp, "ac-ordinary-mcp-"));
  const workspace = join(root, "project");
  const dataDir = join(root, "engine");
  mkdirSync(workspace);
  mkdirSync(dataDir);
  const db = openDb(join(dataDir, "fixture.sqlite"));
  const ids = { claude: randomUUID(), codex: randomUUID(), other: randomUUID() };
  for (const [name, id] of Object.entries(ids)) {
    const agent = name === "other" ? "codex" : name;
    const file = join(root, id + ".jsonl");
    writeFileSync(file, '{"type":"session_meta"}\n');
    db.prepare("INSERT INTO sessions (key,agent,session_id,cwd,file,updated_at,classified) VALUES (?,?,?,?,?,?,1)").run(
      agent + ":" + id,
      agent,
      id,
      workspace,
      file,
      Date.now(),
    );
  }
  const live = { pid: 101, sessionId: ids.claude, status: "idle" as const, cwd: workspace };
  const sessions = new Map([[live.sessionId, live]]);
  const ownerOf = ledgerOwners(db, [
    { id: "codex", reportsOwnership: true },
    { id: "claude", reportsOwnership: true },
  ]);
  let traced = true;
  let pause: { entered: PromiseWithResolvers<void>; resume: PromiseWithResolvers<void> } | undefined;
  const integrations = new Integrations({ ownerOf, billing: new Billing(db) }).register(codexIntegration(db, { threadOpen: () => true })).register(
    claudeIntegration(undefined, {
      owner: async () => {
        if (pause) {
          pause.entered.resolve();
          await pause.resume.promise;
        }
        return traced ? 102 : "unsupported";
      },
      table: () => parseProcessTable("102 101 node.exe\n101 1 claude.exe"),
      sessions: () => sessions,
    }),
  );
  const projects = new Projects(db);
  const access = new AgentAccess(db);
  const grants = new Grants();
  const key = ensureAgentKey(dataDir);
  const memory = new SessionMemory(db);
  const tools = new AgentTools().register(whoamiTool);
  for (const tool of memory.tools()) tools.register(tool);
  const port = await freePort();
  const server = startServer({
    db,
    engine: new Engine(db, []),
    requests: new Requests(),
    dataDir,
    webDir: join(root, "web"),
    port,
    instance: WORKBENCH_INSTANCE,
    workbenchKey: WORKBENCH_KEY,
    integrations,
    sessionMemory: memory,
    messaging: {
      tools,
      projects,
      access,
      grants,
      agentKey: () => key,
      bindLimiter: new BindLimiter(),
      messenger: new Messenger(db, integrations, { projects, access }),
    },
  });
  const clients: Client[] = [];
  t.after(async () => {
    await Promise.all(clients.map((c) => c.close()));
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    db.close();
    const target = realpathSync.native(root);
    assert.ok(target === root && dirname(target) === temp && basename(target).startsWith("ac-ordinary-mcp-"));
    rmSync(target, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  });
  await once(server, "listening");
  // Exercise an obsolete relay and a relay losing its private channel without
  // exposing the real value to MCP or exposing any grant token to the tests.
  let fault: "missing" | "wrong" | undefined;
  let unexpectedHeader = false;
  server.prependListener("request", (req) => {
    const header = "x-agent-memory-channel";
    if (!req.url?.startsWith("/api/v1/agent/tools/project_memory_")) {
      unexpectedHeader ||= header in req.headers;
      return;
    }
    if (fault === "missing") delete req.headers[header];
    if (fault === "wrong") req.headers[header] = "0".repeat(64);
  });

  const base = "http://127.0.0.1:" + port;
  async function post(path: string, body: unknown) {
    const response = await fetch(base + "/api/v1/" + path, {
      method: "POST",
      headers: { authorization: APP_BEARER, origin: base, "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    assert.equal(response.status, 200, path);
    return response.json();
  }
  const enrollment = randomUUID();
  const owner = (args: Record<string, unknown>) => post("knowledge/session-memory", { enrollment, ...args });
  async function connect(agent: "codex" | "claude") {
    const relay = fileURLToPath(new URL("../src/relay/relay.ts", import.meta.url));
    const client = new Client({ name: "generated-" + agent, version: "1.0" }, { capabilities: {} });
    clients.push(client);
    const args = [relay, "--client", agent];
    const env: Record<string, string> = { AGENT_CONNECTOR_DATA: dataDir };
    if (agent === "claude") {
      args.push("--session-env", "CLAUDE_CODE_SESSION_ID");
      env.CLAUDE_CODE_SESSION_ID = ids.claude;
    }
    await client.connect(new StdioClientTransport({ command: process.execPath, args, env, cwd: workspace }));
    const names = (await client.listTools()).tools.map((t) => t.name);
    for (const name of PROJECT_MEMORY_TOOLS) assert.ok(names.includes(name));
    assert.ok(!names.some((n) => n.startsWith("memory_")));
    const meta = agent === "codex" ? { threadId: ids.codex, sessionId: randomUUID() } : undefined;
    return async (op: string, args: Record<string, unknown> = {}, context: Record<string, string> | undefined = meta) => {
      const result = await client.callTool({ name: op === "whoami" ? op : "project_memory_" + op, arguments: args, _meta: context });
      const content = result.content;
      assert.ok(Array.isArray(content) && content.length === 1 && content[0].type === "text");
      if (result.isError) return { error: content[0].text };
      return JSON.parse(content[0].text);
    };
  }
  const [writer, reader] = await Promise.all([connect("claude"), connect("codex")]);
  // Existing ordinary sessions must not have to restart because the owner
  // registered their project after their messaging grants were issued.
  for (const call of [writer, reader]) assert.equal((await call("whoami")).project, null);
  await post("messaging/projects", { action: "register", path: workspace });
  await post("knowledge/enrollment", { action: "enroll", id: enrollment, root: workspace });
  const item = randomUUID(),
    privateNote = "Synthetic violet private note.";
  await post("knowledge/records", { action: "submit", enrollment, item, id: item, predecessor: null, body: privateNote });
  const denied = (reply: unknown) => assert.ok(typeof (reply as { error?: unknown }).error === "string", "expected refusal");
  async function allow(call: typeof reader, read: boolean, contribute: boolean) {
    const { code } = await call("request");
    assert.ok(code);
    const { pending } = await owner({ action: "inspect", code });
    assert.ok(pending?.id);
    const { grants } = await owner({ action: "allow", id: pending.id, read, contribute, trustedSession: true });
    const state = await call("status");
    assert.equal(state.read, read);
    assert.equal(state.contribute, contribute);

    return grants.find((g: { read: boolean }) => g.read === read).id;
  }

  const body = "Synthetic violet: 北京天气接口仅测试环境启用轮询。",
    grounds = "Observed on generated fixture.";
  denied(await writer("contribute", { body, grounds }));
  denied(await reader("search", { query: "violet" }));
  const write = await allow(writer, false, true);
  denied(await writer("search", { query: "violet" }));
  denied(await writer("contribute", { body, grounds, verification: "verified" }));
  const { revision, digest } = await writer("contribute", { body, grounds });
  assert.ok(revision && digest === createHash("sha256").update(body).digest("hex"));
  denied(await reader("get", { revision, digest }));
  const read = await allow(reader, true, false);
  const latest = await reader("search");
  assert.deepEqual(
    latest.rows.map((row: { revision: string }) => row.revision),
    [revision],
  );
  const handle = { revision, digest };
  const replacement = await connect("codex");
  denied(await replacement("get", handle));
  assert.equal((await replacement("status")).read, false);
  denied(await reader("contribute", { body, grounds }));
  denied(await reader("get", { ...handle, digest: "0".repeat(64) }));
  denied(await reader("get", handle, { threadId: ids.other }));
  denied(await reader("get", handle, { threadId: ids.codex, thread_id: ids.other }));
  denied(await reader("get", handle, { sessionId: ids.codex }));
  denied(await reader("get", { revision: item, digest: createHash("sha256").update(privateNote).digest("hex") }));
  const hits = await reader("search", { query: "violet" });
  assert.equal(hits.rows.length, 1);
  assert.equal(hits.rows[0].revision, revision);
  assert.equal(hits.rows[0].digest, digest);
  assert.equal(hits.rows[0].verification, "unverified");
  const note = await reader("get", handle);
  assert.equal(note.body, body);
  assert.equal(note.grounds, grounds);
  assert.equal(note.verification, "unverified");
  assert.equal(note.author, "claude:" + ids.claude);
  assert.equal((await reader("search", { query: "天气接口" })).rows.length, 1);

  await owner({ action: "revoke", id: read });
  denied(await reader("get", handle));
  denied(await reader("search", { query: "violet" }));
  // Changing the agent's permission while the relay's ancestry is being checked
  // must take effect before the call writes anything.
  pause = { entered: Promise.withResolvers(), resume: Promise.withResolvers() };
  const blocked = writer("contribute", { body: "late finding", grounds });
  await pause.entered.promise;
  try {
    await owner({ action: "revoke", id: write });
  } finally {
    pause.resume.resolve();
    pause = undefined;
  }
  denied(await blocked);
  assert.equal(db.prepare("SELECT count(*) AS n FROM knowledge_session_records").get()?.n, 1);

  // Unsupported attribution denies memory even though a messaging grant remains usable.
  traced = false;
  denied(await writer("request"));
  traced = true;

  // A shared relay must keep independent tool calls on their own grant. Changing
  // its channel invalidates one previously-approved or pending binding at a time.
  const { code } = await reader("request");
  const { pending } = await owner({ action: "inspect", code });
  assert.ok(pending);
  fault = "wrong";
  denied(await reader("status"));
  fault = undefined;
  await assert.rejects(owner({ action: "allow", id: pending.id, read: true, contribute: false, trustedSession: true }));
  await allow(reader, true, false);
  assert.equal((await reader("get", handle)).body, body);
  fault = "missing";
  denied(await reader("get", handle));
  fault = undefined;
  denied(await reader("get", handle));

  // Explicit transport revocation invalidates the grant and any approval too.
  await allow(writer, false, true);
  grants.revokeSession("claude:" + ids.claude);
  denied(await writer("contribute", { body, grounds }));
  assert.equal((await writer("status")).contribute, false);
  db.prepare("UPDATE sessions SET parent=? WHERE session_id=?").run(ids.codex, ids.other);
  denied(await reader("request", {}, { threadId: ids.other }));
  assert.equal(unexpectedHeader, false);
  assert.equal(db.prepare("SELECT count(*) AS n FROM billing_tasks").get()?.n, 0);
});
