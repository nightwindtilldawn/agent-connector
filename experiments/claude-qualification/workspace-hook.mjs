// Passive fixture diagnostic. Never returns a permission decision or a project path.
import { writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { workspaceLocation } from "./workspace-script.mjs";

let body = "";
process.stdin.setEncoding("utf8");
for await (const chunk of process.stdin) {
  body += chunk;
  if (body.length > 128 * 1024) throw Error("Oversized fixture hook input.");
}
const event = JSON.parse(body);
if (event.hook_event_name === "PreToolUse" && event.tool_name === "mcp__observation__memory_get_source" &&
    /^toolu_fixture_[a-f0-9]{32}$/.test(event.tool_use_id) && /^[a-f0-9-]{36}$/.test(event.session_id)) {
  const dir = process.argv[2];
  const row = { toolUseId: event.tool_use_id, sessionId: event.session_id, location: workspaceLocation(event.cwd, dirname(dir)),
    agentIdPresent: typeof event.agent_id === "string" && event.agent_id.length > 0 };
  await writeFile(join(dir, row.toolUseId + ".json"), JSON.stringify(row), { flag: "wx" });
}
