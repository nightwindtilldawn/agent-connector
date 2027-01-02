// Scenario 31 of the owner's 36 (test/team/scenarios.ts): the disk is full while a run is under way, so the engine can
// write nothing to its ledger for a quarter of an hour. That a run starts nothing while little space is left is
// test/team-provider-stops.test.ts. Here the space is gone all the same, as another program can use it up in a moment.
import "./homes.ts";
import assert from "node:assert/strict";
import { DatabaseSync, StatementSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { engine, LEAD, REVIEWER, type Setup, task, type Turn, WORKER } from "../team-engine.ts";

const MINUTE = 60_000;

/**
 * A disk without space, as the ledger meets it: everything can be read, and each commit that would write something is
 * refused with SQLite's own error for it, after which SQLite has rolled that transaction back.
 */
class Disk {
  full = false;
  /** How many writes were refused. */
  refused = 0;
  /** It is full from this commit on, counted from the first one after `of`. */
  private from = Number.POSITIVE_INFINITY;
  private commits = 0;
  private ledger: DatabaseSync | undefined;
  readonly close: () => void;

  constructor() {
    const disk = this;
    const { exec, prepare } = DatabaseSync.prototype;
    const { run, get, all } = StatementSync.prototype;
    const owner = new WeakMap<StatementSync, DatabaseSync>();
    const changes = (db: DatabaseSync) => Number(Reflect.apply(get, prepare.call(db, "SELECT total_changes() AS n"), []).n);
    let before = 0;
    /** As a transaction commits: one that changed nothing writes nothing. */
    const commits = (db: DatabaseSync) => {
      if (changes(db) !== before && ++disk.commits >= disk.from) disk.full = true;
      if (changes(db) === before || !disk.full) return exec.call(db, "COMMIT");
      disk.refused++;
      exec.call(db, "ROLLBACK");
      throw Object.assign(new Error("database or disk is full"), { code: "ERR_SQLITE_ERROR", errcode: 13, errstr: "database or disk is full" });
    };
    DatabaseSync.prototype.exec = function (sql) {
      if (this !== disk.ledger) return exec.call(this, sql);
      if (/^\s*COMMIT/i.test(sql)) return commits(this);
      if (/^\s*BEGIN/i.test(sql)) before = changes(this);
      exec.call(this, sql);
    };
    DatabaseSync.prototype.prepare = function (sql) {
      const statement = prepare.call(this, sql);
      owner.set(statement, this);
      return statement;
    };
    // A statement by itself is a transaction of its own.
    const alone = <A extends unknown[], R>(real: (...args: A) => R) =>
      function (this: StatementSync, ...args: A): R {
        const db = owner.get(this);
        if (!db || db !== disk.ledger || db.isTransaction || /^\s*(SELECT|PRAGMA)/i.test(this.sourceSQL)) return real.apply(this, args);
        db.exec("BEGIN");
        try {
          const answer = real.apply(this, args);
          db.exec("COMMIT");
          return answer;
        } catch (error) {
          if (db.isTransaction) exec.call(db, "ROLLBACK");
          throw error;
        }
      };
    Object.assign(StatementSync.prototype, { run: alone(run), get: alone(get), all: alone(all) });
    this.close = () => {
      Object.assign(DatabaseSync.prototype, { exec, prepare });
      Object.assign(StatementSync.prototype, { run, get, all });
    };
  }
  /** This ledger is on it from now on, and it is full from the `from`th commit. */
  of(ledger: DatabaseSync, from: number) {
    Object.assign(this, { ledger, from });
  }
  /** Somebody made room. */
  room() {
    Object.assign(this, { full: false, from: Number.POSITIVE_INFINITY });
  }
}

/** One pass of what src/main.ts runs on its timers, each part by itself as it does there, and which parts failed. */
async function pass(s: Setup): Promise<string[]> {
  const failed: string[] = [];
  const parts: Array<[string, () => unknown]> = [
    ["discover", () => s.engine.discover()],
    ["poll", () => s.engine.poll()],
    ["turns", () => s.turns.turnChanges.settled()],
    ["baselines", () => s.teamBaselines.settled()],
    ["follow", () => s.messenger.follow()],
    ["sweep", () => s.sweep()],
    ["reconcile", () => s.turns.reconcile()],
    ["wakes", () => s.teamWakes.tick()],
    ["settled", () => s.workClaims.teamSettled()],
  ];
  for (const [name, run] of parts)
    try {
      await run();
    } catch (error) {
      assert.match((error as Error).message, /disk is full/, name);
      failed.push(name);
    }
  return failed;
}

/** What a test has of the run below. */
interface At {
  s: Setup;
  run: string;
  ids: Record<string, string>;
  disk: Disk;
  /** The engine at work until the run has ended, or nothing has come for 40 minutes. */
  night: () => Promise<void>;
  /** The run has ended, with each task completed once, and the ledger is whole. */
  whole: () => void;
}

/**
 * A run of two tasks whose sessions do all they are asked, on a disk that is full for a quarter of an hour from the
 * run's commit `from` on. Nothing but the engine's own deliveries starts a turn.
 */
async function withFullDisk(t: TestContext, from: number, body: (at: At) => Promise<void>) {
  // The engine says each failure in its log.
  for (const say of ["error", "log"] as const) t.mock.method(console, say, () => {});
  const disk = new Disk();
  const s = await engine({ quickLooks: true });
  try {
    const { run, ids } = await s.planned([task("one"), task("two", { dependencies: ["one"] })]);
    const does: Record<string, Turn> = {
      [LEAD]: s.read,
      async [WORKER](session) {
        for (const t of (await s.read(session)).tasks as any[]) {
          const claim = t.offer ? await s.accept(t.id, session) : t.claim?.id;
          if (claim && !t.claim?.proposal) await s.complete(t.id, claim, session);
        }
      },
      async [REVIEWER](session) {
        for (const t of (await s.read(session)).tasks as any[])
          if (t.review && !t.review.myVerdict) await s.approve(await s.take(t.review.proposal.id, session), session);
      },
    };
    disk.of(s.db, from);
    const failed = new Set<string>();
    const passes = async () => {
      for (const part of await pass(s)) failed.add(part);
    };
    const running = () => s.teamRuns.run(run)!.state === "running";
    const night = async () => {
      let [full, sent] = [0, 0];
      for (let still = 0; still < 40 && running(); still++) {
        if (disk.full && full++ === 0) sent = s.dispatched.length;
        // What had left before is with its client. Nothing more leaves while nothing can be written down of it.
        if (disk.full) assert.equal(s.dispatched.length, sent);
        if (full > 15) disk.room();
        await passes();
        while (s.waiting.length) {
          still = 0;
          const { to } = s.waiting[0]!;
          s.takes(to);
          s.marks(to, "start");
          await passes();
          // A call that can't be written down is refused, and the agent ends its turn with that.
          await does[to]!(to).catch((error: Error) => assert.match(error.message, /disk is full/));
          s.leaves(to);
          s.pass(1000);
          s.marks(to, "end");
          await passes();
        }
        s.pass(MINUTE);
      }
    };
    const whole = () => {
      assert.deepEqual([s.teamRuns.run(run)!.state, s.teamRuns.run(run)!.reason], ["ended", "completed"]);
      const claims = s.db.prepare("SELECT task, state FROM work_claims ORDER BY rowid").all();
      assert.deepEqual(
        claims.map((c) => [c.task, c.state]),
        [
          [ids.one, "completed"],
          [ids.two, "completed"],
        ],
      );
      const found = [s.db.prepare("PRAGMA integrity_check").all(), s.db.prepare("PRAGMA foreign_key_check").all()];
      assert.deepEqual([found[0]!.map((r) => r.integrity_check), found[1]], [["ok"], []]);
      // src/main.ts catches a failure of each of these but `follow`: that is what the register says is still missing.
      for (const part of failed) assert.ok(["follow", "sweep", "reconcile", "wakes"].includes(part), part);
    };
    await body({ s, run, ids, disk, night, whole });
  } finally {
    disk.close();
    await s.close();
  }
}

// The run has some 75 commits. These four are spread over both tasks, inside turns and between them.
for (const from of [20, 35, 50, 65])
  test(`Scenario 31: the disk is full for a quarter of an hour from the run's commit ${from} on: nothing is sent, what is on record stays whole, and the run goes on by itself once there is space`, (t) =>
    withFullDisk(t, from, async ({ s, run, disk, night, whole }) => {
      await night();
      assert.ok(disk.refused > 20, `${disk.refused} writes were refused`);
      // What a turn changed while nothing could be written isn't known. Such a task, once approved, is the owner's to
      // confirm, as after any turn that wasn't measured (docs/team.md).
      const asks = s.workClaims.runTasks(run).filter((t) => t.status === "open");
      assert.ok(asks.length <= 1, JSON.stringify(asks));
      for (const t of asks) {
        assert.deepEqual([t.needsOwner, t.reviews.map((r) => r.verdict)], [["unassessed"], ["approved"]]);
        await s.confirm(t.proposal!.id);
      }
      await night();
      whole();
      assert.equal(s.teamRuns.run(run)!.turnsUsed, s.dispatched.length, "each message left once, and was paid for once");
    }));

test("Scenario 31: the disk is full between the record of a wake-up and its handoff: it never leaves, it counts as uncertain and is named to the owner, and the run goes on once the owner dismisses it", (t) =>
  withFullDisk(t, 5, async ({ s, run, ids, disk, night, whole }) => {
    // Its session's client knows of no such message.
    s.shows.set(WORKER, "unknown");
    await night();
    assert.ok(disk.refused > 20, `${disk.refused} writes were refused`);
    assert.equal(s.dispatched.filter((d) => d.to === WORKER).length, 0);
    const lost = s.teamWakes.list().filter((w) => w.recipient === WORKER);
    assert.deepEqual(
      lost.map((w) => [w.state, w.causes.map((c) => c.task)]),
      [["uncertain", [ids.one]]],
    );
    const line = (await s.overnight(run))!.lines.find((l) => l.id === "wake-uncertain");
    assert.deepEqual([line?.when, line?.session, line?.keys], ["now", WORKER, ["one"]]);
    s.teamWakes.dismiss(lost[0]!.id);
    await night();
    whole();
    assert.equal(s.teamRuns.run(run)!.turnsUsed, s.dispatched.length + 1, "the one that never left was paid for as one that may have");
  }));
