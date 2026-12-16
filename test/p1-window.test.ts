import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import type { EvidenceRevision } from "../experiments/shared-memory-p0/evidence.ts";
import { assemble } from "../experiments/shared-memory-p0/packet.ts";
import { compareWindows, stratified } from "../experiments/shared-memory-p1/window.ts";
import { CONTEXT_LIMITS } from "../src/knowledge/task-reads.ts";
import { contextText, type ContextDelivery } from "../src/tool-text.ts";

const task = { at: 5000 };
const base = {
  enrollment: "abc00000-0000-4000-8000-000000000001",
  unit: "abc00000-0000-4000-8000-000000000002",
  taskRevision: "1",
};
const revision = (p: number) => "bbb00000-0000-4000-8000-" + String(p).padStart(12, "0");
function row(position: number, body: string): EvidenceRevision {
  const source = "aaa00000-0000-4000-8000-" + String(position).padStart(12, "0");
  return { source, revision: revision(position), body, digest: createHash("sha256").update(body).digest("hex"), visible: true, observedAt: task.at - position };
}
const ledger = Array.from({ length: 4000 }, (_, i) => row(i + 1, "routine observation"));

test("P1 positional sampling stays ordered and bounded even with uneven strata", () => {
  assert.equal(CONTEXT_LIMITS.scan, 2000);
  for (const size of [0, 17, 1999, 2000, 2001, 2493, 4000, 10001]) {
    const rows = Array.from({ length: size }, (_, i) => i + 1);
    const sample = stratified(rows);
    assert.deepEqual(sample, stratified(rows));
    assert.equal(sample.length, Math.min(size, 2000));
    assert.deepEqual(sample.slice(0, 1000), rows.slice(0, 1000));
    if (size <= 2000) {
      assert.deepEqual(sample, rows);
      continue;
    }
    const boundary = (k: number) => 1000 + Math.floor((k * (size - 1000)) / 1000);
    for (let i = 0; i < 1000; i++) {
      const stratum = rows.slice(boundary(i), boundary(i + 1));
      assert.equal(sample[1000 + i], stratum[Math.floor(stratum.length / 2)]);
    }
  }
});

function check(rows: EvidenceRevision[], query: string, selector: string, delivery: ContextDelivery, budget = 2048) {
  const request = { ...base, query, selector, delivery, budget };
  const pair = compareWindows({ rows }, task, request);
  const control = assemble({ rows }, task, request);
  assert.equal(pair.newest.text, control.text);
  assert.equal(pair.newest.seedCount, control.seedCount);
  for (const arm of Object.values(pair)) {
    assert.equal(arm.scanned, 2000);
    assert.equal(arm.text, contextText(arm.packet, delivery));
    assert.equal(arm.bytes, Buffer.byteLength(arm.text));
    assert.ok(arm.bytes <= budget);
  }
  return pair;
}

// One-based target positions. Score each required revision in the final packet.
const probes: [string, number[]][] = [
  ["sunrise", [3, 1000, 1001]],
  ["meridian", [1002, 1998, 2000]],
  ["sunset", [2001, 2002, 3000]],
  ["midnight", [3001, 3999, 4000]],
  ["clouds forecast", [5]],
  ["winds outlook", [6]],
];
test("P1 equal scans trade recent coverage for older hits and can introduce competing matches", (t) => {
  const rows = ledger.slice();
  for (const [query, targets] of probes) {
    for (const p of targets) rows[p - 1] = row(p, query.split(" ")[0] + " observed");
  }
  // These forecasts match both terms. Only the cloud forecasts fall on sampling positions.
  for (let p = 2100; p < 2118; p += 3) {
    rows[p - 1] = row(p, "clouds forecast");
    rows[p] = row(p + 1, "winds outlook");
  }
  for (const selector of ["substring-v1", "fts5-bm25-v1"]) {
    for (const delivery of ["tool", "push"] as const) {
      for (const budget of [2048, 4096]) {
        const kept: number[] = [],
          gained: number[] = [],
          lost: number[] = [],
          missed: number[] = [];
        for (const [query, targets] of probes) {
          const pair = check(rows, query, selector, delivery, budget);
          if (query === "clouds forecast") {
            assert.equal(pair.stratified.nominations.length, 7);
            assert.ok(pair.stratified.nominations.includes(revision(5)));
            if (budget === 2048) assert.ok(pair.stratified.skipped.capacity > 0);
          }
          if (query === "winds outlook") assert.deepEqual(pair.stratified.nominations, [revision(6)]);
          for (const p of targets) {
            const hit = (arm: typeof pair.newest) => arm.packet.entries.some((e) => e.revision === revision(p));
            if (hit(pair.newest)) (hit(pair.stratified) ? kept : lost).push(p);
            else (hit(pair.stratified) ? gained : missed).push(p);
          }
        }
        t.diagnostic(
          JSON.stringify({
            selector,
            delivery,
            budget,
            scannedPerArm: 2000,
            newest: kept.length + lost.length,
            stratified: kept.length + gained.length,
            gained,
            lost,
          }),
        );
        assert.deepEqual(kept, budget === 2048 ? [3, 1000, 1002, 1998, 6] : [3, 1000, 1002, 1998, 5, 6]);
        assert.deepEqual(gained, [2001, 3000, 3999]);
        assert.deepEqual(lost, budget === 2048 ? [1001, 2000, 5] : [1001, 2000]);
        assert.deepEqual(missed, [2002, 3001, 4000]);
      }
    }
  }
});

const claimId = (p: number) => "ccc00000-0000-4000-8000-" + String(p).padStart(12, "0");
function claim(p: number, key: string, body: string, unknown = false): EvidenceRevision {
  const scope = unknown ? {} : ({ environment: "*", versions: "*", time: "*" } as const);
  return { ...row(p, body), claims: [{ id: claimId(p), value: body, key, scope, required: [[0, body.length]] }] };
}
test("P1 sample follows visibility and correction projection, P0 checks unknown scope and unsampled opponents", () => {
  const rows = ledger.slice();
  rows[2000] = claim(2001, "status", "beacon disabled");
  rows[2003] = claim(2004, "timing", "beacon delayed");
  rows[3997] = claim(3998, "timing", "immediate", true);
  rows[3999] = claim(4000, "status", "enabled");
  rows[0] = { ...rows[0], predecessor: revision(4001) };
  rows.splice(1, 0, { ...row(1, "beacon"), revision: revision(4001) }, { ...row(0, "beacon"), visible: false });
  for (const selector of ["substring-v1", "fts5-bm25-v1"]) {
    for (const delivery of ["tool", "push"] as const) {
      const pair = check(rows, "beacon", selector, delivery);
      assert.deepEqual(pair.newest.nominations, []);
      assert.deepEqual(pair.stratified.nominations, [revision(2001), revision(2004)]);
      assert.equal(pair.stratified.skipped.unknown, 1);
      assert.deepEqual(
        pair.stratified.packet.entries.map((e) => e.revision),
        [revision(2001), revision(4000)],
      );
      assert.deepEqual(pair.stratified.packet.unresolved, [[claimId(2001), claimId(4000)]]);
    }
  }
});

test("P1 three-way dispute with two unsampled opponents is delivered together or withheld together", (t) => {
  const rows = ledger.slice();
  rows[0] = claim(1, "signal", "lighthouse steady");
  rows[3997] = claim(3998, "signal", "flashing");
  rows[3999] = claim(4000, "signal", "dark");
  const sampled = stratified(rows);
  assert.ok(!sampled.includes(rows[3997]) && !sampled.includes(rows[3999]));
  for (const selector of ["substring-v1", "fts5-bm25-v1"]) {
    for (const delivery of ["tool", "push"] as const) {
      for (const budget of [2048, 4096]) {
        const pair = check(rows, "lighthouse", selector, delivery, budget);
        assert.equal(pair.newest.text, pair.stratified.text);
        t.diagnostic(JSON.stringify({ selector, delivery, budget, bytes: pair.newest.bytes, entries: pair.newest.packet.entries.length }));
        for (const arm of Object.values(pair)) {
          assert.deepEqual(arm.nominations, [revision(1)]);
          assert.equal(arm.skipped.capacity, budget === 2048 ? 1 : 0);
          assert.deepEqual(
            arm.packet.entries.map((e) => e.revision),
            budget === 2048 ? [] : [1, 3998, 4000].map(revision),
          );
          assert.deepEqual(
            arm.packet.unresolved,
            budget === 2048
              ? []
              : [
                  [claimId(1), claimId(3998)],
                  [claimId(1), claimId(4000)],
                  [claimId(3998), claimId(4000)],
                ],
          );
          assert.equal(Boolean(arm.packet.caution), budget === 4096);
        }
      }
    }
  }
});
