import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, join } from "node:path";
import { installationFileIdentity } from "../windows-installation.ts";

export function onPath(binary: string, path = process.env.PATH ?? "") {
  return path
    .split(delimiter)
    .filter((dir) => /^[a-z]:\\/i.test(dir))
    .map((dir) => join(dir, binary))
    .find(existsSync);
}

export const dedicatedClaude = () => join(homedir(), ".local", "bin", "claude.exe");
export const interactiveClaude = () => onPath("claude.exe");
export const standaloneGrok = () => process.env.AGENT_CONNECTOR_GROK_EXE || onPath("grok.exe");
export const unifiedGrok = () => process.env.AGENT_CONNECTOR_GROK_ACP_EXE || undefined;
// A configured channel is an operator claim. Reject aliases of the
// other channel at discovery and when rechecking the installed trial.
export const overlaps = (other: () => string | undefined) => (path: string, file: string) => {
  const target = other();
  return !!target && (target.toLowerCase() === path.toLowerCase() || installationFileIdentity(target) === file);
};
export const conflictsWithStandalone = overlaps(standaloneGrok);
export const codexAppLocation = "(Get-AppxPackage -Name 'OpenAI.Codex' | Sort-Object Version -Descending | Select-Object -First 1).InstallLocation";
export const packageShell = () => join(process.env.SystemRoot!, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
export const nativeCodexPath = (path = onPath("codex.exe")) => (path && !/\\WindowsApps\\/i.test(path) ? path : undefined);
export function packagedCodex(folder: string) {
  if (!folder) return;
  const path = join(folder, "app", "resources", "codex.exe");
  if (existsSync(path)) return path;
}
