// Balances in their own currencies: references per account, pool and currency,
// observed spending, the kept toolbar currency, ECB rates for approximate
// summaries only, and the page's money helpers. No real data folder is used.
import { after, mock, test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BalanceBook, isCurrency, localDay, poolKey } from "../src/balances.ts";
import { FxRates, parseEcb } from "../src/fx.ts";
import { readJsonFile, writeJsonFile } from "../src/json-file.ts";
import { Quotas, type QuotaReading } from "../src/quotas.ts";
import { convertDays, convertOn, formatMoney, rateDay, shownBalances, spendingByCurrency, toolbarBalance } from "../web/src/money.ts";

const root = mkdtempSync(join(tmpdir(), "agent-connector-balances-"));
after(() => rmSync(root, { recursive: true, force: true }));
let n = 0;
const dir = () => join(root, String(n++));

const DAY = 86_400_000;
const T0 = Date.parse("2026-12-01T10:00:00");
// Days of spending are kept for a while and then dropped by today's date, so today is always near T0 here.
mock.timers.enable({ apis: ["Date"], now: T0 + 5 * DAY });

function reading(at: number, wallets: Array<[pool: string, currency: string, amount: number]>, account = "sign-in:a", error?: string): QuotaReading {
  return {
    agent: "deepseek",
    account: { id: account, label: "DeepSeek Platform" },
    windows: [],
    balances: wallets.map(([pool, currency, amount]) => ({ id: `${pool}:${currency}`, label: pool, amount, currency, pool })),
    observedAt: at,
    source: "test",
    ...(error ? { error } : {}),
  };
}

/** A pool's observed decreases in a decorated reading, by day. */
const decreasesOf = (q: QuotaReading, key: string) => (q.decreases ?? []).filter((d) => d.key === key).map(({ day, amount }) => ({ day, amount }));
const key = (pool: string, currency: string, account = "sign-in:a") => poolKey("deepseek", account, pool, currency);

test("currency codes: any three-letter code the provider reports, nothing else", () => {
  for (const c of ["CNY", "USD", "EUR", "JPY", "XAU"]) assert.ok(isCurrency(c));
  for (const c of ["cny", "US", "EURO", "", null, 1]) assert.ok(!isCurrency(c));
});

test("references: per account, pool and currency; the highest amount seen; spending is what went down", () => {
  const book = new BalanceBook(dir());
  book.observe(
    reading(T0, [
      ["normal", "CNY", 100],
      ["normal", "USD", 0],
      ["bonus", "CNY", 5],
    ]),
  );
  book.observe(
    reading(T0 + 3_600_000, [
      ["normal", "CNY", 80],
      ["normal", "USD", 0],
      ["bonus", "CNY", 5],
    ]),
  );
  // A top-up above the reference raises it; it isn't spending.
  book.observe(
    reading(T0 + DAY, [
      ["normal", "CNY", 150],
      ["normal", "USD", 0],
      ["bonus", "CNY", 4],
    ]),
  );
  book.observe(
    reading(T0 + DAY + 60_000, [
      ["normal", "CNY", 120],
      ["normal", "USD", 0],
      ["bonus", "CNY", 4],
    ]),
  );
  // A partial top-up (still under the reference) leaves the reference alone.
  book.observe(
    reading(T0 + 2 * DAY, [
      ["normal", "CNY", 130],
      ["normal", "USD", 0],
      ["bonus", "CNY", 4],
    ]),
  );
  const q = book.decorate(
    reading(T0 + 2 * DAY, [
      ["normal", "CNY", 130],
      ["normal", "USD", 0],
      ["bonus", "CNY", 4],
    ]),
    T0 + 2 * DAY,
  );
  const [cny, usd, bonus] = q.balances!;
  assert.equal(cny.key, poolKey("deepseek", "sign-in:a", "normal", "CNY"));
  assert.deepEqual(cny.reference, { amount: 150, setAt: T0 + DAY, how: "highest" });
  assert.deepEqual(decreasesOf(q, cny.key!), [
    { day: localDay(T0), amount: 20 },
    { day: localDay(T0 + DAY), amount: 30 },
  ]);
  assert.deepEqual(usd.reference?.amount, 0);
  assert.deepEqual(decreasesOf(q, usd.key!), []);
  assert.deepEqual(bonus.reference, { amount: 5, setAt: T0, how: "first" });
  assert.deepEqual(decreasesOf(q, bonus.key!), [{ day: localDay(T0 + DAY), amount: 1 }]);
  // Another account keeps its own references, even in the same pool and currency.
  book.observe(reading(T0 + 3 * DAY, [["normal", "CNY", 10]], "sign-in:b"));
  const other = book.decorate(reading(T0 + 3 * DAY, [["normal", "CNY", 10]], "sign-in:b"));
  assert.equal(other.balances![0].reference!.amount, 10);
  assert.equal(book.decorate(reading(T0 + 3 * DAY, [["normal", "CNY", 130]])).balances![0].reference!.amount, 150);
});

test("failed or older readings don't count; references and spending survive a restart", () => {
  const where = dir();
  const book = new BalanceBook(where);
  book.observe(reading(T0, [["normal", "CNY", 50]]));
  assert.equal(book.observe(reading(T0 + 1000, [["normal", "CNY", 1]], "sign-in:a", "HTTP 500")), false);
  book.observe(reading(T0 - 1000, [["normal", "CNY", 1]])); // older than the last one counted
  book.observe(reading(T0 + 2000, [["normal", "CNY", 45]]));
  const again = new BalanceBook(where).decorate(reading(T0 + 2000, [["normal", "CNY", 45]]), T0 + 2000);
  assert.equal(again.balances![0].reference!.amount, 50);
  assert.deepEqual(decreasesOf(again, key("normal", "CNY")), [{ day: localDay(T0), amount: 5 }]);
  assert.equal(again.toolbarCurrency, "CNY");
});

test("toolbar currency: the first funded one is kept, never switched by itself; the user's choice is kept", () => {
  const where = dir();
  const book = new BalanceBook(where);
  // An empty USD wallet listed first: the funded CNY one is shown.
  book.observe(
    reading(T0, [
      ["normal", "USD", 0],
      ["normal", "CNY", 20],
    ]),
  );
  assert.equal(
    book.decorate(
      reading(T0, [
        ["normal", "USD", 0],
        ["normal", "CNY", 20],
      ]),
    ).toolbarCurrency,
    "CNY",
  );
  // CNY empties and USD is funded: still CNY.
  book.observe(
    reading(T0 + 1000, [
      ["normal", "USD", 9],
      ["normal", "CNY", 0],
    ]),
  );
  assert.equal(
    book.decorate(
      reading(T0 + 1000, [
        ["normal", "USD", 9],
        ["normal", "CNY", 0],
      ]),
    ).toolbarCurrency,
    "CNY",
  );
  // CNY disappears from the reading altogether: still CNY, shown as missing.
  book.observe(reading(T0 + 2000, [["normal", "USD", 9]]));
  const gone = book.decorate(reading(T0 + 2000, [["normal", "USD", 9]]));
  assert.equal(gone.toolbarCurrency, "CNY");
  const t = toolbarBalance(gone)!;
  assert.equal(t.currency, "CNY");
  assert.ok(t.missing);
  assert.equal(t.ratio, null);
  // The user picks USD; a code the account never reported is refused.
  assert.match(book.setToolbarCurrency("deepseek", "sign-in:a", "EUR")!, /no balance in that currency/);
  assert.match(book.setToolbarCurrency("deepseek", "sign-in:a", "usd")!, /three-letter/);
  assert.equal(book.setToolbarCurrency("deepseek", "sign-in:a", "USD"), null);
  assert.equal(new BalanceBook(where).decorate(reading(T0, [["normal", "CNY", 1]])).toolbarCurrency, "USD");
});

test("resetting a reference starts it from the current amount", () => {
  const book = new BalanceBook(dir());
  book.observe(reading(T0, [["normal", "CNY", 200]]));
  book.observe(reading(T0 + 1000, [["normal", "CNY", 40]]));
  const key = poolKey("deepseek", "sign-in:a", "normal", "CNY");
  assert.match(book.resetReference("nope")!, /No such/);
  assert.equal(book.resetReference(key, T0 + 2000), null);
  const b = book.decorate(reading(T0 + 2000, [["normal", "CNY", 40]])).balances![0];
  assert.deepEqual(b.reference, { amount: 40, setAt: T0 + 2000, how: "user" });
});

test("the ring: native balance over native reference; pools in one currency together, other currencies never", () => {
  const q: QuotaReading = {
    agent: "deepseek",
    windows: [],
    observedAt: T0,
    source: "test",
    toolbarCurrency: "CNY",
    balances: [
      { id: "normal:USD", label: "Topped-up", amount: 50, currency: "USD", reference: { amount: 50, setAt: T0, how: "first" } },
      { id: "normal:CNY", label: "Topped-up", amount: 60, currency: "CNY", reference: { amount: 100, setAt: T0, how: "first" } },
      { id: "bonus:CNY", label: "Granted", amount: 15, currency: "CNY", reference: { amount: 20, setAt: T0, how: "first" } },
    ],
  };
  const t = toolbarBalance(q)!;
  assert.deepEqual([t.currency, t.amount, t.reference, t.ratio, t.missing], ["CNY", 75, 120, 0.625, false]);
  // Without a kept choice: the first funded currency, not the first listed.
  const fresh = toolbarBalance({ ...q, toolbarCurrency: undefined, balances: [{ ...q.balances![0], amount: 0 }, q.balances![1]] })!;
  assert.equal(fresh.currency, "CNY");
  // A zero reference has nothing to measure against.
  assert.equal(
    toolbarBalance({ ...q, toolbarCurrency: "USD", balances: [{ ...q.balances![0], amount: 0, reference: { amount: 0, setAt: T0, how: "first" } }] })!.ratio,
    null,
  );
  // Empty wallets in other currencies stay out of compact lists; the toolbar currency stays in even when empty.
  const empty = {
    ...q,
    balances: [
      { ...q.balances![0], amount: 0 },
      { ...q.balances![1], amount: 0 },
    ],
  };
  assert.deepEqual(
    shownBalances(empty).map((b) => b.id),
    ["normal:CNY"],
  );
});

test("money formatting uses the reported code; an unknown code still shows", () => {
  assert.match(formatMoney(12.5, "USD", "en-US"), /^\$12\.50$/);
  assert.match(formatMoney(12.5, "CNY", "en-US"), /^(¥|CN¥)12\.50$/);
  assert.match(formatMoney(1200, "JPY", "en-US"), /^¥1,200$/);
  assert.equal(formatMoney(3, "ZZZZ"), "3.00 ZZZZ");
});

test("spending by currency: today, 7 and 30 days, never across currencies", () => {
  const now = Date.parse("2026-12-10T12:00:00");
  const d = (k: string, currency: string, day: string, amount: number) => ({ key: k, pool: k, currency, day, amount });
  const s = spendingByCurrency(
    [
      d("a", "CNY", "2026-12-10", 2),
      d("a", "CNY", "2026-12-05", 3),
      d("a", "CNY", "2026-11-20", 4),
      d("a", "CNY", "2026-10-01", 99),
      d("b", "CNY", "2026-12-10", 1),
      d("c", "USD", "2026-12-04", 5),
    ],
    now,
  );
  assert.deepEqual(
    s.map((x) => [x.currency, x.today, x.week, x.month]),
    [
      ["CNY", 3, 6, 10],
      ["USD", 0, 5, 5],
    ],
  );
});

const XML = `<?xml version="1.0" encoding="UTF-8"?><gesmes:Envelope><Cube>
<Cube time="2026-12-04"><Cube currency="USD" rate="1.10"/><Cube currency="CNY" rate="7.70"/></Cube>
<Cube time="2026-12-03"><Cube currency="USD" rate="1.00"/><Cube currency="CNY" rate="7.00"/></Cube>
</Cube></gesmes:Envelope>`;

test("ECB rates: parsed per day; conversions use each day's own rate, or the working day before", () => {
  const rates = parseEcb(XML);
  assert.deepEqual(rates["2026-12-03"], { EUR: 1, USD: 1, CNY: 7 });
  assert.throws(() => parseEcb("<html>maintenance</html>"), /no rates/);
  // Saturday uses Friday's rate; a day before any rate has none; a stale gap has none.
  assert.equal(rateDay(rates, "2026-12-05"), "2026-12-04");
  assert.equal(rateDay(rates, "2026-12-02"), null);
  assert.equal(rateDay(rates, "2026-12-30"), null);
  assert.deepEqual(convertOn(rates, 7, "CNY", "USD", "2026-12-03"), { value: 1, rateDay: "2026-12-03" });
  assert.deepEqual(convertOn(rates, 5, "CNY", "CNY", "2026-12-03"), { value: 5, rateDay: "2026-12-03" });
  assert.equal(convertOn(rates, 5, "CNY", "GBP", "2026-12-03"), null);
  // Historical spending is not repriced at today's rate: each day at its own.
  const days = [
    { day: "2026-12-03", amount: 7 },
    { day: "2026-12-04", amount: 7.7 },
  ];
  const c = convertDays(rates, days, "CNY", "USD", "2026-12-01")!;
  assert.ok(Math.abs(c.value - (1 + 1.1)) < 1e-9);
  assert.equal(c.latest, "2026-12-04");
  assert.equal(convertDays(rates, [{ day: "2026-12-01", amount: 1 }], "CNY", "USD", "2026-12-01"), null);
});

test("ECB rates are fetched only when asked, kept across a failure and a restart, and not asked again at once", async () => {
  const where = dir();
  let calls = 0;
  let fail = false;
  const fake = (async () => {
    calls++;
    if (fail) throw new Error("offline");
    return new Response(XML, { status: 200 });
  }) as unknown as typeof fetch;
  const fx = new FxRates(where, fake);
  assert.equal(calls, 0);
  const now = Date.parse("2026-12-04T18:00:00Z");
  const a = await fx.get("2026-12-04", now);
  assert.equal(calls, 1);
  // The working day before `since` comes along, for a weekend or holiday.
  assert.deepEqual(Object.keys(a.rates).sort(), ["2026-12-03", "2026-12-04"]);
  await fx.get("2026-12-04", now + 60_000);
  assert.equal(calls, 1); // still fresh
  fail = true;
  const b = await fx.get("2026-12-01", now + 7 * 3_600_000);
  assert.equal(calls, 2);
  assert.match(b.error!, /offline/);
  assert.equal(b.rates["2026-12-03"].CNY, 7); // the kept rates stay usable
  await fx.get("2026-12-01", now + 7 * 3_600_000 + 60_000);
  assert.equal(calls, 2); // a failure isn't retried at once
  const restarted = await new FxRates(where, fake).get("2026-12-01", now + 60_000);
  assert.equal(restarted.rates["2026-12-04"].USD, 1.1);
});

test("Quotas: a fresh reading's balances are counted and the list carries references; a failed read keeps them", async () => {
  let next: QuotaReading | Error = reading(Date.now() - 1000, [["normal", "CNY", 30]]);
  const reader = {
    agent: "deepseek",
    everyMs: 0,
    read: async () => {
      if (next instanceof Error) throw next;
      return next;
    },
  };
  const quotas = new Quotas([reader], dir());
  await quotas.refresh();
  next = reading(Date.now(), [["normal", "CNY", 25]]);
  (quotas as any).lastRead.clear();
  await quotas.refresh();
  let [q] = quotas.list();
  assert.equal(q.toolbarCurrency, "CNY");
  assert.equal(q.balances![0].reference!.amount, 30);
  assert.equal(
    q.decreases!.reduce((s, x) => s + x.amount, 0),
    5,
  );
  next = new Error("HTTP 502");
  (quotas as any).lastRead.clear();
  await quotas.refresh();
  [q] = quotas.list();
  assert.match(q.error!, /502/);
  assert.equal(q.balances![0].amount, 25);
  assert.equal(q.balances![0].reference!.amount, 30);
});

// ---- PR #48 review: accounting and persistence ----

test("a listed zero is a confirmed zero; a wallet that stops being listed is 'not reported' and can't make the ring fuller", () => {
  const book = new BalanceBook(dir());
  book.observe(
    reading(T0, [
      ["normal", "CNY", 60],
      ["bonus", "CNY", 40],
    ]),
  );
  // The granted wallet is spent to zero and still listed: a confirmed zero, its decrease kept.
  const zero = reading(T0 + 1000, [
    ["normal", "CNY", 60],
    ["bonus", "CNY", 0],
  ]);
  book.observe(zero);
  let q = book.decorate(zero, T0 + 1000);
  let t = toolbarBalance(q)!;
  assert.deepEqual([t.amount, t.reference, t.ratio, t.unreported], [60, 100, 0.6, 0]);
  assert.deepEqual(
    q.pools!.find((p) => p.pool === "bonus"),
    {
      key: key("bonus", "CNY"),
      pool: "bonus",
      currency: "CNY",
      label: "bonus",
      amount: 0,
      seenAt: T0 + 1000,
      reported: true,
      retired: false,
      reference: { amount: 40, setAt: T0, how: "first" },
    },
  );
  // Now the provider stops listing it. Not zero, not dropped: the ring stays 60 / 100, not 60 / 60.
  const gone = reading(T0 + 2000, [["normal", "CNY", 60]]);
  assert.equal(book.observe(gone), true);
  q = book.decorate(gone, T0 + 2000);
  t = toolbarBalance(q)!;
  assert.deepEqual([t.amount, t.reference, t.ratio, t.unreported, t.missing], [60, 100, 0.6, 1, false]);
  const bonus = q.pools!.find((p) => p.pool === "bonus")!;
  assert.deepEqual([bonus.reported, bonus.amount, bonus.seenAt], [false, 0, T0 + 1000]);
  // Its history stays.
  assert.deepEqual(decreasesOf(q, key("bonus", "CNY")), [{ day: localDay(T0), amount: 40 }]);
  // Reset is refused for it (no current amount); a listed pool can't be "stopped counting".
  assert.match(book.resetReference(key("bonus", "CNY"))!, /isn't reported/);
  assert.match(book.stopCounting(key("normal", "CNY"))!, /isn't reported now/);
  // The user stops counting it: the ring is then 60 / 60, and its history still stays.
  assert.equal(book.stopCounting(key("bonus", "CNY")), null);
  q = book.decorate(gone, T0 + 2000);
  assert.equal(toolbarBalance(q)!.ratio, 1);
  assert.equal(decreasesOf(q, key("bonus", "CNY")).length, 1);
  // Listed again: counted again, and nothing is invented for the gap.
  const back = reading(T0 + 3000, [
    ["normal", "CNY", 60],
    ["bonus", "CNY", 5],
  ]);
  book.observe(back);
  q = book.decorate(back, T0 + 3000);
  assert.deepEqual(
    [q.pools!.find((p) => p.pool === "bonus")!.retired, q.pools!.find((p) => p.pool === "bonus")!.reported, toolbarBalance(q)!.ratio],
    [false, true, 65 / 100],
  );
  assert.deepEqual(decreasesOf(q, key("bonus", "CNY")), [{ day: localDay(T0), amount: 40 }]);
});

test("an account with every wallet gone shows its kept currency as missing, not full or empty", () => {
  const book = new BalanceBook(dir());
  book.observe(reading(T0, [["normal", "CNY", 10]]));
  const none = reading(T0 + 1000, []);
  book.observe(none);
  const q = book.decorate(none, T0 + 1000);
  const t = toolbarBalance(q)!;
  assert.deepEqual([t.currency, t.missing, t.ratio], ["CNY", true, null]);
  assert.equal(q.pools![0].reported, false);
});

test("decreases come from the kept history, per account, pool, currency and local day, whatever is listed now", () => {
  const book = new BalanceBook(dir());
  const late = Date.parse("2026-12-01T23:30:00");
  const early = Date.parse("2026-12-02T00:30:00");
  book.observe(
    reading(late - 1000, [
      ["normal", "CNY", 50],
      ["normal", "USD", 20],
      ["bonus", "CNY", 10],
    ]),
  );
  book.observe(
    reading(late, [
      ["normal", "CNY", 45],
      ["normal", "USD", 18],
      ["bonus", "CNY", 10],
    ]),
  );
  // After midnight: the next decrease falls on the next local day.
  book.observe(
    reading(early, [
      ["normal", "CNY", 44],
      ["normal", "USD", 18],
      ["bonus", "CNY", 7],
    ]),
  );
  // Another sign-in, same pool and currency: kept apart.
  book.observe(reading(early, [["normal", "CNY", 100]], "sign-in:b"));
  book.observe(reading(early + 1000, [["normal", "CNY", 90]], "sign-in:b"));
  // Only CNY topped-up is listed now; USD and granted CNY decreases still count.
  const now = reading(early + 2000, [["normal", "CNY", 44]]);
  book.observe(now);
  const q = book.decorate(now, early + 2000);
  assert.deepEqual(q.decreases, [
    { key: key("normal", "CNY"), pool: "normal", currency: "CNY", day: "2026-12-01", amount: 5 },
    { key: key("normal", "USD"), pool: "normal", currency: "USD", day: "2026-12-01", amount: 2 },
    { key: key("bonus", "CNY"), pool: "bonus", currency: "CNY", day: "2026-12-02", amount: 3 },
    { key: key("normal", "CNY"), pool: "normal", currency: "CNY", day: "2026-12-02", amount: 1 },
  ]);
  const s = spendingByCurrency(q.decreases!, early + 2000);
  assert.deepEqual(
    s.map((x) => [x.currency, x.today, x.week]),
    [
      ["CNY", 4, 9],
      ["USD", 0, 2],
    ],
  );
  // The other sign-in's 10 CNY is in neither.
  assert.equal(book.decorate(reading(early + 1000, [["normal", "CNY", 90]], "sign-in:b"), early + 2000).decreases![0].amount, 10);
});

test("a rotated sign-in is a separate account: nothing merged, the history kept, the currency choice carried over", () => {
  const where = dir();
  const book = new BalanceBook(where);
  book.observe(
    reading(T0, [
      ["normal", "USD", 5],
      ["normal", "CNY", 50],
    ]),
  );
  assert.equal(book.setToolbarCurrency("deepseek", "sign-in:a", "USD"), null);
  book.observe(
    reading(T0 + 1000, [
      ["normal", "USD", 5],
      ["normal", "CNY", 40],
    ]),
  );
  // The Harness signs in again: a new token, so a new account id. Its balance may or may not be the same money.
  const next = reading(
    T0 + 2000,
    [
      ["normal", "USD", 5],
      ["normal", "CNY", 40],
    ],
    "sign-in:new",
  );
  book.observe(next);
  const q = new BalanceBook(where).decorate(next, T0 + 2000);
  assert.equal(q.balances![1].reference!.amount, 40); // starts afresh, not 50
  assert.equal(q.balances![1].reference!.how, "first");
  assert.deepEqual(q.decreases, []);
  assert.equal(q.otherSignIns, 1);
  assert.equal(q.toolbarCurrency, "USD"); // the user's choice for this agent, as it's reported
  // The earlier sign-in's history is still there under its own id.
  const old = new BalanceBook(where).decorate(reading(T0 + 1000, [["normal", "CNY", 40]]), T0 + 2000);
  assert.deepEqual(decreasesOf(old, key("normal", "CNY")), [{ day: localDay(T0), amount: 10 }]);
});

test("records are written whole; a corrupt file is moved aside, a failed save is reported and leaves the old file", () => {
  const where = dir();
  const file = join(where, "balances.json");
  // Written whole, no temporary file left behind.
  writeJsonFile(file, { a: 1 });
  assert.deepEqual(readJsonFile(file), { state: "ok", value: { a: 1 } });
  assert.deepEqual(readdirSync(where), ["balances.json"]);
  assert.deepEqual(readJsonFile(join(where, "none.json")), { state: "missing" });

  // A file cut short by a crash elsewhere: moved aside, not overwritten, and the page is told.
  writeFileSync(file, '{"version":1,"pools":{"x"');
  const book = new BalanceBook(where);
  const q = book.decorate(reading(T0, [["normal", "CNY", 1]]));
  assert.match(q.balanceRecordError!, /wasn't valid JSON.*kept as .*balances\.json\.corrupt-\d+.*References start again/);
  const aside = readdirSync(where).find((f) => f.startsWith("balances.json.corrupt-"))!;
  assert.equal(readFileSync(join(where, aside), "utf8"), '{"version":1,"pools":{"x"');
  // The next reading saves a fresh, whole file.
  book.observe(reading(T0, [["normal", "CNY", 1]]));
  assert.equal((readJsonFile(file) as any).value.version, 1);

  // A save that fails: the old file is left as it was, the numbers are kept in memory, and the page is told.
  const blocked = dir();
  mkdirSync(blocked);
  writeFileSync(join(blocked, "balances.json"), JSON.stringify({ version: 1, pools: {}, toolbar: {} }));
  const b2 = new BalanceBook(blocked);
  // Make the target a directory so the rename over it fails.
  rmSync(join(blocked, "balances.json"));
  mkdirSync(join(blocked, "balances.json"));
  b2.observe(reading(T0, [["normal", "CNY", 7]]));
  const shown = b2.decorate(reading(T0, [["normal", "CNY", 7]]));
  assert.match(shown.balanceRecordError!, /couldn't be saved/);
  assert.equal(shown.balances![0].reference!.amount, 7);
  assert.ok(!readdirSync(blocked).some((f) => f.endsWith(".tmp")));
  // Saving works again: the message goes.
  rmSync(join(blocked, "balances.json"), { recursive: true });
  b2.observe(reading(T0 + 1000, [["normal", "CNY", 6]]));
  assert.equal(b2.decorate(reading(T0 + 1000, [["normal", "CNY", 6]])).balanceRecordError, undefined);
  assert.ok(existsSync(join(blocked, "balances.json")));
});

test("a corrupt rate file is moved aside and the rates are fetched again", async () => {
  const where = dir();
  mkdirSync(where);
  writeFileSync(join(where, "fx-rates.json"), "{not json");
  let calls = 0;
  const fake = (async () => {
    calls++;
    return new Response(XML, { status: 200 });
  }) as unknown as typeof fetch;
  const r = await new FxRates(where, fake).get("2026-12-01", Date.parse("2026-12-04T18:00:00Z"));
  assert.equal(calls, 1);
  assert.equal(r.rates["2026-12-04"].USD, 1.1);
  assert.ok(readdirSync(where).some((f) => f.startsWith("fx-rates.json.corrupt-")));
  assert.equal((readJsonFile(join(where, "fx-rates.json")) as any).value.rates["2026-12-03"].CNY, 7);
});

test("a period converted day by day reports the range of rates used, not one rate", () => {
  const rates = { "2026-12-03": { USD: 1, CNY: 7 }, "2026-12-04": { USD: 1.1, CNY: 7.7 } };
  const c = convertDays(
    rates,
    [
      { day: "2026-12-03", amount: 7 },
      { day: "2026-12-04", amount: 7.7 },
      { day: "2026-12-05", amount: 7.7 }, // a Saturday: Friday's rate
    ],
    "CNY",
    "USD",
    "2026-12-01",
  )!;
  assert.deepEqual([c.earliest, c.latest, c.rateDays], ["2026-12-03", "2026-12-04", 2]);
  assert.ok(Math.abs(c.value - 3.2) < 1e-9); // 1 + 1.1 + 1.1: each day at its own rate
  // One day only: one rate.
  assert.deepEqual(convertDays(rates, [{ day: "2026-12-04", amount: 7.7 }], "CNY", "USD", "2026-12-04")!.rateDays, 1);
});
