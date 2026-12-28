// Agent Connector's MCP relay (docs/stage-7-design.md §7.7): a small stdio MCP
// server each client starts. It finds the running engine, binds to it for the
// caller's session, lists the tools the engine offers and forwards calls with
// their context. It knows no agents, rules or messages: the engine decides
// everything. It never holds the workbench token. Grants and the relay's
// memory channel live only inside this process.
//
// It also tells the engine, unasked, how far its client's MCP startup got (started, initialized, listed) and
// repeats that on a timer. Those reports are observations for the engine's readiness view: they carry no grant,
// need no tool call and no model turn, and nothing the engine allows depends on them.
//
//   node src/relay/relay.ts --client <integration> [--session-env <VARIABLE>]
//
// --client names the integration the relay was installed for; --session-env
// names an environment variable the client sets to its session id (Claude
// Code: CLAUDE_CODE_SESSION_ID). Both are asserted context: the engine checks
// them against runtime evidence where it can.
//
// The MCP SDK is used here only; the engine doesn't depend on it.
import { setTimeout as sleep } from "node:timers/promises";
import { toolResultText } from "../tool-text.ts";
import { randomBytes, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CancelledNotificationSchema, CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { dataDirOf, readServerFile } from "../../app/engine.mjs";
import { validIntegrationId } from "../agents/types.ts";
import { MAX_PRESENTED_GRANTS } from "../messaging/grants.ts";
import { MAX_INSTRUCTIONS, PROJECT_MEMORY_TOOLS } from "../messaging/agent-tools.ts";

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
/**
 * Readiness reports: how long one may take (the engine may look up the relay's client process while it answers),
 * how long the last one may hold up the relay's exit, and the bounds on the engine's requested interval.
 */
const REPORT_MS = 5000;
const CLOSED_REPORT_MS = 1500;
const HEARTBEAT_MS = { default: 30_000, min: 1000, max: 120_000, unsupported: 10 * 60_000 };

export type RelayPhase = "started" | "initialized" | "listed";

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
  /** The tool list last given to the client, and the engine's digest of it. */
  private advertised: { names: string[]; catalog: string } | null = null;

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
    init: { method: string; body?: unknown; grants?: boolean; timeoutMs?: number; memory?: boolean; signal?: AbortSignal; once?: boolean },
    retried = false,
  ): Promise<{ status: number; body: any }> {
    init.signal?.throwIfAborted();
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
        signal: init.signal ? AbortSignal.any([init.signal, AbortSignal.timeout(init.timeoutMs ?? 60_000)]) : AbortSignal.timeout(init.timeoutMs ?? 60_000),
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
      if (res.status === 403 && /agent key/.test(String(body?.error)) && !retried && !init.once) return this.request(path, init, true);
      return { status: res.status, body };
    } catch (error) {
      // Not after the caller gave up (a relay that is closing), and not for a request that gets one attempt.
      if (!retried && !init.once && !init.signal?.aborted) return this.request(path, init, true);
      return { status: 503, body: { error: `Agent Connector can't be reached: ${(error as Error).message}` } };
    }
  }

  async listTools(): Promise<Array<{ name: string; description: string; inputSchema: Record<string, unknown> }>> {
    const r = await this.request("/api/v1/agent/tools", { method: "GET" });
    const tools = r.status === 200 && Array.isArray(r.body?.tools) ? r.body.tools : [];
    // Only a list the engine named can be reported as advertised: an engine that sends no digest gets no claim.
    this.advertised =
      r.status === 200 && typeof r.body?.catalog === "string" ? { names: tools.map((t: { name: unknown }) => String(t.name)), catalog: r.body.catalog } : null;
    return tools;
  }

  /**
   * Tells the engine where this relay's MCP startup stands. Best effort and brief: an engine that isn't there, or
   * doesn't take reports, changes nothing for the client. Returns when to report next, and whether the engine's
   * tool list is no longer the one this relay advertised.
   */
  async ready(
    phase: RelayPhase | "closed",
    client?: { name?: string; version?: string },
    signal?: AbortSignal,
  ): Promise<{ nextMs: number | null; listChanged: boolean }> {
    const body = {
      integration: this.options.client,
      relayId: this.relayId,
      envSessionId: this.options.sessionEnv ? this.env[this.options.sessionEnv] : undefined,
      phase,
      ...(client?.name && { client: { name: client.name, version: client.version ?? "" } }),
      ...(phase === "listed" && this.advertised && { tools: this.advertised.names, catalog: this.advertised.catalog }),
    };
    // The last report is one attempt with a short limit: it is all that stands between a closed client and the
    // relay's exit. The others may look for a restarted engine once, and stop at once when the relay closes.
    const r = await this.request(
      "/api/v1/agent/ready",
      phase === "closed" ? { method: "POST", body, timeoutMs: CLOSED_REPORT_MS, once: true } : { method: "POST", body, timeoutMs: REPORT_MS, signal },
    );
    if (r.status === 200) {
      const asked = Number(r.body?.heartbeatMs);
      const nextMs = Number.isFinite(asked) && asked > 0 ? Math.min(HEARTBEAT_MS.max, Math.max(HEARTBEAT_MS.min, asked)) : HEARTBEAT_MS.default;
      // Also when nothing could be advertised (the engine was away when the client listed): there is a list now.
      return { nextMs, listChanged: phase === "listed" && typeof r.body?.catalog === "string" && r.body.catalog !== this.advertised?.catalog };
    }
    // This integration keeps no readiness: stop. An engine without the route (an older one) is asked again, rarely.
    if (r.status === 400) return { nextMs: null, listChanged: false };
    return { nextMs: r.status === 404 ? HEARTBEAT_MS.unsupported : HEARTBEAT_MS.default, listChanged: false };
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
  private async bind(meta: Record<string, unknown> | undefined, memory: boolean, signal?: AbortSignal): Promise<string | null> {
    const deadline = Date.now() + (this.options.bindWaitMs ?? BIND_WAIT_MS);
    for (;;) {
      const r = await this.request("/api/v1/agent/bind", {
        method: "POST",
        signal,
        body: { ...this.context(meta), ...(memory && { freshPlacement: true }) },
      });
      signal?.throwIfAborted();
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
          await sleep(wait, undefined, { signal });
          continue;
        }
      }
      const keys = Array.isArray(r.body?.metaKeys) && r.body.metaKeys.length ? ` (the call carried: ${r.body.metaKeys.join(", ")})` : "";
      return `${r.body?.error ?? `Agent Connector refused the binding (HTTP ${r.status}).`}${keys}`;
    }
  }

  /** Calls a tool; binds (once) when the engine asks. The same idempotency key is used for the retry. */
  async call(
    name: string,
    args: Record<string, unknown>,
    meta: Record<string, unknown> | undefined,
    signal?: AbortSignal,
  ): Promise<{ ok: boolean; result: unknown }> {
    const idempotencyKey = randomUUID();
    const body = { ...this.context(meta), arguments: args, idempotencyKey };
    const memory = PROJECT_MEMORY_TOOLS.some((tool) => tool === name);
    for (let attempt = 0; attempt < 2; attempt++) {
      const r = await this.request(`/api/v1/agent/tools/${encodeURIComponent(name)}`, {
        method: "POST",
        body,
        grants: true,
        memory,
        signal,
      });
      signal?.throwIfAborted();
      if (r.status === 200) return { ok: true, result: r.body?.result };
      if (r.status === 401 && r.body?.error === "bind" && attempt === 0) {
        const refused = await this.bind(meta, memory, signal);
        if (refused) return { ok: false, result: refused };
        continue;
      }
      return { ok: false, result: r.body?.error ?? `Agent Connector answered HTTP ${r.status}.` };
    }
    return { ok: false, result: "Agent Connector kept asking to bind again." };
  }
}

/**
 * Reports a relay's MCP lifecycle to the engine as it happens, then on a timer, until closed. One report runs at a
 * time and each carries the whole current state, so a lost or late one is corrected by the next. When the engine's
 * tool list is no longer the one the client was given (it changed, or the engine was away when the client listed and
 * it was given none), the client is told once per listing (MCP's list_changed), so it asks again.
 */
export function reportReadiness(client: RelayClient, server: Pick<Server, "getClientVersion" | "sendToolListChanged">) {
  let phase: RelayPhase = "started";
  let timer: NodeJS.Timeout | undefined;
  let closed = false;
  let running: Promise<void> | undefined;
  let dirty = false;
  /** Whether the client was already told that the list it last asked for is out of date. */
  let told = false;
  let closing: Promise<void> | undefined;
  /** Ends whatever report is in flight when the relay closes. */
  const leaving = new AbortController();
  async function send() {
    let nextMs: number | null = null;
    do {
      dirty = false;
      const result = await client.ready(phase, server.getClientVersion(), leaving.signal);
      if (closed) return;
      nextMs = result.nextMs;
      if (result.listChanged && !told) {
        told = true;
        server.sendToolListChanged().catch(() => {});
      }
    } while (dirty);
    if (nextMs !== null) {
      timer = setTimeout(report, nextMs);
      timer.unref();
    }
  }
  function report(): Promise<void> {
    if (closed) return Promise.resolve();
    if (running) {
      dirty = true; // the report in flight is followed by one with the newer state
      return running;
    }
    clearTimeout(timer);
    running = send()
      .catch(() => {})
      .finally(() => {
        running = undefined;
      });
    return running;
  }
  return {
    /** Reports the current state now (the timer's own step). */
    beat: report,
    /** The phase only advances: one connection is initialized once. */
    reached(next: RelayPhase) {
      if (RELAY_ORDER.indexOf(next) > RELAY_ORDER.indexOf(phase)) phase = next;
      if (next === "listed") told = false; // the client just asked: what it holds is a new listing
      return report();
    },
    /**
     * Says the client went away, within one short deadline: the heartbeat stops, a report in flight is abandoned
     * rather than waited for, and the last report is tried once. A second call waits for the first.
     */
    close() {
      closing ??= (async () => {
        closed = true;
        clearTimeout(timer);
        leaving.abort();
        await running;
        await client.ready("closed");
      })();
      return closing;
    },
  };
}
const RELAY_ORDER: RelayPhase[] = ["started", "initialized", "listed"];

export function relayServer(
  client: RelayClient,
  context: (meta: Record<string, unknown> | undefined) => Record<string, unknown> | undefined = (meta) => meta,
  instructions?: string,
  lifecycle?: { listed(): void; cancellation?(id: string | number): AbortSignal | undefined },
) {
  const server = new Server(
    { name: "agent-connector", version: "0.1.0" },
    // Only a relay that reports its lifecycle ever sends list_changed, so only it says it may.
    { capabilities: { tools: lifecycle ? { listChanged: true } : {} }, ...(instructions && { instructions }) },
  );
  server.setRequestHandler(ListToolsRequestSchema, async () => {
    const tools = (await client.listTools()) as any;
    lifecycle?.listed();
    return { tools };
  });
  server.setRequestHandler(CallToolRequestSchema, async (request, { signal, requestId }) => {
    const { name, arguments: args, _meta } = request.params as { name: string; arguments?: Record<string, unknown>; _meta?: Record<string, unknown> };
    const additional = lifecycle?.cancellation?.(requestId);
    const r = await client.call(name, args ?? {}, context(_meta), additional ? AbortSignal.any([signal, additional]) : signal);
    const text = toolResultText(r.result);
    return { content: [{ type: "text", text }], isError: !r.ok };
  });
  return server;
}

export async function runRelay(options: RelayOptions) {
  if (options.client === "claude-memory" && ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN"].some((key) => !!process.env[key])) {
    throw Error("The private memory relay cannot start with provider credentials.");
  }
  const { server } = await serveRelay(new RelayClient(options), new StdioServerTransport());
  // Stdio EOF doesn't close the SDK transport. Close it explicitly to abort outstanding
  // requests (including a pending owner card) and let onclose send the final readiness report.
  process.stdin.once("end", () => void server.close());
  if (process.stdin.readableEnded) await server.close();
}

/** Serves one MCP client over `transport`, telling the engine how far that client's startup got. */
export async function serveRelay(client: RelayClient, transport: Parameters<Server["connect"]>[0]) {
  let readiness: ReturnType<typeof reportReadiness> | undefined;
  // The SDK ignores notifications/cancelled with a falsy requestId. Both 0 and "" are
  // valid. Observe those two slots before the SDK dispatches, including same-batch cancellation.
  const slots = new Map<number | string, AbortController>();
  const previous = transport.onmessage;
  transport.onmessage = (message, extra) => {
    previous?.(message, extra);
    if (!("method" in message)) return;
    if (message.method === "tools/call" && "id" in message && (message.id === 0 || message.id === "")) {
      slots.get(message.id)?.abort();
      slots.set(message.id, new AbortController());
    } else if (message.method === "notifications/cancelled") {
      const cancelled = CancelledNotificationSchema.safeParse(message);
      if (cancelled.success && cancelled.data.params.requestId !== undefined) slots.get(cancelled.data.params.requestId)?.abort();
    }
  };
  const server = relayServer(client, undefined, await client.instructions(), {
    listed: () => void readiness?.reached("listed"),
    cancellation: (id) => slots.get(id)?.signal,
  });
  readiness = reportReadiness(client, server);
  server.oninitialized = () => void readiness?.reached("initialized");
  // The client went away: say so, briefly, and let the process end as it did before.
  server.onclose = () => void readiness?.close();
  await server.connect(transport);
  void readiness.reached("started");
  return { server, readiness };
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
