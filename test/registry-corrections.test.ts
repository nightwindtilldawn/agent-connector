// All observations here are synthetic, in isolated in-memory ledgers.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test, type TestContext } from "node:test";
import { openDb } from "../src/db.ts";
import { SCHEMA } from "../src/registry/fields.ts";
import { Registry } from "../src/registry/registry.ts";

function setup(t: TestContext) {
  const db = openDb(":memory:");
  t.after(() => db.close());
  const clock = { now: 1000 };
  return { db, clock, registry: new Registry(db, { now: () => clock.now }) };
}
const doc = (id: string) => ({ kind: "documentation" as const, id });
const model = { kind: "model", subject: "synthetic" };

test("a turn reference refuses mixed accounts before writing and on old records without editing history", (t) => {
  const { db, registry } = setup(t);
  const [a, b] = ["a", "b"].map((account) => ({ kind: "account", subject: "demo", field: "plan", scope: { account } }));
  for (const q of [a, b]) registry.observe({ ...q, source: { kind: "reader", id: "test" }, value: q.scope.account });
  const global = { ...model, field: "name" };
  const one = registry.reference([global, a, { ...a, field: "signal" }]);
  assert.deepEqual(registry.readReference(one.id), one);
  assert.throws(() => registry.reference([a, global, b]), /more than one account/);
  assert.equal(db.prepare("SELECT count(*) AS n FROM registry_reference").get()?.n, 1);

  // Older versions could create a well-hashed but mixed turn.
  const items = [a, b].map((q) => ({ ...q, resolved: registry.resolve(q) }));
  const content = JSON.stringify({ schema: SCHEMA, items });
  db.prepare("INSERT INTO registry_reference(id, at, content, hash) VALUES ('old', 1, ?, ?)").run(content, createHash("sha256").update(content).digest("hex"));
  assert.throws(() => registry.readReference("old"), /more than one account/);
  assert.equal(db.prepare("SELECT content FROM registry_reference WHERE id='old'").get()?.content, content);
});

test("turn references reject distinct anonymous readings and mixing a scoped reading with unscoped history", (t) => {
  const { db, registry } = setup(t);
  const account = "codex|";
  const base = { kind: "account", subject: "codex", field: "plan" };
  const a = { ...base, scope: { account, connection: "reading:first" } };
  const same = registry.reference([a, { ...a, field: "signal" }]);
  assert.deepEqual(registry.readReference(same.id), same);
  for (const [id, scope] of [
    ["switched", { account, connection: "reading:second" }],
    ["legacy", { account }],
  ] as const) {
    const b = { ...base, field: "signal", scope };
    assert.throws(() => registry.reference([a, b]), /more than one account/);
    const items = [a, b].map((q) => ({ ...q, resolved: registry.resolve(q) }));
    const content = JSON.stringify({ schema: SCHEMA, items });
    db.prepare("INSERT INTO registry_reference(id, at, content, hash) VALUES (?, 1, ?, ?)").run(
      id,
      content,
      createHash("sha256").update(content).digest("hex"),
    );
    assert.throws(() => registry.readReference(id), /more than one account/);
  }
  assert.equal(db.prepare("SELECT count(*) AS n FROM registry_reference").get()?.n, 3);
});

test("changing an unknown result cannot confirm unrelated qualifications or entitlements", (t) => {
  const { registry } = setup(t);
  const unknown = registry.resolve({ ...model, field: "availability" });
  unknown.seqs.push(1);
  unknown.others.push(2);
  Object.assign(unknown, { status: "resolved", value: true });
  const scope = { harness: "offline", harnessVersion: "test" };
  assert.equal(registry.verify({ ...model, dimension: "qualification", scope }), "unknown");
  assert.equal(registry.verify({ ...model, dimension: "entitlement", scope: { account: "a" } }), "unknown");
  const next = registry.resolve({ ...model, field: "availability" });
  assert.deepEqual([next.status, next.seqs, next.others], ["unknown", [], []]);
});

test("resolve, list and reference never lend out cached values or evidence arrays", (t) => {
  const { registry } = setup(t);
  const q = { ...model, field: "efforts" };
  const seq = registry.observe({ ...q, value: ["minimal", "normal"], source: doc("a") });
  registry.promote("one source");
  for (const result of [registry.resolve(q), registry.list()[0].resolved, registry.reference([q]).items[0].resolved]) {
    (result.value as string[]).push("new");
    result.seqs.length = 0;
    result.others.push(99);
  }
  const read = registry.resolve(q);
  assert.deepEqual([read.value, read.seqs, read.others], [["minimal", "normal"], [seq], []]);
  const other = registry.observe({ ...q, value: ["minimal"], source: doc("b") });
  registry.promote("dispute");
  registry.resolve(q).others.length = 0;
  assert.deepEqual(registry.resolve(q).others, [seq, other]);
});

test("unchanged values with changed provenance append a new observation and retain the old attribution", (t) => {
  const { registry, clock } = setup(t);
  const q = { kind: "account", subject: "demo", field: "plan", scope: { account: "demo|one" }, value: "sample" };
  const source = { kind: "reader" as const, id: "same" };
  const a = registry.observe({ ...q, source: { ...source, locator: "record" }, evidence: "first" });
  clock.now++;
  const b = registry.observe({ ...q, source: { ...source, locator: "engine" }, evidence: "first" });
  clock.now++;
  const current = { ...q, source: { ...source, locator: "engine" }, evidence: "second" };
  const c = registry.observe(current);
  clock.now++;
  assert.equal(registry.observe(current), c);
  assert.deepEqual(
    registry.history(q).map((o) => [o.seq, o.source.locator, o.evidence, o.confirmedAt]),
    [
      [a, "record", "first", 1000],
      [b, "engine", "first", 1001],
      [c, "engine", "second", 1003],
    ],
  );
  assert.deepEqual(registry.resolve(q).seqs, [c]);
});

for (const second of [true, false])
  test(`expiry preserves a surviving source after ${second ? "agreement" : "dispute"}, including rollback`, (t) => {
    const { registry, clock } = setup(t);
    const q = { ...model, field: "availability" };
    const survivor = registry.observe({ ...q, source: doc("steady"), value: true });
    registry.observe({ ...q, source: doc("ends"), value: second, validUntil: clock.now + 10 });
    const first = registry.promote("both") as number;
    const turn = registry.reference([q]);
    assert.equal(turn.items[0].resolved.status, second ? "resolved" : "disputed");
    // A write made after promotion must never be read as part of this snapshot.
    registry.observe({ ...q, source: doc("steady"), value: false });
    clock.now += 10;
    function checkSurvivor() {
      const r = registry.resolve(q);
      assert.deepEqual([r.status, r.value, r.seqs, r.others], ["resolved", true, [survivor], []]);
      assert.deepEqual(registry.list()[0].resolved, r);
      assert.deepEqual(registry.readReference(turn.id), turn);
    }
    checkSurvivor();
    registry.promote("new value");
    assert.equal(registry.resolve(q).value, false);
    registry.rollback(first, "earlier evidence");
    checkSurvivor();
    clock.now += 31 * 86_400_000;
    assert.equal(registry.resolve(q).stale, true);
    assert.equal(registry.verify({ ...model, dimension: "availability" }), "stale");
  });

test("expiry re-evaluates rank, drops expired dissent and never revives an older vote from the same source", (t) => {
  const { registry, clock } = setup(t);
  const q = { ...model, field: "limit.context" };
  registry.observe({ ...q, source: doc("short"), value: 10, validUntil: clock.now + 1 });
  const lower = registry.observe({ ...q, source: doc("long"), value: 20 });
  const api = { kind: "provider-api" as const, id: "api" };
  registry.observe({ ...q, source: api, value: 30 });
  registry.observe({ ...q, source: api, value: 40, validUntil: clock.now + 2 });
  registry.promote("ranked");
  assert.equal(registry.resolve(q).others.length, 2);
  clock.now++;
  assert.deepEqual(registry.resolve(q).others, [lower]);
  clock.now++;
  assert.equal(registry.resolve(q).value, 20);
});

test("an agreeing supplement can take over only after promotion and expiry of authority", (t) => {
  const { registry, clock } = setup(t);
  const q = { ...model, field: "availability" };
  registry.observe({ ...q, source: doc("expires"), value: true, validUntil: clock.now + 1 });
  const initial = registry.promote("documentation only") as number;
  const extra = registry.observe({ ...q, source: { kind: "catalogue", id: "catalogue" }, value: true });
  const promoted = registry.promote("with matching supplement");
  assert.notEqual(promoted, initial);
  assert.equal(registry.resolve(q).basis, "authoritative");
  clock.now++;
  const current = registry.resolve(q);
  assert.deepEqual([current.basis, current.seqs], ["supplement", [extra]]);
  registry.rollback(initial, "before the supplement");
  assert.equal(registry.resolve(q).expired, true);
});
