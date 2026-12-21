// Shared restricted native controls. No Memory profile or build registration.
import { realpath } from "node:fs/promises";
import { isAbsolute, join } from "node:path";

export function restrictedReadSettings() {
  return {
    disableClaudeAiConnectors: true,
    pluginConfigs: { "cc-plugin-agents-md@builtin": { options: { instructionFiles: "managed-only" } } },
  };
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

export class SmokeRefusal extends Error {}

export function subscriptionReadSettings(genuine: boolean, omitVerbs = false) {
  return {
    ...(genuine && { forceLoginMethod: "claudeai" }),
    ...(omitVerbs && { enabledPlugins: { "cc-plugin-verbs@builtin": false } }),
    ...restrictedReadSettings(),
  };
}

export function personalSubscription(value: unknown) {
  if (!value || typeof value !== "object") return false;
  const status = value as Record<string, unknown>;
  return (
    status.loggedIn === true &&
    status.authMethod === "claude.ai" &&
    status.apiProvider === "firstParty" &&
    (status.subscriptionType === "pro" || status.subscriptionType === "max") &&
    (status.apiKeySource == null || status.apiKeySource === "" || status.apiKeySource === "none")
  );
}

export async function dedicatedConfigDir() {
  const local = process.env.LOCALAPPDATA;
  if (!local || !isAbsolute(local)) throw new SmokeRefusal("Dedicated native profile unavailable.");
  const path = join(local, "AgentConnectorQualification", "ClaudeSubscription", "config");
  const canonical = await realpath(path).catch(() => "");
  if (canonical.toLowerCase() !== path.toLowerCase()) throw new SmokeRefusal("Dedicated native profile missing or redirected.");
  return canonical;
}
