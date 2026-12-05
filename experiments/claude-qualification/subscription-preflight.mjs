import { execFile } from "node:child_process";
import { realpath } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { promisify, stripVTControlCharacters } from "node:util";

export class SmokeRefusal extends Error {}
const bundledIds = ["cc-plugin-agents-md", "cc-plugin-plugin-authoring", "cc-plugin-privacy", "cc-plugin-verbs"].map(n => n + "@builtin");

export function pinnedSubscriptionPlugins(rows) {
  if (!Array.isArray(rows) || rows.some(p => typeof p?.enabled !== "boolean")) return false;
  const active = rows.filter(p => p.enabled);
  return active.length === bundledIds.length && bundledIds.every(id => active.some(p => p.id === id));
}

export function subscriptionReadSettings(genuine, omitVerbs = false) {
  return {
    ...(genuine && { forceLoginMethod: "claudeai" }),
    ...(omitVerbs && { enabledPlugins: { "cc-plugin-verbs@builtin": false } }),
    disableClaudeAiConnectors: true,
    pluginConfigs: { "cc-plugin-agents-md@builtin": { options: { instructionFiles: "managed-only" } } },
  };
}

export function personalSubscription(status) {
  return status?.loggedIn === true && status.authMethod === "claude.ai" && status.apiProvider === "firstParty" &&
    ["pro", "max"].includes(status.subscriptionType) && [undefined, null, "", "none"].includes(status.apiKeySource);
}

export function personalPolicy(diagnostics) {
  const lines = stripVTControlCharacters(diagnostics).split(/\r?\n/).map(s => s.trim()).filter(s => s.startsWith("Managed settings (remote):"));
  return lines.length === 1 && lines[0] === "Managed settings (remote): not fetched — requires an Enterprise or Team subscription";
}

export async function dedicatedConfigDir() {
  const local = process.env.LOCALAPPDATA;
  if (!local || !isAbsolute(local)) throw new SmokeRefusal("Dedicated native profile unavailable.");
  const path = join(local, "AgentConnectorQualification", "ClaudeSubscription", "config");
  const canonical = await realpath(path).catch(() => "");
  if (canonical.toLowerCase() !== path.toLowerCase()) throw new SmokeRefusal("Dedicated native profile missing or redirected.");
  return canonical;
}

// Probe presence only. No policy value, credential store, account identifier or tool output is logged.
const localPolicy = `
$ErrorActionPreference = 'Stop'
$roots = @([Environment]::GetFolderPath('ProgramFiles'), [Environment]::GetFolderPath('CommonApplicationData'))
$paths = @('Registry::HKEY_LOCAL_MACHINE\\SOFTWARE\\Policies\\ClaudeCode', 'Registry::HKEY_CURRENT_USER\\SOFTWARE\\Policies\\ClaudeCode')
foreach ($base in $roots) {
  if (![IO.Path]::IsPathRooted($base)) { throw 'Unknown managed policy location.' }
  foreach ($name in @('managed-settings.json', 'managed-settings.d', 'managed-mcp.json', 'CLAUDE.md', 'rules')) {
    $paths += [IO.Path]::Combine($base, 'ClaudeCode', $name)
  }
}
foreach ($p in $paths) { if (Test-Path -LiteralPath $p -ErrorAction Stop) { Write-Output 'present'; exit 0 } }
Write-Output 'absent'`;

export async function requirePersonalSubscription(exe, env, workspace) {
  const opts = { env, cwd: workspace, windowsHide: true, timeout: 10000, maxBuffer: 128 * 1024 };
  const invoke = promisify(execFile);
  let policy;
  try {
    const ps = join(env.SystemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
    policy = (await invoke(ps, ["-NoProfile", "-NonInteractive", "-Command", localPolicy], opts)).stdout.trim();
  } catch { throw new SmokeRefusal("Local managed policy presence is unavailable."); }
  if (policy !== "absent") throw new SmokeRefusal("Local managed policy is present or unavailable.");
  const flags = ["--restricted", "--setting-sources", "", "--disable-slash-commands", "--settings", JSON.stringify(subscriptionReadSettings(true))];
  let status;
  try { status = JSON.parse((await invoke(exe, [...flags, "auth", "status", "--json"], opts)).stdout); }
  catch { throw new SmokeRefusal("Dedicated subscription is signed out or its status is unavailable."); }
  if (!personalSubscription(status)) throw new SmokeRefusal("Dedicated profile does not report first-party personal subscription authentication.");
  let diagnostics;
  try { const { stdout, stderr } = await invoke(exe, [...flags, "doctor"], opts); diagnostics = stdout + "\n" + stderr; }
  catch { throw new SmokeRefusal("Native policy diagnostics unavailable."); }
  if (!personalPolicy(diagnostics)) throw new SmokeRefusal("Native policy diagnostics did not establish personal-plan ineligibility for remote settings.");
  let plugins;
  try { plugins = JSON.parse((await invoke(exe, [...flags, "plugin", "list", "--json"], opts)).stdout); }
  catch { throw new SmokeRefusal("Native plugin inventory unavailable."); }
  if (!pinnedSubscriptionPlugins(plugins)) throw new SmokeRefusal("Enabled native plugins differ from the qualified profile.");
}
