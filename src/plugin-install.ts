// Installs Agent Connector's Claude Code plugin (claude-plugin/) for every
// Claude Code session of this user, or removes it, through Claude Code's own
// commands. The plugin is read straight from the project folder, so a change
// to it reaches a session with /reload-plugins and no reinstall.
//
//   npm run plugin:install | plugin:remove | plugin:status
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { config } from "./config.ts";

export const PLUGIN_DIR = resolve(import.meta.dirname, "..", "claude-plugin");
export const PLUGIN_ID = "agent-connector@agent-connector";
export const channelDir = () => join(config.dataDir, "claude-channel");

function claude(...args: string[]) {
  // shell: true finds claude.exe or a claude.cmd shim on PATH alike.
  const line = ["claude", ...args.map((a) => (a.includes(" ") ? `"${a}"` : a))].join(" ");
  const run = spawnSync(line, { encoding: "utf8", shell: true });
  return { ok: run.status === 0, out: `${run.stdout ?? ""}${run.stderr ?? ""}`.trim() };
}

/** Tells the plugin where the shared folder is. */
function writeChannelFile() {
  mkdirSync(channelDir(), { recursive: true });
  writeFileSync(join(PLUGIN_DIR, "channel.json"), JSON.stringify({ channel: channelDir().replaceAll("\\", "/") }, null, 2) + "\n");
}

export function pluginInstalled(): boolean {
  const list = claude("plugin", "list");
  const at = list.out.indexOf(PLUGIN_ID);
  if (at < 0) return false;
  const block = list.out.slice(at, at + 300).split(/\n\s*\n/)[0];
  return !/disabled/i.test(block);
}

export function installPlugin(): string[] {
  const steps: string[] = [];
  writeChannelFile();
  steps.push(`Shared folder: ${channelDir()}`);
  const market = claude("plugin", "marketplace", "add", PLUGIN_DIR);
  if (!market.ok && !/already/i.test(market.out)) throw new Error(`Adding the plugin's folder failed:\n${market.out}`);
  steps.push("Plugin folder registered with Claude Code.");
  const install = claude("plugin", "install", PLUGIN_ID);
  if (!install.ok && !/already/i.test(install.out)) throw new Error(`Installing the plugin failed:\n${install.out}`);
  steps.push("Plugin installed for your user (every Claude Code session).");
  return steps;
}

export function removePlugin(): string[] {
  const steps: string[] = [];
  const un = claude("plugin", "uninstall", PLUGIN_ID);
  steps.push(un.ok ? "Plugin uninstalled." : `Uninstall: ${un.out.split("\n")[0]}`);
  const market = claude("plugin", "marketplace", "remove", "agent-connector");
  steps.push(market.ok ? "Plugin folder unregistered." : `Unregister: ${market.out.split("\n")[0]}`);
  return steps;
}

export function channelConfigured(): boolean {
  try {
    return existsSync(join(PLUGIN_DIR, "channel.json")) && !!JSON.parse(readFileSync(join(PLUGIN_DIR, "channel.json"), "utf8")).channel;
  } catch {
    return false;
  }
}

if (import.meta.main) {
  const action = process.argv[2] ?? "status";
  try {
    if (action === "install") installPlugin().forEach((s) => console.log(s));
    else if (action === "remove") removePlugin().forEach((s) => console.log(s));
    else console.log(`Claude Code plugin: ${pluginInstalled() ? "installed" : "not installed"}; shared folder ${channelConfigured() ? "set" : "not set"}`);
    if (action === "install") console.log("Sessions started from now on load it. In a running session, type /reload-plugins.");
  } catch (error) {
    console.error((error as Error).message);
    process.exit(1);
  }
}
