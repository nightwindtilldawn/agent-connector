import { integrationForSource, sourceForIntegration } from "../web/src/usage-sources.ts";
import { showsClient } from "../web/src/settings-clients.ts";
// The shared component system of docs/ui-components.md: its stylesheet uses only the design tokens and the
// colour roles, every token it names exists, Settings composes the components instead of its own controls, and
// the older control classes stay in the files that still use them (the list below can only shrink).
import { settingsRoutes, findSettings, settingsTarget } from "../web/src/settings-routes.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";

const read = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
const tokens = read("web/src/ui/tokens.css");
const ui = read("web/src/ui/ui.css");
const styles = read("web/src/styles.css");
const guide = read("docs/ui-components.md");
const web = readdirSync(new URL("../web/src", import.meta.url), { encoding: "utf8", recursive: true })
  .map((file) => file.replaceAll("\\", "/"))
  .filter((file) => file.endsWith(".tsx") && !file.startsWith("ui/"));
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
  "SettingsDirectory.tsx",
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
const LEGACY: Record<string, Record<string, number>> = {
  "wb-btn": {
    "ImportGrouping.tsx": 3,
    "TaskForms.tsx": 2,
    "Workbench.tsx": 49,
    "WorkstreamActivity.tsx": 4,
    "Workstreams.tsx": 2,
  },
  "set-button": { "BoardGuidelines.tsx": 3, "BoardOffers.tsx": 4, "Messages.tsx": 13, "OperationApprovals.tsx": 3, "TaskCard.tsx": 3, "Workbench.tsx": 1 },
  "ms-input": { "BoardOffers.tsx": 1 },
  "icon-button": { "TopBar.tsx": 5 },
  segmented: {},
  "ms-button": {},
  "ms-notice": {},
  "ms-check": {},
  "ms-badge": {},
  "ms-confirm": {},
  "ms-field-error": {},
};

/** Class words are a migration inventory of source references, not a count of instances on screen. */
const classWords = (text: string) => [...text.matchAll(/["'`]([^"'`\n]*)["'`]/g)].flatMap((m) => m[1].split(/[\s${}]+/));
const words = Object.fromEntries(web.map((file) => [file, classWords(source[file])]));

test("the older control classes stay where they are and spread no further", () => {
  for (const [name, allowed] of Object.entries(LEGACY)) {
    const actual: Record<string, number> = {};
    for (const file of web) {
      const count = words[file].filter((word: string) => word === name).length;
      if (count) actual[file] = count;
    }
    assert.deepEqual(actual, allowed, `.${name}: compose ./ui for new controls. Reduce this inventory and update the guide after migration.`);
  }
});

// Native control sites without a legacy class must not spread either. Count
// per file and element, including nested features. Keep special semantics
// (Settings tabs, native radios and inert Markdown checkboxes) in the count.
const NATIVE = {
  "App.tsx": { button: 1, details: 1 },
  "BoardGuidelines.tsx": { button: 3, textarea: 1, details: 2 },
  "BoardOffers.tsx": { button: 4, input: 1, select: 1, details: 2 },
  "BoardReviews.tsx": { details: 1 },
  "BoardRoles.tsx": { details: 1 },
  "ClaudeTaskSettings.tsx": { textarea: 1 },
  "ConversationPane.tsx": { button: 2 },
  "EvidenceSearch.tsx": { input: 1, select: 1 },
  "ImportGrouping.tsx": { button: 3, input: 2, select: 1 },
  "KnowledgeSettings.tsx": { select: 1 },
  "Messages.tsx": { button: 21, input: 1, select: 2, details: 1 },
  "MessagingPermissions.tsx": { input: 1, select: 3 },
  "MessagingSettings.tsx": { input: 1 },
  "OpenInApp.tsx": { button: 1 },
  "OperationApprovals.tsx": { button: 3, details: 2 },
  "OwnerRecords.tsx": { input: 1, textarea: 1, select: 2 },
  "ProjectSettings.tsx": { details: 1 },
  "ProjectTrust.tsx": { input: 2, select: 1 },
  "ReplyBox.tsx": { button: 2, textarea: 1 },
  "RequestCard.tsx": { input: 1 },
  "RunPlan.tsx": { button: 2, select: 1 },
  "SessionMemory.tsx": { input: 1 },
  "Sidebar.tsx": { button: 12, input: 2, details: 1 },
  "Stats.tsx": { details: 1 },
  "TaskCard.tsx": { button: 3, details: 5 },
  "TaskForms.tsx": { button: 2, input: 7, textarea: 3, select: 4 },
  "TopBar.tsx": { button: 13, input: 2, select: 1 },
  "Transcript.tsx": { button: 5, details: 1 },
  "UpdateNotice.tsx": { button: 2 },
  "Workbench.tsx": { button: 50, input: 3, select: 1, details: 2 },
  "WorkstreamActivity.tsx": { button: 4 },
  "Workstreams.tsx": { button: 2, input: 4, select: 2 },
  "markdown.tsx": { input: 1 },
  "rich/CopyButton.tsx": { button: 1 },
  "settingsParts.tsx": { input: 2, select: 1 },
  "strip.tsx": { button: 9 },
};

test("native controls outside shared UI stay at the recorded sites, including nested features", () => {
  const found: Record<string, Record<string, number>> = {};
  for (const file of web) {
    for (const name of ["button", "input", "textarea", "select", "details"]) {
      const count = tags(source[file], name).length;
      if (count) {
        found[file] ??= {};
        found[file][name] = count;
      }
    }
  }
  assert.deepEqual(found, NATIVE, "Use shared controls for new actions. Reduce the counts when migrating an existing view.");
  const [task] = tags(source["markdown.tsx"], "input");
  assert.match(task, /type="checkbox".*disabled readOnly/, "a Markdown task only illustrates the agent's text");
});

test("migrated decision, usage, session creation and role actions stay on shared controls", () => {
  for (const file of ["RequestCard.tsx", "HeldMessageCard.tsx", "Stats.tsx", "Limits.tsx", "NewSession.tsx", "BoardRoles.tsx"]) {
    for (const tag of ["button", "input", "select", "textarea"]) {
      const raw = tags(source[file], tag);
      // A provider question may require an unanswered native radio group.
      if (file === "RequestCard.tsx" && tag === "input") {
        assert.equal(raw.length, 1);
        assert.match(raw[0], /type="radio"/);
      } else assert.deepEqual(raw, [], `${file} draws a local ${tag}`);
    }
  }
});

test("the local directory preserves every Settings entry and resolves existing names and contextual aliases", () => {
  const names = (query: string) => findSettings(query).map((r) => r.id);
  assert.deepEqual(
    names("  "),
    settingsRoutes.map((r) => r.id),
  );
  assert.equal(new Set(names("")).size, settingsRoutes.length);
  assert.deepEqual(
    settingsRoutes.map((r) => r.title),
    ["Settings", "Notifications", "Integrations", "Usage", "Spending controls", "Access", "Knowledge", "Diagnostics"],
  );
  for (const [query, id] of Object.entries({
    General: "general",
    Notifications: "notifications",
    "Display mode": "notifications",
    "Show when": "notifications",
    "Working sessions": "notifications",
    "Dark mode": "general",
    " RAW   LOGS ": "general",
    Appearance: "general",
    Conversations: "general",
    "sign out": "messaging",
    "Browser access": "messaging",
    "waiting strip": "notifications",
    "Desktop waiting strip": "notifications",
    "Keyboard shortcut": "notifications",
    "Desktop notifications": "notifications",
    "message width": "general",
    "Conversation display": "general",
    "Activity display": "general",
    revoke: "messaging",
    "Usage & Billing": "billing",
    "Access & Security": "messaging",
    Capabilities: "capabilities",
    Agents: "agents",
    "Claude hooks": "agents",
    budgets: "billing",
    "account diagnostics": "capabilities",
    "session pairs": "messaging",
    "Project memory": "knowledge",
  })) {
    assert.deepEqual(names(query), [id]);
  }
  for (const name of ["Muse", "DeepSeek", "Grok Build", "Codex", "Antigravity"]) assert.deepEqual(names(name), ["agents"]);
  assert.deepEqual(names("Synthetic secret title 69"), []);
});

test("search aliases reveal the consolidated row even on the selected page", () => {
  for (const [id, target, queries] of [
    ["general", "set-activity", ["log", "RAW", "Conversations", "Raw logs", "compact", "activity display"]],
    ["general", "set-width", ["wide", "message width", "Conversation width", "layout"]],
    ["general", "set-appearance", ["theme", "Appearance", "Dark mode"]],
    ["messaging", "set-browsers", ["browser access", "device", "devices", "paired", " SIGN   out ", "sign-out", "revoke"]],
  ] as const) {
    for (const query of queries) {
      assert.ok(
        findSettings(query).some((route) => route.id === id),
        query,
      );
      assert.equal(settingsTarget(id, query), target, query);
    }
  }
  assert.equal(settingsTarget("messaging", "agent access"), "ms-open-access");
});

test("session shortcuts retain the source and offer only its matching settings", () => {
  for (const [source, provider] of [
    ["claude", "claude"],
    ["grok-acp", "grok"],
    ["muse-acp", "muse"],
    ["codex", "codex"],
    ["deepseek", "deepseek"],
    ["antigravity", "antigravity"],
  ]) {
    assert.equal(integrationForSource(source), provider);
    assert.equal(sourceForIntegration(provider), source);
  }
  assert.equal(integrationForSource("antigravity-acp"), "antigravity");
  for (const source of ["grok", "grok-bot", "unknown"]) assert.equal(integrationForSource(source), undefined);
});

test("Diagnostics keeps client evidence in the matching provider view", () => {
  const fixtures = {
    claude: ["claude-native", "claude-path"],
    "claude-agent": ["claude-agent-sdk"],
    codex: ["codex-native"],
    grok: ["grok-standalone", "grok-unified", "grok-native"],
    antigravity: ["antigravity-desktop", "antigravity-cli"],
    muse: ["muse-native"],
  };
  for (const [provider, names] of Object.entries(fixtures)) {
    for (const name of names) {
      for (const suffix of ["", "/image", "/version"]) {
        assert.deepEqual(
          Object.keys(fixtures).filter((id) => showsClient(id, name + suffix)),
          [provider],
        );
      }
      assert.equal(showsClient(provider, name + "/other"), false);
    }
  }
});

test("Settings keeps the old spending name and points nested searches at their controls", () => {
  for (const term of ["Usage & Billing", "usage and billing", "budget"]) assert.equal(findSettings(term)[0].id, "billing");
  for (const [term, target] of [
    ["session pairs", "ms-open-pairs"],
    ["sign out", "set-browsers"],
    ["agent tools", "ms-open-tools"],
  ]) {
    assert.equal(settingsTarget(findSettings(term)[0].id, term), target);
  }
});
