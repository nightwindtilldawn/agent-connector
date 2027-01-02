import type { AgentUsage, ModelUsage } from "../../src/api-types.ts";

export function cursorCoverage(state?: "unavailable" | "partial", snapshot = false) {
  if (snapshot && state) return "Cursor session totals are incomplete.";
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
