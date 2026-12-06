import { readFileSync, writeFileSync } from "node:fs";
import http from "node:http";
import { dirname, join } from "node:path";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";

// Scratch descriptor is written by the operator before native launch. Only fixture tools are exposed.
const root = dirname(process.argv[2]);
const { socketPath, token, tools } = JSON.parse(readFileSync(join(root, "working-tools.json"), "utf8"));
writeFileSync(join(root, "relay.pid"), String(process.pid), { flag: "wx" });
const server = new Server({ name: "connector-memory", version: "1.0.0" }, { capabilities: { tools: {} } });
server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools }));
server.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
  const result = await new Promise((resolve, reject) => {
    const req = http.request({ socketPath, method: "POST", path: "/call", headers: { authorization: token } }, res => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", chunk => { body += chunk; });
      res.on("end", () => {
        try { resolve(res.statusCode === 200 ? JSON.parse(body) : null); } catch { resolve(null); }
      });
      res.on("error", reject);
    });
    req.on("error", reject);
    req.end(JSON.stringify({ pid: process.pid, name: params.name, args: params.arguments }));
  }).catch(() => null);
  return { content: [{ type: "text", text: JSON.stringify(result ?? { unavailable: true }) }], isError: result === null };
});
await server.connect(new StdioServerTransport());

