// The window's title bar: the app's colours and saved theme (app/titlebar.mjs), and which usage rings
// fit in the top bar before the rest go under "+N" (web/src/titlebar.ts).
import { test } from "node:test";
import assert from "node:assert/strict";
import { OVERLAY_HEIGHT, savedTheme, themeName, THEMES, titleBarOptions } from "../app/titlebar.mjs";
import { fitCount } from "../web/src/titlebar.ts";

test("the page names a theme; anything else is ignored", () => {
  assert.equal(themeName("light"), "light");
  assert.equal(themeName("dark"), "dark");
  assert.equal(themeName("system"), null); // the page resolves System before it tells the app
  assert.equal(themeName("#ff0000"), null); // never a colour
  assert.equal(themeName(undefined), null);
});

test("the saved theme opens the window; a missing or damaged file follows Windows", () => {
  assert.equal(savedTheme(JSON.stringify({ theme: "dark" }), "light"), "dark");
  assert.equal(savedTheme("", "dark"), "dark");
  assert.equal(savedTheme("{bad", "light"), "light");
  assert.equal(savedTheme(JSON.stringify({ theme: "blue" }), "light"), "light");
});

test("the controls take the top bar's colours, and the window its page's background", () => {
  assert.deepEqual(titleBarOptions("dark"), {
    titleBarStyle: "hidden",
    titleBarOverlay: { color: THEMES.dark.overlay, symbolColor: THEMES.dark.symbol, height: OVERLAY_HEIGHT },
    backgroundColor: THEMES.dark.background,
  });
  assert.equal(titleBarOptions("nonsense").titleBarOverlay.color, THEMES.light.overlay);
  // The same values as the page's own tokens (web/src/styles.css), so there's no seam.
  assert.deepEqual(THEMES.light, { overlay: "#ffffff", symbol: "#1d1d1b", background: "#f6f6f4" });
  assert.deepEqual(THEMES.dark, { overlay: "#1e1e1d", symbol: "#e8e8e4", background: "#161615" });
});

test("rings: all when they fit; otherwise as many as fit beside the +N button", () => {
  const five = [70, 70, 70, 70, 90];
  const all = 370 + 4 * 14;
  assert.equal(fitCount(five, all, 14, 44), 5);
  assert.equal(fitCount(five, all - 1, 14, 44), 4); // 4 rings + gaps + the button: 44 + 4 × 84 = 380 ≤ 425
  assert.equal(fitCount(five, 200, 14, 44), 1);
  assert.equal(fitCount(five, 100, 14, 44), 0); // only the button
  assert.equal(fitCount([], 0, 14, 44), 0);
});
