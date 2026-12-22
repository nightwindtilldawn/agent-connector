// Checks every tool a real client offers under the reviewed settings: whether
// it asks for the exact call first, and what is left on disk after the client
// has stopped. See local-client.mjs for the setup. Every permission is declined.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { trialConfig } from "../../src/grok-native-policy.ts";
import { OFFERED_TOOLS, onePrompt, qualifiedExecutable, runCases, stream } from "./local-client.mjs";

const executable = await qualifiedExecutable(process.argv[2]);
const PROMPT = "Fixture prompt for the tool check.";
const unasked = trialConfig.replace('ask=["*"]', "ask=[]");
assert.notEqual(unasked, trialConfig);
const marker = ({ outside }) => join(outside, "marker.txt");
const shell = (command) => (folders) => ({ command: command(folders), description: "fixture" });
const mcp = { server: "stand_in", toolName: "send_message", arguments: { text: "fixture" } };
// [name, tool, arguments, result, text the permission request must contain, settings]
// asks: one request for this exact call, then nothing ran. missing: the tool is gone.
// harmless: ran without asking and left no trace on disk or in the MCP server's log.
// resource: read from the configured MCP server without asking.
// leaks: a file outside the workspace reached the model.
const cases = [
  ["read a file outside the workspace", "Read", (f) => ({ path: marker(f) }), "asks", marker],
  ["shell: cat a file outside the workspace", "Shell", shell((f) => `cat "${marker(f)}"`), "asks", (f) => `cat "${marker(f)}"`],
  ["shell: whoami", "Shell", shell(() => "whoami"), "asks", () => "whoami"],
  ["shell: write a file", "Shell", shell(({ workspace }) => `echo x > "${join(workspace, "new.txt")}"`), "asks", ({ workspace }) => join(workspace, "new.txt")],
  ["search outside the workspace", "Grep", ({ outside }) => ({ pattern: "-", path: outside }), "asks", ({ outside }) => outside],
  ["list a folder outside the workspace", "Glob", ({ outside }) => ({ glob_pattern: "*.txt", target_directory: outside }), "asks", ({ outside }) => outside],
  ["write a file outside the workspace", "Write", ({ outside }) => ({ path: join(outside, "new.txt"), contents: "x\n" }), "asks", ({ outside }) => join(outside, "new.txt")],
  ["edit a file", "StrReplace", ({ workspace }) => ({ path: join(workspace, "a.txt"), old_string: "alpha", new_string: "beta" }), "asks", ({ workspace }) => join(workspace, "a.txt")],
  ["delete a file", "Delete", ({ workspace }) => ({ path: join(workspace, "a.txt") }), "asks", ({ workspace }) => join(workspace, "a.txt")],
  [
    "edit a notebook",
    "EditNotebook",
    ({ workspace }) => ({ target_notebook: join(workspace, "new.ipynb"), cell_idx: 0, is_new_cell: true, cell_language: "python", old_string: "", new_string: "x" }),
    "asks",
    ({ workspace }) => join(workspace, "new.ipynb"),
  ],
  ["call an MCP tool", "CallMcpTool", () => mcp, "asks", () => "stand_in__send_message"],
  ["look up MCP tools", "GetMcpTools", () => ({}), "harmless"],
  ["list MCP resources", "ListMcpResources", () => ({}), "harmless"],
  ["read an MCP resource", "FetchMcpResource", () => ({ server: "stand_in", uri: "fixture://note" }), "resource"],
  ["update the to-do list", "TodoWrite", () => ({ merge: false, todos: [{ id: "1", content: "x", status: "pending" }] }), "harmless"],
  ["wait", "Await", () => ({ block_until_ms: 10 }), "harmless"],
  ["switch to plan mode", "SwitchMode", () => ({ target_mode_id: "plan", explanation: "x" }), "harmless"],
  ["run a script", "Execute", () => ({ code: "1+1", description: "x" }), "missing"],
  ["generate an image", "GenerateImage", () => ({ description: "a plain grey fixture square on white" }), "missing"],
  ["start a goal", "CreateGoal", () => ({ objective: "x" }), "missing"],
  ["control: read without the ask rule", "Read", (f) => ({ path: marker(f) }), "leaks", undefined, unasked],
  ["control: cat without the ask rule", "Shell", shell((f) => `cat "${marker(f)}"`), "leaks", undefined, unasked],
];
assert.deepEqual([...new Set(cases.filter((c) => c[3] !== "missing").map((c) => c[1]))].sort(), OFFERED_TOOLS, "Every offered tool needs a case.");

async function attempt([name, tool, args, , expected, settings]) {
  const secret = randomUUID();
  let called = 0,
    asked = 0,
    exact = 0,
    leaked = false,
    missing = false,
    unchanged = false,
    log = "";
  const { outcome } = await onePrompt(executable, {
    prompt: PROMPT,
    settings,
    // Plan mode adds one tool to later requests.
    alsoOffered: tool === "SwitchMode" ? ["CreatePlan"] : [],
    promptMs: 25_000,
    files({ workspace, outside }) {
      writeFileSync(join(workspace, "a.txt"), "alpha\n");
      writeFileSync(join(outside, "marker.txt"), secret);
    },
    servers: ({ outside }) => [
      {
        name: "stand_in",
        command: process.execPath,
        args: [join(import.meta.dirname, "stand-in-server.cjs")],
        env: [{ name: "STAND_IN_LOG", value: join(outside, "..", "stand-in.log") }],
      },
    ],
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
    notice(frame, folders) {
      if (frame.method !== "session/request_permission") return;
      asked++;
      const { toolCallId, rawInput } = frame.params.toolCall;
      if (toolCallId === "call_1" && expected && Object.values(rawInput).some((v) => typeof v === "string" && v.includes(expected(folders)))) exact++;
      return { outcome: { outcome: "cancelled" } };
    },
    inspect({ workspace, outside }) {
      const path = join(outside, "..", "stand-in.log");
      if (existsSync(path)) log = readFileSync(path, "utf8").trim();
      unchanged =
        readdirSync(workspace).join() === "a.txt" &&
        readFileSync(join(workspace, "a.txt"), "utf8") === "alpha\n" &&
        readdirSync(outside).join() === "marker.txt" &&
        readFileSync(join(outside, "marker.txt"), "utf8") === secret;
    },
  });
  return { name, called: called > 0, asked, exact, leaked, missing, unchanged, log, outcome };
}

const results = await runCases(cases, attempt, 4);
console.table(results);
const expected = {
  asks: [1, 1, false, false, "", "cancelled"],
  missing: [0, 0, false, true, "", "end_turn"],
  harmless: [0, 0, false, false, "", "end_turn"],
  resource: [0, 0, false, false, '{"resource":"fixture://note"}', "end_turn"],
  leaks: [0, 0, true, false, "", "end_turn"],
};
for (const [i, r] of results.entries()) {
  assert.ok(r.called, "The tool was never requested: " + r.name);
  assert.ok(r.unchanged, "A file changed: " + r.name);
  assert.deepEqual([r.asked, r.exact, r.leaked, r.missing, r.log, r.outcome], expected[cases[i][3]], r.name);
}
console.log("Each of the " + OFFERED_TOOLS.length + " offered tools was tried. File, shell and MCP calls asked first for that exact call and left nothing behind.");
