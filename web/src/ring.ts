// What a top bar ring shows and how it reads aloud: one drawing for every
// provider (the same diameter, stroke, track, start angle and mark size), what
// fills it, and the summary its tooltip gives. Plain functions, tested with
// plain Node (test/ring.test.ts); TopBar.tsx draws them.
//
// Nothing here counts money: a balance ring takes toolbarBalance (money.ts) as
// it is, and a limit ring the fullest window as the provider reported it.
import { timeAgo, type QuotaReading, type QuotaWindow } from "./api.ts";
import { limitLevel, resetsIn, type LimitLevel } from "./activity.ts";
import { currenciesOf, formatMoney, toolbarBalance, type ToolbarBalance } from "./money.ts";

/**
 * Every ring's geometry, in CSS px. The ring is drawn inside `size`, centred,
 * starting at 12 o'clock and filling clockwise; the mark sits inside it.
 */
export const RING = { size: 26, stroke: 2.5, mark: 14 } as const;
export const RING_RADIUS = (RING.size - RING.stroke) / 2;

/** The order rings take in the bar and under "+N"; an agent not listed goes after, by name. */
export const RING_ORDER = ["claude", "codex", "grok", "grok-bot", "deepseek", "antigravity"];

/** The readings that get a ring, in a fixed order that doesn't depend on the order they arrived in. */
export function ringReadings(quotas: QuotaReading[]): QuotaReading[] {
  const rank = (agent: string) => {
    const i = RING_ORDER.indexOf(agent);
    return i < 0 ? RING_ORDER.length : i;
  };
  return quotas
    .filter((q) => q.windows.length || q.balances?.length || q.pools?.length)
    .sort((a, b) => rank(a.agent) - rank(b.agent) || a.agent.localeCompare(b.agent));
}

/** The window that matters most: the fullest one (a product's share of a total doesn't count). */
export const fullest = (q: QuotaReading): QuotaWindow | undefined =>
  q.windows.filter((w) => !w.id.startsWith("product:")).sort((a, b) => b.usedPercent - a.usedPercent)[0];

const clamp = (p: number) => Math.min(100, Math.max(0, p));

/** What fills a ring. */
export type RingState =
  /** The fullest limit's share used. Its level is the one the strip uses: amber from 70%, red from 90%. */
  | { kind: "limit"; window: QuotaWindow; percent: number; level: LimitLevel }
  /** A balance against its currency's reference: `percent` left, or null when there's nothing to measure against. */
  | { kind: "balance"; balance: ToolbarBalance; percent: number | null }
  /** Nothing to draw yet. */
  | { kind: "none" };

export function ringOf(q: QuotaReading): RingState {
  const top = fullest(q);
  if (top) {
    const percent = clamp(top.usedPercent);
    return { kind: "limit", window: top, percent, level: limitLevel(percent) };
  }
  const balance = toolbarBalance(q);
  if (balance) return { kind: "balance", balance, percent: balance.ratio === null ? null : clamp(balance.ratio * 100) };
  return { kind: "none" };
}

/** The ring's arc: how much of the circumference is drawn. A ring at 0 draws no arc at all, not a dot. */
export function arcOf(state: RingState): number {
  const percent = state.kind === "none" ? null : state.percent;
  if (percent === null || percent <= 0) return 0;
  return (percent / 100) * 2 * Math.PI * RING_RADIUS;
}

/** One line of a ring's summary: what is measured, and its value. */
export interface SummaryRow {
  label: string;
  value: string;
}

export interface RingSummary {
  rows: SummaryRow[];
  /** What the ring and its percentage stand for: used or left, and of what. */
  legend: string;
}

/**
 * The summary the tooltip shows (and screen readers hear as the ring's
 * description): each metric with its direction (used or left), currency and
 * period, when it was checked, and whether the numbers are current.
 */
export function ringSummary(q: QuotaReading): RingSummary {
  const state = ringOf(q);
  const rows: SummaryRow[] = [];
  const top = fullest(q);
  if (top) {
    const pct = Math.round(clamp(top.usedPercent));
    const reset = top.resetAt ? ` · resets ${resetsIn(top.resetAt)}` : "";
    rows.push({ label: top.name, value: `${pct}% used${reset}${limitLevel(pct) === "high" ? " · nearly spent" : ""}` });
  }
  const t = toolbarBalance(q);
  if (t) {
    const left = t.missing
      ? "not reported now"
      : `${formatMoney(t.amount, t.currency)} left · ${t.ratio === null ? "no reference yet" : `${Math.round(t.ratio * 100)}% of reference`}`;
    rows.push({ label: `${t.currency} balance`, value: left });
    const others = currenciesOf(q).filter((c) => c !== t.currency).length;
    if (others) rows.push({ label: "Other currencies", value: `${others} more in details` });
  }
  const hasNumbers = q.windows.length > 0 || (q.balances?.length ?? 0) > 0;
  const checked = q.observedAt ? timeAgo(q.observedAt) : "not yet";
  rows.push({ label: "Checked", value: q.error ? (hasNumbers ? `${checked} · showing older numbers` : "couldn't check") : checked });

  let legend: string;
  if (state.kind === "limit") legend = "Ring and percentage: the fullest limit, used.";
  else if (state.kind === "balance" && state.percent !== null) legend = `Ring: ${state.balance.currency} balance left, against its reference.`;
  else if (state.kind === "balance" && state.balance.missing) legend = `Dashed ring: no ${state.balance.currency} balance is reported now.`;
  else if (state.kind === "balance") legend = "Dashed ring: no reference to measure the balance against yet.";
  else legend = "Dashed ring: nothing to show yet.";
  return { rows, legend };
}
