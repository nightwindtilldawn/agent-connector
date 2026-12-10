import type { IncomingMessage, ServerResponse } from "node:http";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { RelayClient, relayServer } from "./relay.ts";
import { readSecret, keyMatches } from "../secret-file.ts";
import { grokKeyFile, grokSessionId } from "../messaging/integrations/grok.ts";

export function grokHttp(dir: string) {
  const client = new RelayClient({ client: "grok" }, { ...process.env, AGENT_CONNECTOR_DATA: dir });
  return async (req: IncomingMessage, res: ServerResponse, body: () => Promise<Record<string, unknown>>) => {
    const key = readSecret(grokKeyFile(dir));
    const token = req.headers.authorization?.match(/^Bearer ([a-f0-9]{48})$/)?.[1];
    if (req.headers.origin || !key || !keyMatches(token, key)) {
      res.writeHead(403).end();
      return;
    }
    if (req.method !== "POST") {
      res.writeHead(405, { Allow: "POST" }).end();
      return;
    }
    // Stateless MCP: this endpoint never issues or accepts a transport session.
    if (req.headers["mcp-session-id"] !== undefined) {
      res.writeHead(400).end();
      return;
    }
    const id = req.headers["x-mcp-session-id"];
    if (typeof id !== "string" || !grokSessionId.test(id)) {
      res.writeHead(400).end();
      return;
    }
    const payload = await body();
    // A client may have held the body open across rotation or revocation.
    if (readSecret(grokKeyFile(dir)) !== key) {
      res.writeHead(403).end();
      return;
    }
    // Stateless: only the initialization answer carries the instructions.
    const instructions = payload.method === "initialize" ? await client.instructions() : undefined;
    const server = relayServer(client, () => ({ grokSessionId: id }), instructions);
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.once("close", () => {
      void server.close().catch(() => {});
    });
    await server.connect(transport);
    await transport.handleRequest(req, res, payload);
  };
}

if (import.meta.main) {
  if (!process.send) throw new Error("The engine supervises the HTTP relay.");
  process.once("disconnect", () => process.exit(0));
  const { createServer } = await import("node:https");
  const { grokTls } = await import("./grok-tls.ts");
  const { config } = await import("../config.ts");
  if (!Number.isInteger(config.relayPort) || config.relayPort < 1 || config.relayPort > 65535 || config.relayPort === config.port)
    throw Error("Invalid or conflicting Grok relay port");
  const handle = grokHttp(config.dataDir);
  const server = createServer(grokTls(), async (req, res) => {
    if (req.headers.host !== `127.0.0.1:${config.relayPort}`) {
      res.writeHead(403).end();
      return;
    }
    if (req.url !== "/mcp/grok") {
      res.writeHead(404).end();
      return;
    }
    try {
      await handle(req, res, async () => {
        const chunks: Buffer[] = [];
        let size = 0;
        for await (const chunk of req) {
          size += chunk.length;
          if (size > 1024 * 1024) throw new RangeError("Body too large");
          chunks.push(chunk);
        }
        return JSON.parse(Buffer.concat(chunks).toString("utf8"));
      });
    } catch (err) {
      if (!res.headersSent) res.writeHead(err instanceof RangeError ? 413 : err instanceof SyntaxError ? 400 : 500);
      res.end();
    }
  });
  server.listen(config.relayPort, "127.0.0.1", () => process.send?.("ready"));
}
