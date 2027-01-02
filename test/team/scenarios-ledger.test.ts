// One of the owner's 36 scenarios (test/team/scenarios.ts): an upgrade of the ledger that is interrupted (28). Each
// step and its version number share one transaction (src/migrations.ts). Here each step from 55 on is made to fail at
// many points inside it, and the process is killed inside it, on a ledger with a real run in it. The steps before
// 55 are in no such test.
import "./homes.ts";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdtempSync, realpathSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, test } from "node:test";
import { type Db, openDb } from "../../src/db.ts";
import { copyLedger } from "../../src/deployment/checkpoint.ts";
import { MIGRATIONS, type Migration, SCHEMA_VERSION } from "../../src/migrations.ts";
import { verdicts } from "./checks.ts";
import { type Harness, rehearse } from "./harness.ts";
import { measured } from "./scenarios-evidence.ts";
import { night } from "./streams.ts";
import { finish, goalToPlan, problems, setUpTeam, shown, type Team } from "./team.ts";

/** The version of production's ledger before this work, and the steps that came after it. */
const BEFORE = 54;
const STEPS = MIGRATIONS.filter((m) => m.version > BEFORE).sort((a, b) => a.version - b.version);
const upTo = (version: number) => MIGRATIONS.filter((m) => m.version <= version);

const root = realpathSync.native(mkdtempSync(join(tmpdir(), "ac-scenario-ledger-")));
after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));

const versionOf = (db: DatabaseSync) => Number(db.prepare("PRAGMA user_version").get()!.user_version);
const tables = (db: DatabaseSync) =>
  (db.prepare("SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all() as Array<{ name: string }>).map(
    (t) => t.name,
  );
const columns = (db: DatabaseSync, table: string) =>
  (db.prepare("SELECT name FROM pragma_table_info(?)").all(table) as Array<{ name: string }>).map((c) => `"${c.name}"`).join(", ");

/** A ledger as it stands on the disk, opened by nobody else: its version, everything its schema says, and every row. */
function standing(file: string, of?: Map<string, string>) {
  const db = new DatabaseSync(file);
  try {
    assert.equal(db.prepare("PRAGMA integrity_check").get()?.integrity_check, "ok");
    assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
    const shape = of ?? new Map(tables(db).map((t) => [t, columns(db, t)]));
    return {
      version: versionOf(db),
      schema: db
        .prepare("SELECT type, name, sql FROM sqlite_schema ORDER BY type, name")
        .all()
        .map((r) => JSON.stringify(r)),
      shape,
      rows: new Map(
        [...shape].map(([t, cols]) => [
          t,
          db
            .prepare(`SELECT ${cols} FROM "${t}"`)
            .all()
            .map((r) => JSON.stringify(r))
            .sort(),
        ]),
      ),
    };
  } finally {
    db.close();
  }
}

/**
 * A ledger of version 54 with everything a later one holds of that version's tables: the newest schema has no way
 * back, so an empty ledger of that version takes the rows, past its own triggers, which are put back as they were.
 */
function earlier(now: string, file: string) {
  openDb(file, upTo(BEFORE)).close();
  const db = new DatabaseSync(file, { enableForeignKeyConstraints: false });
  db.prepare("ATTACH ? AS now").run(now);
  const guards = db.prepare("SELECT name, sql FROM main.sqlite_schema WHERE type = 'trigger'").all() as Array<{ name: string; sql: string }>;
  for (const g of guards) db.exec(`DROP TRIGGER "${g.name}"`);
  for (const t of [...tables(db), "sqlite_sequence"]) {
    db.exec(`DELETE FROM main."${t}"`);
    const cols = t === "sqlite_sequence" ? "name, seq" : columns(db, t);
    db.exec(`INSERT INTO main."${t}" (${cols}) SELECT ${cols} FROM now."${t}"`);
  }
  for (const g of guards) db.exec(g.sql);
  db.exec("DETACH now");
  db.close();
}

/** A run in the middle: task a done, task b sent back once by its reviewer, task c waiting, and everything that says so. */
async function midway(h: Harness): Promise<Team> {
  const team = await setUpTeam(h);
  const { card } = await goalToPlan(h, team);
  await h.owner.approvePlan(card.plan);
  for (let i = 0; i < 40 && verdicts(h).at(-1) !== "b:changes-requested"; i++) {
    if (!(await h.agents.run({ turns: 1 }))) h.advance(61_000);
    await h.tick();
  }
  assert.deepEqual(verdicts(h), ["a:approved", "b:changes-requested"]);
  return team;
}

let made: Promise<string> | null = null;
/** That run's ledger, of version 54. Made once for this file. */
const populated = () => {
  made ??= rehearse(async (h) => {
    await midway(h);
    const [now, then] = [join(root, "now.db"), join(root, "then.db")];
    await copyLedger(join(h.dataDir, "ledger.db"), now);
    earlier(now, then);
    return then;
  });
  return made;
};

/** The step as it is, asked to stop at the n-th thing SQLite does for it, or after the last one. Counts them in `seen`. */
const stopping = (m: Migration, at: number, seen: { n: number }): Migration => ({
  ...m,
  up(db) {
    (db as any).setAuthorizer(() => (seen.n++ === at ? 1 : 0)); // SQLITE_DENY: this statement fails, as a full disk or a bad read would fail it
    try {
      m.up(db);
    } finally {
      (db as any).setAuthorizer(null);
    }
    if (at === Number.POSITIVE_INFINITY) throw new Error("Stopped after the step's last statement, before its version was written.");
  },
});
/** An engine's start as far as the ledger goes, with these steps. */
const start = (file: string, migrations?: Migration[]) => {
  const db: Db = openDb(file, migrations);
  db.close();
};
/** Nothing of a step is there. */
function unchanged(file: string, before: ReturnType<typeof standing>, what: string) {
  const now = standing(file);
  assert.equal(now.version, before.version, what);
  assert.deepEqual(now.schema, before.schema, what);
  assert.deepEqual(now.rows, before.rows, what);
}
/** The next start ends the upgrade: the ledger is what one uninterrupted upgrade makes, and holds all it held. */
function completes(file: string, clean: ReturnType<typeof standing>, held: ReturnType<typeof standing>, what: string) {
  const copy = `${file}.next`;
  copyFileSync(file, copy);
  for (const end of ["-wal", "-shm"]) if (existsSync(file + end)) copyFileSync(file + end, copy + end);
  start(copy);
  const now = standing(copy);
  assert.equal(now.version, SCHEMA_VERSION, what);
  assert.deepEqual(now.schema, clean.schema, what);
  assert.deepEqual(now.rows, clean.rows, what);
  assert.deepEqual(standing(copy, held.shape).rows, held.rows, `${what}: every row that was there is there`);
  for (const end of ["", "-wal", "-shm"]) rmSync(copy + end, { force: true });
}

/** The populated ledger, what it holds, and what an upgrade that nothing interrupts makes of it. */
async function setUp(name: string) {
  const then = await populated();
  const [file, whole] = [join(root, `${name}.db`), join(root, `${name}-whole.db`)];
  for (const to of [file, whole]) copyFileSync(then, to);
  const held = standing(file);
  start(whole);
  const clean = standing(whole);
  assert.equal(held.version, BEFORE);
  assert.deepEqual(standing(whole, held.shape).rows, held.rows, "an upgrade keeps every row, and what each says");
  const filled = [...held.rows].filter(([, r]) => r.length).length;
  assert.ok(filled > 40, `${filled} tables have rows in them`);
  return { file, held, clean, filled };
}

test("Scenario 28: a ledger upgrade that fails at any point inside a step leaves the ledger at the step before, and the next start completes it with nothing lost", async () => {
  const { file, held, clean, filled } = await setUp("failing");
  const points: Record<string, number> = {};
  for (const m of STEPS) {
    const before = standing(file);
    assert.equal(before.version, m.version - 1);
    // How much there is to interrupt, counted on a copy.
    const [copy, all] = [`${file}.count`, { n: 0 }];
    copyFileSync(file, copy);
    start(copy, [...upTo(m.version - 1), stopping(m, -1, all)]);
    for (const end of ["", "-wal", "-shm"]) rmSync(copy + end, { force: true });
    assert.ok(all.n > 0);
    const at = [...new Set([0, 1, 2, 3, 4, 5, 6, 7].map((i) => Math.floor(((all.n - 1) * i) / 7))), Number.POSITIVE_INFINITY];
    for (const point of at) {
      const what = `step ${m.version}, stopped at ${point} of ${all.n}`;
      assert.throws(() => start(file, [...upTo(m.version - 1), stopping(m, point, { n: 0 })]), /not authorized|prohibited|authorizer|Stopped after/, what);
      unchanged(file, before, what);
    }
    completes(file, clean, held, `after step ${m.version} failed`);
    points[m.version] = at.length;
    start(file, upTo(m.version));
  }
  assert.ok(STEPS.length >= 9);
  measured("Points each step was stopped at, and how much the ledger held", { points, tablesWithRows: filled });
});

test("Scenario 28: a process killed inside a step of the ledger's upgrade leaves it at the step before, and the next start completes it with nothing lost", async () => {
  const { file, held, clean } = await setUp("killed");
  const left: Record<string, number> = {};
  for (const m of STEPS) {
    const before = standing(file);
    const child = spawnSync(process.execPath, [join(import.meta.dirname, "scenarios-ledger-child.ts"), file, String(m.version)], { encoding: "utf8" });
    assert.equal(child.stdout, "in the step's transaction", child.stderr);
    assert.notEqual(child.status, 0);
    left[m.version] = existsSync(`${file}-wal`) ? statSync(`${file}-wal`).size : 0;
    // The next start is the first to open what the process left, its unfinished log included.
    completes(file, clean, held, `after the process was killed in step ${m.version}`);
    unchanged(file, before, `the process was killed in step ${m.version}`);
    start(file, upTo(m.version));
  }
  assert.ok(Math.max(...Object.values(left)) > 0, "what a step had written was on the disk");
  measured("Bytes of an unfinished step on the disk when its process was killed, by step", left);
});

test("Scenario 28: the engine is killed in the middle of an upgrade during a run, and the next one upgrades the ledger and finishes the run", () =>
  rehearse(async (h) => {
    const team = await midway(h);
    await h.stop();
    const ledger = join(h.dataDir, "ledger.db");
    const now = join(h.root, "now.db");
    await copyLedger(ledger, now);
    for (const end of ["", "-wal", "-shm"]) rmSync(ledger + end, { force: true });
    earlier(now, ledger);
    const held = standing(ledger);
    // The step that makes tables anew with their rows: the one with the most to lose.
    const step = STEPS.find((m) => m.description.startsWith("Team: a run may pay for waking the project's coordinator"))!.version;
    const child = spawnSync(process.execPath, [join(import.meta.dirname, "scenarios-ledger-child.ts"), ledger, String(step)], { encoding: "utf8" });
    assert.equal(child.stdout, "in the step's transaction", child.stderr);
    const after = standing(ledger, held.shape);
    assert.equal(after.version, step - 1, "the steps before it are there");
    assert.deepEqual(after.rows, held.rows);
    await h.start();
    assert.equal(versionOf(h.parts.db), SCHEMA_VERSION);
    await night(h, 120, async () => (await shown(h, team)).run.state === "ended");
    assert.deepEqual(problems(await finish(h, team.project)), []);
    assert.deepEqual(verdicts(h), ["a:approved", "b:changes-requested", "b:approved", "c:approved"]);
    measured("The ledger's version", { before: held.version, afterTheKill: after.version, afterTheNextStart: SCHEMA_VERSION });
  }));
