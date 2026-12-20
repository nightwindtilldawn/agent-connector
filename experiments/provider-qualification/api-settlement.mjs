// Exercise #202's open metering questions against the existing contract.
// No gateway or provider. A synthetic operation can have several requests.
import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";
import { Billing } from "../../src/billing.ts";
import { openDb } from "../../src/db.ts";

for (const gap of ["idle", "threshold", "foreign receipt"]) {
  test("API operation retains its reservation after " + gap, async (t) => {
    t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.UTC(2026, 0, 1) });
    const db = openDb(":memory:");
    t.after(() => db.close());
    const policy = new Billing(db);
    const cancelled = [],
      dispatched = [];
    let sample = { kind: "estimate", cents: 0 };
    const adapter = {
      id: "fixture-api",
      billing: {
        verify: () => ({ source: "api", currency: "USD" }),
        meter: {
          sources: ["api"],
          async read(id) {
            return { id, source: "api", currency: "USD", at: Date.now(), ...sample };
          },
          async cancel(id) {
            cancelled.push(id);
          },
        },
      },
      replies: {
        send(_session, _text, id) {
          dispatched.push(id);
          return { id: "fixture" };
        },
      },
    };
    const view = () => policy.view([adapter]);
    const state = () => view().providers[0];
    const route = policy.guard(adapter);
    const send = () => route.replies.send("session", "synthetic");
    const tick = async (ms) => {
      t.mock.timers.tick(ms);
      await setImmediate();
    };
    const rule = { mode: "monitored", monthlyCents: 100, taskCents: 50, stopPercent: 80, sources: ["api"] };
    assert.ok("error" in (await send()));
    assert.equal(policy.change({ kind: "user" }, { provider: adapter.id, revision: view().revision, rule, acceptOvershoot: true }, [adapter]), undefined);
    assert.ok("id" in (await send()));
    const [id] = dispatched;
    assert.ok(id && dispatched.length === 1);
    const at = Date.now();
    sample = { kind: "estimate", cents: 8, at };
    await tick(1000);
    assert.deepEqual(cancelled, []);
    if (gap === "threshold") sample = { kind: "estimate", cents: 40 };
    if (gap === "foreign receipt") sample = { kind: "actual", cents: 8, id: "other" };
    // Silence after the last observed request is not a fresh zero-spend sample.
    await tick(gap === "idle" ? 9000 : 1000);
    assert.deepEqual(cancelled, [id]);
    assert.equal(state().reserved, 50);
    assert.equal(state().blocked, true);
    sample = { kind: "estimate", cents: 0 };
    assert.ok("error" in (await send()));
    assert.deepEqual(dispatched, [id]);
    sample = { kind: "estimate", cents: 43 };
    await tick(5000);
    assert.equal(state().charged, 0);
    assert.equal(state().reserved, 50);
    sample = { kind: "actual", cents: 44, at: Date.now() };
    await tick(5000);
    assert.equal(state().charged, 44);
    assert.equal(state().reserved, 0);
    assert.equal(state().blocked, false);
    assert.deepEqual(cancelled, [id]);
  });
}
