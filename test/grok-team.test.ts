import assert from "node:assert/strict";
import { test } from "node:test";
import { GROK_TEAM_TOOLS } from "../src/messaging/integrations/grok-acp-relay.ts";
import { peerCall, peerReport } from "../src/messaging/integrations/grok-peer-frames.ts";

function announcement(tool: string) {
  const title = "agent_connector__" + tool;
  return {
    title,
    rawInput: { tool_name: title, tool_input: {} },
    _meta: { "x.ai/tool": { version: 1, namespace: "grok_build", name: "use_tool", kind: "use_tool" } },
  };
}
test("Team tools and role checks require a separate reviewed tool set and an exact owner-approved call", () => {
  for (const tool of [
    "list_tasks",
    "claim_task",
    "report_progress",
    "release_task",
    "review_task",
    "team_overview",
    "propose_plan",
    "assign_task",
    "team_workers",
  ]) {
    const call = announcement(tool);
    const shape = peerCall(call, GROK_TEAM_TOOLS);
    assert.ok(shape);
    assert.equal(peerCall(call), undefined);
    const done = { ...call, status: "completed", rawOutput: { type: "MCP", server_name: "agent_connector", tool_name: tool } };
    assert.equal(peerReport(done, shape, "granted"), false);
    assert.equal(peerReport(done, shape, "denied", GROK_TEAM_TOOLS), false);
    assert.equal(peerReport(done, shape, "granted", GROK_TEAM_TOOLS), true);
    assert.equal(peerReport({ ...done, rawInput: { ...call.rawInput, tool_input: { changed: true } } }, shape, "granted", GROK_TEAM_TOOLS), false);
  }
  for (const tool of ["read_memory", "search_memory", "shell", "write_file", "approve_plan", "grant_access"])
    assert.equal(peerCall(announcement(tool), GROK_TEAM_TOOLS), undefined);
});
