// Antigravity Desktop's plan usage. Antigravity doesn't share it outside its
// own app; Agent Connector's sidecar, which runs inside Antigravity with the
// address and token Antigravity gives sidecars, asks its language server once
// a minute (RetrieveUserQuotaSummary, the question Antigravity's own app asks)
// and writes the numbers to quota.json in the channel folder
// (antigravity-sidecar/replies.mjs). This reads that file. While Antigravity
// is closed the file stops changing: its numbers are shown as older ones.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { clampPercent, type QuotaReader, type QuotaReading, type QuotaWindow } from "../quotas.ts";

/** Numbers older than this are shown, but said to be old. */
const STALE_MS = 15 * 60_000;

const WINDOWS: Record<string, { name: string; short: string; seconds: number | null }> = {
  hourly: { name: "Hourly limit", short: "Hour", seconds: 3600 },
  daily: { name: "Daily limit", short: "Day", seconds: 86_400 },
  weekly: { name: "Weekly limit", short: "Week", seconds: 7 * 86_400 },
  monthly: { name: "Monthly limit", short: "Month", seconds: null },
};

interface Saved {
  at?: number;
  plan?: string | null;
  error?: string;
  errorAt?: number;
  groups?: Array<{
    name?: string | null;
    buckets?: Array<{ id?: string | null; name?: string | null; window?: string | null; remainingFraction?: number | null; resetTime?: string | null }>;
  }>;
}

/** "Weekly Limit Remaining" → "Weekly limit": the ring shows what's used, not what's left. */
const limitName = (name: string) => {
  const s = name.replace(/\s*remaining\s*$/i, "").trim();
  return s.charAt(0) + s.slice(1).toLowerCase();
};

/** The windows in a saved reading: one per bucket, named with its group when there are several groups. */
export function antigravityWindows(saved: Saved): QuotaWindow[] {
  const groups = Array.isArray(saved.groups) ? saved.groups : [];
  const windows: QuotaWindow[] = [];
  for (const g of groups) {
    for (const b of Array.isArray(g.buckets) ? g.buckets : []) {
      if (typeof b.remainingFraction !== "number" || !Number.isFinite(b.remainingFraction)) continue;
      const kind = WINDOWS[b.window ?? ""];
      const base = b.name ? limitName(b.name) : (kind?.name ?? "Limit");
      const reset = b.resetTime ? Date.parse(b.resetTime) : Number.NaN;
      windows.push({
        id: `${g.name ?? "models"}:${b.id ?? b.window ?? windows.length}`,
        name: groups.length > 1 && g.name ? `${g.name} · ${base}` : base,
        short: kind?.short ?? "Limit",
        usedPercent: clampPercent((1 - b.remainingFraction) * 100),
        resetAt: Number.isFinite(reset) ? reset : null,
        windowSeconds: kind?.seconds ?? null,
      });
    }
  }
  return windows;
}

export const antigravityQuota = (channelDir: string): QuotaReader => ({
  agent: "antigravity",
  everyMs: 30_000, // a local file
  async read(): Promise<QuotaReading | null> {
    const base = { agent: "antigravity", source: "Antigravity, through Agent Connector's sidecar" } as const;
    let saved: Saved;
    try {
      saved = JSON.parse(readFileSync(join(channelDir, "quota.json"), "utf8"));
    } catch {
      // No reading yet: the sidecar isn't installed (show nothing), or hasn't asked yet.
      try {
        readFileSync(join(channelDir, "sidecar.json"));
      } catch {
        return null;
      }
      return { ...base, windows: [], observedAt: null, error: "Antigravity hasn't reported its plan usage yet; open Antigravity to refresh it." };
    }
    const observed = typeof saved.at === "number" ? saved.at : null;
    const windows = antigravityWindows(saved);
    const stale = observed === null || Date.now() - observed > STALE_MS;
    return {
      ...base,
      account: saved.plan ? { plan: saved.plan } : undefined,
      windows,
      observedAt: windows.length ? observed : null,
      notice: !saved.error && observed !== null && !windows.length ? "Antigravity reported no plan limits for this account." : undefined,
      error: saved.error
        ? `Antigravity didn't answer (${saved.error})${windows.length ? "; showing the last numbers it gave" : ""}.`
        : stale
          ? "Showing older numbers: Antigravity isn't open. Open it to refresh them."
          : undefined,
    };
  },
});
