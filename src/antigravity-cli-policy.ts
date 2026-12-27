// Antigravity CLI as an installed native client: what a review covers and what its private profile
// may hold. The Desktop app is a separate connection with its own files, evidence and billing row.
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { object } from "./acp-pipe.ts";
import type { AcpDialect } from "./messaging/integrations/acp-session.ts";
import { conversationMaxAge, fingerprint, hash, localPath, type NativeRelease } from "./native-policy.ts";
import { nativeDescriptor, type NativeConversation } from "./native-session.ts";

export const ANTIGRAVITY_CLI = Object.freeze({ provider: "antigravity-cli", integration: "antigravity-acp" });
export const antigravityDialect: AcpDialect = Object.freeze({
  agent: ANTIGRAVITY_CLI.integration,
  name: "Antigravity",
  relay: Object.freeze({ name: "Antigravity", launchEnv: "AGENT_CONNECTOR_ANTIGRAVITY_LAUNCH", evidence: "owned-antigravity-process-and-relay" }),
  askingMode: "default",
});

export const antigravityDestination = "Antigravity · Google account";
// Change this whenever a review must be repeated: other launch arguments, settings or permissions.
export const antigravityProtocol = "antigravity-acp/strict/1";
export const antigravityArguments = (scratch: string) => ["acp", "--disable-telemetry", "--log-file", join(scratch, "acp.log")];

// "strict" makes the client ask before every tool, reads included, even when a rule would allow it.
export const antigravitySettings = JSON.stringify({ agentMode: "", allowNonWorkspaceAccess: false, toolPermission: "strict" }, null, 2) + "\n";
// The client rewrites its settings file when it starts and may keep display choices in it.
const display = [
  "$schema",
  "altScreenMode",
  "clearScrollbackOnResize",
  "colorScheme",
  "hideActiveItems",
  "historySize",
  "notifications",
  "showFeedbackSurvey",
  "showThinking",
  "showTips",
  "usageIndicators",
  "useTerminalCursor",
];

function settingsAllowed(raw: unknown) {
  const settings = object(raw);
  if (!settings || settings.toolPermission !== "strict") return false;
  return Object.entries(settings).every(([key, value]) => {
    if (display.includes(key)) return true;
    if (key === "toolPermission") return true;
    if (key === "agentMode") return value === "" || value === "default";
    // A saved default changes nothing. A model saved here is overridden by the reviewed one.
    if (key === "allowNonWorkspaceAccess" || key === "enableTerminalSandbox") return value === false;
    return key === "model" ? typeof value === "string" : false;
  });
}

function readJson(path: string) {
  const stat = lstatSync(path);
  if (!stat.isFile() || stat.nlink !== 1 || stat.size > 256 * 1024 || realpathSync.native(path) !== path) throw Error("Unsupported settings file.");
  const text = readFileSync(path, "utf8").replace(/^\uFEFF/, "");
  return text.trim() ? JSON.parse(text) : {};
}
/** Hooks, MCP servers and plugins act without asking, so none may be configured. */
function inert(folder: string) {
  for (const name of ["hooks.json", "mcp_config.json"]) {
    const path = join(folder, name);
    if (!existsSync(path)) continue;
    const content = object(readJson(path));
    if (!content || Object.values(content).some((value) => !object(value) || Object.keys(object(value)!).length)) return false;
  }
  const plugins = join(folder, "plugins");
  return !existsSync(plugins) || (lstatSync(plugins).isDirectory() && !readdirSync(plugins).length);
}
export const profileFolders = (home: string) => {
  const root = join(home, ".gemini");
  return { root, cli: join(root, "antigravity-cli"), config: join(root, "config") };
};
export function plainAntigravityProfile(home: string, workspace: string) {
  const { cli, config } = profileFolders(home);
  try {
    return settingsAllowed(readJson(join(cli, "settings.json"))) && inert(config) && inert(join(workspace, ".agents"));
  } catch {
    return false;
  }
}

const label = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);
export const antigravityInput = z.strictObject({
  installation: localPath,
  home: localPath,
  workspace: localPath,
  version: z
    .string()
    .regex(/^\d+\.\d+\.\d+(?:-[A-Za-z0-9.-]+)?$/)
    .max(64),
  build: hash,
  // Exactly as the client lists it. Connector never fills one in.
  model: z.string().regex(/^[A-Za-z0-9][\w .:/()+-]{0,98}[\w)]$/),
  // The owner's own label. The client does not say which account it uses.
  account: label,
  tenant: label,
  expires: z.number().int().positive(),
});
export const antigravityRelease = antigravityInput.extend({ file: hash, signIn: hash, directories: hash });

export function antigravityReleaseId(release: NativeRelease) {
  return fingerprint(["antigravity-acp/release-1", antigravityRelease.parse(release)]);
}
export function antigravitySubject(release: NativeRelease) {
  const { expires, ...binding } = antigravityRelease.parse(release);
  return fingerprint(["antigravity-acp/release-1", antigravityProtocol, antigravitySettings, binding]);
}

const scope: Record<Exclude<NativeConversation, "team">, string> = {
  owner: "Only desktop owner text is enabled.",
  coding:
    "It can ask to edit files in the workspace and to run commands. You approve each one on a card. A command you approve runs as you and can do anything you can, inside or outside the workspace. Review every card.",
  collaboration:
    "Approved peers can start turns, which can read ordinary files in the workspace without a card. You approve each message it sends through Agent Connector. It cannot edit files or run commands.",
};

export function antigravityProfile(r: NativeRelease, conversation: NativeConversation = "owner") {
  if (conversation === "team") throw Error("Unsupported session type.");
  const identity = Object.freeze({
    account: r.account,
    tenant: r.tenant,
    signIn: r.signIn,
    workspace: r.workspace,
    model: r.model,
    build: r.build,
    installationIdentity: antigravitySubject(r),
    configuration: "Windows x64 · private ACP · " + antigravityProtocol + " · separate settings, shared sign-in · multi-turn/" + conversation,
    destination: antigravityDestination,
  });
  const base = Object.freeze({
    id: "antigravity-acp-" + conversation,
    provider: "Antigravity CLI",
    executionEnvironment: "Trusted Local",
    installation: r.installation,
    installationIdentity: identity.installationIdentity,
    configuration: identity.configuration,
    build: r.build,
    harness: "Antigravity CLI ACP",
    harnessVersion: r.version,
    destination: antigravityDestination,
    disclosure:
      "Antigravity runs as your Windows user. Connector allows it to read ordinary files in the workspace and declines other reads it asks for. " +
      "It uses the Google account signed in to Antigravity CLI, which Windows keeps for all your Antigravity CLI sessions. Connector cannot see which account that is or notice a change of account. " +
      "This session permits multiple potentially billable turns. The client retries failed model requests by itself, and each request can be charged. Each prompt can use multiple model steps. " +
      scope[conversation],
  });
  return {
    identity,
    base,
    descriptor: nativeDescriptor(base, identity, ANTIGRAVITY_CLI.provider, ANTIGRAVITY_CLI.integration, "installed", true, conversation),
  };
}
export const antigravityMaxAge = () => conversationMaxAge;
