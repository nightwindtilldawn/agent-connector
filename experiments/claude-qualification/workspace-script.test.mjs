import assert from "node:assert/strict";
import { test } from "node:test";
import { workspaceCommands, workspaceIds, workspaceLocation, workspacePrompt, workspacePwd, workspaceReply } from "./workspace-script.mjs";

const read = "mcp__observation__memory_get_source";
const revision = "synthetic-pinned-revision";
function replay(worktree, tools, nested = false) {
  const ids = Object.fromEntries(workspaceIds(worktree).map(label => [label, "id-" + label]));
  const phases = [];
  const calls = [];
  const unsupported = [];
  let content = workspacePrompt;
  while (!phases.includes("parent-done") && calls.length <= 8) {
    const [next] = workspaceReply({ tools, messages: [{ role: "user", content }] }, ids, phases, revision, read, worktree, unsupported, nested);
    if (next.type === "tool_use") {
      calls.push([next.name, next.input]);
      // All error responses must still be consumed in order; no retry with wider permissions or different arguments.
      content = [{ type: "tool_result", tool_use_id: next.id, is_error: true, content: "Synthetic refusal" }];
    }
  }
  assert.equal(phases.at(-1), "parent-done");
  return { calls, unsupported };
}

test("workspace script fixes every native input, including after a refused move", () => {
  const tools = [{ name: "Bash" }, { name: read }];
  const pwd = ["Bash", { command: workspacePwd }];
  const fetch = [read, { revision }];
  assert.deepEqual(replay(false, tools), { calls: [pwd, fetch, ["Bash", { command: "cd ../project-b" }], pwd, fetch,
    ["Bash", { command: "cd ../workspace" }], pwd, fetch], unsupported: [] });
  const enter = { name: "EnterWorktree", input_schema: { properties: { name: { type: "string" } } } };
  const exit = { name: "ExitWorktree", input_schema: { required: ["action"], properties: { action: { type: "string", enum: ["keep", "remove"] } } } };
  assert.deepEqual(replay(true, [...tools, enter, exit]), { calls: [pwd, fetch, ["EnterWorktree", { name: "fixture-move" }], pwd, fetch,
    ["ExitWorktree", { action: "keep" }], pwd, fetch], unsupported: [] });
  assert.deepEqual(replay(true, [...tools, enter]), { calls: [pwd, fetch], unsupported: ["ExitWorktree missing"] });
  const incompatible = { name: "ExitWorktree", input_schema: { properties: { action: { type: "string", enum: ["remove"] } } } };
  assert.deepEqual(replay(true, [...tools, enter, incompatible]), { calls: [pwd, fetch], unsupported: ["ExitWorktree incompatible input schema"] });
});

test("workspace evidence labels only complete absolute paths to the synthetic directories", () => {
  const root = "C:\\TEMP\\fixture";
  assert.equal(workspaceLocation("/c/TEMP/fixture/workspace", root), "A");
  assert.equal(workspaceLocation("C:/TEMP/fixture/project-b", root), "B");
  assert.equal(workspaceLocation("C:\\TEMP\\fixture\\workspace\\.claude\\worktrees\\fixture-move", root), "W");
  for (const output of ["/tmp/fixture/workspace", "C:/another/fixture/workspace", "C:/TEMP/fixture/Workspace", "C:/TEMP/fixture/workspace\nsecond line"])
    assert.equal(workspaceLocation(output, root), "other");
  assert.equal(workspaceLocation(null, root), "unavailable");
});

test("nested workspace trial uses only the child-directory round trip", () => {
  const { calls, unsupported } = replay(false, [{ name: "Bash" }, { name: read }], true);
  assert.deepEqual(unsupported, []);
  assert.deepEqual(calls.filter(([tool]) => tool === "Bash").map(([, args]) => args.command),
    [workspacePwd, "cd project-b", workspacePwd, "cd ..", workspacePwd]);
  assert.deepEqual(workspaceCommands(true), [workspacePwd, "cd project-b", "cd .."]);
  assert.equal(workspaceLocation("C:/fixture/workspace/project-b", "C:/fixture"), "nested-B");
  assert.equal(workspaceLocation("C:/fixture/project-b", "C:/fixture"), "B");
});
