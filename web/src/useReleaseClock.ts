import { useState, useEffect } from "react";

/** Retire an expired choice even if a background read fails or the engine is silent. */
export function useReleaseClock(deadlines: number[]) {
  const [tick, refresh] = useState(0);
  const now = Date.now();
  const next = Math.min(...deadlines.filter((at) => Number.isSafeInteger(at) && at > now));
  useEffect(() => {
    if (!Number.isFinite(next)) return;
    const timer = setTimeout(() => refresh(tick + 1), Math.min(2_147_483_647, Math.max(0, next - Date.now())));
    return () => clearTimeout(timer);
  }, [next, tick]);
  return now;
}
