// What a top bar ring shows and how it reads aloud: one drawing for every
// provider (the same diameter, stroke, track, start angle and mark size), what
// fills it, and the summary its tooltip gives. Plain functions, tested with
// plain Node (test/ring.test.ts); TopBar.tsx draws them.
//
// Every ring and its percentage show what is REMAINING. A plan limit has
// 100 − used% remaining; a prepaid balance has its amount over its reference
// (money.ts toolbarBalance, as it is). With several, the ring shows the most
// limiting one: the lowest remaining. Nothing measurable (no reference, a
// currency not reported, a failed read, or no limit or balance at all, as for
// an API-key login) is a dashed ring and "—", never a made-up 0% or 100%.
//
// Nothing here counts money or changes a reading: it only chooses what to show.
import { timeAgo, type QuotaReading, type QuotaWindow } from "./api.ts";
import { byAgentOrder, limitLevel, resetsIn, type LimitLevel } from "./activity.ts";
import { formatMoney, toolbarBalance, type ToolbarBalance } from "./money.ts";

/**
 * Every ring's geometry, in CSS px. The ring is drawn inside `size`, centred,
 * starting at 12 o'clock and filling clockwise; the mark sits inside it.
 */
export const RING = { size: 26, stroke: 2.5, mark: 14 } as const;
export const RING_RADIUS = (RING.size - RING.stroke) / 2;

/**
 * Every reading gets a ring (an agent not on this computer has no reading),
 * in a fixed order that doesn't depend on the order they arrived in.
 */
export const ringReadings = (quotas: QuotaReading[]): QuotaReading[] => [...quotas].sort(byAgentOrder);

/** The plan limits that count (a product's share of a total doesn't). */
const limitsOf = (q: QuotaReading) => q.windows.filter((w) => !w.id.startsWith("product:"));

/** The fullest limit: the one with the least remaining. */
export const fullest = (q: QuotaReading): QuotaWindow | undefined => limitsOf(q).sort((a, b) => b.usedPercent - a.usedPercent)[0];

const clamp = (p: number) => Math.min(100, Math.max(0, p));

/** What a limit has remaining, in percent. */
export const remainingOf = (w: QuotaWindow) => 100 - clamp(w.usedPercent);

/** Why a ring has nothing to measure. */
export type Unmeasured =
  /** The toolbar currency isn't reported now. */
  | "missing"
  /** A balance with no reference amount to measure against. */
  | "no-reference"
  /** The reading failed and there are no numbers. */
  | "unavailable"
  /** No plan limit or prepaid balance applies (an API-key login, a local agent). */
  | "none";

/** What fills a ring: always what's remaining, of the most limiting metric. */
export type RingState =
  /**
   * A plan limit. `remaining` is 100 − used%. Its level is the one the strip
   * uses (warning from 70% used, danger from 90%: 30% and 10% remaining).
   * `of`: how many metrics it was the lowest of.
   */
  | { kind: "limit"; window: QuotaWindow; remaining: number; level: LimitLevel; of: number }
  /** A prepaid balance against its reference. Money has no threshold: never a warning level. */
  | { kind: "balance"; balance: ToolbarBalance; remaining: number; of: number }
  | { kind: "unmeasured"; why: Unmeasured; balance?: ToolbarBalance };

export function ringOf(q: QuotaReading): RingState {
  const balance = toolbarBalance(q);
  const limits = limitsOf(q);
  const measuredBalance = balance && !balance.missing && balance.ratio !== null;
  const of = limits.length + (measuredBalance ? 1 : 0);
  const top = fullest(q);
  const balanceLeft = measuredBalance ? clamp(balance.ratio! * 100) : null;
  // The lowest remaining wins; on a tie, the plan limit (it resets; a balance has to be topped up).
  if (top && (balanceLeft === null || remainingOf(top) <= balanceLeft)) {
    return { kind: "limit", window: top, remaining: remainingOf(top), level: limitLevel(clamp(top.usedPercent)), of };
  }
  if (balance && balanceLeft !== null) return { kind: "balance", balance, remaining: balanceLeft, of };
  if (balance?.missing) return { kind: "unmeasured", why: "missing", balance };
  if (balance) return { kind: "unmeasured", why: "no-reference", balance };
  if (q.error) return { kind: "unmeasured", why: "unavailable" };
  return { kind: "unmeasured", why: "none" };
}

const remainingOfState = (s: RingState): number | null => (s.kind === "unmeasured" ? null : s.remaining);

/** The ring's arc: how much of the circumference is drawn. 0% remaining draws no arc at all, not a dot. */
export function arcOf(state: RingState): number {
  const r = remainingOfState(state);
  if (r === null || r <= 0) return 0;
  return (r / 100) * 2 * Math.PI * RING_RADIUS;
}

/**
 * A remaining percentage as shown: "—" when nothing is measured, "<1%" for a
 * sliver (not "0%", which means exhausted), "99%" when a little is used (not
 * "100%", which means untouched).
 */
export function percentText(remaining: number | null): string {
  if (remaining === null) return "—";
  if (remaining > 0 && remaining < 1) return "<1%";
  if (remaining > 99 && remaining < 100) return "99%";
  return `${Math.round(remaining)}%`;
}

/** The ring's own percentage. */
export const ringPercent = (state: RingState) => percentText(remainingOfState(state));

/** Keep historical usage in words, never in the ring or any progress bar. */
export function lastReading(q: QuotaReading) {
  if (q.lastUsedPercent == null || !q.observedAt) return;
  const date = new Date(q.observedAt).toLocaleString(undefined, { year: "numeric", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
  return { label: `Stale · ${percentText(q.lastUsedPercent)} used`, date };
}

export interface RingSummary {
  /** The tooltip, a line each: the metric and what's remaining, how it was chosen, when it resets, and how fresh it is. */
  lines: string[];
  /** For the details: what the ring and its percentage show, in plain words. */
  legend: string;
}

const UNMEASURED_LEGEND: Record<Unmeasured, (b?: ToolbarBalance) => string> = {
  missing: (b) => `No ${b?.currency} balance is reported now, so the ring shows —.`,
  "no-reference": (b) => `There's no reference amount for the ${b?.currency} balance yet, so the ring shows —.`,
  unavailable: () => "Usage couldn't be read, so the ring shows —.",
  none: () => "No plan limit or prepaid balance applies here, so the ring shows —.",
};

/**
 * A ring's short summary (its tooltip, and what screen readers hear as its
 * description), and the plain-words legend its details show. Everything is
 * "remaining"; amounts, references, other currencies and conversions stay in
 * the details (a balance's own amount is the one exception, in the tooltip).
 */
export function ringSummary(q: QuotaReading): RingSummary {
  const s = ringOf(q);
  const lines: string[] = [];
  if (s.kind === "limit") {
    lines.push(`${s.window.name}: ${ringPercent(s)} remaining`);
    if (s.of > 1) lines.push(`Lowest of ${s.of} limits`);
    if (s.window.resetAt) lines.push(`Resets ${resetsIn(s.window.resetAt)}`);
  } else if (s.kind === "balance") {
    lines.push(`${s.balance.currency} balance: ${ringPercent(s)} remaining (${formatMoney(s.balance.amount, s.balance.currency)})`);
    if (s.of > 1) lines.push(`Lowest of ${s.of} limits`);
  } else if (s.why === "missing") lines.push(`${s.balance!.currency} balance: not reported`);
  else if (s.why === "no-reference")
    lines.push(`${s.balance!.currency} balance: ${formatMoney(s.balance!.amount, s.balance!.currency)}, no reference amount yet`);
  else if (s.why === "unavailable") lines.push("Usage unavailable");
  else lines.push(q.notice ?? "No plan limit or prepaid balance");

  const hasNumbers = q.windows.length > 0 || (q.balances?.length ?? 0) > 0;
  const last = lastReading(q);
  if (last) lines.unshift(last.label, last.date);
  const ago = q.observedAt ? `${q.freshUntil !== undefined ? q.source + " ·" : "Updated"} ${timeAgo(q.observedAt)}` : null;
  if (q.error) lines.push(hasNumbers ? `${ago ?? "Not updated"} · couldn't refresh` : "Couldn't check");
  else if (last) lines.push(q.source);
  else if (ago) lines.push(ago);
  else if (s.kind !== "unmeasured" || s.why !== "none") lines.push("Not checked yet");

  let legend: string;
  if (s.kind === "limit" || s.kind === "balance") {
    const what =
      s.kind === "balance" ? `the ${s.balance.currency} balance remaining, against its reference amount (100%)` : "what's remaining of this plan limit";
    legend =
      s.of > 1
        ? `The ring and percentage show what's remaining of the most limiting of ${s.of}: the lowest. Now that's ${s.kind === "balance" ? `the ${s.balance.currency} balance` : s.window.name}.`
        : `The ring and percentage show ${what}.`;
  } else legend = last ? [last.label, last.date, q.notice].filter(Boolean).join(" · ") : UNMEASURED_LEGEND[s.why](s.balance);
  return { lines, legend };
}

/** The most severe limit level among readings (for "+N", when rings hidden under it are low). */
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
