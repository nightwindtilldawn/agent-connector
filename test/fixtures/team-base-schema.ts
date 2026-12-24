// Writes team-base-schema.json: what each Team milestone's own migration does to a ledger, statement by statement,
// for the wake-up upgrade tests (test/team-wakes.test.ts). A migration that was changed in place on this branch would
// otherwise build the tests' "old" ledgers too, and hide that a real one lacks the change.
//
// Run it only on the source of the milestone's own branch, never on this one's, when that milestone changes its
// migration or a new one joins the list. It replaces that version's step and leaves the others:
//   git archive <commit> src package.json | tar -x -C <empty folder>
//   node test/fixtures/team-base-schema.ts <that folder> <the commit> <the migration's version>
// Milestone 5's step is the one exception, made from this branch: its merge into milestone 6 took the table team_raised
// out of migration 43, and milestone 1 replaced a table that its triggers read, so its own source makes neither.
// Once these migrations are released, the steps and this file never change again.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

/** The last released migration: every step comes after it. */
const AFTER = 38;
const [from, base, number] = process.argv.slice(2);
const version = Number(number);
if (!from || !base || !(version > AFTER)) throw new Error("Name the folder that holds the milestone's source, its commit, and the migration's version.");
const load = (path: string) => import(pathToFileURL(join(resolve(from), path)).href);
const { openDb } = await load("src/db.ts");
const { MIGRATIONS, migrate } = await load("src/migrations.ts");
if (!MIGRATIONS.some((m: { version: number }) => m.version === version)) throw new Error(`That source has no migration ${version}.`);
type Row = { type: string; name: string; tbl_name: string; sql: string };
const upTo = (last: number) => MIGRATIONS.filter((m: { version: number }) => m.version <= last);
// One ledger, before and after that migration: some released ones write a value of the ledger's own.
const db = openDb(":memory:", upTo(version - 1));
const read = () => {
  const objects: Row[] = db.prepare("SELECT type, name, tbl_name, sql FROM sqlite_schema WHERE sql IS NOT NULL ORDER BY rowid").all();
  const tables = objects.filter((o) => o.type === "table" && !/^sqlite_/.test(o.name)).map((o) => o.name);
  const rows = new Map<string, Array<Record<string, unknown>>>(tables.map((t) => [t, db.prepare(`SELECT * FROM "${t}"`).all()]));
  return { objects, rows };
};
const before = read();
migrate(db, upTo(version));
const after = read();
const same = (a: Row, b: Row) => a.type === b.type && a.name === b.name && a.sql === b.sql;
const old = (o: Row) => before.objects.some((b) => same(o, b));
// A table defined anew is dropped with everything on it, and all of that is made again as it now is.
const again = after.objects.filter((o) => o.type === "table" && !old(o) && before.objects.some((b) => b.name === o.name)).map((o) => o.name);
const gone = before.objects.filter((b) => !again.includes(b.tbl_name) && !after.objects.some((o) => same(o, b)));
if (gone.length > 0) throw new Error(`Migration ${version} changes ${gone.map((o) => o.name).join(", ")} in a way this file can't hold.`);
const statements = [...again.map((table) => `DROP TABLE ${table}`), ...after.objects.filter((o) => again.includes(o.tbl_name) || !old(o)).map((o) => o.sql)];
// The rows it writes in a new ledger: only into tables that had none.
const literal = (v: unknown) => (v === null ? "NULL" : typeof v === "number" ? String(v) : `'${String(v).replaceAll("'", "''")}'`);
for (const [table, rows] of after.rows) {
  const had = before.rows.get(table);
  if (JSON.stringify(rows) === JSON.stringify(had ?? [])) continue;
  if (had) throw new Error(`Migration ${version} changes the rows of ${table}: this file can't hold that.`);
  for (const r of rows) statements.push(`INSERT INTO ${table}(${Object.keys(r).join(", ")}) VALUES (${Object.values(r).map(literal).join(", ")})`);
}
const file = join(import.meta.dirname, "team-base-schema.json");
const held = existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as { steps?: Array<{ version: number }> }).steps : undefined;
const steps = [...(held ?? []).filter((s) => s.version !== version), { version, base, statements }].sort((a, b) => a.version - b.version);
writeFileSync(file, `${JSON.stringify({ after: AFTER, steps }, null, 2)}\n`);
