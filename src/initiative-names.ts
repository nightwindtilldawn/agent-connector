// W1 and migration 32 share this leaf. Before an owner verifies a project,
// retain reservations under the root only. They confer no right to publish.
import type { Db } from "./db.ts";
import { WORKSTREAM_NAME_LIMIT } from "./api-types.ts";
// Frozen schema-32 key and reservation rules. Future normalization changes
// require a new migration and versioned functions. Keep the initial engine
// path and historical seed identical, including the W1 limit at this version.
const NAME_LIMIT_V1: 80 = WORKSTREAM_NAME_LIMIT;
export function initiativeKey(value: unknown): string | null {
  if (typeof value !== "string" || value.length > NAME_LIMIT_V1 || !value.isWellFormed() || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(value)) return null;
  // Compatibility normalization followed by case expansion also compares
  // German sharp s with SS. Retain the exact approved spelling for display.
  const key = value.normalize("NFKC").trim().replace(/\s+/gu, " ").toUpperCase().toLowerCase().normalize("NFC");
  return key || null;
}

export function reserveName(db: Db, root: string, id: string, name: string) {
  const row = db.prepare("SELECT incarnation FROM initiative_roots WHERE root=?").get(root);
  if (!root) return;
  const inc = String(row?.incarnation ?? "unverified:" + root);
  const key = initiativeKey(name);
  if (!key) return;
  db.prepare("INSERT OR IGNORE INTO workstream_initiative_names VALUES(?,?,0)").run(inc, key);
  db.prepare("INSERT OR IGNORE INTO workstream_initiative_members(incarnation,normalized,stream,spelling) VALUES(?,?,?,?)").run(inc, key, id, name);
  db.prepare(
    "UPDATE workstream_initiative_names SET ambiguous=1 WHERE incarnation=? AND normalized=? AND (SELECT count(*) FROM workstream_initiative_members WHERE incarnation=? AND normalized=?)>1",
  ).run(inc, key, inc, key);
}

/** Migration 32 only. Preserve original names before any project opts in.
 * Does not reconcile, delete, enable or disclose anything. */
export function seedUnverifiedNames(db: Db) {
  if (db.prepare("SELECT 1 FROM initiative_roots LIMIT 1").get()) throw new Error("Only valid on initial upgrade.");
  for (const row of db.prepare("SELECT id,name,project,state FROM workstreams").all()) {
    reserveName(db, String(row.project), String(row.id), String(row.name));
    if (row.state === "archived") db.prepare("UPDATE workstream_initiative_members SET alias=1 WHERE stream=?").run(row.id);
  }
}
export function backfillNames(db: Db, root: string) {
  if (!root || !db.isTransaction) throw new Error("Reconciliation requires a project transaction.");
  const inc = db
    .prepare("SELECT incarnation FROM initiative_roots JOIN initiative_incarnations USING(root,incarnation,generation) WHERE root=? AND mode<>'off'")
    .get(root)?.incarnation;
  if (typeof inc !== "string" || !inc || inc.startsWith("unverified:")) throw new Error("A verified incarnation is required to reconcile names.");
  for (const row of db.prepare("SELECT id,name,state FROM workstreams WHERE project=?").all(root)) {
    const id = String(row.id);
    reserveName(db, root, id, String(row.name));
    if (row.state === "archived") db.prepare("UPDATE workstream_initiative_members SET alias=1 WHERE stream=?").run(id);
    for (const old of db.prepare("SELECT DISTINCT spelling FROM workstream_initiative_members WHERE stream=? AND alias=1").all(id)) {
      reserveName(db, root, id, String(old.spelling));
      db.prepare("UPDATE workstream_initiative_members SET alias=1 WHERE incarnation=? AND stream=? AND spelling=?").run(inc, id, old.spelling);
    }
  }
  db.prepare("DELETE FROM workstream_initiative_members WHERE incarnation=?").run("unverified:" + root);
  db.prepare("DELETE FROM workstream_initiative_names WHERE incarnation=?").run("unverified:" + root);
}
