import { createContext, useEffect, useState, useCallback } from "react";
import type { Spending } from "../../src/api-routes/provider-catalog.ts";
import { setupProviders, type SetupProvider } from "../../src/api-routes/provider-catalog.ts";
import { readIntegrations } from "./integration-list.ts";
import { providers } from "./settings-routes.ts";

export type Route = (typeof setupProviders)[number];
export const apiLabel = (provider: Route) => (provider.id === "xai-api" ? "xAI" : provider.name) + " API";
const usd = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" });
export const money = (cents: number) => usd.format(cents / 100);
export const measured = (micros: number) => "$" + (micros / 1000000).toFixed(6).replace(/(\.\d\d\d*?)0+$/, "$1");
export const monthName = (month: string) => new Date(month + "-01T00:00Z").toLocaleDateString("en-US", { month: "long", year: "numeric", timeZone: "UTC" });
export function shortcuts() {
  const ids = readIntegrations() ?? providers.map(([id]) => id);
  return ids.flatMap((id) => setupProviders.filter((p) => p.agent === id));
}
export function figures(data: Spending | undefined) {
  const limits = data?.limits === "unavailable" ? null : data?.limits;
  const ledger = data?.ledger === "unavailable" ? null : data?.ledger;
  const account = !data ? "Unavailable" : data.limits === "unavailable" ? "Setup unavailable" : limits?.saved ? "Key saved · Unverified" : "No key saved";
  const total = !data
    ? "Unavailable"
    : ledger
      ? money(ledger.counted)
      : data?.ledger === null
        ? "No records"
        : data?.ledger === "unavailable"
          ? "Ledger unavailable"
          : "Setup only";
  return { account, limits, ledger, total, summary: total + (limits ? (ledger ? " of " : " · Budget ") + money(limits.monthlyCents) : "") };
}
export function useSpending(enabled: boolean, open: (id: SetupProvider) => void) {
  const [rows, show] = useState<Spending[] | null>();
  const [refreshing, waiting] = useState(false);
  const [generation, advance] = useState(0);
  const refresh = useCallback(() => advance((n) => n + 1), []);
  const read = typeof window !== "undefined" && window.agentConnector?.apiSpending;
  // biome-ignore lint/correctness/useExhaustiveDependencies: a refresh invalidates any older pending read.
  useEffect(() => {
    if (!enabled || !read) {
      show(undefined);
      waiting(false);
      return;
    }
    // Keep controls and their state mounted while the private worker rereads the ledger.
    waiting(true);
    let current = true;
    read()
      .catch(() => null)
      .then((value) => {
        if (current) {
          show(value);
          waiting(false);
        }
      });
    const tomorrow = new Date();
    tomorrow.setUTCHours(24, 0, 1, 0);
    const timer = setTimeout(refresh, tomorrow.getTime() - Date.now());
    return () => {
      current = false;
      clearTimeout(timer);
    };
  }, [enabled, read, generation, refresh]);
  return { open, refresh, rows, refreshing, loading: !!read && rows === undefined };
}
export const SpendingContext = createContext<ReturnType<typeof useSpending>>({
  open: () => {},
  refresh: () => {},
  rows: null,
  refreshing: false,
  loading: false,
});
