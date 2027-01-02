import { CURSOR_AGENT, cursorCacheLifetime, cursorStaleNotice } from "../../src/grok-usage.ts";
import { useReleaseClock } from "./useReleaseClock.ts";
import type { QuotaReading } from "./api.ts";

// Older engines only sent validUntil. Use the observation time for both
// immediate display and the idle timer, respecting any earlier server cutoff.
function freshUntil(q: QuotaReading) {
  if (q.agent !== CURSOR_AGENT || !q.windows.length) return q.freshUntil;
  if (q.observedAt == null) return;
  return Math.min(q.observedAt + cursorCacheLifetime, q.windows[0].resetAt ?? Infinity, q.freshUntil ?? Infinity);
}

// An idle or disconnected renderer can outlive the account cache or the
// reviewed setup. Drop expiring readings without polling or refreshing providers.
export function currentQuotas(readings: QuotaReading[], failed: boolean, now: number) {
  const result: QuotaReading[] = [];
  for (const q of readings) {
    if (q.agent === CURSOR_AGENT && q.windows.length && (!Number.isSafeInteger(q.validUntil) || !Number.isSafeInteger(q.observedAt))) continue;
    if (q.validUntil !== undefined && (failed || q.observedAt == null || q.observedAt > now || now >= q.validUntil)) continue;
    // Preserve provenance until hard expiry. A stale cached window must never
    // feed a ring, an alert threshold, or another provider's limit list.
    const deadline = freshUntil(q);
    if (deadline !== undefined && now >= deadline && q.windows.length) {
      const notice = q.staleNotice ?? (q.agent === CURSOR_AGENT ? cursorStaleNotice : "Reading out of date.");
      result.push({ ...q, freshUntil: deadline, lastUsedPercent: q.windows[0].usedPercent, windows: [], notice });
    } else result.push(deadline === q.freshUntil ? q : { ...q, freshUntil: deadline });
  }
  return result;
}

export function useCurrentQuotas(readings: QuotaReading[] | null, failed = false) {
  const deadlines = (readings ?? []).flatMap((q) => [freshUntil(q) ?? Infinity, q.validUntil ?? Infinity]);
  const now = useReleaseClock(deadlines);
  const current = readings && currentQuotas(readings, failed, now);
  return current && current.length === readings?.length && current.every((q, i) => q === readings[i]) ? readings : current;
}
