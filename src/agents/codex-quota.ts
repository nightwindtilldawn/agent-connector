// Codex's plan limits. Rules follow agent-hud-open's
// src/crates/agents/src/codex/{account,limits,session_limits}.rs:
//
// 1. Codex's own app-server (`codex app-server --listen stdio://`, JSON-RPC:
//    account/rateLimits/read and account/read).
// 2. Otherwise the windows Codex's sessions last recorded: each call's
//    `token_count` event carries `rate_limits`.
//
// Codex isn't installed on the machine this was written on: written from the
// reference, untested on real data.
import { closeSync, openSync, readSync, statSync } from "node:fs";
import { basename, join } from "node:path";
import { config } from "../config.ts";
import { findFiles } from "../files.ts";
import { codexExecutable } from "./codex-hook-review.ts";
import { clampPercent, startJsonProcess, type QuotaReader, type QuotaReading, type QuotaWindow } from "../quotas.ts";

function period(minutes: unknown): { short: string; name: string } | null {
  const m = Number(minutes);
  if (!Number.isFinite(m) || m <= 0) return null;
  if (Math.abs(m - 300) < 30) return { short: "5h", name: "5-hour limit" };
  if (Math.abs(m - 10080) < 600) return { short: "Week", name: "Weekly limit" };
  if (m % 1440 === 0) return { short: `${m / 1440}d`, name: `${m / 1440}-day limit` };
  if (m % 60 === 0) return { short: `${m / 60}h`, name: `${m / 60}-hour limit` };
  return { short: `${m}m`, name: `${m}-minute limit` };
}

/**
 * The windows of an app-server `account/rateLimits/read` result (camelCase:
 * rateLimitsByLimitId, or one rateLimits bucket). The `codex` bucket first.
 */
export function codexWindows(limits: any): { windows: QuotaWindow[]; plan?: string } {
  const byId = limits?.rateLimitsByLimitId;
  let buckets: Array<[string, any]> =
    byId && typeof byId === "object"
      ? Object.entries(byId)
      : limits?.rateLimits && typeof limits.rateLimits === "object"
        ? [[String(limits.rateLimits.limitId ?? "codex"), limits.rateLimits]]
        : [];
  buckets = buckets.sort(([a], [b]) => (a === "codex" ? -1 : b === "codex" ? 1 : a.localeCompare(b)));
  const windows: QuotaWindow[] = [];
  let plan: string | undefined;
  for (const [id, bucket] of buckets) {
    plan ??= typeof bucket?.planType === "string" ? bucket.planType : undefined;
    const label = id === "codex" ? "" : String(bucket?.limitName ?? id);
    for (const slot of ["primary", "secondary"] as const) {
      const w = bucket?.[slot];
      const used = Number(w?.usedPercent);
      if (!w || !Number.isFinite(used)) continue;
      const p = period(w.windowDurationMins) ?? {
        short: slot === "primary" ? "Usage" : "Secondary",
        name: slot === "primary" ? "Usage limit" : "Secondary limit",
      };
      const resets = Number(w.resetsAt);
      windows.push({
        id: `${id}:${slot}`,
        name: label ? `${label} · ${p.name}` : p.name,
        short: label ? `${label} ${p.short}` : p.short,
        usedPercent: clampPercent(used),
        resetAt: Number.isFinite(resets) && resets > 0 ? resets * 1000 : null,
        windowSeconds: Number(w.windowDurationMins) > 0 ? Number(w.windowDurationMins) * 60 : null,
      });
    }
  }
  return { windows, plan };
}

/** A rollout's `rate_limits` (snake_case) as the app-server's bucket. */
export function rolloutBucket(limits: any) {
  const w = (x: any) => (x && typeof x === "object" ? { usedPercent: x.used_percent, windowDurationMins: x.window_minutes, resetsAt: x.resets_at } : undefined);
  return {
    rateLimits: {
      limitId: limits?.limit_id ?? "codex",
      limitName: limits?.limit_name,
      primary: w(limits?.primary),
      secondary: w(limits?.secondary),
      planType: limits?.plan_type,
    },
  };
}

/** The end of a file, as text (the latest call is there). */
function tail(path: string, bytes = 256 * 1024): string {
  const size = statSync(path).size;
  const fd = openSync(path, "r");
  try {
    const length = Math.min(size, bytes);
    const buf = Buffer.alloc(length);
    readSync(fd, buf, 0, length, size - length);
    return buf.toString("utf8");
  } finally {
    closeSync(fd);
  }
}

/** The latest rate limits one rollout recorded, or null. */
function latestInLog(path: string): QuotaReading | null {
  const lines = tail(path).split("\n").reverse();
  for (const line of lines) {
    if (!line.includes('"token_count"') || !line.includes('"rate_limits"')) continue;
    try {
      const v = JSON.parse(line);
      const limits = v?.payload?.rate_limits;
      if (!limits?.primary && !limits?.secondary) continue;
      const { windows, plan } = codexWindows(rolloutBucket(limits));
      if (!windows.length) continue;
      const at = Date.parse(v.timestamp);
      return { agent: "codex", account: { plan }, windows, observedAt: Number.isFinite(at) ? at : null, source: "Codex's last session" };
    } catch {} // a line cut mid-write: try the one before
  }
  return null;
}

/** The rate limits the newest Codex call recorded, in any recent session, with when. */
export function codexFromSessions(home = config.codexHome): QuotaReading | null {
  const logs = findFiles(join(home, "sessions"), (n) => n.startsWith("rollout-") && n.endsWith(".jsonl"))
    // Recent sessions by the start time in the name (rollout-2026-11-28T19-41-56-…):
    // Windows doesn't move the modified time of a log Codex keeps open.
    .map((path) => ({ path, name: basename(path) }))
    .sort((a, b) => b.name.localeCompare(a.name))
    .slice(0, 8);
  // A session started earlier can still be running and have the newer call,
  // so every recent log is read and the latest event wins.
  let best: QuotaReading | null = null;
  for (const { path } of logs) {
    const r = latestInLog(path);
    if (r && (!best || (r.observedAt ?? -Infinity) > (best.observedAt ?? -Infinity))) best = r;
  }
  return best;
}

/** A wallet snapshot cannot say which submission, if any, used credits. */
export function codexAccountSignal(limits: any): QuotaReading["accountSignal"] {
  const single = limits?.rateLimits;
  const buckets = [limits?.rateLimitsByLimitId?.codex, single?.limitId === "codex" ? single : undefined].filter(Boolean);
  const signals = new Set<QuotaReading["accountSignal"]>();
  for (const bucket of buckets) {
    const c = bucket.credits;
    if (typeof c?.hasCredits !== "boolean" || typeof c.unlimited !== "boolean") return undefined;
    if (c.balance != null && (typeof c.balance !== "string" || !/^\d+(\.\d+)?$/.test(c.balance) || (!c.unlimited && /[1-9]/.test(c.balance) !== c.hasCredits)))
      return undefined;
    signals.add(c.unlimited ? "unlimited" : c.hasCredits ? "credits" : "noCredits");
  }
  return signals.size === 1 ? [...signals][0] : undefined;
}

/** Asks Codex's app-server. `command` is overridable for tests. */
export async function codexFromAppServer(command: string[]): Promise<QuotaReading> {
  const server = startJsonProcess(command, ["app-server", "--listen", "stdio://"], { env: { CODEX_HOME: config.codexHome } });
  try {
    const deadline = Date.now() + 30_000;
    server.send({ id: 1, method: "initialize", params: { clientInfo: { name: "agent_connector", title: "Agent Connector", version: "0.1.0" } } });
    const init = await server.next((m) => m?.id === 1, deadline);
    if (!init) throw new Error(`Codex app-server didn't start${server.stderr() ? `: ${server.stderr().slice(0, 200)}` : ""}`);
    if (init.error) throw new Error(`Codex: ${init.error.message ?? "app-server error"}`);
    server.send({ method: "initialized" });
    server.send({ id: 2, method: "account/rateLimits/read" });
    server.send({ id: 3, method: "account/read", params: {} });
    let limits: any, accountResult: any, refused: string | undefined;
    for (let i = 0; i < 2; i++) {
      const m = await server.next((x) => x?.id === 2 || x?.id === 3, deadline);
      if (!m) break;
      if (m.id === 2) m.error ? (refused = String(m.error.message ?? "app-server error")) : (limits = m.result);
      else accountResult = m.result;
    }
    const acct = accountResult?.account;
    if (!limits) {
      if (accountResult?.requiresOpenaiAuth === true && !acct) throw new Error("Codex isn't signed in. Run codex login with ChatGPT to read its quota.");
      if (acct && acct.type && acct.type !== "chatgpt") {
        return {
          agent: "codex",
          windows: [],
          observedAt: Date.now(),
          source: "Codex app-server",
          ...(acct.type === "apiKey" && { accountSignal: "api" as const }),
          notice: "No plan limits for this login.",
        };
      }
      throw new Error(`Codex: ${refused ?? "no quota answer within 30 s"}`);
    }
    const { windows, plan } = codexWindows(limits);
    return {
      agent: "codex",
      account: { label: acct?.email, plan: plan ?? acct?.planType },
      accountSignal: acct?.type === "chatgpt" ? codexAccountSignal(limits) : undefined,
      windows,
      observedAt: Date.now(),
      source: "Codex app-server",
      notice: windows.length ? undefined : "Codex returned no quota windows for its current login.",
    };
  } finally {
    server.close();
  }
}

export const codexQuota = (command?: string[]): QuotaReader => ({
  agent: "codex",
  everyMs: 4 * 60_000,
  async read() {
    const discovered = command ? null : codexExecutable();
    const exe = command ?? (discovered ? [discovered] : null);
    if (!exe) return codexFromSessions(); // null when Codex has never run here
    try {
      return await codexFromAppServer(exe);
    } catch (error) {
      const recorded = codexFromSessions();
      const message = String((error as Error).message ?? error);
      return recorded ? { ...recorded, error: message } : { agent: "codex", windows: [], observedAt: null, source: "Codex app-server", error: message };
    }
  },
});
