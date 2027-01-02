import { useEffect, useState } from "react";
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
      result.push({ ...q, windows: [], notice: q.staleNotice ?? "Reading out of date." });
    } else result.push(q);
  }
  return result;
}

export function useCurrentQuotas(readings: QuotaReading[] | null, failed = false) {
  const [, update] = useState(0);
  const now = Date.now();
  const current = readings && currentQuotas(readings, failed, now);
  const next = Math.min(...(current ?? []).map((q) => (q.freshUntil !== undefined && q.freshUntil > now ? q.freshUntil : (q.validUntil ?? Infinity))));
  useEffect(() => {
    if (!Number.isFinite(next)) return;
    const timer = setTimeout(() => update((n) => n + 1), Math.max(0, next - Date.now() + 1));
    return () => clearTimeout(timer);
  }, [next]);
  return current && current.length === readings?.length && current.every((q, i) => q === readings[i]) ? readings : current;
}
