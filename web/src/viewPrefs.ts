// How conversations are shown, chosen in Settings and remembered in this
// browser: Default (readable summaries), Compact (tighter, for long coding
// sessions) or Raw logs (every tool's own name, input and output, open), and
// the column's width. One small store, so Settings and the conversation agree.
import { useSyncExternalStore } from "react";

export type DisplayMode = "default" | "compact" | "raw";
export type Width = "default" | "wide";
export interface ViewPrefs {
  mode: DisplayMode;
  width: Width;
}

const KEY = "agent-connector.view";
const listeners = new Set<() => void>();

function load(): ViewPrefs {
  try {
    const v = JSON.parse(localStorage.getItem(KEY) ?? "null");
    return {
      mode: v?.mode === "compact" || v?.mode === "raw" ? v.mode : "default",
      width: v?.width === "wide" ? "wide" : "default",
    };
  } catch {
    return { mode: "default", width: "default" };
  }
}

let current = load();

export function setViewPrefs(change: Partial<ViewPrefs>) {
  current = { ...current, ...change };
  try {
    localStorage.setItem(KEY, JSON.stringify(current));
  } catch {} // storage off: changes last this visit
  for (const l of listeners) l();
}

export function useViewPrefs(): ViewPrefs {
  return useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    () => current,
  );
}
