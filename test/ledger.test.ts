// The tests' own ledgers (test/ledger.ts) are the ledgers the engine makes.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, renameSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { openDb, type Db } from "../src/db.ts";
import { MIGRATIONS, SCHEMA_VERSION } from "../src/migrations.ts";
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

test("openDb upgrades a supported earlier ledger, keeping existing rows", (t) => {
  const file = join(root, "supported.db");
  const db = openDb(
    file,
    MIGRATIONS.filter((m) => m.version < SCHEMA_VERSION),
  );
  db.exec("INSERT INTO files(path, agent) VALUES ('one', 'test')");
  assert.ok(versionOf(db) < SCHEMA_VERSION);
  db.close();
  const upgraded = openDb(file);
  t.after(() => upgraded.close());
  assert.equal(versionOf(upgraded), SCHEMA_VERSION);
  assert.equal(upgraded.prepare("SELECT path FROM files").get()?.path, "one");
});

for (const altered of [false, true]) {
  test(`openDb leaves a newer ${altered ? "altered" : "ordinary"} ledger untouched and closed`, (t) => {
    const file = join(root, `future-${altered}.db`);
    const db = openDb(file);
    db.exec(`INSERT INTO files(path, agent) VALUES ('one', 'test'); PRAGMA user_version = ${SCHEMA_VERSION + 1}`);
    if (altered) db.exec("PRAGMA journal_mode = DELETE; DROP INDEX events_at");
    const inspect = (d: Db) => ({
      mode: d.prepare("PRAGMA journal_mode").get()?.journal_mode,
      version: versionOf(d),
      schema: schemaOf(d),
      rows: rowsOf(d),
      key: keyOf(d),
    });
    const before = inspect(db);
    db.close();
    assert.throws(() => openDb(file), /newer than this Agent Connector/);
    const moved = file + ".moved";
    renameSync(file, moved);
    const reopened = new DatabaseSync(moved, { readOnly: true });
    t.after(() => reopened.close());
    assert.deepEqual(inspect(reopened), before);
  });
}

test("openDb releases its connection when initialization fails", () => {
  let opened: Db | undefined;
  const fail = (db: Db) => {
    opened = db;
    throw new Error("migration failed");
  };
  assert.throws(() => openDb(":memory:", [{ version: 2, description: "deliberate failure", up: fail }]), /migration failed/);
  assert.equal(opened?.isOpen, false);
});

test("a test's ledger never replaces one that is there", (t) => {
  const file = join(root, "kept.db");
  const db = freshLedger(file);
  t.after(() => db.close());
  assert.throws(() => freshLedger(file), { code: "EEXIST" });
});
