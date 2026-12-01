// Agent Connector's MCP relay (docs/stage-7-design.md §7.7): a small stdio MCP
// server each client starts. It finds the running engine, binds to it for the
// caller's session, lists the tools the engine offers and forwards calls with
// their context. It knows no agents, rules or messages: the engine decides
// everything. It never holds the workbench token, only the agent key (to bind)
// and its grants (in memory).
//
//   node src/relay/relay.ts --client <integration> [--session-env <VARIABLE>]
//
// --client names the integration the relay was installed for; --session-env
// names an environment variable the client sets to its session id (Claude
// Code: CLAUDE_CODE_SESSION_ID). Both are asserted context: the engine checks
// them against runtime evidence where it can.
//
// The MCP SDK is used here only; the engine doesn't depend on it.
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { dataDirOf, readServerFile } from "../../app/engine.mjs";

export interface RelayOptions {
  client: string;
  sessionEnv?: string;
}

export function parseRelayArgs(argv: string[]): RelayOptions | string {
  const get = (name: string) => {
    const i = argv.indexOf(name);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  const client = get("--client");
  if (!client || !/^[\w-]{1,40}$/.test(client)) return "Usage: relay.ts --client <integration> [--session-env <VARIABLE>]";
  const sessionEnv = get("--session-env");
  if (sessionEnv !== undefined && !/^[A-Z_][A-Z0-9_]{0,63}$/i.test(sessionEnv)) return "--session-env must name an environment variable.";
  return { client, sessionEnv };
}

interface Engine {
  base: string;
  key: string;
}

const MAX_GRANTS = 32;

/** Talks to the engine for one relay. Exported for tests (an engine on any address, any environment). */
export class RelayClient {
  readonly relayId = `relay-${randomUUID()}`;
  private readonly options: RelayOptions;
  private readonly env: NodeJS.ProcessEnv;
  private readonly grants: string[] = [];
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

  private async request(path: string, init: { method: string; body?: unknown; grants?: boolean }, retried = false): Promise<{ status: number; body: any }> {
    let engine: Engine;
    try {
      engine = this.locate(retried);
    } catch (error) {
      return { status: 503, body: { error: (error as Error).message } };
    }
    try {
      const res = await fetch(engine.base + path, {
        method: init.method,
        headers: {
          "content-type": "application/json",
          "x-agent-key": engine.key,
          ...(init.grants ? { "x-agent-grants": this.grants.join(",") } : {}),
        },
        body: init.body === undefined ? undefined : JSON.stringify(init.body),
        signal: AbortSignal.timeout(60_000),
      });
      const body = await res.json().catch(() => ({}));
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

  private async bind(meta: Record<string, unknown> | undefined): Promise<string | null> {
    const r = await this.request("/api/v1/agent/bind", { method: "POST", body: this.context(meta) });
    if (r.status !== 200 || typeof r.body?.grant !== "string") {
      const keys = Array.isArray(r.body?.metaKeys) && r.body.metaKeys.length ? ` (the call carried: ${r.body.metaKeys.join(", ")})` : "";
      return `${r.body?.error ?? `Agent Connector refused the binding (HTTP ${r.status}).`}${keys}`;
    }
    this.grants.push(r.body.grant);
    while (this.grants.length > MAX_GRANTS) this.grants.shift();
    return null;
  }

  /** Calls a tool; binds (once) when the engine asks. The same idempotency key is used for the retry. */
  async call(name: string, args: Record<string, unknown>, meta: Record<string, unknown> | undefined): Promise<{ ok: boolean; result: unknown }> {
    const idempotencyKey = randomUUID();
    const body = { ...this.context(meta), arguments: args, idempotencyKey };
    for (let attempt = 0; attempt < 2; attempt++) {
      const r = await this.request(`/api/v1/agent/tools/${encodeURIComponent(name)}`, { method: "POST", body, grants: true });
      if (r.status === 200) return { ok: true, result: r.body?.result };
      if (r.status === 401 && r.body?.error === "bind" && attempt === 0) {
        const refused = await this.bind(meta);
        if (refused) return { ok: false, result: refused };
        continue;
      }
      return { ok: false, result: r.body?.error ?? `Agent Connector answered HTTP ${r.status}.` };
    }
    return { ok: false, result: "Agent Connector kept asking to bind again." };
  }
}

export async function runRelay(options: RelayOptions) {
  const client = new RelayClient(options);
  const server = new Server({ name: "agent-connector", version: "0.1.0" }, { capabilities: { tools: {} } });
  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: (await client.listTools()) as any }));
  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const { name, arguments: args, _meta } = request.params as { name: string; arguments?: Record<string, unknown>; _meta?: Record<string, unknown> };
    const r = await client.call(name, args ?? {}, _meta);
    const text = typeof r.result === "string" ? r.result : JSON.stringify(r.result, null, 2);
    return { content: [{ type: "text", text }], isError: !r.ok };
  });
  await server.connect(new StdioServerTransport());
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
