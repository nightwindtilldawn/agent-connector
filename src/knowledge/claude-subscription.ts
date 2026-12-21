import { execFile } from "node:child_process";
import { realpath } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { promisify, stripVTControlCharacters } from "node:util";
import { builtinReadPlugins, restrictedReadSettings } from "./claude-read-launch.ts";

export class SmokeRefusal extends Error {}

const billingStages = { launch: "native launch", bootstrap: "bootstrap", owner: "the owner turn" } as const;

/**
 * The dedicated client has no enforceable included-only route for either turn.
 * Account diagnostics describe a login. Stream events arrive after submission.
 * Neither can establish billing for this execution, even on a qualified build.
 */
export function requireClaudeSubscriptionBilling(stage: keyof typeof billingStages): void {
  throw new SmokeRefusal(
    `Billing cannot be verified before ${billingStages[stage]}. The Claude launcher cannot confirm included usage and exclude paid fallback for this task.`,
  );
}

export function subscriptionOwnerMode(args: readonly string[]): "healthy" | "stop" | "expiry" | null {
  if (args.length !== 1) return null;
  switch (args[0]) {
    case "--run-subscription-owner-task":
      return "healthy";
    case "--run-subscription-owner-stop":
      return "stop";
    case "--run-subscription-owner-expiry":
      return "expiry";
    default:
      return null;
  }
}

// The account, fixed child environment and native auth source establish the provider profile.
// The pinned CLI may omit the extra provider marker. An explicit contradiction closes the gate.
export function personalSubscriptionInit(event: Record<string, unknown>) {
  return event.apiKeySource === "none" && (event.served_by_anthropic === undefined || event.served_by_anthropic === true);
}

export function subscriptionLimitRefusal(info: unknown) {
  if (!info || typeof info !== "object") return "limit-unknown-status";
  const limit = info as Record<string, unknown>;
  if (limit.isUsingOverage === true) return "limit-overage-in-use";
  if (limit.overageEnabled === true) return "limit-overage-enabled";
  if (limit.status === "rejected") return "limit-rejected";
  if (limit.errorCode !== undefined) return "limit-error-reported";
  if (limit.status !== "allowed" && limit.status !== "allowed_warning") return "limit-unknown-status";
  if ((limit.isUsingOverage !== undefined && limit.isUsingOverage !== false) || (limit.overageEnabled !== undefined && limit.overageEnabled !== false))
    return "limit-unknown-overage";
  if (limit.status === "allowed_warning" && limit.overageEnabled !== false) return "limit-warning-unspecified";
}

export function subscriptionLimitAllowsTask(info: unknown) {
  return subscriptionLimitRefusal(info) === undefined;
}
const bundledIds = builtinReadPlugins.map((n) => n + "@builtin");

export function pinnedSubscriptionPlugins(rows: unknown) {
  if (!Array.isArray(rows) || rows.some((p) => typeof p?.enabled !== "boolean")) return false;
  const active = rows.filter((p) => p.enabled);
  return active.length === bundledIds.length && bundledIds.every((id) => active.some((p) => p.id === id));
}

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

export function personalPolicy(diagnostics: string) {
  const lines = stripVTControlCharacters(diagnostics)
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter((s) => s.startsWith("Managed settings (remote):"));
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

export async function requireNoLocalClaudePolicy(env: NodeJS.ProcessEnv, workspace: string, signal?: AbortSignal) {
  const opts = { env, cwd: workspace, windowsHide: true, timeout: 10000, maxBuffer: 128 * 1024, signal };
  const invoke = promisify(execFile);
  let policy: string;
  try {
    if (!env.SystemRoot || !isAbsolute(env.SystemRoot)) throw new Error("Unknown Windows system directory.");
    const ps = join(env.SystemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
    policy = (await invoke(ps, ["-NoProfile", "-NonInteractive", "-Command", localPolicy], opts)).stdout.trim();
  } catch {
    throw new SmokeRefusal("Local managed policy presence is unavailable.");
  }
  if (policy !== "absent") throw new SmokeRefusal("Local managed policy is present or unavailable.");
}

export async function requirePersonalSubscription(exe: string, env: NodeJS.ProcessEnv, workspace: string, signal?: AbortSignal) {
  await requireNoLocalClaudePolicy(env, workspace, signal);
  const opts = { env, cwd: workspace, windowsHide: true, timeout: 10000, maxBuffer: 128 * 1024, signal };
  const invoke = promisify(execFile);
  const flags = ["--restricted", "--setting-sources", "", "--disable-slash-commands", "--settings", JSON.stringify(subscriptionReadSettings(true))];
  let status: unknown;
  try {
    status = JSON.parse((await invoke(exe, [...flags, "auth", "status", "--json"], opts)).stdout);
  } catch {
    throw new SmokeRefusal("Dedicated subscription is signed out or its status is unavailable.");
  }
  if (!personalSubscription(status)) throw new SmokeRefusal("Dedicated profile does not report first-party personal subscription authentication.");
  let diagnostics: string;
  try {
    const { stdout, stderr } = await invoke(exe, [...flags, "doctor"], opts);
    diagnostics = stdout + "\n" + stderr;
  } catch {
    throw new SmokeRefusal("Native policy diagnostics unavailable.");
  }
  if (!personalPolicy(diagnostics)) throw new SmokeRefusal("Native policy diagnostics did not establish personal-plan ineligibility for remote settings.");
  let plugins: unknown;
  try {
    plugins = JSON.parse((await invoke(exe, [...flags, "plugin", "list", "--json"], opts)).stdout);
  } catch {
    throw new SmokeRefusal("Native plugin inventory unavailable.");
  }
  if (!pinnedSubscriptionPlugins(plugins)) throw new SmokeRefusal("Enabled native plugins differ from the qualified profile.");
}
