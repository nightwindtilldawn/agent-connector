import "./empty-homes.ts";
import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { before, test } from "node:test";
import { openDb } from "../src/db.ts";
import { Engine } from "../src/engine.ts";
import { CLAUDE_MEMORY, ClaudeMemoryAdmission } from "../src/knowledge/claude-admission.ts";
import type { RelayLaunchReference } from "../src/knowledge/claude-peer.ts";
import { ClaudeReadPilot, type ClaudeReadTask, PILOT_TASK_MS, registerClaudeMemoryReads } from "../src/knowledge/claude-read-pilot.ts";
import { ClaudeTaskReads } from "../src/knowledge/task-reads.ts";
import { type AccessSubject, AgentAccess } from "../src/messaging/access.ts";
import { AgentTools } from "../src/messaging/agent-tools.ts";
import { BindLimiter, Grants } from "../src/messaging/grants.ts";
import { Integrations } from "../src/messaging/integration.ts";
import { Messenger } from "../src/messaging/messenger.ts";
import { Projects } from "../src/messaging/projects.ts";
import { Requests } from "../src/requests.ts";
import { startServer } from "../src/server.ts";
import { APP_BEARER, freePort, WORKBENCH_INSTANCE, WORKBENCH_KEY } from "./workbench-client.ts";
import { askAboutTempDrive } from "./temp-drive.ts";

before(askAboutTempDrive);

test("Claude pilot over HTTP separates owner setup, live scoped reads and withdrawn tasks", {
  skip: process.platform !== "win32",
  timeout: 20000,
}, async (t) => {
  const temp = realpathSync.native(tmpdir());
  const root = mkdtempSync(join(temp, "ac-pilot-http-"));
  const workspace = join(root, "project"),
    dataDir = join(root, "data");
  mkdirSync(workspace);
  mkdirSync(dataDir);
  const db = openDb(join(dataDir, "test.sqlite"));
  const projects = new Projects(db),
    access = new AgentAccess(db),
    integrations = new Integrations(),
    tools = new AgentTools(),
    store = new ClaudeTaskReads(db);
  const profile = createHash("sha256").update("synthetic launcher configuration").digest("hex");
  let peer: RelayLaunchReference | null = null;
  let launchCount = 0;
  let started = Promise.withResolvers<ClaudeReadTask>();
  let finish = Promise.withResolvers<string>();
  let cleanup: { entered: PromiseWithResolvers<void>; release: PromiseWithResolvers<void> } | undefined;
  let launchedSession = "";
  // Only the startup/process evidence below is synthetic. HTTP auth, relay grants, last-use
  // admission, policy checks, disclosure, accounting and owner mutations execute the shipping code.
  const admission = new ClaudeMemoryAdmission(access, {
    observePeer: async (socket, candidates) => {
      assert.ok(socket.localPort && socket.remotePort && !socket.destroyed);
      assert.ok(peer && candidates.some((c) => c.pid === peer?.harnessPid));
      return { ...peer, depth: 1 };
    },
  });
  const pilot = new ClaudeReadPilot(db, store, profile, async (task) => {
    const n = ++launchCount;
    const reference = {
      sessionId: randomUUID(),
      workspace: task.workspace,
      harnessPid: n * 10,
      harnessStart: String(n * 10),
      relayPid: n * 10 + 1,
      relayStart: String(n * 10 + 1),
    };
    peer = reference;
    launchedSession = reference.sessionId;
    const deliveryAllowed = admission.register({
      unit: task.unit,
      profile: task.profile,
      audience: task.audience,
      reference,
      configDir: root,
      live: () => !task.signal.aborted,
      launchedAt: task.expiresAt - PILOT_TASK_MS,
      expiresAt: task.expiresAt,
    });
    const aborted = () => finish.resolve("Discard this synthetic answer.");
    task.signal.addEventListener("abort", aborted, { once: true });
    try {
      task.ready(reference.sessionId, deliveryAllowed);
      started.resolve(task);
      return await finish.promise;
    } finally {
      admission.end(task.unit);
      peer = null;
      task.signal.removeEventListener("abort", aborted);
      if (cleanup) {
        cleanup.entered.resolve();
        await cleanup.release.promise;
      }
    }
  });
  registerClaudeMemoryReads(tools, admission, store);
  const nativeOpens: { project: string; name: string; session: string }[] = [];
  let sends = 0;
  integrations.register({
    id: "synthetic",
    billing: { providerManaged: true },
    replies: {
      send() {
        sends++;
        throw Error("Blank sessions cannot send prompts.");
      },
      status: () => undefined,
    },
    workbench: {
      nativeStart: {
        note: "Blank session",
        unavailable: () => undefined,
        async open(...args) {
          assert.equal(args.length, 3);
          const [project, name, recheck] = args;
          recheck();
          const session = randomUUID();
          nativeOpens.push({ project, name, session });
          return session;
        },
      },
    },
  });
  const key = randomBytes(24).toString("hex"),
    port = await freePort();
  const options = {
    db,
    dataDir,
    webDir: join(root, "web"),
    port,
    engine: new Engine(db, []),
    requests: new Requests(),
    integrations,
    instance: WORKBENCH_INSTANCE,
    workbenchKey: WORKBENCH_KEY,
    messaging: {
      agentKey: () => key,
      onAccessRevoked: (subject: AccessSubject) => {
        admission.revokeSubject(subject);
        pilot.revokeSubject(subject);
      },
      tools,
      projects,
      access,
      grants: new Grants(),
      bindLimiter: new BindLimiter(),
      messenger: new Messenger(db, integrations, { projects, access }),
    },
  };
  let starts = 0;
  const startClaudeReads = () => {
    starts++;
    return { claudeReadPilot: pilot, memoryIntegration: admission.integration() };
  };
  const server = startServer({ ...options, startClaudeReads });
  t.after(async () => {
    cleanup?.release.resolve();
    pilot.close();
    finish.resolve("Fixture shutdown");
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    db.close();
    const target = realpathSync.native(root);
    assert.ok(target === root && dirname(target) === temp && basename(target).startsWith("ac-pilot-http-"));
    rmSync(target, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  });
  await once(server, "listening");
  const competitor = startServer({ ...options, startClaudeReads });
  const [bindError] = await once(competitor, "error");
  assert.equal(bindError.code, "EADDRINUSE");
  assert.equal(starts, 1, "an engine that loses the port must not replace the active read store");
  const base = "http://127.0.0.1:" + port;
  const control = "/api/v1/knowledge/claude-task";
  const owner = { authorization: APP_BEARER, origin: base };
  const agent = { "x-agent-key": key, "x-agent-integration": CLAUDE_MEMORY };
  const noAuth = { origin: base };
  async function http(path: string, headers: Record<string, string>, body?: unknown) {
    const res = await fetch(base + path, {
      method: body === undefined ? "GET" : "POST",
      headers: { "content-type": "application/json", ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: res.status, json: await res.json() };
  }
  async function post(path: string, body: unknown) {
    const response = await http(path, owner, body);
    assert.equal(response.status, 200);
    return response.json;
  }
  const state = async () => {
    const response = await http(control + "?enrollment=" + enrollment, owner);
    assert.equal(response.status, 200);
    return response.json;
  };
  const enrollment = randomUUID();
  const ready = async (run: ReturnType<typeof http>) =>
    Promise.race([
      started.promise,
      run.then((r) => {
        throw Error("Owner run ended before launch: " + r.status);
      }),
    ]);
  const relayId = "synthetic-rollout";
  const bind = () => http("/api/v1/agent/bind", agent, { relayId, integration: CLAUDE_MEMORY });
  const tool = (token: string, name: string, args: unknown) =>
    http(
      "/api/v1/agent/tools/" + name,
      { ...agent, "x-agent-grants": token },
      { relayId, integration: CLAUDE_MEMORY, idempotencyKey: randomUUID(), arguments: args },
    );

  const initial = await state();
  assert.equal(initial.profile, null);
  const optIn = { action: "trust", launchProfile: profile, epoch: null };
  for (const headers of [noAuth, { ...agent, origin: base }]) {
    assert.equal((await http(control, headers)).status, 401);
    assert.equal((await http(control, headers, optIn)).status, 401);
  }
  assert.equal((await state()).profile, null);
  await post("/api/v1/messaging/projects", { action: "register", path: workspace });
  await post("/api/v1/knowledge/enrollment", { action: "enroll", id: enrollment, root: workspace });
  await post(control, optIn);
  await post(control, { action: "collection", enrollment, collection: null, name: "HTTP test", includeNew: false });
  const item = randomUUID(),
    unlisted = randomUUID(),
    quote = "Synthetic violet measurement.",
    privateText = "Violet private result.";
  for (const [id, body] of [
    [item, quote],
    [unlisted, privateText],
  ])
    await post("/api/v1/knowledge/records", { action: "submit", enrollment, item: id, id, predecessor: null, body });
  await post(control, { action: "classify", enrollment, collection: (await state()).collection.id, items: [item], share: true });
  const configured = await state();
  const command = { action: "run", enrollment, collection: configured.collection.id, epoch: configured.epoch, prompt: "Read the synthetic measurement." };
  await t.test("a blank native session in the enrolled project gets no memory access, even with task hints", async () => {
    const path = "/api/v1/workbench/native-sessions";
    const billing = await post("/api/v1/billing", {
      revision: 0,
      provider: "synthetic",
      rule: { mode: "provider", monthlyCents: 0, taskCents: 0, stopPercent: 80, sources: [] },
      acceptProviderBilling: true,
    });
    const hints = { ...command, memory: true, task: randomUUID(), workstream: randomUUID(), item };
    for (const extra of [{}, hints]) {
      const index = nativeOpens.length;
      const name = "Blank " + index;
      const preview = await post(path, { ...extra, action: "preview", project: workspace });
      assert.equal(nativeOpens.length, index);
      assert.deepEqual(preview, { token: preview.token, project: workspace, options: [{ id: "synthetic", name: "synthetic", note: "Blank session" }] });
      const opened = await post(path, { ...extra, action: "create", token: preview.token, id: "synthetic", name });
      assert.equal(nativeOpens.length, index + 1);
      const { project, name: title, session } = nativeOpens[index];
      assert.deepEqual([project, title], [workspace, name]);
      assert.deepEqual(opened, { key: "synthetic:" + session, project: workspace });
      assert.equal(sends, 0);
      assert.equal(launchCount, 0);
      assert.deepEqual(await state(), configured);
      assert.equal((await bind()).status, 403);
      assert.equal(options.messaging.grants.size, 0);
      for (const table of [
        "knowledge_read_units",
        "knowledge_read_debits",
        "knowledge_context_offers",
        "knowledge_context_attempts",
        "knowledge_context_slots",
        "billing_tasks",
      ])
        assert.equal(db.prepare(`SELECT 1 FROM ${table} LIMIT 1`).get(), undefined, table);
    }
    const after = await http("/api/v1/billing", owner);
    assert.equal(after.status, 200);
    assert.equal(after.json.revision, billing.revision);
    assert.deepEqual(after.json.providers, billing.providers);
  });
  assert.equal((await http(control, { ...agent, origin: base }, command)).status, 401);
  assert.equal(launchCount, 0);
  const run = http(control, owner, command);
  const active = await ready(run);
  const bound = await bind();
  assert.equal(bound.status, 200);
  const token = bound.json.grant;
  assert.equal(typeof token, "string");
  const digest = createHash("sha256").update(quote).digest("hex");
  const found = await tool(token, "memory_search", { query: "violet" });
  assert.deepEqual(found, { status: 200, json: { result: { authorizedEnrollment: enrollment, matches: [{ revision: item, digest }] } } });
  const read = await tool(token, "memory_get_source", { revision: item, digest });
  assert.equal(read.status, 200);
  assert.equal(read.json.result.authorizedEnrollment, enrollment);
  assert.equal(read.json.result.source.quote, quote);
  assert.deepEqual(await tool(token, "memory_get_source", { revision: unlisted, digest: createHash("sha256").update(privateText).digest("hex") }), {
    status: 200,
    json: { result: null },
  });
  assert.deepEqual(await tool(token, "memory_search", { query: "violet", enrollment: randomUUID() }), { status: 200, json: { result: null } });
  const impostor = { ...agent, "x-agent-grants": token, origin: base };
  assert.equal((await http(control, impostor, { action: "stop", unit: active.unit })).status, 401);
  assert.equal((await http("/api/v1/knowledge/records", impostor)).status, 401);
  finish.resolve("Checked the synthetic measurement.");
  assert.deepEqual(await run, { status: 200, json: { answer: "Checked the synthetic measurement." } });
  assert.deepEqual((await state()).units, []);
  assert.equal((await tool(token, "memory_search", { query: "violet" })).status, 401);

  started = Promise.withResolvers<ClaudeReadTask>();
  finish = Promise.withResolvers<string>();
  const second = http(control, owner, command);
  const next = await ready(second);
  assert.notEqual(next.unit, active.unit);
  const nextBind = await bind();
  assert.equal(nextBind.status, 200);
  assert.equal((await tool(nextBind.json.grant, "memory_search", { query: "violet" })).json.result.matches.length, 1);
  await post(control, { action: "withdraw-trust", launchProfile: profile, epoch: configured.epoch });
  assert.equal((await second).status, 409);
  assert.equal((await tool(nextBind.json.grant, "memory_search", { query: "violet" })).status, 401);
  assert.equal((await http(control, owner, command)).status, 409);
  const final = await state();
  assert.equal(final.profile, null);
  assert.equal(final.active, null);
  assert.deepEqual(final.units, []);
  const grants = db.prepare("SELECT revoked FROM knowledge_read_units").all();
  assert.deepEqual(
    grants.map((g) => g.revoked),
    [1, 1],
    "both tasks durably ended",
  );
  await post(control, { action: "trust", launchProfile: profile, epoch: final.epoch });
  for (const scenario of ["unrelated", "claude", CLAUDE_MEMORY, "external-restore"]) {
    started = Promise.withResolvers<ClaudeReadTask>();
    finish = Promise.withResolvers<string>();
    cleanup = { entered: Promise.withResolvers<void>(), release: Promise.withResolvers<void>() };
    const pending = http(control, owner, { ...command, epoch: (await state()).epoch });
    const task = await ready(pending);
    const bound = await bind();
    const response = await tool(bound.json.grant, "memory_get_source", { revision: item, digest });
    assert.equal(response.json.result.source.quote, quote);
    finish.resolve(quote);
    await cleanup.entered.promise;
    assert.equal(peer, null, "The private relay has already lost admission.");
    if (scenario === "external-restore") {
      const subject = { kind: "session", agent: CLAUDE_MEMORY, sessionId: launchedSession } as const;
      const writer = openDb(join(dataDir, "test.sqlite"));
      try {
        const external = new AgentAccess(writer);
        assert.ok(external.revoke(subject));
        assert.ok(external.restore(subject));
      } finally {
        writer.close();
      }
      assert.equal(task.signal.aborted, false, "This write bypassed the in-process callback.");
    } else {
      const matches = scenario !== "unrelated";
      const session = matches ? scenario + ":" + launchedSession : "claude:" + randomUUID();
      await post("/api/v1/messaging/access", { action: "revoke", session });
      assert.equal(task.signal.aborted, matches);
      if (matches) assert.deepEqual((await state()).units, []);
    }
    cleanup.release.resolve();
    const delivered = await pending;
    if (scenario === "unrelated") assert.deepEqual(delivered, { status: 200, json: { answer: quote } });
    else {
      assert.equal(delivered.status, 409);
      assert.ok(!JSON.stringify(delivered.json).includes(quote));
    }
    assert.deepEqual((await state()).units, []);
    cleanup = undefined;
  }
  started = Promise.withResolvers<ClaudeReadTask>();
  finish = Promise.withResolvers<string>();
  const third = http(control, owner, { ...command, epoch: (await state()).epoch });
  await ready(third);
  const thirdBind = await bind();
  assert.equal((await tool(thirdBind.json.grant, "memory_get_source", { revision: item, digest })).json.result.source.quote, quote);
  await post("/api/v1/knowledge/records", { action: "delete", enrollment, item, id: randomUUID(), predecessor: item });
  assert.equal((await third).status, 409, "withdrawing a shared source suppresses its buffered answer");
  assert.deepEqual((await state()).units, []);
});
