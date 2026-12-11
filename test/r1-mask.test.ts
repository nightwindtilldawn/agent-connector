import assert from "node:assert/strict";
import { test } from "node:test";
import { maskAnswer, scorerFile, shuffle } from "../experiments/delivery-experiment/evaluation/mask.ts";

const ref1 = "ctx-abcdefghijklmnopqrstuvwxyz.1";
const ref2 = "ctx-abcdefghijklmnopqrstuvwxyz.2";
const entries = [{ ref: ref1, source: "docs/a.md", revision: "rev-7", digest: "e".repeat(64) }];
const seed = "0".repeat(63) + "1";

test("R1 masking: the three citation forms, and nothing else changes", () => {
  const input = [
    `The cap is 3 [${ref1} "cap is 3"].`,
    `It was raised in [docs/b.md@abc123].`,
    `See [notes/2026-12-10.md] and [docs/c.md@?] and [docs/d.md@].`,
    `Unknown packet entry [${ref2}].`,
    `- [x] done; [ ] open; a [link](https://example.com); [plain words here].`,
  ].join("\n");
  const m = maskAnswer(input, entries);
  assert.equal(
    m.output,
    [
      `The cap is 3 [docs/a.md@rev-7].`,
      `It was raised in [docs/b.md@abc123].`,
      `See [notes/2026-12-10.md@?] and [docs/c.md@?] and [docs/d.md@?].`,
      `Unknown packet entry [${ref2}@?].`,
      `- [x] done; [ ] open; a [link](https://example.com); [plain words here].`,
    ].join("\n"),
  );
  assert.equal(m.input, input, "the input is kept");
  assert.deepEqual(
    m.rewrites.map((r) => r.kind),
    ["packet", "named", "other", "other", "other", "other"],
  );
  // Outside the citations, every character is the receiver's, in order.
  let rebuilt = m.output;
  for (const r of [...m.rewrites].reverse()) {
    const at = rebuilt.lastIndexOf(r.to);
    rebuilt = rebuilt.slice(0, at) + r.from + rebuilt.slice(at + r.to.length);
  }
  assert.equal(rebuilt, input);
});

test("R1 masking: a packet reference maps only through the delivery record, never inferred", () => {
  assert.equal(maskAnswer(`[${ref1}]`, []).output, `[${ref1}@?]`, "B, or a D receiver whose packet wasn't handed, has no entries");
});

test("R1 masking: shuffling is deterministic by its recorded seed, and the readers' file holds only ids and masked text", () => {
  const xs = Array.from({ length: 12 }, (_, i) => i);
  assert.deepEqual(shuffle(xs, seed), shuffle(xs, seed));
  assert.notDeepEqual(shuffle(xs, seed), shuffle(xs, "f".repeat(64)));
  assert.deepEqual(
    [...shuffle(xs, seed)].sort((a, b) => a - b),
    xs,
  );
  assert.throws(() => shuffle(xs, "short"));
  const f = scorerFile(
    [
      { case: 1, arm: "B", attempt: 1, text: "B answer [docs/a.md@1]", entries: [] },
      { case: 1, arm: "D", attempt: 1, text: `D answer [${ref1}]`, entries },
    ],
    seed,
  );
  assert.equal(f.seed, seed);
  for (const r of f.readers) assert.deepEqual(Object.keys(r).sort(), ["id", "text"]);
  assert.ok(f.readers.every((r) => !r.text.includes("ctx-")));
  assert.deepEqual(
    f.coordinator.map((c) => c.id),
    f.readers.map((r) => r.id),
  );
});
