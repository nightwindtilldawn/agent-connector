// Cursor (Grok Build) usage keeps each event's original ledger agent. Display
// projections move historical Grok CLI Build models onto Cursor so the token
// amount is visible again, without rewriting stored rows or mixing Bot usage.

import type { NativeReleaseView } from "./api-types.ts";

export const CURSOR_AGENT = "grok-acp";
/** Cursor's cloud agents, in ledger keys and as an origin (src/agents/cursor-cloud-usage.ts). */
export const CURSOR_CLOUD = "cursor-cloud";
/** Model calls Cursor's desktop host logs on this computer, likewise (src/agents/grok-token-ring.ts). */
export const CURSOR_LOG = "cursor-log";

// A locally cached percentage loses its usefulness well before the account
// evidence expires. Reopening Settings must not restart this interval.
export const cursorCacheLifetime = 15 * 60_000;
export const cursorStaleNotice = "Open Grok Bot to update this cache. For current limits, check Plan & Usage in Cursor.";

/** Display only. Never insert this projection into quota history, billing or the registry. */
export function cursorQuota(reading: NonNullable<NativeReleaseView["weeklyAllowance"]>, now = Date.now()) {
  const { observedAt, validUntil, historyUntil = validUntil, usedPercent, resetAt } = reading;
  const freshUntil = Math.min(validUntil, historyUntil, resetAt, observedAt + cursorCacheLifetime);
  const stale = now >= freshUntil;

  return {
    agent: CURSOR_AGENT,
    observedAt,
    validUntil: historyUntil,
    freshUntil,
    staleNotice: cursorStaleNotice,
    ...(stale ? { lastUsedPercent: usedPercent } : {}),
    source: "Grok Bot cache",
    notice: stale ? cursorStaleNotice : "Shared across Grok apps for included models.",
    windows: stale ? [] : [{ id: "weekly", name: "Shared weekly", short: "Week", usedPercent, resetAt, windowSeconds: 604800 }],
  };
}

/** Grok CLI recorded Build turns under models such as grok-4.7-build. */
export function isBuildCliModel(model: string) {
  return /^grok-[0-9][a-zA-Z0-9._-]*-build$/.test(model);
}

export function displayUsageAgent(agent: string, model: string) {
  return agent === "grok" && isBuildCliModel(model) ? CURSOR_AGENT : agent;
}

export function usageOrigin(agent: string, model: string, key = "") {
  if (agent === "grok" && isBuildCliModel(model)) return "grok";
  if (key.startsWith("grok-native:")) return "grok-native";
  if (key.startsWith(CURSOR_CLOUD + ":")) return CURSOR_CLOUD;
  if (key.startsWith(CURSOR_LOG + ":")) return CURSOR_LOG;
  return agent;
}

export function originLabel(origin: string | undefined) {
  if (origin === "grok") return "CLI transcript";
  if (origin === "grok-native") return "Host usage file";
  if (origin === CURSOR_AGENT) return "Managed session";
  if (origin === CURSOR_CLOUD) return "Cloud agent";
  if (origin === CURSOR_LOG) return "Desktop session";
  return undefined;
}
