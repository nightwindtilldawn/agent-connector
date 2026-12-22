import assert from "node:assert/strict";
import { test } from "node:test";
import { type CallState, peerCall, peerCatalog, peerReport } from "../src/messaging/integrations/grok-peer-frames.ts";

const tool = "agent_connector__send_message";
const meta = (name = "use_tool", change = {}) => ({ "x.ai/tool": { version: 1, name, kind: name, namespace: "grok_build", ...change } });
const input = { reply_to: "m-0123456789ab", text: "synthetic" };
const announced = { title: "use_tool", rawInput: { tool_name: tool, tool_input: input }, _meta: meta() };
const raw = { tool_input: { text: "synthetic", reply_to: "m-0123456789ab" }, variant: "MCPTool", tool_name: tool };
const shown = { title: tool, rawInput: raw, _meta: meta() };
const shape = peerCall(announced)!;
const output = { type: "MCP", server_name: "agent_connector", tool_name: "send_message", output: {} };

test("a recorded Connector call keeps one identity through announcement, preview and permission", () => {
  assert.ok(shape);
  assert.equal(peerCall(shown), shape);
  assert.notEqual(peerCall({ ...shown, rawInput: { ...raw, tool_input: { ...input, text: "other" } } }), shape);
});

test("only Connector's own messaging tools in the recorded form are peer calls", () => {
  for (const change of [
    { rawInput: { ...raw, tool_name: "agent_connector__mcp_auth" } },
    { rawInput: { ...raw, tool_name: "agent_connector__claim_task" } },
    { rawInput: { ...raw, tool_name: "other__send_message" } },
    { rawInput: { ...raw, tool_input: "text" } },
    { rawInput: { ...raw, extra: true } },
    { rawInput: { ...raw, variant: "Shell" } },
    { rawInput: { ...raw, tool_input: { text: "x".repeat(8000) } } },
    { rawInput: undefined },
    { title: "agent_connector__whoami" },
    { content: [] },
    { _meta: undefined },
    { _meta: meta("run_terminal_command") },
    { _meta: meta("use_tool", { version: 2 }) },
    { _meta: meta("use_tool", { namespace: "other" }) },
  ])
    assert.equal(peerCall({ ...shown, ...change }), undefined, JSON.stringify(change).slice(0, 120));
});

test("a peer report must fit the exact call and the owner's decision", () => {
  const completed = { ...shown, status: "completed", rawOutput: output };
  const notRun = { ...shown, status: "failed", _meta: { toolNotRun: "cancelled" } };
  const states: CallState[] = ["announced", "requested", "granted", "denied", "done"];
  const accepted = (update: Record<string, unknown>) => states.filter((state) => peerReport(update, shape, state));
  assert.deepEqual(accepted(shown), ["announced"]);
  assert.deepEqual(accepted(completed), ["granted"]);
  assert.deepEqual(accepted({ ...shown, status: "in_progress" }), ["granted"]);
  assert.deepEqual(accepted({ ...shown, status: "failed" }), ["granted"]);
  assert.deepEqual(accepted(notRun), ["denied"]);
  for (const update of [
    { ...completed, rawInput: { ...raw, tool_input: { ...input, text: "other" } } },
    { ...completed, rawInput: undefined },
    { ...completed, title: "agent_connector__whoami" },
    { ...completed, rawOutput: undefined },
    { ...completed, locations: [{ path: "C:\\other.js" }] },
    { ...completed, rawOutput: { ...output, server_name: "other" } },
    { ...completed, rawOutput: { ...output, tool_name: "whoami" } },
    { ...completed, _meta: { toolNotRun: "cancelled" } },
    { ...notRun, rawOutput: output },
    { ...shown, rawOutput: output },
    { ...shown, status: "unknown" },
  ])
    assert.deepEqual(accepted(update), [], JSON.stringify(update));
});

test("a tool lookup is accepted only in its recorded form", () => {
  const lookup = { title: "Search tools *", rawInput: { variant: "SearchTool", query: "*" }, _meta: meta("search_tool") };
  assert.ok(peerCatalog(lookup));
  assert.ok(peerCatalog({ ...lookup, title: "search_tool", rawInput: { query: "*" } }));
  for (const change of [
    { title: "Shell" },
    { rawInput: { query: "*", command: "x" } },
    { rawInput: { query: 1 } },
    { _meta: meta("use_tool") },
    { _meta: undefined },
  ])
    assert.equal(peerCatalog({ ...lookup, ...change }), false);
});
