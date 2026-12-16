import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import type { EvidenceRevision } from "../experiments/shared-memory-p0/evidence.ts";
import type { assemble } from "../experiments/shared-memory-p0/packet.ts";
import { compareRetrieval } from "../experiments/shared-memory-p1/retrieval.ts";
import { contextSelectorIds } from "../src/knowledge/context-selectors.ts";
import { contextText, type ContextDelivery } from "../src/tool-text.ts";

const request = {
  enrollment: "abc00000-0000-4000-8000-000000000001",
  unit: "abc00000-0000-4000-8000-000000000002",
  taskRevision: "1",
  budget: 2048,
};
const task = { at: 100, environment: "LOCAL", version: 1 };
const formats = ["tool", "push"] as const;
const methods = ["substring", "bm25", "candidate"] as const;
function row(id: string, body: string): EvidenceRevision {
  return { source: id, revision: id, body, digest: createHash("sha256").update(body).digest("hex"), visible: true, observedAt: 42 };
}
function typed(id: string, statement: string, value: string, padding = ""): EvidenceRevision {
  return {
    ...row(id, statement + padding),
    claims: [{ id, key: "mode", value, required: [[0, [...statement].length]], scope: { environment: "*", versions: "*", time: "*" } }],
  };
}
function compare(rows: EvidenceRevision[], query: string, delivery: ContextDelivery = "tool", budget = 2048) {
  const result = compareRetrieval({ rows }, task, { ...request, query, delivery, budget });
  assert.ok(result.state !== "ineligible");
  for (const method of methods) {
    const { packet, text, bytes }: ReturnType<typeof assemble> = result[method];
    assert.equal(text, contextText(packet, delivery));
    assert.equal(bytes, Buffer.byteLength(text));
    assert.ok(bytes <= budget);
  }
  return result;
}

test("P1 controls and proposed nominations share the existing automatic query gate", () => {
  const selectors = contextSelectorIds();
  for (const query of ["阀门", "A8", "冷却 A8", "the", " ", "a".repeat(2001)]) {
    assert.deepEqual(compareRetrieval({ rows: [row("x", "A8 阀门冷却")] }, task, { ...request, query, delivery: "push" }), { state: "ineligible" });
  }
  const rows = [row("x", "sensorValve blocked")];
  assert.throws(() => compare(rows, "sensorValve", "tool", 4097), /Invalid synthetic request/);
  assert.throws(() => compare(rows, "sensorValve", "push", 256), /Envelope/);
  assert.deepEqual(contextSelectorIds(), selectors);
});

test("P1 qualifiers cannot be dropped or manufactured by splitting a code name", () => {
  const rows = [row("x", "sensorValve A8 冷却"), row("n", "sensorValveExtra A80"), row("s", "sensor_Valve A8"), row("w", "sensorValve A8E")];
  const literal = compare(rows, "sensorValve A8");
  assert.deepEqual(literal.ids, ["x"]);
  assert.equal(literal.state, "selected");
  for (const query of ["sensorValve A7", "sensorValve NOT", "sensorValve not", "sensorValve 无效", "sensorValve a8", "sensorValve A80", "sensor_valve"]) {
    const result = compare(rows, query);
    assert.equal(result.reason, "no-match", query);
    assert.equal(result.candidate.packet.entries.length, 0);
  }
  for (const query of ["sensorValve !A8", "sensorValve (A8)", "sensorValve 冷", "sensorValve -legacy", "sensorValve?"]) {
    assert.equal(compare(rows, query).reason, "unsupported");
  }
  const longQuery = Array.from({ length: 20 }, (_, i) => "p" + i).join(" ");
  assert.equal(compare([row("all", longQuery)], longQuery + " NOT").reason, "term-limit");
});

test("P1 deterministic union preserves BM25 order and appends exact-only Han matches", () => {
  const rows = [row("a", "仪器温控器维护"), row("b", "温控器"), row("c", "温控器维护")];
  const result = compare(rows, "温控器维护");
  assert.deepEqual(result.ids, ["c", "a"]);
  assert.deepEqual(result, compare(rows, "温控器维护"));
  assert.equal(compare(rows, "温控器").state, "ambiguous");
  const ambiguous = compare([row("q", "E45 " + "x".repeat(2000)), row("e", "E45")], "E45");
  assert.equal(ambiguous.reason, "short-multiple");
  assert.deepEqual(ambiguous.candidate.packet.entries, []);
  const revised = { ...row("d", "updates"), source: "c", predecessor: "c" };
  assert.deepEqual(compare([revised, ...rows], "温控器维护").ids, ["a"]);
  const many = Array.from({ length: 2001 }, (_, i) => ({ ...row("hidden" + i, "温控器维护"), visible: false }));
  assert.deepEqual(compare([...many, ...rows], "温控器维护"), result);
});

test("P1 P0 closure still includes unranked visible opponents, or atomically skips the whole pair", () => {
  const a = typed("a", "resetBuffer stop", "stop");
  const b = typed("b", "Continue immediately", "go");
  const filler = Array.from({ length: 1999 }, (_, i) => row("f" + i, "unused"));
  for (const delivery of formats) {
    const result = compare([a, ...filler, b], "resetBuffer", delivery);
    assert.deepEqual(result.ids, ["a"]);
    assert.deepEqual(result.candidate.packet.unresolved, [["a", "b"]]);
    assert.deepEqual(
      result.candidate.packet.entries.map((e) => e.quote),
      [a.body, b.body],
    );
    assert.equal(compare([...filler, b, a], "resetBuffer", delivery).reason, "no-match");
    const short = compare([typed("a", "E45 stop", "stop"), typed("b", "E45 go", "go")], "E45", delivery);
    assert.equal(short.state, "selected");
    assert.deepEqual(short.candidate.packet.unresolved, [["a", "b"]]);
    const tooBig = compare([a, typed("b", "Continue " + "测".repeat(800), "go")], "resetBuffer", delivery);
    assert.equal(tooBig.reason, "not-packed");
    assert.deepEqual(tooBig.candidate.packet.entries, []);
  }
});

test("P1 matching short codes in an adjudicated pair share the surviving evidence group", () => {
  const a = typed("a", "E45 stop", "stop");
  const b = typed("b", "E45 go", "go");
  const decision = {
    id: "decision",
    visible: true,
    basis: ["r"],
    left: { revision: "a", claim: "a" },
    right: { revision: "b", claim: "b" },
    winner: "a",
    scope: { environment: "LOCAL", versions: "*", time: "*" },
  } as const;
  const basis = row("r", "Test decision");
  for (const delivery of formats) {
    const check = (rows: EvidenceRevision[]) => compareRetrieval({ rows, resolutions: [decision] }, task, { ...request, query: "E45", delivery });
    for (const rows of [
      [a, b, basis],
      [b, a, basis],
    ]) {
      const result = check(rows);
      assert.equal(result.state, "selected");
      assert.deepEqual(
        result.candidate.packet.entries.map((e) => e.revision),
        ["a"],
      );
      assert.equal(check([...rows, row("c", "E45 independent")]).state, "ambiguous");
    }
  }
});

test("P1 check rendered anchors at original token boundaries and per independent group", () => {
  // A cut after E70 in E700 is not a valid replacement for E70 later in the original.
  const statement = "sensorValve " + "🌡".repeat(64) + " E700 ";
  const long = typed("a", statement.slice(0, 12), "on", statement.slice(12) + "x".repeat(2500) + " E70");
  const intact = row("ok", "sensorValve E70");
  for (const delivery of formats) {
    const missing = compare([long, intact], "sensorValve E70", delivery);
    assert.ok(missing.bm25.packet.entries.some((e) => e.truncated && e.quote.endsWith("E70")));
    assert.equal(missing.reason, "lost-qualifier");
    assert.deepEqual(missing.candidate.packet.entries, []);
    const expanded = compare([long], "sensorValve E70", delivery, 4096);
    assert.equal(expanded.state, "selected");
    assert.equal(expanded.candidate.packet.entries[0].quote, long.body);
  }
});

// Falsification set in a fresh domain. These labels are authored test inputs, never given to the retriever.
const probes = [
  row("older", "passiveProbeBackup MODE_CACHED A80 E45"),
  row("other", "activeProbe MODE_CACHE2 A8 E45"),
  row("primary", "天文台传感器需要降温 passiveProbe MODE_CACHE A8"),
  row("restore", "Recover passive probes using maintenance mode."),
  row("different", "Cooling mode was retired. Heating has a permit."),
];
const positives: [string, string][] = [
  ["传感器需要", "primary"],
  ["passiveProbe", "primary"],
  ["MODE_CACHE", "primary"],
  ["passiveProbe A8", "primary"],
  ["降温 MODE_CACHE", "primary"],
  ["天文台 A8", "primary"],
  ["activeProbe", "other"],
  ["recover probes", "restore"],
  ["passiveprobe", "primary"],
  ["maintenance-mode", "restore"],
];
// The last query intentionally challenges bag-of-words matching across unrelated statements.
const negatives = ["activeProbe A80", "activeProbe 降温", "MODE_CACHE A80", "天文台 A7", "E45", "passiveProbe NOT", "cooling permit"];
test("P1 fixed bilingual stress set at 2048 bytes per packet, separately by renderer", (t) => {
  for (const delivery of formats) {
    const counters = () => ({ first: 0, delivered: 0, negativeNonempty: 0 });
    const totals = { substring: counters(), bm25: counters(), candidate: counters() };
    for (const [query, label] of [...positives, ...negatives.map((q) => [q, ""])]) {
      const result = compare(probes, query, delivery);
      if (query === "cooling permit") assert.deepEqual(result.ids, ["different"]);
      if (query === "maintenance-mode") assert.equal(result.reason, "unsupported");
      for (const method of methods) {
        const entries = result[method].packet.entries;
        if (!label) totals[method].negativeNonempty += Number(entries.length > 0);
        else {
          totals[method].first += Number(entries[0]?.revision === label);
          totals[method].delivered += Number(entries.some((e) => e.revision === label));
        }
      }
    }
    t.diagnostic(JSON.stringify({ delivery, totals }));
    assert.deepEqual(totals, {
      substring: { first: 5, delivered: 10, negativeNonempty: 7 },
      bm25: { first: 8, delivered: 8, negativeNonempty: 6 },
      candidate: { first: 9, delivered: 9, negativeNonempty: 1 },
    });
  }
});
