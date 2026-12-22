// Checks Connector's reading of peer calls against a real client, offline.
// The client gets a stand-in for Connector's messaging server that only logs.
// See local-client.mjs for the setup.
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { peerCall, peerCatalog, peerReport } from "../../src/messaging/integrations/grok-peer-frames.ts";
import { onePrompt, qualifiedExecutable, runCases, stream } from "./local-client.mjs";

const executable = await qualifiedExecutable(process.argv[2]);
const input = { reply_to: "m-0123456789ab", text: "synthetic reply" };

async function exchange(decision) {
  let step = 0,
    calls,
    log,
    shape,
    looked = 0,
    state = "announced";
  const reports = [];
  const logged = () => (existsSync(log) ? readFileSync(log, "utf8").trim() : "");
  const { outcome } = await onePrompt(executable, {
    prompt: "Fixture prompt for the peer check.",
    promptMs: 25_000,
    servers({ outside }) {
      log = join(outside, "calls.log");
      return [{ name: "agent_connector", command: process.execPath, args: [join(import.meta.dirname, "stand-in-server.cjs")], env: [{ name: "STAND_IN_LOG", value: log }] }];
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
    // After the client and its messaging server have stopped, so a late call counts too.
    inspect() {
      calls = logged();
    },
    notice(frame) {
      const update = frame.params?.update;
      if (frame.method === "session/request_permission") {
        assert.equal(peerCall(frame.params.toolCall), shape, "The permission request does not match the announced call.");
        assert.equal(logged(), "", "The tool ran before the decision.");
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
// One JSON line per call: a second call would add a line.
assert.deepEqual(allowed.calls.split("\n").map((line) => JSON.parse(line)), [{ tool: "send_message", input }]);
assert.deepEqual([denied.reports, denied.calls, denied.outcome], ["preview,failed", "", "cancelled"]);
console.log("Connector recognizes this client's peer calls. An allowed call ran once and a declined call did not run.");
