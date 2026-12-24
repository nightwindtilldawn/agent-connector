// Points every agent's own folder at an empty one, so a test that starts the engine's parts in this process reads
// nothing of the agents installed for whoever runs it. The folders are read from the environment when src/config.ts
// loads, so import this first:
//   import "./empty-homes.ts";
// A test that needs content in one of them sets that folder itself, afterwards.
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { after } from "node:test";
import { tempDir } from "./temp-dir.ts";

const homes = tempDir({ after }, "ac-empty-homes-");
for (const [name, folder] of [
  ["CLAUDE_CONFIG_DIR", "claude"],
  ["CODEX_HOME", "codex"],
  ["GROK_HOME", "grok"],
  ["DSH_HOME", "dsh"],
  ["GROK_BOT_DIR", "grok-bot"],
  ["ANTIGRAVITY_HOME", "antigravity"],
]) {
  mkdirSync(join(homes, folder));
  process.env[name] = join(homes, folder);
}
