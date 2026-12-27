// W1 and migration 32 share this leaf. Keep names under the original project
// incarnation if there was one. All other reservations stay under the root.
import type { Db } from "./db.ts";
import { initiativeKey } from "./workstream-name.ts";
export { initiativeKey };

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
