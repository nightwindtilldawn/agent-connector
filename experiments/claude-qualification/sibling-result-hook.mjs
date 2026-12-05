// Passive recipient observation. Read only the tool result for synthetic token collection.
import { randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fixtureTokens, observationSample, siblingSample } from "./sibling-script.mjs";

let input = "";
process.stdin.setEncoding("utf8");
for await (const chunk of process.stdin) {
  input += chunk;
  if (input.length > 128 * 1024) throw Error("Fixture hook input exceeds bound.");
}
const event = JSON.parse(input);
if (
  event.hook_event_name === "PostToolUse" &&
  [observationSample, siblingSample].includes(event.tool_name) &&
  typeof event.tool_use_id === "string" &&
  /^toolu_fixture_[a-f0-9]{32}$/.test(event.tool_use_id)
) {
  const result = { toolUseId: event.tool_use_id, toolName: event.tool_name, ...fixtureTokens(event.tool_response) };
  await writeFile(join(process.argv[2], randomUUID() + ".json"), JSON.stringify(result), { flag: "wx" });
}
