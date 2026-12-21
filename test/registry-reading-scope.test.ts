import assert from "node:assert/strict";
import { test } from "node:test";
import { openDb } from "../src/db.ts";
import type { QuotaReading } from "../src/quotas.ts";
import { accountOf, observeReading, readingScope } from "../src/registry/feed.ts";
import { Registry } from "../src/registry/registry.ts";

test("an unidentified reading cannot reuse a prior plan or signal across a sign-in switch", (t) => {
  const db = openDb(":memory:");
  t.after(() => db.close());
  const registry = new Registry(db, { now: () => 101 });
  const session: QuotaReading = { agent: "demo", account: { plan: "sample" }, observedAt: 100, source: "reader", windows: [] };
  // Even if the reader clock and source are unchanged, these may be different users.
  const api: QuotaReading = { ...session, account: undefined, accountSignal: "api" };
  assert.equal(observeReading(registry, session), 1);
  assert.equal(observeReading(registry, api), 1);
  assert.equal(accountOf(api), accountOf(session));
  assert.notDeepEqual(readingScope(api), readingScope(session));
  const read = (reading: QuotaReading, field: string) => registry.resolve({ kind: "account", subject: reading.agent, field, scope: readingScope(reading) });
  assert.equal(read(api, "signal").value, "api");
  assert.equal(read(api, "plan").status, "unknown");
  assert.equal(read(session, "signal").status, "unknown");
  assert.equal(read(session, "plan").value, "sample");
  assert.equal(read({ ...session, observedAt: 101 }, "plan").status, "unknown");
  assert.equal(read({ ...session, error: "offline" }, "plan").status, "unknown");
  assert.equal(read({ ...session, observedAt: null }, "plan").status, "unknown");
  assert.equal(read({ ...api, account: { id: "another" } }, "signal").status, "unknown");
  const restored = JSON.parse(JSON.stringify(api)) as QuotaReading;
  assert.deepEqual(readingScope(restored), readingScope(api));
  assert.equal(observeReading(registry, restored), 1);
  assert.equal(registry.history({ kind: "account", subject: api.agent, field: "signal", scope: readingScope(api) }).length, 1);
});

test("a named account keeps its own scope through partial updates", () => {
  const reading: QuotaReading = { agent: "demo", account: { id: "known", plan: "sample" }, observedAt: 100, source: "reader", windows: [] };
  assert.deepEqual(readingScope(reading), { account: "demo|known" });
  assert.deepEqual(readingScope({ ...reading, account: { id: "known" }, observedAt: 101 }), readingScope(reading));
  assert.notDeepEqual(readingScope({ ...reading, account: { id: "other" } }), readingScope(reading));
});
