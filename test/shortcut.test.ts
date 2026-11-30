// The global shortcut: the app's rules (app/shortcut.mjs) against a fake
// registrar that, like Windows, can refuse a key another app holds; and how
// Settings turns a key press into a shortcut (web/src/shortcut.ts).
import { test } from "node:test";
import assert from "node:assert/strict";
import { DEFAULT_SHORTCUT, Shortcut, validShortcut } from "../app/shortcut.mjs";
import { prettyShortcut, shortcutFromKey } from "../web/src/shortcut.ts";

/** Windows, as far as the shortcut can tell: some keys are another app's. */
function fakeWindows(taken: string[] = []) {
  const held = new Map<string, () => void>();
  return {
    held,
    register(a: string, f: () => void) {
      if (taken.includes(a) || held.has(a)) return false;
      held.set(a, f);
      return true;
    },
    unregister(a: string) {
      held.delete(a);
    },
  };
}
function setup(o: { taken?: string[]; saved?: string | null } = {}) {
  const windows = fakeWindows(o.taken);
  const saves: Array<string | null> = [];
  let presses = 0;
  const s = new Shortcut({
    registrar: windows,
    onPress: () => presses++,
    load: () => ("saved" in o ? o.saved : undefined),
    save: (a: string | null) => saves.push(a),
  });
  return { s, windows, saves, presses: () => presses };
}

test("Ctrl+Alt+A by default, registered at start, and a press reaches the app", () => {
  const { s, windows, presses } = setup();
  assert.deepEqual(s.start(), { accelerator: DEFAULT_SHORTCUT });
  assert.equal(DEFAULT_SHORTCUT, "Control+Alt+A");
  windows.held.get("Control+Alt+A")!();
  assert.equal(presses(), 1);
});

test("a saved shortcut, or none, is what starts", () => {
  const chosen = setup({ saved: "Control+Shift+F9" });
  assert.deepEqual(chosen.s.start(), { accelerator: "Control+Shift+F9" });
  const off = setup({ saved: null });
  assert.deepEqual(off.s.start(), { accelerator: null });
  assert.equal(off.windows.held.size, 0);
});

test("taken at start: no shortcut, and the status says which and why", () => {
  const { s } = setup({ taken: ["Control+Alt+A"] });
  assert.deepEqual(s.start(), { accelerator: null, error: "taken", tried: "Control+Alt+A" });
});

test("changing it: the new one is registered first, then the old one let go and the new one saved", () => {
  const { s, windows, saves } = setup();
  s.start();
  assert.deepEqual(s.set("Alt+Shift+W"), { accelerator: "Alt+Shift+W" });
  assert.deepEqual([...windows.held.keys()], ["Alt+Shift+W"]);
  assert.deepEqual(saves, ["Alt+Shift+W"]);
});

test("a new one Windows won't give: the old one keeps working, nothing saved, and the status says so", () => {
  const { s, windows, saves } = setup({ taken: ["Control+Alt+T"] });
  s.start();
  assert.deepEqual(s.set("Control+Alt+T"), { accelerator: "Control+Alt+A", error: "taken", tried: "Control+Alt+T" });
  assert.deepEqual([...windows.held.keys()], ["Control+Alt+A"]);
  assert.deepEqual(saves, []);
  // A later good choice clears the problem.
  assert.deepEqual(s.set("Control+Alt+Y"), { accelerator: "Control+Alt+Y" });
});

test("one that isn't a shortcut is refused before Windows is asked; turning it off lets go and saves none", () => {
  const { s, windows, saves } = setup();
  s.start();
  assert.deepEqual(s.set("A"), { accelerator: "Control+Alt+A", error: "invalid", tried: "A" });
  assert.deepEqual(s.set("Shift+A"), { accelerator: "Control+Alt+A", error: "invalid", tried: "Shift+A" });
  assert.deepEqual(s.set(null), { accelerator: null });
  assert.equal(windows.held.size, 0);
  assert.deepEqual(saves, [null]);
  assert.deepEqual(s.set("Control+Alt+A"), { accelerator: "Control+Alt+A" }); // and back on
});

test("valid shortcuts: Ctrl or Alt, modifiers in order, one known key", () => {
  for (const ok of ["Control+Alt+A", "Alt+F4", "Control+Shift+Super+K", "Control+1", "Alt+Space", "Control+Alt+Up"]) assert.ok(validShortcut(ok), ok);
  for (const no of ["A", "Shift+A", "Super+A", "Alt+Control+A", "Control+Control+A", "Control+", "Control+Alt+Ä", "Control+Alt+F25", null, 5])
    assert.ok(!validShortcut(no), String(no));
});

const press = (code: string, mods: Partial<Record<"ctrlKey" | "altKey" | "shiftKey" | "metaKey", boolean>> = {}, key = code) => ({
  key,
  code,
  ctrlKey: false,
  altKey: false,
  shiftKey: false,
  metaKey: false,
  ...mods,
});

test("recording: a key press becomes a shortcut in the app's format, by key position", () => {
  assert.equal(shortcutFromKey(press("KeyA", { ctrlKey: true, altKey: true }, "a")), "Control+Alt+A");
  assert.equal(shortcutFromKey(press("KeyA", { altKey: true, ctrlKey: true, shiftKey: true, metaKey: true }, "A")), "Control+Alt+Shift+Super+A");
  assert.equal(shortcutFromKey(press("Digit1", { ctrlKey: true }, "!")), "Control+1"); // Shift's symbol doesn't matter
  assert.equal(shortcutFromKey(press("F9", { altKey: true })), "Alt+F9");
  assert.equal(shortcutFromKey(press("ArrowUp", { ctrlKey: true })), "Control+Up");
  assert.equal(shortcutFromKey(press("ControlLeft", { ctrlKey: true }, "Control")), "modifiers"); // still choosing
  assert.equal(shortcutFromKey(press("KeyA", { shiftKey: true }, "A")), "needs-ctrl-or-alt");
  assert.equal(shortcutFromKey(press("IntlBackslash", { ctrlKey: true }, "<")), "unsupported");
  for (const code of ["KeyZ", "Digit0", "F24", "Space", "Comma", "Backslash"]) {
    const got = shortcutFromKey(press(code, { ctrlKey: true }));
    assert.ok(validShortcut(got), `${code} → ${got}`); // what Settings records, the app accepts
  }
});

test("shown the Windows way", () => {
  assert.equal(prettyShortcut("Control+Alt+A"), "Ctrl+Alt+A");
  assert.equal(prettyShortcut("Control+Super+F9"), "Ctrl+Win+F9");
  assert.equal(prettyShortcut(null), "None");
});
