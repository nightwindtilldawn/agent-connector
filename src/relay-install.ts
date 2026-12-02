// Installs Agent Connector's MCP relay (src/relay/relay.ts) into the clients
// that take part in agent messaging, or takes it out (docs/stage-7-design.md
// §7.7, milestone 1).
//
//   npm run relay:install | relay:remove | relay:status
//
// Claude Code: a generated claude-plugin/.mcp.json (the plugin is read from
// the project folder, so sessions pick it up with /reload-plugins or when they
// start; the file holds this machine's paths and isn't committed).
// Codex: a marked [mcp_servers.agent_connector] block in ~/.codex/config.toml,
// with a backup of the file the first time; removal takes out exactly that block.
import { CLAUDE_SERVER, CODEX_SERVER } from "./relay/names.ts";
import { copyFileSync, existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { config } from "./config.ts";
import { PLUGIN_DIR } from "./plugin-install.ts";

export const RELAY = resolve(import.meta.dirname, "relay", "relay.ts");
const BEGIN = "# >>> agent-connector relay (added by Agent Connector; npm run relay:remove takes it out)";
const END = "# <<< agent-connector relay";

/** Claude Code's MCP config for the plugin. */
export function claudeMcpConfig(node = process.execPath, relay = RELAY) {
  return { mcpServers: { [CLAUDE_SERVER]: { command: node, args: [relay, "--client", "claude", "--session-env", "CLAUDE_CODE_SESSION_ID"] } } };
}

/** A TOML literal string (single quotes: backslashes stay as they are); refuses what can't be one. */
function tomlLiteral(value: string): string {
  if (value.includes("'") || /[\r\n]/.test(value)) throw new Error(`Can't write ${value} as a TOML literal string.`);
  return `'${value}'`;
}

/** The Codex config block. */
export function codexBlock(node = process.execPath, relay = RELAY): string {
  return [
    BEGIN,
    `[mcp_servers.${CODEX_SERVER}]`,
    `command = ${tomlLiteral(node)}`,
    `args = [${[relay, "--client", "codex"].map(tomlLiteral).join(", ")}]`,
    END,
  ].join("\n");
}

/** `text` without the marked block (and the blank line before it), and whether one was there. */
export function withoutBlock(text: string): { text: string; had: boolean } {
  const start = text.indexOf(BEGIN);
  if (start < 0) return { text, had: false };
  const end = text.indexOf(END, start);
  if (end < 0) throw new Error("The Agent Connector block in Codex's config has no end marker; edit it by hand.");
  const before = text.slice(0, start).replace(/\n+$/, "\n");
  const after = text.slice(end + END.length).replace(/^\n+/, "");
  return { text: before + after, had: true };
}

const claudeFile = () => join(PLUGIN_DIR, ".mcp.json");
const codexFile = () => join(config.codexHome, "config.toml");

export function relayStatus() {
  let codex = false;
  try {
    codex = readFileSync(codexFile(), "utf8").includes(BEGIN);
  } catch {}
  return { claude: existsSync(claudeFile()), codex };
}

export function installRelay() {
  writeFileSync(claudeFile(), `${JSON.stringify(claudeMcpConfig(), null, 2)}\n`);
  const file = codexFile();
  const current = existsSync(file) ? readFileSync(file, "utf8") : "";
  const backup = `${file}.agent-connector-backup`;
  if (current && !existsSync(backup)) copyFileSync(file, backup);
  const base = withoutBlock(current).text;
  writeFileSync(file, `${base.replace(/\n*$/, "\n\n")}${codexBlock()}\n`);
  return relayStatus();
}

export function removeRelay() {
  rmSync(claudeFile(), { force: true });
  const file = codexFile();
  if (existsSync(file)) {
    const { text, had } = withoutBlock(readFileSync(file, "utf8"));
    if (had) writeFileSync(file, text);
  }
  return relayStatus();
}

if (import.meta.main) {
  const action = process.argv[2];
  const status = action === "install" ? installRelay() : action === "remove" ? removeRelay() : relayStatus();
  console.log(`Agent Connector relay: Claude Code ${status.claude ? "installed" : "not installed"}, Codex ${status.codex ? "installed" : "not installed"}.`);
  if (action === "install") console.log("Claude Code sessions pick it up with /reload-plugins or when they start; Codex when it starts again.");
}
