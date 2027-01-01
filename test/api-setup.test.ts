import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, rmSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { providerSetup, windowsAccounts } from "../src/api-routes/accounts.ts";
import { apiProviders, validInferenceKey, type ApiProvider, validSetupKey } from "../src/api-routes/provider-catalog.ts";
import { previewLimits, budgetForPrompt } from "../src/api-routes/gateway.ts";
import { parseAmount } from "../web/src/billing-draft.ts";

const save = (provider: ApiProvider, revision: string) => ({
  provider,
  revision,
  action: "save",
  monthlyCents: 100,
  taskCents: 25,
  stopPercent: 99,
  key: "synthetic-" + provider,
});
test("each provider has independent disabled credentials and exact USD limits, with no spending or export method", (t) => {
  const s = providerSetup();
  t.after(s.close);
  assert.deepEqual(Object.keys(s).sort(), ["change", "close", "view"]);
  for (const { id } of apiProviders) {
    const start = s.view(id);
    assert.equal(start.saved, false);
    assert.equal(start.sampleBudget, true);
    assert.equal(start.monthlyCents, 0);
    const cmd = save(id, start.revision);
    const snapshot = s.change(id, cmd);
    assert.equal(snapshot.saved, true);
    assert.doesNotMatch(JSON.stringify(snapshot), /synthetic|digest|key/i);
    assert.throws(() => s.change(id, cmd));
    const rule = {
      mode: "monitored" as const,
      sources: ["api" as const],
      monthlyCents: snapshot.monthlyCents,
      taskCents: snapshot.taskCents,
      stopPercent: snapshot.stopPercent,
    };
    assert.deepEqual(previewLimits(snapshot, 0), { reserved: 25, stopAt: 24 });
    assert.deepEqual(previewLimits(snapshot, 96), budgetForPrompt({ rule, charged: 96, acceptOvershoot: true }));
    assert.throws(() => previewLimits(snapshot, 99));
    assert.throws(() => budgetForPrompt({ rule, charged: 0, acceptOvershoot: false }));
  }
  for (const { id } of apiProviders) {
    const current = s.view(id);
    assert.equal(current.saved, true);
    const replaced = s.change(id, { ...save(id, current.revision), key: "synthetic-new-" + id });
    const closed = s.change(id, { action: "save", provider: id, revision: replaced.revision, monthlyCents: 0, taskCents: 0, stopPercent: 80 });
    assert.equal(closed.saved, true);
    assert.equal(closed.sampleBudget, false);
    const gone = s.change(id, { action: "remove", provider: id, revision: closed.revision });
    assert.equal(gone.saved, false);
    assert.equal(gone.sampleBudget, false);
    assert.equal(gone.monthlyCents, 0);
    assert.equal(gone.stopPercent, 80);
    assert.throws(() => s.change(id, { action: "remove", provider: id, revision: closed.revision }));
  }
});

test("Anthropic inference and reporting credentials have different purposes", () => {
  assert.ok(validInferenceKey("claude-agent", "sk-ant-other-12345678"));
  for (const prefix of ["oat", "ort", "sid", "admin"]) assert.equal(validInferenceKey("claude-agent", "sk-ant-" + prefix + "-12345678"), false);
  assert.equal(validInferenceKey("openai-api", "sk-ant-other-12345678"), false);
  assert.equal(validInferenceKey("claude-agent", "sk-admin-12345678"), false);
});
test("unknown providers, cross-provider commands, duplicate credentials and invalid amounts fail closed", (t) => {
  const s = providerSetup();
  t.after(s.close);
  const id = "openai-api";
  const cmd = save(id, s.view(id).revision);
  const before = s.view(id);
  for (const provider of ["claude", "codex", "__proto__", "openai-api ", "unknown"]) assert.throws(() => s.view(provider));
  assert.throws(() => s.change("xai-api", cmd));
  for (const patch of [
    { action: "send" },
    { endpoint: "https://example.invalid" },
    { enabled: true },
    { key: "synthetic-too short" },
    { key: "synthetic-" + "x".repeat(4096) },
    { key: "sk-ant-other" },
    { key: undefined },
    { key: 123 },
    { monthlyCents: -1 },
    { monthlyCents: 1 },
    { taskCents: 0 },
    { taskCents: 1.5 },
    { stopPercent: 100 },
    { stopPercent: 0 },
    { monthlyCents: Number.MAX_SAFE_INTEGER },
  ])
    assert.throws(
      () => s.change(id, { ...cmd, ...patch }),
      (e) => e instanceof Error && !e.message.includes("synthetic"),
    );
  assert.deepEqual(s.view(id), before);
  s.change(id, cmd);
  const second = s.view("xai-api");
  assert.throws(() => s.change(second.provider, { ...cmd, revision: second.revision, provider: second.provider }));
  assert.deepEqual(s.view(second.provider), second);
  for (const text of ["1e2", "-1", "0.001", "$20", "1.0x", "Infinity", ""]) assert.ok(Number.isNaN(parseAmount(text)));
  assert.equal(parseAmount("0.29"), 29);
  assert.equal(validSetupKey("sk-admin-sample"), false);
});

test("Windows vault persists encrypted provider settings, rejects stale writers and rolls back key rotation with the limits", {
  skip: process.platform !== "win32",
}, (t) => {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "ac-api-setup-")));
  const file = join(dir, "api-accounts", "accounts.sqlite");
  const id = "deepseek-api";
  const settings = providerSetup(dir);
  t.after(() => {
    settings.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 4 });
  });
  const cmd = save(id, settings.view(id).revision);
  const next = settings.change(id, cmd);
  const other = providerSetup(dir);
  try {
    assert.throws(() => other.change(id, cmd));
    assert.deepEqual(other.view(id), next);
    const db = new DatabaseSync(file);
    try {
      db.exec("CREATE TRIGGER fail_limits BEFORE UPDATE ON api_limits BEGIN SELECT RAISE(ABORT,'failed');END");
    } finally {
      db.close();
    }
    assert.throws(() => other.change(id, { ...cmd, key: "synthetic-replacement", revision: next.revision, monthlyCents: 500 }));
    assert.deepEqual(settings.view(id), next);
  } finally {
    other.close();
  }
  settings.close();
  assert.equal(readFileSync(file).includes(cmd.key), false);
  const vault = windowsAccounts(dir);
  try {
    const [row] = vault.list();
    assert.equal(row.enabled, false);
    assert.equal(row.reporting, false);
    // Disposable credential only. The production editor exposes no enable or read capability.
    vault.withKey(vault.enable(row.id), "inference", (token) => assert.equal(token, cmd.key));
  } finally {
    vault.close();
  }
});
