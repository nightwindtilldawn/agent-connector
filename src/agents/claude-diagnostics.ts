// Dedicated operator route only. No automatic login, profile access or
// fallback to PATH. The two signed-out checks never use a real home.
import { homedir } from "node:os";
import { join } from "node:path";
import { isolatedClaudeEnvironment, subscriptionReadSettings } from "./claude-controls.ts";
import { claudeUsageControl } from "./claude-quota.ts";
import { watchDiagnostics, DiagnosticLifecycle, installationQuery, type DiagnosticCandidate, type DiagnosticOperation } from "../diagnostics.ts";
import { isolatedCheck, withWindowsImage, type WindowsImage, type CheckResult } from "../windows-check.ts";
import type { Db } from "../db.ts";
import { installationFileIdentity } from "../windows-installation.ts";

export const claudeSlot = () => ({ provider: "Claude Code", harness: "claude-native", installation: join(homedir(), ".local", "bin", "claude.exe") });
// The native settings format disables plugins by ID. Deny these built-ins
// explicitly and refuse any remaining active plugin, including new ones.
const disabled = ["agents-md", "flag-gate", "flag", "plugin-authoring", "privacy", "verbs"].map((name) => "cc-plugin-" + name + "@builtin");
const flags = [
  "--restricted",
  "--setting-sources",
  "",
  "--disable-slash-commands",
  "--settings",
  JSON.stringify({ ...subscriptionReadSettings(true), disableAllHooks: true, enabledPlugins: Object.fromEntries(disabled.map((id) => [id, false])) }),
];
export const statusArgs = Object.freeze([...flags, "auth", "status", "--json"]);
export const usageArgs = Object.freeze([
  ...flags,
  "--no-session-persistence",
  "--strict-mcp-config",
  "--mcp-config",
  '{"mcpServers":{}}',
  "--tools",
  "",
  "--permission-mode",
  "dontAsk",
  "--input-format",
  "stream-json",
  "--output-format",
  "stream-json",
  "--verbose",
  "-p",
]);
export const diagnosticEnvironment = (root: string) => ({ ...isolatedClaudeEnvironment(root, process.env.SystemRoot!), CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1" });

const exact = (o: any, names: string) =>
  o && typeof o === "object" && !Array.isArray(o) && Object.keys(o).sort().join(",") === names.split(" ").sort().join(",");

export function signedOutResult(operation: DiagnosticOperation, { code, output }: CheckResult): boolean {
  try {
    if (operation === "account-status") {
      const status = JSON.parse(output);
      return (
        code === 1 &&
        !!exact(status, "loggedIn authMethod apiProvider analyticsDisabled projectsDirectory configDirectory loginExpiresAt forcedLoginMethod") &&
        status.loggedIn === false &&
        status.authMethod === "none" &&
        status.apiProvider === "firstParty" &&
        status.analyticsDisabled === true &&
        status.forcedLoginMethod === "claudeai" &&
        status.loginExpiresAt === null
      );
    }
    if (operation !== "quota-read" || code !== 0) return false;
    const messages = output
      .trim()
      .split(/\r?\n/)
      .map((line) => JSON.parse(line));
    const last = messages.pop();
    if (
      messages.some(
        (m) =>
          !exact(m, "type subtype event uuid session_id written_at") || m.type !== "system" || m.subtype !== "ui_invalidate" || typeof m.event !== "string",
      )
    )
      return false;
    const r = last?.response;
    const data = r?.response;
    const s = data?.session;
    return (
      !!exact(last, "type response") &&
      last.type === "control_response" &&
      exact(r, "subtype request_id response") &&
      r.subtype === "success" &&
      r.request_id === claudeUsageControl().request_id &&
      exact(data, "session subscription_type rate_limits_available rate_limits behaviors") &&
      data.subscription_type === null &&
      data.rate_limits_available === false &&
      data.rate_limits === null &&
      data.behaviors === null &&
      exact(s, "total_cost_usd total_api_duration_ms total_duration_ms total_lines_added total_lines_removed model_usage") &&
      s.total_cost_usd === 0 &&
      s.total_api_duration_ms === 0 &&
      s.total_lines_added === 0 &&
      s.total_lines_removed === 0 &&
      Number.isSafeInteger(s.total_duration_ms) &&
      s.total_duration_ms >= 0 &&
      !!s.model_usage &&
      Object.getPrototypeOf(s.model_usage) === Object.prototype &&
      Object.keys(s.model_usage).length === 0
    );
  } catch {
    return false;
  }
}

export function claudeCandidate(image: WindowsImage, probe = isolatedCheck): DiagnosticCandidate {
  const { exe, identity, sha256, publisher, product, version, current } = image;
  if (exe !== claudeSlot().installation || publisher !== "Anthropic, PBC" || product !== "Claude Code" || !/^\d+\.\d+\.\d+\.0$/.test(version))
    throw Error("Unapproved Claude installation.");
  async function noPlugins(bound: WindowsImage) {
    const { code, output } = await probe(bound, diagnosticEnvironment, [...flags, "plugin", "list", "--json"]);
    if (code !== 0) return false;
    try {
      const rows = JSON.parse(output);
      return (
        Array.isArray(rows) &&
        rows.length > 0 &&
        new Set(rows.map((row) => row.id)).size === rows.length &&
        rows.every((row) => typeof row.id === "string" && /^cc-plugin-[a-z0-9-]+@builtin$/.test(row.id) && row.enabled === false)
      );
    } catch {
      return false;
    }
  }
  let plugins: { lease: string; result: Promise<boolean> } | undefined;
  const check = (operation: DiagnosticOperation, args: readonly string[], input?: string) => ({
    operation,
    contract: JSON.stringify(["claude-control/3", args, input]),
    async run(valid: () => boolean, lease: string) {
      const bound = { ...image, current: () => current() && valid() };
      if (!bound.current()) throw Error("Diagnostic lease withdrawn.");
      if (plugins?.lease !== lease) plugins = { lease, result: noPlugins(bound) };
      if (!(await plugins.result)) return false;
      if (!bound.current()) throw Error("Diagnostic lease withdrawn.");
      const result = await probe(bound, diagnosticEnvironment, [...args], input);
      return signedOutResult(operation, result);
    },
  });
  return {
    profile: {
      ...claudeSlot(),
      id: "dedicated-diagnostics",
      installationIdentity: identity,
      harnessVersion: version.slice(0, -2),
      build: sha256,
      executionEnvironment: "Windows x64 AppContainer",
      configuration: "restricted empty profile/1",
      destination: "offline signed-out native controls",
      disclosure: "no profile, prompt, tools or external network",
    },
    current,
    checks: [check("account-status", statusArgs), check("quota-read", usageArgs, JSON.stringify(claudeUsageControl()))],
  };
}

export async function withClaudeDiagnostics<T>(
  db: Db,
  use: (report: { version: string; status: boolean; quota: boolean }, qualify: () => Promise<{ exe: string; build: { sha256: string } }>) => Promise<T>,
  signal?: AbortSignal,
) {
  const lifecycle = new DiagnosticLifecycle(db);
  const retire = lifecycle.onDiscoveryFailure(installationQuery(claudeSlot()));
  let measured = false;
  try {
    return await withWindowsImage(
      claudeSlot().installation,
      async (image) => {
        signal?.throwIfAborted();
        const candidate = claudeCandidate({ ...image, current: () => !signal?.aborted && image.current() }, (i, env, args, input) =>
          isolatedCheck(i, env, args, input, signal),
        );
        measured = true;
        const verified = await lifecycle.refresh(candidate);
        const qualify = async () => {
          if (!verified("account-status") || !verified("quota-read")) throw Error("Diagnostic evidence unavailable.");
          return { exe: image.exe, build: { sha256: image.sha256 } };
        };
        return use({ version: candidate.profile.harnessVersion, status: verified("account-status"), quota: verified("quota-read") }, qualify);
      },
      signal,
    );
  } catch (error) {
    if (!measured && !signal?.aborted) retire();
    throw error;
  }
}

// Only revisit a slot already measured by the local operator. The standing
// policy covers the two isolated checks only. Never call dedicatedSignals.
export function watchClaudeDiagnostics(db: Db) {
  const location = claudeSlot();
  return watchDiagnostics(
    db,
    installationQuery(location),
    () => installationFileIdentity(location.installation),
    async (signal) => {
      await withClaudeDiagnostics(
        db,
        async (report) => {
          if (!report.status || !report.quota) console.error("[diagnostics] Changed Claude controls require owner review.");
        },
        signal,
      );
    },
  );
}
