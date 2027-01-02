import { existsSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, join } from "node:path";
import { installationFileIdentity } from "../windows-installation.ts";

export function onPath(binary: string, path = process.env.PATH ?? "") {
  return path
    .split(delimiter)
    .filter((dir) => /^[a-z]:[\\/]/i.test(dir))
    .map((dir) => join(dir, binary))
    .find(existsSync);
}

export const dedicatedClaude = () => join(homedir(), ".local", "bin", "claude.exe");
export const interactiveClaude = () => onPath("claude.exe");
export const antigravityConfigDir = () => process.env.ANTIGRAVITY_CONFIG_DIR ?? join(homedir(), ".gemini", "config");
export const antigravityHelper = () => join(antigravityConfigDir(), "sidecars", "agent-connector-replies", "replies.mjs");
// Windows ignores letter case, but the installation checks compare the exact path, and an installed copy was
// found in "antigravity". Take this one entry's name from its parent's list. Nothing is resolved here: a link
// keeps its own path, so those checks still refuse it. Two entries that differ in case only are ambiguous.
function desktopFolder(programs: string) {
  const name = "Antigravity";
  if (!/^[a-z]:\\/i.test(programs)) return name;
  try {
    const found = readdirSync(programs).filter((entry) => entry.toLowerCase() === name.toLowerCase());
    return found.length === 1 ? found[0] : name;
  } catch {
    return name;
  }
}
export const antigravityDesktopServer = () => {
  const programs = join(process.env.LOCALAPPDATA ?? join(homedir(), "AppData", "Local"), "Programs");
  return join(programs, desktopFolder(programs), "resources", "bin", "language_server.exe");
};
// The installer's own folder, or a drive-path PATH entry. The Desktop app ships a different program.
export const antigravityCli = () => {
  const own = join(process.env.LOCALAPPDATA ?? join(homedir(), "AppData", "Local"), "agy", "bin", "agy.exe");
  return /^[a-z]:\\/i.test(own) && existsSync(own) ? own : onPath("agy.exe");
};
// Match the ordinary launcher's drive-path precedence. A rooted or
// namespaced entry can shadow a later hit. Refuse ambiguity (null) without
// probing a network path. Missing (undefined) is a different result.
function standaloneSource() {
  if (process.env.AGENT_CONNECTOR_GROK_EXE) return process.env.AGENT_CONNECTOR_GROK_EXE;
  for (const dir of (process.env.PATH ?? "").split(delimiter)) {
    if (/^[\\/]/.test(dir)) return null;
    const hit = onPath("grok.exe", dir);
    if (hit) return hit;
  }
}
export const standaloneGrok = () => standaloneSource() ?? undefined;
export const unifiedGrok = () => process.env.AGENT_CONNECTOR_GROK_ACP_EXE || undefined;
// An operator override or a drive-path PATH entry. Discovery never installs, starts or signs in to the client.
export const museCode = () => process.env.AGENT_CONNECTOR_MUSE_EXE || onPath("muse.exe");
// A configured channel is an operator claim. Reject aliases of the
// other channel at discovery and when rechecking the installed trial.
export const overlaps = (other: () => string | null | undefined) => (path: string, file: string) => {
  const target = other();
  if (target === undefined) return false;
  if (!target || !/^[a-z]:[\\/]/i.test(target)) return true;
  return target.toLowerCase() === path.toLowerCase() || installationFileIdentity(target) === file;
};
export const conflictsWithStandalone = overlaps(standaloneSource);
export const codexAppLocation = "(Get-AppxPackage -Name 'OpenAI.Codex' | Sort-Object Version -Descending | Select-Object -First 1).InstallLocation";
export const packageShell = () => join(process.env.SystemRoot!, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
export function nativeCodexPath(path = onPath("codex.exe")) {
  const native = path?.replaceAll("/", "\\");
  return native && /^[a-z]:\\/i.test(native) && !/\\WindowsApps\\/i.test(native) ? native : undefined;
}
export function packagedCodex(folder: string) {
  if (!folder) return;
  const path = join(folder, "app", "resources", "codex.exe");
  if (existsSync(path)) return path;
}
