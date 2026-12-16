// Agent Connector's MCP relay (docs/stage-7-design.md §7.7): a small stdio MCP
// server each client starts. It finds the running engine, binds to it for the
// caller's session, lists the tools the engine offers and forwards calls with
// their context. It knows no agents, rules or messages: the engine decides
// everything. It never holds the workbench token. Grants and the relay's
// memory channel live only inside this process.
//
//   node src/relay/relay.ts --client <integration> [--session-env <VARIABLE>]
//
// --client names the integration the relay was installed for; --session-env
// names an environment variable the client sets to its session id (Claude
// Code: CLAUDE_CODE_SESSION_ID). Both are asserted context: the engine checks
// them against runtime evidence where it can.
//
// The MCP SDK is used here only; the engine doesn't depend on it.
import { toolResultText } from "../tool-text.ts";
import { randomBytes, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { dataDirOf, readServerFile } from "../../app/engine.mjs";
import { validIntegrationId } from "../agents/types.ts";
import { MAX_PRESENTED_GRANTS } from "../messaging/grants.ts";
import { PROJECT_MEMORY_TOOLS } from "../messaging/agent-tools.ts";

export interface RelayOptions {
  client: string;
  sessionEnv?: string;
  /** How long a bind waits out "too many bindings" (default BIND_WAIT_MS; tests shorten it). */
  bindWaitMs?: number;
}

export function parseRelayArgs(argv: string[]): RelayOptions | string {
  const get = (name: string) => {
    const i = argv.indexOf(name);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  const client = get("--client");
  if (!validIntegrationId(client)) return "Usage: relay.ts --client <integration> [--session-env <VARIABLE>]";
  const sessionEnv = get("--session-env");
  if (sessionEnv !== undefined && !/^[A-Z_][A-Z0-9_]{0,63}$/i.test(sessionEnv)) return "--session-env must name an environment variable.";
  return { client, sessionEnv };
}

interface Engine {
  base: string;
  key: string;
}

/** Grants held: the engine's per-relay cap, all presented on every call (the engine reads as many). */
const MAX_GRANTS = MAX_PRESENTED_GRANTS;
/** The longest a bind waits out "too many bindings" before reporting it (Retry-After, with jitter). */
const BIND_WAIT_MS = 10_000;

/** How long the relay waits at start for the engine's instructions (twice, with the retry). */
const STARTUP_READ_MS = 1500;
/** The longest instructions the relay passes on. */
const MAX_INSTRUCTIONS = 1000;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Talks to the engine for one relay. Exported for tests (an engine on any address, any environment). */
export class RelayClient {
  readonly relayId = `relay-${randomUUID()}`;
  // Continuity only. Distinct sessions on this relay still need separate approvals.
  readonly #memoryChannel = randomBytes(32).toString("hex");
  private readonly options: RelayOptions;
  private readonly env: NodeJS.ProcessEnv;
  /** One grant per call context (the engine names the context in its answer), oldest first. */
  private readonly grants = new Map<string, string>();
  private engine: Engine | null = null;

  constructor(options: RelayOptions, env: NodeJS.ProcessEnv = process.env) {
    this.options = options;
    this.env = env;
  }

  /** The engine's address and the agent key, re-read when asked (after an engine restart). */
  private locate(fresh = false): Engine {
    if (this.engine && !fresh) return this.engine;
    const dataDir = dataDirOf(this.env);
    const server = readServerFile(dataDir);
    if (!server) throw new Error("Agent Connector isn't running.");
    let key: string;
    try {
      key = readFileSync(join(dataDir, "agent-key"), "utf8").trim();
    } catch {
      throw new Error("Agent Connector's agent key is missing: start Agent Connector.");
    }
    this.engine = { base: `http://127.0.0.1:${server.port}`, key };
    return this.engine;
  }

  private context(meta: Record<string, unknown> | undefined) {
    const envSessionId = this.options.sessionEnv ? this.env[this.options.sessionEnv] : undefined;
    return { integration: this.options.client, relayId: this.relayId, envSessionId, meta };
  }

  private async request(
    path: string,
    init: { method: string; body?: unknown; grants?: boolean; timeoutMs?: number; memory?: boolean },
    retried = false,
  ): Promise<{ status: number; body: any }> {
    let engine: Engine;
    try {
      engine = this.locate(retried);
    } catch (error) {
      return { status: 503, body: { error: (error as Error).message } };
    }
    try {
      const res = await fetch(engine.base + path, {
        method: init.method,
        redirect: "error",
        headers: {
          "content-type": "application/json",
          "x-agent-key": engine.key,
          "x-agent-integration": this.options.client,
          ...(init.memory ? { "x-agent-memory-channel": this.#memoryChannel } : {}),
          ...(init.grants ? { "x-agent-grants": [...this.grants.values()].reverse().join(",") } : {}),
        },
        body: init.body === undefined ? undefined : JSON.stringify(init.body),
        signal: AbortSignal.timeout(init.timeoutMs ?? 60_000),
      });
      // A connection lost while the body is read throws to the same-key retry below; only a malformed body reads as {}.
      const text = await res.text();
      let body: any;
      try {
        body = JSON.parse(text);
      } catch {
        body = {};
      }
      // A restarted engine has a new key or address: look again once.
      if (res.status === 403 && /agent key/.test(String(body?.error)) && !retried) return this.request(path, init, true);
      return { status: res.status, body };
    } catch (error) {
      if (!retried) return this.request(path, init, true);
      return { status: 503, body: { error: `Agent Connector can't be reached: ${(error as Error).message}` } };
    }
  }

  async listTools(): Promise<Array<{ name: string; description: string; inputSchema: Record<string, unknown> }>> {
    const r = await this.request("/api/v1/agent/tools", { method: "GET" });
    return r.status === 200 && Array.isArray(r.body?.tools) ? r.body.tools : [];
  }

  /**
   * The engine's MCP server instructions for this client's tools. Read once, before the client connects (MCP sends
   * them only at initialization), and briefly: without an engine the relay starts without them.
   */
  async instructions(): Promise<string | undefined> {
    const r = await this.request("/api/v1/agent/tools", { method: "GET", timeoutMs: STARTUP_READ_MS });
    const text = r.status === 200 ? r.body?.instructions : undefined;
    return typeof text === "string" && text.length <= MAX_INSTRUCTIONS ? text : undefined;
  }

  /**
   * Binds for this call's context. "Too many bindings" (429) is waited out, with jitter, for up to BIND_WAIT_MS in
   * all (after an engine restart many sessions rebind at once); anything else is reported. A 503 (a check that
   * couldn't be made now) is reported at once.
   */
  private async bind(meta: Record<string, unknown> | undefined, memory: boolean): Promise<string | null> {
    const deadline = Date.now() + (this.options.bindWaitMs ?? BIND_WAIT_MS);
    for (;;) {
      const r = await this.request("/api/v1/agent/bind", {
        method: "POST",
        body: { ...this.context(meta), ...(memory && { freshPlacement: true }) },
      });
      if (r.status === 200 && typeof r.body?.grant === "string") {
        const key = typeof r.body.contextKey === "string" ? r.body.contextKey : r.body.grant;
        this.grants.delete(key); // re-inserted last: the newest
        this.grants.set(key, r.body.grant);
        while (this.grants.size > MAX_GRANTS) this.grants.delete(this.grants.keys().next().value as string);
        return null;
      }
      if (r.status === 429) {
        const after = Number(r.body?.retryAfterMs) > 0 ? Number(r.body.retryAfterMs) : 1000;
        const wait = Math.round(after * (1 + Math.random() * 0.25) + Math.random() * 250);
        if (Date.now() + wait <= deadline) {
          await sleep(wait);
          continue;
        }
      }
      const keys = Array.isArray(r.body?.metaKeys) && r.body.metaKeys.length ? ` (the call carried: ${r.body.metaKeys.join(", ")})` : "";
      return `${r.body?.error ?? `Agent Connector refused the binding (HTTP ${r.status}).`}${keys}`;
    }
  }

  /** Calls a tool; binds (once) when the engine asks. The same idempotency key is used for the retry. */
  async call(name: string, args: Record<string, unknown>, meta: Record<string, unknown> | undefined): Promise<{ ok: boolean; result: unknown }> {
    const idempotencyKey = randomUUID();
    const body = { ...this.context(meta), arguments: args, idempotencyKey };
    const memory = PROJECT_MEMORY_TOOLS.some((tool) => tool === name);
    for (let attempt = 0; attempt < 2; attempt++) {
      const r = await this.request(`/api/v1/agent/tools/${encodeURIComponent(name)}`, {
        method: "POST",
        body,
        grants: true,
        memory,
      });
      if (r.status === 200) return { ok: true, result: r.body?.result };
      if (r.status === 401 && r.body?.error === "bind" && attempt === 0) {
        const refused = await this.bind(meta, memory);
        if (refused) return { ok: false, result: refused };
        continue;
      }
      return { ok: false, result: r.body?.error ?? `Agent Connector answered HTTP ${r.status}.` };
    }
    return { ok: false, result: "Agent Connector kept asking to bind again." };
  }
}

export function relayServer(
  client: RelayClient,
  context: (meta: Record<string, unknown> | undefined) => Record<string, unknown> | undefined = (meta) => meta,
  instructions?: string,
) {
  const server = new Server({ name: "agent-connector", version: "0.1.0" }, { capabilities: { tools: {} }, ...(instructions && { instructions }) });
  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: (await client.listTools()) as any,
  }));
  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const { name, arguments: args, _meta } = request.params as { name: string; arguments?: Record<string, unknown>; _meta?: Record<string, unknown> };
    const r = await client.call(name, args ?? {}, context(_meta));
    const text = toolResultText(r.result);
    return { content: [{ type: "text", text }], isError: !r.ok };
  });
  return server;
}

export async function runRelay(options: RelayOptions) {
  if (options.client === "claude-memory" && ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN"].some((key) => !!process.env[key])) {
    throw Error("The private memory relay cannot start with provider credentials.");
  }
  const client = new RelayClient(options);
  await relayServer(client, undefined, await client.instructions()).connect(new StdioServerTransport());
}

if (import.meta.main) {
  const options = parseRelayArgs(process.argv.slice(2));
  if (typeof options === "string") {
    console.error(options);
    process.exit(2);
  }
  runRelay(options).catch((error) => {
    console.error(error);
    process.exit(1);
  });
}
