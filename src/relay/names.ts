// The names the installers give Agent Connector's MCP server in each client, and so how each client names its
// tools to the model. One place, so an installer and the reply line in framed messages can't drift apart.

/** Claude Code: the plugin (claude-plugin/.claude-plugin/plugin.json) and the server it declares. */
export const CLAUDE_PLUGIN = "agent-connector";
export const CLAUDE_SERVER = "agent-connector";
/** Codex: the [mcp_servers.<name>] block in ~/.codex/config.toml (TOML keys: no hyphen). */
export const CODEX_SERVER = "agent_connector";

/** A tool as Claude Code shows it to the model, served by the plugin's server. */
export const claudeToolName = (tool: string) => `mcp__plugin_${CLAUDE_PLUGIN}_${CLAUDE_SERVER}__${tool}`;
/** A tool as Codex shows it to the model. */
export const codexToolName = (tool: string) => `mcp__${CODEX_SERVER}__${tool}`;
