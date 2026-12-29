import assert from "node:assert/strict";
import { test } from "node:test";
import { moveIntegration } from "../web/src/integration-list.ts";
import { usageSources } from "../web/src/usage-sources.ts";
import { usageShortcut } from "../web/src/settings-routes.ts";
import { viewAt } from "../web/src/workspace.ts";
import { chargeTotals } from "../web/src/agent-usage.ts";
import { AGENTS } from "../web/src/api.ts";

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
