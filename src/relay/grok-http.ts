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
    const server = relayServer(client, () => ({ grokSessionId: id }));
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.once("close", () => {
      void server.close().catch(() => {});
    });
    await server.connect(transport);
    await transport.handleRequest(req, res, payload);
  };
}
