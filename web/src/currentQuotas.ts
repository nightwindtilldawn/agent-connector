import { useEffect, useState } from "react";
import type { QuotaReading } from "./api.ts";

// An idle or disconnected renderer can outlive the account cache or the
// reviewed setup. Drop expiring readings without polling or refreshing providers.
export function currentQuotas(readings: QuotaReading[], failed: boolean, now: number) {
  return readings.filter((q) => q.validUntil === undefined || (!failed && q.observedAt != null && q.observedAt <= now && now < q.validUntil));
}

export function useCurrentQuotas(readings: QuotaReading[] | null, failed = false) {
  const [, update] = useState(0);
  const now = Date.now();
  const current = readings && currentQuotas(readings, failed, now);
  const next = Math.min(...(current ?? []).map((q) => q.validUntil ?? Infinity));
  useEffect(() => {
    if (!Number.isFinite(next)) return;
    const timer = setTimeout(() => update((n) => n + 1), Math.max(0, next - Date.now() + 1));
    return () => clearTimeout(timer);
  }, [next]);
  return current?.length === readings?.length ? readings : current;
}
