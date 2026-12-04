// The top bar's indicators (web/src/ring.ts): every ring and percentage shows what's REMAINING of the most
// limiting metric, "—" when nothing is measured; the order; the tooltip and the details' legend. Drawing and
// layout are checked in the app, not here.
import { test } from "node:test";
import assert from "node:assert/strict";
import type { QuotaReading, QuotaWindow } from "../web/src/api.ts";
import { arcOf, percentText, RING, RING_RADIUS, ringOf, ringPercent, ringReadings, ringSummary, worstLevel } from "../web/src/ring.ts";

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
const FULL = 2 * Math.PI * RING_RADIUS;

test("every reading gets an indicator, in a fixed order whatever order they arrive in", () => {
  const quotas = [
    reading("zeta", { windows: [win("day", 5)] }),
    reading("deepseek", { balances: usd(5, 10) }),
    reading("local", { notice: "No plan limits for this login (API key)." }),
    reading("alpha", { windows: [win("day", 5)] }),
    reading("claude", { windows: [win("week", 5)] }),
  ];
  const order = ringReadings(quotas).map((q) => q.agent);
  assert.deepEqual(order, ["claude", "deepseek", "alpha", "local", "zeta"]);
  assert.deepEqual(
    ringReadings([...quotas].reverse()).map((q) => q.agent),
    order,
  );
});

test("a plan limit shows what's remaining; with several, the lowest remaining", () => {
  const s = ringOf(reading("codex", { windows: [win("5h", 12), win("week", 71), win("product:x", 99)] }));
  assert.equal(s.kind, "limit");
  assert.equal(s.kind === "limit" && s.window.id, "week");
  assert.equal(s.kind === "limit" && s.remaining, 29);
  assert.equal(s.kind === "limit" && s.of, 2); // a product's share isn't a limit
  assert.equal(ringPercent(s), "29%");
  assert.equal(arcOf(s), 0.29 * FULL);
});

test("severity follows the strip's levels, now as remaining: warning at 30% or less, danger at 10% or less", () => {
  const level = (used: number) => {
    const s = ringOf(reading("a", { windows: [win("d", used)] }));
    return s.kind === "limit" ? s.level : null;
  };
  assert.equal(level(69), "low"); // 31% remaining
  assert.equal(level(70), "mid"); // 30% remaining
  assert.equal(level(90), "high"); // 10% remaining
});

test("a balance shows its remaining share of its reference; a full one is full, an exhausted one 0%", () => {
  const full = ringOf(reading("deepseek", { balances: usd(20, 20) }));
  assert.equal(ringPercent(full), "100%");
  assert.equal(arcOf(full), FULL);
  assert.equal(ringPercent(ringOf(reading("deepseek", { balances: usd(5, 20) }))), "25%");
  const empty = ringOf(reading("deepseek", { balances: usd(0, 20) }));
  assert.equal(empty.kind, "balance");
  assert.equal(ringPercent(empty), "0%");
  assert.equal(arcOf(empty), 0);
});

test("limits and a balance together: the most limiting wins, a limit on a tie", () => {
  const balanceLower = ringOf(reading("grok", { windows: [win("d", 40)], balances: usd(5, 20) }));
  assert.equal(balanceLower.kind, "balance");
  assert.equal(balanceLower.kind === "balance" && balanceLower.of, 2);
  assert.equal(ringPercent(balanceLower), "25%");
  const limitLower = ringOf(reading("grok", { windows: [win("d", 90)], balances: usd(5, 20) }));
  assert.equal(limitLower.kind, "limit");
  assert.equal(ringPercent(limitLower), "10%");
  assert.equal(ringOf(reading("grok", { windows: [win("d", 75)], balances: usd(5, 20) })).kind, "limit");
});

test("nothing measured is a dashed ring and —, never a made-up 0% or 100%", () => {
  const cases: Array<[Partial<QuotaReading>, string]> = [
    [{ balances: usd(4, 0) }, "no-reference"],
    [{ balances: usd(4, 10), toolbarCurrency: "EUR" }, "missing"],
    [{ error: "timed out", observedAt: null }, "unavailable"],
    [{ notice: "No plan limits for this login (API key)." }, "none"],
    [{}, "none"],
    [{ windows: [win("product:a", 10)] }, "none"],
  ];
  for (const [extra, why] of cases) {
    const s = ringOf(reading("a", extra));
    assert.deepEqual([s.kind, s.kind === "unmeasured" && s.why], ["unmeasured", why], JSON.stringify(extra));
    assert.equal(ringPercent(s), "—");
    assert.equal(arcOf(s), 0);
  }
});

test("percentages never claim exhausted or untouched when they aren't", () => {
  assert.equal(percentText(null), "—");
  assert.equal(percentText(0), "0%");
  assert.equal(percentText(0.4), "<1%");
  assert.equal(percentText(99.6), "99%");
  assert.equal(percentText(100), "100%");
  assert.equal(percentText(41.6), "42%");
});

test("every ring has the same geometry", () => {
  assert.equal(RING_RADIUS, (RING.size - RING.stroke) / 2);
  assert.ok(RING.mark < RING.size - 2 * RING.stroke, "the mark fits inside the ring");
});

test("the tooltip: the metric and what's remaining, how it was chosen, its reset, how fresh", () => {
  const two = ringSummary(
    reading("claude", {
      windows: [win("session", 8), win("week", 41.4, { name: "Weekly · All models", resetAt: Date.now() + 2.5 * 3600_000 + 20_000 })],
    }),
  );
  assert.deepEqual(two.lines, ["Weekly · All models: 59% remaining", "Lowest of 2 limits", "Resets in 2h 30m", "Updated 3m ago"]);
  const one = ringSummary(reading("codex", { windows: [win("week", 93)] }));
  assert.deepEqual(one.lines, ["week limit: 7% remaining", "Updated 3m ago"]);
  const money = ringSummary(reading("deepseek", { balances: usd(5, 20) }));
  assert.deepEqual(money.lines, ["USD balance: 25% remaining ($5.00)", "Updated 3m ago"]);
});

test("the tooltip says why there's no percentage, and when numbers are old", () => {
  assert.deepEqual(ringSummary(reading("d", { balances: usd(4, 10), toolbarCurrency: "EUR" })).lines[0], "EUR balance: not reported");
  assert.deepEqual(ringSummary(reading("d", { balances: usd(4, 0) })).lines[0], "USD balance: $4.00, no reference amount yet");
  assert.deepEqual(ringSummary(reading("g", { error: "down", observedAt: null })).lines, ["Usage unavailable", "Couldn't check"]);
  // A login without plan limits says so, in the reader's own words, and isn't "not checked".
  assert.deepEqual(ringSummary(reading("c", { notice: "No plan limits for this login (API key).", observedAt: null })).lines, [
    "No plan limits for this login (API key).",
  ]);
  assert.equal(ringSummary(reading("g", { windows: [win("d", 10)], error: "timed out" })).lines.at(-1), "Updated 3m ago · couldn't refresh");
  assert.equal(ringSummary(reading("g", { windows: [win("d", 10)], observedAt: null })).lines.at(-1), "Not checked yet");
});

test("the details' legend defines the ring as what's remaining of the most limiting", () => {
  assert.equal(
    ringSummary(reading("c", { windows: [win("a", 10), win("b", 60, { name: "Weekly" })] })).legend,
    "The ring and percentage show what's remaining of the most limiting of 2: the lowest. Now that's Weekly.",
  );
  assert.equal(ringSummary(reading("c", { windows: [win("a", 10)] })).legend, "The ring and percentage show what's remaining of this plan limit.");
  assert.match(ringSummary(reading("d", { balances: usd(5, 20) })).legend, /USD balance remaining, against its reference amount \(100%\)/);
  assert.match(ringSummary(reading("d", { notice: "x" })).legend, /No plan limit or prepaid balance applies here, so the ring shows —/);
});

test('"+N" takes the most severe level of the rings hidden under it; a balance never raises it', () => {
  assert.equal(worstLevel([reading("a", { windows: [win("d", 10)] }), reading("b", { balances: usd(1, 2) })]), "low");
  assert.equal(worstLevel([reading("a", { windows: [win("d", 75)] }), reading("b", { windows: [win("d", 10)] })]), "mid");
  assert.equal(worstLevel([reading("a", { windows: [win("d", 75)] }), reading("b", { windows: [win("d", 95)] })]), "high");
  assert.equal(worstLevel([reading("b", { balances: usd(0, 20) })]), "low");
});
