// Same-account, offline text check. The only model peer is a fixed, in-process responder.
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { copyFile, mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { LOCAL_MODEL, prepareLoopbackJob, spawnLoopbackClient } from "./grok-loopback.ts";
import { GROK_BUILD } from "./grok-build.ts";
import { stopManagedGrokChild } from "./grok-process.ts";
import type { AgentAccess } from "./messaging/access.ts";
import type { Db } from "./db.ts";
import type { Requests } from "./requests.ts";
import { fileSha256 } from "./knowledge/qualified-builds.ts";
import type { AgentIntegration, Integrations } from "./messaging/integration.ts";
import { scriptedGrokSession } from "./messaging/integrations/grok-acp.ts";
import type { OwnedSession } from "./session-launcher.ts";
import { checkLimits, DEFAULT_LIMITS, type SessionLimits } from "./session-limits.ts";

export interface LocalOptions {
  workspace: string;
  executable: string;
  limits?: SessionLimits;
  access?: AgentAccess;
  recover?: never;
  dataDir: string;
  requests: Requests;
  db: Db;
  integrations: Integrations;
  changed(): void;
  authorized(): boolean;
}

// No forwarding, arbitrary responses or tools. The generated bearer lasts one
// listener lifetime and is unrelated to any provider account or subscription.
function scriptedPeer(token: string, authorized: () => boolean) {
  const server = createServer({ requestTimeout: 10000, maxHeaderSize: 16384 }, async (req, res) => {
    try {
      if (!authorized()) return res.writeHead(403).end();
      if (req.method === "GET" && req.url === "/v1/models")
        return res
          .writeHead(200, { "content-type": "application/json" })
          .end(JSON.stringify({ object: "list", data: [{ id: LOCAL_MODEL, object: "model", owned_by: "test" }] }));
      if (req.method !== "POST" || req.url !== "/v1/chat/completions" || req.headers.authorization !== "Bearer " + token) return res.writeHead(403).end();
      let body = "";
      for await (const chunk of req) {
        if (body.length + chunk.length > 1024 * 1024) return res.writeHead(413).end();
        body += chunk;
      }
      const request = JSON.parse(body);
      if (request?.model !== LOCAL_MODEL || !authorized()) return res.writeHead(403).end();
      const id = "chatcmpl_" + randomUUID();
      const send = (delta: object, finish: string | null) => {
        const frame = {
          id,
          object: "chat.completion.chunk",
          model: LOCAL_MODEL,
          created: Math.trunc(Date.now() / 1000),
          choices: [{ index: 0, delta, finish_reason: finish }],
        };
        res.write("data: " + JSON.stringify(frame) + "\n\n");
      };
      res.writeHead(200, { "content-type": "text/event-stream" });
      send({ role: "assistant", content: "Offline check. " }, null);
      // Leave the streamed answer interruptible from the Workbench.
      const timer = setTimeout(
        () => {
          if (!authorized() || res.destroyed) return res.destroy();
          send({ content: "Grok Build received a generated marker. This is a scripted reply from this computer." }, null);
          send({}, "stop");
          res.end("data: [DONE]\n\n");
        },
        request.tools?.length ? 4000 : 0,
      );
      res.once("close", () => clearTimeout(timer));
    } catch {
      if (!res.headersSent) res.writeHead(400);
      res.end();
    }
  });
  server.maxConnections = 12;
  return server;
}

export function startLocalGrok(options: LocalOptions): OwnedSession {
  if (options.recover !== undefined) throw Error("Offline sessions always start fresh.");
  const lifetime = new AbortController();
  let child: ReturnType<typeof spawnLoopbackClient> | undefined;
  let scratch: string | undefined;
  let unregister: (() => void) | undefined;
  let integration: AgentIntegration | undefined;
  let stopping: Promise<void> | undefined;
  let stopped = false;
  function authorized() {
    try {
      return !lifetime.signal.aborted && options.authorized() === true;
    } catch {
      return false;
    }
  }
  function requireAccess() {
    if (!authorized()) throw Error("The offline execution profile is no longer approved.");
  }
  const token = randomUUID();
  const peer = scriptedPeer(token, authorized);
  function disconnect() {
    if (!lifetime.signal.aborted) void stop().catch(() => console.error("[local Grok] Cleanup unconfirmed. Retry Close."));
  }
  peer.on("error", disconnect);
  async function start() {
    requireAccess();
    if (process.platform !== "win32" || !isAbsolute(options.executable)) throw Error("Choose the pinned Windows build.");
    if (!options.integrations.checksBilling) throw Error("An offline billing check is required.");
    const limits = checkLimits(options.limits ?? DEFAULT_LIMITS);
    if (typeof limits === "string") throw Error(limits);
    scratch = await mkdtemp(join(await realpath(tmpdir()), "ac-grok-local-"));
    const workspace = join(scratch, "workspace");
    const staged = join(scratch, "grok.exe");
    await mkdir(workspace);
    await mkdir(join(scratch, ".grok"));
    await copyFile(options.executable, staged);
    if ((await fileSha256(staged)) !== GROK_BUILD.sha256) throw Error("The pinned Grok Build executable is unavailable.");
    requireAccess();
    const helper = await prepareLoopbackJob(scratch);
    requireAccess();
    peer.listen(0, "127.0.0.1");
    await once(peer, "listening");
    const address = peer.address();
    if (!address || typeof address === "string" || address.address !== "127.0.0.1") throw Error("The local responder is unavailable.");
    requireAccess();
    child = spawnLoopbackClient(helper, staged, scratch, workspace, address.port, token, limits.modelTurns);
    child.once("error", disconnect);
    const session = await scriptedGrokSession({
      input: child.stdin,
      output: child.stdout,
      workspace,
      db: options.db,
      access: options.access,
      localCheck: authorized,
      expectedModel: LOCAL_MODEL,
      modelTurns: limits.modelTurns,
      turnTimeoutMs: limits.turnMs,
      windowMs: limits.windowMs,
      signal: lifetime.signal,
      changed: options.changed,
      disconnected: disconnect,
    });
    requireAccess();
    // Explicit allowlist. Do not publish peer eligibility, messaging delivery,
    // relay identity, project trust, grants, requests or a recovery bookmark.
    const { id, replies, interrupt, workbench } = session.integration;
    const view = {
      ...workbench,
      desktopOnly: true,
      list: (limit: number, key?: string) =>
        workbench!.list!(limit, key).map((row) => ({
          ...row,
          title: "Grok Build · Scripted offline check",
          client: "Offline marker only",
          cwd: options.workspace,
          workspace: options.workspace,
        })),
    };
    const enrolled: AgentIntegration = {
      id,
      name: "Grok Build (offline)",
      workbench: view,
      replies,
      interrupt,
      billing: {
        provider: "grok-local",
        localOnly: true,
        note: "Local scripted replies only. Subscription Only blocks local replies.",
        verify: () => (authorized() ? { source: "local", remoteFallback: false } : { source: "unknown" }),
      },
    };
    unregister = options.integrations.enroll(enrolled);
    integration = options.integrations.get(id);
    options.changed();
  }
  // Stop waits for setup to settle, including an in-flight copy or compiler.
  // Failed shutdown retains the process and directory for a subsequent retry.
  function stop() {
    lifetime.abort();
    stopping ??= startup
      .catch(() => {})
      .then(async () => {
        if (peer.listening) {
          const closed = once(peer, "close");
          peer.close();
          peer.closeAllConnections();
          await closed;
        }
        if (child) await stopManagedGrokChild(child);
        if (scratch) {
          if ((await realpath(scratch)) !== scratch || dirname(scratch) !== (await realpath(tmpdir()))) throw Error("The temporary folder changed.");
          await rm(scratch, { recursive: true, force: true, maxRetries: 5 });
          scratch = undefined;
        }
        stopped = true;
      })
      .catch((error) => {
        stopping = undefined;
        throw error;
      });
    return stopping;
  }
  function release() {
    if (!stopped) throw Error("Grok shutdown is unconfirmed.");
    if (unregister) {
      unregister();
      unregister = integration = undefined;
      options.changed();
    }
  }
  const startup = start();
  const ready = startup.catch(async (error) => {
    await stop();
    release();
    throw error;
  });
  return {
    ready,
    stop,
    release,
    ended: () => lifetime.signal.aborted,
    key: () => {
      const row = integration?.workbench?.list?.(1)[0];
      return row?.reachable ? row.key : undefined;
    },
  };
}
