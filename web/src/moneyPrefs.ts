// Whether the balance popover shows approximate converted amounts, and into
// which currency: off until the user turns it on, remembered in this browser.
// Native amounts are always shown; this only adds "≈" figures.
import { useSyncExternalStore } from "react";

export interface MoneyPrefs {
  convert: boolean;
  /** The currency converted into; null: the account's toolbar currency. */
  to: string | null;
}

const KEY = "agent-connector.money";
const listeners = new Set<() => void>();

function load(): MoneyPrefs {
  try {
    const v = JSON.parse(localStorage.getItem(KEY) ?? "null");
    return { convert: v?.convert === true, to: typeof v?.to === "string" && /^[A-Z]{3}$/.test(v.to) ? v.to : null };
  } catch {
    return { convert: false, to: null };
  }
}

let current = load();

export function setMoneyPrefs(change: Partial<MoneyPrefs>) {
  current = { ...current, ...change };
  try {
    localStorage.setItem(KEY, JSON.stringify(current));
  } catch {} // storage off: the choice lasts this visit
  for (const l of listeners) l();
}

export function useMoneyPrefs(): MoneyPrefs {
  return useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    () => current,
  );
}
