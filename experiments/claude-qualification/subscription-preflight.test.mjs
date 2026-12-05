import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { runSubscriptionSmokeRead } from "./rollout-profile-driver.mjs";
import { personalPolicy, personalSubscription, pinnedSubscriptionPlugins, subscriptionReadSettings } from "./subscription-preflight.mjs";

test("only a recognized first-party personal account without a reported API key passes", () => {
  const pro = { loggedIn: true, authMethod: "claude.ai", apiProvider: "firstParty", subscriptionType: "pro" };
  assert.ok(personalSubscription(pro));
  assert.ok(personalSubscription({ ...pro, subscriptionType: "max", apiKeySource: "none" }));
  for (const change of [{ loggedIn: false }, { authMethod: "api_key" }, { apiProvider: "other" }, { subscriptionType: "enterprise" },
    { subscriptionType: undefined }, { apiKeySource: "environment" }, { apiKeySource: false }])
    assert.equal(personalSubscription({ ...pro, ...change }), false);
  assert.equal(subscriptionReadSettings(true).forceLoginMethod, "claudeai");
});

test("unknown or contradictory diagnostics and plugin inventory close preflight", () => {
  const good = "Managed settings (remote): not fetched — requires an Enterprise or Team subscription";
  assert.ok(personalPolicy(good));
  for (const line of ["", "Managed settings (remote): not fetched", good + " (timeout)", good + "\nManaged settings (remote): pending"])
    assert.equal(personalPolicy(line), false);
  const ids = ["cc-plugin-agents-md", "cc-plugin-plugin-authoring", "cc-plugin-verbs", "cc-plugin-privacy"];
  const rows = ids.map(n => ({ id: n + "@builtin", enabled: true }));
  assert.ok(pinnedSubscriptionPlugins(rows));
  for (const other of [null, rows.slice(1), [...rows, rows[0]], [{ id: "unknown", enabled: true }, ...rows],
    [rows[0], rows[0], rows[2], rows[3]], [{ id: rows[0].id, enabled: false }, ...rows.slice(1)]])
    assert.equal(pinnedSubscriptionPlugins(other), false);
});

test("external transport requires its operator entry point and exact opt-in", () => {
  assert.throws(() => runSubscriptionSmokeRead({}), /Explicit subscription smoke opt-in required/);
  const script = fileURLToPath(new URL("./subscription-smoke.mjs", import.meta.url));
  for (const args of [[], ["--invalid"], ["--run-subscription-smoke", "custom-prompt"]]) {
    const res = spawnSync(process.execPath, [script, ...args], { encoding: "utf8", timeout: 5000, windowsHide: true });
    assert.equal(res.status, 1);
    assert.match(res.stderr, /Choose --preflight or --run-subscription-smoke/);
  }
});

test("preflight with no dedicated profile returns a content-free refusal before calling Claude", async () => {
  const temp = await realpath(tmpdir()), root = await mkdtemp(join(temp, "ac-absent-profile-"));
  try {
    const script = fileURLToPath(new URL("./subscription-smoke.mjs", import.meta.url));
    const res = spawnSync(process.execPath, [script, "--preflight"], { env: { ...process.env, LOCALAPPDATA: root },
      encoding: "utf8", timeout: 5000, windowsHide: true });
    assert.equal(res.status, 1);
    assert.equal(res.stderr.trim(), "Dedicated native profile missing or redirected.");
    assert.equal(res.stdout, "");
  } finally {
    const target = await realpath(root);
    assert.ok(target === root && dirname(target) === temp && basename(target).startsWith("ac-absent-profile-"));
    await rm(target, { recursive: true, force: true });
  }
});
