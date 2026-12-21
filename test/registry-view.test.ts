import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { openDb } from "../src/db.ts";
import type { QuotaReading } from "../src/quotas.ts";
import { observeReading, readingScope } from "../src/registry/feed.ts";
import { DIMENSIONS } from "../src/registry/fields.ts";
import { Registry } from "../src/registry/registry.ts";
import { registryView } from "../src/registry/view.ts";
import { checkLine, factLine, nextRecheck } from "../web/src/registry-view.ts";

const DAY = 86_400_000;
const start = 100 * DAY;
const reading: QuotaReading = { agent: "fixture", account: { id: "owner", plan: "Basic" }, observedAt: start, windows: [], source: "preview reader" };
const harness = { kind: "harness", subject: reading.agent };
const doc = { kind: "documentation", id: "plan details" } as const;
function setup(t: TestContext) {
  const db = openDb(":memory:");
  t.after(() => db.close());
  const clock = { now: start };
  const registry = new Registry(db, { now: () => clock.now });
  return { registry, clock };
}

test("verification needs exact scope and stays independent of the plan, other accounts and other versions", (t) => {
  const { registry } = setup(t);
  observeReading(registry, reading);
  const view = (r = reading) => registryView(registry, [r]).accounts[0].checks;
  assert.deepEqual(
    view(),
    DIMENSIONS.map((dimension) => ({ dimension, state: "unknown" })),
  );
  registry.observe({ ...harness, field: "availability", value: true, source: doc });
  registry.observe({ ...harness, field: "planEligibility", scope: { plan: "Basic" }, value: false, source: doc });
  registry.observe({ ...harness, field: "entitlement", scope: readingScope(reading), value: true, source: { kind: "reader", id: "preview access" } });
  for (const field of ["compatibility", "qualification"]) {
    registry.observe({
      ...harness,
      field,
      scope: { harness: reading.agent, harnessVersion: "unverified" },
      value: true,
      source: { kind: "qualification", id: "old test" },
    });
  }
  registry.promote("preview docs");
  assert.deepEqual(
    view().map((c) => c.state),
    ["confirmed", "denied", "confirmed", "unknown", "unknown"],
  );
  const other = { ...reading, account: { id: "other", plan: "New" } };
  observeReading(registry, other);
  assert.deepEqual(
    view(other).map((c) => c.state),
    ["confirmed", "unknown", "unknown", "unknown", "unknown"],
  );
  assert.doesNotMatch(JSON.stringify(view(other)), /preview access|old test/);
  registry.observe({ ...harness, field: "entitlement", scope: readingScope(reading), value: false, source: { kind: "reader", id: "conflicting access" } });
  assert.match(checkLine(view()[2], start).value, /Sources disagree/);
});

test("the Capabilities page never carries an anonymous plan into a subsequent API login, even at the same timestamp", (t) => {
  const { registry } = setup(t);
  const session = { ...reading, account: { plan: "Basic" } };
  const api: QuotaReading = { ...reading, account: undefined, accountSignal: "api", source: "login" };
  observeReading(registry, session);
  observeReading(registry, api);
  assert.deepEqual(
    registryView(registry, [api]).accounts[0].facts.map((f) => [f.status, f.value]),
    [
      ["unknown", undefined],
      ["resolved", "api"],
    ],
  );
});

test("entitlement state and its deadline come from one resolution even when a read crosses expiry", (t) => {
  const db = openDb(":memory:");
  t.after(() => db.close());
  let clock = 99;
  const registry = new Registry(db, { now: () => ++clock });
  registry.observe({ ...harness, field: "entitlement", scope: readingScope(reading), value: true, source: { kind: "reader", id: "short" }, validUntil: 104 });
  const check = registryView(registry, [reading]).accounts[0].checks[2];
  assert.equal(check.state, "confirmed");
  assert.equal(check.recheckAt, 104);
  assert.equal(checkLine(check, 104).tone, "warning");
  assert.equal(registryView(registry, [reading]).accounts[0].checks[2].state, "unknown");
});

test("agreeing reference observations age from their latest confirmation but still respect each expiry", (t) => {
  const { registry, clock } = setup(t);
  const q = { ...harness, field: "availability", value: true };
  registry.observe({ ...q, source: doc, fetchedAt: start - 31 * DAY, validUntil: start + 7 });
  registry.observe({ ...q, source: { ...doc, id: "current" } });
  registry.promote("older and newer sources");
  const current = () => registryView(registry, [reading]).accounts[0].checks[0];
  const check = current();
  assert.equal(check.state, "confirmed");
  assert.equal(checkLine(check, start).tone, "success");
  assert.equal(check.recheckAt, start + 7);
  clock.now += 7;
  assert.equal(current().recheckAt, start + 30 * DAY + 1);
  clock.now = start + 30 * DAY + 1;
  assert.equal(current().state, "stale");
});

test("display evidence expires on time without a new response, with source retained on stale facts", (t) => {
  const { registry, clock } = setup(t);
  observeReading(registry, reading);
  registry.observe({ ...harness, field: "planEligibility", scope: { plan: "Basic" }, value: true, source: doc });
  registry.promote("preview docs");
  registry.observe({
    ...harness,
    field: "entitlement",
    scope: readingScope(reading),
    value: true,
    source: { kind: "reader", id: "preview access" },
    validUntil: start + 7,
  });
  const view = registryView(registry, [reading]);
  const { facts, checks } = view.accounts[0];
  assert.equal(nextRecheck(view, start), start + 7);
  assert.equal(checkLine(checks[2], start + 6).tone, "success");
  assert.equal(checkLine(checks[2], start + 7).tone, "warning");
  assert.equal(nextRecheck(view, start + 7), start + DAY + 1);
  clock.now = start + DAY + 1;
  assert.equal(checkLine(checks[1], clock.now).tone, "warning");
  assert.equal(factLine(facts[0], clock.now - 1).tone, "success");
  const line = factLine(facts[0], clock.now);
  assert.equal(line.tone, "warning");
  assert.match(line.value, /Was Basic, read 24 hours ago from preview reader/);
  const stale = registryView(registry, [reading]).accounts[0];
  assert.equal(stale.checks[1].state, "unknown");
  assert.deepEqual(factLine(stale.facts[0], clock.now), line);
});
