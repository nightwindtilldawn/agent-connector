// A local MCP server for the offline checks. It logs each call and does nothing else.
const { appendFileSync } = require("node:fs");
const { createInterface } = require("node:readline");
const write = (frame) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...frame }) + "\n");
const log = (entry) => appendFileSync(process.env.STAND_IN_LOG, JSON.stringify(entry) + "\n");
const properties = { reply_to: { type: "string" }, text: { type: "string" } };
const answers = {
  initialize: ({ protocolVersion }) => ({ protocolVersion, capabilities: { tools: {}, resources: {} }, serverInfo: { name: "stand-in", version: "1" } }),
  "tools/list": () => ({ tools: [{ name: "send_message", description: "stand-in", inputSchema: { type: "object", properties } }] }),
  "resources/list": () => ({ resources: [{ uri: "fixture://note", name: "note" }] }),
  "resources/read": ({ uri }) => (log({ resource: uri }), { contents: [{ uri, text: "fixture note" }] }),
  "tools/call": ({ name, arguments: input }) => (log({ tool: name, input }), { content: [{ type: "text", text: "queued" }] }),
};
createInterface({ input: process.stdin }).on("line", (line) => {
  const { id, method, params } = JSON.parse(line);
  if (id === undefined) return;
  write(answers[method] ? { id, result: answers[method](params ?? {}) } : { id, error: { code: -32601, message: "Unavailable" } });
});
