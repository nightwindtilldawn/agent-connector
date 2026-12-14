import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { WORKSTREAM_NAME_LIMIT } from "../src/api-types.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { compare, evaluate, expected, schedule, statistics, Trace, verbs, type Sample } from "../experiments/initiative-qualification/check.ts";

const handle = (value: number) => Buffer.alloc(32, value).toString("base64url");
const encode = (body: unknown, n = 256) => {
  const json = JSON.stringify(body);
  return Buffer.from(json + " ".repeat(n - Buffer.byteLength(json))).toString("base64");
};
const mutation = (code = "RECEIVED", i = 1) => encode({ code, receipt: handle(i) });
const discovery = (code = "NO_MATCH", i = 2) =>
  encode({ code, discovery: handle(i), candidates: code === "MATCHED_" ? [{ candidate: handle(4), name: "東京", reason: "exact" }] : [] }, 8192);
const sample = (payload: string, ms = 1002): Sample => ({ payload, latencyMs: ms, status: 200, processingMs: 1, missedDeadline: false });
const start = (seed: number) => [sample(discovery("NO_MATCH", seed)), sample(mutation("RECEIVED", seed + 1)), sample(discovery("NO_MATCH", seed + 2))];

test("the predeclared hash schedule and independent fixture assignment cover every case", () => {
  const rows = Array.from(schedule());
  assert.equal(rows.length, 12000);
  assert.equal(new Set(rows.map((r) => [r.difference, r.operation, r.index].join("/"))).size, 12000);
  assert.deepEqual(rows[0], { difference: "reservation", operation: "discovery", index: 1, first: "control", controlFixture: "A" });
  assert.equal(rows[1].first, "hidden");
  assert.deepEqual(rows.at(-1), { difference: "revision", operation: "second", index: 1000, first: "hidden", controlFixture: "B" });
  assert.equal(rows.filter((r) => r.controlFixture === "A").length, 6000);
});

test("every disallowed public outcome fails even when it is legal on the same tool in another case", () => {
  const common = { unreliable: "RETRY___", denied: "REFUSED_" };
  const read = { ...common, "catalog-unavailable": "UNAVAIL_", exact: "MATCHED_", ambiguous: "AMBIG___", "no-match": "NO_MATCH" };
  const write = { ...common, "changed-own-key": "CONFLICT", admitted: "RECEIVED" };
  const codes = new Set([...Object.values(read), ...Object.values(write), "UNKNOWN_", "received", ""]);
  for (const verb of verbs) {
    for (const [condition, code] of Object.entries(verb === "discovery" ? read : write)) {
      const conditionKey = condition as Parameters<typeof expected>[1];
      assert.equal(expected(verb, conditionKey), code);
      for (const candidate of codes) {
        const payload = verb === "discovery" ? discovery(candidate) : mutation(candidate);
        const run = () => new Trace().read(payload, verb, conditionKey);
        if (candidate === code) assert.doesNotThrow(run);
        else assert.throws(run, /outcome/);
      }
    }
  }
  assert.throws(() => expected("join", "exact"));
  assert.throws(() => expected("discovery", "admitted"));
  const a = start(1),
    b = start(6);
  b[1].payload = mutation("REFUSED_");
  assert.throws(() => compare("submission", a, b), /outcome/);
  a[1].payload = b[1].payload;
  assert.throws(() => compare("submission", a, b), /outcome/);
});

test("wire checks precede masking and preserve 43-character field values outside handle positions", () => {
  const code = "RECEIVED",
    receipt = handle(1);
  const bytes = Buffer.from(mutation(), "base64");
  for (const invalid of [
    encode({ receipt, code }),
    encode({ code, receipt, revision: 7 }),
    encode({ code, receipt: receipt.slice(1) }),
    encode({ code, receipt: "/".repeat(43) }),
    encode({ code, receipt: "a".repeat(43) }),
    Buffer.from(JSON.stringify({ code, receipt }).replace("{", '{"code":"RECEIVED",').padEnd(256)).toString("base64"),
    bytes.subarray(1).toString("base64"),
    Buffer.from(bytes).fill(9, 255).toString("base64"),
    Buffer.from(bytes).fill(255, 255).toString("base64"),
  ]) {
    assert.throws(() => new Trace().read(invalid, "start", "admitted"));
  }
  const named = (i: number) =>
    encode({ code: "MATCHED_", discovery: handle(8), candidates: [{ candidate: handle(9), name: handle(i), reason: "exact" }] }, 8192);
  assert.notEqual(new Trace().read(named(6), "discovery", "exact"), new Trace().read(named(7), "discovery", "exact"));
  assert.throws(() => new Trace().read(encode({ code: "NO_MATCH", discovery: handle(1), candidates: [{}] }, 8192), "discovery", "no-match"));
});

test("only random handles vary, with repetition preserved across reset, replay, second caller and follow-up", () => {
  const a = start(1),
    b = start(9);
  assert.deepEqual(compare("submission", a, b), [1002, 1002]);
  const replay = (arm: Sample[]) => [arm[0], arm[1], arm[1], arm[2]];
  assert.deepEqual(compare("replay", replay(a), replay(b)), [1002, 1002]);
  const bad = replay(a);
  bad[2] = sample(mutation("RECEIVED", 17));
  assert.throws(() => compare("replay", bad, replay(b)));
  assert.throws(() => compare("replay", bad, bad));
  const second = (arm: Sample[], seed: number) => [...arm, sample(mutation("RECEIVED", seed), 1005), sample(discovery("NO_MATCH", seed + 1))];
  assert.deepEqual(compare("second", second(a, 4), second(b, 12)), [1005, 1005]);
  assert.throws(() => compare("second", second(a, 2), second(b, 10)));
  const another = start(1);
  another[1] = sample(mutation("RECEIVED", 1));
  assert.throws(() => compare("submission", another, b), /differ/);
  assert.throws(() => compare("submission", a, []));
  for (const failure of [{ processingMs: 1000 }, { latencyMs: 999 }, { latencyMs: Infinity }, { missedDeadline: true }, { status: 201 }]) {
    const arm = start(0);
    Object.assign(arm[1], failure);
    assert.throws(() => compare("submission", arm, arm));
  }
});

test("one-based marginal ranks and strict paired interval boundaries", () => {
  const pairs = Array.from({ length: 1000 }, () => [1000, 1005] as const);
  assert.deepEqual(statistics(pairs), { median: 5, p95: 5, mean: 5, lower: 5, upper: 5, withinBounds: false });
  assert.equal(statistics(pairs.map(() => [1005, 1000])).withinBounds, false);
  assert.equal(statistics(pairs.map(() => [1000, 1004])).withinBounds, true);
  const mixed = statistics(pairs.map((_, i) => [1000, i < 500 ? 1000 : 1002]));
  assert.equal(mixed.median, 0);
  assert.equal(mixed.p95, 2);
  assert.equal(mixed.mean, 1);
  assert.ok(Math.abs(mixed.upper - 1 - 2.643522759642 / Math.sqrt(999)) < 1e-12);
  const tail = statistics(pairs.map((_, i) => [1000, i < 949 ? 1000 : 1011]));
  assert.equal(tail.p95, 11);
  assert.equal(tail.withinBounds, false);
  const sorted = statistics(pairs.map((_, i) => [i % 2 ? 1100 : 1000, i % 2 ? 1000 : 1100]));
  assert.equal(sorted.median, 0);
  assert.equal(sorted.p95, 0);
  assert.equal(sorted.withinBounds, false);
  assert.throws(() => statistics(pairs.slice(1)));
});

test("a missing pair or repeated trial cannot contribute to qualification", async () => {
  const first = JSON.stringify({ ...schedule().next().value, control: [start(1)[0], start(1)[2]], hidden: [start(6)[0], start(6)[2]] });
  async function* input(repeat: boolean) {
    yield first;
    if (repeat) yield first;
  }
  await assert.rejects(evaluate(input(false)), /Missing trial/);
  await assert.rejects(evaluate(input(true)), /schedule/);
});

test("direct CLI execution fails closed on an empty evidence stream", () => {
  const file = fileURLToPath(new URL("../experiments/initiative-qualification/check.ts", import.meta.url));
  const run = spawnSync(process.execPath, [file], { encoding: "utf8", input: "", windowsHide: true });
  assert.equal(run.status, 1);
  assert.match(run.stderr, /Missing trial/);
});

test("non-success responses still need dummy handles, and A1 never returns near-match targets", () => {
  const trace = new Trace();
  assert.throws(() => trace.read(encode({ code: "REFUSED_" }), "join", "denied"));
  assert.throws(() => trace.read(encode({ code: "RETRY___", candidates: [] }, 8192), "discovery", "unreliable"));
  const matched = (code: string, name: string) => encode({ code, discovery: handle(1), candidates: [{ candidate: handle(2), name, reason: "exact" }] }, 8192);
  assert.throws(() => trace.read(matched("AMBIG___", "Other"), "discovery", "ambiguous"));
  const max = "x".repeat(WORKSTREAM_NAME_LIMIT);
  assert.doesNotThrow(() => trace.read(matched("MATCHED_", max), "discovery", "exact"));
  assert.throws(() => trace.read(matched("MATCHED_", max + "x"), "discovery", "exact"));
});

// Manufactured records only. These exercise the parser at full cardinality,
// never the engine or any runtime qualification.
async function* records(mode: "complete" | "malformed" | "extra") {
  function arm(seed: number) {
    const [discovery1, submission, follow] = start(seed);
    return {
      discovery: [discovery1, follow],
      submission: [discovery1, submission, follow],
      replay: [discovery1, submission, submission, follow],
      second: [discovery1, submission, sample(discovery("NO_MATCH", seed + 3)), sample(mutation("RECEIVED", seed + 4)), follow],
    };
  }
  const control = arm(1),
    hidden = arm(17);
  const cache = new Map<string, string>();
  for (const row of schedule()) {
    const op = row.operation;
    if (!cache.has(op)) cache.set(op, JSON.stringify({ control: control[op], hidden: hidden[op] }).slice(1));
    yield JSON.stringify(row).slice(0, -1) + "," + cache.get(op);
  }
  for (const verb of verbs) {
    const observed = sample(verb === "discovery" ? discovery() : mutation());
    for (let index = 1; index <= 2500; index++) {
      if (mode === "malformed" && verb === "start" && index === 2500) observed.missedDeadline = true;
      yield JSON.stringify({ verb, index, workload: "maximum", sample: observed });
    }
  }
  if (mode === "extra") yield "{}";
}
test("all 12,000 manufactured pairs plus 10,000 workload records remain inconclusive, late failures reject the stream", async () => {
  const result = await evaluate(records("complete"));
  assert.equal(result.cases.length, 12);
  assert.equal(result.withinBounds, true);
  assert.equal(result.qualification, "inconclusive");
  await assert.rejects(evaluate(records("malformed")), /Missed deadline/);
  await assert.rejects(evaluate(records("extra")), /extra records/);
});
