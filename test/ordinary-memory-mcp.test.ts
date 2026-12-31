// The two MCP clients and both ordinary relay processes talk only to this ephemeral
// engine. Synthetic fixtures stand in for provider runtime observations. No client
// launcher, provider account, inference request or experiment harness is involved.
import "./empty-homes.ts";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { Billing } from "../src/billing.ts";
import { openDb } from "../src/db.ts";
import { Engine } from "../src/engine.ts";
import { SessionMemory } from "../src/knowledge/session-memory.ts";
import { checkpointResult } from "../src/knowledge/contribution-checkpoints.ts";
import { publishPlanTool } from "../src/plan-reports.ts";
import { AgentAccess } from "../src/messaging/access.ts";
import { ensureAgentKey } from "../src/messaging/agent-key.ts";
import { AgentTools, PROJECT_MEMORY_TOOLS, whoamiTool } from "../src/messaging/agent-tools.ts";
import { BindLimiter, Grants, GRANT_LIFETIME_MS } from "../src/messaging/grants.ts";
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

const windows = { skip: process.platform !== "win32", timeout: 60_000 };
async function setup(t: TestContext) {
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
  const runtime = {
    traced: true,
    direct: true,
    codexProbes: 0,
    codexParent: "codex.exe",
    pause: undefined as { entered: PromiseWithResolvers<void>; resume: PromiseWithResolvers<void> } | undefined,
    fault: undefined as "missing" | "wrong" | undefined,
    unexpectedHeader: false,
  };
  const codex = codexIntegration(db, {
    threadOpen: () => true,
    owner: () => 202,
    table: () => {
      runtime.codexProbes++;
      if (!runtime.codexParent) throw Error("process lookup unavailable");
      return parseProcessTable("202 201 node.exe\n201 1 " + runtime.codexParent);
    },
  });
  const integrations = new Integrations({ ownerOf, billing: new Billing(db) }).register(codex).register(
    claudeIntegration(undefined, {
      owner: async () => {
        if (runtime.pause) {
          runtime.pause.entered.resolve();
          await runtime.pause.resume.promise;
        }
        return runtime.traced ? 102 : "unsupported";
      },
      table: () => parseProcessTable(runtime.direct ? "102 101 node.exe\n101 1 claude.exe" : "102 103 node.exe\n103 101 shell.exe\n101 1 claude.exe"),
      sessions: () => sessions,
    }),
  );
  const projects = new Projects(db);
  const access = new AgentAccess(db);
  const grants = new Grants();
  const key = ensureAgentKey(dataDir);
  const providers = () =>
    integrations.all().map(({ id, name, projectTrust }) => ({
      agent: id,
      name: name ?? id,
      profile: projectTrust!.profile,
      recipient: projectTrust!.recipient,
    }));
  const memory = new SessionMemory(db, () => {}, providers);
  const tools = new AgentTools().register(whoamiTool).register(publishPlanTool(db));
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
  server.prependListener("request", (req) => {
    const header = "x-agent-memory-channel";
    if (!req.url?.startsWith("/api/v1/agent/tools/project_memory_")) {
      runtime.unexpectedHeader ||= header in req.headers;
      return;
    }
    if (runtime.fault === "missing") delete req.headers[header];
    if (runtime.fault === "wrong") req.headers[header] = "0".repeat(64);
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
      const result = await client.callTool({ name: op === "whoami" || op === "publish_plan" ? op : "project_memory_" + op, arguments: args, _meta: context });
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
  const claude = integrations.get("claude")!.sessions!;
  return { db, ids, writer, reader, owner, providers, denied, runtime, connect, item, privateNote, grants, claude, sessions, live };
}

test("only completed work or a counted review reminds capable sessions, at most once per hour per grant", () => {
  const grant = {};
  const checks = (...results: string[]) => ({ proposal: { report: { verification: results.map((result) => ({ result })) } } });
  const done = { ok: true, proposal: "p" };
  const suggest = (args: Record<string, unknown>, success: unknown, capable = true) =>
    checkpointResult(grant, "report_progress", args, success, () => capable, 1);
  for (const args of [{}, checks(), checks("failed"), checks("passed", "not-run")]) assert.equal(suggest(args, done), done);
  assert.equal(suggest(checks("passed"), done, false), done);
  const refused = { ...done, ok: false };
  assert.equal(suggest(checks("passed"), refused), refused);
  assert.match(JSON.stringify(suggest(checks("passed"), done)), /memoryCheckpoint/);
  const review = { ok: true, counts: true, verdict: "changes-requested" };
  const verdict = (v: unknown, now: number) => checkpointResult(grant, "review_task", {}, v, () => true, now);
  assert.equal(verdict(review, 2), review);
  const advice = { ...review, counts: false };
  assert.equal(verdict(advice, 3600001), advice);
  assert.match(JSON.stringify(verdict(review, 3600001)), /discovery/);
  assert.equal(
    checkpointResult({}, "send_message", {}, review, () => true),
    review,
  );
});

test("MCP completion offers a checkpoint in the current turn without copying the plan or doing a memory write", windows, async (t) => {
  const { writer, reader, owner, providers, denied, privateNote, runtime } = await setup(t);
  const rules = providers().map(({ agent, profile }) => ({ agent, profile, read: true, contribute: true }));
  const list = () => owner({ action: "list" });
  await owner({ action: "policy", mode: "project", revision: (await list()).trust.revision, rules, trustedRecipients: true });
  // The initial fixture binds before project registration. Rebind through a normal status call.
  assert.equal((await writer("status")).contribute, true);
  const finish = (status: string) => writer("publish_plan", { plan: [{ step: privateNote, status }] });
  assert.equal((await finish("in_progress")).memoryCheckpoint, undefined);
  const done = await finish("completed");
  assert.match(done.memoryCheckpoint, /project_memory_status/);
  assert.ok(!JSON.stringify(done).includes(privateNote));
  assert.equal((await finish("completed")).memoryCheckpoint, undefined);
  assert.equal((await list()).rows.length, 0);
  const input = {
    checkpoint: "task",
    body: "The weather fixture retries only when the cache entry expires.",
    grounds: "Expiry fixture: two calls after expiry, one before.",
  };
  const saved = await writer("contribute", input);
  assert.ok(saved.revision);
  assert.equal((await reader("get", saved)).verification, "unverified");
  assert.deepEqual(await reader("contribute", input), { skipped: true });
  assert.equal((await list()).rows.length, 1);
  assert.equal(runtime.unexpectedHeader, false);
  await owner({ action: "policy", mode: "project", revision: (await list()).trust.revision, rules: [], trustedRecipients: false });
  denied(await writer("contribute", input));
});

test("ordinary MCP sessions pair independently, share a finding across providers and lose access on revocation", windows, async (t) => {
  const { db, ids, writer, reader, owner, denied, runtime, connect, item, privateNote, grants } = await setup(t);
  // Manual mode supports a live, owner-confirmed thread even without automatic trust evidence.
  runtime.codexParent = "";
  runtime.direct = false;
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
  runtime.pause = { entered: Promise.withResolvers(), resume: Promise.withResolvers() };
  const blocked = writer("contribute", { body: "late finding", grounds });
  await runtime.pause.entered.promise;
  try {
    await owner({ action: "revoke", id: write });
  } finally {
    runtime.pause.resume.resolve();
    runtime.pause = undefined;
  }
  denied(await blocked);
  assert.equal(db.prepare("SELECT count(*) AS n FROM knowledge_session_records").get()?.n, 1);

  // Unsupported attribution denies memory even though a messaging grant remains usable.
  runtime.traced = false;
  denied(await writer("request"));
  runtime.traced = true;

  // A shared relay must keep independent tool calls on their own grant. Changing
  // its channel invalidates one previously-approved or pending binding at a time.
  const { code } = await reader("request");
  const { pending } = await owner({ action: "inspect", code });
  assert.ok(pending);
  runtime.fault = "wrong";
  denied(await reader("status"));
  runtime.fault = undefined;
  await assert.rejects(owner({ action: "allow", id: pending.id, read: true, contribute: false, trustedSession: true }));
  await allow(reader, true, false);
  assert.equal((await reader("get", handle)).body, body);
  runtime.fault = "missing";
  denied(await reader("get", handle));
  runtime.fault = undefined;
  denied(await reader("get", handle));

  // Explicit transport revocation invalidates the grant and any approval too.
  await allow(writer, false, true);
  grants.revokeSession("claude:" + ids.claude);
  denied(await writer("contribute", { body, grounds }));
  assert.equal((await writer("status")).contribute, false);
  db.prepare("UPDATE sessions SET parent=? WHERE session_id=?").run(ids.codex, ids.other);
  denied(await reader("request", {}, { threadId: ids.other }));
  assert.equal(runtime.unexpectedHeader, false);
  assert.equal(runtime.codexProbes, 0);
  assert.equal(db.prepare("SELECT count(*) AS n FROM billing_tasks").get()?.n, 0);
});

test("ordinary MCP inherits project trust only on verified, currently authorized calls, including after reconnect", windows, async (t) => {
  const { db, ids, writer, reader, owner, providers, denied, runtime, connect, item, privateNote, grants } = await setup(t);
  const body = "Synthetic violet: 北京天气接口仅测试环境启用轮询。";
  const grounds = "Generated evidence.";
  const view = () => owner({ action: "list" });
  const rules = providers().map(({ agent, profile }) => ({ agent, profile, read: agent === "codex", contribute: agent === "claude" }));
  const policy = async (write: boolean) =>
    owner({
      action: "policy",
      mode: "project",
      revision: (await view()).trust.revision,
      trustedRecipients: true,
      rules: write ? rules : rules.filter(({ read }) => read),
    });
  denied(await writer("contribute", { body, grounds }));
  denied(await reader("search", { query: "violet" }));
  assert.equal(runtime.codexProbes, 0);
  await policy(true);
  // An existing connection first uses trust on an ordinary operation without a pairing or status preflight.
  const handle = await writer("contribute", { body, grounds });
  assert.equal(handle.digest, createHash("sha256").update(body).digest("hex"));
  const hit = await reader("get", handle);
  assert.equal(runtime.codexProbes, 1);
  assert.equal(hit.author, "claude:" + ids.claude);
  assert.equal(hit.body, body);
  assert.equal(hit.verification, "unverified");
  assert.equal((await reader("search", { query: "violet" })).rows.length, 1);
  denied(await reader("get", { revision: item, digest: createHash("sha256").update(privateNote).digest("hex") }));
  denied(await reader("contribute", { body, grounds }));
  denied(await writer("get", handle));
  const active = (await view()).grants;
  assert.equal(active.length, 2);
  assert.ok(active.every((g: { source: string }) => g.source === "project"));
  // Never rely on a previously successful process check. Metadata cannot restore it.
  runtime.codexParent = "other.exe";
  denied(await reader("get", handle, { threadId: ids.codex, projectProfile: rules[0].profile }));
  runtime.codexParent = "";
  denied(await reader("get", handle));
  runtime.codexParent = "codex.exe";
  denied(await reader("get", handle, { threadId: ids.codex, thread_id: ids.other }));
  denied(await reader("get", handle, { sessionId: ids.codex }));
  const replacement = await connect("codex");
  assert.equal((await replacement("get", handle)).body, body);

  // The policy can change while the real HTTP request awaits attribution.
  runtime.pause = { entered: Promise.withResolvers(), resume: Promise.withResolvers() };
  const blocked = writer("contribute", { body: "late write", grounds });
  await runtime.pause.entered.promise;
  try {
    await policy(false);
  } finally {
    runtime.pause.resume.resolve();
    runtime.pause = undefined;
  }
  denied(await blocked);
  assert.equal(db.prepare("SELECT count(*) AS n FROM knowledge_session_records").get()?.n, 1);
  await policy(true);
  assert.equal((await writer("status")).contribute, true);
  runtime.traced = false;
  denied(await writer("contribute", { body: "unverified write", grounds }));
  assert.ok(!(await view()).grants.some((g: { agent: string }) => g.agent === "claude"));
  runtime.traced = true;
  runtime.direct = false;
  denied(await writer("contribute", { body: "indirect descendant", grounds }));
  runtime.direct = true;
  assert.equal(db.prepare("SELECT count(*) AS n FROM knowledge_session_records").get()?.n, 1);

  // A session exclusion applies across all bindings, not to another eligible thread of that provider.
  const unit = { agent: "codex", sessionId: ids.codex };
  await owner({ action: "exclude", ...unit });
  denied(await reader("get", handle));
  denied(await replacement("get", handle));
  assert.ok(grants.sweep(Date.now() + GRANT_LIFETIME_MS + 1) > 0);
  assert.equal((await writer("status")).contribute, true);
  const next = await connect("codex");
  assert.match((await next("get", handle)).error, /Project memory unavailable/);
  assert.equal((await next("get", handle, { threadId: ids.other })).body, body);
  await owner({ action: "restore", ...unit, revision: (await view()).trust.revision });
  assert.equal((await next("get", handle)).body, body);
  db.prepare("UPDATE sessions SET parent=? WHERE session_id=?").run(ids.codex, ids.other);
  denied(await next("get", handle, { threadId: ids.other }));
  assert.equal(runtime.unexpectedHeader, false);
  assert.equal(db.prepare("SELECT count(*) AS n FROM billing_tasks").get()?.n, 0);
});

for (const operation of ["search", "contribute"]) {
  for (const existing of [false, true]) {
    test(`Claude PID replacement at final eligibility blocks ${operation} with ${existing ? "existing" : "first"} project permission`, windows, async (t) => {
      const { db, writer, owner, providers, denied, claude, sessions, live } = await setup(t);
      // Finish the post-registration rebind before enabling project trust.
      assert.equal((await writer("status")).read, false);
      const view = () => owner({ action: "list" });
      const { agent, profile } = providers().find((p) => p.agent === "claude")!;
      await owner({
        action: "policy",
        mode: "project",
        revision: (await view()).trust.revision,
        trustedRecipients: true,
        rules: [{ agent, profile, read: true, contribute: true }],
      });
      const call = (body: string) => (operation === "search" ? writer("search") : writer("contribute", { body, grounds: "Synthetic evidence" }));
      if (existing) {
        const control = await call("Unchanged process");
        if (operation === "search") assert.deepEqual(control.rows, []);
        else assert.ok(control.revision);
      }
      assert.equal((await view()).grants.length, existing ? 1 : 0);

      // Both stillMatches and this socket's ancestry see PID 101. The same
      // UUID and workspace move to another PID only at final admission.
      const eligibility = claude.eligibility.bind(claude);
      claude.eligibility = (...args) => {
        sessions.set(live.sessionId, { ...live, pid: 303 });
        return eligibility(...args);
      };
      const result = await call("Replaced process");
      assert.equal(sessions.get(live.sessionId)?.pid, 303);
      denied(result);
      assert.deepEqual((await view()).grants, []);
      assert.equal(db.prepare("SELECT count(*) AS n FROM knowledge_session_records").get()?.n, existing && operation === "contribute" ? 1 : 0);
    });
  }
}
