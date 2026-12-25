// Whether the balance popover shows approximate converted amounts, and into
// which currency: off until the user turns it on, remembered in this browser.
// Native amounts are always shown; this only adds "≈" figures.
import { browserStore } from "./browserStore.ts";

export interface MoneyPrefs {
  convert: boolean;
  /** The currency converted into; null: the account's toolbar currency. */
  to: string | null;
}

const store = browserStore("agent-connector.money", (text): MoneyPrefs => {
  try {
    const v = JSON.parse(text ?? "null");
    return { convert: v?.convert === true, to: typeof v?.to === "string" && /^[A-Z]{3}$/.test(v.to) ? v.to : null };
  } catch {
    return { convert: false, to: null };
  }
});

export const setMoneyPrefs = (change: Partial<MoneyPrefs>) => store.set({ ...store.get(), ...change });
export const useMoneyPrefs = store.use;
