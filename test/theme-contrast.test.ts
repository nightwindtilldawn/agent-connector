// The colour roles of docs/ui-color-theme-spec.md: the stylesheet defines exactly the spec's values, once per
// theme (Windows' dark setting gets the same values as the explicit Dark theme), and the pairs the UI draws meet
// WCAG 2.2 AA by the unrounded contrast ratio.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const css = readFileSync(new URL("../web/src/styles.css", import.meta.url), "utf8");
const spec = readFileSync(new URL("../docs/ui-color-theme-spec.md", import.meta.url), "utf8");

/** The --color-* declarations in the first rule block opened by `selector`. */
function tokensOf(selector: string, from = 0): Record<string, string> {
  const at = css.indexOf(`${selector} {`, from);
  assert.ok(at >= 0, `no ${selector} block`);
  const body = css.slice(at, css.indexOf("}", at));
  return Object.fromEntries([...body.matchAll(/--color-([\w-]+):\s*([^;]+);/g)].map((m) => [m[1], m[2].trim().toLowerCase()]));
}
const light = tokensOf(":root");
const dark = tokensOf(':root[data-theme="dark"]');
const system = tokensOf(':root:not([data-theme="light"])', css.indexOf("@media (prefers-color-scheme: dark)"));

/** The spec's token table: name → [light, dark]. */
const table = Object.fromEntries(
  [...spec.matchAll(/^\| `([\w-]+)` \| `([^`]+)` \| `([^`]+)` \|/gm)].map((m) => [m[1], [m[2].toLowerCase(), m[3].toLowerCase()]]),
);

test("the stylesheet defines every role of the spec, with its values, in light, dark and system dark", () => {
  assert.equal(Object.keys(table).length, 36);
  assert.deepEqual(light, Object.fromEntries(Object.entries(table).map(([k, [l]]) => [k, l])));
  assert.deepEqual(dark, Object.fromEntries(Object.entries(table).map(([k, [, d]]) => [k, d])));
  assert.deepEqual(system, dark);
});

const luminance = (hex: string) => {
  const [r, g, b] = [1, 3, 5].map((i) => {
    const c = Number.parseInt(hex.slice(i, i + 2), 16) / 255;
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};
const ratio = (a: string, b: string) => {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
};

const TEXT = 4.5;
const NON_TEXT = 3;
/** [foreground, backgrounds, minimum] */
const PAIRS: Array<[string, string[], number]> = [
  ["fg-primary", ["bg-canvas", "bg-sidebar", "bg-surface", "bg-raised", "bg-inset", "bg-hover", "bg-pressed", "bg-selected", "bg-selected-hover"], TEXT],
  ["fg-secondary", ["bg-canvas", "bg-sidebar", "bg-surface", "bg-raised", "bg-hover", "bg-pressed", "bg-selected", "bg-selected-hover"], TEXT],
  ["fg-muted", ["bg-canvas", "bg-sidebar", "bg-surface", "bg-raised", "bg-inset", "bg-hover", "bg-selected-hover"], TEXT],
  ["accent-fg", ["bg-surface", "bg-raised", "bg-selected", "bg-selected-hover"], TEXT],
  ["accent-on", ["accent-fill", "accent-hover", "accent-pressed"], TEXT],
  ["danger-on", ["danger-fill", "danger-hover", "danger-pressed"], TEXT],
  ["success-fg", ["success-bg", "bg-raised", "bg-surface"], TEXT],
  ["warning-fg", ["warning-bg", "bg-raised", "bg-surface", "bg-hover"], TEXT],
  ["danger-fg", ["danger-bg", "bg-raised", "bg-surface", "bg-hover"], TEXT],
  ["info-fg", ["info-bg", "bg-raised", "bg-surface"], TEXT],
  ["border-control", ["bg-surface", "bg-raised", "bg-sidebar", "bg-selected-hover"], NON_TEXT],
  ["focus-ring", ["bg-surface", "bg-raised", "bg-sidebar", "bg-selected", "bg-selected-hover"], NON_TEXT],
  ["accent-fill", ["bg-surface", "bg-raised", "bg-selected", "bg-selected-hover"], NON_TEXT],
];

for (const [theme, tokens] of [
  ["light", light],
  ["dark", dark],
] as const) {
  test(`${theme}: text and control colours meet WCAG 2.2 AA on the surfaces they're drawn on`, () => {
    const failures: string[] = [];
    for (const [fg, backgrounds, min] of PAIRS)
      for (const bg of backgrounds) {
        const r = ratio(tokens[fg], tokens[bg]);
        if (r < min) failures.push(`${fg} on ${bg}: ${r.toFixed(3)}:1, needs ${min}:1`);
      }
    assert.deepEqual(failures, []);
  });
}
