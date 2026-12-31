import assert from "node:assert/strict";
import { test } from "node:test";
import { moveIntegration } from "../web/src/integration-list.ts";
import { usageSources } from "../web/src/usage-sources.ts";
import { usageShortcut } from "../web/src/settings-routes.ts";
import { viewAt } from "../web/src/workspace.ts";
import { chargeTotals } from "../web/src/agent-usage.ts";
import { AGENTS, defaultAgents } from "../web/src/api.ts";

test("Cursor shows remapped Build history without listing an inactive CLI card", () => {
  const listed = usageSources(defaultAgents, {
    models: [{ agent: "grok-acp", model: "grok-4.7-build", origin: "grok", input: 10, output: 5, requests: null, period: 0 }],
    charges: [],
  });
  assert.ok(listed.ids.includes("grok-acp"));
  assert.ok(!listed.ids.includes("grok") && !listed.ids.includes("grok-bot"));
});

test("Cursor replaces empty import cards, while recorded CLI or Bot usage keeps its own report", () => {
  const empty = usageSources(defaultAgents, { models: [], charges: [] });
  assert.ok(empty.ids.includes("grok-acp"));
  assert.ok(!empty.ids.includes("grok") && !empty.ids.includes("grok-bot") && !empty.ids.includes("grok-build"));
  const { ids, chargesBySource } = usageSources(defaultAgents, {
    models: [
      { agent: "grok", model: "test", input: 1, output: 2, requests: 1, period: 0 },
      { agent: "grok-build", model: "test", input: 1, output: 2, requests: 1, period: 0 },
    ],
    charges: [{ integration: "grok-bot", source: "api", cents: 50, pending: 0 }],
  });
  assert.deepEqual(ids, [...defaultAgents, "grok", "grok-build", "grok-bot"]);
  assert.equal(chargesBySource.has("grok-acp"), false);
  assert.equal(chargesBySource.get("grok-bot")?.[0].cents, 50);
});

test("Changing personal shortcut order preserves the catalog and unknown integrations", () => {
  const ids = ["codex", "future", "claude"];
  assert.deepEqual(moveIntegration(ids, "claude", -1), ["codex", "claude", "future"]);
  assert.deepEqual(moveIntegration(ids, "codex", 1), ["future", "codex", "claude"]);
  assert.equal(moveIntegration(ids, "codex", -1), ids);
  assert.equal(moveIntegration(ids, "gone", 1), ids);
  assert.deepEqual(ids, ["codex", "future", "claude"]);
});

test("Usage is directly addressable. Local shortcuts distinguish reports from billing changes", () => {
  assert.equal(viewAt(new URL("http://localhost/?view=usage")), "usage");
  for (const q of [" Usage  report ", "Tokens", "allowance", "pending reservations"]) assert.equal(usageShortcut(q), true, q);
  for (const q of ["", "  ", "Provider Managed", "budget rules", "hooks", "billing", "sign out"]) assert.equal(usageShortcut(q), false, q);
});

test("Usage keeps the exact billing integration, including two operations on one source, without charging another report", () => {
  const charges = ["grok-native-owner", "grok-native-coding", "grok", "muse-acp-team", "antigravity-acp-owner", "other"].map((integration, i) => ({
    integration,
    source: "credits" as const,
    cents: i === 0 ? null : i,
    pending: i === 0 ? 1 : 0,
  }));
  const { ids, chargesBySource, usage } = usageSources(Object.keys(AGENTS), { models: [], charges });
  assert.deepEqual(ids, [...Object.keys(AGENTS), "other"]);
  assert.deepEqual(chargesBySource.get("grok-acp"), charges.slice(0, 2));
  assert.deepEqual(chargesBySource.get("grok"), [charges[2]]);
  assert.deepEqual(chargesBySource.get("muse-acp"), [charges[3]]);
  assert.equal(chargesBySource.has("antigravity"), false);
  assert.deepEqual(chargesBySource.get("antigravity-acp"), [charges[4]]);
  assert.deepEqual(chargesBySource.get("other"), [charges[5]]);
  assert.deepEqual(chargeTotals([...chargesBySource.values()].flat()), chargeTotals(usage.charges));
});

test("Usage preserves future and model-only sources, with no synthetic spending on paired reads", () => {
  const models = Array.from({ length: 18 }, (_, i) => ({ agent: "future-" + i, period: 0, model: "same", input: 1, output: 2, requests: null }));
  const { ids, usage, chargesBySource } = usageSources([], { models: [...models, models[0]], charges: [] });
  assert.deepEqual(
    ids,
    models.map((m) => m.agent),
  );
  assert.equal(usage.models.length, 19);
  assert.equal(chargesBySource.size, 0);
  assert.equal(usageSources(Object.keys(AGENTS), { models: [], charges: [] }).ids.length, Object.keys(AGENTS).length);
});
