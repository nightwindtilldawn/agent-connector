import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { runSubscriptionSmokeRead } from "./rollout-profile-driver.mjs";
import { runWorkingSession } from "./working-session-launch.mjs";
import { createSubscriptionFixtureTaskLauncher } from "../../src/knowledge/claude-task-launcher.ts";
import { personalPolicy, personalSubscription, pinnedSubscriptionPlugins, subscriptionLimitAllowsTask, subscriptionLimitRefusal, subscriptionOwnerMode, subscriptionReadSettings } from "../../src/knowledge/claude-subscription.ts";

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

test("an affirmative overage signal ends even an otherwise allowed task", () => {
  assert.ok(subscriptionLimitAllowsTask({ status: "allowed" }));
  assert.ok(subscriptionLimitAllowsTask({ status: "allowed_warning", overageEnabled: false }));
  for (const info of [{ status: "allowed", overageEnabled: true }, { status: "allowed", isUsingOverage: true },
    { status: "allowed_warning" }, { status: "allowed", errorCode: "credits_required" }, { status: "rejected" }, {}])
    assert.equal(subscriptionLimitAllowsTask(info), false);
});

test("subscription limit diagnostics preserve denial while excluding provider fields", () => {
  for (const [info, expected] of [
    [{ status: "allowed", isUsingOverage: true }, "limit-overage-in-use"],
    [{ status: "allowed", overageEnabled: true }, "limit-overage-enabled"],
    [{ status: "rejected" }, "limit-rejected"], [{ status: "private" }, "limit-unknown-status"],
    [{ status: "allowed_warning" }, "limit-warning-unspecified"], [{ status: "allowed", isUsingOverage: null }, "limit-unknown-overage"],
    [{ status: "allowed", errorCode: "private" }, "limit-error-reported"],
  ]) {
    assert.equal(subscriptionLimitRefusal(info), expected);
    assert.equal(subscriptionLimitAllowsTask(info), false);
  }
});

test("external transport requires its operator entry point and exact opt-in", () => {
  assert.throws(() => runSubscriptionSmokeRead({}), /Explicit subscription smoke opt-in required/);
  assert.throws(() => createSubscriptionFixtureTaskLauncher({}), /Claude task launch unavailable/);
  const script = fileURLToPath(new URL("./subscription-smoke.mjs", import.meta.url));
  for (const args of [[], ["--invalid"], ["--run-subscription-smoke", "custom-prompt"]]) {
    const res = spawnSync(process.execPath, [script, ...args], { encoding: "utf8", timeout: 5000, windowsHide: true });
    assert.equal(res.status, 1);
    assert.match(res.stderr, /Choose --preflight or --run-subscription-smoke/);
  }
  const owner = fileURLToPath(new URL("./native-owner-task-check.mjs", import.meta.url));
  const custom = spawnSync(process.execPath, [owner, "--run-subscription-owner-task", "custom-prompt"], { encoding: "utf8", timeout: 5000, windowsHide: true });
  assert.equal(custom.status, 1);
});

test("exact operator flags cannot authorize billing, even before any workspace exists", async () => {
  const argv = process.argv;
  try {
    process.argv = [argv[0], fileURLToPath(new URL("./subscription-smoke.mjs", import.meta.url)), "--run-subscription-smoke"];
    assert.throws(() => runSubscriptionSmokeRead({}), /Billing cannot be verified before native launch/);
    for (const flag of ["--run-subscription", "--run-native-subscription"]) {
      process.argv = [argv[0], fileURLToPath(new URL("./working-session-check.mjs", import.meta.url)), flag];
      await assert.rejects(runWorkingSession({}), { message: "Synthetic working session failed at billing.", scratchRemovable: true });
    }
  } finally { process.argv = argv; }
});

test("diagnostics still check the profile while owner tasks stop at billing", async () => {
  const temp = await realpath(tmpdir()), root = await mkdtemp(join(temp, "ac-absent-profile-"));
  try {
    const script = fileURLToPath(new URL("./subscription-smoke.mjs", import.meta.url));
    const res = spawnSync(process.execPath, [script, "--preflight"], { env: { ...process.env, LOCALAPPDATA: root },
      encoding: "utf8", timeout: 5000, windowsHide: true });
    assert.equal(res.status, 1);
    assert.equal(res.stderr.trim(), "Dedicated native profile missing or redirected.");
    assert.equal(res.stdout, "");
    if (process.platform === "win32") {
      const owner = fileURLToPath(new URL("./native-owner-task-check.mjs", import.meta.url));
      for (const mode of ["task", "stop", "expiry"]) {
        const denied = spawnSync(process.execPath, [owner, "--run-subscription-owner-" + mode], { env: { ...process.env, LOCALAPPDATA: root },
          encoding: "utf8", timeout: 15000, windowsHide: true });
        assert.equal(denied.status, 1);
        assert.match(denied.stderr, /Billing cannot be verified before native launch\./);
        assert.deepEqual(JSON.parse(denied.stderr.split(/\r?\n/)[0]), {
          fixtureStage: "preflight-refusal", launchStage: "launch", ownerStatus: 409, peerObserved: false, effectChecks: 0 });
        assert.ok(!denied.stdout.includes("selectedQuoteReturned"));
      }
    }
  } finally {
    const target = await realpath(root);
    assert.ok(target === root && dirname(target) === temp && basename(target).startsWith("ac-absent-profile-"));
    await rm(target, { recursive: true, force: true });
  }
});

test("the three generated subscription owner cases require a single exact operator flag", () => {
  for (const [suffix, mode] of [["task", "healthy"], ["stop", "stop"], ["expiry", "expiry"]]) {
    const flag = "--run-subscription-owner-" + suffix;
    assert.equal(subscriptionOwnerMode([flag]), mode);
    assert.equal(subscriptionOwnerMode([flag, "another-argument"]), null);
  }
  for (const args of [[], ["--loopback-owner-expiry"], ["--run-subscription-owner-stop-extra"]]) assert.equal(subscriptionOwnerMode(args), null);
});
