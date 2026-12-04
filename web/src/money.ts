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
  /** Listed balance in this currency, all its pools together (topped-up, granted…). */
  amount: number;
  /** The references of every pool counted in this currency, listed or not. */
  reference: number;
  /** amount / reference, 0–1; null when there is no reference, or no pool in this currency is listed now. */
  ratio: number | null;
  /** The chosen currency isn't in this reading: shown as such, never swapped for another. */
  missing: boolean;
  /** Pools in this currency that weren't listed in the latest reading and still count: the ring is then a lower bound. */
  unreported: number;
}

/**
 * What an account's ring shows: the listed balance in the kept toolbar currency
 * over the references of every pool in that currency the account has had. A
 * pool that stops being listed keeps its reference (and adds nothing), so its
 * disappearance can't make the ring look fuller; the user can stop counting it.
 * Pools in the same currency add up (same money, same unit); other currencies
 * never do. Without a kept choice the first funded currency is shown.
 */
export function toolbarBalance(q: QuotaReading): ToolbarBalance | null {
  const listed = q.balances ?? [];
  const known = q.pools;
  if (!listed.length && !known?.length) return null;
  const currency = q.toolbarCurrency ?? (listed.find((b) => b.amount > 0) ?? listed[0] ?? known![0]).currency;
  const pools = known
    ? known.filter((p) => p.currency === currency && !p.retired).map((p) => ({ amount: p.amount, reference: p.reference.amount, reported: p.reported }))
    : listed.filter((b) => b.currency === currency).map((b) => ({ amount: b.amount, reference: b.reference?.amount ?? Math.max(0, b.amount), reported: true }));
  const shown = pools.filter((p) => p.reported);
  const amount = shown.reduce((s, p) => s + p.amount, 0);
  const reference = pools.reduce((s, p) => s + p.reference, 0);
  const missing = !shown.length;
  const ratio = !missing && reference > 0 ? Math.max(0, Math.min(1, amount / reference)) : null;
  return { currency, amount, reference, ratio, missing, unreported: pools.length - shown.length };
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

/**
 * Observed balance decreases per currency: today, the last 7 and the last 30
 * days (today included), from the stored history of every pool, listed now or
 * not. Each currency on its own; days stay days.
 */
export function spendingByCurrency(decreases: NonNullable<QuotaReading["decreases"]>, now = Date.now()): Spending[] {
  const today = dayOf(now);
  const week = dayOf(now, 6);
  const month = dayOf(now, 29);
  const out = new Map<string, Spending>();
  for (const d of decreases) {
    if (d.day < month) continue;
    const c = out.get(d.currency) ?? { currency: d.currency, today: 0, week: 0, month: 0, days: [] };
    if (d.day === today) c.today += d.amount;
    if (d.day >= week) c.week += d.amount;
    c.month += d.amount;
    const same = c.days.find((x) => x.day === d.day);
    if (same) same.amount += d.amount;
    else c.days.push({ day: d.day, amount: d.amount });
    out.set(d.currency, c);
  }
  for (const c of out.values()) c.days.sort((x, y) => x.day.localeCompare(y.day));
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

/**
 * A period's decreases, each day converted at that day's own ECB rate (or the
 * working day before), then added: not one rate for the whole period. Null when
 * any day has no rate. Says which rate days were used.
 */
export function convertDays(
  rates: FxRates["rates"],
  days: Array<{ day: string; amount: number }>,
  from: string,
  to: string,
  since: string,
): { value: number; earliest: string | null; latest: string | null; rateDays: number } | null {
  let value = 0;
  const used = new Set<string>();
  for (const d of days) {
    if (d.day < since) continue;
    const c = convertOn(rates, d.amount, from, to, d.day);
    if (!c) return null;
    value += c.value;
    used.add(c.rateDay);
  }
  const sorted = [...used].sort();
  return { value, earliest: sorted[0] ?? null, latest: sorted.at(-1) ?? null, rateDays: sorted.length };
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
