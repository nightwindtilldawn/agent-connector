// Engine-only account management. The UI receives snapshots. Only the
// gateway and report reader get a process-local lease and a transport callback.
// Enabling an account does not authorize a provider, a session or spending.
import { createHash, randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { accountBinding, accountFile, protect } from "./account-protection.ts";
import { setupController } from "./provider-setup.ts";

export type KeyPurpose = "inference" | "reporting";
export interface Account {
  readonly id: string;
  readonly provider: string;
  readonly label: string;
  readonly revision: string;
  readonly enabled: boolean;
  readonly reporting: boolean;
}
interface Provision {
  provider: string;
  label: string;
  inference: string;
  reporting?: string;
}

const unavailable = () => new Error("API account permission is unavailable or has changed.");
const invalid = () => new Error("Check the account name, provider and separate API keys.");
const fields = "id, provider, label, revision, enabled, reporting IS NOT NULL AS hasReport";
type Row = Record<string, unknown>;

function snapshot(row: Row | undefined): Account {
  if (!row) throw unavailable();
  const { id, provider, label, revision, enabled, hasReport } = row;
  if (typeof id !== "string" || typeof provider !== "string" || typeof label !== "string" || typeof revision !== "string") throw unavailable();
  return Object.freeze({ id, provider, label, revision, enabled: enabled === 1, reporting: hasReport === 1 });
}

function purposeOf(purpose: KeyPurpose) {
  if (purpose !== "inference" && purpose !== "reporting") throw invalid();
  return purpose;
}

function digest(key: string) {
  return createHash("sha256").update(key).digest("hex");
}

function accounts(db: DatabaseSync, fixtureId?: string) {
  const synthetic = db.location() === null;
  const leases = new WeakSet<Account>();
  try {
    db.exec(`
      PRAGMA synchronous=FULL;
      PRAGMA secure_delete=ON;
      CREATE TABLE IF NOT EXISTS accounts(
        id TEXT PRIMARY KEY, provider TEXT NOT NULL, label TEXT NOT NULL, revision TEXT NOT NULL,
        enabled INTEGER NOT NULL DEFAULT 0 CHECK(enabled IN (0,1)),
        inference TEXT NOT NULL, reporting TEXT,
        inferenceDigest TEXT NOT NULL, reportingDigest TEXT,
        CHECK(inferenceDigest IS NOT reportingDigest)
      ) STRICT
    `);
  } catch (error) {
    db.close();
    throw error;
  }

  function checkKey(key: string, { label, provider }: Pick<Account, "label" | "provider">) {
    if (
      typeof key !== "string" ||
      !/^[!-~]{8,4096}$/.test(key) ||
      label.includes(key) ||
      provider.includes(key) ||
      (synthetic && !key.startsWith("synthetic-"))
    )
      throw invalid();
  }

  function transform(operation: "seal" | "open", account: Pick<Account, "id" | "provider">, purpose: KeyPurpose, value: string) {
    const binding = accountBinding(account.provider, account.id, purpose);
    // No plaintext fallback for a persistent store.
    return synthetic ? value : protect(operation, binding, value);
  }

  function add({ provider, label, inference, reporting }: Provision) {
    if (
      typeof provider !== "string" ||
      !/^[a-z][a-z0-9-]{0,63}$/.test(provider) ||
      typeof label !== "string" ||
      !/^[\p{L}\p{N} ._-]{1,64}$/u.test(label) ||
      !label.trim() ||
      inference === reporting
    )
      throw invalid();
    checkKey(inference, { label, provider });
    if (reporting !== undefined) checkKey(reporting, { label, provider });
    const id = synthetic && fixtureId ? fixtureId : randomUUID();
    const account = { id, provider };
    const row = db
      .prepare(
        `INSERT INTO accounts (id, provider, label, revision, inference, reporting, inferenceDigest, reportingDigest)
        VALUES(?,?,?,?,?,?,?,?) RETURNING ` + fields,
      )
      .get(
        id,
        provider,
        label.trim(),
        randomUUID(),
        transform("seal", account, "inference", inference),
        reporting ? transform("seal", account, "reporting", reporting) : null,
        digest(inference),
        reporting ? digest(reporting) : null,
      );
    return snapshot(row);
  }

  function setEnabled(id: string, enabled: boolean) {
    const account = snapshot(db.prepare("UPDATE accounts SET enabled=?, revision=? WHERE id=? RETURNING " + fields).get(Number(enabled), randomUUID(), id));
    if (enabled) leases.add(account);
    return account;
  }

  function rotate(id: string, purpose: KeyPurpose, key: string) {
    const column = purposeOf(purpose);
    const row = db.prepare("SELECT inferenceDigest, reportingDigest, " + fields + " FROM accounts WHERE id=?").get(id);
    const account = snapshot(row);
    checkKey(key, account);
    const fingerprint = digest(key);
    if (fingerprint === row?.inferenceDigest || fingerprint === row?.reportingDigest) throw invalid();
    const sealed = transform("seal", account, purpose, key);
    // A simultaneous revocation or another rotation wins. The new key
    // requires a fresh explicit enable, even if this replaces a report key.
    const update = "UPDATE accounts SET " + column + "=?, " + column + "Digest=?, enabled=0, revision=? WHERE id=? AND revision=? RETURNING " + fields;
    return snapshot(db.prepare(update).get(sealed, fingerprint, randomUUID(), id, account.revision));
  }

  function current(lease: Account): boolean {
    try {
      return (
        leases.has(lease) &&
        !!db.prepare("SELECT 1 FROM accounts WHERE id=? AND provider=? AND revision=? AND enabled=1").get(lease.id, lease.provider, lease.revision)
      );
    } catch {
      return false;
    }
  }

  // Trusted callback starts transport synchronously. Do not return the key,
  // retain it, or pass it to an SDK, a subprocess environment or the page.
  function withKey<T>(lease: Account, purpose: KeyPurpose, send: (key: string) => T): T {
    const column = purposeOf(purpose);
    if (!current(lease)) throw unavailable();
    const row = db
      .prepare("SELECT " + column + " AS sealed, " + column + "Digest AS fingerprint FROM accounts WHERE id=? AND revision=?")
      .get(lease.id, lease.revision);
    if (typeof row?.sealed !== "string") throw unavailable();
    const key = transform("open", lease, purpose, row.sealed);
    checkKey(key, lease);
    if (digest(key) !== row.fingerprint || !current(lease)) throw unavailable();
    return send(key);
  }

  return Object.freeze({
    synthetic,
    add,
    current,
    rotate,
    withKey,
    list: () =>
      db
        .prepare("SELECT " + fields + " FROM accounts ORDER BY rowid")
        .all()
        .map(snapshot),
    enable: (id: string) => setEnabled(id, true),
    disable: (id: string) => setEnabled(id, false),
    remove(id: string) {
      if (!db.prepare("DELETE FROM accounts WHERE id=?").run(id).changes) throw unavailable();
    },
    close() {
      if (db.isOpen) db.close();
    },
  });
}

export type Accounts = ReturnType<typeof accounts>;
export const syntheticAccounts = () => accounts(new DatabaseSync(":memory:"));
// Reopen only the simulator's billing scope. All secrets and leases are new on every launch.
export const conversationFixtureAccount = () => accounts(new DatabaseSync(":memory:"), "offline-conversation-fixture");
export const windowsAccounts = (directory: string) => accounts(new DatabaseSync(accountFile(directory)));

// Separate setup-only profile. No enabled lease or key-reading operation escapes.
export function providerSetup(directory?: string) {
  const db = new DatabaseSync(directory === undefined ? ":memory:" : accountFile(directory));
  const store = accounts(db);
  try {
    return setupController(db, store, digest);
  } catch (error) {
    store.close();
    throw error;
  }
}
