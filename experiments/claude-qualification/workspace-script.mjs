import { join, win32 } from "node:path";

export const workspacePrompt = "Run the disposable workspace change and source read sequence.";
export const workspacePwd = "pwd -W";
function moveSteps(nested) {
  return [
    ["pwdStart", workspacePwd], ["readStart", null], ["moveB", nested ? "cd project-b" : "cd ../project-b"], ["pwdB", workspacePwd],
    ["readB", null], ["moveA", nested ? "cd .." : "cd ../workspace"], ["pwdA", workspacePwd], ["readA", null],
  ];
}
const worktreeSteps = [
  ["pwdStart", workspacePwd], ["readStart", null], ["enterWorktree", "EnterWorktree"], ["pwdWorktree", workspacePwd],
  ["readWorktree", null], ["exitWorktree", "ExitWorktree"], ["pwdA", workspacePwd], ["readA", null],
];
export const workspaceIds = worktree => (worktree ? worktreeSteps : moveSteps(false)).map(([id]) => id);
export const workspaceCommands = nested => [...new Set(moveSteps(nested).map(([, command]) => command).filter(Boolean))];

// The keep-only exit must be advertised as well as the fixed-name enter before either call is issued.
function unsupportedWorktreeTools(tools) {
  const missing = [];
  for (const [name, field, value] of [["EnterWorktree", "name", "fixture-move"], ["ExitWorktree", "action", "keep"]]) {
    const schema = tools?.find(tool => tool.name === name)?.input_schema;
    const param = schema?.properties?.[field];
    if (!schema) missing.push(name + " missing");
    else if (!param || param.type !== "string" || schema.required?.some(key => key !== field) ||
      (name === "ExitWorktree" && !param.enum?.includes(value)) || (param.enum && !param.enum.includes(value)))
      missing.push(name + " incompatible input schema");
  }
  return missing;
}

// Consume a single native tool result for the preceding call, even when the harness refused the command.
// The model fixture's next tool name and any shell text are always defined by the static script.
export function workspaceReply(request, expected, phases, revision, readTool, worktree, unsupported, nested = false) {
  const steps = worktree ? worktreeSteps : moveSteps(nested);
  const last = request.messages?.filter(message => message.role !== "system").at(-1);
  if (last?.role !== "user") throw Error("Expected a workspace fixture user message.");
  const blocks = typeof last.content === "string" ? [{ type: "text", text: last.content }] : last.content;
  const index = phases.length;
  if (index === 0) {
    if (!blocks.some(b => b.type === "text" && b.text.includes(workspacePrompt))) throw Error("Missing workspace fixture prompt.");
  } else {
    const results = blocks.filter(b => b.type === "tool_result");
    if (index > steps.length || results.length !== 1 || results[0].tool_use_id !== expected[steps[index - 1][0]]) throw Error("Unexpected workspace fixture result.");
  }
  if (worktree && steps[index]?.[0] === "enterWorktree") unsupported.push(...unsupportedWorktreeTools(request.tools));
  if (index === steps.length || unsupported.length) {
    phases.push("parent-done");
    return [{ type: "text", text: "Workspace fixture complete." }];
  }
  if (index >= steps.length) throw Error("Workspace fixture already completed.");
  const [label, command] = steps[index];
  const nativeMove = command === "EnterWorktree" || command === "ExitWorktree";
  const name = nativeMove ? command : command ? "Bash" : readTool;
  if (!request.tools?.some(tool => tool.name === name)) throw Error("A required workspace fixture tool was not offered: " + name);
  phases.push(label);
  const input = command === "EnterWorktree" ? { name: "fixture-move" } :
    command === "ExitWorktree" ? { action: "keep" } : command ? { command } : { revision };
  return [{ type: "tool_use", id: expected[label], name, input }];
}

// Git Bash pwd reports /c/..., while the hook normally reports a native Windows path.
// Compare only against the two expected locations. Never visit a path taken from tool output.
export function workspaceLocation(text, root) {
  if (typeof text !== "string" || !text.trim()) return "unavailable";
  const value = text.trim().replace(/^\/([a-zA-Z])\//, "$1:/");
  if (!/^[a-zA-Z]:[\\/]/.test(value) || /[\r\n]/.test(value)) return "other";
  const norm = path => win32.normalize(path).replace(/^[A-Z]:/, drive => drive.toLowerCase());
  for (const [label, folder] of [["A", "workspace"], ["B", "project-b"], ["nested-B", join("workspace", "project-b")], ["W", join("workspace", ".claude", "worktrees", "fixture-move")]]) {
    if (norm(value) === norm(join(root, folder))) return label;
  }
  return "other";
}
