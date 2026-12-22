// The shared component system of docs/ui-components.md: its stylesheet uses only the design tokens and the
// colour roles, every token it names exists, Settings composes the components instead of its own controls, and
// the older control classes stay in the files that still use them (the list below can only shrink).
import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";

const read = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
const tokens = read("web/src/ui/tokens.css");
const ui = read("web/src/ui/ui.css");
const styles = read("web/src/styles.css");
const guide = read("docs/ui-components.md");
const web = readdirSync(new URL("../web/src", import.meta.url)).filter((f) => f.endsWith(".tsx"));
const source = Object.fromEntries(web.map((f) => [f, read(`web/src/${f}`)]));

const defined = (css: string) => new Set([...css.matchAll(/(--[\w-]+)\s*:/g)].map((m) => m[1]));
const used = (css: string) => new Set([...css.matchAll(/var\((--[\w-]+)/g)].map((m) => m[1]));
const comments = (css: string) => css.replace(/\/\*[\s\S]*?\*\//g, "");

test("every token the components use is defined, as a design token or a colour role", () => {
  const known = new Set([...defined(tokens), ...[...defined(styles)].filter((name) => name.startsWith("--color-"))]);
  const missing = [...used(ui)].filter((name) => !known.has(name));
  assert.deepEqual(missing, []);
});

test("the component stylesheet draws colour only from the colour roles", () => {
  const body = comments(ui);
  assert.deepEqual(body.match(/#[0-9a-f]{3,8}\b/gi) ?? [], [], "a literal colour in ui.css: use a --color-* role or a token");
  assert.deepEqual(body.match(/\brgba?\(|\bhsla?\(/gi) ?? [], [], "a literal colour in ui.css");
});

// Spacing and timing come from the scale. A control's own size (a switch track, a badge's height) may stay in its
// rule; see "Component dimensions" in the guide.
test("the component stylesheet spaces and times only with tokens", () => {
  const literal = [];
  for (const [, property, value] of comments(ui).matchAll(/([\w-]+)\s*:\s*([^;{}]+)/g)) {
    if (!/^(margin|padding|gap|row-gap|column-gap|animation|transition)(-[\w-]+)?$/.test(property)) continue;
    const found = value
      .replace(/\bvar\([^)]*\)/g, "")
      .match(/-?\d*\.?\d+(px|ms|s)\b/g)
      ?.filter((n) => !/^-?[01]px$/.test(n));
    if (found?.length) literal.push(`${property}: ${value.trim()}`);
  }
  assert.deepEqual(literal, [], "a literal length or duration in ui.css: use a --space-*, --duration-* or other token");
});

test("every design token is documented in the guide", () => {
  const undocumented = [...defined(tokens)].filter((name) => !guide.includes(`\`${name}\``));
  assert.deepEqual(undocumented, []);
});

// Settings and its pages compose ./ui: no button, field or notice of their own.
const SETTINGS = [
  "Settings.tsx",
  "settingsParts.tsx",
  "BillingSettings.tsx",
  "RegistrySettings.tsx",
  "MessagingSettings.tsx",
  "MessagingPermissions.tsx",
  "MessagingReadiness.tsx",
  "KnowledgeSettings.tsx",
  "SessionMemory.tsx",
  "ProjectTrust.tsx",
  "OwnerRecords.tsx",
  "EvidenceSearch.tsx",
  "ClaudeTaskSettings.tsx",
  "AgentObservations.tsx",
];

/** Each JSX start tag `<name ...>` in `text`, braces and strings inside it skipped. */
function tags(text: string, name: string): string[] {
  const found: string[] = [];
  for (let at = text.indexOf(`<${name}`); at >= 0; at = text.indexOf(`<${name}`, at + 1)) {
    if (/\w/.test(text[at + name.length + 1] ?? "")) continue;
    let depth = 0;
    let quote = "";
    let end = at;
    for (; end < text.length; end++) {
      const c = text[end];
      if (quote) {
        if (c === quote) quote = "";
      } else if (depth === 0 && (c === '"' || c === "'")) quote = c;
      else if (c === "{") depth++;
      else if (c === "}") depth--;
      else if (c === ">" && depth === 0) break;
    }
    found.push(text.slice(at, end + 1));
  }
  return found;
}

test("Settings pages use the shared button, checkbox and disclosure, and fields take the shared input style", () => {
  for (const file of SETTINGS) {
    const text = source[file];
    assert.ok(text, `${file} is missing`);
    // The section list is a tablist, the one control Settings draws itself.
    const buttons = tags(text, "button").filter((tag) => !tag.includes('role="tab"'));
    assert.deepEqual(buttons, [], `${file} draws its own button: use <Button> or <IconButton>`);
    const fields = [...tags(text, "select"), ...tags(text, "textarea"), ...tags(text, "input")].filter(
      (tag) => !/type="(checkbox|radio)"/.test(tag) && !tag.includes("ui-input"),
    );
    assert.deepEqual(fields, [], `${file} has a field without the shared style: use a field component or className="ui-input"`);
    const checks = tags(text, "input").filter((tag) => /type="checkbox"/.test(tag));
    assert.deepEqual(checks, [], `${file} draws its own checkbox: use <Checkbox>`);
    // Project Trusted's mode is a native radio group (docs/ui-components.md, "Exceptions").
    const radios = tags(text, "input").filter((tag) => /type="radio"/.test(tag));
    if (file !== "ProjectTrust.tsx") assert.deepEqual(radios, [], `${file} draws its own radio button: use <ChoiceList> or <Segmented>`);
    assert.deepEqual(tags(text, "details"), [], `${file} draws its own disclosure: use <Disclosure>`);
  }
});

// A page's refresh is PageRefresh, in the header before Close (docs/ui-components.md, "Page refresh"): no page puts
// a control in the header, or draws the refresh icon, by itself.
test("a Settings page refreshes through PageRefresh, in the header", () => {
  const own = SETTINGS.filter((file) => file !== "settingsParts.tsx");
  for (const file of own) {
    assert.doesNotMatch(source[file], /<SettingsHeaderActions\b/, `${file} puts its own control in the header: use PageRefresh`);
    assert.doesNotMatch(source[file], /<RefreshIcon\b/, `${file} draws the refresh icon itself: use PageRefresh`);
  }
  for (const file of ["Settings.tsx", "BillingSettings.tsx"]) assert.match(source[file], /<PageRefresh\b/, `${file} lost its page refresh`);
  assert.doesNotMatch(source["BillingSettings.tsx"], />\s*Refresh\s*</, "Usage & Billing has a Refresh button besides the header's");
});

// The older control classes, by the files that still use them. A file leaves the list when its owner moves it to
// ./ui (docs/ui-components.md, "Adoption"); nothing is added.
const LEGACY: Record<string, string[]> = {
  "set-button": ["BoardGuidelines.tsx", "BoardOffers.tsx", "BoardRoles.tsx", "Messages.tsx", "OperationApprovals.tsx", "TaskCard.tsx", "Workbench.tsx"],
  "ms-input": ["BoardOffers.tsx", "BoardRoles.tsx"],
  segmented: ["Stats.tsx"],
  "icon-button": ["TopBar.tsx"],
  "ms-button": [],
  "ms-notice": [],
  "ms-check": [],
  "ms-badge": [],
  "ms-confirm": [],
  "ms-field-error": [],
};

/** Every whitespace-separated word inside a string literal of `text`: the class names it can render. */
const classWords = (text: string) => new Set([...text.matchAll(/["'`]([^"'`\n]*)["'`]/g)].flatMap((m) => m[1].split(/[\s${}]+/)));
const words = Object.fromEntries(web.map((file) => [file, classWords(source[file])]));

test("the older control classes stay where they are and spread no further", () => {
  for (const [name, allowed] of Object.entries(LEGACY)) {
    const users = web.filter((file) => words[file].has(name)).sort();
    const extra = users.filter((file) => !allowed.includes(file));
    assert.deepEqual(extra, [], `.${name} in ${extra.join(", ")}: compose ./ui instead`);
    const gone = allowed.filter((file) => !users.includes(file));
    assert.deepEqual(gone, [], `.${name} is no longer in ${gone.join(", ")}: take it off the list in this test and the guide`);
  }
});
