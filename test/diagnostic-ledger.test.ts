import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { config } from "../src/config.ts";
import { openDb } from "../src/db.ts";
import { inspectClient } from "../src/client-compatibility.ts";
import { withDiagnosticLedger } from "../src/diagnostics.ts";
import { MIGRATIONS, SCHEMA_VERSION } from "../src/migrations.ts";
import { Registry } from "../src/registry/registry.ts";
import { versionFixture } from "./fixtures/version-client.ts";

function fixture(t: TestContext) {
  const previous = config.dataDir;
  const dir = mkdtempSync(join(tmpdir(), "ac-ledger-#%é-"));
  config.dataDir = dir;
  t.after(() => {
    config.dataDir = previous;
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  });
  const file = join(dir, "ledger.db");
  const { machine, adapter, checks } = versionFixture("codex-native", "codex-cli 1.2.3");
  // Exercise the ledger boundary directly, independently of the operator
  // command's selection syntax. The restart suite covers that entry point.
  const run = () => withDiagnosticLedger((db) => inspectClient(db, adapter, new AbortController().signal, machine.sha, checks));
  const refused = async () => {
    await assert.rejects(run());
    assert.equal(machine.stages, 0);
    assert.equal(machine.probes, 0);
  };
  const observations = () => {
    const db = new DatabaseSync(file, { readOnly: true });
    try {
      return new Registry(db).list({ kind: "route-capability" }).length;
    } finally {
      db.close();
    }
  };
  return { file, dir, machine, run, refused, observations };
}

test("control reproduces create-on-open after disappearance on a synthetic path", (t) => {
  const f = fixture(t);
  openDb(f.file).close();
  unlinkSync(f.file);
  new DatabaseSync(f.file).close();
  assert.equal(readFileSync(f.file).length, 0);
});

for (const action of ["remove", "replace"])
  test("diagnostic ledger refuses concurrent " + action + " at SQLite open without starting or publishing", async (t) => {
    const f = fixture(t);
    openDb(f.file).close();
    const other = join(f.dir, "replacement.db");
    if (action === "replace") openDb(other).close();
    const original = DatabaseSync.prototype.open;
    const writes = t.mock.method(Registry.prototype, "observe");
    let hits = 0;
    t.mock.method(DatabaseSync.prototype, "open", function (this: DatabaseSync) {
      hits++;
      unlinkSync(f.file);
      if (action === "replace") renameSync(other, f.file);
      return original.call(this);
    });
    await f.refused();
    assert.equal(hits, 1);
    assert.equal(writes.mock.callCount(), 0);
    assert.deepEqual(readdirSync(f.dir), action === "remove" ? [] : ["ledger.db"]);
    if (action === "replace") assert.equal(f.observations(), 0);
  });

test("missing, empty, corrupt and unrelated SQLite files are never initialized or migrated", async (t) => {
  const f = fixture(t);
  await f.refused();
  assert.deepEqual(readdirSync(f.dir), []);
  for (const bytes of [Buffer.alloc(0), Buffer.alloc(200, 90)]) {
    writeFileSync(f.file, bytes);
    await f.refused();
    assert.deepEqual(readFileSync(f.file), bytes);
    unlinkSync(f.file);
  }
  const unrelated = new DatabaseSync(f.file);
  unrelated.exec("CREATE TABLE unrelated(a)");
  unrelated.close();
  const before = readFileSync(f.file);
  await f.refused();
  assert.deepEqual(readFileSync(f.file), before);
  assert.deepEqual(readdirSync(f.dir), ["ledger.db"]);
});

test("a ledger another line of development made at this version is refused before staging, and left as it is", async (t) => {
  const f = fixture(t);
  // The newest version's number, the registry's own table, and none of what Team's version 51 makes: as the retained
  // trial ledger of the billing work is. Its number and the registry table alone would let observations be written.
  const made = openDb(
    f.file,
    MIGRATIONS.filter((m) => m.version <= 50),
  );
  made.exec(`CREATE TABLE billing_gateway_prompts (task TEXT PRIMARY KEY) STRICT; PRAGMA user_version = ${SCHEMA_VERSION}`);
  made.close();
  const before = readFileSync(f.file);
  await assert.rejects(f.run(), /another line of development/);
  assert.deepEqual([f.machine.stages, f.machine.probes, f.observations()], [0, 0, 0]);
  assert.deepEqual(readFileSync(f.file), before);
});

test("a writer lock refuses before staging, then an existing escaped Windows path accepts observations", async (t) => {
  const f = fixture(t);
  const lock = openDb(f.file);
  try {
    lock.exec("BEGIN IMMEDIATE");
    await f.refused();
    assert.equal(new Registry(lock).list({ kind: "route-capability" }).length, 0);
  } finally {
    lock.exec("ROLLBACK");
    lock.close();
  }
  assert.equal((await f.run()).isolatedVersion, "1.2.3");
  assert.equal(f.machine.probes, 1);
  assert.equal(f.observations(), 3);
});
