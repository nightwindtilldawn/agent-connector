// Puts Agent Connector's PermissionRequest hook into Claude Code's
// settings.json, or takes it out. Every other setting, and any other hook,
// stays as it was. A copy of the file is kept before the first change.
import { copyFileSync, existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { config } from "./config.ts";

const HOOK_SCRIPT = resolve(import.meta.dirname, "..", "hooks", "claude-hook.mjs");
const FLAG = "--permission-hook claude";
const EVENT = "PermissionRequest";
/** Claude Code waits this long (seconds) for an answer before asking in its terminal. */
const TIMEOUT = 86_400;

export const settingsPath = () => join(config.claudeHome, "settings.json");

const slash = (p: string) => p.replaceAll("\\", "/");

/**
 * The command Claude Code runs. `node` from PATH (a command starting with a
 * quoted path breaks in PowerShell), and the script with forward slashes,
 * quoted only if it holds a space, so bash, cmd and PowerShell all run it.
 */
export function hookCommand(): string {
  const script = slash(HOOK_SCRIPT);
  return `node ${script.includes(" ") ? `"${script}"` : script} ${FLAG}`;
}

/** Whether a hook command is ours, wherever the project was when it was written. */
const ours = (command: unknown) =>
  typeof command === "string" && command.includes("claude-hook.mjs") && command.trimEnd().endsWith(FLAG);

function readSettings(): Record<string, any> {
  const path = settingsPath();
  if (!existsSync(path)) return {};
  const text = readFileSync(path, "utf8");
  if (!text.trim()) return {};
  const value = JSON.parse(text); // invalid JSON throws: never overwrite a file we cannot read
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`${path} is not a JSON object`);
  return value;
}

function writeSettings(value: Record<string, any>) {
  const path = settingsPath();
  if (existsSync(path)) {
    const backup = `${path}.agent-connector-backup`;
    if (!existsSync(backup)) copyFileSync(path, backup); // the state before Agent Connector's first change
  }
  const tmp = `${path}.agent-connector-tmp`;
  writeFileSync(tmp, JSON.stringify(value, null, 2) + "\n");
  renameSync(tmp, path);
}

/** Our handlers taken out of every group of the event; groups left empty are dropped. */
function without(groups: unknown): any[] {
  if (!Array.isArray(groups)) return [];
  return groups.flatMap((group) => {
    if (!group || !Array.isArray(group.hooks)) return [group];
    const kept = group.hooks.filter((h: any) => !ours(h?.command));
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
}

export function hookStatus(): HookStatus {
  try {
    const groups = readSettings().hooks?.[EVENT];
    const commands = (Array.isArray(groups) ? groups : [])
      .flatMap((g: any) => (Array.isArray(g?.hooks) ? g.hooks : []))
      .map((h: any) => h?.command)
      .filter(ours);
    return { installed: commands.length > 0, outdated: commands.length > 0 && !commands.includes(hookCommand()), settings: settingsPath() };
  } catch (error) {
    return { installed: false, outdated: false, settings: settingsPath(), error: String((error as Error).message ?? error) };
  }
}

export function installHook(): HookStatus {
  const settings = readSettings();
  const hooks = settings.hooks && typeof settings.hooks === "object" ? { ...settings.hooks } : {};
  hooks[EVENT] = [...without(hooks[EVENT]), { matcher: "", hooks: [{ type: "command", command: hookCommand(), timeout: TIMEOUT }] }];
  writeSettings({ ...settings, hooks });
  return hookStatus();
}

export function removeHook(): HookStatus {
  const settings = readSettings();
  if (!settings.hooks || typeof settings.hooks !== "object") return hookStatus();
  const hooks = { ...settings.hooks };
  const kept = without(hooks[EVENT]);
  if (kept.length) hooks[EVENT] = kept;
  else delete hooks[EVENT];
  const next = { ...settings };
  if (Object.keys(hooks).length) next.hooks = hooks;
  else delete next.hooks;
  writeSettings(next);
  return hookStatus();
}
