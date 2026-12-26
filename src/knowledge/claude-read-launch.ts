import { dedicatedClaude } from "../agents/native-locations.ts";
import { pinInstallation } from "../windows-installation.ts";
import { fileURLToPath } from "node:url";
import { fileSha256, loadQualifiedBuilds, parseQualifiedBuilds, type QualifiedBuild } from "./qualified-builds.ts";

/**
 * The native surface that read and observe profiles name: tools, builtins, settings and model. It is labeled by the
 * build that first established it. Every registered build must reproduce it exactly, so compatible builds share the
 * owner's trust. A changed surface needs a new label, which changes every profile and requires a new owner decision.
 */
export const CLAUDE_READ_SURFACE = "2.1.337";

export type QualifiedClaudeBuild = QualifiedBuild;
export { parseQualifiedBuilds };

/** Windows x64 builds that passed the [compatibility qualification](../../docs/claude-compatibility.md), with the profiles each was qualified for. */
export const QUALIFIED_CLAUDE_BUILDS = loadQualifiedBuilds(new URL("./claude-builds.json", import.meta.url));
export const CLAUDE_READ_MODEL = "claude-sonnet-4-6";
export const readRelay = fileURLToPath(new URL("../relay/relay.ts", import.meta.url));
export const readRelayArgs = Object.freeze(["--client", "claude-memory", "--session-env", "CLAUDE_CODE_SESSION_ID"]);
export const readServer = "connector-memory";
export const nativeReadTools = Object.freeze(["memory_search", "memory_get_source"].map((name) => `mcp__${readServer}__${name}`));
/** Generated qualification only: the read tools plus unverified observations. */
export const nativeObserveTools = Object.freeze([...nativeReadTools, `mcp__${readServer}__memory_propose`]);
const nativeCaseTools = ["case_list", "case_read"].map((name) => `mcp__${readServer}__${name}`);
/**
 * Frozen acceptance pilot only, in the pilot runner's private engine: the case-file tools, alone or with the
 * memory reads, or with the memory reads and observations.
 */
export const nativePilotTools = Object.freeze({
  none: Object.freeze([...nativeCaseTools]),
  read: Object.freeze([...nativeCaseTools, ...nativeReadTools]),
  observe: Object.freeze([...nativeCaseTools, ...nativeObserveTools]),
  /** Generated data only (docs/post-admission-delivery.md): the context packet first, then the reads. Its own profile. */
  deliver: Object.freeze([...nativeCaseTools, `mcp__${readServer}__memory_context`, ...nativeReadTools]),
  /** Generated data only (docs/retrieval-and-citations.md): R1's D surface. The packet, then reads through its references. */
  reference: Object.freeze([...nativeCaseTools, ...["memory_context", "memory_read_reference"].map((name) => `mcp__${readServer}__${name}`)]),
});
export const isPilotTools = (tools: readonly string[]) => Object.values(nativePilotTools).includes(tools);

/** The installed native client and its digest. Qualification uses this to identify a candidate build. */
export async function installedClaudeExecutable() {
  if (process.platform !== "win32") throw Error("Claude memory launcher requires Windows qualification.");
  const selected = pinInstallation(dedicatedClaude);
  const sha256 = await fileSha256(selected.exe);
  if (!selected.current()) throw Error("Claude installation changed.");
  return { ...selected, sha256 };
}

/** The installed client, only if its exact digest is a registered build. Native init must then report a registered version. */
export async function qualifiedClaudeExecutable() {
  const { exe, sha256, current } = await installedClaudeExecutable();
  const build = QUALIFIED_CLAUDE_BUILDS.find((b) => b.sha256 === sha256);
  if (!build) throw Error("Claude executable differs from every qualified build.");
  return { exe, build, current };
}

export async function pinnedClaudeExecutable(): Promise<string> {
  return (await qualifiedClaudeExecutable()).exe;
}

export { restrictedReadSettings, isolatedClaudeEnvironment } from "../agents/claude-controls.ts";

export function claudeReadArgs(sessionId: string, mcpPath: string, settingsFile?: string, tools: readonly string[] = nativeReadTools): string[] {
  if (tools !== nativeReadTools && tools !== nativeObserveTools && !isPilotTools(tools)) throw Error("Unqualified memory tool set.");
  if (!/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(sessionId)) throw Error("Invalid launcher session ID.");
  return [
    ...(settingsFile ? ["--system-prompt-snapshot", "off", "--settings", settingsFile] : ["--bare"]),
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
    ...tools,
    "--disallowedTools",
    "ListMcpResourcesTool",
    "ReadMcpResourceTool",
    "ToolSearch",
    // The pilot engine offers every pilot tool; a role disallows those it isn't given.
    ...(isPilotTools(tools) ? nativePilotTools.observe.filter((t) => !tools.includes(t)) : []),
    "--permission-mode",
    "dontAsk",
    "--session-id",
    sessionId,
    "--model",
    CLAUDE_READ_MODEL,
    "--system-prompt",
    isPilotTools(tools)
      ? tools === nativePilotTools.none
        ? "Complete one task using the case file tools."
        : "Complete one task using the case file tools and the authorized project memory tools."
      : tools === nativeObserveTools
        ? "Complete one task using the authorized project memory search, source and observation tools."
        : "Complete one task using the authorized project memory search and source tools.",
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

export const builtinReadPlugins = Object.freeze(["cc-plugin-agents-md", "cc-plugin-plugin-authoring", "cc-plugin-privacy", "cc-plugin-verbs"]);
const builtinReadAgents = ["claude", "Explore", "general-purpose", "Plan", "statusline-setup"];

function exactNames(observed: unknown, expected: readonly string[]): boolean {
  return Array.isArray(observed) && observed.length === expected.length && expected.every((name) => observed.includes(name));
}

// Pinned Windows build only. Match the observed build's bundled implementations and active
// surfaces; the separate provider, policy, socket and authorization checks still apply.
export function claudeReadInitMismatch(
  event: Record<string, unknown>,
  sessionId: string,
  build: string,
  expectedTools: readonly string[] = nativeReadTools,
  expectedPermissionMode: "dontAsk" | "default" = "dontAsk",
) {
  const { tools, mcp_servers: servers, plugins } = event;
  if (event.type !== "system" || event.subtype !== "init" || event.session_id !== sessionId) return "init-envelope";
  // The init must report the version of the exact executable the launcher hashed, and that build must be registered.
  if (event.claude_code_version !== build || !QUALIFIED_CLAUDE_BUILDS.some((b) => b.version === build)) return "init-build";
  if (event.model !== CLAUDE_READ_MODEL) return "init-model";
  if (event.permissionMode !== expectedPermissionMode) return "init-permission";
  if (!exactNames(tools, expectedTools)) return "init-tools";
  if (!exactNames(event.skills, [])) return "init-skills";
  if (!exactNames(event.slash_commands, [])) return "init-commands";
  if (!exactNames(event.agents, builtinReadAgents)) return "init-agents";
  if (!exactNames(event.additional_directories, [])) return "init-directories";
  if (!Array.isArray(servers) || servers.length !== 1 || servers[0]?.name !== readServer || servers[0]?.status !== "connected") return "init-server";
  if (
    !Array.isArray(plugins) ||
    plugins.length !== builtinReadPlugins.length ||
    !builtinReadPlugins.every((name) => plugins.some((plugin) => plugin?.name === name && plugin.path === "builtin" && plugin.source === name + "@builtin"))
  )
    return "init-plugins";
}

export function matchesClaudeReadInit(event: Record<string, unknown>, sessionId: string, build: string): boolean {
  return claudeReadInitMismatch(event, sessionId, build) === undefined;
}

/** Observe the one-task driver's ordered native output. A second init or further system event
 * requires requalification. Only the measured init sequence is admitted for this narrow profile. */
export function observeClaudeReadProfile(sessionId: string, build: string) {
  let initialized = false;
  let invalid = false;
  return {
    observe(event: Record<string, unknown>) {
      if (event.type !== "system") return;
      // The native CLI emits a UI refresh before reporting the first effective configuration.
      if (!initialized && event.subtype === "ui_invalidate") return;
      if (initialized || !matchesClaudeReadInit(event, sessionId, build)) invalid = true;
      initialized = true;
    },
    matches: () => initialized && !invalid,
  };
}
