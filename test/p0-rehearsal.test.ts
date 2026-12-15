import { measure } from "../experiments/shared-memory-p0/measure.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { rehearse } from "../experiments/shared-memory-p0/rehearsal.ts";

for (const delivery of ["push", "tool"] as const)
  test("P0 dry assignment and common source access " + delivery, () => {
    const result = rehearse(delivery);
    assert.deepEqual(rehearse(delivery), result);
    const { runs } = result;
    assert.equal(runs.length, 36);
    const groups = Map.groupBy(runs, (r) => r.caseId);
    assert.equal(groups.size, 12);
    for (const assigned of groups.values()) {
      const [a, h, d] = ["A", "H", "D"].map((arm) => assigned.find((r) => r.arm === arm)!);
      assert.equal(a.bytes, 0);
      assert.equal(a.packetDigest, null);
      assert.equal(a.receiverDigest, h.receiverDigest);
      assert.equal(a.receiverDigest, d.receiverDigest);
      for (const r of [h, d]) assert.ok(r.bytes > 0 && r.bytes <= 2048);
      if (a.sourceCount > 2000) {
        assert.equal(d.entries, 0);
        assert.equal(h.entries, 1);
      }
    }
    for (const arm of ["H", "D"]) {
      assert.equal(runs.filter((r) => r.arm === arm && r.disputes === 1).length, 1);
      assert.ok(runs.some((r) => r.arm === arm && !r.entries));
    }
  });

test("P0 optional timing fixture reads both sides across the rank window in one recheck", () => {
  const result = measure(2001, 1);
  assert.equal(result.count, 2001);
  assert.ok(result.transactionRecheckMs.p50 <= result.fullViewDoubleReadMs.p50);
});
