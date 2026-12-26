// The tests' own ledgers (test/ledger.ts) are the ledgers the engine makes.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb, type Db } from "../src/db.ts";
import { SCHEMA_VERSION } from "../src/migrations.ts";
import { freshLedger } from "./ledger.ts";

const root = mkdtempSync(join(tmpdir(), "ac-ledger-"));
after(() => rmSync(root, { recursive: true, force: true }));

const schemaOf = (db: Db) => db.prepare("SELECT type, name, tbl_name, sql FROM sqlite_schema ORDER BY type, name").all();
const versionOf = (db: Db) => Number(db.prepare("PRAGMA user_version").get()!.user_version);
const keyOf = (db: Db) => Buffer.from(db.prepare("SELECT accounting_key FROM knowledge_read_settings").get()!.accounting_key as Uint8Array).toString("hex");
/** Every row of every table, the random key aside. */
const rowsOf = (db: Db) =>
  (db.prepare("SELECT name FROM sqlite_schema WHERE type = 'table' AND sql NOT LIKE 'CREATE VIRTUAL%' ORDER BY name").all() as Array<{ name: string }>).map(
    ({ name }) => [name, (db.prepare(`SELECT * FROM "${name}"`).all() as Array<Record<string, unknown>>).map(({ accounting_key: _key, ...row }) => row)],
  );

test("a test's ledger is the one openDb makes, with a key of its own", (t) => {
  const made = openDb(join(root, "made.db"));
  const copies = [freshLedger(join(root, "a", "ledger.db")), freshLedger(join(root, "b", "ledger.db"))];
  t.after(() => {
    for (const db of [made, ...copies]) db.close();
  });
  assert.equal(versionOf(made), SCHEMA_VERSION);
  for (const copy of copies) {
    assert.equal(versionOf(copy), SCHEMA_VERSION);
    assert.deepEqual(schemaOf(copy), schemaOf(made));
    assert.deepEqual(rowsOf(copy), rowsOf(made));
    assert.match(keyOf(copy), /^[0-9a-f]{64}$/);
  }
  assert.equal(new Set([made, ...copies].map(keyOf)).size, 3);
});

test("a test's ledger never replaces one that is there", (t) => {
  const file = join(root, "kept.db");
  const db = freshLedger(file);
  t.after(() => db.close());
  assert.throws(() => freshLedger(file), { code: "EEXIST" });
});
