// Money in the toolbar and its popover: amounts in the currency the provider
// reports, each ring measured in one currency against that currency's own
// reference, and conversion only as an approximate, dated extra. Nothing here
// adds currencies together or decides which wallet a provider charges first.
import type { Balance, FxRates, QuotaReading } from "./api.ts";

/** "¥12.34", "$5.00", "€3.10", in the reader's locale; an unknown code as "12.34 XYZ". */
export function formatMoney(amount: number, currency: string, locale?: string): string {
  try {
    return new Intl.NumberFormat(locale, { style: "currency", currency, currencyDisplay: "narrowSymbol" }).format(amount);
  } catch {
    return `${amount.toFixed(2)} ${currency}`;
  }
}

/** The currencies an account reports, in the provider's order. */
export const currenciesOf = (q: QuotaReading): string[] => [...new Set((q.balances ?? []).map((b) => b.currency))];

export interface ToolbarBalance {
  currency: string;
  /** Pools in this currency (topped-up, granted…), each with its own reference. */
  pools: Balance[];
  amount: number;
  reference: number;
  /** amount / reference, 0–1; null when there is no reference to measure against. */
  ratio: number | null;
  /** The chosen currency isn't in this reading: shown as such, never swapped for another. */
  missing: boolean;
}

/**
 * What an account's ring shows: the balance in the kept toolbar currency over
 * that currency's reference. Pools in the same currency add up (same money,
 * same unit); other currencies never do. Without a kept choice (the engine
 * hasn't seen a reading yet) the first funded currency is shown.
 */
export function toolbarBalance(q: QuotaReading): ToolbarBalance | null {
  const all = q.balances ?? [];
  if (!all.length) return null;
  const currency = q.toolbarCurrency ?? (all.find((b) => b.amount > 0) ?? all[0]).currency;
  const pools = all.filter((b) => b.currency === currency);
  const amount = pools.reduce((s, b) => s + b.amount, 0);
  const reference = pools.reduce((s, b) => s + (b.reference?.amount ?? Math.max(0, b.amount)), 0);
  const ratio = reference > 0 ? Math.max(0, Math.min(1, amount / reference)) : null;
  return { currency, pools, amount, reference, ratio, missing: !pools.length };
}

/** A local day, "2026-12-04", `back` days before `at`. */
export function dayOf(at: number, back = 0): string {
  const d = new Date(at);
  d.setDate(d.getDate() - back);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

export interface Spending {
  currency: string;
  today: number;
  week: number;
  month: number;
  /** Each day's decrease, for converting at that day's rate. */
  days: Array<{ day: string; amount: number }>;
}

/** Observed decreases per currency: today, the last 7 and the last 30 days (today included). */
export function spendingByCurrency(balances: Balance[], now = Date.now()): Spending[] {
  const today = dayOf(now);
  const week = dayOf(now, 6);
  const month = dayOf(now, 29);
  const out = new Map<string, Spending>();
  for (const b of balances) {
    for (const s of b.spent ?? []) {
      if (s.day < month) continue;
      const c = out.get(b.currency) ?? { currency: b.currency, today: 0, week: 0, month: 0, days: [] };
      if (s.day === today) c.today += s.amount;
      if (s.day >= week) c.week += s.amount;
      c.month += s.amount;
      c.days.push(s);
      out.set(b.currency, c);
    }
  }
  return [...out.values()];
}

/** The ECB day used for a day: that day, or the last working day before it (within a week). */
export function rateDay(rates: FxRates["rates"], day: string): string | null {
  let best: string | null = null;
  for (const d of Object.keys(rates)) if (d <= day && (!best || d > best)) best = d;
  if (!best) return null;
  const gap = (Date.parse(day) - Date.parse(best)) / 86_400_000;
  return gap <= 7 ? best : null;
}

/** `amount` in `from`, approximately in `to`, at the ECB rate for `day`; null without a rate for both. */
export function convertOn(rates: FxRates["rates"], amount: number, from: string, to: string, day: string): { value: number; rateDay: string } | null {
  if (from === to) return { value: amount, rateDay: day };
  const d = rateDay(rates, day);
  const a = d ? rates[d][from] : undefined;
  const b = d ? rates[d][to] : undefined;
  if (!d || !a || !b) return null;
  return { value: (amount / a) * b, rateDay: d };
}

/** Each day's spending at its own day's rate; null when any day has no rate. The latest rate day used comes back too. */
export function convertDays(
  rates: FxRates["rates"],
  days: Array<{ day: string; amount: number }>,
  from: string,
  to: string,
  since: string,
): { value: number; latest: string | null } | null {
  let value = 0;
  let latest: string | null = null;
  for (const d of days) {
    if (d.day < since) continue;
    const c = convertOn(rates, d.amount, from, to, d.day);
    if (!c) return null;
    value += c.value;
    if (!latest || c.rateDay > latest) latest = c.rateDay;
  }
  return { value, latest };
}

/**
 * Balances worth a line in a compact list: every non-empty pool, and every
 * pool in the toolbar currency even when empty. The Platform lists an empty
 * wallet per unused currency; the popover still shows them all.
 */
export function shownBalances(q: QuotaReading): Balance[] {
  const toolbar = toolbarBalance(q)?.currency;
  return (q.balances ?? []).filter((b) => b.amount !== 0 || b.currency === toolbar);
}
