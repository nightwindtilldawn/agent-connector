// What a top bar ring shows and how it reads aloud: one drawing for every
// provider (the same diameter, stroke, track, start angle and mark size), what
// fills it, and the summary its tooltip gives. Plain functions, tested with
// plain Node (test/ring.test.ts); TopBar.tsx draws them.
//
// Nothing here counts money: a balance ring takes toolbarBalance (money.ts) as
// it is, and a limit ring the fullest window as the provider reported it.
import { timeAgo, type QuotaReading, type QuotaWindow } from "./api.ts";
import { limitLevel, resetsIn, type LimitLevel } from "./activity.ts";
import { formatMoney, toolbarBalance, type ToolbarBalance } from "./money.ts";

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

export interface RingSummary {
  /** The tooltip, a line each: the metric with used or left, when it resets, and how fresh the numbers are. */
  lines: string[];
  /** For the details: what the ring shows, in plain words. */
  legend: string;
}

/**
 * A ring's short summary (its tooltip, and what screen readers hear as its
 * description), and the plain-words legend its details show. Subscription
 * limits say "used", prepaid balances "left"; old or missing numbers say so.
 * References, other currencies and conversions stay in the details.
 */
export function ringSummary(q: QuotaReading): RingSummary {
  const state = ringOf(q);
  const lines: string[] = [];
  const top = fullest(q);
  if (top) {
    lines.push(`${top.name}: ${Math.round(clamp(top.usedPercent))}% used`);
    if (top.resetAt) lines.push(`Resets ${resetsIn(top.resetAt)}`);
  }
  const t = toolbarBalance(q);
  if (t) lines.push(`${t.currency} balance: ${t.missing ? "not reported" : `${formatMoney(t.amount, t.currency)} left`}`);
  if (state.kind === "none") lines.push("No usage data yet");

  const hasNumbers = q.windows.length > 0 || (q.balances?.length ?? 0) > 0;
  const ago = q.observedAt ? `Updated ${timeAgo(q.observedAt)}` : null;
  if (q.error) lines.push(hasNumbers ? `${ago ?? "Not updated"} · couldn't refresh` : "Unavailable: couldn't check");
  else lines.push(ago ?? "Not checked yet");

  let legend: string;
  if (state.kind === "limit") legend = "The ring shows the most-used limit.";
  else if (state.kind === "balance" && state.percent !== null)
    legend = `The ring shows the ${state.balance.currency} balance left, compared with its reference amount.`;
  else if (state.kind === "balance" && state.balance.missing) legend = `No ${state.balance.currency} balance is reported now, so the ring is empty.`;
  else if (state.kind === "balance") legend = "There's no reference amount yet, so the ring is empty.";
  else legend = "No usage data yet.";
  return { lines, legend };
}

/** The most severe limit level among readings (for "+N", when rings hidden under it are near their limits). */
export function worstLevel(quotas: QuotaReading[]): LimitLevel {
  let worst: LimitLevel = "low";
  for (const q of quotas) {
    const s = ringOf(q);
    if (s.kind !== "limit") continue;
    if (s.level === "high") return "high";
    if (s.level === "mid") worst = "mid";
  }
  return worst;
}
