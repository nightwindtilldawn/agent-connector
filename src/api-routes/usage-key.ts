// A key the owner saved only to read usage (docs/cursor-cloud-usage.md). It has its
// own protected file in the data folder: no account, lease, budget or paid request
// can find it there, and a key saved for paid requests can't be used to read usage.
import { createHash, randomUUID } from "node:crypto";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { writeTransaction } from "../transaction.ts";
import { accountBinding, accountFile, protect } from "./account-protection.ts";
import type { UsageKeyAction, UsageKeyView } from "./provider-catalog.ts";

/** Where the key is kept, for a look at the file's time. Opening it goes through the checks in account-protection.ts. */
export const usageKeyFile = (dataDir: string) => join(dataDir, "api-accounts", "accounts.sqlite");

const refused = () => Error("The usage key couldn't be read or changed.");
const digest = (key: string) => createHash("sha256").update(key).digest("hex");
type Row = { id: string; sealed: string; digest: string };
type Protect = typeof protect;

const rowOf = (db: DatabaseSync, source: string) => db.prepare("SELECT id, sealed, digest FROM usage_keys WHERE source=?").get(source) as Row | undefined;

/**
 * The owner's private window: whether a key is saved, and saving or removing one. It never gives a key back.
 * A null folder is a test's, in memory only; a missing one is refused, so a save is never lost quietly.
 */
export function usageKeySetup(source: { id: string; validKey(key: unknown): key is string }, dataDir: string | null, seal: Protect = protect) {
  const db = new DatabaseSync(dataDir === null ? ":memory:" : accountFile(dataDir));
  try {
    db.exec(`PRAGMA synchronous=FULL; PRAGMA secure_delete=ON;
      CREATE TABLE IF NOT EXISTS usage_keys(source TEXT PRIMARY KEY, id TEXT NOT NULL, sealed TEXT NOT NULL, digest TEXT NOT NULL) STRICT`);
  } catch (error) {
    db.close();
    throw error;
  }
  const view = (): UsageKeyView => {
    const row = rowOf(db, source.id);
    return { source: source.id, revision: row?.id ?? "none", saved: !!row };
  };
  function change(input: unknown): UsageKeyView {
    try {
      const body = input as UsageKeyAction;
      const keys = body && typeof body === "object" ? Object.keys(body).sort().join() : "";
      if (body?.source !== source.id || keys !== (body.action === "save" ? "action,key,revision,source" : "action,revision,source")) throw refused();
      const id = randomUUID();
      const sealed = body.action === "save" && source.validKey(body.key) ? seal("seal", accountBinding(source.id, id, "usage"), body.key) : undefined;
      return writeTransaction(db, () => {
        const now = view();
        if (now.revision !== body.revision) throw refused();
        if (body.action === "remove" && now.saved) db.prepare("DELETE FROM usage_keys WHERE source=?").run(source.id);
        else if (body.action === "save" && sealed)
          db.prepare("INSERT OR REPLACE INTO usage_keys VALUES (?,?,?,?)").run(source.id, id, sealed, digest(body.key));
        else throw refused();
        return view();
      });
    } catch {
      throw refused(); // never the key, nor what Windows said about it
    }
  }
  return Object.freeze({ view, change, close: () => db.close() });
}

/** For the reading process only. Null when no key is saved; `use` must not keep it. */
export function withUsageKey<T>(source: { id: string; validKey(key: unknown): key is string }, dataDir: string, use: (key: string) => T): T | null {
  const db = new DatabaseSync(accountFile(dataDir), { readOnly: true });
  let row: Row | undefined;
  try {
    row = db.prepare("SELECT 1 FROM sqlite_master WHERE name='usage_keys'").get() ? rowOf(db, source.id) : undefined;
  } finally {
    db.close();
  }
  if (!row) return null;
  const key = protect("open", accountBinding(source.id, row.id, "usage"), row.sealed);
  if (digest(key) !== row.digest || !source.validKey(key)) throw refused();
  return use(key);
}
