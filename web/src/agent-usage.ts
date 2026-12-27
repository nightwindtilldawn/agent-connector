import type { ModelUsage } from "../../src/api-types.ts";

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
export const amount = (n?: number | null) => (n == null ? "—" : n.toLocaleString(undefined, { notation: "compact", maximumFractionDigits: 1 }));
