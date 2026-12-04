// The top bar's rings (web/src/ring.ts): which readings get one and in what order, what fills each ring,
// and the summary its tooltip gives. Drawing and layout are checked in the app, not here.
import { test } from "node:test";
import assert from "node:assert/strict";
import type { QuotaReading, QuotaWindow } from "../web/src/api.ts";
import { arcOf, RING, RING_RADIUS, ringOf, ringReadings, ringSummary, worstLevel } from "../web/src/ring.ts";

const win = (id: string, usedPercent: number, extra: Partial<QuotaWindow> = {}): QuotaWindow => ({
  id,
  name: `${id} limit`,
  short: id,
  usedPercent,
  resetAt: null,
  windowSeconds: null,
  ...extra,
});
const reading = (agent: string, extra: Partial<QuotaReading> = {}): QuotaReading => ({
  agent,
  windows: [],
  observedAt: Date.now() - 3 * 60_000,
  source: "test",
  ...extra,
});
const usd = (amount: number, reference: number) => [
  { id: "x", key: "k", label: "Credits", amount, currency: "USD", reference: { amount: reference, setAt: 0, how: "highest" as const } },
];

test("rings: only readings with something to show, in a fixed order whatever order they arrive in", () => {
  const quotas = [
    reading("zeta", { windows: [win("day", 5)] }),
    reading("deepseek", { balances: usd(5, 10) }),
    reading("empty"),
    reading("alpha", { windows: [win("day", 5)] }),
    reading("claude", { windows: [win("week", 5)] }),
  ];
  const order = ringReadings(quotas).map((q) => q.agent);
  assert.deepEqual(order, ["claude", "deepseek", "alpha", "zeta"]);
  assert.deepEqual(
    ringReadings([...quotas].reverse()).map((q) => q.agent),
    order,
  );
});

test("a limit ring: the fullest window, not a product's share, with the strip's levels", () => {
  const q = reading("codex", { windows: [win("5h", 12), win("week", 71), win("product:x", 99)] });
  const s = ringOf(q);
  assert.equal(s.kind, "limit");
  assert.equal(s.kind === "limit" && s.window.id, "week");
  assert.equal(s.kind === "limit" && s.level, "mid");
  const low = ringOf(reading("a", { windows: [win("d", 40)] }));
  assert.equal(low.kind === "limit" && low.level, "low");
  const high = ringOf(reading("a", { windows: [win("d", 90)] }));
  assert.equal(high.kind === "limit" && high.level, "high");
  const over = ringOf(reading("a", { windows: [win("d", 130)] }));
  assert.equal(over.kind === "limit" && over.percent, 100);
});

test("a balance ring fills with what's left of its reference; a full balance is a full ring", () => {
  const full = ringOf(reading("deepseek", { balances: usd(20, 20) }));
  assert.equal(full.kind === "balance" && full.percent, 100);
  assert.equal(arcOf(full), 2 * Math.PI * RING_RADIUS);
  const part = ringOf(reading("deepseek", { balances: usd(5, 20) }));
  assert.equal(part.kind === "balance" && part.percent, 25);
  // No reference to measure against: nothing filled, and the summary says why.
  const none = ringOf(reading("deepseek", { balances: usd(4, 0) }));
  assert.equal(none.kind === "balance" && none.percent, null);
  assert.equal(arcOf(none), 0);
});

test("a ring at 0% draws no arc (not a dot); every ring has the same geometry", () => {
  assert.equal(arcOf(ringOf(reading("a", { windows: [win("d", 0)] }))), 0);
  assert.equal(arcOf({ kind: "none" }), 0);
  assert.equal(RING_RADIUS, (RING.size - RING.stroke) / 2);
  assert.ok(RING.mark < RING.size - 2 * RING.stroke, "the mark fits inside the ring");
});

test("the tooltip: the metric with used or left, its reset, and how fresh it is; nothing else", () => {
  const limit = ringSummary(
    reading("claude", { windows: [win("week", 41.4, { name: "Weekly · All models", resetAt: Date.now() + 2.5 * 3600_000 + 20_000 })] }),
  );
  assert.deepEqual(limit.lines, ["Weekly · All models: 41% used", "Resets in 2h 30m", "Updated 3m ago"]);

  // A prepaid balance says what's left; its reference and other currencies stay in the details.
  const money = ringSummary(reading("deepseek", { balances: usd(5, 20) }));
  assert.deepEqual(money.lines, ["USD balance: $5.00 left", "Updated 3m ago"]);
  assert.ok(!money.lines.join(" ").includes("reference"));

  const missing = ringSummary(reading("deepseek", { balances: usd(5, 20), toolbarCurrency: "EUR" }));
  assert.equal(missing.lines[0], "EUR balance: not reported");
});

test("the tooltip says when numbers are old or unavailable", () => {
  assert.deepEqual(ringSummary(reading("grok", { windows: [win("d", 10)], error: "timed out" })).lines.at(-1), "Updated 3m ago · couldn't refresh");
  assert.deepEqual(ringSummary(reading("grok", { windows: [win("d", 10)], observedAt: null })).lines.at(-1), "Not checked yet");
  assert.deepEqual(
    ringSummary(reading("grok", { pools: [], balances: [], windows: [], error: "down", observedAt: null })).lines.at(-1),
    "Unavailable: couldn't check",
  );
  assert.deepEqual(ringSummary(reading("x", { windows: [win("product:a", 10)] })).lines, ["No usage data yet", "Updated 3m ago"]);
});

test("the details' legend says in plain words what the ring shows", () => {
  assert.equal(ringSummary(reading("codex", { windows: [win("week", 93)] })).legend, "The ring shows the most-used limit.");
  assert.match(ringSummary(reading("deepseek", { balances: usd(5, 20) })).legend, /USD balance left, compared with its reference amount/);
  assert.match(ringSummary(reading("deepseek", { balances: usd(4, 0) })).legend, /no reference amount yet, so the ring is empty/);
});

test('"+N" takes the most severe level of the rings hidden under it', () => {
  assert.equal(worstLevel([reading("a", { windows: [win("d", 10)] }), reading("b", { balances: usd(1, 2) })]), "low");
  assert.equal(worstLevel([reading("a", { windows: [win("d", 75)] }), reading("b", { windows: [win("d", 10)] })]), "mid");
  assert.equal(worstLevel([reading("a", { windows: [win("d", 75)] }), reading("b", { windows: [win("d", 95)] })]), "high");
  // A balance never raises it: money has no threshold.
  assert.equal(worstLevel([reading("b", { balances: usd(0, 20) })]), "low");
});
