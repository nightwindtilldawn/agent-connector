import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { contextSelectorIds } from "../src/knowledge/context-selectors.ts";
import { CONTEXT_LIMITS } from "../src/knowledge/task-reads.ts";
import { prepareEvidence, type EvidenceRevision } from "../experiments/shared-memory-p0/evidence.ts";
import { compareLexical } from "../experiments/shared-memory-p0/lexical.ts";

function revision(id: string, body: string, visible = true): EvidenceRevision {
  return { revision: id, source: id, observedAt: 1, body, digest: createHash("sha256").update(body).digest("hex"), visible };
}
const corpus = [
  revision("cache", "Cached rateLimitCached RATE_LIMITED E70 E10 rateLocker."),
  revision("queue", "轮询 a message queue."),
  revision("weather", "天气接口已取消轮询限流 E7 rateLimit RATE_LIMIT"),
];
const view = (rows: EvidenceRevision[]) => prepareEvidence({ rows }, { at: 10 });
const toy = view(corpus);

test("P1 synthetic lexical comparison — same corpus and byte cap, no registration or delivery", (t) => {
  const original = contextSelectorIds();
  const positive = [
    "限流",
    "轮询限流",
    "天气接口已取消轮询限流",
    "E7",
    "rateLimit",
    "RATE_LIMIT",
    "天气 E7",
    "天气 rateLimit",
    "E70",
    "queue",
    "ratelimit",
    "rate limit",
  ];
  const negative = ["E1", "rateLock", "E7 缓存", "E70 天气", "轮询"]; // last query has more than one plausible source
  const metrics = () => ({ first: 0, hit3: 0, nonemptyNegative: 0, rejectedOrAbstained: 0 });
  const results = { substring: metrics(), bm25: metrics(), literal: metrics() };
  for (const query of [...positive, ...negative]) {
    const scores = compareLexical(toy, query);
    for (const method of ["substring", "bm25", "literal"] as const) {
      const shortlist = scores[method],
        stats = results[method];
      if (!shortlist || typeof shortlist === "string") {
        stats.rejectedOrAbstained++;
        continue;
      }
      const expected = query === "E70" ? "cache" : query === "queue" ? "queue" : "weather";
      if (negative.includes(query)) stats.nonemptyNegative += Number(shortlist.ids.length > 0);
      else {
        stats.first += Number(shortlist.ids[0] === expected);
        stats.hit3 += Number(shortlist.ids.includes(expected));
      }
    }
  }
  t.diagnostic(JSON.stringify(results));
  assert.deepEqual(results, {
    substring: { first: 4, hit3: 9, nonemptyNegative: 2, rejectedOrAbstained: 6 },
    bm25: { first: 8, hit3: 8, nonemptyNegative: 1, rejectedOrAbstained: 6 },
    literal: { first: 9, hit3: 9, nonemptyNegative: 0, rejectedOrAbstained: 4 },
  });
  assert.deepEqual(contextSelectorIds(), original);
});

test("P1 exact literal diagnostic — distinguish invalid control, ambiguity, no match and unsupported", () => {
  const two = compareLexical(toy, "限流");
  assert.equal(two.substring, null);
  assert.equal(two.bm25, null);
  assert.deepEqual(two.literal, {
    ids: ["weather"],
    bytes: Buffer.byteLength(JSON.stringify([{ revision: "weather", body: corpus[2].body }])),
    skippedForSize: 0,
  });
  assert.deepEqual(compareLexical(toy, "轮询限流").bm25?.ids, []);
  assert.equal(compareLexical(toy, "轮询", 256, 1).literal, "ambiguous");
  assert.deepEqual(compareLexical(toy, "E1").literal, { ids: [], bytes: 2, skippedForSize: 0 });
  for (const q of ["E7 NOT", "E7?", "词", "UI", "E", "rate-limit", "E7 天"]) assert.equal(compareLexical(toy, q).literal, "unsupported");
  assert.equal(compareLexical(toy, Array.from({ length: 21 }, (_, n) => "E" + n).join(" ")).literal, "unsupported");
  assert.equal(compareLexical(view([revision("a", "E7"), revision("b", "E7 " + "x".repeat(500))]), "E7", 256, 1).literal, "ambiguous");
});

test("P1 visible window — no hidden competition, no history resurrection, no scan expansion", () => {
  const hidden = Array.from({ length: 2001 }, (_, i) => revision("hidden" + i, "限流 E7 rateLimit", false));
  const common = view([...hidden, ...corpus]);
  for (const q of ["限流", "rateLimit", "E7"]) assert.deepEqual(compareLexical(common, q), compareLexical(toy, q));
  const updated = { ...revision("corrected", "removed"), source: "weather", predecessor: "weather" };
  assert.deepEqual(compareLexical(view([updated, ...corpus]), "E7").literal, { ids: [], bytes: 2, skippedForSize: 0 });
  const padding = Array.from({ length: CONTEXT_LIMITS.scan }, (_, i) => revision("f" + i, "unrelated material"));
  for (const n of [1999, 2000]) {
    const sample = compareLexical(view([...padding.slice(0, n), corpus[2]]), "rateLimit");
    assert.equal(sample.scanned, 2000);
    for (const list of [sample.substring, sample.bm25, sample.literal]) {
      assert.ok(list && typeof list !== "string");
      assert.deepEqual(list.ids, n === 1999 ? ["weather"] : []);
    }
  }
});

test("P1 bounds — same whole-row size, count and query limits for all shortlists", () => {
  const body = 'E70 "测"\\\n'.repeat(30);
  const oversize = revision("big", body + " ".repeat(1000));
  const rows = [oversize, revision("first", body), revision("next", body)];
  const budget = Buffer.byteLength(JSON.stringify([{ revision: "first", body }]));
  const data = view(rows);
  for (const delta of [-1, 0, 1]) {
    const result = compareLexical(data, "E70", budget + delta, 1);
    for (const list of [result.substring, result.bm25, result.literal]) {
      assert.ok(list && typeof list !== "string");
      assert.equal(list.bytes <= budget + delta, true);
      assert.equal(list.ids.length, 1);
      assert.equal(list.ids[0], delta < 0 ? "next" : "first");
    }
  }
  for (const budget of [255, 4097, NaN, 300.5]) assert.throws(() => compareLexical(data, "E70", budget));
  for (const k of [0, 11, Infinity, 1.5]) assert.throws(() => compareLexical(data, "E70", 2048, k));
  for (const q of [" ", "X".repeat(2001)]) assert.throws(() => compareLexical(data, q));
});
