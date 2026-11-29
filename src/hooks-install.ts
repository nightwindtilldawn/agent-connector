// Puts Agent Connector's PermissionRequest hook into an agent's hook settings,
// or takes it out: Claude Code's ~/.claude/settings.json and Codex's
// ~/.codex/hooks.json, which share one layout ({"hooks": {"PermissionRequest":
// [{"matcher", "hooks": [{"type": "command", "command", "timeout"}]}]}}).
// Every other setting, and any other hook, stays as it was. A copy of the
// file is kept before the first change.
//
// Codex runs a hook only after the user trusts its exact command, in Codex:
// "Review hooks" above its message box, then "Allow all". It asks again when
// the command changes (a moved project folder, another Node).
import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { config } from "./config.ts";
import { codexHookTrustCached, forgetCodexHookTrust, type HookTrust } from "./agents/codex-hook-review.ts";

const HOOK_SCRIPT = resolve(import.meta.dirname, "..", "hooks", "claude-hook.mjs");
const EVENT = "PermissionRequest";
/** The agent waits this long (seconds) for an answer before asking on its own. */
const TIMEOUT = 86_400;

export type HookAgent = "claude" | "codex";
export const HOOK_AGENTS: HookAgent[] = ["claude", "codex"];

const FILES: Record<HookAgent, () => string> = {
  claude: () => join(config.claudeHome, "settings.json"),
  codex: () => join(config.codexHome, "hooks.json"),
};
const flag = (agent: HookAgent) => `--permission-hook ${agent}`;

export const settingsPath = (agent: HookAgent = "claude") => FILES[agent]();

const slash = (p: string) => p.replaceAll("\\", "/");

/**
 * The command the agent runs. `node` from PATH (a command starting with a
 * quoted path breaks in PowerShell), and the script with forward slashes,
 * quoted only if it holds a space, so bash, cmd and PowerShell all run it.
 * The last word names the agent, so the engine knows whose request it is.
 */
export function hookCommand(agent: HookAgent = "claude"): string {
  const script = slash(HOOK_SCRIPT);
  return `node ${script.includes(" ") ? `"${script}"` : script} ${flag(agent)}`;
}

/** Whether a hook command is ours for `agent`, wherever the project was when it was written. */
const ours = (agent: HookAgent) => (command: unknown) =>
  typeof command === "string" && command.includes("claude-hook.mjs") && command.trimEnd().endsWith(flag(agent));

function readSettings(agent: HookAgent): Record<string, any> {
  const path = settingsPath(agent);
  if (!existsSync(path)) return {};
  const text = readFileSync(path, "utf8");
  if (!text.trim()) return {};
  const value = JSON.parse(text); // invalid JSON throws: never overwrite a file we cannot read
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`${path} is not a JSON object`);
  return value;
}

function writeSettings(agent: HookAgent, value: Record<string, any>) {
  const path = settingsPath(agent);
  if (existsSync(path)) {
    const backup = `${path}.agent-connector-backup`;
    if (!existsSync(backup)) copyFileSync(path, backup); // the state before Agent Connector's first change
  } else mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.agent-connector-tmp`;
  writeFileSync(tmp, JSON.stringify(value, null, 2) + "\n");
  renameSync(tmp, path);
}

/** Our handlers taken out of every group of the event; groups left empty are dropped. */
function without(agent: HookAgent, groups: unknown): any[] {
  if (!Array.isArray(groups)) return [];
  return groups.flatMap((group) => {
    if (!group || !Array.isArray(group.hooks)) return [group];
    const kept = group.hooks.filter((h: any) => !ours(agent)(h?.command));
    if (kept.length === group.hooks.length) return [group];
    return kept.length ? [{ ...group, hooks: kept }] : [];
  });
}

export interface HookStatus {
  installed: boolean;
  /** Installed, but pointing at another copy of the project or another Node. */
  outdated: boolean;
  settings: string;
  error?: string;
  /** Codex only: whether Codex will run it (it skips a hook the user hasn't trusted, without a word). */
  trust?: HookTrust;
}

export function hookStatus(agent: HookAgent = "claude"): HookStatus {
  try {
    const groups = readSettings(agent).hooks?.[EVENT];
    const commands = (Array.isArray(groups) ? groups : [])
      .flatMap((g: any) => (Array.isArray(g?.hooks) ? g.hooks : []))
      .map((h: any) => h?.command)
      .filter(ours(agent));
    const installed = commands.length > 0;
    return {
      installed,
      outdated: installed && !commands.includes(hookCommand(agent)),
      settings: settingsPath(agent),
      ...(agent === "codex" && installed && !process.env.AGENT_CONNECTOR_NO_CODEX_TRUST ? { trust: codexHookTrustCached(ours("codex")) } : {}),
    };
  } catch (error) {
    return { installed: false, outdated: false, settings: settingsPath(agent), error: String((error as Error).message ?? error) };
  }
}

export function installHook(agent: HookAgent = "claude"): HookStatus {
  if (agent === "codex") forgetCodexHookTrust();
  const settings = readSettings(agent);
  const hooks = settings.hooks && typeof settings.hooks === "object" ? { ...settings.hooks } : {};
  hooks[EVENT] = [...without(agent, hooks[EVENT]), { matcher: "", hooks: [{ type: "command", command: hookCommand(agent), timeout: TIMEOUT }] }];
  writeSettings(agent, { ...settings, hooks });
  return hookStatus(agent);
}

export function removeHook(agent: HookAgent = "claude"): HookStatus {
  if (agent === "codex") forgetCodexHookTrust();
  const settings = readSettings(agent);
  if (!settings.hooks || typeof settings.hooks !== "object") return hookStatus(agent);
  const hooks = { ...settings.hooks };
  const kept = without(agent, hooks[EVENT]);
  if (kept.length) hooks[EVENT] = kept;
  else delete hooks[EVENT];
  const next = { ...settings };
  // Codex's file is only hooks: keep it a valid one ({"hooks": {}}) rather than empty.
  if (Object.keys(hooks).length || agent === "codex") next.hooks = hooks;
  else delete next.hooks;
  writeSettings(agent, next);
  return hookStatus(agent);
}
