// The waiting strip's preferences, chosen in Settings → Notifications and
// kept the way the page keeps its other display settings: in this browser's
// storage for the engine's address. The workbench and the app's strip window
// share that address, so they share these; a change in one window reaches the
// other through the storage event. The strip tells the app what to do with
// its window (app/main.mjs); the app keeps no settings of its own.
//
// `manual` is a collapse or expand made on the strip itself. It holds across
// the strip hiding and showing and across restarts, until the user flips it
// back or picks a display mode in Settings, which starts over from that mode.
import { useSyncExternalStore } from "react";
import type { StripManual, StripMode } from "./waiting.ts";

export type StripShowWhen = "background" | "always";
export type StripPosition = "top-right" | "top-left" | "bottom-right" | "bottom-left";

export interface StripPrefs {
  /** Show the strip at all (the app only). */
  enabled: boolean;
  /** While the workbench is in the background, or whenever something waits. */
  showWhen: StripShowWhen;
  position: StripPosition;
  mode: StripMode;
  manual: StripManual;
  /** Also list the sessions at work now, and show the strip while any are, even with nothing waiting. */
  showWorking: boolean;
  /** A line of each plan's fullest limit at the strip's foot. */
  showLimits: boolean;
  /** List sessions that finished a turn you haven't looked at, and show the strip for them. */
  showFinished: boolean;
}

export const STRIP_DEFAULTS: StripPrefs = {
  enabled: true,
  showWhen: "background",
  position: "top-right",
  mode: "adaptive",
  manual: null,
  showWorking: true,
  showLimits: true,
  showFinished: true,
};
const KEY = "agent-connector.strip";

const oneOf = <T extends string>(value: unknown, options: readonly T[], fallback: T): T => (options.includes(value as T) ? (value as T) : fallback);

/** Stored text to preferences: anything missing or unknown takes its default, so older or damaged values are safe. */
export function readStripPrefs(text: string | null): StripPrefs {
  let v: any = null;
  try {
    v = JSON.parse(text ?? "null");
  } catch {} // not JSON: the defaults
  return {
    enabled: typeof v?.enabled === "boolean" ? v.enabled : STRIP_DEFAULTS.enabled,
    showWhen: oneOf(v?.showWhen, ["background", "always"] as const, STRIP_DEFAULTS.showWhen),
    position: oneOf(v?.position, ["top-right", "top-left", "bottom-right", "bottom-left"] as const, STRIP_DEFAULTS.position),
    mode: oneOf(v?.mode, ["adaptive", "compact", "expanded"] as const, STRIP_DEFAULTS.mode),
    manual: v?.manual === "collapsed" || v?.manual === "expanded" ? v.manual : null,
    showWorking: typeof v?.showWorking === "boolean" ? v.showWorking : STRIP_DEFAULTS.showWorking,
    showLimits: typeof v?.showLimits === "boolean" ? v.showLimits : STRIP_DEFAULTS.showLimits,
    showFinished: typeof v?.showFinished === "boolean" ? v.showFinished : STRIP_DEFAULTS.showFinished,
  };
}

/** A change, applied: picking a display mode clears a manual collapse or expand. */
export function changeStripPrefs(prefs: StripPrefs, change: Partial<StripPrefs>): StripPrefs {
  const next = { ...prefs, ...change };
  if (change.mode !== undefined && !("manual" in change)) next.manual = null;
  return next;
}

const listeners = new Set<() => void>();
const stored = () => {
  try {
    return localStorage.getItem(KEY);
  } catch {
    return null; // storage off: the defaults
  }
};
let current = readStripPrefs(stored());
const notify = () => {
  for (const l of listeners) l();
};
// Another window (the strip, or a second workbench) changed them: take the change
// whether or not anything here is showing them now, so a later change made here
// never writes back an old value.
if (typeof window !== "undefined") {
  window.addEventListener("storage", (e) => {
    if (e.key !== KEY && e.key !== null) return; // null: storage was cleared
    current = readStripPrefs(stored());
    notify();
  });
}

export function setStripPrefs(change: Partial<StripPrefs>) {
  current = changeStripPrefs(current, change);
  try {
    localStorage.setItem(KEY, JSON.stringify(current));
  } catch {} // storage off: changes last this visit
  notify();
}

/** The preferences, kept up to date, including changes made in another window. */
export function useStripPrefs(): StripPrefs {
  return useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    () => current,
  );
}
