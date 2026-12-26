// #202 thought experiment only. All amounts are abstract integer test units.
// No provider, gateway, SDK, billing policy or account is configured here.
import { test } from "node:test";
import assert from "node:assert/strict";
import { setImmediate as flush } from "node:timers/promises";
import { readMeter, watch } from "../../src/billing-meter.ts";

// A single shared pool per synthetic funding scope. Compare a threshold check
// with a candidate rule that counts outstanding exposure before dispatch.
function model(limit, guard = true) {
  const tasks = new Map(),
    receipts = new Map();
  let charged = 0,
    held = 0,
    paused = false;
  function task(id) {
    if (!tasks.has(id)) tasks.set(id, { attempts: new Map(), stopped: false });
    return tasks.get(id);
  }
  function admit(id, request, ceiling) {
    const t = task(id);
    if (!Number.isSafeInteger(ceiling) || ceiling <= 0 || paused || t.stopped || charged >= limit || t.attempts.has(request)) return false;
    if (guard && ceiling > limit - charged - held) return false;
    // No await between deciding and recording exposure.
    t.attempts.set(request, { ceiling });
    held += ceiling;
    return true;
  }
  function missing(id) {
    task(id).stopped = true;
    paused = true;
  }
  function settle(id, request, receipt, actual) {
    const entry = tasks.get(id)?.attempts.get(request);
    if (!entry || !receipt || !Number.isSafeInteger(actual) || actual < 0) return false;
    const key = JSON.stringify([id, request, actual]);
    if (receipts.has(receipt) || entry.final) {
      const same = entry.final === receipt && receipts.get(receipt) === key;
      if (!same) paused = true;
      return same;
    }
    entry.final = receipt;
    receipts.set(receipt, key);
    held -= entry.ceiling;
    charged += actual;
    if (actual > entry.ceiling) paused = true;
    return true;
  }
  return {
    admit,
    settle,
    missing,
    cancel(id) {
      task(id).stopped = true;
    },
    snapshot: () => ({ charged, held, paused }),
  };
}

async function burst(guard) {
  const m = model(100, guard);
  m.admit("parent", "initial", 90);
  m.settle("parent", "initial", "start", 90);
  const barrier = Promise.withResolvers();
  const calls = ["parent", "worker", "helper"].map(async (id) => {
    await barrier.promise;
    if (!m.admit(id, "attempt", 10)) return false;
    await flush(); // All submissions precede the first receipt.
    assert.ok(m.settle(id, "attempt", "receipt-" + id, 10));
    return true;
  });
  barrier.resolve();
  const admitted = (await Promise.all(calls)).filter(Boolean).length;
  return { admitted, ...m.snapshot() };
}

test("a threshold alone permits multiple requests to overshoot before any usage arrives", async () => {
  assert.deepEqual(await burst(false), { admitted: 3, charged: 120, held: 0, paused: false });
  assert.deepEqual(await burst(true), { admitted: 1, charged: 100, held: 0, paused: false });
});

test("parallel bounded admissions share capacity and out-of-order settlement frees only the unused part", () => {
  const m = model(100);
  assert.ok(m.admit("primary", "r", 70));
  assert.ok(m.admit("subagent", "r", 30));
  assert.equal(m.admit("helper", "r", 1), false);
  assert.ok(m.settle("subagent", "r", "b", 20));
  assert.deepEqual(m.snapshot(), { charged: 20, held: 70, paused: false });
  assert.ok(m.admit("helper", "r", 10));
  assert.ok(m.settle("primary", "r", "a", 50));
  assert.ok(m.settle("helper", "r", "c", 10));
  assert.deepEqual(m.snapshot(), { charged: 80, held: 0, paused: false });
});

test("retries need fresh capacity and distinct attempt identities, duplicate receipts are idempotent", () => {
  const m = model(100);
  assert.ok(m.admit("turn", "first", 80));
  assert.equal(m.admit("turn", "first", 1), false);
  assert.equal(m.admit("turn", "retry", 80), false);
  assert.ok(m.settle("turn", "first", "a", 0)); // explicit definitive zero
  assert.ok(m.admit("turn", "retry", 80));
  assert.ok(m.settle("turn", "retry", "b", 35));
  assert.ok(m.settle("turn", "retry", "b", 35));
  assert.equal(m.settle("turn", "retry", "b", 36), false);
  assert.deepEqual(m.snapshot(), { charged: 35, held: 0, paused: true });
});

test("a timeout without usage is not zero and blocks a blind retry, even under another ID", () => {
  const m = model(100);
  m.admit("turn", "a", 40);
  m.missing("turn");
  assert.equal(m.admit("turn", "b", 40), false);
  assert.equal(m.admit("other", "a", 1), false);
  assert.equal(m.settle("other", "a", "wrong", 0), false);
  assert.equal(m.settle("turn", "a", "missing", undefined), false);
  assert.deepEqual(m.snapshot(), { charged: 0, held: 40, paused: true });
  assert.ok(m.settle("turn", "a", "late", 24));
  assert.deepEqual(m.snapshot(), { charged: 24, held: 0, paused: true });
});

test("cancellation is targeted and leaves already forwarded requests outstanding", () => {
  const m = model(100);
  m.admit("a", "one", 60);
  m.cancel("a");
  m.cancel("a");
  assert.equal(m.admit("a", "two", 1), false);
  assert.ok(m.admit("b", "one", 40));
  assert.deepEqual(m.snapshot(), { charged: 0, held: 100, paused: false });
  assert.ok(m.settle("a", "one", "late", 60));
  assert.equal(m.settle("b", "one", "late", 40), false);
  assert.deepEqual(m.snapshot(), { charged: 60, held: 40, paused: true });
});

test("unpriced operations are refused and an underestimated charge remains fully visible", () => {
  const m = model(100);
  for (const ceiling of [undefined, 0, -1, NaN, 0.4, Infinity]) assert.equal(m.admit("x", "x", ceiling), false);
  assert.ok(m.admit("x", "x", 100));
  assert.ok(m.settle("x", "x", "final", 112));
  assert.deepEqual(m.snapshot(), { charged: 112, held: 0, paused: true });
  assert.equal(m.admit("x", "retry", 1), false);
});

// Read-only comparison with the existing meter protocol. Simulated definitive
// amounts below are deliberately distinct from provider token estimates.
const sample = (patch = {}) => ({ id: "turn", source: "api", currency: "USD", kind: "estimate", cents: 17, at: Date.now(), ...patch });
test("meter rejects stale estimates, wrong attribution and missing usage", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const fresh = sample({ at: Date.now() - 9999 });
  assert.deepEqual(await readMeter({ read: async () => fresh }, "turn", "api"), fresh);
  for (const patch of [{ at: Date.now() - 10000 }, { id: "other" }, { source: "credits" }, { currency: "other" }, { cents: undefined }, { cents: -1 }]) {
    assert.equal(await readMeter({ read: async () => sample(patch) }, "turn", "api"), undefined);
  }
  const delayed = sample({ kind: "actual", at: Date.now() - 60000 });
  assert.deepEqual(await readMeter({ read: async () => delayed }, "turn", "api"), delayed);
});

for (const failed of [false, true])
  test("meter keeps observing after " + (failed ? "failed" : "acknowledged") + " cancellation until delayed settlement", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.now() });
    const events = [],
      cancelled = [];
    let final = false,
      reads = 0,
      settled;
    const meter = {
      sources: ["api"],
      async read() {
        reads++;
        if (!final) throw Error("missing usage");
        return sample({ kind: "actual", cents: 112 });
      },
      async cancel(id) {
        cancelled.push(id);
        if (failed) throw Error("unconfirmed");
      },
    };
    const stop = watch(
      meter,
      "turn",
      "api",
      (r) => {
        if (r?.kind === "actual") {
          settled = r.cents;
          return "done";
        }
        return "stop";
      },
      (event) => events.push(event),
      false,
    );
    const tick = async (ms) => {
      t.mock.timers.tick(ms);
      await flush();
    };
    await tick(1000);
    stop();
    stop();
    await tick(5000);
    assert.deepEqual(cancelled, ["turn"]);
    assert.deepEqual(events, [failed ? "unconfirmed" : "requested"]);
    assert.equal(settled, undefined);
    final = true;
    await tick(5000);
    assert.equal(settled, 112);
    await tick(10000);
    assert.equal(reads, 3);
  });
