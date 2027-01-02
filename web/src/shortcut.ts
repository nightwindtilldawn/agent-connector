// The global shortcut as Settings records and shows it. A key press becomes an
// accelerator in the app's format (app/shortcut.mjs): modifiers in order
// (Control, Alt, Shift, Super), Ctrl or Alt among them, then one key. The
// app checks it again and registers it. Plain functions, tested with Node.

/** The parts of a keydown the recording needs. */
export interface KeyPress {
  key: string;
  code: string;
  ctrlKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
  metaKey: boolean;
}

const NAMED: Record<string, string> = {
  Space: "Space",
  ArrowUp: "Up",
  ArrowDown: "Down",
  ArrowLeft: "Left",
  ArrowRight: "Right",
  Home: "Home",
  End: "End",
  PageUp: "PageUp",
  PageDown: "PageDown",
  Insert: "Insert",
  Delete: "Delete",
  Backspace: "Backspace",
  Tab: "Tab",
  Enter: "Enter",
  Minus: "-",
  Equal: "=",
  Comma: ",",
  Period: ".",
  Slash: "/",
  Semicolon: ";",
  Quote: "'",
  BracketLeft: "[",
  BracketRight: "]",
  Backslash: "\\",
  Backquote: "`",
};

/** The key itself, by its place on the keyboard (so Shift or a layout doesn't change it), or null. */
function keyName(code: string): string | null {
  const letter = /^Key([A-Z])$/.exec(code);
  if (letter) return letter[1];
  const digit = /^(?:Digit|Numpad)([0-9])$/.exec(code);
  if (digit) return digit[1];
  if (/^F([1-9]|1[0-9]|2[0-4])$/.test(code)) return code;
  return NAMED[code] ?? null;
}

/**
 * A key press as a shortcut: the accelerator; "modifiers" while only
 * modifiers are held (keep going); "needs-ctrl-or-alt" for a key without Ctrl
 * or Alt; or "unsupported" for a key that can't be used.
 */
export function shortcutFromKey(e: KeyPress): string | "modifiers" | "needs-ctrl-or-alt" | "unsupported" {
  if (["Control", "Alt", "Shift", "Meta", "OS", "AltGraph"].includes(e.key)) return "modifiers";
  const key = keyName(e.code);
  if (!key) return "unsupported";
  if (!e.ctrlKey && !e.altKey) return "needs-ctrl-or-alt";
  const mods = [e.ctrlKey && "Control", e.altKey && "Alt", e.shiftKey && "Shift", e.metaKey && "Super"].filter(Boolean) as string[];
  return [...mods, key].join("+");
}

/** "Control+Alt+A" as Windows writes it: "Ctrl+Alt+A". */
export function prettyShortcut(accelerator: string | null | undefined): string {
  if (!accelerator) return "None";
  return accelerator
    .split("+")
    .map((p) => (p === "Control" ? "Ctrl" : p === "Super" ? "Win" : p))
    .join("+");
}

/** What Settings learns from the app: the shortcut that works now, and the last problem. */
export interface ShortcutStatus {
  accelerator: string | null;
  error?: "taken" | "invalid";
  tried?: string;
}

/** The bridge the app gives the workbench (app/workbench-preload.cjs); absent in a browser tab. */
export interface ShortcutBridge {
  get: () => Promise<ShortcutStatus>;
  set: (accelerator: string | null) => Promise<ShortcutStatus>;
}
declare global {
  interface Window {
    agentConnector?: {
      displays?: () => Promise<{ id: string; label: string }[]>;
      shortcut: ShortcutBridge;
      openApiChat?: (provider: string) => Promise<boolean>;
      apiSpending?: () => Promise<import("../../src/api-routes/provider-catalog.ts").Spending[] | null>;
      openApiReporting?: (provider: string) => Promise<boolean>;
      editApiLimits?: (provider: string) => Promise<boolean>;
      openApiSetup?: (provider: string) => Promise<boolean>;
      openUsageKey?: (source: string) => Promise<boolean>;
    };
  }
}
