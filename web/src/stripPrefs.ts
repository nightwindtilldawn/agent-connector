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
import { browserStore } from "./browserStore.ts";
import type { StripManual, StripMode } from "./waiting.ts";

export type StripShowWhen = "background" | "always" | "pinned";
export type StripPosition = "top-right" | "top-left" | "bottom-right" | "bottom-left";

export interface StripPrefs {
  /** Show the strip at all (the app only). */
  style: "traditional" | "hud";
  topmost: boolean;
  snap: boolean;
  monitor: string;
  reset: number;
  opacity: number;
  size: "small" | "medium" | "large";
  privacy: boolean;
  previews: boolean;
  sounds: boolean;
  quiet: boolean;
  quietStart: string;
  quietEnd: string;
  reducedMotion: boolean;
  orientation: "auto" | "horizontal" | "vertical";
  minimized: boolean;
  indicators: boolean;
  agents: "active" | "all";
  animation: "plane" | "envelope" | "off";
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
  style: "traditional",
  topmost: true,
  snap: true,
  monitor: "primary",
  reset: 0,
  opacity: 100,
  size: "medium",
  privacy: false,
  previews: true,
  sounds: false,
  quiet: false,
  quietStart: "22:00",
  quietEnd: "07:00",
  reducedMotion: false,
  orientation: "auto",
  minimized: false,
  indicators: true,
  agents: "active",
  animation: "plane",
  enabled: true,
  showWhen: "background",
  position: "top-right",
  mode: "adaptive",
  manual: null,
  showWorking: true,
  showLimits: true,
  showFinished: true,
};

const oneOf = <T extends string>(value: unknown, options: readonly T[], fallback: T): T => (options.includes(value as T) ? (value as T) : fallback);

/** Stored text to preferences: anything missing or unknown takes its default, so older or damaged values are safe. */
export function readStripPrefs(text: string | null): StripPrefs {
  let v: any = null;
  try {
    v = JSON.parse(text ?? "null");
  } catch {} // not JSON: the defaults
  return {
    style: oneOf(v?.style, ["traditional", "hud"] as const, STRIP_DEFAULTS.style),
    topmost: typeof v?.topmost === "boolean" ? v.topmost : STRIP_DEFAULTS.topmost,
    snap: typeof v?.snap === "boolean" ? v.snap : STRIP_DEFAULTS.snap,
    monitor: typeof v?.monitor === "string" && /^-?\d{1,16}$/.test(v?.monitor) ? v.monitor : STRIP_DEFAULTS.monitor,
    reset: Number.isSafeInteger(v?.reset) && v.reset >= 0 ? v.reset : STRIP_DEFAULTS.reset,
    opacity: Number.isInteger(v?.opacity) && v.opacity >= 60 && v.opacity <= 100 ? v.opacity : STRIP_DEFAULTS.opacity,
    size: oneOf(v?.size, ["small", "medium", "large"] as const, STRIP_DEFAULTS.size),
    privacy: typeof v?.privacy === "boolean" ? v.privacy : STRIP_DEFAULTS.privacy,
    previews: typeof v?.previews === "boolean" ? v.previews : STRIP_DEFAULTS.previews,
    sounds: typeof v?.sounds === "boolean" ? v.sounds : STRIP_DEFAULTS.sounds,
    quiet: typeof v?.quiet === "boolean" ? v.quiet : STRIP_DEFAULTS.quiet,
    quietStart: typeof v?.quietStart === "string" && /^([01]\d|2[0-3]):[0-5]\d$/.test(v?.quietStart) ? v.quietStart : STRIP_DEFAULTS.quietStart,
    quietEnd: typeof v?.quietEnd === "string" && /^([01]\d|2[0-3]):[0-5]\d$/.test(v?.quietEnd) ? v.quietEnd : STRIP_DEFAULTS.quietEnd,
    reducedMotion: typeof v?.reducedMotion === "boolean" ? v.reducedMotion : STRIP_DEFAULTS.reducedMotion,
    orientation: oneOf(v?.orientation, ["auto", "horizontal", "vertical"] as const, STRIP_DEFAULTS.orientation),
    minimized: typeof v?.minimized === "boolean" ? v.minimized : STRIP_DEFAULTS.minimized,
    indicators: typeof v?.indicators === "boolean" ? v.indicators : STRIP_DEFAULTS.indicators,
    agents: oneOf(v?.agents, ["active", "all"] as const, STRIP_DEFAULTS.agents),
    animation: oneOf(v?.animation, ["plane", "envelope", "off"] as const, STRIP_DEFAULTS.animation),
    enabled: typeof v?.enabled === "boolean" ? v.enabled : STRIP_DEFAULTS.enabled,
    showWhen: oneOf(v?.showWhen, ["background", "always", "pinned"] as const, STRIP_DEFAULTS.showWhen),
    position: oneOf(v?.position, ["top-right", "top-left", "bottom-right", "bottom-left"] as const, STRIP_DEFAULTS.position),
    mode: oneOf(v?.mode, ["adaptive", "compact", "expanded"] as const, STRIP_DEFAULTS.mode),
    manual: v?.manual === "collapsed" || v?.manual === "expanded" ? v.manual : null,
    showWorking: typeof v?.showWorking === "boolean" ? v.showWorking : STRIP_DEFAULTS.showWorking,
    showLimits: typeof v?.showLimits === "boolean" ? v.showLimits : STRIP_DEFAULTS.showLimits,
    showFinished: typeof v?.showFinished === "boolean" ? v.showFinished : STRIP_DEFAULTS.showFinished,
  };
}

export function quietAt(prefs: StripPrefs, time: Date) {
  const now = String(time.getHours()).padStart(2, "0") + ":" + String(time.getMinutes()).padStart(2, "0");
  const { quietStart: start, quietEnd: end } = prefs;
  return prefs.quiet && (start < end ? now >= start && now < end : now >= start || now < end);
}

/** A change, applied: picking a display mode clears a manual collapse or expand. */
export function changeStripPrefs(prefs: StripPrefs, change: Partial<StripPrefs>): StripPrefs {
  const next = { ...prefs, ...change };
  if (change.mode !== undefined && !("manual" in change)) next.manual = null;
  return next;
}

const storageKey = "agent-connector.strip";
const store = browserStore(storageKey, readStripPrefs, { followsWindows: true });

/** The shared store keeps a local choice even if writing it fails. Check the
 * persisted values before presenting a privacy choice as saved to disk. */
export function stripPrefsSaved(prefs: StripPrefs): boolean {
  try {
    const saved = readStripPrefs(localStorage.getItem(storageKey));
    return (Object.keys(prefs) as (keyof StripPrefs)[]).every((key) => prefs[key] === saved[key]);
  } catch {
    return false;
  }
}
// A second window's storage event can still be queued when a local click
// arrives. Rebase only the fields we actually changed, including failed writes.
let pending: Partial<StripPrefs> = {};
export function setStripPrefs(change: Partial<StripPrefs>) {
  let base = store.get();
  try {
    base = readStripPrefs(localStorage.getItem(storageKey));
  } catch {}
  const patch = { ...pending, ...change };
  if (change.mode !== undefined && !("manual" in change)) patch.manual = null;
  const next = changeStripPrefs(base, patch);
  store.set(next);
  pending = stripPrefsSaved(next) ? {} : patch;
}
/** The preferences, kept up to date, including changes made in another window. */
export const useStripPrefs = store.use;
