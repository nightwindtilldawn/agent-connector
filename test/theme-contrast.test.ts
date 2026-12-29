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

test("reply placeholders, activity labels, counts and strip metadata use a role that meets AA on their actual surfaces", () => {
  for (const selector of [".composer textarea::placeholder", ".t-live {", ".bar-count {"]) {
    const rule = css.slice(css.indexOf(selector), css.indexOf("}", css.indexOf(selector)));
    assert.match(rule, /color: var\(--color-fg-muted\)/, selector);
  }
  const notifications = readFileSync(new URL("../web/src/notifications.css", import.meta.url), "utf8");
  const rules = [...notifications.matchAll(/([^{}]+)\{([^{}]*)\}/g)];
  for (const selector of [".notify-sub", ".notify-age", ".notify-id", ".notify-allowances"]) {
    const rule = rules.findLast(
      ([, names, body]) =>
        names
          .trim()
          .split(/\s*,\s*/)
          .includes(selector) && /(?:^|;)\s*color:/.test(body),
    );
    assert.match(rule?.[2] ?? "", /(?:^|;)\s*color:\s*var\(--color-fg-secondary\)/, selector);
  }
  for (const [i, palette] of [light, dark, system].entries()) {
    const fill = [...css.matchAll(/--composer-bg:\s*(#[a-f0-9]{6})/gi)][i]?.[1];
    assert.ok(fill && ratio(palette["fg-muted"], fill) >= TEXT, `composer-bg in palette ${i}`);
    for (const name of ["bg-raised", "bg-surface", "bg-hover", "bg-pressed"]) {
      assert.ok(ratio(palette["fg-secondary"], palette[name]) >= TEXT, `notification metadata on ${name} in palette ${i}`);
    }
  }
});
test("forced colors retain the provider silhouette in system ink", () => {
  assert.match(css, /@media \(forced-colors: active\) \{[^}]*\.agent-logo-mask, \.agent-logo-fallback \{[^}]*background: CanvasText/);
});

test("expandable request summaries keep the shared focus indicator", () => {
  assert.match(css, /\.card summary:focus-visible \{[^}]*var\(--color-focus-ring\)/);
});

/** [foreground, backgrounds, minimum] */
const PAIRS: Array<[string, string[], number]> = [
  ["fg-primary", ["bg-canvas", "bg-sidebar", "bg-surface", "bg-raised", "bg-inset", "bg-hover", "bg-pressed", "bg-selected", "bg-selected-hover"], TEXT],
  ["fg-secondary", ["bg-canvas", "bg-sidebar", "bg-surface", "bg-raised", "bg-hover", "bg-pressed", "bg-selected", "bg-selected-hover"], TEXT],
  ["fg-muted", ["bg-canvas", "bg-sidebar", "bg-surface", "bg-raised", "bg-inset", "bg-hover", "bg-selected-hover"], TEXT],
  ["accent-fg", ["bg-surface", "bg-raised", "bg-selected", "bg-selected-hover"], TEXT],
  ["accent-on", ["accent-fill", "accent-hover", "accent-pressed"], TEXT],
  ["danger-on", ["danger-fill", "danger-hover", "danger-pressed"], TEXT],
  ["success-fg", ["success-bg", "bg-raised", "bg-surface"], TEXT],
  ["warning-fg", ["warning-bg", "bg-raised", "bg-surface", "bg-hover", "bg-pressed"], TEXT],
  ["danger-fg", ["danger-bg", "bg-raised", "bg-surface", "bg-hover", "bg-pressed"], TEXT],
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

// The top bar is drawn on --panel (the sidebar's and Windows' caption buttons' surface, app/titlebar.mjs), not
// yet on a spec surface: what it draws there must still meet AA. Its hover, pressed, selected and chip pairs
// are spec pairs, checked above.
const panelOf = (selector: string, from = 0) => {
  const at = css.indexOf(`${selector} {`, from);
  return /--panel:\s*(#[0-9a-f]{6})/i.exec(css.slice(at, css.indexOf("}", at)))![1].toLowerCase();
};
const TOP_BAR: Array<[string, number]> = [
  ["fg-primary", TEXT], // the name and ordinary percentages
  ["fg-secondary", TEXT], // icons and "+N"
  ["warning-fg", TEXT], // a percentage from 70%
  ["danger-fg", TEXT], // a percentage from 90%
  ["accent-fill", NON_TEXT], // an ordinary limit's or a balance's arc
  ["border-control", NON_TEXT], // a dashed ring with nothing to measure
  ["focus-ring", NON_TEXT],
];
for (const [theme, tokens, panel] of [
  ["light", light, panelOf(":root")],
  ["dark", dark, panelOf(':root[data-theme="dark"]')],
] as const) {
  test(`${theme}: the top bar's text, rings and focus meet WCAG 2.2 AA on its surface (${panel})`, () => {
    const failures = TOP_BAR.filter(([fg, min]) => ratio(tokens[fg], panel) < min).map(
      ([fg, min]) => `${fg}: ${ratio(tokens[fg], panel).toFixed(3)}:1, needs ${min}:1`,
    );
    assert.deepEqual(failures, []);
  });
}
