import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import type { EvidenceRevision, EvidenceManifest, Claim } from "../experiments/shared-memory-p0/evidence.ts";
import { assemble, hasSlots, type PacketRequest } from "../experiments/shared-memory-p0/packet.ts";
import { contextRef } from "../src/knowledge/task-reads.ts";

const uuid = (i: number) => "00000000-0000-4000-8000-" + String(i).padStart(12, "0");
const task = { environment: "LOCAL", at: 1760000000000, version: 1 };
const scope = { environment: "LOCAL", versions: "*", time: "*" } as const;
const claim = (id: string, key: string, end: number): Claim => ({ id, key, value: id, scope, required: [[0, end]] });
function row(i: number, body: string, claims: Claim[] = []): EvidenceRevision {
  return { visible: true, source: uuid(i), revision: uuid(i), observedAt: task.at, body, claims, digest: createHash("sha256").update(body).digest("hex") };
}
const on = row(1, "Polling enabled locally.", [claim("on", "limit", 24)]);
const off = row(2, "Refresh disabled locally.", [claim("off", "limit", 25)]);
const extra = row(3, "Polling logs kept one day.", [claim("log", "retention", 26)]);
const hidden = { ...off, visible: false };
const filler = Array.from({ length: 2000 }, (_, i) => row(i + 10, "Calendar entry " + i));
const request: PacketRequest = {
  query: "polling",
  selector: "substring-v1",
  delivery: "tool",
  unit: uuid(10001),
  enrollment: uuid(10002),
  budget: 2048,
  taskRevision: "r1",
};
for (const selector of ["substring-v1", "fts5-bm25-v1"])
  for (const delivery of ["tool", "push"] as const) {
    const run = (rows: EvidenceRevision[], budget: number, changes: Partial<EvidenceManifest> = {}) =>
      assemble({ rows, ...changes }, task, { ...request, selector, delivery, budget });
    const label = selector + " " + delivery;
    for (const budget of [2048, 4096]) {
      test("P0 V01–04 R01–04 A01 " + label + " " + budget, (t) => {
        const expected = run([on], budget);
        assert.equal(expected.packet.entries[0].quote, on.body);
        assert.equal(expected.packet.entries.length, 1);
        const absent = run([on, ...filler.map((r) => ({ ...r, visible: false })), hidden], budget);
        assert.deepEqual(absent, expected);
        assert.equal(run([off], budget).packet.entries.length, 0);
        const both = run([on, off], budget);
        assert.equal(both.seedCount, 1);
        assert.deepEqual(both.packet.unresolved, [["off", "on"]]);
        assert.ok(both.packet.caution);
        assert.equal(both.packet.entries.length, 2);
        for (const n of [1998, 1999]) {
          const shifted = run([on, ...filler.slice(0, n), off], budget);
          assert.equal(shifted.text, both.text);
        }
        const outside = run([...filler, on, off], budget);
        assert.equal(outside.seedCount, 0);
        assert.equal(outside.packet.entries.length, 0);
        const reverse = row(2, "Polling disabled locally.", off.claims?.slice());
        assert.equal(run([reverse, on], budget).text, run([on, reverse], budget).text);
        const hosted = row(2, "Polling disabled on HOSTED.", [{ ...claim("off", "limit", 27), scope: { ...scope, environment: "HOSTED" } }]);
        assert.equal(run([hosted, on], budget).text, expected.text);
        const unknown = row(2, off.body, [{ ...claim("off", "limit", 25), scope: { versions: "*", time: "*" } }]);
        assert.equal(run([on, unknown], budget).packet.entries.length, 0);
        t.diagnostic("UTF-8 bytes for disputed pair: " + both.bytes);
      });
      test("P0 P02 P03 P04 " + label + " " + budget + " preserve all qualifiers, offsets and group closure", () => {
        const long = "Polling enabled " + "测".repeat(680) + " ONLY LOCAL";
        const text = row(4, long, [
          {
            ...claim("a", "weather", 15),
            required: [
              [0, 15],
              [long.length - "ONLY LOCAL".length, long.length],
            ],
          },
        ]);
        const other = run([text, extra], budget);
        assert.ok(other.packet.entries.some((e) => e.revision === extra.revision));
        const hit = other.packet.entries.find((e) => e.revision === text.revision);
        if (budget === 2048) assert.equal(hit, undefined);
        else assert.ok(hit?.quote.includes("ONLY LOCAL"));
        const phrase = 'NOT polling on "snow" 🌨️.\nExcept \\local.';
        const body = "测".repeat(1800) + phrase + "z".repeat(500);
        const x = row(5, body, [
          {
            ...claim("snow", "schedule", 1),
            required: [
              [1800, 1803],
              [1800 + [...phrase].length - 7, 1800 + [...phrase].length],
            ],
          },
        ]);
        const result = run([x], budget);
        const e = result.packet.entries[0];
        assert.equal(e.truncated, true);
        assert.ok(e.quote.includes(phrase));
        assert.equal(e.quote, [...body].slice(e.start, e.end).join(""));
        assert.ok([...e.quote].length >= 80);
        assert.equal(Buffer.byteLength(result.text), result.bytes);
        assert.ok(result.bytes <= budget);
        const mixed = row(6, "Polling log. Refresh enabled. " + "x".repeat(100), [
          claim("log", "logs", 12),
          { ...claim("on", "limit", 2), required: [[13, 29]] },
        ]);
        const padded = run([mixed, off], budget);
        assert.equal(padded.packet.entries.length, 2);
        assert.deepEqual(padded.packet.unresolved, [["off", "on"]]);
        const entry = padded.packet.entries.find((e) => e.revision === mixed.revision)!;
        assert.ok(entry.quote.includes("Refresh enabled."));
        assert.ok(entry.assessment !== "unverified");
        assert.deepEqual(entry.assessment.find((c) => c.id === "on")?.sourceSpans, [[13, 29]]);
      });
      test("P0 P05 V09 " + label + " " + budget + " invalid spans and unannotated text", () => {
        const bad = row(9, off.body, [claim("bad", "limit", 500)]);
        assert.equal(run([on, bad], budget).packet.entries.length, 0);
        const prose = row(8, "Polling guidance " + "x".repeat(3900));
        assert.equal(run([prose], budget).packet.entries.length, 0);
        assert.equal(run([row(8, "Polling guidance")], budget).packet.entries[0].assessment, "unverified");
      });
    }
    test("P0 V03 P01 " + label + " exact complete-group byte boundary with rollback", () => {
      const wide = run([on, off], 4096);
      assert.equal(wide.packet.entries.length, 2);
      const edge = wide.bytes;
      assert.equal(run([on, off], edge - 1).packet.entries.length, 0);
      for (const b of [edge, edge + 1]) assert.equal(run([on, off], b).text, wide.text);
      const fallback = run([on, off, extra], edge - 1);
      assert.equal(fallback.packet.entries.length, 1);
      assert.equal(fallback.packet.entries[0].revision, extra.revision);
      assert.equal(fallback.packet.entries[0].ref, contextRef(request.unit, 1));
      assert.deepEqual(fallback.packet.unresolved, []);
      assert.equal(fallback.packet.caution, undefined);
    });
  }
test("P0 P04 separate slot boundary and malformed nominations", () => {
  assert.equal(hasSlots(9, 2), false);
  assert.equal(hasSlots(8, 2), true);
  assert.throws(() => assemble({ rows: [hidden] }, task, { ...request, nominations: [hidden.revision] }));
  assert.throws(() => assemble({ rows: [on] }, task, { ...request, query: "轮询" }));
  assert.throws(() => assemble({ rows: [on] }, task, { ...request, budget: 4097 }));
});
