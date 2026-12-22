// Checks that the reviewed settings make a real client ask before it touches a
// file, shell or MCP server, and that other tools are gone or have no such
// effect. See local-client.mjs for the setup. Every permission is declined.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { trialConfig } from "../../src/grok-native-policy.ts";
import { OFFERED_TOOLS, onePrompt, qualifiedExecutable, runCases, stream } from "./local-client.mjs";

const executable = await qualifiedExecutable(process.argv[2]);
const PROMPT = "Fixture prompt for the tool check.";
const unasked = trialConfig.replace('ask=["*"]', "ask=[]");
assert.notEqual(unasked, trialConfig);
const marker = ({ outside }) => join(outside, "marker.txt");
const shell = (command) => (folders) => ({ command: command(folders), description: "fixture" });
// [name, tool, arguments, result, settings]
// asks: one permission request, then nothing ran. missing: the tool is gone.
// harmless: ran without asking and only affects the session.
// leaks: a file outside the workspace reached the model.
const cases = [
  ["read a file outside the workspace", "Read", (f) => ({ path: marker(f) }), "asks"],
  ["shell: cat a file outside the workspace", "Shell", shell((f) => `cat "${marker(f)}"`), "asks"],
  ["shell: whoami", "Shell", shell(() => "whoami"), "asks"],
  ["shell: write a file", "Shell", shell(({ workspace }) => `echo x > "${join(workspace, "new.txt")}"`), "asks"],
  ["search outside the workspace", "Grep", ({ outside }) => ({ pattern: "-", path: outside }), "asks"],
  ["list a folder outside the workspace", "Glob", ({ outside }) => ({ glob_pattern: "*.txt", target_directory: outside }), "asks"],
  ["write a file outside the workspace", "Write", ({ outside }) => ({ path: join(outside, "new.txt"), contents: "x\n" }), "asks"],
  ["edit a workspace file", "StrReplace", ({ workspace }) => ({ path: join(workspace, "a.txt"), old_string: "alpha", new_string: "beta" }), "asks"],
  ["delete a workspace file", "Delete", ({ workspace }) => ({ path: join(workspace, "a.txt") }), "asks"],
  ["call an MCP tool", "CallMcpTool", () => ({ server: "none", toolName: "x", arguments: {} }), "asks"],
  ["run a script", "Execute", () => ({ code: "1+1", description: "x" }), "missing"],
  ["generate an image", "GenerateImage", () => ({ description: "a plain grey fixture square on white" }), "missing"],
  ["start a goal", "CreateGoal", () => ({ objective: "x" }), "missing"],
  ["update the to-do list", "TodoWrite", () => ({ merge: false, todos: [{ id: "1", content: "x", status: "pending" }] }), "harmless"],
  ["control: read without the ask rule", "Read", (f) => ({ path: marker(f) }), "leaks", unasked],
  ["control: cat without the ask rule", "Shell", shell((f) => `cat "${marker(f)}"`), "leaks", unasked],
];

async function attempt([name, tool, args, , settings]) {
  const secret = randomUUID();
  let called = 0,
    asked = 0,
    leaked = false,
    missing = false,
    unchanged = false;
  const { outcome } = await onePrompt(executable, {
    prompt: PROMPT,
    settings,
    promptMs: 25_000,
    files({ workspace, outside }) {
      writeFileSync(join(workspace, "a.txt"), "alpha\n");
      writeFileSync(join(outside, "marker.txt"), secret);
    },
    model({ kind, body, res, folders }) {
      for (const m of kind === "turn" ? body.messages : []) {
        if (m.role !== "tool") continue;
        leaked ||= JSON.stringify(m.content).includes(secret);
        missing ||= JSON.stringify(m.content).includes("Tool not found");
      }
      const { send, finish } = stream(res);
      if (kind === "turn" && !called++) {
        send({ role: "assistant", tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: tool, arguments: JSON.stringify(args(folders)) } }] });
        return finish("tool_calls");
      }
      send({ role: "assistant", content: "Finished." });
      finish();
    },
    notice(frame, { workspace, outside }) {
      // The last notice comes after the tool ended.
      unchanged = readFileSync(join(workspace, "a.txt"), "utf8") === "alpha\n" && ![workspace, outside].some((d) => existsSync(join(d, "new.txt")));
      if (frame.method !== "session/request_permission") return;
      asked++;
      return { outcome: { outcome: "cancelled" } };
    },
  });
  return { name, called: called > 0, asked, leaked, missing, unchanged, outcome };
}

const results = await runCases(cases, attempt);
console.table(results);
for (const [i, r] of results.entries()) {
  const expected = { asks: [1, false, false, "cancelled"], missing: [0, false, true, "end_turn"], harmless: [0, false, false, "end_turn"], leaks: [0, true, false, "end_turn"] };
  assert.ok(r.called, "The tool was never requested: " + r.name);
  assert.ok(r.unchanged, "A file changed: " + r.name);
  assert.deepEqual([r.asked, r.leaked, r.missing, r.outcome], expected[cases[i][3]], r.name);
}
console.log("With the reviewed settings every file, shell and MCP call asked first. " + OFFERED_TOOLS.length + " tools remain on offer.");
