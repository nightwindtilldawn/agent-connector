// W1 and migration 32 share this leaf. Before an owner verifies a project,
// retain reservations under the root only. They confer no right to publish.
import type { Db } from "./db.ts";
import { WORKSTREAM_NAME_LIMIT } from "./api-types.ts";
export function initiativeKey(value: unknown): string | null {
  if (typeof value !== "string" || value.length > WORKSTREAM_NAME_LIMIT || !value.isWellFormed() || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(value)) return null;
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

export function backfillNames(db: Db, root?: string) {
  if (root && !db.prepare("SELECT incarnation FROM initiative_roots WHERE root=?").get(root)?.incarnation)
    throw new Error("A verified incarnation is required to reconcile names.");
  const entries = db.prepare("SELECT id,name,project,state FROM workstreams WHERE (? IS NULL OR project=?)").all(root ?? null, root ?? null);
  for (const row of entries) {
    const project = String(row.project),
      id = String(row.id);
    reserveName(db, project, id, String(row.name));
    if (row.state === "archived") db.prepare("UPDATE workstream_initiative_members SET alias=1 WHERE stream=?").run(id);
    if (root) {
      const inc = db.prepare("SELECT incarnation FROM initiative_roots WHERE root=?").get(root)?.incarnation;
      for (const old of db.prepare("SELECT DISTINCT spelling FROM workstream_initiative_members WHERE stream=? AND alias=1").all(id)) {
        reserveName(db, root, id, String(old.spelling));
        db.prepare("UPDATE workstream_initiative_members SET alias=1 WHERE incarnation=? AND stream=? AND spelling=?").run(inc ?? null, id, old.spelling);
      }
    }
  }
  if (root) {
    db.prepare("DELETE FROM workstream_initiative_members WHERE incarnation=?").run("unverified:" + root);
    db.prepare("DELETE FROM workstream_initiative_names WHERE incarnation=?").run("unverified:" + root);
  }
}
