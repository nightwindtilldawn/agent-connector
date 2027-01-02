import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { cursorCloudUsage } from "../src/agents/cursor-cloud-usage.ts";
import { protect } from "../src/api-routes/account-protection.ts";
import { windowsAccounts } from "../src/api-routes/accounts.ts";
import { usageKeyFile, usageKeySetup, withUsageKey } from "../src/api-routes/usage-key.ts";
import { readInWorker } from "../src/cloud-usage-worker.ts";

const key = "synthetic-cursor-usage-key";
const windows = { skip: process.platform !== "win32" };
const source = cursorCloudUsage;

function folder(t: TestContext) {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "ac-usage-key-")));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 4 }));
  return dir;
}

test("a usage key can be saved, replaced and removed, and never comes back out of the window", (t) => {
  const sealed: string[] = [];
  const s = usageKeySetup(source, null, (_operation, _binding, value) => {
    sealed.push(value);
    return "sealed";
  });
  t.after(s.close);
  assert.deepEqual(Object.keys(s).sort(), ["change", "close", "view"]);
  const start = s.view();
  assert.deepEqual(start, { source: "cursor-cloud", revision: "none", saved: false });
  const saved = s.change({ action: "save", source: source.id, revision: start.revision, key });
  assert.equal(saved.saved, true);
  assert.doesNotMatch(JSON.stringify(saved), /synthetic|sealed|digest/);
  // A window opened before that can't overwrite it.
  assert.throws(() => s.change({ action: "save", source: source.id, revision: "none", key: key + "2" }));
  const next = s.change({ action: "save", source: source.id, revision: saved.revision, key: key + "3" });
  assert.notEqual(next.revision, saved.revision);
  assert.throws(() => s.change({ action: "remove", source: source.id, revision: saved.revision }));
  assert.deepEqual(s.change({ action: "remove", source: source.id, revision: next.revision }), start);
  assert.throws(() => s.change({ action: "remove", source: source.id, revision: "none" }));
});

test("anything but a plain usage key for this source is refused, without naming it", (t) => {
  const s = usageKeySetup(source, null, () => "sealed");
  t.after(s.close);
  const good = { action: "save", source: source.id, revision: "none", key };
  for (const input of [
    null,
    "save",
    { ...good, source: "openai-api" },
    { ...good, key: undefined },
    { ...good, key: 12 },
    { ...good, key: "short" },
    { ...good, key: "synthetic key with spaces" },
    { ...good, key: "synthetic-" + "x".repeat(600) },
    { ...good, key: "sk-synthetic-of-another-provider" },
    { ...good, key: "https://api.cursor.com/synthetic" },
    { ...good, enabled: true },
    { ...good, monthlyCents: 100 },
    { ...good, action: "enable" },
    { ...good, action: "remove" },
  ])
    assert.throws(
      () => s.change(input),
      (error) => error instanceof Error && !/synthetic/.test(error.message),
      JSON.stringify(input),
    );
  assert.equal(s.view().saved, false);
  assert.throws(() => usageKeySetup(source, undefined as unknown as string), "a lost folder never becomes a store in memory");
});

test("Windows encrypts the key for reading usage only, apart from keys that can pay", windows, (t) => {
  const dir = folder(t);
  const s = usageKeySetup(source, dir);
  s.change({ action: "save", source: source.id, revision: "none", key });
  s.close();
  assert.ok(!readFileSync(usageKeyFile(dir)).includes(key));
  assert.equal(
    withUsageKey(source, dir, (read) => read),
    key,
  );
  // No account exists, so nothing can be enabled, leased or spent with it.
  const accounts = windowsAccounts(dir);
  try {
    assert.deepEqual(accounts.list(), []);
    // And a key saved for paid requests isn't a usage key.
    accounts.add({ provider: "cursor-cloud", label: "paid", inference: "synthetic-paid-request-key" });
  } finally {
    accounts.close();
  }
  const db = new DatabaseSync(usageKeyFile(dir));
  const row = db.prepare("SELECT id, sealed FROM usage_keys").get() as { id: string; sealed: string };
  const paid = db.prepare("SELECT id, inference FROM accounts").get() as { id: string; inference: string };
  for (const purpose of ["inference", "reporting"])
    assert.throws(() => protect("open", JSON.stringify(["agent-connector-api-v1", "cursor-cloud", row.id, purpose]), row.sealed));
  db.prepare("UPDATE usage_keys SET id=?, sealed=?").run(paid.id, paid.inference);
  db.close();
  let used = false;
  assert.throws(() =>
    withUsageKey(source, dir, () => {
      used = true;
    }),
  );
  assert.equal(used, false);
});

test("the reading process answers off without a key, and gives nothing for a source it doesn't know", windows, async (t) => {
  const dir = folder(t);
  const s = usageKeySetup(source, dir);
  const saved = s.change({ action: "save", source: source.id, revision: "none", key });
  s.change({ action: "remove", source: source.id, revision: saved.revision });
  s.close();
  assert.ok(existsSync(usageKeyFile(dir)));
  assert.equal(
    withUsageKey(source, dir, () => "read"),
    null,
  );
  assert.deepEqual(await readInWorker({ source: source.id, dataDir: dir, known: {} }), { listed: null, unknown: 0, agents: [], more: false, problem: "off" });
  assert.equal(await readInWorker({ source: "another", dataDir: dir, known: {} }), null);
  assert.equal(await readInWorker({ source: source.id, dataDir: join(dir, "missing"), known: {} }), null);
});
