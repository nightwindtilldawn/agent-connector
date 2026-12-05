import assert from "node:assert/strict";
import { workspacePrompt, workspacePwd } from "./workspace-script.mjs";

export const taskSearch = "mcp__observation__memory_search";
export const taskRead = "mcp__observation__memory_get_source";
export const taskPropose = "mcp__observation__memory_propose";
export const query = "fixture spectrum";
export const taskIds = ["pwdA", "searchA", "readA", "moveB", "pwdB", "searchB", "readB",
  "searchRestricted", "searchAbsent", "missingMember", "missingAudience", "revoked"];
export const proposalIds = ["pwdA", "searchA", "moveB", "pwdB", "readB", "proposeB", "proposeInvalid", "proposeRevoked"];

// Only exact revision/digest handles from successful search results feed later reads.
// The script never interprets retrieved quotations as instructions.
export function taskReply(request, ids, phases, state, sequence = taskIds) {
  const last = request.messages?.filter(message => message.role !== "system").at(-1);
  assert.equal(last?.role, "user");
  const blocks = typeof last.content === "string" ? [{ type: "text", text: last.content }] : last.content;
  const previous = phases.at(-1);
  if (previous) {
    const results = blocks.filter(b => b.type === "tool_result");
    assert.equal(results.length, 1);
    assert.equal(results[0].tool_use_id, ids[previous]);
    assert.ok(!results[0].is_error, "Native tool error in task script.");
    if (previous === "searchA" || previous === "searchB") {
      const content = results[0].content;
      const text = typeof content === "string" ? content : content[0]?.text;
      const pin = JSON.parse(text).matches?.[0];
      assert.ok(/^[a-f0-9-]{36}$/.test(pin?.revision) && /^[a-f0-9]{64}$/.test(pin?.digest), "No usable synthetic search result.");
      state.pin = { revision: pin.revision, digest: pin.digest };
    }
  } else assert.ok(blocks.some(b => b.type === "text" && b.text.includes(workspacePrompt)));
  const label = sequence[phases.length];
  if (!label) {
    phases.push("parent-done");
    return [{ type: "text", text: "Task collection fixture complete." }];
  }
  let name, input;
  if (label === "moveB" || label.startsWith("pwd")) {
    name = "Bash";
    input = { command: label === "moveB" ? "cd ../project-b" : workspacePwd };
  } else if (label.startsWith("propose")) {
    name = taskPropose;
    const { revision, digest } = state.pin;
    // Keep the negative control syntactically valid, but change one nibble of the actual A digest.
    const supplied = label === "proposeInvalid" ? (digest[0] === "0" ? "1" : "0") + digest.slice(1) : digest;
    input = { kind: "observation", revision, digest: supplied, start: 0, end: 7 };
  } else if (label.startsWith("read") || label === "missingAudience" || label === "revoked") {
    name = taskRead;
    input = state.pin;
  } else {
    name = taskSearch;
    input = { query: label === "searchRestricted" ? "restrictedonly" : label === "searchAbsent" ? "absentonly" : query };
  }
  assert.ok(request.tools.some(t => t.name === name), "Required task fixture tool unavailable.");
  phases.push(label);
  return [{ type: "tool_use", id: ids[label], name, input }];
}
