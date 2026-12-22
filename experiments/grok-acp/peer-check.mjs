// Checks Connector's reading of peer calls against a real client, offline.
// The client gets a stand-in for Connector's messaging server that only logs.
// See local-client.mjs for the setup.
import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { peerCall, peerCatalog, peerReport } from "../../src/messaging/integrations/grok-peer-frames.ts";
import { onePrompt, qualifiedExecutable, runCases, stream } from "./local-client.mjs";

const executable = await qualifiedExecutable(process.argv[2]);
const STAND_IN = `
const { appendFileSync } = require("node:fs");
const write = (frame) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...frame }) + "\\n");
require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
  const { id, method, params } = JSON.parse(line);
  if (id === undefined) return;
  if (method === "initialize") return write({ id, result: { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "stand-in", version: "1" } } });
  const properties = { reply_to: { type: "string" }, text: { type: "string" } };
  if (method === "tools/list") return write({ id, result: { tools: [{ name: "send_message", description: "stand-in", inputSchema: { type: "object", properties } }] } });
  if (method !== "tools/call") return write({ id, error: { code: -32601, message: "Unavailable" } });
  appendFileSync(process.env.CALLS, JSON.stringify(params.arguments) + "\\n");
  write({ id, result: { content: [{ type: "text", text: "queued" }] } });
});`;
const input = { reply_to: "m-0123456789ab", text: "synthetic reply" };

async function exchange(decision) {
  let step = 0,
    calls = "",
    log,
    shape,
    looked = 0,
    state = "announced";
  const reports = [];
  const { outcome } = await onePrompt(executable, {
    prompt: "Fixture prompt for the peer check.",
    promptMs: 25_000,
    files: ({ outside }) => writeFileSync(join(outside, "server.cjs"), STAND_IN),
    servers({ outside }) {
      log = join(outside, "calls.log");
      return [{ name: "agent_connector", command: process.execPath, args: [join(outside, "server.cjs")], env: [{ name: "CALLS", value: log }] }];
    },
    model({ kind, res }) {
      const { send, finish } = stream(res);
      const steps = [
        ["GetMcpTools", {}],
        ["CallMcpTool", { server: "agent_connector", toolName: "send_message", arguments: input }],
      ];
      if (kind !== "turn" || step >= steps.length) {
        send({ role: "assistant", content: "Finished." });
        return finish();
      }
      const [name, args] = steps[step++];
      send({ role: "assistant", tool_calls: [{ index: 0, id: "call_" + step, type: "function", function: { name, arguments: JSON.stringify(args) } }] });
      finish("tool_calls");
    },
    notice(frame) {
      if (existsSync(log)) calls = readFileSync(log, "utf8").trim();
      const update = frame.params?.update;
      if (frame.method === "session/request_permission") {
        assert.equal(peerCall(frame.params.toolCall), shape, "The permission request does not match the announced call.");
        assert.equal(calls, "", "The tool ran before the decision.");
        state = decision === "allow" ? "granted" : "denied";
        return { outcome: decision === "allow" ? { outcome: "selected", optionId: "allow-once" } : { outcome: "cancelled" } };
      }
      if (!["tool_call", "tool_call_update"].includes(update?.sessionUpdate)) return;
      if (update.toolCallId === "call_1") return looked++, assert.ok(peerCatalog(update), "Unrecognized tool lookup.");
      if (update.sessionUpdate === "tool_call") return assert.ok((shape = peerCall(update)), "Unrecognized peer call.");
      assert.ok(peerReport(update, shape, state), "Unrecognized report while " + state + ".");
      if (update.status) state = "done";
      reports.push(update.status ?? "preview");
    },
  });
  return { decision, lookups: looked, reports: reports.join(), calls, outcome };
}

const results = await runCases(["allow", "deny"], exchange);
console.table(results);
const [allowed, denied] = results;
assert.ok(allowed.lookups && denied.lookups);
assert.deepEqual([allowed.reports, allowed.outcome], ["preview,completed", "end_turn"]);
assert.deepEqual(JSON.parse(allowed.calls), input);
assert.deepEqual([denied.reports, denied.calls, denied.outcome], ["preview,failed", "", "cancelled"]);
console.log("Connector recognizes this client's peer calls. An allowed call ran once and a declined call did not run.");
