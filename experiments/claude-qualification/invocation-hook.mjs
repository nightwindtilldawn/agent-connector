// Passive fixture hook. Write only correlation fields; emit no permission decision.
import { randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";

let input = "";
process.stdin.setEncoding("utf8");
for await (const chunk of process.stdin) {
  input += chunk;
  if (input.length > 128 * 1024) throw Error("Fixture hook input exceeds bound.");
}
const event = JSON.parse(input);
if (event.hook_event_name === "PreToolUse" && event.tool_name === "mcp__observation__sample") {
  const label = (value) => (typeof value === "string" && /^[\w-]{1,160}$/.test(value) ? value : null);
  const receipt = { session: label(event.session_id), use: label(event.tool_use_id), agent: label(event.agent_id), type: label(event.agent_type) };
  await writeFile(join(process.argv[2], randomUUID() + ".json"), JSON.stringify(receipt), { flag: "wx" });
}
