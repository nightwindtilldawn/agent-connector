// Deterministic synthetic traces. Only generated material may be used here.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { contextRef } from "../../src/knowledge/task-reads.ts";
import { PUSHED_CONTEXT_FRAME, type ContextDelivery } from "../../src/tool-text.ts";
import type { EvidenceManifest, EvidenceRevision, EvidenceTask } from "./evidence.ts";
import { assemble, type PacketRequest } from "./packet.ts";
import { validityCases } from "./validity-cases.ts";

const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const uuid = (i: number) => "00000000-0000-4000-8000-" + String(i).padStart(12, "0");
const scope = { environment: "HOSTED", versions: "*", time: "*" } as const;
const task = { environment: "HOSTED", version: 1, at: 1760000000000 };

function row(i: number, body: string, spans: [number, number][] = [[0, [...body].length]]): EvidenceRevision {
  const id = String(i);
  return {
    visible: true,
    source: uuid(i),
    revision: uuid(i),
    observedAt: task.at,
    body,
    digest: sha(body),
    claims: [{ id, key: "weather.limit", value: id, required: spans, scope }],
  };
}

function observe(id: string, variant: string, manifest: EvidenceManifest, context: EvidenceTask, request: PacketRequest) {
  const result = assemble(manifest, context, request);
  const { text, packet, bytes, proof, seedCount, skipped } = result;
  const prefix = request.delivery === "push" ? PUSHED_CONTEXT_FRAME + "\n\n" : "";
  assert.ok(text.startsWith(prefix));
  assert.deepEqual(JSON.parse(text.slice(prefix.length)), packet);
  assert.equal(Buffer.byteLength(text), bytes);
  assert.ok(bytes <= request.budget);
  const quotes = packet.entries.map((entry, i) => {
    const original = manifest.rows.find((r) => r.visible && r.revision === entry.revision);
    assert.ok(original);
    assert.equal(entry.ref, contextRef(request.unit, i + 1));
    assert.equal(entry.digest, original.digest);
    const points = [...original.body];
    const start = entry.start ?? 0;
    const end = entry.end ?? points.length;
    assert.equal(entry.quote, points.slice(start, end).join(""));
    for (const claim of original.claims ?? []) for (const [a, b] of claim.required) assert.ok(start <= a && b <= end);
    return { revision: entry.revision, start, end, assessment: entry.assessment };
  });
  const trace = {
    id,
    variant,
    selector: request.selector,
    delivery: request.delivery,
    budget: request.budget,
    input: sha(JSON.stringify([manifest, context, request])),
    proof,
    seedCount,
    skipped,
    quotes,
    unresolved: packet.unresolved,
    bytes,
    output: sha(text),
  };
  return { result, trace };
}

export function matrix(selector: string, delivery: ContextDelivery, budget: 2048 | 4096) {
  const request = { unit: uuid(10001), enrollment: uuid(10002), taskRevision: "r1", query: "polling", selector, delivery, budget };
  const traces: ReturnType<typeof observe>["trace"][] = [];
  function run(id: string, variant: string, manifest: EvidenceManifest, context: EvidenceTask, cap: number = budget) {
    const { result, trace } = observe(id, variant, manifest, context, { ...request, budget: cap });
    traces.push(trace);
    return result;
  }
  validityCases(selector, run);
  const enabled = row(1, "Weather v1 polling limit enabled. Note x");
  const disabled = row(2, "Weather v1 polling limit disabled. Note x" + "测".repeat(310));
  const late = row(3, "Polling limit disabled. " + "测".repeat(640) + " ONLY HOSTED");
  const phrase = 'NOT polling on "snow" 🌨️.\nExcept \\local.';
  const end = 1500 + [...phrase].length;
  const escaped = row(4, "测".repeat(1500) + phrase + "z".repeat(1000), [
    [1500, 1503],
    [end - 7, end],
  ]);
  const mixed = row(5, "Polling log. Limit disabled.");
  mixed.claims = [
    { id: "log", key: "log", value: "yes", scope, required: [[0, 12]] },
    { ...mixed.claims![0], required: [[13, 28]] },
  ];
  for (const [id, rows] of [
    ["P01", [disabled, enabled]],
    ["P02", [enabled, late]],
    ["P03", [escaped]],
    ["P04", [mixed, enabled]],
  ] as const) {
    const manifest = { rows: [...rows] };
    const check = (variant: string, cap: number, expected: boolean) => {
      const result = run(id, variant, manifest, task, cap);
      assert.equal(result.packet.entries.length, expected ? rows.length : 0);
      assert.equal(result.packet.unresolved.length, expected ? rows.length - 1 : 0);
      if (!expected) assert.equal(result.skipped.capacity, 1);
      if (expected && id === "P03") assert.ok(result.packet.entries[0].quote.includes(phrase));
    };
    // These cases each have a single indivisible group. At the wider budget the
    // first, second and fourth are full-only. The third cannot expand even there.
    const wide = assemble(manifest, task, { ...request, budget: 4096 });
    assert.equal(wide.packet.entries.length, rows.length);
    const edge = wide.bytes;
    check("fixed", budget, budget >= edge);
    if (budget === 4096) {
      check("below", edge - 1, false);
      check("exact", edge, true);
      check("above", edge + 1, true);
    }
  }
  const broken = row(6, "Limit disabled.", [[0, 900]]);
  const bad = run("P05", "span", { rows: [enabled, broken] }, task);
  assert.equal(bad.skipped.incomplete, 1);
  assert.equal(bad.packet.entries.length, 0);
  const crowded = run("P05", "limit", { rows: [enabled, ...Array.from({ length: 257 }, (_, i) => row(i + 20, "Limit disabled."))] }, task);
  assert.equal(crowded.skipped.incomplete, 1);
  assert.equal(crowded.packet.entries.length, 0);
  assert.throws(() => run("P05", "invalid view", { rows: [enabled, { ...broken, digest: "wrong" }] }, task), /Invalid visible evidence/);
  const unavailable = {
    ...broken,
    get body(): string {
      throw new Error("Synthetic materialization failure");
    },
  };
  assert.throws(() => run("P05", "failed materialization", { rows: [enabled, unavailable] }, task), /Synthetic materialization failure/);
  return traces;
}
if (import.meta.main) {
  const traces = [];
  for (const selector of ["substring-v1", "fts5-bm25-v1"])
    for (const delivery of ["tool", "push"] as const) for (const budget of [2048, 4096] as const) traces.push(...matrix(selector, delivery, budget));
  console.log(JSON.stringify({ schema: "synthetic-matrix/1", node: process.version, traces }, null, 2));
}
