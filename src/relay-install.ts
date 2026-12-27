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
import { constants, copyFileSync, existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parse } from "smol-toml";
import { config } from "./config.ts";
import { publishInstallFile, readInstallFile } from "./install-file.ts";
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
  if (start < 0 && !text.includes(END)) return { text, had: false };
  const end = text.indexOf(END, start);
  if (end < 0) throw new Error("The Agent Connector block in Codex's config has no end marker; edit it by hand.");
  if (start < 0 || start !== text.lastIndexOf(BEGIN) || end !== text.indexOf(END) || end !== text.lastIndexOf(END))
    throw new Error("Ambiguous Agent Connector markers in Codex's config. Edit it by hand.");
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

// Validate both changes before publishing either. Each rename is atomic within its own folder, never across clients.
function updateRelay(install: boolean) {
  const file = codexFile();
  const current = readInstallFile(file);
  const base = withoutBlock(current ?? "");
  const next = install ? `${base.text.replace(/\n*$/, "\n\n")}${codexBlock()}\n` : base.had ? base.text : current;
  if (next !== null && next !== current) {
    try {
      parse(next);
    } catch {
      throw new Error("The relay change would leave invalid Codex TOML. Check config.toml and its relay entry.");
    }
  }
  const previous = readInstallFile(claudeFile());
  const claude = install ? `${JSON.stringify(claudeMcpConfig(), null, 2)}\n` : null;
  if (previous !== null && previous !== claude) {
    try {
      const data = JSON.parse(previous);
      if (Object.keys(data).length !== 1 || Object.keys(data.mcpServers).length !== 1 || !Object.hasOwn(data.mcpServers, CLAUDE_SERVER)) throw Error();
    } catch {
      throw new Error("Claude Code's .mcp.json isn't just the generated relay entry. Check it before updating the relay.");
    }
  }
  const backup = `${file}.agent-connector-backup`;
  if (install && current && current !== next && !existsSync(backup)) copyFileSync(file, backup, constants.COPYFILE_EXCL);
  publishInstallFile(claudeFile(), previous, claude);
  try {
    publishInstallFile(file, current, next);
  } catch (error) {
    if (previous === claude) throw error;
    throw new Error("Claude Code's relay changed, but the Codex update failed. Check both configurations before retrying.", { cause: error });
  }
  return relayStatus();
}

export function installRelay() {
  return updateRelay(true);
}

export function removeRelay() {
  return updateRelay(false);
}

if (import.meta.main) {
  const action = process.argv[2];
  const status = action === "install" ? installRelay() : action === "remove" ? removeRelay() : relayStatus();
  console.log(`Agent Connector relay: Claude Code ${status.claude ? "installed" : "not installed"}, Codex ${status.codex ? "installed" : "not installed"}.`);
  if (action === "install") console.log("Claude Code sessions pick it up with /reload-plugins or when they start; Codex when it starts again.");
}
