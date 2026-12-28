// Upgrading a ledger through schema 51 (Team autonomy, background waits, what a session's turns could do): from 50,
// which is what main had, from earlier versions a ledger may still be at, and from every version after 51 that this
// tree knows, so the same checks hold whatever lands after it. In-memory ledgers only. Nothing here opens a ledger
// anybody keeps.
import assert from "node:assert/strict";
import { test } from "node:test";
import { type Db, openDb } from "../src/db.ts";
import { MIGRATIONS, migrate } from "../src/migrations.ts";
import { noteAccess } from "../src/session-access.ts";

/** The version Team's part is. What this tree upgrades a ledger to is its newest, which later work moves on. */
const TEAM = 51;
const TARGET = MIGRATIONS.reduce((most, m) => Math.max(most, m.version), 0);
const through = (version: number) => MIGRATIONS.filter((m) => m.version <= version);
const version = (db: Db) => Number((db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version);
/** Every table, index and trigger the ledger has, by name, as it records them. */
const schema = (db: Db) =>
  (db.prepare("SELECT type, name, sql FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name").all() as Array<Record<string, unknown>>).map(
    (r) => ({
      ...r,
    }),
  );
const tables = (db: Db) =>
  (db.prepare("SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all() as Array<{ name: string }>).map(
    (r) => r.name,
  );
const counts = (db: Db, names: string[]) =>
  Object.fromEntries(names.map((name) => [name, Number((db.prepare(`SELECT count(*) AS n FROM "${name}"`).get() as { n: number }).n)]));

/** Two sessions the ledger had before the upgrade, with a workstream and a note of the owner's where the version has them. */
function fill(db: Db) {
  const session = db.prepare("INSERT INTO sessions(key, agent, session_id, cwd, title, client, started_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, 1, 2)");
  session.run("codex:old-exec", "codex", "old-exec", "C:/work/one", "An earlier review", "codex_exec");
  session.run("claude:old-chat", "claude", "old-chat", "C:/work/one", "An earlier chat", null);
}

test("schema 51 is Team's, and every version from 50 on is there once, with none left out", () => {
  assert.match(MIGRATIONS.find((m) => m.version === TEAM)?.description ?? "", /^Team: a run's autonomy policy/);
  const later = MIGRATIONS.map((m) => m.version)
    .filter((v) => v >= 50)
    .sort((a, b) => a - b);
  assert.deepEqual(
    later,
    Array.from({ length: TARGET - 49 }, (_, i) => 50 + i),
  );
});

const LATER = MIGRATIONS.map((m) => m.version).filter((v) => v >= TEAM && v < TARGET);
for (const from of [35, 37, 45, 49, 50, ...LATER]) {
  test(`a ledger at schema ${from} upgrades to the newest: its records stay, Team's parts are there, and it is the ledger a new one would be`, (t) => {
    const db = openDb(":memory:", through(from));
    t.after(() => db.close());
    assert.equal(version(db), from);
    fill(db);
    const had = tables(db);
    const before = counts(db, had);
    const sessions = db
      .prepare("SELECT * FROM sessions ORDER BY key")
      .all()
      .map((r) => ({ ...r }));

    const applied = migrate(db);
    assert.deepEqual(
      applied,
      MIGRATIONS.map((m) => m.version).filter((v) => v > from),
    );
    assert.equal(version(db), TARGET);
    assert.deepEqual(migrate(db), [], "applied once");

    // Nothing the ledger had is gone or changed in number, and the sessions read as they did.
    const kept = had.filter((name) => tables(db).includes(name));
    assert.deepEqual(Object.fromEntries(kept.map((name) => [name, counts(db, [name])[name]])), Object.fromEntries(kept.map((name) => [name, before[name]])));
    assert.deepEqual(
      db
        .prepare("SELECT * FROM sessions ORDER BY key")
        .all()
        .map((r) => ({ ...r })),
      sessions,
    );
    // What 51 brings.
    for (const name of ["team_autonomy", "team_autonomy_acts", "team_autonomy_standbys", "team_waits", "session_access"])
      assert.ok(tables(db).includes(name), name);
    // No policy, act or wait comes from nowhere: everything new is off until the owner writes it.
    assert.deepEqual(counts(db, ["team_autonomy", "team_autonomy_acts", "team_autonomy_standbys", "team_waits"]), {
      team_autonomy: 0,
      team_autonomy_acts: 0,
      team_autonomy_standbys: 0,
      team_waits: 0,
    });
    // The same ledger as one made new, whatever version it came from.
    const fresh = openDb(":memory:");
    t.after(() => fresh.close());
    assert.deepEqual(schema(db), schema(fresh));
  });
}

test("a session the ledger had before the upgrade is never read as one that could only read", (t) => {
  const db = openDb(":memory:", through(50));
  t.after(() => db.close());
  fill(db);
  migrate(db);
  const access = (session: string) =>
    (db.prepare("SELECT access FROM session_access WHERE session = ?").get(session) as { access: string } | undefined)?.access;
  // What its earlier turns could do was read before this record began, and isn't read again: not known.
  assert.deepEqual([access("codex:old-exec"), access("claude:old-chat")], ["unknown", "unknown"]);
  // Resumed with turns that can only read, it stays not known: it may have written before.
  noteAccess(db, "codex:old-exec", "read-only");
  assert.equal(access("codex:old-exec"), "unknown");
  assert.throws(() => db.prepare("UPDATE session_access SET access = 'read-only' WHERE session = 'codex:old-exec'").run(), /kept as the most it was given/);
  // A turn that can write is known from then on, and stays.
  noteAccess(db, "codex:old-exec", "write");
  noteAccess(db, "codex:old-exec", "read-only");
  assert.equal(access("codex:old-exec"), "write");
  // A session that begins after the upgrade is known from its first turn.
  noteAccess(db, "codex:new-exec", "read-only");
  assert.equal(access("codex:new-exec"), "read-only");
  // A ledger made new has no session yet, so none whose turns aren't known.
  const fresh = openDb(":memory:");
  t.after(() => fresh.close());
  assert.equal(Number((fresh.prepare("SELECT count(*) AS n FROM session_access").get() as { n: number }).n), 0);
});

test("a ledger with Team's parts is refused by an Agent Connector that knows only 50, and is left as it is", (t) => {
  const db = openDb(":memory:");
  t.after(() => db.close());
  assert.throws(() => migrate(db, through(50)), /newer than this Agent Connector/);
  assert.equal(version(db), TARGET);
});
