import assert from "node:assert/strict";
import test from "node:test";
import { providers, settingsRoutes } from "../web/src/settings-routes.ts";
import { searchSettings } from "../web/src/settings-search.ts";

test("Cursor and Grok Build resolve to the same managed integration and report", () => {
  for (const name of ["Cursor", "Grok Build", "Cursor (Grok Build)"]) {
    assert.equal(searchSettings(name).find((r) => r.id === "agents")?.title, "Cursor (Grok Build)");
    assert.equal(searchSettings(name + " usage").find((r) => r.id === "usage")?.provider, "grok");
    assert.equal(searchSettings(name + " startup")[0]?.target, "grok-configuration");
  }
});

test("notifications find both styles and nested controls without changing the selected style", () => {
  for (const [query, target] of Object.entries({
    "Desktop waiting strip": "set-strip",
    "Traditional strip": "set-strip-style",
    "Agent HUD": "set-strip-style",
    "HUD layout": "set-hud-orientation",
    "HUD visibility": "set-hud-agents",
    "Allowance rings": "set-hud-indicators",
    Envelope: "set-hud-animation",
    "Quiet hours": "set-strip-quiet",
    "Privacy mode": "set-strip-privacy",
    "Notification sounds": "set-strip-sounds",
    "Edge snapping": "set-strip-snap",
    "Reduced motion": "set-strip-motion",
    Monitor: "set-strip-monitor",
    Opacity: "set-strip-opacity",
    "Notification previews": "set-strip-previews",
    "Keyboard shortcut": "set-shortcut",
  })) {
    const hit = searchSettings(query).find((r) => r.id === "notifications");
    assert.equal(hit?.target, target, query);
    assert.equal(hit?.provider, undefined);
  }
});

test("the directory retains every public entry and scopes each integration without disclosing runtime data", () => {
  const empty = searchSettings("  ");
  assert.deepEqual(
    empty.slice(0, settingsRoutes.length).map((r) => r.id),
    settingsRoutes.map((r) => r.id),
  );
  assert.deepEqual(
    empty.slice(settingsRoutes.length).map((r) => r.provider),
    providers.map(([id]) => id),
  );
  for (const route of settingsRoutes) assert.equal(searchSettings(route.title)[0]?.id, route.id, route.title);
  for (const [id, name] of providers) {
    assert.equal(searchSettings(name)[0].provider, id);
    assert.equal(searchSettings(name)[0].id, "agents");
    for (const [term, page, target] of [
      ["integration details", "agents", id + "-details"],
      ["usage report", "usage", "usage-activity"],
      ["billing", "billing", "budget-" + id],
      ["access rules", "messaging", "access-rules"],
      ["diagnostics", "capabilities", undefined],
    ] as const) {
      const item = searchSettings(name + " " + term)[0];
      assert.deepEqual([item.id, item.provider, item.target], [page, id, target], name + " " + term);
    }
  }
  for (const q of [
    "owner@example.com",
    "Synthetic secret title 69",
    "Unlisted client",
    "Grok CLI budget",
    "Grok Bot usage",
    "Claude Code sign out",
    "Codex theme",
    "Muse API key",
    "OpenAI API usage",
  ])
    assert.deepEqual(searchSettings(q), [], q);
});

test("current labels and former names select the correct scope and never confuse API setup with native budgets", () => {
  for (const [query, provider, target] of [
    ["Claude Agent API", "claude", "claude-api-preview"],
    ["Anthropic API", "claude", "claude-api-preview"],
    ["  xAI   API ", "grok", "api-xai-api-agent"],
    ["OpenAI API", "codex", "api-openai-api-agent"],
    ["DSH API", "deepseek", "api-deepseek-api-agent"],
    ["Claude Agent usage", "claude-agent", "claude-agent-budget"],
    ["Anthropic API usage", "claude-agent", "claude-agent-budget"],
    ["Claude Agent budget", "claude-agent", "claude-agent-budget"],
    ["Anthropic API billing", "claude-agent", "claude-agent-budget"],
    ["Claude budget", "claude", "budget-claude"],
    ["Claude approval requests", "claude", "agent-claude-approvals"],
    ["Codex default model", "codex", "codex-model"],
    ["DSH supported sessions", "deepseek", "deepseek-sessions"],
    ["Grok Build startup", "grok", "grok-configuration"],
    ["Claude Code hooks", "claude", "claude-details"],
    ["CodeX reset times", "codex", "usage-activity"],
  ]) {
    const item = searchSettings(query)[0];
    assert.deepEqual([item.provider, item.target], [provider, target], query);
  }
});

test("search distinguishes ambiguous labels, keeps old aliases, opens controls and omits suspended reports", () => {
  const targets = (query: string) => searchSettings(query).map((r) => r.target);
  assert.deepEqual(targets("plan limits"), ["usage-allowance", "set-strip-limits"]);
  assert.deepEqual(
    searchSettings("plan limits", true).map((r) => r.target),
    ["set-strip-limits"],
  );
  assert.ok(targets("models").includes("usage-activity"));
  assert.ok(targets("models").includes("claude-model"));
  for (const q of ["", "Usage report", "allowances", "usage", "Codex", "Grok tokens", "budget", "models"])
    assert.ok(!searchSettings(q, true).some((r) => r.id === "usage"));
  for (const [q, expected] of Object.entries({
    "Raw logs": "set-activity",
    "Message width": "set-width",
    Appearance: "set-appearance",
    "Sign-out": "set-browsers",
    "Add integration": "integration-catalog",
    "Session pairs": "ms-open-pairs",
    "Agent tools": "ms-open-tools",
    "First contact": "ms-first-contact",
    "Projects and directions": "ms-open-projects",
    "Access rules": "access-rules",
    "Project exceptions": "ms-consent",
    "Provider shortcuts": "access-rules",
    "Provider rules": "billing-providers",
    "Claude approval routing": "agent-claude-approvals",
    "Spending limits and billing rules": "billing-default",
    "Approval routing and agent trust": "access-rules",
    "Require first-contact approval": "ms-first-contact",
    "Messaging limits": "ms-open-limits",
    "Retention, purge and cleanup": "ms-open-data",
    "Data & privacy": "ms-open-data",
    "Shared Memory": "memory-sessions",
    "Memory records": "memory-records",
    "Screen position": "set-strip-position",
    "Billing mode": "billing-default",
    "Offline billing simulator": "api-routes",
    "Integration health": "diagnostic-providers",
    "5-hour limit": "usage-allowance",
    "Reset times": "usage-allowance",
    "Pending reservations": "usage-budget",
  }))
    assert.equal(targets(q)[0], expected, q);
});
