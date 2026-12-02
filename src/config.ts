// Where things live. Every path can be overridden by an environment variable,
// which is also how tests point the engine at fixture folders.
import { homedir } from "node:os";
import { join } from "node:path";

const home = homedir();

export const config = {
  port: Number(process.env.AGENT_CONNECTOR_PORT ?? 4321),
  relayPort: Number(process.env.AGENT_CONNECTOR_RELAY_PORT ?? 4322),
  dataDir: process.env.AGENT_CONNECTOR_DATA ?? join(process.env.LOCALAPPDATA ?? home, "agent-connector"),
  claudeHome: process.env.CLAUDE_CONFIG_DIR ?? join(home, ".claude"),
  codexHome: process.env.CODEX_HOME ?? join(home, ".codex"),
  grokHome: process.env.GROK_HOME ?? join(home, ".grok"),
  dshHome: process.env.DSH_HOME ?? join(home, ".dsh"),
  /** How often known files are checked for new lines. */
  pollMs: 2000,
  /** How often folders are searched for new files. */
  discoverMs: 15000,
};
