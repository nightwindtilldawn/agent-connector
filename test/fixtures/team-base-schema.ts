// Writes team-base-schema.json: what the base branch's own migrations 39 and 40 leave in a ledger, statement by
// statement, for the wake-up upgrade test (test/team-wakes.test.ts). A migration that was changed in place on this
// branch would otherwise build the test's "old" ledger too, and hide that a real one lacks the change.
//
// Run it only on the base branch's source, never on this branch's, when the base itself changes 39 or 40:
//   git archive <base> src package.json | tar -x -C <empty folder>
//   node test/fixtures/team-base-schema.ts <that folder> <the base commit>
// Once 39 and 40 are released, they and this file never change again.
import { writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const [from, base] = process.argv.slice(2);
if (!from || !base) throw new Error("Name the folder that holds the base branch's source, and the base commit.");
const load = (path: string) => import(pathToFileURL(join(resolve(from), path)).href);
const { openDb } = await load("src/db.ts");
const { MIGRATIONS } = await load("src/migrations.ts");
type Row = { type: string; name: string; sql: string | null };
const upTo = (version: number) => MIGRATIONS.filter((m: { version: number }) => m.version <= version);
const objects = (version: number): Row[] =>
  openDb(":memory:", upTo(version)).prepare("SELECT type, name, sql FROM sqlite_schema WHERE sql IS NOT NULL ORDER BY rowid").all();
const before = objects(38);
const after = objects(40);
const same = (a: Row, b: Row) => a.type === b.type && a.name === b.name && a.sql === b.sql;
if (!before.every((o) => after.some((p) => same(o, p)))) throw new Error("39 or 40 changes what an earlier migration made: this file can't hold that.");
const statements = after.filter((o) => !before.some((p) => same(o, p))).map((o) => o.sql as string);
// The one row they write: the pause record, not paused.
statements.push("INSERT INTO team_pause(id, paused, at) VALUES (1, 0, 0)");
writeFileSync(join(import.meta.dirname, "team-base-schema.json"), `${JSON.stringify({ base, after: 38, version: 40, statements }, null, 2)}\n`);
