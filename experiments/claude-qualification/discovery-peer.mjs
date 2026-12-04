// A disposable MCP server with no tools. Each discovery event makes a fresh loopback connection.
import { get } from "node:http";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";

const [port, ticket] = process.argv.slice(2);
function sample(event) {
  return new Promise((resolve, reject) => {
    const request = get({ hostname: "127.0.0.1", port, path: `/${ticket}/${event}`, agent: false, signal: AbortSignal.timeout(20000) }, (response) => {
      response.resume();
      response.once("end", () => response.statusCode === 204 ? resolve() : reject(new Error("Observation unavailable.")));
      response.once("error", reject);
    });
    request.once("error", reject);
  });
}

const server = new Server({ name: "disposable-observation", version: "1" }, { capabilities: { tools: {} } });
let initialized;
server.oninitialized = () => {
  initialized = sample("initialized");
  // Discovery may end before the client requests its tool list.
  initialized.catch(() => {});
};
server.setRequestHandler(ListToolsRequestSchema, async () => {
  await initialized;
  await sample("tools-list");
  return { tools: [] };
});
await server.connect(new StdioServerTransport());
