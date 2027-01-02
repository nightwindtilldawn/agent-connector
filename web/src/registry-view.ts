// The Capabilities page's wording (RegistrySettings.tsx): each recorded fact as a status line, in plain words.
import type { InstallationRecord, ClientCheckRecord, RegistryCheckView, RegistryFactView, RegistryView } from "../../src/api-types.ts";
import { accountSignals } from "../../src/billing-types.ts";

export const FACT_LABELS: Record<RegistryFactView["field"], string> = { plan: "Plan", signal: "Paid usage" };
export const CHECK_LABELS: Record<RegistryCheckView["dimension"], string> = {
  availability: "Provider offers this agent",
  planEligibility: "Included in plan",
  entitlement: "Account access",
  compatibility: "Version compatibility",
  qualification: "Installation tested",
};

export function installationState(item: InstallationRecord, now: number) {
  return item.state === "pending" && (item.pendingUntil === undefined || item.pendingUntil <= now) ? "unknown" : item.state;
}
export function offlineState(check: ClientCheckRecord, now: number) {
  return check.state === "passed" && (check.expires === null || check.expires <= now) ? "expired" : check.state;
}

/** The clock keeps ticking even if the local registry cannot answer. */
export function nextRecheck(view: RegistryView, now: number) {
  let next = Infinity;
  for (const account of view.accounts) {
    for (const item of [...account.facts, ...account.checks]) {
      if (item.recheckAt !== undefined && item.recheckAt > now) next = Math.min(next, item.recheckAt);
    }
  }
  for (const item of view.clients?.installations ?? []) {
    if (item.state === "pending" && item.pendingUntil !== undefined && item.pendingUntil > now) next = Math.min(next, item.pendingUntil);
  }
  for (const check of view.clients?.checks ?? []) {
    if (check.state === "passed" && check.expires !== null && check.expires > now) next = Math.min(next, check.expires);
  }
  return next;
}

/** A check nobody has made. */
export const UNCHECKED = "Not checked.";

type Line = { tone: "success" | "warning" | "off"; value: string };
export function checkLine(check: RegistryCheckView, now: number): Line {
  const state = check.recheckAt !== undefined && now >= check.recheckAt ? "stale" : check.state;
  const text = { confirmed: "Confirmed.", denied: "No.", unknown: UNCHECKED, stale: "Needs a new read.", disputed: "Sources disagree." };
  const from = check.at === undefined ? "" : ` Read ${readAgo(check.at, now)}${check.source ? ` from ${check.source}` : ""}.`;
  return { tone: state === "confirmed" ? "success" : state === "disputed" || state === "stale" ? "warning" : "off", value: text[state] + from };
}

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
export function factLine(fact: RegistryFactView, now: number): Line {
  if (fact.recheckAt !== undefined && now >= fact.recheckAt) fact = { ...fact, status: "stale", lastValue: fact.value ?? fact.lastValue };
  const from = fact.at === undefined ? "" : `Read ${readAgo(fact.at, now)}${fact.source ? ` from ${fact.source}` : ""}.`;
  if (fact.status === "resolved" && fact.value !== undefined) return { tone: "success", value: `${shown(fact, fact.value)}. ${from}`.trim() };
  if (fact.status === "stale") {
    // Kept short: it is the line a person has to act on, and it must fit a narrow window.
    const was = fact.lastValue === undefined ? "" : ` Was ${shown(fact, fact.lastValue)}`;
    const when = fact.at === undefined ? "" : `${was ? ", read" : " Last read"} ${readAgo(fact.at, now)}${fact.source ? ` from ${fact.source}` : ""}.`;
    return { tone: "warning", value: `Needs a new read.${was}${when || (was ? "." : "")}` };
  }
  if (fact.status === "disputed") return { tone: "warning", value: `Sources disagree, so this is not counted. ${from}`.trim() };
  return { tone: "off", value: "Not reported by this agent." };
}
