import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test, type TestContext } from "node:test";
import { createTaskReadAccounting } from "../experiments/claude-qualification/task-read-accounting.ts";
import { openDb } from "../src/db.ts";

const ample = { callsPerMinute: 30, items: 80, bytes: 8192 };
const scope = () => ({ unit: randomUUID(), enrollment: randomUUID(), collection: randomUUID(), audience: randomUUID(), project: "private project path" });
function setup(t: TestContext, unit = ample, project = ample) {
  const db = openDb(":memory:");
  t.after(() => db.close());
  let now = 1000;
  return {
    db,
    ...createTaskReadAccounting(db, { unit, project }, () => now),
    advance(ms: number) {
      now += ms;
    },
  };
}

test("unit and enrolled project rate apply across workers, units and re-enrollment, including zero-hit searches", (t) => {
  const { admit, advance, db } = setup(t, { ...ample, callsPerMinute: 2 }, { ...ample, callsPerMinute: 3 });
  const a = scope();
  const b = { ...a, unit: randomUUID() };
  const miss = (s: typeof a) => admit(s, "search", randomUUID(), ["unknown"], []);
  assert.ok(miss(a));
  assert.ok(miss({ ...a })); // admitted worker is the same unit
  assert.equal(miss({ ...a, project: "another registered project" }), false, "unit rate follows the unit");
  assert.ok(miss(b));
  assert.equal(miss({ ...b, enrollment: randomUUID() }), false, "new enrollment cannot reset project rate");
  assert.ok(miss({ ...b, project: "another registered project" }), "failed project debit did not consume unit capacity");
  const used = db.prepare("SELECT sum(items) AS items, sum(bytes) AS bytes FROM fixture_task_debits").get();
  assert.deepEqual({ ...used }, { items: 0, bytes: 8 });
  advance(59_999);
  assert.equal(miss(a), false);
  advance(1);
  assert.ok(miss(a));
});

test("both unit and project enforce lifetime item and UTF-8 byte ceilings independently", (t) => {
  for (const bucket of ["unit", "project"]) {
    const a = scope();
    const second = bucket === "project" ? { ...a, unit: randomUUID() } : { ...a, project: "other project" };
    const quote = { quote: "é🧪" };
    const bytes = Buffer.byteLength(JSON.stringify(quote), "utf8");
    assert.ok(bytes > JSON.stringify(quote).length);
    for (const dimension of ["items", "bytes"]) {
      const cap = dimension === "items" ? { ...ample, items: 1 } : { ...ample, bytes: bytes * 2 - 1 };
      const { admit, db, advance } = setup(t, bucket === "unit" ? cap : ample, bucket === "project" ? cap : ample);
      assert.ok(admit(a, "read", randomUUID(), ["pinned"], quote));
      advance(60_000);
      assert.equal(admit(second, "read", randomUUID(), ["pinned"], quote), false, bucket + " " + dimension);
      const used = db.prepare("SELECT count(*) AS calls, sum(items) AS items, sum(bytes) AS bytes FROM fixture_task_debits").get();
      assert.deepEqual({ ...used }, { calls: 1, items: 1, bytes });
    }
  }
});

test("only an exact freshly authorized logical retry is free; ledger and audit omit inputs and payloads", (t) => {
  const { db, admit } = setup(t);
  const a = scope();
  const request = randomUUID();
  const query = "unpublished private search";
  const result = [{ excerpt: "private synthetic body" }];
  assert.ok(admit(a, "search", request, [query], result));
  assert.ok(admit({ ...a }, "search", request, [query], result, () => true));
  assert.equal(
    admit(a, "search", request, [query], result, () => false),
    false,
    "withdrawn before replay",
  );
  assert.equal(admit(a, "search", request, ["different query"], result), false);
  assert.equal(admit(a, "search", request, [query], []), false, "changed result cannot replay the old disclosure");
  assert.equal(admit({ ...a, audience: randomUUID() }, "search", request, [query], result), false);
  assert.equal(admit(a, "read", request, [query], null), false);
  assert.equal(admit(a, "read", query, [query], null), false, "request key must be opaque");
  const ledger = db.prepare("SELECT * FROM fixture_task_debits").all();
  assert.equal(ledger.length, 1);
  assert.match(String(ledger[0].fingerprint), /^[0-9a-f]{64}$/);
  const audit = db.prepare("SELECT * FROM audit_log").all();
  assert.ok(audit.some((r) => r.subject === a.unit && r.action === "search" && r.outcome === "admitted"));
  assert.equal(audit.filter((r) => r.outcome === "replayed").length, 1);
  const persisted = JSON.stringify([ledger, audit]);
  for (const privateValue of [query, result[0].excerpt, a.project, "different query"]) assert.ok(!persisted.includes(privateValue));
  assert.ok(admit({ ...a, unit: randomUUID() }, "search", request, [query], result));
  assert.equal(db.prepare("SELECT count(*) AS n FROM fixture_task_debits").get()?.n, 2, "another unit cannot reuse the first unit's allowance");
});

test("failed final authorization and an interrupted audit leave no partial debit", (t) => {
  const { db, admit } = setup(t, { callsPerMinute: 1, items: 0, bytes: 4 });
  const a = scope();
  const request = randomUUID();
  const missing = (allowed: boolean) => admit(a, "read", request, ["missing"], null, () => allowed);
  assert.equal(missing(false), false);
  assert.equal(db.prepare("SELECT count(*) AS n FROM fixture_task_debits").get()?.n, 0);
  db.exec("CREATE TRIGGER interrupt BEFORE INSERT ON audit_log BEGIN SELECT RAISE(ABORT, 'fixture interruption'); END");
  assert.throws(() => missing(true), /fixture interruption/);
  assert.equal(db.prepare("SELECT count(*) AS n FROM fixture_task_debits").get()?.n, 0);
  db.exec("DROP TRIGGER interrupt");
  assert.ok(missing(true));
  const used = db.prepare("SELECT items, bytes FROM fixture_task_debits").get();
  assert.deepEqual({ ...used }, { items: 0, bytes: 4 });
});
