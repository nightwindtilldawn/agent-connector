// One piece of work in one transaction of the ledger: all of it or none, and the reason it failed.
import { test } from "node:test";
import assert from "node:assert/strict";
import { openDb } from "../src/db.ts";
import { readTransaction, writeTransaction } from "../src/transaction.ts";

for (const [name, within] of [
  ["write", writeTransaction],
  ["read", readTransaction],
] as const) {
  const fresh = () => {
    const db = openDb(":memory:");
    db.exec("CREATE TABLE t (a UNIQUE); CREATE TRIGGER t_end BEFORE INSERT ON t WHEN NEW.a = 'end' BEGIN SELECT RAISE(ROLLBACK, 'ended by SQLite'); END");
    const add = (a: string) => db.prepare("INSERT INTO t VALUES (?)").run(a);
    const kept = () =>
      db
        .prepare("SELECT a FROM t ORDER BY a")
        .all()
        .map((r) => r.a);
    return { db, add, kept };
  };

  test(`a ${name} transaction returns what the work returned and keeps it`, () => {
    const { db, add, kept } = fresh();
    const result = within(db, () => {
      assert.equal(db.isTransaction, true);
      add("one");
      return "done";
    });
    assert.equal(result, "done");
    assert.equal(db.isTransaction, false);
    assert.deepEqual(kept(), ["one"]);
  });

  test(`a ${name} transaction that fails keeps nothing and throws the same error`, () => {
    const { db, add, kept } = fresh();
    const reason = new RangeError("no");
    const fails = () =>
      within(db, () => {
        add("one");
        throw reason;
      });
    assert.throws(fails, (error) => error === reason);
    assert.equal(db.isTransaction, false);
    assert.deepEqual(kept(), []);
    assert.throws(() => within(db, () => [add("two"), add("two")]), /UNIQUE constraint failed/);
    assert.deepEqual(kept(), []);
  });

  test(`a ${name} transaction SQLite itself ended still says why`, () => {
    const { db, add, kept } = fresh();
    const ended = () =>
      within(db, () => {
        add("one");
        add("end");
      });
    assert.throws(ended, /ended by SQLite/);
    assert.equal(db.isTransaction, false);
    assert.deepEqual(kept(), []);
  });

  test(`a ${name} transaction isn't started inside another, which stays open`, () => {
    const { db, add, kept } = fresh();
    db.exec("BEGIN");
    add("outer");
    assert.throws(() => within(db, () => add("inner")), /cannot start a transaction within a transaction/);
    assert.equal(db.isTransaction, true);
    db.exec("COMMIT");
    assert.deepEqual(kept(), ["outer"]);
  });
}
