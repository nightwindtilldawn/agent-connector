// Claude's plan limits. Rules follow agent-hud-open's
// src/crates/agents/src/claude/{account,usage_record,engine_usage,quota_windows}.rs:
//
// 1. Claude Code's own record of its last usage answer (`cachedUsageUtilization`
//    in .claude.json), while it is under a minute old: that is what the engine
//    would answer, so no engine is started for it.
// 2. Otherwise Claude Code's engine is asked (`claude -p` with stream-json,
//    control request `get_usage`). No model turn runs and no tokens are spent.
// 3. When that fails, the record stands in (up to 30 days old), with the error.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { config } from "../config.ts";
import { clampPercent, findExecutable, startJsonProcess, type JsonProcess, type QuotaReader, type QuotaReading, type QuotaWindow } from "../quotas.ts";

const FRESH_MS = 60_000;
const KEPT_MS = 30 * 86_400_000;

/** Claude Code's global settings: in CLAUDE_CONFIG_DIR when set, else the home folder. */
export const claudeJsonPath = () => join(process.env.CLAUDE_CONFIG_DIR ?? homedir(), ".claude.json");

function readClaudeJson(): any {
  try {
    return JSON.parse(readFileSync(claudeJsonPath(), "utf8"));
  } catch {
    return {};
  }
}

const capital = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

function window(object: any, valueKey: string): { percent: number; reset: number | null } | null {
  const percent = object?.[valueKey];
  if (typeof percent !== "number" || !Number.isFinite(percent)) return null;
  const reset = typeof object.resets_at === "string" ? Date.parse(object.resets_at) : NaN;
  return { percent: clampPercent(percent), reset: Number.isFinite(reset) ? reset : null };
}

/** Separate provider periods and scoped readings. Never infer a model or a
 * duration from a subscription name. A scoped reading alone is display-only. */
export function claudeWindows(limits: any): QuotaWindow[] | null {
  const session = window(limits?.five_hour, "utilization");
  const week = window(limits?.seven_day, "utilization");
  const out: QuotaWindow[] = [];
  if (session)
    out.push({ id: "session", name: "Current session · 5h", short: "5h", usedPercent: session.percent, resetAt: session.reset, windowSeconds: 5 * 3600 });
  if (week) out.push({ id: "weekly", name: "Weekly · All models", short: "Week", usedPercent: week.percent, resetAt: week.reset, windowSeconds: 7 * 86400 });

  const scopes: { id: string; title: string; percent: number; reset: number | null }[] = [];
  // The suffix identifies the scope, which need not be a model.
  for (const [key, raw] of Object.entries(limits ?? {})) {
    const scope = /^seven_day_([a-z0-9][a-z0-9_-]*)$/i.exec(key)?.[1];
    const value = scope && window(raw, "utilization");
    if (scope && value) scopes.push({ id: scope, title: capital(scope.replaceAll("_", " ")), ...value });
  }
  const text = (value: unknown) => (typeof value === "string" ? value.trim() : "");
  for (const row of Array.isArray(limits?.limits) ? limits.limits : []) {
    if (row?.kind !== "weekly_scoped") continue;
    const model = row.scope?.model;
    const id = text(model?.id);
    const title = text(model?.display_name) || id;
    const value = window(row, "percent");
    if (title && value) scopes.push({ id: id || title.toLowerCase(), title, ...value });
  }
  // Assign the same keys and distinguish same-name models even when the order changes.
  const seen = new Set<string>();
  for (const s of scopes.sort(
    (a, b) => a.id.localeCompare(b.id) || a.title.localeCompare(b.title) || b.percent - a.percent || (a.reset ?? 0) - (b.reset ?? 0),
  )) {
    let key = s.id;
    let ordinal = 1;
    while (seen.has(key)) key = s.id + " (" + ++ordinal + ")";
    seen.add(key);
    const repeated = scopes.some((other) => other !== s && other.title === s.title);
    const name = repeated || ordinal > 1 ? s.title + " · " + key : s.title;
    out.push({ id: "weekly-" + key, name: "Weekly · " + name, short: name, usedPercent: s.percent, resetAt: s.reset, windowSeconds: 7 * 86400 });
  }
  return out.length ? out : null;
}

/** The plan in the account's words: "Pro", "Max 5x"… */
export function claudePlan(profile: any, reported?: string): string | undefined {
  const type = String(profile?.organizationType ?? "").replace(/^claude_/, "") || reported;
  if (!type) return undefined;
  const tier = String(profile?.userRateLimitTier ?? profile?.organizationRateLimitTier ?? "");
  const times = type === "max" && /max_(\d+x)/.exec(tier)?.[1];
  if (times) return `Max ${times}`;
  return capital(type);
}

/** Claude Code's own record, when it is of the account the same file is signed in to. */
export function claudeRecord(claudeJson: any, now = Date.now()): { fetchedAt: number; windows: QuotaWindow[] } | null {
  const record = claudeJson?.cachedUsageUtilization;
  const account = claudeJson?.oauthAccount?.accountUuid;
  if (!account || record?.accountUuid !== account || typeof record?.utilization !== "object" || !record.utilization) return null;
  const fetchedAt = Number(record.fetchedAtMs);
  if (!Number.isFinite(fetchedAt) || fetchedAt <= 0 || now - fetchedAt < 0 || now - fetchedAt >= KEPT_MS) return null;
  const windows = claudeWindows(record.utilization);
  return windows ? { fetchedAt, windows } : null;
}

function account(claudeJson: any, reported?: string) {
  const p = claudeJson?.oauthAccount;
  return { label: p?.emailAddress, plan: claudePlan(p, reported) };
}

/** Settings for the engine started to ask: no hooks (the approval hook must not see it). */
function quietSettings(): string {
  const path = join(config.dataDir, "claude-quiet-settings.json");
  if (!existsSync(path)) {
    mkdirSync(config.dataDir, { recursive: true });
    writeFileSync(path, JSON.stringify({ disableAllHooks: true }));
  }
  return path;
}

/** Control only. No user turn, cached reading or account inference. */
export function claudeUsageControl() {
  return { type: "control_request", request_id: "agent-connector-usage", request: { subtype: "get_usage", skip_behaviors: true } };
}
export async function requestClaudeUsage(engine: JsonProcess) {
  engine.send(claudeUsageControl());
  return engine.next((x) => x?.type === "control_response" && x.response?.request_id === "agent-connector-usage", Date.now() + 40_000);
}

/** Asks Claude Code's engine for the usage. `command` is overridable for tests. */
export async function claudeFromEngine(command: string[]): Promise<QuotaReading> {
  const base = { agent: "claude", source: "Claude Code engine" } as const;
  const engine = startJsonProcess(
    command,
    ["-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose", "--settings", quietSettings()],
    {
      env: { CLAUDE_CODE_ENTRYPOINT: "agent-connector" },
      // Plan limits are the claude.ai login's. An API key in the engine's own
      // environment (a terminal that set it) would hide that login.
      unset: ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN"],
      cwd: config.dataDir,
    },
  );
  try {
    const before = readClaudeJson().oauthAccount?.accountUuid;
    const m = await requestClaudeUsage(engine);
    if (!m) throw new Error(`Claude Code engine gave no usage answer${engine.stderr() ? `: ${engine.stderr().slice(0, 200)}` : " within 40 s"}`);
    if (m.response?.subtype === "error") throw new Error(`Claude Code engine: ${m.response.error ?? "unknown error"}`);
    const payload = m.response?.response;
    if (typeof payload !== "object" || !payload) throw new Error("Claude Code engine: empty usage answer");
    const after = readClaudeJson();
    if (before !== after.oauthAccount?.accountUuid) throw new Error("The Claude account changed during the read; trying again shortly.");
    if (payload.rate_limits_available !== true) {
      return { ...base, windows: [], observedAt: Date.now(), notice: "No plan limits for this login (API key or another platform)." };
    }
    const windows = claudeWindows(payload.rate_limits);
    if (!windows) throw new Error("Couldn't read the Claude quota this time; trying again shortly.");
    // No cached plan or log fallback supplies task billing evidence.
    const extra = payload.rate_limits?.extra_usage?.is_enabled;
    return {
      ...base,
      account: account(after, payload.subscription_type),
      windows,
      observedAt: Date.now(),
      accountSignal:
        m.response.subtype === "success" &&
        typeof before === "string" &&
        before.length > 0 &&
        typeof extra === "boolean" &&
        windows.some((w) => w.id === "session" || w.id === "weekly")
          ? extra
            ? "extraOn"
            : "extraOff"
          : undefined,
    };
  } finally {
    engine.close();
  }
}

export const claudeQuota = (command?: string[]): QuotaReader => ({
  agent: "claude",
  everyMs: 4 * 60_000,
  async read() {
    const json = readClaudeJson();
    const record = claudeRecord(json);
    if (record && Date.now() - record.fetchedAt < FRESH_MS) {
      return { agent: "claude", account: account(json), windows: record.windows, observedAt: record.fetchedAt, source: "Claude Code's own record" };
    }
    const exe = command ?? (findExecutable("claude") ? [findExecutable("claude")!] : null);
    if (!exe) {
      return record
        ? {
            agent: "claude",
            account: account(json),
            windows: record.windows,
            observedAt: record.fetchedAt,
            source: "Claude Code's own record",
            error: "Claude Code (the claude command) isn't on PATH.",
          }
        : null;
    }
    try {
      return await claudeFromEngine(exe);
    } catch (error) {
      const message = String((error as Error).message ?? error);
      const kept = claudeRecord(readClaudeJson());
      return kept
        ? { agent: "claude", account: account(json), windows: kept.windows, observedAt: kept.fetchedAt, source: "Claude Code's own record", error: message }
        : { agent: "claude", windows: [], observedAt: null, source: "Claude Code engine", error: message };
    }
  },
});
