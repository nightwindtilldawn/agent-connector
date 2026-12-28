// Upgrading a ledger through schema 51 (Team autonomy, background waits, what a session's turns could do): from 50,
// which is what main had, from earlier versions a ledger may still be at, and from every version after 51 that this
// tree knows, so the same checks hold whatever lands after it. In-memory ledgers only. Nothing here opens a ledger
// anybody keeps.
import assert from "node:assert/strict";
import { test } from "node:test";
import { type Db, openDb } from "../src/db.ts";
import { MIGRATIONS, migrate, supportedVersion } from "../src/migrations.ts";
import { recordRelease } from "../src/native-qualification.ts";
import { tmpdir } from "node:os";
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
    for (const name of ["team_autonomy", "team_autonomy_acts", "team_autonomy_standbys", "team_waits", "session_access", "team_run_ends"])
      assert.ok(tables(db).includes(name), name);
    // Every run that had ended is given where the ledger's events stand, and no run that goes on is.
    if (tables(db).includes("team_runs"))
      assert.deepEqual(
        db
          .prepare("SELECT r.id FROM team_runs r WHERE (r.state = 'ended') <> EXISTS (SELECT 1 FROM team_run_ends x WHERE x.run = r.id)")
          .all()
          .map((r) => ({ ...r })),
        [],
      );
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

test("a ledger another line of development made at its own version 51 is refused as it stands: nothing of Team's is assumed or added", async (t) => {
  // As the retained trial ledger of the billing work is, by its author's read-only look at it on 27 December 2026:
  // version 51, that work's five objects, and none of Team's tables.
  const db = openDb(":memory:", through(50));
  t.after(() => db.close());
  fill(db);
  db.exec(`
    CREATE TABLE billing_gateway_prompts (task TEXT PRIMARY KEY, scope TEXT NOT NULL, tariff TEXT NOT NULL, completed INTEGER, micros INTEGER, disputed INTEGER NOT NULL DEFAULT 0) STRICT;
    CREATE INDEX billing_gateway_scope ON billing_gateway_prompts(scope, completed);
    CREATE TABLE billing_gateway_usage (task TEXT NOT NULL, attempt TEXT NOT NULL, input INTEGER NOT NULL, output INTEGER NOT NULL, micros INTEGER NOT NULL, PRIMARY KEY(task, attempt)) STRICT;
    CREATE TABLE billing_gateway_statements (provider TEXT NOT NULL, scope TEXT NOT NULL, month TEXT NOT NULL, through INTEGER NOT NULL, revision INTEGER NOT NULL, PRIMARY KEY(provider, scope, month, through, revision)) STRICT;
    CREATE VIEW billing_current_statements AS SELECT * FROM billing_gateway_statements;
    INSERT INTO billing_gateway_prompts(task, scope, tariff) VALUES ('t1', 's', 'x');
    PRAGMA user_version = 51;
  `);
  const before = schema(db);
  // Its number says 51, so no migration would run, and Team's parts would be taken to be there. It is refused instead.
  assert.throws(() => migrate(db), /has no team_autonomy table, which version 51 adds .* another line of development and is left as it is/);
  assert.equal(version(db), TEAM);
  assert.deepEqual(schema(db), before);
  assert.deepEqual(counts(db, ["billing_gateway_prompts", "sessions"]), { billing_gateway_prompts: 1, sessions: 2 });
  // The operator's record of a reviewed release opens the ledger by itself, with no migration. It is refused there
  // too, before the report is read and before anything is observed.
  const observed = counts(db, ["registry_observation"]);
  await assert.rejects(recordRelease(db, tmpdir(), {}), /another line of development and is left as it is/);
  assert.deepEqual(counts(db, ["registry_observation"]), observed);
  assert.deepEqual(schema(db), before);
  // A ledger below 51 is never taken for one, whatever else it holds: it upgrades.
  const below = openDb(":memory:", through(50));
  t.after(() => below.close());
  below.exec("CREATE TABLE billing_gateway_prompts (task TEXT PRIMARY KEY) STRICT");
  assert.ok(migrate(below).includes(TEAM));
});

test("a ledger a draft of version 51 made, whose acts named an actor, is refused as it stands", (t) => {
  // While version 51 was in development its acts had a column for who asked, and a kind for a leader's own raise of
  // its limit. Such a ledger has every table by name, so the names alone would pass it. None was kept. One restored
  // from somewhere is refused: this version writes no actor, and reads no leader's reason.
  const db = openDb(":memory:");
  t.after(() => db.close());
  assert.equal(supportedVersion(db), TARGET);
  db.exec("ALTER TABLE team_autonomy_acts ADD COLUMN actor TEXT");
  const before = schema(db);
  assert.throws(() => migrate(db), /team_autonomy_acts table has the column actor, which version 51 doesn't have .* draft of that version/);
  assert.throws(() => supportedVersion(db), /draft of that version in development and is left as it is/);
  assert.deepEqual(schema(db), before);
  // It is this version's own note of its draft that refuses it, and nothing else about the ledger.
  assert.equal(
    supportedVersion(
      db,
      MIGRATIONS.map(({ draft: _, ...m }) => m),
    ),
    TARGET,
  );
});

test("a ledger with Team's parts is refused by an Agent Connector that knows only 50, and is left as it is", (t) => {
  const db = openDb(":memory:");
  t.after(() => db.close());
  assert.throws(() => migrate(db, through(50)), /newer than this Agent Connector/);
  assert.equal(version(db), TARGET);
});
