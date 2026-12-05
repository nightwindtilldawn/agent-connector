import assert from "node:assert/strict";

// Match the endpoint-generated response to the native tool_result that consumed it.
// This function never observes MCP metadata, tool arguments or arrival order.
export function nativeUseForReceipt(receipt, stream, sessionId, toolNames = ["mcp__observation__sample"]) {
  const matches = stream.filter((event) => event.kind === "result" && !event.isError && event.receipt === receipt);
  assert.equal(matches.length, 1, "Expected one successful native result containing this response receipt.");
  const result = matches[0];
  const uses = stream.filter((event) => event.kind === "use" && event.id === result.id && toolNames.includes(event.name));
  assert.equal(uses.length, 1, "Expected one matching native tool use.");
  const use = uses[0];
  assert.equal(result.sessionId, sessionId);
  assert.equal(use.sessionId, sessionId);
  assert.equal(result.parentToolUseId, use.parentToolUseId, "Native use and result disagree on parent.");
  return use;
}
