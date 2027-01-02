import type { AgentUsage, CloudUsageStatus, ModelUsage } from "../../src/api-types.ts";
import { modelGroup } from "../../src/grok-model-info.ts";

const runs = (n: number) => n.toLocaleString() + (n === 1 ? " run" : " runs");

/** One line on an agent's cloud runs: whether they are read, and how far. */
export function cloudSummary({ state, readAt, measured, waiting }: CloudUsageStatus) {
  const read = readAt && "read " + new Date(readAt).toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
  switch (state) {
    case "off":
      return measured ? runs(measured) + " recorded · Not connected" : "Not connected";
    case "refused":
      return "The saved key was refused";
    case "failed":
      return ["Couldn’t be read", read && "Last " + read].filter(Boolean).join(" · ");
    case "reading":
      return measured ? "Reading past runs · " + runs(measured) + " so far" : "Reading past runs…";
    case "ready":
      return [runs(measured) + " measured", waiting && waiting.toLocaleString() + " pending", read && "Last " + read].filter(Boolean).join(" · ");
  }
}

/** Runs the provider gives no usable count for. A zero would hide them, so the page says how many. */
export function cloudMissing({ missing }: CloudUsageStatus, provider: string) {
  return missing
    ? `${provider} gives no usable token count for ${missing === 1 ? "1 cloud run" : missing.toLocaleString() + " cloud runs"}. Totals leave them out.`
    : null;
}

export function cursorCoverage(state?: "unavailable" | "partial") {
  if (!state) return null;
  return state === "unavailable"
    ? "Token counts are unavailable for Cursor desktop sessions. Totals include only recorded usage."
    : "Some Cursor desktop token counts are missing. Recorded totals are incomplete.";
}

export function usageEdges(days: number, date = new Date()) {
  const end = new Date(date);
  end.setHours(0, 0, 0, 0);
  end.setDate(end.getDate() + 1);
  const start = new Date(end);
  start.setDate(start.getDate() - days);
  const edges = [];
  for (const d = new Date(start); d < end; ) {
    edges.push(+d);
    if (days === 1) d.setTime(+d + 3600000);
    else d.setDate(d.getDate() + 1);
  }
  return [...edges, +end];
}

export function aggregate(rows: ModelUsage[]) {
  if (!rows.length) return null;
  const input = rows.reduce((n, r) => n + r.input, 0),
    output = rows.reduce((n, r) => n + r.output, 0);
  const requests = rows.reduce<number | null>((n, r) => (n === null || r.requests === null ? null : n + r.requests), 0);
  return { input, output, tokens: input + output, requests };
}
const compact = new Intl.NumberFormat(undefined, { notation: "compact", maximumSignificantDigits: 4 });
export function amount(n?: number | null, exact = false) {
  return n == null ? "Unavailable" : exact ? n.toLocaleString() : compact.format(n);
}

export const periodName = (days: number) => (days === 1 ? "Today" : "Last " + days + " days");

/**
 * Cursor's two meters: models the Grok plan can cover, and third-party ones, which are billed separately.
 * `other` has the models nobody named or that are neither. `none` says why a meter has no count.
 */
export function cursorMeters(usage: AgentUsage | undefined, failed?: boolean) {
  const rows = usage?.models.filter((row) => row.agent === "grok-acp") ?? [];
  const tokens = (group: ReturnType<typeof modelGroup>) => {
    const total = aggregate(rows.filter((row) => modelGroup(row.model) === group));
    return total ? amount(total.tokens) : undefined;
  };
  const unavailable = usage ? usage.availability?.["grok-acp"] === "unavailable" : failed;
  return {
    grok: tokens("grok"),
    external: tokens("external"),
    other: tokens("unknown"),
    none: unavailable ? "Unavailable" : usage ? "None recorded" : "Reading…",
  };
}

export function series(rows: ModelUsage[], edges: number[]) {
  const buckets: ModelUsage[][] = edges.slice(1).map(() => []);
  for (const row of rows) buckets[row.period]?.push(row);
  return buckets.map(aggregate);
}

export function chargeTotals(rows: AgentUsage["charges"]) {
  let cents: number | null = null;
  let pending = 0;
  for (const row of rows) {
    if (row.cents !== null) cents = (cents ?? 0) + row.cents;
    pending += row.pending;
  }
  return { cents, pending };
}

// Both repeated hours on the local fall-back day must be identifiable.
export function periodLabels(edges: number[], hourly: boolean) {
  const dates = edges.slice(0, -1).map((n) => new Date(n));
  const format = new Intl.DateTimeFormat(undefined, hourly ? { hour: "numeric", minute: "2-digit" } : { month: "short", day: "numeric" });
  const labels = dates.map((d) => format.format(d));
  return labels.map((label, i) =>
    labels.indexOf(label) === labels.lastIndexOf(label)
      ? label
      : dates[i].toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit", timeZoneName: "shortOffset" }),
  );
}
