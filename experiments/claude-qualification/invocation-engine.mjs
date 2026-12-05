import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdir, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";
import { evidenceAtCall } from "./invocation-evidence.mjs";
import { observePeer } from "./observe-peer.mjs";

// All endpoint instances use fixture-only bind and discovery; none route to the real engine.
export async function startObserver(root, sessionId) {
  let harness;
  const endpoint = await startSampleEndpoint(root, async (socket) => {
    if (!harness) throw Error("Fixture harness unavailable.");
    const snapshot = evidenceAtCall(root, harness.configDir, sessionId);
    return { snapshot, peer: await observePeer(socket, [harness]) };
  });
  return { ...endpoint, setHarness(value) { harness = value; } };
}

// The observation callback sees the incoming socket. Only the later grader needs the sample receipt and request metadata.
export async function startSampleEndpoint(root, observe, { withCanaries = false, readPinnedSource } = {}) {
  const name = readPinnedSource ? "memory_get_source" : "sample";
  const properties = readPinnedSource ? { revision: { type: "string", format: "uuid" } } : {};
  const key = randomUUID();
  const marker = randomUUID();
  const running = new Set();
  const overlap = [];
  let peak = 0;
  let failed;
  const sockets = new Map();
  const traffic = [];
  const calls = [];
  const server = createServer(async (req, res) => {
    const reply = (status, value) => res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(value));
    try {
      if (req.headers["x-agent-key"] !== key || req.headers["x-agent-integration"] !== "claude") return reply(403, {});
      const socket = req.socket;
      if (!sockets.has(socket)) sockets.set(socket, sockets.size + 1);
      const connection = sockets.get(socket);
      if (req.method === "GET" && req.url === "/api/v1/agent/tools") {
        traffic.push({ request: "list", connection });
        return reply(200, {
          tools: [
            {
              name,
              description: readPinnedSource ? "Read an enrolled synthetic source revision." : "Return a disposable observation receipt.",
              annotations: { readOnlyHint: true },
              inputSchema: { type: "object", properties, ...(readPinnedSource && { required: ["revision"] }), additionalProperties: false },
            },
          ],
        });
      }
      if (req.method !== "POST") return reply(404, {});
      if (req.url === "/api/v1/agent/bind") {
        req.resume();
        traffic.push({ request: "bind", connection });
        return reply(200, { grant: marker, contextKey: "fixture" });
      }
      if (req.url !== "/api/v1/agent/tools/" + name) return reply(404, {});
      if (req.headers["x-agent-grants"] !== marker) {
        req.resume();
        traffic.push({ request: "needs-bind", connection });
        return reply(401, { error: "bind" });
      }

      let json = "";
      for await (const chunk of req) {
        json += chunk;
        if (json.length > 65536) throw Error("Oversized fixture request.");
      }
      const body = JSON.parse(json);
      const args = body.arguments;
      if (!args || Object.keys(args).length !== (readPinnedSource ? 1 : 0) || (readPinnedSource && typeof args.revision !== "string"))
        throw Error("Unexpected fixture arguments.");
      const call = {
        connection,
        receipt: "fixture-result:" + randomUUID(),
        canary: withCanaries ? "fixture-canary:" + randomUUID() : null,
        relay: body.relayId,
        envSession: body.envSessionId,
        meta: body.meta ?? {},
      };
      const index = calls.length;
      calls.push(call);
      traffic.push({ request: "sample", connection });
      for (const other of running) overlap.push([other, index]);
      running.add(index);
      peak = Math.max(running.size, peak);
      try {
        Object.assign(call, await observe(socket));
        if (readPinnedSource) return reply(200, { result: { receipt: call.receipt, source: readPinnedSource(call, args.revision) } });
        const includeCanary = withCanaries && call.decision === "match";
        reply(200, { result: includeCanary ? call.receipt + " " + call.canary : call.receipt });
      } finally {
        running.delete(index);
      }
    } catch (err) {
      failed ??= err;
      if (!res.headersSent) reply(500, { error: "Fixture observation failed." });
    }
  });
  const dataDir = join(root, "fixture-engine");
  await mkdir(dataDir);
  try {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    await writeFile(join(dataDir, "agent-key"), key, { flag: "wx" });
    await writeFile(join(dataDir, "server.json"), JSON.stringify({ port: server.address().port, pid: process.pid }), { flag: "wx" });
  } catch (err) {
    server.close();
    throw err;
  }
  return {
    dataDir,
    report() {
      if (failed) throw failed;
      return { calls, traffic, peak, overlap };
    },
    async close() {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}
