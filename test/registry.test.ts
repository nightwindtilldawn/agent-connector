// The Provider Capability Registry (docs/provider-capability-registry.md): the migration, account isolation, stale
// and conflicting evidence, pins, snapshots and rollback, turn references, and the quota-reader feed. Everything
// runs on an in-memory ledger; nothing here opens a connection.
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { openDb } from "../src/db.ts";
import { MIGRATIONS, SCHEMA_VERSION } from "../src/migrations.ts";
import { Quotas, type QuotaReading } from "../src/quotas.ts";
import { accountOf, observeReading, seedAgents } from "../src/registry/feed.ts";
import { FIELDS, RegistryError } from "../src/registry/fields.ts";
import { Registry } from "../src/registry/registry.ts";
import { registryView } from "../src/registry/view.ts";
import { factLine, readAgo } from "../web/src/registry-view.ts";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const T0 = Date.parse("2026-12-19T10:00:00Z");

function fixture(t: TestContext) {
  const db = openDb(":memory:");
  t.after(() => db.close());
  const clock = { now: T0 };
  return { db, clock, registry: new Registry(db, { now: () => clock.now }) };
}
const doc = (id = "docs") => ({ kind: "documentation" as const, id });
const reader = (id = "quota:a") => ({ kind: "reader" as const, id });
const A = { account: "agent|a" };
const B = { account: "agent|b" };
const refused = (fn: () => unknown, pattern: RegExp) => assert.throws(fn, (e: unknown) => e instanceof RegistryError && pattern.test(e.message));

test("the migration adds the registry to a ledger from the version before, keeping what it held", (t) => {
  const before = MIGRATIONS.filter((m) => m.version < 36);
  const dir = mkdtempSync(join(tmpdir(), "agent-connector-registry-"));
  const file = join(dir, "ledger.db");
  const old = openDb(file, before);
  assert.equal(old.prepare("PRAGMA user_version").get()?.user_version, 35);
  old.prepare("INSERT INTO files(path, agent) VALUES ('kept.jsonl', 'claude')").run();
  old.close();

  const db = openDb(file);
  t.after(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  assert.equal(db.prepare("PRAGMA user_version").get()?.user_version, SCHEMA_VERSION);
  assert.equal((db.prepare("SELECT count(*) AS n FROM files WHERE path = 'kept.jsonl'").get() as any).n, 1);
  const registry = new Registry(db);
  assert.equal(registry.resolve({ kind: "model", subject: "m", field: "name" }).status, "unknown");
  registry.observe({ kind: "model", subject: "m", field: "name", value: "M", source: doc() });
  assert.ok(registry.promote("first"));
  assert.equal(registry.resolve({ kind: "model", subject: "m", field: "name" }).value, "M");
});

test("observations and snapshots can't be rewritten or deleted", (t) => {
  const { db, registry } = fixture(t);
  const seq = registry.observe({ kind: "model", subject: "m", field: "name", value: "M", source: doc() });
  const id = registry.promote("first");
  const ref = registry.reference([{ kind: "model", subject: "m", field: "name" }]);
  assert.throws(() => db.prepare("UPDATE registry_observation SET value = '\"N\"' WHERE seq = ?").run(seq), /append-only/);
  assert.throws(() => db.prepare("UPDATE registry_observation SET confirmed_at = confirmed_at - 1 WHERE seq = ?").run(seq), /append-only/);
  assert.throws(() => db.prepare("DELETE FROM registry_observation WHERE seq = ?").run(seq), /append-only/);
  assert.throws(() => db.prepare("UPDATE registry_snapshot SET content = '{}' WHERE id = ?").run(id), /kept/);
  assert.throws(() => db.prepare("DELETE FROM registry_snapshot WHERE id = ?").run(id), /kept/);
  assert.throws(() => db.prepare("UPDATE registry_reference SET content = '{}' WHERE id = ?").run(ref.id), /kept/);
  assert.throws(() => db.prepare("DELETE FROM registry_reference WHERE id = ?").run(ref.id), /kept/);
});

test("the registry works with no network: its code has no way to reach one", () => {
  const dir = join(import.meta.dirname, "..", "src", "registry");
  for (const name of readdirSync(dir)) {
    const text = readFileSync(join(dir, name), "utf8");
    assert.doesNotMatch(text, /\bfetch\s*\(|node:(https?|net|tls|dgram|dns|child_process)|WebSocket|XMLHttpRequest/, name);
  }
});

test("undeclared fields, sources, scopes and values are refused when written", (t) => {
  const { registry } = fixture(t);
  const base = { kind: "model", subject: "m" };
  refused(() => registry.observe({ ...base, field: "nonsense", value: 1, source: doc() }), /not a registry field/);
  refused(() => registry.observe({ ...base, field: "constructor", value: 1, source: doc() }), /not a registry field/);
  refused(() => registry.observe({ ...base, field: "entitlement", scope: A, value: true, source: { kind: "catalogue", id: "c" } }), /may not speak/);
  refused(() => registry.observe({ ...base, field: "plan", scope: A, value: "Max", source: doc() }), /may not speak/);
  refused(
    () => registry.observe({ ...base, field: "qualification", scope: { harness: "h", harnessVersion: "1" }, value: true, source: doc() }),
    /may not speak/,
  );
  refused(() => registry.observe({ ...base, field: "entitlement", value: true, source: reader() }), /needs the scope key "account"/);
  refused(() => registry.observe({ ...base, field: "name", scope: A, value: "M", source: doc() }), /does not take the scope key/);
  refused(() => registry.observe({ ...base, field: "entitlement", scope: { account: "" }, value: true, source: reader() }), /needs a value/);
  refused(() => registry.observe({ ...base, field: "entitlement", scope: A, value: "yes", source: reader() }), /does not take that value/);
  refused(() => registry.observe({ ...base, field: "price.input", value: Number.NaN, source: doc() }), /does not take that value/);
  refused(() => registry.observe({ ...base, field: "name", value: "M", source: { kind: "owner" as any, id: "owner" } }), /pin/);
  refused(() => registry.observe({ kind: "", subject: "m", field: "name", value: "M", source: doc() }), /kind/);
});

test("a reference field can't be declared about an account", (t) => {
  const db = openDb(":memory:");
  t.after(() => db.close());
  refused(() => new Registry(db, { fields: { ...FIELDS, leak: { ...FIELDS.name, allows: ["account"] } } }), /can't be a reference field/);
});

test("one account's facts are never returned for another account, or for no account", (t) => {
  const { registry } = fixture(t);
  const q = { kind: "model", subject: "m" };
  registry.observe({ ...q, field: "entitlement", scope: A, value: true, source: reader() });
  registry.observe({ kind: "account", subject: "agent", field: "plan", scope: A, value: "Max", source: reader() });

  assert.equal(registry.verify({ ...q, dimension: "entitlement", scope: A }), "confirmed");
  assert.equal(registry.verify({ ...q, dimension: "entitlement", scope: B }), "unknown");
  refused(() => registry.verify({ ...q, dimension: "entitlement" }), /needs the scope key "account"/);
  refused(() => registry.resolve({ kind: "account", subject: "agent", field: "plan" }), /needs the scope key "account"/);
  refused(() => registry.history({ ...q, field: "entitlement" }), /needs the scope key "account"/);
  assert.equal(registry.history({ ...q, field: "entitlement", scope: B }).length, 0);

  // The same account through an organization or another connection is its own scope.
  assert.equal(registry.verify({ ...q, dimension: "entitlement", scope: { ...A, organization: "org" } }), "unknown");
  assert.equal(registry.verify({ ...q, dimension: "entitlement", scope: { ...A, connection: "c1" } }), "unknown");

  assert.deepEqual(registry.list(), []);
  assert.deepEqual(registry.list({ account: B.account }), []);
  assert.deepEqual(
    registry
      .list({ account: A.account })
      .map((e) => [e.field, e.resolved.value])
      .sort(),
    [
      ["entitlement", true],
      ["plan", "Max"],
    ],
  );

  // Operational facts are in no snapshot, whoever they belong to.
  registry.observe({ ...q, field: "name", value: "M", source: doc() });
  registry.promote("first");
  const content = fixtureContent(registry);
  assert.doesNotMatch(content, /agent\|a|Max|entitlement/);
});
function fixtureContent(registry: Registry): string {
  return String(((registry as any).db.prepare("SELECT content FROM registry_snapshot ORDER BY id DESC LIMIT 1").get() as any).content);
}

test("the five dimensions are independent: one says nothing about another", (t) => {
  const { registry } = fixture(t);
  const q = { kind: "route", subject: "r" };
  const harness = { harness: "h", harnessVersion: "2.1" };
  registry.observe({ ...q, field: "availability", value: true, source: doc() });
  registry.observe({ ...q, field: "planEligibility", scope: { plan: "max" }, value: true, source: doc() });
  registry.promote("announced");
  assert.equal(registry.verify({ ...q, dimension: "availability" }), "confirmed");
  assert.equal(registry.verify({ ...q, dimension: "planEligibility", scope: { plan: "max" } }), "confirmed");
  assert.equal(registry.verify({ ...q, dimension: "planEligibility", scope: { plan: "pro" } }), "unknown");
  assert.equal(registry.verify({ ...q, dimension: "entitlement", scope: A }), "unknown");
  assert.equal(registry.verify({ ...q, dimension: "compatibility", scope: harness }), "unknown");
  assert.equal(registry.verify({ ...q, dimension: "qualification", scope: harness }), "unknown");

  registry.observe({ ...q, field: "qualification", scope: harness, value: true, source: { kind: "qualification", id: "run-1" } });
  assert.equal(registry.verify({ ...q, dimension: "qualification", scope: harness }), "confirmed");
  // Another harness version is unknown, not confirmed by the neighbouring one.
  assert.equal(registry.verify({ ...q, dimension: "qualification", scope: { harness: "h", harnessVersion: "2.2" } }), "unknown");
  assert.equal(registry.verify({ ...q, dimension: "entitlement", scope: A }), "unknown");
});

test("a stale operational fact is unusable until read again; a stale reference value is still shown, marked", (t) => {
  const { registry, clock } = fixture(t);
  const q = { kind: "model", subject: "m" };
  registry.observe({ ...q, field: "entitlement", scope: A, value: true, source: reader() });
  registry.observe({ ...q, field: "price.input", value: 3, source: doc() });
  registry.promote("first");

  clock.now = T0 + DAY + 1;
  assert.equal(registry.verify({ ...q, dimension: "entitlement", scope: A }), "stale");
  assert.equal(registry.resolve({ ...q, field: "entitlement", scope: A }).value, undefined);
  // A consumer may ask for fresher than the field's own limit.
  registry.observe({ ...q, field: "entitlement", scope: A, value: true, source: reader() });
  assert.equal(registry.verify({ ...q, dimension: "entitlement", scope: A }), "confirmed");
  clock.now += 2 * HOUR;
  assert.equal(registry.verify({ ...q, dimension: "entitlement", scope: A }, { maxAgeMs: HOUR }), "stale");
  assert.equal(registry.verify({ ...q, dimension: "entitlement", scope: A }), "confirmed");

  clock.now = T0 + 8 * DAY;
  const price = registry.resolve({ ...q, field: "price.input" });
  assert.deepEqual([price.status, price.value, price.stale], ["resolved", 3, true]);
});

test("the same source reading the same value confirms its observation instead of adding one", (t) => {
  const { db, registry, clock } = fixture(t);
  const o = { kind: "account", subject: "agent", field: "plan", scope: A, value: "Max", source: reader() };
  const first = registry.observe(o);
  clock.now += HOUR;
  assert.equal(registry.observe(o), first);
  assert.equal((db.prepare("SELECT count(*) AS n FROM registry_observation").get() as any).n, 1);
  assert.equal(registry.resolve(o).at, T0 + HOUR);
  assert.notEqual(registry.observe({ ...o, value: "Pro" }), first);
  assert.equal(registry.resolve(o).value, "Pro");
  // A time from the future is not believed.
  registry.observe({ ...o, value: "Team", fetchedAt: clock.now + DAY });
  assert.equal(registry.resolve(o).at, clock.now);
});

test("a failed fact's own end is honoured, in a snapshot too", (t) => {
  const { registry, clock } = fixture(t);
  const q = { kind: "benefit", subject: "promo" };
  registry.observe({ ...q, field: "availability", value: true, source: doc(), validUntil: T0 + DAY });
  registry.observe({ ...q, field: "entitlement", scope: A, value: true, source: reader(), validUntil: T0 + HOUR });
  registry.promote("promotion");
  assert.equal(registry.verify({ ...q, dimension: "availability" }), "confirmed");
  clock.now = T0 + HOUR;
  assert.equal(registry.verify({ ...q, dimension: "entitlement", scope: A }), "unknown");
  clock.now = T0 + DAY;
  const ended = registry.resolve({ ...q, field: "availability" });
  assert.deepEqual([ended.status, ended.expired], ["unknown", true]);
});

test("authoritative sources that disagree are disputed, never settled by age or count", (t) => {
  const { registry, clock } = fixture(t);
  const q = { kind: "model", subject: "m" };
  // An operational dimension: a denial from one authoritative source holds until they agree.
  registry.observe({ ...q, field: "entitlement", scope: A, value: true, source: reader("quota:a") });
  registry.observe({ ...q, field: "entitlement", scope: A, value: true, source: reader("quota:b") });
  clock.now += 1000;
  registry.observe({ ...q, field: "entitlement", scope: A, value: false, source: { kind: "provider-api", id: "models" } });
  assert.equal(registry.verify({ ...q, dimension: "entitlement", scope: A }), "disputed");
  assert.equal(registry.resolve({ ...q, field: "entitlement", scope: A }).others.length, 3);
  clock.now += 1000;
  registry.observe({ ...q, field: "entitlement", scope: A, value: true, source: { kind: "provider-api", id: "models" } });
  assert.equal(registry.verify({ ...q, dimension: "entitlement", scope: A }), "confirmed");

  // An unranked reference field.
  registry.observe({ ...q, field: "price.input", value: 3, source: doc("pricing") });
  registry.observe({ ...q, field: "price.input", value: 4, source: doc("models-page") });
  registry.observe({ ...q, field: "price.input", value: 4, source: { kind: "catalogue", id: "c1" } });
  registry.promote("prices");
  const price = registry.resolve({ ...q, field: "price.input" });
  assert.deepEqual([price.status, price.value, price.others.length], ["disputed", undefined, 3]);
});

test("a ranked field listens to its highest-ranked source and lists the disagreement", (t) => {
  const { registry } = fixture(t);
  const q = { kind: "model", subject: "m", field: "limit.context" };
  const low = registry.observe({ ...q, value: 200_000, source: doc() });
  const high = registry.observe({ ...q, value: 1_000_000, source: { kind: "provider-api", id: "models" } });
  registry.promote("limits");
  const r = registry.resolve(q);
  assert.deepEqual([r.status, r.value, r.basis, r.seqs, r.others], ["resolved", 1_000_000, "authoritative", [high], [low]]);

  // Qualification outranks documentation for compatibility.
  const c = { kind: "route", subject: "r", field: "compatibility", scope: { harness: "h", harnessVersion: "1" } };
  registry.observe({ ...c, value: true, source: doc() });
  registry.observe({ ...c, value: false, source: { kind: "qualification", id: "run-1" } });
  registry.promote("compatibility");
  assert.equal(registry.verify({ kind: "route", subject: "r", dimension: "compatibility", scope: c.scope }), "denied");
});

test("supplements count only while no authoritative source has spoken, and never override one", (t) => {
  const { registry } = fixture(t);
  const q = { kind: "model", subject: "m", field: "limit.output" };
  registry.observe({ ...q, value: 64_000, source: { kind: "catalogue", id: "c1" } });
  registry.observe({ ...q, value: 64_000, source: { kind: "catalogue", id: "c2" } });
  registry.promote("catalogues agree");
  assert.deepEqual([registry.resolve(q).value, registry.resolve(q).basis], [64_000, "supplement"]);

  registry.observe({ ...q, value: 32_000, source: { kind: "catalogue", id: "c2" } });
  registry.promote("catalogues disagree");
  assert.equal(registry.resolve(q).status, "disputed");

  registry.observe({ ...q, value: 128_000, source: doc() });
  registry.promote("documented");
  const r = registry.resolve(q);
  assert.deepEqual([r.value, r.basis, r.others.length], [128_000, "authoritative", 2]);
});

test("a pin settles a reference field and can't fabricate entitlement, eligibility or qualification", (t) => {
  const { registry } = fixture(t);
  const q = { kind: "model", subject: "m" };
  registry.observe({ ...q, field: "price.input", value: 3, source: doc("pricing") });
  registry.observe({ ...q, field: "price.input", value: 4, source: doc("models-page") });
  registry.pin({ ...q, field: "price.input" }, 3);
  registry.promote("pinned");
  const price = registry.resolve({ ...q, field: "price.input" });
  assert.deepEqual([price.status, price.value, price.basis, price.others.length], ["resolved", 3, "pin", 1]);
  // What the sources observed is unchanged.
  assert.deepEqual(
    registry.history({ ...q, field: "price.input" }).map((o) => [o.source.kind, o.value]),
    [
      ["documentation", 3],
      ["documentation", 4],
      ["owner", 3],
    ],
  );

  const harness = { harness: "h", harnessVersion: "1" };
  refused(() => registry.pin({ ...q, field: "entitlement", scope: A }, true), /can't be pinned/);
  refused(() => registry.pin({ kind: "account", subject: "agent", field: "plan", scope: A }, "Max"), /can't be pinned/);
  refused(() => registry.pin({ ...q, field: "qualification", scope: harness }, true), /can't be pinned/);
  refused(() => registry.pin({ ...q, field: "compatibility", scope: harness }, true), /can't be pinned/);
  refused(() => registry.pin({ ...q, field: "availability" }, true), /can't be pinned/);
  refused(() => registry.pin({ ...q, field: "planEligibility", scope: { plan: "max" } }, true), /can't be pinned/);
  assert.equal(registry.verify({ ...q, dimension: "entitlement", scope: A }), "unknown");
});

test("reference fields read from the current snapshot; an unchanged or invalid view makes none", (t) => {
  const { db, registry } = fixture(t);
  const q = { kind: "model", subject: "m", field: "name" };
  assert.equal(registry.promote("nothing yet"), null);
  registry.observe({ ...q, value: "M", source: doc() });
  assert.equal(registry.resolve(q).status, "unknown", "not shown until promoted");
  const first = registry.promote("first");
  assert.equal(registry.promote("again"), first);
  assert.equal(registry.snapshots().length, 1);

  // A view that fails validation is refused and the current snapshot stays.
  db.prepare(
    "INSERT INTO registry_observation(kind,subject,field,scope,value,source_kind,source_id,fetched_at,confirmed_at) VALUES ('model','m','limit.context','{}','\"lots\"','documentation','docs',1,1)",
  ).run();
  refused(() => registry.promote("bad"), /does not take that value/);
  assert.deepEqual(
    registry.snapshots().map((s) => [s.id, s.current]),
    [[first, true]],
  );
  assert.equal(registry.resolve(q).value, "M");
});

test("rollback restores an earlier reference view and keeps later observations out of the next one", (t) => {
  const { registry } = fixture(t);
  const q = { kind: "model", subject: "m", field: "price.input" };
  registry.observe({ ...q, value: 3, source: doc() });
  const first = registry.promote("first") as number;
  registry.observe({ ...q, value: 30, source: doc() });
  const second = registry.promote("a bad import") as number;
  assert.equal(registry.resolve(q).value, 30);

  const restored = registry.rollback(first, "undo the import");
  assert.equal(registry.resolve(q).value, 3);
  assert.deepEqual(
    registry.snapshots().map((s) => [s.id, s.restoredFrom, s.current]),
    [
      [first, null, false],
      [second, null, false],
      [restored, first, true],
    ],
  );
  assert.equal(registry.promote("refresh"), restored, "the set-aside observation does not come back");
  assert.deepEqual(
    registry.history(q).map((o) => [o.value, o.included]),
    [
      [3, true],
      [30, false],
    ],
  );

  // The source reading the bad value again is a new observation, and counts.
  registry.observe({ ...q, value: 30, source: doc() });
  assert.equal(registry.history(q).length, 3);
  registry.promote("the provider really changed it");
  assert.equal(registry.resolve(q).value, 30);

  // Rolling forward to a snapshot made before the rollback restores what it was resolved from.
  const forward = registry.rollback(second, "it was right after all");
  assert.equal(registry.resolve(q).value, 30);
  assert.equal(registry.promote("refresh"), forward);
  refused(() => registry.rollback(999, "nothing"), /no registry snapshot/);
});

test("rollback can't resurrect revoked access, an expired benefit or an outdated account fact", (t) => {
  const { registry, clock } = fixture(t);
  const q = { kind: "model", subject: "m" };
  const promo = { kind: "benefit", subject: "promo", field: "availability" };
  registry.observe({ ...q, field: "name", value: "M", source: doc() });
  registry.observe({ ...promo, value: true, source: doc(), validUntil: T0 + 2 * HOUR });
  registry.observe({ ...q, field: "entitlement", scope: A, value: true, source: reader() });
  registry.observe({ kind: "account", subject: "agent", field: "plan", scope: A, value: "Max", source: reader() });
  registry.observe({ ...q, field: "entitlement", scope: B, value: true, source: reader("quota:b") });
  const entitled = registry.promote("entitled") as number;

  // Access is revoked and the plan changes; the reference view moves on too.
  clock.now = T0 + HOUR;
  registry.observe({ ...q, field: "entitlement", scope: A, value: false, source: reader() });
  registry.observe({ kind: "account", subject: "agent", field: "plan", scope: A, value: "Free", source: reader() });
  registry.observe({ ...q, field: "name", value: "M2", source: doc() });
  registry.promote("renamed");

  clock.now = T0 + 3 * HOUR;
  registry.rollback(entitled, "back to the earlier view");
  assert.equal(registry.resolve({ ...q, field: "name" }).value, "M", "the reference view is restored");
  assert.equal(registry.verify({ ...q, dimension: "entitlement", scope: A }), "denied", "the revocation stands");
  assert.equal(registry.resolve({ kind: "account", subject: "agent", field: "plan", scope: A }).value, "Free");
  assert.equal(registry.resolve(promo).expired, true, "the restored snapshot holds the promotion, which has ended");
  assert.equal(registry.verify({ kind: promo.kind, subject: promo.subject, dimension: "availability" }), "unknown");

  // Rollback never makes a fact younger: the other account's entitlement still goes stale on time.
  clock.now = T0 + DAY + 1;
  registry.rollback(registry.snapshots()[1].id, "forward again");
  assert.equal(registry.verify({ ...q, dimension: "entitlement", scope: B }), "stale");
});

test("a snapshot that doesn't match its record is neither read nor restored", (t) => {
  const { db, registry } = fixture(t);
  const q = { kind: "model", subject: "m", field: "name" };
  registry.observe({ ...q, value: "M", source: doc() });
  const first = registry.promote("first") as number;
  registry.observe({ ...q, value: "N", source: doc() });
  registry.promote("second");
  db.exec("DROP TRIGGER registry_snapshot_fixed");
  db.prepare("UPDATE registry_snapshot SET content = replace(content, '\"M\"', '\"X\"') WHERE id = ?").run(first);
  refused(() => registry.rollback(first, "restore"), /doesn't match its record/);
  assert.equal(registry.resolve(q).value, "N");
});

test("a turn reference keeps what the registry said, through refresh, rollback, expiry and a model switch", (t) => {
  const { registry, clock } = fixture(t);
  const model = (subject: string) => [
    { kind: "model", subject, field: "price.input" },
    { kind: "model", subject, field: "entitlement", scope: A },
  ];
  for (const [subject, price] of [
    ["m1", 3],
    ["m2", 5],
  ] as const) {
    registry.observe({ kind: "model", subject, field: "price.input", value: price, source: doc() });
    registry.observe({ kind: "model", subject, field: "entitlement", scope: A, value: true, source: reader() });
  }
  const first = registry.promote("first") as number;
  const turn1 = registry.reference(model("m1"));
  assert.equal(turn1.snapshot, first);

  // The user switches model inside the conversation: the next turn takes its own reference.
  clock.now += HOUR;
  const turn2 = registry.reference(model("m2"));
  assert.notEqual(turn2.id, turn1.id);

  // Then everything changes.
  registry.observe({ kind: "model", subject: "m1", field: "price.input", value: 4, source: doc() });
  registry.observe({ kind: "model", subject: "m1", field: "entitlement", scope: A, value: false, source: reader() });
  registry.promote("repriced");
  registry.rollback(first, "undo");
  clock.now += 30 * DAY;

  const kept1 = registry.readReference(turn1.id);
  assert.deepEqual(kept1, turn1);
  assert.deepEqual(
    kept1?.items.map((i) => [i.subject, i.field, i.resolved.status, i.resolved.value]),
    [
      ["m1", "price.input", "resolved", 3],
      ["m1", "entitlement", "resolved", true],
    ],
  );
  assert.deepEqual(
    registry.readReference(turn2.id)?.items.map((i) => [i.subject, i.resolved.value]),
    [
      ["m2", 5],
      ["m2", true],
    ],
  );
  assert.equal(registry.readReference("none"), null);
  // A reference never crosses accounts either.
  refused(() => registry.reference([{ kind: "model", subject: "m1", field: "entitlement" }]), /needs the scope key "account"/);
});

const reading = (over: Partial<QuotaReading> = {}): QuotaReading => ({
  agent: "claude",
  account: { label: "person@example.com", plan: "Max" },
  windows: [],
  observedAt: T0,
  source: "test",
  ...over,
});

test("a quota reading feeds the account's plan and signal, scoped to that account", (t) => {
  const { db, registry } = fixture(t);
  assert.equal(observeReading(registry, reading({ accountSignal: "extraOff" })), 2);
  const scope = { account: accountOf(reading()) };
  assert.equal(registry.resolve({ kind: "account", subject: "claude", field: "plan", scope }).value, "Max");
  assert.equal(registry.resolve({ kind: "account", subject: "claude", field: "signal", scope }).value, "extraOff");
  // The label is not stored: a digest keeps two sign-ins apart.
  assert.doesNotMatch(JSON.stringify(db.prepare("SELECT * FROM registry_observation").all()), /example\.com/);
  const other = accountOf(reading({ account: { label: "other@example.com" } }));
  assert.notEqual(other, scope.account);
  assert.equal(registry.resolve({ kind: "account", subject: "claude", field: "plan", scope: { account: other } }).status, "unknown");
  assert.equal(accountOf(reading({ account: { id: "sign-in:a", label: "x" } })), "claude|sign-in:a");
  assert.equal(accountOf(reading({ account: undefined })), "claude|");
});

test("a failed or undated reading records nothing: a failure is never a no", (t) => {
  const { registry, clock } = fixture(t);
  observeReading(registry, reading());
  const q = { kind: "account", subject: "claude", field: "plan", scope: { account: accountOf(reading()) } };
  assert.equal(observeReading(registry, reading({ error: "offline", account: { label: "person@example.com", plan: "Free" } })), 0);
  assert.equal(observeReading(registry, reading({ observedAt: null })), 0);
  assert.equal(registry.resolve(q).value, "Max");
  clock.now = T0 + DAY + 1;
  assert.equal(registry.resolve(q).status, "stale");
});

test("seeding the agents is repeatable and makes one snapshot", (t) => {
  const { registry } = fixture(t);
  const agents = [
    { id: "claude", name: "Claude Code" },
    { id: "codex", name: "Codex" },
  ];
  seedAgents(registry, agents);
  seedAgents(registry, agents);
  assert.equal(registry.snapshots().length, 1);
  const name = registry.resolve({ kind: "harness", subject: "claude", field: "name" });
  assert.deepEqual([name.value, name.basis], ["Claude Code", "supplement"]);
  assert.deepEqual(
    registry.list({ kind: "harness" }).map((e) => e.subject),
    ["claude", "codex"],
  );
});

test("the quota store reports each reading and behaves as before when nobody listens", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "agent-connector-registry-quotas-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const results: Array<QuotaReading | null | Error> = [reading(), new Error("offline"), null];
  const quotas = new Quotas(
    [
      {
        agent: "claude",
        everyMs: 0,
        async read() {
          const next = results.shift() as QuotaReading | null | Error;
          if (next instanceof Error) throw next;
          return next;
        },
      },
    ],
    dir,
  );
  const seen: QuotaReading[] = [];
  let changes = 0;
  quotas.on("reading", (r) => seen.push(r));
  quotas.on("change", () => changes++);
  await quotas.refresh();
  assert.deepEqual(
    quotas.list().map((r) => r.account?.plan),
    ["Max"],
  );
  await quotas.refresh();
  assert.equal(quotas.list()[0].error, "offline");
  await quotas.refresh();
  assert.deepEqual(
    seen.map((r) => r.error),
    [undefined, "offline"],
  );
  assert.equal(changes, 3);
  assert.deepEqual(quotas.list(), []);
});

// --- phase 2: what the Capabilities page shows ---

test("the page's view reads each account with its own scope and never shows one sign-in's facts under another", (t) => {
  const { registry, clock } = fixture(t);
  seedAgents(registry, [{ id: "claude", name: "Claude Code" }]);
  observeReading(registry, reading({ accountSignal: "extraOff", source: "Claude Code engine" }));
  observeReading(registry, reading({ agent: "codex", account: { label: "person@example.com", plan: "Plus" } }));

  const view = registryView(registry, [reading(), reading({ agent: "codex" })]);
  assert.deepEqual(view.harnesses, [{ id: "claude", name: "Claude Code" }]);
  assert.equal(view.snapshot?.id, 1);
  assert.deepEqual(
    view.accounts.map((a) => [a.agent, a.label, a.facts.map((f) => [f.field, f.status, f.value])]),
    [
      [
        "claude",
        "person@example.com",
        [
          ["plan", "resolved", "Max"],
          ["signal", "resolved", "extraOff"],
        ],
      ],
      [
        "codex",
        "person@example.com",
        [
          ["plan", "resolved", "Plus"],
          ["signal", "unknown", undefined],
        ],
      ],
    ],
  );
  assert.deepEqual([view.accounts[0].facts[0].at, view.accounts[0].facts[0].source], [T0, "Claude Code engine"]);

  // The agent is now signed in as someone else: nothing recorded for the first sign-in is shown.
  const other = registryView(registry, [reading({ account: { label: "other@example.com" } })]);
  assert.deepEqual(
    other.accounts[0].facts.map((f) => f.status),
    ["unknown", "unknown"],
  );

  // A failed read is shown as that, with the earlier facts; a day on, they need a new read and say what was last read.
  clock.now = T0 + DAY + 1;
  const old = registryView(registry, [reading({ error: "offline" })]);
  assert.equal(old.accounts[0].readError, "offline");
  assert.deepEqual(
    old.accounts[0].facts.map((f) => [f.status, f.value, f.lastValue, f.at]),
    [
      ["stale", undefined, "Max", T0],
      ["stale", undefined, "extraOff", T0],
    ],
  );
  assert.deepEqual(registryView(registry, []).accounts, []);
});

test("the page says each fact in plain words, and why one doesn't count", () => {
  const now = T0 + 5 * 60_000;
  assert.deepEqual(factLine({ field: "plan", status: "resolved", value: "Max", at: T0, source: "Claude Code engine" }, now), {
    tone: "success",
    value: "Max. Read 5 minutes ago from Claude Code engine.",
  });
  assert.equal(factLine({ field: "signal", status: "resolved", value: "extraOff", at: T0 }, now).value, "Extra usage disabled. Read 5 minutes ago.");
  assert.deepEqual(factLine({ field: "plan", status: "stale", lastValue: "Max", at: T0 }, T0 + 3 * DAY), {
    tone: "warning",
    value: "Needs a new read. Was Max, read 3 days ago.",
  });
  assert.equal(factLine({ field: "plan", status: "disputed", at: T0 }, now).tone, "warning");
  assert.deepEqual(factLine({ field: "plan", status: "unknown" }, now), { tone: "off", value: "Not reported by this agent." });
  assert.deepEqual(
    [readAgo(T0, T0), readAgo(T0, T0 + 60_000), readAgo(T0, T0 + 2 * HOUR), readAgo(T0 + 1000, T0)],
    ["just now", "1 minute ago", "2 hours ago", "just now"],
  );
});
