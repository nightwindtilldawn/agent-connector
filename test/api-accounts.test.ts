import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { syntheticAccounts, windowsAccounts, type Account } from "../src/api-routes/accounts.ts";

const fixture = {
  provider: "claude-agent",
  label: "Synthetic workspace",
  inference: "synthetic-inference-value",
  reporting: "synthetic-reports-value",
};

test("account snapshots, other providers and previous enables cannot replace an active lease", (t) => {
  const store = syntheticAccounts();
  t.after(() => store.close());
  const added = store.add(fixture);
  assert.equal(added.enabled, false);
  assert.equal(store.current(added), false);
  assert.throws(() => store.withKey(added, "inference", assert.fail), /permission is unavailable/);
  const first = store.enable(added.id);
  assert.equal(store.current(first), true);
  assert.ok(Object.isFrozen(first));
  assert.equal(store.current(store.list()[0]), false);
  assert.equal(store.current({ ...first }), false);
  assert.equal(store.current({ ...first, provider: "another-agent" }), false);
  assert.throws(() => store.withKey(first, "other" as "inference", assert.fail), /separate API keys/);
  const current = store.enable(added.id);
  assert.equal(store.current(first), false);
  assert.throws(() => store.withKey(first, "reporting", assert.fail), /permission is unavailable/);
  const another = syntheticAccounts();
  t.after(() => another.close());
  assert.equal(another.current(current), false);
  assert.deepEqual(store.list(), [current]);
  assert.equal(JSON.stringify([store, current, store.list()]).includes("synthetic-"), false);
  store.withKey(current, "inference", (value) => assert.equal(value, fixture.inference));
  store.withKey(current, "reporting", (value) => assert.equal(value, fixture.reporting));
  store.disable(added.id);
  assert.equal(store.current(current), false);
  const replacement = store.enable(added.id);
  assert.equal(store.current(current), false);
  store.remove(added.id);
  assert.equal(store.current(replacement), false);
  assert.deepEqual(store.list(), []);
  assert.throws(() => store.enable(added.id));
  assert.throws(() => store.remove(added.id));
});

test("rotation disables access to both keys and never swaps reporting with inference", (t) => {
  const store = syntheticAccounts();
  t.after(() => store.close());
  const first = store.enable(store.add({ ...fixture, reporting: undefined }).id);
  assert.equal(first.reporting, false);
  assert.throws(() => store.withKey(first, "reporting", assert.fail), /permission is unavailable/);
  assert.throws(() => store.rotate(first.id, "reporting", fixture.inference));
  assert.equal(store.current(first), true);
  const added = store.rotate(first.id, "reporting", fixture.reporting);
  assert.equal(added.reporting, true);
  assert.equal(added.enabled, false);
  assert.equal(store.current(first), false);
  const second = store.enable(first.id);
  assert.throws(() => store.rotate(second.id, "inference", fixture.reporting));
  assert.throws(() => store.rotate(second.id, "inference", fixture.inference));
  const successor = "synthetic-successor";
  store.rotate(second.id, "inference", successor);
  assert.equal(store.current(second), false);
  const fresh = store.enable(first.id);
  store.withKey(fresh, "inference", (value) => assert.equal(value, successor));
  store.withKey(fresh, "reporting", (value) => assert.equal(value, fixture.reporting));
  store.close();
  assert.equal(store.current(fresh), false);
  assert.throws(() => store.withKey(fresh, "inference", assert.fail), /permission is unavailable/);
});

test("offline accounts reject non-fixtures, duplicate roles and unsafe metadata without echoing the input", (t) => {
  const store = syntheticAccounts();
  t.after(() => store.close());
  for (const change of [
    { inference: "unmarked-placeholder" },
    { inference: fixture.reporting },
    { reporting: "synthetic-\r\nvalue" },
    { label: fixture.inference },
    { provider: fixture.reporting },
    { label: "  " },
    { provider: "../invalid" },
  ])
    assert.throws(() => store.add({ ...fixture, ...change }), { message: "Check the account name, provider and separate API keys." });
  assert.deepEqual(store.list(), []);
});

test("Windows owner-only vault survives reopen, isolates sealed roles and observes revocation from another handle", {
  skip: process.platform !== "win32",
}, (t) => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "account synthetic-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const file = join(root, "api-accounts", "accounts.sqlite");
  const a = windowsAccounts(root);
  let first: Account;
  try {
    first = a.enable(a.add(fixture).id);
  } finally {
    a.close();
  }
  for (const value of [fixture.inference, fixture.reporting]) assert.equal(readFileSync(file).includes(value), false);
  const b = windowsAccounts(root);
  try {
    assert.deepEqual(b.list(), [first]);
    assert.equal(b.current(first), false);
    const next = b.enable(first.id);
    b.withKey(next, "inference", (value) => assert.equal(value, fixture.inference));
    b.withKey(next, "reporting", (value) => assert.equal(value, fixture.reporting));
    const other = windowsAccounts(root);
    try {
      other.disable(next.id);
      assert.equal(b.current(next), false);
    } finally {
      other.close();
    }
    const replacement = "synthetic-replacement-key";
    b.rotate(next.id, "inference", replacement);
    const lease = b.enable(next.id);
    b.withKey(lease, "inference", (value) => assert.equal(value, replacement));
    assert.equal(readFileSync(file).includes(replacement), false);
    const db = new DatabaseSync(file);
    try {
      db.exec("UPDATE accounts SET inference=reporting, reporting=inference, inferenceDigest=reportingDigest, reportingDigest=inferenceDigest");
    } finally {
      db.close();
    }
    assert.throws(() => b.withKey(lease, "inference", assert.fail), /store is unavailable/);
    b.remove(first.id);
    assert.deepEqual(b.list(), []);
  } finally {
    b.close();
  }
});

test("the Windows backend refuses an existing vault inheriting ordinary directory permissions", { skip: process.platform !== "win32" }, (t) => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "account-permissions-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "api-accounts"));
  assert.throws(() => windowsAccounts(root), /store is unavailable/);
});
