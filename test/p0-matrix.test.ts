import assert from "node:assert/strict";
import { test } from "node:test";
import { matrix } from "../experiments/shared-memory-p0/matrix.ts";

for (const selector of ["substring-v1", "fts5-bm25-v1"])
  for (const delivery of ["tool", "push"] as const)
    for (const budget of [2048, 4096] as const)
      test(`P0 serialized acceptance | ${selector} ${delivery} ${budget}`, () => {
        const rows = matrix(selector, delivery, budget);
        const cases = new Set(rows.filter((r) => r.budget === budget).map((r) => r.id));
        assert.deepEqual([...cases].sort(), "A01 P01 P02 P03 P04 P05 R01 R02 R03 R04 V01 V02 V03 V04 V05 V06 V07 V08 V09".split(" "));
        assert.equal(new Set(rows.map((r) => JSON.stringify([r.id, r.variant]))).size, rows.length);
        for (const row of rows) {
          assert.equal(row.selector, selector);
          assert.equal(row.delivery, delivery);
          assert.match(row.input, /^[0-9a-f]{64}$/);
          assert.match(row.output, /^[0-9a-f]{64}$/);
        }
      });
