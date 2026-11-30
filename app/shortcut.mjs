// The app's global shortcut: from any app, open the most urgent waiting session
// (or, with nothing waiting, bring the workbench forward). Chosen in Settings →
// Notifications, kept in the app's own data folder so it's registered before
// any page loads. No Electron here: the registrar (Electron's globalShortcut)
// is passed in, so the rules are tested with plain Node.
//
// Rules:
// - Default Ctrl+Alt+A. A shortcut needs Ctrl or Alt (Shift and Win may join),
//   so it never takes a key you type with.
// - Changing it registers the new one first; the old one is let go only once
//   the new one is Windows' to give. If Windows says no (another app has it),
//   the old one stays and the answer says so.
// - If the saved one can't be registered at start, there's no shortcut and the
//   status says why, for Settings to show.

export const DEFAULT_SHORTCUT = "Control+Alt+A";
const MODIFIERS = ["Control", "Alt", "Shift", "Super"];
const KEY =
  /^(?:[A-Z0-9]|F(?:[1-9]|1[0-9]|2[0-4])|Space|Up|Down|Left|Right|Home|End|PageUp|PageDown|Insert|Delete|Backspace|Tab|Enter|Plus|-|=|,|\.|\/|;|'|\[|\]|\\|`)$/;

/** An accelerator as the page builds it: modifiers in order (Control, Alt, Shift, Super), Ctrl or Alt among them, then one key. */
export function validShortcut(accelerator) {
  if (typeof accelerator !== "string" || accelerator.length > 64) return false;
  const parts = accelerator.split("+");
  const key = parts.pop();
  if (!parts.length || parts.length > 3 || !KEY.test(key ?? "")) return false;
  let last = -1;
  for (const m of parts) {
    const at = MODIFIERS.indexOf(m);
    if (at <= last) return false; // unknown, repeated or out of order
    last = at;
  }
  return parts.includes("Control") || parts.includes("Alt");
}

export class Shortcut {
  /**
   * @param {object} o
   * @param {{ register: (a: string, f: () => void) => boolean, unregister: (a: string) => void }} o.registrar Electron's globalShortcut, or a fake.
   * @param {() => void} o.onPress
   * @param {() => (string | null | undefined)} o.load The saved shortcut: a string, null for off, undefined for never chosen.
   * @param {(a: string | null) => void} o.save
   */
  constructor({ registrar, onPress, load, save }) {
    this.registrar = registrar;
    this.onPress = onPress;
    this.load = load;
    this.save = save;
    /** The shortcut registered now, or null. */
    this.active = null;
    /** The last problem: { error: "taken" | "invalid", tried } or null. */
    this.problem = null;
  }

  /** What Settings shows: the shortcut that works now, and the last problem, if any. */
  status() {
    return { accelerator: this.active, ...(this.problem ?? {}) };
  }

  #register(accelerator) {
    try {
      return this.registrar.register(accelerator, this.onPress) === true;
    } catch {
      return false; // Electron throws on one it can't parse
    }
  }

  /** At start: the saved shortcut, or the default if none was ever chosen. */
  start() {
    let wanted;
    try {
      wanted = this.load();
    } catch {
      wanted = undefined; // unreadable: as if never chosen
    }
    if (wanted === undefined) wanted = DEFAULT_SHORTCUT;
    if (wanted === null) return this.status(); // turned off
    if (!validShortcut(wanted)) this.problem = { error: "invalid", tried: String(wanted) };
    else if (this.#register(wanted)) this.active = wanted;
    else this.problem = { error: "taken", tried: wanted };
    return this.status();
  }

  /** A new shortcut (or null for none). The current one stays until the new one is registered. */
  set(accelerator) {
    if (accelerator === null) {
      if (this.active) this.registrar.unregister(this.active);
      this.active = null;
      this.problem = null;
      this.save(null);
      return this.status();
    }
    if (!validShortcut(accelerator)) {
      this.problem = { error: "invalid", tried: String(accelerator) };
      return this.status();
    }
    if (accelerator === this.active) {
      this.problem = null;
      return this.status();
    }
    if (!this.#register(accelerator)) {
      this.problem = { error: "taken", tried: accelerator };
      return this.status();
    }
    if (this.active) this.registrar.unregister(this.active);
    this.active = accelerator;
    this.problem = null;
    this.save(accelerator);
    return this.status();
  }

  /** On quit. */
  stop() {
    if (this.active) this.registrar.unregister(this.active);
  }
}
