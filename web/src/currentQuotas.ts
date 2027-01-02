import { useReleaseClock } from "./useReleaseClock.ts";
import type { QuotaReading } from "./api.ts";

// An idle or disconnected renderer can outlive the account cache or the
// reviewed setup. Drop expiring readings without polling or refreshing providers.
export function currentQuotas(readings: QuotaReading[], failed: boolean, now: number) {
  const result: QuotaReading[] = [];
  for (const q of readings) {
    if (q.validUntil !== undefined && (failed || q.observedAt == null || q.observedAt > now || now >= q.validUntil)) continue;
    // Preserve provenance until hard expiry. A stale cached window must never
    // feed a ring, an alert threshold, or another provider's limit list.
    if (q.freshUntil !== undefined && now >= q.freshUntil && q.windows.length) {
      result.push({ ...q, lastUsedPercent: q.windows[0].usedPercent, windows: [], notice: q.staleNotice ?? "Reading out of date." });
    } else result.push(q);
  }
  return result;
}

export function useCurrentQuotas(readings: QuotaReading[] | null, failed = false) {
  const deadlines = (readings ?? []).flatMap((q) => [q.freshUntil ?? Infinity, q.validUntil ?? Infinity]);
  const now = useReleaseClock(deadlines);
  const current = readings && currentQuotas(readings, failed, now);
  return current && current.length === readings?.length && current.every((q, i) => q === readings[i]) ? readings : current;
}
