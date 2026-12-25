// How conversations are shown, chosen in Settings and remembered in this
// browser: Default (readable summaries), Compact (tighter, for long coding
// sessions) or Raw logs (every tool's own name, input and output, open), and
// the column's width. One small store, so Settings and the conversation agree.
import { browserStore } from "./browserStore.ts";

export type DisplayMode = "default" | "compact" | "raw";
export type Width = "default" | "wide";
export interface ViewPrefs {
  mode: DisplayMode;
  width: Width;
}

const store = browserStore("agent-connector.view", (text): ViewPrefs => {
  try {
    const v = JSON.parse(text ?? "null");
    return {
      mode: v?.mode === "compact" || v?.mode === "raw" ? v.mode : "default",
      width: v?.width === "wide" ? "wide" : "default",
    };
  } catch {
    return { mode: "default", width: "default" };
  }
});

export const setViewPrefs = (change: Partial<ViewPrefs>) => store.set({ ...store.get(), ...change });
export const useViewPrefs = store.use;
