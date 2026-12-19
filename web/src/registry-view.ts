// The Capabilities page's wording (RegistrySettings.tsx): each recorded fact as a status line, in plain words.
import type { RegistryFactView } from "../../src/api-types.ts";
import { accountSignals } from "../../src/billing-types.ts";

export const FACT_LABELS: Record<RegistryFactView["field"], string> = { plan: "Plan", signal: "Paid usage" };

/** How long ago, in words a person would use; exact to the minute at most. */
export function readAgo(at: number, now: number): string {
  const minutes = Math.max(0, Math.round((now - at) / 60_000));
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes} minute${minutes === 1 ? "" : "s"} ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 48) return `${hours} hour${hours === 1 ? "" : "s"} ago`;
  return `${Math.round(hours / 24)} days ago`;
}

const shown = (fact: RegistryFactView, value: string) => (fact.field === "signal" ? ((accountSignals as Record<string, string>)[value] ?? value) : value);

/** One fact as a status line: its value when it counts, and otherwise why it doesn't. */
export function factLine(fact: RegistryFactView, now: number): { tone: "success" | "warning" | "off"; value: string } {
  const from = fact.at === undefined ? "" : `Read ${readAgo(fact.at, now)}${fact.source ? ` from ${fact.source}` : ""}.`;
  if (fact.status === "resolved" && fact.value !== undefined) return { tone: "success", value: `${shown(fact, fact.value)}. ${from}`.trim() };
  if (fact.status === "stale") {
    // Kept short: it is the line a person has to act on, and it must fit a narrow window.
    const was = fact.lastValue === undefined ? "" : ` Was ${shown(fact, fact.lastValue)}`;
    const when = fact.at === undefined ? "" : was ? `, read ${readAgo(fact.at, now)}.` : ` Last read ${readAgo(fact.at, now)}.`;
    return { tone: "warning", value: `Needs a new read.${was}${when || (was ? "." : "")}` };
  }
  if (fact.status === "disputed") return { tone: "warning", value: `Sources disagree, so this is not counted. ${from}`.trim() };
  return { tone: "off", value: "Not reported by this agent." };
}
