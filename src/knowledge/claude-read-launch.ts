import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

// Build-qualified candidate only. Nothing in the engine registers this profile for real data.
export const CLAUDE_READ_BUILD = "2.1.337";
export const CLAUDE_READ_MODEL = "claude-sonnet-4-6";
const buildDigest = "22c67de30d21ccd540329b9c81d045f023338be79ebfbce700be8656bae44a9a";
export const readRelay = fileURLToPath(new URL("../relay/relay.ts", import.meta.url));
export const readRelayArgs = Object.freeze(["--client", "claude-memory", "--session-env", "CLAUDE_CODE_SESSION_ID"]);
export const readServer = "connector-memory";
export const nativeReadTools = Object.freeze(["memory_search", "memory_get_source"].map((name) => `mcp__${readServer}__${name}`));

export async function pinnedClaudeExecutable(): Promise<string> {
  if (process.platform !== "win32") throw Error("Claude memory launcher requires Windows qualification.");
  const exe = await realpath(join(homedir(), ".local", "bin", "claude.exe"));
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(exe)) hash.update(chunk);
  if (hash.digest("hex") !== buildDigest) throw Error("Claude executable differs from the qualified candidate.");
  return exe;
}

export function claudeReadArgs(sessionId: string, mcpPath: string): string[] {
  if (!/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(sessionId)) throw Error("Invalid launcher session ID.");
  return [
    "--bare",
    "--restricted",
    "--setting-sources",
    "",
    "--disable-slash-commands",
    "--no-session-persistence",
    "--strict-mcp-config",
    "--mcp-config",
    mcpPath,
    "--tools",
    "",
    "--allowedTools",
    ...nativeReadTools,
    "--disallowedTools",
    "ListMcpResourcesTool",
    "ReadMcpResourceTool",
    "ToolSearch",
    "--permission-mode",
    "dontAsk",
    "--session-id",
    sessionId,
    "--model",
    CLAUDE_READ_MODEL,
    "--system-prompt",
    "Complete one task using the authorized project memory search and source tools.",
    "--max-turns",
    "6",
    "--input-format",
    "stream-json",
    "--output-format",
    "stream-json",
    "--include-hook-events",
    "--verbose",
    "--print",
  ];
}

// This is the entire child environment. The canary used by the offline trial is assigned separately.
// Neither the owner's provider credentials nor their shell PATH, proxy, plugin, or hook settings are inherited.
export function isolatedClaudeEnvironment(root: string, systemRoot: string): NodeJS.ProcessEnv {
  const profile = join(root, "profile");
  return {
    SystemRoot: systemRoot,
    WINDIR: systemRoot,
    PATH: join(systemRoot, "System32"),
    HOME: profile,
    USERPROFILE: profile,
    APPDATA: profile,
    LOCALAPPDATA: profile,
    TMP: join(root, "temp"),
    TEMP: join(root, "temp"),
    CLAUDE_CONFIG_DIR: join(root, "claude"),
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    DISABLE_AUTOUPDATER: "1",
    ENABLE_TOOL_SEARCH: "false",
    CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: "1",
  };
}

export function readRelayConfig(dataDir: string) {
  return {
    mcpServers: {
      [readServer]: {
        type: "stdio",
        command: process.execPath,
        args: [readRelay, ...readRelayArgs],
        env: { AGENT_CONNECTOR_DATA: dataDir, ANTHROPIC_API_KEY: "", ANTHROPIC_AUTH_TOKEN: "", CLAUDE_CODE_OAUTH_TOKEN: "" },
      },
    },
  };
}

// This small init check is a necessary observation. The message supplies no proof about managed
// hooks, relay ancestry, provider credentials, or the set of OS-level network recipients.
export function matchesClaudeReadInit(event: Record<string, unknown>, sessionId: string): boolean {
  const { tools, mcp_servers: servers, plugins } = event;
  return (
    event.type === "system" &&
    event.subtype === "init" &&
    event.session_id === sessionId &&
    event.claude_code_version === CLAUDE_READ_BUILD &&
    event.model === CLAUDE_READ_MODEL &&
    event.permissionMode === "dontAsk" &&
    Array.isArray(tools) &&
    tools.length === nativeReadTools.length &&
    nativeReadTools.every((name) => tools.includes(name)) &&
    Array.isArray(servers) &&
    servers.length === 1 &&
    servers[0]?.name === readServer &&
    servers[0]?.status === "connected" &&
    Array.isArray(plugins) &&
    plugins.length === 0
  );
}
