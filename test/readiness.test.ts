// MCP readiness (src/messaging/readiness.ts), with synthetic clients only: an MCP SDK client over an in-memory
// transport drives the real relay code against a real agent API on a loopback port. No agent, no model, no prompt.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ToolListChangedNotificationSchema } from "@modelcontextprotocol/sdk/types.js";
import type { SessionReadiness } from "../src/api-types.ts";
import { openDb } from "../src/db.ts";
import { AgentAccess } from "../src/messaging/access.ts";
import { handleAgentApi, listedTools } from "../src/messaging/agent-api.ts";
import { ensureAgentKey } from "../src/messaging/agent-key.ts";
import { type AgentTool, AgentTools, type ToolCall, whoamiTool } from "../src/messaging/agent-tools.ts";
import { BindLimiter, Grants } from "../src/messaging/grants.ts";
import { type AgentIntegration, type IdentityResolver, Integrations } from "../src/messaging/integration.ts";
import { claudeIdentity, claudeSessions } from "../src/messaging/integrations/claude.ts";
import { codexIntegration } from "../src/messaging/integrations/codex.ts";
import { parseProcessTable } from "../src/messaging/process-tree.ts";
import { config } from "../src/config.ts";
import { listSessionsTool } from "../src/messaging/messaging-tools.ts";
import { Messenger } from "../src/messaging/messenger.ts";
import { DEFAULT_POLICY } from "../src/messaging/policy.ts";
import type { AgentSessionPrincipal, TrustLevel } from "../src/messaging/principal.ts";
import { Projects } from "../src/messaging/projects.ts";
import { recordedToolStartup, toolStartupFeed } from "../src/registry/feed.ts";
import { Registry } from "../src/registry/registry.ts";
import { catalogDigest, parseReport, READINESS, Readiness, type ReadinessDeps, readinessOf, readinessView } from "../src/messaging/readiness.ts";
import { SessionView } from "../src/messaging/session-view.ts";
import { handleMessagingWorkbench } from "../src/messaging/workbench-api.ts";
import { RelayClient, serveRelay } from "../src/relay/relay.ts";
import { WorkClaims } from "../src/working-claims.ts";
import { callerOf } from "../src/working-claims-tools.ts";
import { WorkingState } from "../src/working-state.ts";

const root = mkdtempSync(join(tmpdir(), "ac-readiness-"));
after(() => rmSync(root, { recursive: true, force: true }));

const principal = (agent: string, sessionId: string, trust: TrustLevel = "routing", workspace: string | null = null): AgentSessionPrincipal => ({
  kind: "agent-session",
  agent,
  sessionId,
  workspace,
  evidence: [{ kind: trust === "routing" ? "client-asserted" : "runtime-corroborated", source: "test" }],
  trust,
});

/** A tool that answers "ok": `needs` is the trust a caller must have. */
const stub = (name: string, needs: TrustLevel = "routing"): AgentTool => ({ ...whoamiTool, name, requiredTrust: needs, run: async () => "ok" });

interface Fixture {
  id: string;
  /** The sessions the agent lists as open. */
  open: Set<string>;
  tools: string[];
  /** How many full identity lookups ran. */
  resolved: number;
  integration: AgentIntegration;
}

/**
 * An agent with one relay per session: the relay's environment names the session, as a client that starts its own
 * relay does. `trust` is what its resolver establishes; `current` stands for what the resolver's own evidence says
 * the relay's client runs now (so a test can move a client to a new session, as /clear does).
 */
function soloAgent(
  id: string,
  options: { trust?: TrustLevel; tools?: string[]; open?: string[]; workspace?: string } = {},
): Fixture & { current: Map<string, string>; down: boolean } {
  const workspace = options.workspace ?? null;
  const fixture = {
    id,
    open: new Set(options.open ?? []),
    tools: options.tools ?? ["whoami", "list_sessions"],
    resolved: 0,
    current: new Map<string, string>(),
    down: false,
  } as Fixture & { current: Map<string, string>; down: boolean };
  const now = (env: string | undefined) => (env ? (fixture.current.get(env) ?? env) : undefined);
  const identity: IdentityResolver = {
    resolve: async (ctx) => {
      fixture.resolved++;
      if (fixture.down) return { ok: false, unavailable: true, reason: "The session couldn't be checked now." };
      const session = now(ctx.envSessionId);
      return session
        ? { ok: true, principal: principal(id, session, options.trust, workspace), anchor: { env: ctx.envSessionId } }
        : { ok: false, reason: "no session" };
    },
    stillMatches: async (p, anchor) =>
      fixture.down ? { ok: false, unavailable: true, reason: "later" } : now((anchor as { env?: string })?.env) === p.sessionId,
    grantContextKey: () => id,
  };
  fixture.integration = {
    id,
    name: id.toUpperCase(),
    get tools() {
      return fixture.tools;
    },
    identity,
    sessions: {
      eligibility: (sessionId) =>
        fixture.open.has(sessionId) ? { ok: true, session: { agent: id, sessionId, title: null, workspace } } : { ok: false, reason: "session closed" },
      list: () => [...fixture.open].map((sessionId) => ({ agent: id, sessionId, title: `${id} ${sessionId}`, workspace })),
    },
  } as AgentIntegration;
  return fixture;
}

/** An agent whose one relay serves every thread: only a call's `_meta` says which thread it is, as with Codex. */
function sharedAgent(id: string, open: string[]): Fixture {
  const fixture = { id, open: new Set(open), tools: ["whoami", "list_sessions"], resolved: 0 } as Fixture;
  const thread = (ctx: { meta?: Record<string, unknown> }) => (typeof ctx.meta?.threadId === "string" ? ctx.meta.threadId : undefined);
  fixture.integration = {
    id,
    name: id.toUpperCase(),
    get tools() {
      return fixture.tools;
    },
    identity: {
      resolve: async (ctx) => {
        fixture.resolved++;
        const t = thread(ctx);
        return t ? { ok: true, principal: principal(id, t), anchor: { thread: t } } : { ok: false, reason: "The call didn't say which thread it came from." };
      },
      stillMatches: async (p, _anchor, ctx) => thread(ctx) === p.sessionId,
      grantContextKey: (ctx) => `${id}:${thread(ctx) ?? ""}`,
    },
    sessions: {
      eligibility: (sessionId) =>
        fixture.open.has(sessionId) ? { ok: true, session: { agent: id, sessionId, title: null, workspace: null } } : { ok: false, reason: "session closed" },
      list: () => [...fixture.open].map((sessionId) => ({ agent: id, sessionId, title: null, workspace: null })),
    },
  } as AgentIntegration;
  return fixture;
}

let folders = 0;
/** An engine's agent API on a loopback port, with everything readiness reads. `restart` is an engine restart. */
async function engine(agents: Fixture[], options: { tools?: AgentTools; reportLimiter?: BindLimiter; withoutReadiness?: boolean } = {}) {
  const dataDir = join(root, `engine-${++folders}`);
  mkdirSync(dataDir, { recursive: true });
  const integrations = new Integrations();
  for (const a of agents) integrations.register(a.integration);
  const tools = options.tools ?? new AgentTools().register(whoamiTool).register(stub("list_sessions"));
  const ledger = openDb(":memory:");
  const access = new AgentAccess(ledger);
  const projects = new Projects(ledger);
  const messenger = new Messenger(ledger, integrations, { projects, access });
  const key = ensureAgentKey(dataDir);
  const state = { grants: new Grants(), readiness: new Readiness(options.reportLimiter), bindLimiter: new BindLimiter() };
  // The Capability Registry on the same ledger, fed as the engine feeds it (src/main.ts).
  const registry = new Registry(ledger);
  let startups = toolStartupFeed(registry);
  const readBody = (req: IncomingMessage) =>
    new Promise<any>((resolve) => {
      let s = "";
      req.on("data", (c) => (s += c));
      req.on("end", () => resolve(s ? JSON.parse(s) : {}));
    });
  const json = (res: ServerResponse, status: number, body: unknown) => {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(body));
  };
  let server: ReturnType<typeof createServer>;
  const listen = () =>
    new Promise<number>((resolve) => {
      server = createServer(async (req, res) => {
        const path = new URL(req.url ?? "/", "http://x").pathname;
        const handled = await handleAgentApi(req, res, path, req.method ?? "GET", {
          integrations,
          grants: state.grants,
          access,
          bindLimiter: state.bindLimiter,
          projects,
          tools,
          messenger,
          ...(!options.withoutReadiness && {
            readiness: state.readiness,
            readinessReported: (integration: string) => startups.note(integration, state.readiness.furthest(integration)),
          }),
          agentKey: () => key,
          readBody,
          json,
        });
        if (!handled) json(res, 404, {});
      });
      server.listen(0, "127.0.0.1", () => {
        const port = (server.address() as { port: number }).port;
        writeFileSync(join(dataDir, "server.json"), JSON.stringify({ port, hookKey: "hook-key", pid: process.pid }));
        resolve(port);
      });
    });
  let port = await listen();
  let stopped = false;
  const stop = () =>
    new Promise<void>((resolve) => {
      if (stopped) return resolve();
      stopped = true;
      server.closeAllConnections();
      server.close(() => resolve());
    });
  const deps: ReadinessDeps = {
    integrations,
    get grants() {
      return state.grants;
    },
    access,
    get readiness() {
      return state.readiness;
    },
    recorded: (integration) => recordedToolStartup(registry, integration),
    catalog: (integration) =>
      listedTools(tools, integrations, integration).map((t) => ({ ...t, requiredTrust: (tools.get(t.name) as AgentTool).requiredTrust })),
  };
  return {
    dataDir,
    key,
    access,
    integrations,
    projects,
    messenger,
    tools,
    deps,
    state,
    registry,
    get port() {
      return port;
    },
    /** What a POST to the agent API answers, with the agent key (or another). */
    post: async (path: string, body: unknown, headers: Record<string, string> = {}) => {
      const res = await fetch(`http://127.0.0.1:${port}${path}`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-agent-key": key, ...headers },
        body: JSON.stringify(body),
      });
      return { status: res.status, body: (await res.json()) as any };
    },
    /** One session's readiness now, or at a later moment. */
    of: async (agent: string, sessionId: string, now?: number): Promise<SessionReadiness> =>
      (await readinessOf(deps, [{ agent, sessionId, workspace: null }], now)).get(`${agent}:${sessionId}`) as SessionReadiness,
    /** The user revoked access: what the engine does besides recording it (src/main.ts onAccessRevoked). */
    revoke: (subject: Parameters<AgentAccess["revoke"]>[0]) => {
      access.revoke(subject, "testing");
      state.readiness.revoke(subject);
      if (subject.kind === "session") state.grants.revokeSession(`${subject.agent}:${subject.sessionId}`);
      else state.grants.revokeIntegration(subject.integration);
    },
    /** The engine process ends. `restart` starts another. */
    stop,
    /** The engine process ends and another starts: grants and reports are gone, the ledger and the key stay. */
    restart: async (alreadyStopped = false) => {
      if (!alreadyStopped) await stop();
      state.grants = new Grants();
      state.readiness = new Readiness(options.reportLimiter);
      state.bindLimiter = new BindLimiter();
      startups = toolStartupFeed(registry);
      stopped = false;
      port = await listen();
    },
    close: async () => {
      await stop().catch(() => {});
      ledger.close();
    },
  };
}
type Engine = Awaited<ReturnType<typeof engine>>;

/**
 * A synthetic MCP client attached to a real relay. `upTo` is how far its startup goes: "spawned" starts the relay
 * and sends nothing, "initialize" sends the request but never the initialized notification (a client that gave
 * up), "initialized" completes the handshake, "listed" also asks for the tools.
 */
async function client(e: Engine, agent: string, session: string | null, upTo: "spawned" | "initialize" | "initialized" | "listed" = "listed") {
  const relay = new RelayClient(
    { client: agent, ...(session !== null && { sessionEnv: "SYNTHETIC_SESSION" }) },
    { AGENT_CONNECTOR_DATA: e.dataDir, ...(session !== null && { SYNTHETIC_SESSION: session }) },
  );
  const [near, far] = InMemoryTransport.createLinkedPair();
  const { readiness } = await serveRelay(relay, far);
  await readiness.beat();
  const mcp = new Client({ name: "synthetic-client", version: "1.2.3" }, { capabilities: {} });
  let listChanges = 0;
  mcp.setNotificationHandler(ToolListChangedNotificationSchema, async () => {
    listChanges++;
  });
  let listed: string[] | undefined;
  if (upTo === "initialize") {
    await near.start();
    const answered = new Promise<void>((resolve) => {
      near.onmessage = () => resolve();
    });
    await near.send({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "synthetic-client", version: "1.2.3" } },
    });
    await answered;
  } else if (upTo !== "spawned") {
    await mcp.connect(near);
    if (upTo === "listed") listed = (await mcp.listTools()).tools.map((t) => t.name);
  }
  await readiness.beat();
  return {
    relay,
    relayId: relay.relayId,
    mcp,
    listed,
    get listChanges() {
      return listChanges;
    },
    /** The relay's timer step, run now. */
    beat: () => readiness.beat(),
    list: async () => {
      const names = (await mcp.listTools()).tools.map((t) => t.name);
      await readiness.beat();
      return names;
    },
    /** A tool call as the client's model would make it; nothing in these tests needs one to learn readiness. */
    call: (name: string, meta?: Record<string, unknown>) => relay.call(name, {}, meta),
    close: async () => {
      if (upTo === "spawned" || upTo === "initialize") await near.close();
      else await mcp.close();
      await readiness.close();
    },
  };
}

const states = (r: SessionReadiness) => ({
  supported: r.supported.state,
  connected: r.connected.state,
  advertised: r.advertised.state,
  sessionVerified: r.sessionVerified.state,
  authorized: r.authorized.state,
  observedWorking: r.observedWorking.state,
});

test("startup alone establishes readiness: no prompt, no tool call, no grant", async (t) => {
  const alpha = soloAgent("alpha", { open: ["a"], trust: "corroborated" });
  const e = await engine([alpha]);
  t.after(e.close);
  // Before any client: declared and allowed, nothing observed.
  assert.deepEqual(states(await e.of("alpha", "a")), {
    supported: true,
    connected: "unknown",
    advertised: "unknown",
    sessionVerified: "unknown",
    authorized: true,
    observedWorking: "unknown",
  });
  const c = await client(e, "alpha", "a");
  t.after(c.close);
  assert.deepEqual(c.listed?.sort(), ["list_sessions", "whoami"]);
  const ready = await e.of("alpha", "a");
  assert.deepEqual(states(ready), {
    supported: true,
    connected: true,
    advertised: true,
    sessionVerified: true,
    authorized: true,
    observedWorking: "unknown", // nothing has called a tool
  });
  assert.equal(ready.sessionVerified.by, "handshake");
  assert.equal(ready.sessionVerified.trust, "corroborated", "the trust is the resolver's, as a bind would find it");
  assert.deepEqual(ready.advertised.tools, ["list_sessions", "whoami"]);
  assert.deepEqual(ready.authorized.tools?.sort(), ["list_sessions", "whoami"]);
  assert.equal(ready.unattributedRelays, 0);
  // The handshake issued nothing: the session holds no grant, and a call without one is told to bind.
  assert.equal(e.state.grants.size, 0);
  const unbound = await e.post("/api/v1/agent/tools/whoami", { integration: "alpha", relayId: c.relayId, envSessionId: "a", arguments: {} });
  assert.deepEqual([unbound.status, unbound.body.error], [401, "bind"]);
  // The first real call binds as it always did, and only then is anything observed working.
  assert.ok((await c.call("whoami")).ok);
  const worked = await e.of("alpha", "a");
  assert.equal(worked.observedWorking.state, true);
  assert.equal(worked.observedWorking.tool, "whoami");
  assert.equal(e.state.grants.size, 1);
});

test("each startup phase is told apart: spawned, initialization never completed, initialized, listed", async (t) => {
  const alpha = soloAgent("alpha", { open: ["spawned", "gave-up", "init", "listed"] });
  const e = await engine([alpha]);
  t.after(e.close);
  const clients = {
    spawned: await client(e, "alpha", "spawned", "spawned"),
    gaveUp: await client(e, "alpha", "gave-up", "initialize"),
    init: await client(e, "alpha", "init", "initialized"),
    listed: await client(e, "alpha", "listed", "listed"),
  };
  t.after(() => Promise.all(Object.values(clients).map((c) => c.close())));
  // A relay that started but whose client never finished initializing: known not to be connected, not "unknown".
  for (const session of ["spawned", "gave-up"]) {
    const r = await e.of("alpha", session);
    assert.equal(r.connected.state, false, session);
    assert.match(r.connected.reason ?? "", /has not completed MCP initialization/);
    assert.equal(r.advertised.state, "unknown");
    assert.equal(r.sessionVerified.state, true, "the relay is tied to the session all the same");
    assert.equal(r.observedWorking.state, "unknown");
  }
  const init = await e.of("alpha", "init");
  assert.equal(init.connected.state, true);
  assert.equal(init.advertised.state, false);
  assert.match(init.advertised.reason ?? "", /has not listed the tools/);
  assert.equal((await e.of("alpha", "listed")).advertised.state, true);
  // The client's own name is recorded as it gave it at initialization.
  const record = e.state.readiness.fresh().find((r) => r.relayId === clients.listed.relayId);
  assert.deepEqual(record?.client, { name: "synthetic-client", version: "1.2.3" });
  assert.equal(e.state.grants.size, 0);
});

test("a missing plugin is unknown, never inferred from the session being open or reachable", async (t) => {
  const alpha = soloAgent("alpha", { open: ["with", "without"] });
  const e = await engine([alpha]);
  t.after(e.close);
  const c = await client(e, "alpha", "with");
  t.after(c.close);
  // "without" is an open, eligible session of the same agent, on the same machine, with a working neighbor.
  const r = await e.of("alpha", "without");
  assert.deepEqual(states(r), {
    supported: true,
    connected: "unknown",
    advertised: "unknown",
    sessionVerified: "unknown",
    authorized: true,
    observedWorking: "unknown",
  });
  assert.match(r.connected.reason ?? "", /No relay has reported for this session/);
  assert.equal(r.unattributedRelays, 0, "the neighbor's relay is tied to the neighbor and says nothing here");
  // An agent that declares no tools at all is unsupported, whatever is running.
  const bare = soloAgent("bare", { open: ["x"], tools: [] });
  const e2 = await engine([bare]);
  t.after(e2.close);
  const none = await e2.of("bare", "x");
  assert.equal(none.supported.state, false);
  assert.equal(none.authorized.state, false);
  // An agent the engine doesn't know: nothing is assumed.
  const stranger = await e.of("nobody", "x");
  assert.equal(stranger.supported.state, false);
  assert.equal(stranger.authorized.state, false);
});

test("concurrent sessions: each relay's evidence stays with its own session", async (t) => {
  const alpha = soloAgent("alpha", { open: ["s0", "s1", "s2", "s3", "s4", "s5", "idle"] });
  const beta = soloAgent("beta", { open: ["s0"] });
  const e = await engine([alpha, beta]);
  t.after(e.close);
  const depth = ["spawned", "initialized", "listed", "listed", "initialized", "listed"] as const;
  const clients = await Promise.all(depth.map((upTo, i) => client(e, "alpha", `s${i}`, upTo)));
  const other = await client(e, "beta", "s0", "initialized");
  t.after(() => Promise.all([...clients, other].map((c) => c.close())));
  await Promise.all([clients[2].call("whoami"), clients[3].call("whoami")]);
  const all = await readinessOf(
    e.deps,
    [...alpha.open].map((sessionId) => ({ agent: "alpha", sessionId, workspace: null })),
  );
  const seen = Object.fromEntries([...all].map(([id, r]) => [id, [r.connected.state, r.advertised.state, r.observedWorking.state]]));
  assert.deepEqual(seen, {
    "alpha:s0": [false, "unknown", "unknown"],
    "alpha:s1": [true, false, "unknown"],
    "alpha:s2": [true, true, true],
    "alpha:s3": [true, true, true],
    "alpha:s4": [true, false, "unknown"],
    "alpha:s5": [true, true, "unknown"],
    "alpha:idle": ["unknown", "unknown", "unknown"],
  });
  // The same session id under another agent is another session.
  const b = await e.of("beta", "s0");
  assert.deepEqual([b.connected.state, b.advertised.state, b.observedWorking.state], [true, false, "unknown"]);
  assert.equal(e.state.readiness.size, 7);
  // One client closing takes only its own evidence with it.
  await clients[5].close();
  assert.equal((await e.of("alpha", "s5")).connected.state, "unknown");
  assert.equal((await e.of("alpha", "s3")).connected.state, true);
});

test("a shared relay is attributed to no thread by its handshake, and only to the threads that call", async (t) => {
  const shared = sharedAgent("shared", ["t1", "t2", "t3"]);
  const e = await engine([shared]);
  t.after(e.close);
  const c = await client(e, "shared", null);
  t.after(c.close);
  // Connected and listed, but for whom is not known: every thread stays unknown, with the relay counted.
  for (const thread of ["t1", "t2", "t3"]) {
    const r = await e.of("shared", thread);
    assert.deepEqual(
      [r.connected.state, r.advertised.state, r.sessionVerified.state, r.observedWorking.state],
      ["unknown", "unknown", "unknown", "unknown"],
      thread,
    );
    assert.equal(r.unattributedRelays, 1);
    assert.match(r.connected.reason ?? "", /1 connected relay of this agent is tied to no session yet/);
    assert.equal(r.authorized.state, true, "what it may do does not depend on the relay");
  }
  // Two threads call through the one relay, at the same time.
  const [one, two] = await Promise.all([c.call("whoami", { threadId: "t1" }), c.call("whoami", { threadId: "t2" })]);
  assert.ok(one.ok && two.ok);
  for (const thread of ["t1", "t2"]) {
    const r = await e.of("shared", thread);
    assert.deepEqual(states(r), { supported: true, connected: true, advertised: true, sessionVerified: true, authorized: true, observedWorking: true });
    assert.equal(r.sessionVerified.by, "call");
    assert.equal(r.sessionVerified.trust, "routing");
    assert.equal(r.unattributedRelays, 0);
  }
  // The third thread shares the relay and has shown nothing: still unknown.
  const silent = await e.of("shared", "t3");
  assert.deepEqual([silent.connected.state, silent.sessionVerified.state, silent.observedWorking.state], ["unknown", "unknown", "unknown"]);
  // Heartbeats change none of it: a shared relay is never tied to a thread by a report.
  await c.beat();
  await c.beat();
  assert.equal((await e.of("shared", "t3")).sessionVerified.state, "unknown");
  assert.equal(e.state.readiness.fresh()[0].attribution.kind, "none");
  // One thread's grant ending leaves the other's evidence alone.
  e.state.grants.revokeSession("shared:t1");
  assert.equal((await e.of("shared", "t1")).connected.state, "unknown");
  assert.equal((await e.of("shared", "t2")).connected.state, true);
});

test("a relay whose handshake named one session but which serves another context is shared from then on", async (t) => {
  // A resolver that names a session from the relay's environment when a call says nothing, and keys grants by thread.
  const mixed = sharedAgent("mixed", ["env", "t1"]);
  const identity = mixed.integration.identity as IdentityResolver;
  const resolve = identity.resolve;
  identity.resolve = async (ctx) => (ctx.meta?.threadId || !ctx.envSessionId ? resolve(ctx) : { ok: true, principal: principal("mixed", ctx.envSessionId) });
  identity.stillMatches = async (p, _a, ctx) => (ctx.meta?.threadId ?? ctx.envSessionId) === p.sessionId;
  const e = await engine([mixed]);
  t.after(e.close);
  const c = await client(e, "mixed", "env");
  t.after(c.close);
  assert.equal((await e.of("mixed", "env")).sessionVerified.by, "handshake");
  // A call for a thread arrives on that relay: the handshake can no longer speak for any one session.
  assert.ok((await c.call("whoami", { threadId: "t1" })).ok);
  assert.equal((await e.of("mixed", "t1")).sessionVerified.by, "call");
  const env = await e.of("mixed", "env");
  assert.deepEqual([env.connected.state, env.sessionVerified.state], ["unknown", "unknown"]);
  // It stays that way after the thread's grant ends and the relay reports again.
  e.state.grants.revokeAll();
  await c.beat();
  assert.equal((await e.of("mixed", "env")).sessionVerified.state, "unknown");
});

test("a client that moves to a new session takes its relay's evidence with it", async (t) => {
  const alpha = soloAgent("alpha", { open: ["old", "new"], trust: "corroborated" });
  const e = await engine([alpha]);
  t.after(e.close);
  const c = await client(e, "alpha", "old");
  t.after(c.close);
  assert.ok((await c.call("whoami")).ok);
  assert.equal((await e.of("alpha", "old")).observedWorking.state, true);
  // The client now runs another session (as after /clear): the relay's environment still says "old".
  alpha.current.set("old", "new");
  await c.beat();
  const moved = await e.of("alpha", "new");
  assert.deepEqual([moved.connected.state, moved.advertised.state, moved.sessionVerified.state, moved.observedWorking.state], [true, true, true, "unknown"]);
  // The old session's grant is still held until its next call, but it is no longer evidence for anything.
  assert.equal(e.state.grants.size, 1);
  assert.deepEqual(states(await e.of("alpha", "old")), {
    supported: true,
    connected: "unknown",
    advertised: "unknown",
    sessionVerified: "unknown",
    authorized: true,
    observedWorking: "unknown",
  });
  // And the other way: a call is the newer check. The next call binds the new session before any report says so.
  alpha.current.set("old", "newer");
  alpha.open.add("newer");
  assert.ok((await c.call("whoami")).ok);
  assert.equal((await e.of("alpha", "newer")).sessionVerified.by, "call");
  assert.equal((await e.of("alpha", "new")).sessionVerified.state, "unknown");
});

const UNKNOWN_EVIDENCE = { connected: "unknown", advertised: "unknown", sessionVerified: "unknown", observedWorking: "unknown" };
const evidence = (r: SessionReadiness) => ({
  connected: r.connected.state,
  advertised: r.advertised.state,
  sessionVerified: r.sessionVerified.state,
  observedWorking: r.observedWorking.state,
});

test("a refused call proves nothing: presenting a grant never moves a relay's evidence back to its old session", async (t) => {
  const alpha = soloAgent("alpha", { open: ["old", "new"], trust: "corroborated" });
  const e = await engine([alpha]);
  t.after(e.close);
  const c = await client(e, "alpha", "old");
  t.after(c.close);
  assert.ok((await c.call("whoami")).ok);
  await new Promise((r) => setTimeout(r, 5));
  alpha.current.set("old", "new");
  await c.beat();
  assert.equal((await e.of("alpha", "new")).sessionVerified.by, "handshake");
  await new Promise((r) => setTimeout(r, 5));
  // The old session's grant is presented again, later than every check so far, and the call is refused: the
  // resolver could not tell. Nothing was verified, so nothing changes hands.
  alpha.down = true;
  const refused = await c.call("whoami");
  assert.equal(refused.ok, false);
  assert.deepEqual(evidence(await e.of("alpha", "old")), UNKNOWN_EVIDENCE);
  const still = await e.of("alpha", "new");
  assert.deepEqual([still.connected.state, still.advertised.state, still.sessionVerified.state, still.sessionVerified.by], [true, true, true, "handshake"]);
  // The same holds for a call that is refused outright because the session is no longer the grant's.
  alpha.down = false;
  alpha.current.set("old", "third");
  alpha.open.add("third");
  assert.ok((await c.call("whoami")).ok, "the relay binds again, to the session its client runs now");
  assert.deepEqual(evidence(await e.of("alpha", "old")), UNKNOWN_EVIDENCE);
  assert.equal((await e.of("alpha", "third")).sessionVerified.by, "call");
  assert.equal((await e.of("alpha", "new")).sessionVerified.state, "unknown", "the call was the later check");
});

test("superseded evidence stays set aside for the grant's whole life: a closed, stale or silent relay brings nothing back", async (t) => {
  const supersededThen = async (ending: (c: Awaited<ReturnType<typeof client>>, e: Engine) => Promise<number | undefined>) => {
    const alpha = soloAgent("alpha", { open: ["one", "two"], trust: "corroborated" });
    const e = await engine([alpha]);
    t.after(e.close);
    const c = await client(e, "alpha", "one");
    assert.ok((await c.call("whoami")).ok);
    alpha.current.set("one", "two");
    await c.beat();
    assert.deepEqual(evidence(await e.of("alpha", "one")), UNKNOWN_EVIDENCE);
    assert.equal(e.state.grants.size, 1, "the grant itself is untouched: what it allows is decided at its next call");
    const now = await ending(c, e);
    assert.deepEqual(evidence(await e.of("alpha", "one", now)), UNKNOWN_EVIDENCE);
    // Nothing reported for it now, so the new session shows no connection either.
    assert.equal((await e.of("alpha", "two", now)).connected.state, "unknown");
    if (now === undefined) return;
    await c.close();
  };
  // The relay says its client left.
  await supersededThen(async (c) => {
    await c.close();
    return undefined;
  });
  // The relay goes silent and its report expires.
  await supersededThen(async () => Date.now() + READINESS.ttlMs + 1_000);
  // The expired report is swept away altogether.
  await supersededThen(async (_c, e) => {
    const later = Date.now() + READINESS.ttlMs + 1_000;
    assert.equal(e.state.readiness.sweep(later), 1);
    return later;
  });
  // Readiness is "reset" (the agent key was replaced) while the grant table is asked afterwards on its own.
  await supersededThen(async (_c, e) => {
    e.state.readiness.clear();
    return Date.now() + 1;
  });
});

test("a superseded grant counts again only when a later call's own identity check succeeds for it", async (t) => {
  const alpha = soloAgent("alpha", { open: ["one", "two"], trust: "corroborated" });
  const e = await engine([alpha]);
  t.after(e.close);
  const c = await client(e, "alpha", "one");
  t.after(c.close);
  assert.ok((await c.call("whoami")).ok);
  alpha.current.set("one", "two");
  await c.beat();
  assert.deepEqual(evidence(await e.of("alpha", "one")), UNKNOWN_EVIDENCE);
  // The client is back in the first session, and a call under the old grant passes its recheck.
  alpha.current.delete("one");
  assert.ok((await c.call("whoami")).ok);
  const back = await e.of("alpha", "one");
  assert.deepEqual([back.sessionVerified.state, back.sessionVerified.by, back.observedWorking.state], [true, "call", true]);
  assert.equal((await e.of("alpha", "two")).sessionVerified.state, "unknown", "and the report that named the other session is set aside");
});

test("a relay becomes shared when the second context is seen, with nobody reading readiness in between", async (t) => {
  const mixed = sharedAgent("mixed", ["env", "t1"]);
  const identity = mixed.integration.identity as IdentityResolver;
  const resolve = identity.resolve;
  identity.resolve = async (ctx) => (ctx.meta?.threadId || !ctx.envSessionId ? resolve(ctx) : { ok: true, principal: principal("mixed", ctx.envSessionId) });
  identity.stillMatches = async (p, _a, ctx) => (ctx.meta?.threadId ?? ctx.envSessionId) === p.sessionId;
  const e = await engine([mixed]);
  t.after(e.close);
  const c = await client(e, "mixed", "env");
  // No readiness is read from here until the end: the call, the loss of its grant and the next report all happen unseen.
  assert.ok((await c.call("whoami", { threadId: "t1" })).ok);
  assert.equal(e.state.grants.revokeSession("mixed:t1"), 1);
  await c.beat();
  assert.deepEqual(evidence(await e.of("mixed", "env")), UNKNOWN_EVIDENCE);
  assert.equal((await e.of("mixed", "env")).unattributedRelays, 1);
  // It is remembered for the relay, not for a report: a client that leaves and reports again is still shared, and so
  // is one whose reports were all dropped by a reset.
  await c.close();
  const again = new RelayClient({ client: "mixed", sessionEnv: "SYNTHETIC_SESSION" }, { AGENT_CONNECTOR_DATA: e.dataDir, SYNTHETIC_SESSION: "env" });
  const known = await e.post("/api/v1/agent/ready", { integration: "mixed", relayId: c.relayId, phase: "initialized", envSessionId: "env" });
  assert.equal(known.status, 200);
  assert.deepEqual(evidence(await e.of("mixed", "env")), UNKNOWN_EVIDENCE);
  e.state.readiness.clear();
  await e.post("/api/v1/agent/ready", { integration: "mixed", relayId: c.relayId, phase: "initialized", envSessionId: "env" });
  assert.deepEqual(evidence(await e.of("mixed", "env")), UNKNOWN_EVIDENCE);
  // Another relay of the same agent, never seen under a second context, is still attributed by its own handshake.
  await e.post("/api/v1/agent/ready", { integration: "mixed", relayId: again.relayId, phase: "initialized", envSessionId: "env" });
  assert.equal((await e.of("mixed", "env")).sessionVerified.by, "handshake");
});

test("reports that overlap for one relay never mix their answers, in either order of completion", async (t) => {
  for (const order of [
    ["a", "b"],
    ["b", "a"],
  ]) {
    const alpha = soloAgent("alpha", { open: ["a", "b"], trust: "corroborated" });
    const identity = alpha.integration.identity as IdentityResolver;
    const resolve = identity.resolve;
    const held = new Map<string, () => void>();
    const asked = new Map<string, () => void>();
    const reached = (env: string) => new Promise<void>((r) => asked.set(env, r));
    identity.resolve = async (ctx) => {
      const env = ctx.envSessionId as string;
      const release = new Promise<void>((r) => held.set(env, r));
      asked.get(env)?.();
      await release;
      return resolve(ctx);
    };
    const e = await engine([alpha]);
    t.after(e.close);
    const report = (env: string) => e.post("/api/v1/agent/ready", { integration: "alpha", relayId: "same-relay", phase: "initialized", envSessionId: env });
    const atA = reached("a");
    const first = report("a");
    await atA;
    const atB = reached("b");
    const second = report("b");
    await atB;
    for (const env of order) {
      (held.get(env) as () => void)();
      await (env === "a" ? first : second);
    }
    assert.equal((await first).status, 200);
    assert.equal((await second).status, 200);
    // The relay's last report said "b": only the lookup made for that report may name its session.
    const b = await e.of("alpha", "b");
    assert.deepEqual([b.connected.state, b.sessionVerified.state, b.sessionVerified.by], [true, true, "handshake"], `released ${order.join(" then ")}`);
    assert.deepEqual(evidence(await e.of("alpha", "a")), UNKNOWN_EVIDENCE, `released ${order.join(" then ")}`);
  }
  // A revocation while a lookup is running discards that lookup's answer too.
  const alpha = soloAgent("alpha", { open: ["a"], trust: "corroborated" });
  const identity = alpha.integration.identity as IdentityResolver;
  const e = await engine([alpha]);
  t.after(e.close);
  const c = await client(e, "alpha", "a");
  t.after(c.close);
  let release = () => {};
  let entered = () => {};
  const inCheck = new Promise<void>((r) => (entered = r));
  const stillMatches = identity.stillMatches;
  identity.stillMatches = async (...args) => {
    entered();
    await new Promise<void>((r) => (release = r));
    return stillMatches(...args);
  };
  const beating = c.beat();
  await inCheck;
  e.revoke({ kind: "session", agent: "alpha", sessionId: "a" });
  release();
  await beating;
  identity.stillMatches = stillMatches;
  assert.equal((await e.of("alpha", "a")).sessionVerified.state, "unknown", "the check that began before the revocation confirmed nothing");
});

/**
 * Makes a fixture's full identity lookup answer from what was true when it was asked, and lets a test hold that
 * answer back: each `hold()` applies to the next lookup, and says when the lookup was asked.
 */
function gated(fixture: Fixture) {
  const identity = fixture.integration.identity as IdentityResolver;
  const resolve = identity.resolve;
  const gates: Array<{ asked: () => void; released: Promise<void> }> = [];
  identity.resolve = async (ctx) => {
    const answer = resolve(ctx); // read now: the resolver's evidence as it stands at this moment
    const gate = gates.shift();
    gate?.asked();
    await gate?.released;
    return answer;
  };
  return () => {
    let release = () => {};
    let asked = () => {};
    const gate = { asked: () => asked(), released: new Promise<void>((r) => (release = r)) };
    const wasAsked = new Promise<void>((r) => (asked = r));
    gates.push(gate);
    return { asked: wasAsked, release: () => release() };
  };
}

test("a report's lookup asked before a bind never overrides it, though the relay was tied to no session yet", async (t) => {
  const alpha = soloAgent("alpha", { open: ["a", "b"], trust: "corroborated" });
  const hold = gated(alpha);
  const e = await engine([alpha]);
  t.after(e.close);
  const relay = { integration: "alpha", relayId: "one-relay", envSessionId: "a" };
  // The relay's first report: its lookup reads "a" and has not answered yet.
  const first = hold();
  const reporting = e.post("/api/v1/agent/ready", { ...relay, phase: "initialized" });
  await first.asked;
  // The client moves to "b" (as /clear does: the environment still says "a"), and binds.
  alpha.current.set("a", "b");
  assert.equal((await e.post("/api/v1/agent/bind", relay)).status, 200);
  assert.deepEqual([(await e.of("alpha", "b")).sessionVerified.state, (await e.of("alpha", "b")).sessionVerified.by], [true, "call"]);
  // The old lookup answers now. It was asked before the bind: it names nothing and supersedes nothing.
  first.release();
  assert.equal((await reporting).status, 200);
  assert.deepEqual([(await e.of("alpha", "b")).sessionVerified.state, (await e.of("alpha", "b")).sessionVerified.by], [true, "call"]);
  assert.deepEqual(evidence(await e.of("alpha", "a")), UNKNOWN_EVIDENCE);
  // The next report asks afresh and agrees with the bind.
  assert.equal((await e.post("/api/v1/agent/ready", { ...relay, phase: "initialized" })).status, 200);
  const b = await e.of("alpha", "b");
  assert.deepEqual([b.connected.state, b.sessionVerified.state, b.sessionVerified.by], [true, true, "handshake"]);
  assert.deepEqual(evidence(await e.of("alpha", "a")), UNKNOWN_EVIDENCE);
});

test("of two lookups for one relay with the same environment value, the one asked last counts, in either order of completion", async (t) => {
  for (const order of [
    [0, 1],
    [1, 0],
  ]) {
    const alpha = soloAgent("alpha", { open: ["a", "b"], trust: "corroborated" });
    const hold = gated(alpha);
    const e = await engine([alpha]);
    t.after(e.close);
    const report = () => e.post("/api/v1/agent/ready", { integration: "alpha", relayId: "one-relay", phase: "initialized", envSessionId: "a" });
    const held = [hold(), hold()];
    const first = report();
    await held[0].asked; // read "a"
    alpha.current.set("a", "b");
    const second = report();
    await held[1].asked; // read "b"
    for (const i of order) {
      held[i].release();
      await [first, second][i];
    }
    const b = await e.of("alpha", "b");
    assert.deepEqual([b.connected.state, b.sessionVerified.state, b.sessionVerified.by], [true, true, "handshake"], `released ${order.join(" then ")}`);
    assert.deepEqual(evidence(await e.of("alpha", "a")), UNKNOWN_EVIDENCE, `released ${order.join(" then ")}`);
  }
});

test("a lookup that was running when access was revoked confirms nothing; a later report asks afresh", async (t) => {
  for (const subject of [
    { kind: "session", agent: "alpha", sessionId: "a" },
    { kind: "session", agent: "alpha", sessionId: "someone-else" },
  ] as const) {
    const alpha = soloAgent("alpha", { open: ["a"], trust: "corroborated" });
    const hold = gated(alpha);
    const e = await engine([alpha]);
    t.after(e.close);
    const report = () => e.post("/api/v1/agent/ready", { integration: "alpha", relayId: "one-relay", phase: "initialized", envSessionId: "a" });
    const first = hold();
    const reporting = report();
    await first.asked;
    // The record names no session yet, so the revocation can't find it by name: every running lookup is discarded.
    e.revoke(subject);
    first.release();
    assert.equal((await reporting).status, 200);
    const after = await e.of("alpha", "a");
    assert.deepEqual([after.connected.state, after.sessionVerified.state], ["unknown", "unknown"], subject.sessionId);
    assert.equal(after.authorized.state, subject.sessionId !== "a", "authorization is read from the access record, as ever");
    // A report made after the revocation is a fresh question. What it finds still authorizes nothing.
    assert.equal((await report()).status, 200);
    const fresh = await e.of("alpha", "a");
    assert.deepEqual([fresh.connected.state, fresh.sessionVerified.by], [true, "handshake"]);
    assert.equal(fresh.authorized.state, subject.sessionId !== "a");
  }
  // "Reset agent access" discards a running lookup as well.
  const alpha = soloAgent("alpha", { open: ["a"] });
  const hold = gated(alpha);
  const e = await engine([alpha]);
  t.after(e.close);
  const first = hold();
  const reporting = e.post("/api/v1/agent/ready", { integration: "alpha", relayId: "one-relay", phase: "initialized", envSessionId: "a" });
  await first.asked;
  e.state.readiness.clear();
  first.release();
  await reporting;
  assert.equal(e.state.readiness.size, 0);
  assert.equal((await e.of("alpha", "a")).connected.state, "unknown");
});

test("a call whose identity check succeeds moves attribution even when the call is then refused for its tool's trust", async (t) => {
  const alpha = soloAgent("alpha", { open: ["a", "b"], tools: ["whoami", "list_sessions", "guarded_tool"] });
  const tools = new AgentTools().register(whoamiTool).register(stub("list_sessions")).register(stub("guarded_tool", "corroborated"));
  const e = await engine([alpha], { tools });
  t.after(e.close);
  const c = await client(e, "alpha", "a");
  t.after(c.close);
  assert.ok((await c.call("whoami")).ok);
  alpha.current.set("a", "b");
  await c.beat();
  assert.equal((await e.of("alpha", "b")).sessionVerified.by, "handshake");
  // Back in "a": the identity check passes, then the tool refuses a routing identity.
  alpha.current.delete("a");
  const refused = await c.call("guarded_tool");
  assert.equal(refused.ok, false);
  const a = await e.of("alpha", "a");
  assert.deepEqual([a.sessionVerified.state, a.sessionVerified.by], [true, "call"], "which session the relay serves was established");
  assert.equal((await e.of("alpha", "b")).sessionVerified.state, "unknown");
  // What it did not establish: that the refused tool works.
  assert.equal(a.observedWorking.state === true ? a.observedWorking.tool : null, "whoami");
});

test("a closing relay leaves within one short deadline, even with a report in flight to an engine that never answers", async (t) => {
  const alpha = soloAgent("alpha", { open: ["a"] });
  const e = await engine([alpha]);
  t.after(e.close);
  // An engine that accepts every request and answers none.
  const asked: string[] = [];
  const silent = createServer((req) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => asked.push(`${req.url} ${body ? JSON.parse(body).phase : ""}`.trim()));
  });
  await new Promise<void>((r) => silent.listen(0, "127.0.0.1", () => r()));
  t.after(() => {
    silent.closeAllConnections();
    silent.close();
  });
  const dataDir = join(root, `silent-${++folders}`);
  mkdirSync(dataDir, { recursive: true });
  writeFileSync(join(dataDir, "agent-key"), e.key);
  writeFileSync(join(dataDir, "server.json"), JSON.stringify({ port: (silent.address() as { port: number }).port, hookKey: "k", pid: process.pid }));
  const relay = new RelayClient({ client: "alpha", sessionEnv: "SYNTHETIC_SESSION" }, { AGENT_CONNECTOR_DATA: dataDir, SYNTHETIC_SESSION: "a" });
  const [, far] = InMemoryTransport.createLinkedPair();
  const { readiness } = await serveRelay(relay, far);
  const began = Date.now();
  const beating = readiness.beat();
  await new Promise((r) => setTimeout(r, 50));
  await readiness.close();
  await beating;
  const took = Date.now() - began;
  assert.ok(took < 2_500, `closing took ${took} ms`);
  // One report was abandoned when the relay closed, and the last one was tried once: nothing was sent again.
  assert.deepEqual(
    asked.filter((a) => a.startsWith("/api/v1/agent/ready")),
    ["/api/v1/agent/ready started", "/api/v1/agent/ready closed"],
  );
  // And no heartbeat is left behind to keep the process alive or report again.
  await readiness.beat();
  assert.ok(Date.now() - began < 3_500);
});

test("revoked permissions: authorization is read when asked, and the handshake earns nothing back", async (t) => {
  const alpha = soloAgent("alpha", { open: ["a", "b"] });
  const e = await engine([alpha]);
  t.after(e.close);
  const a = await client(e, "alpha", "a");
  const b = await client(e, "alpha", "b");
  t.after(() => Promise.all([a.close(), b.close()]));
  assert.ok((await a.call("whoami")).ok);
  assert.ok((await b.call("whoami")).ok);
  // The record alone decides "authorized", even before the engine's own follow-up has run.
  e.access.revoke({ kind: "session", agent: "alpha", sessionId: "a" }, "testing");
  const before = await e.of("alpha", "a");
  assert.equal(before.authorized.state, false);
  assert.match(before.authorized.reason ?? "", /revoked this session's access/);
  e.revoke({ kind: "session", agent: "alpha", sessionId: "a" });
  assert.deepEqual(states(await e.of("alpha", "a")), {
    supported: true,
    connected: "unknown",
    advertised: "unknown",
    sessionVerified: "unknown",
    authorized: false,
    observedWorking: "unknown",
  });
  assert.equal((await e.of("alpha", "b")).observedWorking.state, true, "another session is unaffected");
  // The relay keeps reporting, and its identity is established again. That is identity, not permission.
  await a.beat();
  await a.list();
  const after = await e.of("alpha", "a");
  assert.deepEqual([after.connected.state, after.advertised.state, after.sessionVerified.state, after.authorized.state], [true, true, true, false]);
  const refused = await a.call("whoami");
  assert.ok(!refused.ok && /revoked this session's access/.test(String(refused.result)));
  assert.equal((await e.of("alpha", "a")).observedWorking.state, "unknown");
  // Restoring is the user's act; readiness follows the record and the next real call.
  assert.ok(e.access.restore({ kind: "session", agent: "alpha", sessionId: "a" }));
  assert.equal((await e.of("alpha", "a")).authorized.state, true);
  assert.equal((await e.of("alpha", "a")).observedWorking.state, "unknown");
  // Revoking the whole agent drops its relays' reports and stops every session of it.
  e.revoke({ kind: "integration", integration: "alpha" });
  assert.equal(e.state.readiness.size, 0);
  for (const s of ["a", "b"]) {
    const r = await e.of("alpha", s);
    assert.deepEqual([r.connected.state, r.sessionVerified.state, r.authorized.state, r.observedWorking.state], ["unknown", "unknown", false, "unknown"]);
  }
  await b.beat();
  assert.equal((await e.of("alpha", "b")).authorized.state, false, "a fresh report changes nothing about access");
  assert.ok(!(await b.call("whoami")).ok);
});

test("a session that closes is not authorized, whatever its relay still reports", async (t) => {
  const alpha = soloAgent("alpha", { open: ["a"] });
  const e = await engine([alpha]);
  t.after(e.close);
  const c = await client(e, "alpha", "a");
  t.after(c.close);
  alpha.open.delete("a");
  const r = await e.of("alpha", "a");
  assert.equal(r.authorized.state, false);
  assert.match(r.authorized.reason ?? "", /session closed/);
  assert.equal(r.connected.state, true, "the relay is still there: a separate fact");
  // A session source that can't answer now gives unknown, not yes and not no.
  (alpha.integration.sessions as { eligibility: unknown }).eligibility = () => ({ ok: false, unavailable: true, reason: "The session list couldn't be read." });
  assert.equal((await e.of("alpha", "a")).authorized.state, "unknown");
});

test("evidence goes stale: missed heartbeats, a closed client, an engine restart, a relay restart", async (t) => {
  const alpha = soloAgent("alpha", { open: ["a"] });
  const e = await engine([alpha]);
  t.after(e.close);
  const c = await client(e, "alpha", "a");
  assert.ok((await c.call("whoami")).ok);
  const at = Date.now();
  // Just inside the lifetime the report counts; three missed heartbeats later it is unknown, not "disconnected".
  assert.equal((await e.of("alpha", "a", at + READINESS.ttlMs - 5_000)).connected.state, true);
  const stale = await e.of("alpha", "a", at + READINESS.ttlMs + 1_000);
  assert.deepEqual([stale.connected.state, stale.advertised.state, stale.sessionVerified.by], ["unknown", "unknown", "call"]);
  assert.equal(stale.observedWorking.state, true, "the grant has its own, longer lifetime");
  // A heartbeat renews the report. It does not renew the grant.
  const lifetime = () => e.state.grants.sweep(Date.now() + 10 * 60_000 - 2_000);
  assert.equal(lifetime(), 0, "the grant is not yet idle past its limit");
  const verified = e.state.grants.live()[0].verifiedAt;
  await new Promise((r) => setTimeout(r, 15));
  await c.beat();
  assert.equal(e.state.grants.live()[0].verifiedAt, verified, "a report is not an identity check of the grant");
  // Past the grant's idle limit nothing is left of the call either.
  const idle = await e.of("alpha", "a", Date.now() + 11 * 60_000);
  assert.deepEqual([idle.sessionVerified.state, idle.observedWorking.state], ["unknown", "unknown"]);
  assert.equal(e.state.readiness.sweep(Date.now() + READINESS.ttlMs + 1), 1);
  assert.equal(e.state.readiness.size, 0);
  await c.beat();
  assert.equal((await e.of("alpha", "a")).connected.state, true, "the next heartbeat reports the whole state again");

  // An engine restart forgets reports and grants alike. Nothing is assumed until the relay reports again.
  await e.restart();
  assert.deepEqual(states(await e.of("alpha", "a")), {
    supported: true,
    connected: "unknown",
    advertised: "unknown",
    sessionVerified: "unknown",
    authorized: true,
    observedWorking: "unknown",
  });
  await c.beat();
  const back = await e.of("alpha", "a");
  assert.deepEqual([back.connected.state, back.advertised.state, back.sessionVerified.by, back.observedWorking.state], [true, true, "handshake", "unknown"]);
  assert.equal(e.state.grants.size, 0);

  // The client disconnects: the relay says so and its evidence is gone at once.
  await c.close();
  assert.equal(e.state.readiness.size, 0);
  assert.equal((await e.of("alpha", "a")).connected.state, "unknown");
  // A new relay for the same session is a new relay: it reports from the start.
  const again = await client(e, "alpha", "a", "initialized");
  t.after(again.close);
  assert.notEqual(again.relayId, c.relayId);
  const fresh = await e.of("alpha", "a");
  assert.deepEqual([fresh.connected.state, fresh.advertised.state], [true, false]);
});

test("a tool-list change invalidates what was advertised and tells the client to list again", async (t) => {
  const alpha = soloAgent("alpha", { open: ["a"], tools: ["whoami"] });
  const tools = new AgentTools().register(whoamiTool).register(stub("list_sessions")).register(stub("offer_work", "corroborated"));
  const e = await engine([alpha], { tools });
  t.after(e.close);
  const c = await client(e, "alpha", "a");
  t.after(c.close);
  assert.deepEqual((await e.of("alpha", "a")).advertised.tools, ["whoami"]);
  // The declaration changes: the list the client holds is no longer the current one.
  alpha.tools = ["whoami", "list_sessions", "offer_work"];
  const changed = await e.of("alpha", "a");
  assert.equal(changed.advertised.state, "unknown");
  assert.match(changed.advertised.reason ?? "", /tool list changed/);
  assert.equal(changed.connected.state, true);
  assert.equal(c.listChanges, 0);
  // The relay's next report learns of it and notifies the client, once for that list.
  await c.beat();
  await c.beat();
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(c.listChanges, 1);
  assert.deepEqual((await c.list()).sort(), ["list_sessions", "offer_work", "whoami"]);
  const relisted = await e.of("alpha", "a");
  assert.equal(relisted.advertised.state, true);
  assert.deepEqual(relisted.advertised.tools, ["list_sessions", "offer_work", "whoami"]);
  // Advertised is not authorized: this session's identity is routing, and offer_work needs more.
  assert.deepEqual(relisted.authorized.tools?.sort(), ["list_sessions", "whoami"]);
  const refused = await c.call("offer_work");
  assert.ok(!refused.ok, "the call is decided when it is made, as before");
  // A tool removed from the declaration is no longer advertised or authorized, and the call is refused.
  alpha.tools = ["whoami"];
  assert.equal((await e.of("alpha", "a")).advertised.state, "unknown");
  assert.deepEqual((await e.of("alpha", "a")).authorized.tools, ["whoami"]);
  assert.ok(!(await c.call("list_sessions")).ok);
  // A changed description or schema is a changed list too.
  const digest = (description: string) => catalogDigest([{ name: "x", description, inputSchema: {} }]);
  assert.notEqual(digest("one"), digest("two"));
  assert.equal(
    catalogDigest([
      { name: "b", description: "", inputSchema: {} },
      { name: "a", description: "", inputSchema: {} },
    ]),
    catalogDigest([
      { name: "a", description: "", inputSchema: {} },
      { name: "b", description: "", inputSchema: {} },
    ]),
    "order doesn't matter",
  );
});

test("a report is a claim by a key holder: it can't raise trust, add tools, name a session its resolver wouldn't, or get a grant", async (t) => {
  // "strict" stands for a resolver that corroborates from the client's own runtime: the environment alone names nothing.
  const strict = soloAgent("strict", { open: ["real"], trust: "corroborated" });
  const identity = strict.integration.identity as IdentityResolver;
  identity.resolve = async () => {
    strict.resolved++;
    return { ok: false, reason: "No running client was found for this relay." };
  };
  const loose = soloAgent("loose", { open: ["a", "victim"] });
  const tools = new AgentTools().register(whoamiTool).register(stub("list_sessions")).register(stub("secret_tool", "verified"));
  const e = await engine([strict, loose], { tools });
  t.after(e.close);
  const forged = (integration: string, extra: Record<string, unknown>) =>
    e.post("/api/v1/agent/ready", { integration, relayId: "relay-forged", phase: "listed", ...extra }, { "x-agent-integration": integration });
  const current = catalogDigest(e.deps.catalog(strict.integration));
  // Naming a session in the report doesn't tie the relay to it when the resolver finds no such client.
  const res = await forged("strict", {
    envSessionId: "real",
    tools: ["whoami", "secret_tool", "made_up"],
    catalog: current,
    trust: "verified",
    principal: principal("strict", "real", "verified"),
  });
  assert.equal(res.status, 200);
  assert.deepEqual(Object.keys(res.body).sort(), ["catalog", "heartbeatMs", "ok"], "the answer carries no grant and no identity");
  const real = await e.of("strict", "real");
  assert.deepEqual([real.connected.state, real.advertised.state, real.sessionVerified.state], ["unknown", "unknown", "unknown"]);
  assert.equal(real.unattributedRelays, 1);
  // Where the resolver does accept the environment (routing trust, exactly as a bind would), the claimed tool
  // names still can't widen anything: only names in the engine's own list are shown, and authorization is separate.
  await forged("loose", { envSessionId: "victim", tools: ["whoami", "secret_tool", "made_up"], catalog: catalogDigest(e.deps.catalog(loose.integration)) });
  const victim = await e.of("loose", "victim");
  assert.equal(victim.sessionVerified.trust, "routing");
  assert.deepEqual(victim.advertised.tools, ["whoami"]);
  assert.ok(!victim.authorized.tools?.includes("secret_tool"));
  assert.equal(victim.observedWorking.state, "unknown");
  assert.equal(e.state.grants.size, 0);
  // A list claimed against some other digest is not "advertised".
  await forged("loose", { envSessionId: "a", relayId: "relay-other", tools: ["whoami"], catalog: "0".repeat(64) });
  assert.equal((await e.of("loose", "a")).advertised.state, "unknown");
  // No agent key, the wrong key, an unknown integration, malformed reports: refused.
  assert.equal((await e.post("/api/v1/agent/ready", { integration: "loose", relayId: "r", phase: "started" }, { "x-agent-key": "wrong" })).status, 403);
  assert.equal((await forged("nobody", {})).status, 400);
  assert.equal((await e.post("/api/v1/agent/ready", { integration: "loose", relayId: "r", phase: "ready" })).status, 400);
  assert.equal((await e.post("/api/v1/agent/ready", { integration: "loose", relayId: "../x", phase: "started" })).status, 400);
  assert.equal((await forged("loose", { tools: Array.from({ length: 500 }, (_, i) => `t${i}`) })).status, 400);
  assert.equal(typeof parseReport({ integration: "loose", relayId: "r", phase: "listed", tools: ["bad name"] }), "string");
  // Control characters and length in a client's name are cut down.
  const parsed = parseReport({ integration: "loose", relayId: "r", phase: "initialized", client: { name: `evil\n\u0000${"x".repeat(200)}`, version: 7 } });
  assert.ok(
    typeof parsed === "object" &&
      !("closed" in parsed) &&
      parsed.client?.name.length === 64 &&
      !parsed.client.name.includes("\n") &&
      !parsed.client.name.includes("\u0000") &&
      parsed.client.version === "",
  );
  // A list reported before the relay says it listed is not kept.
  const early = parseReport({ integration: "loose", relayId: "r", phase: "initialized", tools: ["whoami"], catalog: current });
  assert.ok(typeof early === "object" && !("closed" in early) && early.tools === null && early.catalog === null);
  // Every field must be the type it is read as: a list that turns into a relay's name when joined names nothing.
  const standing = await client(e, "loose", "a");
  t.after(standing.close);
  for (const relayId of [[standing.relayId], { toString: standing.relayId }, 7, null]) {
    assert.equal(typeof parseReport({ integration: "loose", relayId, phase: "closed" }), "string");
    assert.equal((await e.post("/api/v1/agent/ready", { integration: "loose", relayId, phase: "closed" })).status, 400);
  }
  assert.equal(typeof parseReport({ integration: ["loose"], relayId: "r", phase: "closed" }), "string");
  assert.equal(typeof parseReport({ integration: "loose", relayId: "r", phase: ["listed"] }), "string");
  assert.equal((await e.of("loose", "a")).connected.state, true, "the relay those reports tried to close still stands");
});

test("reports are bounded: identity lookups, table size, and an engine that takes none", async (t) => {
  const alpha = soloAgent("alpha", { open: ["a"] });
  // Four lookups, then none for a long while.
  const limiter = new BindLimiter({
    global: { perMinute: 0.001, burst: 4 },
    perIntegration: { perMinute: 0.001, burst: 4 },
    perRelay: { perMinute: 0.001, burst: 4 },
  });
  const e = await engine([alpha], { reportLimiter: limiter });
  t.after(e.close);
  // A relay that claims a different session on every report asks for a new lookup each time.
  for (let i = 0; i < 12; i++)
    assert.equal((await e.post("/api/v1/agent/ready", { integration: "alpha", relayId: "relay-flood", phase: "started", envSessionId: `s${i}` })).status, 200);
  assert.equal(alpha.resolved, 4, "lookups stop at the limit; the reports are still taken");
  assert.equal(e.state.readiness.fresh()[0].attribution.kind, "pending");
  // Real binds draw on their own budget: a session can still bind and call.
  const c = await client(e, "alpha", "a", "initialized");
  t.after(c.close);
  assert.ok((await c.call("whoami")).ok);
  assert.equal((await e.of("alpha", "a")).sessionVerified.by, "call");
  // Steady heartbeats from an attributed relay cost no full lookup at all.
  const beta = soloAgent("beta", { open: ["b"] });
  const e2 = await engine([beta]);
  t.after(e2.close);
  const steady = await client(e2, "beta", "b");
  t.after(steady.close);
  const lookups = beta.resolved;
  for (let i = 0; i < 5; i++) await steady.beat();
  assert.equal(beta.resolved, lookups);
  // A resolver that can't tell now leaves the question open; a later report settles it.
  const gamma = soloAgent("gamma", { open: ["g"] });
  gamma.down = true;
  const e3 = await engine([gamma]);
  t.after(e3.close);
  const waiting = await client(e3, "gamma", "g");
  t.after(waiting.close);
  assert.equal((await e3.of("gamma", "g")).sessionVerified.state, "unknown");
  gamma.down = false;
  await waiting.beat();
  assert.equal((await e3.of("gamma", "g")).sessionVerified.by, "handshake");
  // While it can't be rechecked, the evidence isn't renewed: it ages out.
  gamma.down = true;
  await waiting.beat();
  assert.equal((await e3.of("gamma", "g", Date.now() + READINESS.ttlMs - 1_000)).connected.state, true);
  const record = e3.state.readiness.fresh()[0];
  assert.ok(record.attribution.kind === "session");
  const verifiedAt = (record.attribution as { verifiedAt: number }).verifiedAt;
  await new Promise((resolve) => setTimeout(resolve, 5));
  await waiting.beat();
  assert.equal((record.attribution as { verifiedAt: number }).verifiedAt, verifiedAt);

  // The table has a size, and a full one refuses new relays without forgetting the ones it has.
  const table = new Readiness();
  const report = (i: number, integration = "alpha") => ({
    integration,
    relayId: `relay-${i}`,
    phase: "started" as const,
    client: null,
    tools: null,
    catalog: null,
    envSessionId: null,
  });
  for (let i = 0; i < READINESS.maxPerIntegration; i++) assert.ok(table.report(report(i), null, 1000));
  assert.equal(table.report(report(9999), null, 1000), false);
  assert.ok(table.report(report(0), null, 2000), "a known relay still reports");
  assert.ok(table.report(report(1, "beta"), null, 2000), "another agent has its own share");
  assert.ok(table.report(report(9999), null, 1000 + READINESS.ttlMs), "stale reports make room");

  // An engine that takes no reports (an older one): the relay works as before and asks again only rarely.
  const delta = soloAgent("delta", { open: ["d"] });
  const old = await engine([delta], { withoutReadiness: true });
  t.after(old.close);
  const quiet = await client(old, "delta", "d");
  t.after(quiet.close);
  assert.deepEqual(quiet.listed?.sort(), ["list_sessions", "whoami"]);
  assert.ok((await quiet.call("whoami")).ok);
  assert.deepEqual(await quiet.relay.ready("listed"), { nextMs: 10 * 60_000, listChanged: false });
  // An integration the engine keeps no readiness for: the relay stops reporting.
  const lone = new RelayClient({ client: "nobody" }, { AGENT_CONNECTOR_DATA: e.dataDir });
  assert.deepEqual(await lone.ready("started"), { nextMs: null, listChanged: false });
  // No engine at all: a brief, harmless miss.
  const nowhere = new RelayClient({ client: "alpha" }, { AGENT_CONNECTOR_DATA: join(root, "no-engine-here") });
  assert.deepEqual(await nowhere.ready("started"), { nextMs: 30_000, listChanged: false });
});

test("list_sessions shows a session its own readiness, and peers' only to a session that may offer work", async (t) => {
  // Sessions see one another only inside a project the owner registered.
  const dir = mkdtempSync(join(root, "project-"));
  const alpha = soloAgent("alpha", { open: ["lead", "worker", "quiet"], trust: "corroborated", workspace: dir });
  const e = await engine([alpha]);
  t.after(e.close);
  assert.ok(e.projects.register(dir).ok);
  const offers = new Set<string>();
  const seen: string[] = [];
  const tool = listSessionsTool({
    messenger: e.messenger,
    view: new SessionView(e.integrations, e.projects, e.access),
    integrations: e.integrations,
    policy: () => ({ ...DEFAULT_POLICY, enabled: true }),
    readiness: (sessions) => {
      seen.push(...sessions.map((s) => s.sessionId));
      return readinessOf(e.deps, sessions);
    },
    seesPeerReadiness: (call: ToolCall) => offers.has(call.principal.sessionId),
  });
  const worker = await client(e, "alpha", "worker");
  t.after(worker.close);
  const list = async (sessionId: string) =>
    ((await tool.run({ principal: principal("alpha", sessionId, "corroborated", dir) } as ToolCall)) as { sessions: Array<Record<string, any>> }).sessions;
  // An ordinary session: its own readiness in full, nobody else's, and nobody else's is even computed.
  const mine = await list("worker");
  const self = mine.find((s) => s.self);
  assert.equal(self?.tools.connected.state, true);
  assert.deepEqual(self?.tools.advertised.tools, ["list_sessions", "whoami"]);
  assert.deepEqual(
    mine
      .filter((s) => !s.self)
      .map((s) => [s.sessionId, "tools" in s])
      .sort(),
    [
      ["lead", false],
      ["quiet", false],
    ],
  );
  assert.deepEqual(seen, ["worker"]);
  // A session the owner designated to offer work sees each peer's six answers, and no detail.
  offers.add("lead");
  const led = await list("lead");
  const peer = led.find((s) => s.sessionId === "worker");
  assert.deepEqual(peer?.tools, { supported: true, connected: true, advertised: true, sessionVerified: true, authorized: true, observedWorking: "unknown" });
  assert.deepEqual(led.find((s) => s.sessionId === "quiet")?.tools, {
    supported: true,
    connected: "unknown",
    advertised: "unknown",
    sessionVerified: "unknown",
    authorized: true,
    observedWorking: "unknown",
  });
  assert.equal(led.find((s) => s.self)?.tools.connected.state, "unknown", "the Leader's own, in full: no relay reported for it");
  // Whether a session can receive a message is decided as before, readiness or no readiness.
  const plain = listSessionsTool({
    messenger: e.messenger,
    view: new SessionView(e.integrations, e.projects, e.access),
    integrations: e.integrations,
    policy: () => ({ ...DEFAULT_POLICY, enabled: true }),
  });
  const without = ((await plain.run({ principal: principal("alpha", "lead", "corroborated", dir) } as ToolCall)) as { sessions: Array<Record<string, any>> })
    .sessions;
  assert.deepEqual(
    led.map(({ tools: _tools, ...rest }) => rest),
    without,
  );
  // The designation is read at every call: once it is gone, so are the peers' answers.
  offers.delete("lead");
  const later = await list("lead");
  assert.equal(later.length, 3);
  assert.ok(later.filter((s) => !s.self).every((s) => !("tools" in s)));
  // A failure to read readiness never breaks the list.
  const broken = listSessionsTool({
    messenger: e.messenger,
    view: new SessionView(e.integrations, e.projects, e.access),
    integrations: e.integrations,
    policy: () => ({ ...DEFAULT_POLICY, enabled: true }),
    readiness: async () => {
      throw new Error("boom");
    },
    seesPeerReadiness: () => {
      throw new Error("boom");
    },
  });
  const survived = ((await broken.run({ principal: principal("alpha", "lead", "corroborated", dir) } as ToolCall)) as { sessions: Array<Record<string, any>> })
    .sessions;
  assert.equal(survived.length, 3);
  assert.ok(survived.every((s) => !("tools" in s)));
});

test("the owner's view lists every open session with its readiness, through the workbench route only", async (t) => {
  const alpha = soloAgent("alpha", { open: ["a", "b"] });
  const shared = sharedAgent("shared", ["t1"]);
  const e = await engine([alpha, shared]);
  t.after(e.close);
  const a = await client(e, "alpha", "a");
  const s = await client(e, "shared", null, "initialized");
  t.after(() => Promise.all([a.close(), s.close()]));
  const view = await readinessView(e.deps);
  assert.deepEqual(view.sessions.map((x) => x.id).sort(), ["alpha:a", "alpha:b", "shared:t1"]);
  assert.equal(view.sessions.find((x) => x.id === "alpha:a")?.tools.advertised.state, true);
  assert.equal(view.sessions.find((x) => x.id === "alpha:a")?.agentName, "ALPHA");
  assert.equal(view.sessions.find((x) => x.id === "alpha:b")?.tools.connected.state, "unknown");
  assert.deepEqual(
    view.relays.sort((x, y) => x.agent.localeCompare(y.agent)),
    [
      { agent: "alpha", agentName: "ALPHA", connected: 1, unattributed: 0 },
      { agent: "shared", agentName: "SHARED", connected: 1, unattributed: 1 },
    ],
  );
  assert.deepEqual([view.ttlMs, view.heartbeatMs, view.unread], [READINESS.ttlMs, READINESS.heartbeatMs, []]);
  // An agent whose session list can't be read is named as unread: its sessions aren't reported "not ready".
  (alpha.integration.sessions as { list: unknown }).list = () => {
    throw new Error("unreadable");
  };
  const partial = await readinessView(e.deps);
  assert.deepEqual(partial.unread, ["alpha"]);
  assert.deepEqual(
    partial.sessions.map((x) => x.id),
    ["shared:t1"],
  );
  // The workbench route serves it; a build without it says so; it is not on the agent API.
  const answers: Array<{ status: number; body: any }> = [];
  const deps = {
    access: e.access,
    grants: e.state.grants,
    projects: e.projects,
    readBody: async () => ({}),
    json: (_res: ServerResponse, status: number, body: unknown) => void answers.push({ status, body }),
  };
  const res = {} as ServerResponse;
  assert.ok(
    await handleMessagingWorkbench({} as IncomingMessage, res, "/api/v1/messaging/readiness", "GET", { ...deps, readinessView: () => readinessView(e.deps) }),
  );
  assert.equal(answers[0].status, 200);
  assert.deepEqual(answers[0].body.unread, ["alpha"]);
  assert.ok(await handleMessagingWorkbench({} as IncomingMessage, res, "/api/v1/messaging/readiness", "GET", deps));
  assert.equal(answers[1].status, 501);
  const viaAgentKey = await fetch(`http://127.0.0.1:${e.port}/api/v1/messaging/readiness`, { headers: { "x-agent-key": e.key } });
  assert.equal(viaAgentKey.status, 404);
  assert.equal(
    (await fetch(`http://127.0.0.1:${e.port}/api/v1/agent/ready`, { headers: { "x-agent-key": e.key } })).status,
    404,
    "reports are written, never read back",
  );
});

test("each agent's furthest startup is summarised in the Capability Registry, and answers nothing about a session", async (t) => {
  const alpha = soloAgent("alpha", { open: ["a", "b"] });
  const beta = soloAgent("beta", { open: ["x"] });
  const e = await engine([alpha, beta]);
  t.after(e.close);
  const recorded = async () => Object.fromEntries((await readinessView(e.deps)).recorded.map((r) => [r.agent, r.startup]));
  assert.deepEqual(await recorded(), { alpha: { status: "unknown" }, beta: { status: "unknown" } });
  // One client only starts its relay, another lists: the summary is the furthest of them, per agent.
  const spawned = await client(e, "alpha", "b", "spawned");
  assert.equal((await recorded()).alpha.phase, "started");
  const a = await client(e, "alpha", "a");
  t.after(() => Promise.all([spawned.close(), a.close()]));
  assert.equal((await recorded()).alpha.phase, "listed");
  assert.deepEqual((await recorded()).beta, { status: "unknown" });
  for (let i = 0; i < 4; i++) await a.beat();
  const rows = () => e.registry.history({ kind: "harness", subject: "alpha", field: "toolStartup", scope: { harness: "alpha" } });
  assert.deepEqual(
    rows().map((r) => r.value),
    ["started", "initialized", "listed"],
    "steady heartbeats add nothing",
  );
  // What the Registry holds names no session, relay or client.
  assert.ok(![a.relayId, spawned.relayId, "synthetic-client"].some((secret) => JSON.stringify(rows()).includes(secret)));

  // The summary is about the agent. It is evidence for no session: one with no relay of its own stays unknown,
  // and nothing about it is authorized, verified or working because the agent's summary says "listed".
  const withAgentSummary = await e.of("beta", "x");
  e.registry.observe({
    kind: "harness",
    subject: "beta",
    field: "toolStartup",
    scope: { harness: "beta" },
    value: "listed",
    source: { kind: "reader", id: "mcp-readiness/1" },
  });
  assert.equal((await recorded()).beta.phase, "listed");
  assert.deepEqual(states(await e.of("beta", "x")), states(withAgentSummary));
  assert.equal((await e.of("beta", "x")).connected.state, "unknown");
  assert.equal(e.state.grants.size, 0);
  // Revoking the agent changes what is authorized, whatever the Registry still records.
  e.revoke({ kind: "integration", integration: "alpha" });
  assert.equal((await e.of("alpha", "a")).authorized.state, false);
  assert.equal((await recorded()).alpha.phase, "listed");

  // An engine restart forgets every report and grant. The Registry row is still on the ledger, shown for the
  // agent only: every session is unknown until its own relay reports again.
  await e.restart();
  assert.equal((await recorded()).alpha.phase, "listed");
  assert.deepEqual(evidence(await e.of("alpha", "a")), UNKNOWN_EVIDENCE);
  // A Registry that fails never fails a report or the view.
  const broken = e.registry.observe;
  e.registry.observe = () => {
    throw Error("ledger busy");
  };
  const report = await e.post("/api/v1/agent/ready", { integration: "beta", relayId: "relay-new", phase: "initialized", envSessionId: "x" });
  assert.equal(report.status, 200);
  e.registry.observe = broken;
  e.registry.resolve = () => {
    throw Error("ledger busy");
  };
  assert.deepEqual((await readinessView(e.deps)).recorded, []);
});

test("the relay as its own process: a stdio client's startup is reported, and so is its leaving", async (t) => {
  const alpha = soloAgent("alpha", { open: ["a"] });
  const e = await engine([alpha]);
  t.after(e.close);
  const relay = fileURLToPath(new URL("../src/relay/relay.ts", import.meta.url));
  const mcp = new Client({ name: "stdio-client", version: "9.9" }, { capabilities: {} });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [relay, "--client", "alpha", "--session-env", "SYNTHETIC_SESSION"],
    env: { AGENT_CONNECTOR_DATA: e.dataDir, SYNTHETIC_SESSION: "a", ...(process.env.SystemRoot && { SystemRoot: process.env.SystemRoot }) },
  });
  let open = true;
  t.after(() => (open ? mcp.close() : undefined));
  const until = async (what: string, met: () => Promise<boolean> | boolean) => {
    for (let i = 0; i < 200; i++) {
      if (await met()) return;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    assert.fail(`Timed out waiting for ${what}.`);
  };
  await mcp.connect(transport);
  // Connecting is all the client did: the relay reported it without being asked.
  await until("the initialized report", async () => (await e.of("alpha", "a")).connected.state === true);
  assert.equal((await e.of("alpha", "a")).advertised.state, false);
  assert.deepEqual((await mcp.listTools()).tools.map((x) => x.name).sort(), ["list_sessions", "whoami"]);
  await until("the listed report", async () => (await e.of("alpha", "a")).advertised.state === true);
  const ready = await e.of("alpha", "a");
  assert.deepEqual(states(ready), { supported: true, connected: true, advertised: true, sessionVerified: true, authorized: true, observedWorking: "unknown" });
  assert.deepEqual(e.state.readiness.fresh()[0].client, { name: "stdio-client", version: "9.9" });
  assert.equal(e.state.grants.size, 0);
  // A real MCP tool call binds, as ever, and is then observed.
  const result = await mcp.callTool({ name: "whoami", arguments: {} });
  assert.ok(!result.isError);
  await until("the call to be observed", async () => (await e.of("alpha", "a")).observedWorking.state === true);
  // The client goes away: the relay says so before it ends.
  open = false;
  await mcp.close();
  await until("the closed report", () => e.state.readiness.size === 0);
  assert.equal((await e.of("alpha", "a")).connected.state, "unknown");
});

// The two shipped resolvers, unchanged, with their evidence faked: nothing in readiness knows either by name.

test("Codex's own resolver: threads sharing a relay are never attributed by the handshake, only by their own calls", async (t) => {
  const home = mkdtempSync(join(root, "codex-home-"));
  const saved = config.codexHome;
  config.codexHome = home;
  t.after(() => {
    config.codexHome = saved;
  });
  const db = openDb(":memory:");
  t.after(() => db.close());
  const threads = ["00000000-0000-4000-8000-000000000001", "00000000-0000-4000-8000-000000000002", "00000000-0000-4000-8000-000000000003"];
  for (const id of threads) db.prepare("INSERT INTO sessions (key, agent, session_id, cwd) VALUES (?, 'codex', ?, ?)").run(`codex:${id}`, id, home);
  const loaded = new Map<string, boolean | "unknown">(threads.map((id) => [id, true]));
  const codex = codexIntegration(db, { threadOpen: (id) => loaded.get(id) ?? false });
  const tools = new AgentTools().register(whoamiTool).register(stub("list_sessions"));
  const e = await engine([{ integration: codex } as Fixture], { tools });
  t.after(e.close);
  const c = await client(e, "codex", null);
  t.after(c.close);
  assert.equal(e.state.readiness.fresh()[0].attribution.kind, "none", "a report names no thread");
  for (const id of threads) {
    const r = await e.of("codex", id);
    assert.deepEqual(
      [r.supported.state, r.connected.state, r.advertised.state, r.sessionVerified.state, r.observedWorking.state],
      [true, "unknown", "unknown", "unknown", "unknown"],
    );
    assert.equal(r.unattributedRelays, 1);
  }
  const calls = await Promise.all(threads.slice(0, 2).map((threadId) => c.call("whoami", { threadId })));
  assert.ok(calls.every((x) => x.ok));
  for (const id of threads.slice(0, 2)) {
    const r = await e.of("codex", id);
    assert.deepEqual(
      [r.connected.state, r.advertised.state, r.sessionVerified.by, r.sessionVerified.trust, r.observedWorking.state],
      [true, true, "call", "routing", true],
    );
  }
  const third = await e.of("codex", threads[2]);
  assert.deepEqual([third.connected.state, third.sessionVerified.state, third.observedWorking.state], ["unknown", "unknown", "unknown"]);
  assert.equal(third.unattributedRelays, 1, "the shared relay may or may not serve it");
  // A thread that closes loses its grant at its next call, and its evidence with it; the other keeps its own.
  loaded.set(threads[1], false);
  assert.ok(!(await c.call("whoami", { threadId: threads[1] })).ok);
  assert.equal((await e.of("codex", threads[1])).sessionVerified.state, "unknown");
  assert.equal((await e.of("codex", threads[0])).observedWorking.state, true);
  await c.beat();
  assert.equal(e.state.readiness.fresh()[0].attribution.kind, "none");
});

test("Claude Code's own resolver: the handshake is corroborated from the relay's process, and follows /clear", async (t) => {
  let sessions = new Map([
    ["s-one", { pid: 9136, sessionId: "s-one", status: "idle" as const, cwd: "C:\\proj" }],
    ["s-other", { pid: 7000, sessionId: "s-other", status: "idle" as const, cwd: "C:\\proj" }],
  ]);
  let owner: number | null = 40420;
  const claude: AgentIntegration = {
    id: "claude",
    name: "Claude Code",
    tools: ["whoami", "list_sessions"],
    identity: claudeIdentity({
      owner: () => owner,
      table: () => parseProcessTable("40420 2504 node.exe\n2504 9136 bash.exe\n9136 1 claude.exe\n7000 1 claude.exe"),
      sessions: () => sessions,
    }),
    sessions: claudeSessions(() => sessions),
  } as AgentIntegration;
  const e = await engine([{ integration: claude } as Fixture]);
  t.after(e.close);
  // The relay's environment names a stale session: the process tree, not the environment, decides.
  const c = await client(e, "claude", "s-stale");
  t.after(c.close);
  const one = await e.of("claude", "s-one");
  assert.deepEqual(states(one), { supported: true, connected: true, advertised: true, sessionVerified: true, authorized: true, observedWorking: "unknown" });
  assert.deepEqual([one.sessionVerified.by, one.sessionVerified.trust], ["handshake", "corroborated"]);
  // Another running Claude Code session with no relay of its own: nothing is borrowed from its neighbor.
  const other = await e.of("claude", "s-other");
  assert.deepEqual([other.connected.state, other.sessionVerified.state, other.authorized.state, other.unattributedRelays], ["unknown", "unknown", true, 0]);
  assert.equal((await e.of("claude", "s-stale")).authorized.state, false, "the id the environment named isn't a running session");
  // /clear: the same process now runs another session. The next report moves the evidence.
  sessions = new Map([
    ["s-two", { pid: 9136, sessionId: "s-two", status: "idle" as const, cwd: "C:\\proj" }],
    ["s-other", { pid: 7000, sessionId: "s-other", status: "idle" as const, cwd: "C:\\proj" }],
  ]);
  await c.beat();
  assert.equal((await e.of("claude", "s-two")).sessionVerified.by, "handshake");
  assert.equal((await e.of("claude", "s-one")).sessionVerified.state, "unknown");
  // A report from a connection that traces to no Claude Code process is tied to no session.
  owner = null;
  const stray = await e.post("/api/v1/agent/ready", { integration: "claude", relayId: "relay-stray", phase: "initialized", envSessionId: "s-other" });
  assert.equal(stray.status, 200);
  assert.equal((await e.of("claude", "s-other")).sessionVerified.state, "unknown");
  assert.equal(e.state.grants.size, 0);
});

test("who sees peers' readiness is the working state's own answer: a live Leader designation usable at this call's trust", async (t) => {
  const P = "project-one";
  const db = openDb(":memory:");
  t.after(() => db.close());
  const access = new AgentAccess(db);
  const claims = new WorkClaims(db, new WorkingState(db), {
    access,
    projectOf: (workspace) => (workspace === "ws" ? P : workspace === "ws2" ? "project-two" : null),
    sessionNow: async (p) => ({ workspace: p.sessionId === "lead2" ? "ws2" : "ws" }),
    sessionsListed: async () => [],
  });
  const caller = (sessionId: string, trust: TrustLevel, workspace = "ws") =>
    callerOf({ principal: principal("alpha", sessionId, trust, workspace), integration: "alpha", idempotencyKey: "k", args: {} } as ToolCall);
  const sees = (sessionId: string, trust: TrustLevel, workspace = "ws") => claims.couldAct(caller(sessionId, trust, workspace), "offer");
  assert.equal(sees("lead", "corroborated"), false, "nobody is designated yet");
  claims.setSettings(P, { mode: "ask" });
  await claims.designate(P, "alpha:lead", "leader");
  await claims.designate(P, "alpha:rev", "reviewer");
  assert.equal(sees("lead", "corroborated"), true);
  assert.equal(sees("lead", "routing"), false, "offering needs an identity the engine derived itself");
  assert.equal(sees("rev", "corroborated"), false, "a Reviewer can't offer");
  assert.equal(sees("worker", "corroborated"), false);
  assert.equal(sees("lead", "corroborated", "elsewhere"), false, "outside the project the designation is for");
  // The user revokes the Leader's access: the next call no longer shows it anyone else's readiness.
  access.revoke({ kind: "session", agent: "alpha", sessionId: "lead" });
  assert.equal(sees("lead", "corroborated"), false);
  // The owner turns agents off in a project: its Leader's designation is no longer usable, so nothing more is shown.
  claims.setSettings("project-two", { mode: "allow" });
  await claims.designate("project-two", "alpha:lead2", "leader");
  assert.equal(sees("lead2", "corroborated", "ws2"), true);
  claims.setSettings("project-two", { mode: "off" });
  assert.equal(sees("lead2", "corroborated", "ws2"), false);
  assert.equal(claims.couldAct(caller("lead2", "corroborated", "ws2"), "no-such-action"), false);
});

test("asking whether a session may see peers' readiness records nothing: no sighting of the Leader, no change to any row", async (t) => {
  const P = "project-one";
  const db = openDb(":memory:");
  t.after(() => db.close());
  const claims = new WorkClaims(db, new WorkingState(db), {
    access: new AgentAccess(db),
    projectOf: (workspace) => (workspace === "ws" ? P : null),
    sessionNow: async () => ({ workspace: "ws" }),
    sessionsListed: async () => [],
  });
  claims.setSettings(P, { mode: "ask" });
  await claims.designate(P, "alpha:lead", "leader");
  const lead = callerOf({ principal: principal("alpha", "lead", "corroborated", "ws"), integration: "alpha", idempotencyKey: "k", args: {} } as ToolCall);
  const rows = () => JSON.stringify(db.prepare("SELECT * FROM work_designations ORDER BY id").all());
  const before = rows();
  assert.match(before, /"seen_at":null/);
  const changes = () => (db.prepare("SELECT total_changes() AS n").get() as { n: number }).n;
  const written = changes();
  for (let i = 0; i < 3; i++) assert.equal(claims.couldAct(lead, "offer"), true);
  assert.equal(rows(), before, "the designation is as it was: never seen by a task listing");
  assert.equal(changes(), written, "the check wrote nothing at all");
  // A call whose transport is no longer current sees nothing, as its task listing would.
  assert.equal(claims.couldAct({ ...lead, current: () => false }, "offer"), false);
  // The task listing is what records a sighting, and still does.
  claims.view(lead);
  assert.match(rows(), /"seen_trust":"corroborated"/);
});

test("a client that listed while the engine was away is told to list again once it is back", async (t) => {
  const alpha = soloAgent("alpha", { open: ["a"] });
  const e = await engine([alpha]);
  t.after(e.close);
  const c = await client(e, "alpha", "a", "initialized");
  t.after(c.close);
  // The engine goes away, and the client asks for its tools: it is given none, and so far nothing ever told it more.
  await e.stop();
  assert.deepEqual(await c.list(), []);
  assert.equal(c.listChanges, 0);
  // The engine is back. Nothing is assumed about the session until its relay reports.
  await e.restart(true);
  assert.equal((await e.of("alpha", "a")).connected.state, "unknown");
  await c.beat();
  await new Promise((resolve) => setTimeout(resolve, 20));
  const before = await e.of("alpha", "a");
  assert.deepEqual([before.connected.state, before.advertised.state], [true, false], "connected, with no list it could have advertised");
  assert.equal(c.listChanges, 1, "the client is told there is a list now");
  await c.beat();
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(c.listChanges, 1, "once per listing, not once per heartbeat");
  assert.deepEqual((await c.list()).sort(), ["list_sessions", "whoami"]);
  assert.equal((await e.of("alpha", "a")).advertised.state, true);
  await c.beat();
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(c.listChanges, 1);
  // The HTTP relay variant builds its server without lifecycle reports: it never claims list_changed.
  const { relayServer } = await import("../src/relay/relay.ts");
  const [near, far] = InMemoryTransport.createLinkedPair();
  const plain = relayServer(new RelayClient({ client: "alpha" }, { AGENT_CONNECTOR_DATA: e.dataDir }));
  await plain.connect(far);
  const mcp = new Client({ name: "plain", version: "1" }, { capabilities: {} });
  await mcp.connect(near);
  t.after(() => mcp.close());
  assert.deepEqual(mcp.getServerCapabilities()?.tools, {});
  assert.deepEqual(c.mcp.getServerCapabilities()?.tools, { listChanged: true });
});

test("a relay's environment session value is used to identify it and never kept, shown or returned", async (t) => {
  // For some agents the value is private (a launch nonce). "guarded" stands for one whose resolver also declines
  // to name a session outside an active turn: its startup and idle reports stay unattributed, which is fine.
  const NONCE = "launch-nonce-5f3c9a7e21b84d06";
  const guarded = soloAgent("guarded", { open: ["g1"] });
  const seen: Array<string | undefined> = [];
  const identity = guarded.integration.identity as IdentityResolver;
  identity.resolve = async (ctx) => {
    seen.push(ctx.envSessionId);
    return { ok: false, reason: "No turn is active for this launch." };
  };
  const dir = mkdtempSync(join(root, "nonce-project-"));
  const open = soloAgent("open", { open: ["o1"], workspace: dir });
  const e = await engine([guarded, open]);
  t.after(e.close);
  assert.ok(e.projects.register(dir).ok);
  const c = await client(e, "guarded", NONCE);
  t.after(c.close);
  assert.deepEqual(seen, [NONCE], "the resolver is given the value, once");
  // The relay is connected and tied to no session; the guard is not relaxed and nothing is inferred.
  const g1 = await e.of("guarded", "g1");
  assert.deepEqual([g1.connected.state, g1.sessionVerified.state, g1.unattributedRelays], ["unknown", "unknown", 1]);
  assert.equal(e.state.grants.size, 0);
  // Nothing that is kept or shown holds it: the table, each session's answers, the owner's view, list_sessions.
  const answers = await e.post("/api/v1/agent/ready", { integration: "guarded", relayId: c.relayId, phase: "listed", envSessionId: NONCE });
  const tool = listSessionsTool({
    messenger: e.messenger,
    view: new SessionView(e.integrations, e.projects, e.access),
    integrations: e.integrations,
    policy: () => ({ ...DEFAULT_POLICY, enabled: true }),
    readiness: (sessions) => readinessOf(e.deps, sessions),
    seesPeerReadiness: () => true,
  });
  const listed = await tool.run({ principal: principal("open", "o1", "corroborated", dir) } as ToolCall);
  const everything = JSON.stringify([e.state.readiness.fresh(), g1, await readinessView(e.deps), answers.body, listed]);
  assert.ok(!everything.includes(NONCE));
  assert.ok(everything.includes(c.relayId), "the check does read the table");
  // A changed value is still noticed: the relay is asked about again.
  await e.post("/api/v1/agent/ready", { integration: "guarded", relayId: c.relayId, phase: "listed", envSessionId: `${NONCE}-next` });
  assert.deepEqual(seen.slice(1), [`${NONCE}-next`]);
});

test("a resolver that succeeds may copy the environment value into its anchor or its context key: readiness keeps neither", async (t) => {
  const NONCE = "launch-nonce-0d9e1c7b44a2f6e3";
  // "copying" ties the relay to a session, anchors the grant to the raw value (nested, too) and keys by it.
  const copying = soloAgent("copying", { open: ["c1"], trust: "corroborated" });
  copying.current.set(NONCE, "c1");
  const identity = copying.integration.identity as IdentityResolver;
  const resolve = identity.resolve;
  const anchors: unknown[] = [];
  identity.resolve = async (ctx) => {
    const r = await resolve(ctx);
    return r.ok ? { ...r, anchor: { env: ctx.envSessionId, nested: { again: [ctx.envSessionId, 7] }, pid: 42 } } : r;
  };
  const stillMatches = identity.stillMatches;
  identity.stillMatches = async (p, anchor, ctx) => {
    anchors.push(structuredClone(anchor));
    return stillMatches(p, anchor, ctx);
  };
  identity.grantContextKey = (ctx) => `copying:${ctx.envSessionId}`;
  const e = await engine([copying]);
  t.after(e.close);
  const c = await client(e, "copying", NONCE);
  t.after(c.close);
  const c1 = await e.of("copying", "c1");
  assert.deepEqual([c1.connected.state, c1.sessionVerified.state, c1.sessionVerified.by], [true, true, "handshake"]);
  const everything = () =>
    JSON.stringify([e.state.readiness.fresh(), [...(e.state.readiness as unknown as { served: Map<string, unknown> }).served], c1, e.state.grants.live()]);
  assert.ok(!everything().includes(NONCE), "after a successful attribution");
  assert.ok(everything().includes("42"), "what the recheck needs besides is kept");
  // The recheck is given the anchor whole, the value put back from this report's own copy, and it still matches.
  const lookups = copying.resolved;
  anchors.length = 0;
  await c.beat();
  assert.deepEqual(anchors, [{ env: NONCE, nested: { again: [NONCE, 7] }, pid: 42 }]);
  assert.equal(copying.resolved, lookups, "the cheap recheck sufficed: no second full lookup");
  assert.equal((await e.of("copying", "c1")).sessionVerified.by, "handshake");
  assert.ok(!everything().includes(NONCE), "and after the recheck");
  // A call binds a grant whose own context key and anchor hold the value, as grants always have. What readiness
  // reads of that grant, and every answer built from it, still does not.
  assert.ok((await c.call("whoami")).ok);
  assert.equal(e.state.grants.live().length, 1);
  const working = await e.of("copying", "c1");
  assert.equal(working.observedWorking.state, true);
  assert.ok(!JSON.stringify([everything(), working, await readinessView(e.deps)]).includes(NONCE), "and with a live grant");
});

test("Claude Code's own resolver copies the environment value into its anchor: the kept attribution does not hold it", async (t) => {
  const MARKER = "marker-7c1e55f0a9d34b28";
  const sessions = new Map([["s-one", { pid: 9136, sessionId: "s-one", status: "idle" as const, cwd: "C:\\proj" }]]);
  const identity = claudeIdentity({
    owner: () => 40420,
    table: () => parseProcessTable("40420 2504 node.exe\n2504 9136 bash.exe\n9136 1 claude.exe"),
    sessions: () => sessions,
  });
  // The resolver does put it there: this is what readiness must not keep.
  const direct = await identity.resolve({ integration: "claude", envSessionId: MARKER, connection: { clientPort: 1, serverPort: 2, destroyed: false } });
  assert.ok(direct.ok && JSON.stringify(direct.anchor).includes(MARKER));
  const claude = {
    id: "claude",
    name: "Claude Code",
    tools: ["whoami", "list_sessions"],
    identity,
    sessions: claudeSessions(() => sessions),
  } as AgentIntegration;
  const e = await engine([{ integration: claude } as Fixture]);
  t.after(e.close);
  const c = await client(e, "claude", MARKER);
  t.after(c.close);
  const one = await e.of("claude", "s-one");
  assert.deepEqual([one.sessionVerified.state, one.sessionVerified.by, one.sessionVerified.trust], [true, "handshake", "corroborated"]);
  assert.ok(!JSON.stringify(e.state.readiness.fresh()).includes(MARKER));
  assert.ok(JSON.stringify(e.state.readiness.fresh()).includes("9136"), "the process the recheck needs is kept");
  await c.beat();
  assert.equal((await e.of("claude", "s-one")).sessionVerified.by, "handshake");
  assert.ok(!JSON.stringify([e.state.readiness.fresh(), await readinessView(e.deps)]).includes(MARKER));
});
