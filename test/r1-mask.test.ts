import assert from "node:assert/strict";
import { test } from "node:test";
import { maskAnswer, scorerFile, shuffle } from "../experiments/delivery-experiment/evaluation/mask.ts";
import { RECEIVER_CITATION_INSTRUCTION } from "../experiments/delivery-experiment/protocol.ts";

const ref1 = "ctx-abcdefghijklmnopqrstuvwxyz.1";
const ref2 = "ctx-abcdefghijklmnopqrstuvwxyz.2";
const entries = [{ ref: ref1, source: "docs/a.md", revision: "rev-7", digest: "e".repeat(64) }];
const seed = `${"0".repeat(63)}1`;

test("R1 masking: citations take one common form, and a quote stays word for word (reading 2)", () => {
  const input = [
    `The cap is 3 [${ref1} "cap is 3"].`,
    `It was raised in [docs/b.md@abc123].`,
    `See [docs/c.md@?] and [docs/d.md@] and [docs/e.md@r2 "a quoted line"].`,
    `Unknown packet entry [${ref2}].`,
  ].join("\n");
  const m = maskAnswer(input, entries);
  assert.equal(
    m.output,
    [
      `The cap is 3 [docs/a.md@rev-7 "cap is 3"].`,
      `It was raised in [docs/b.md@abc123].`,
      `See [docs/c.md@?] and [docs/d.md@?] and [docs/e.md@r2 "a quoted line"].`,
      `Unknown packet entry [${ref2}@?].`,
    ].join("\n"),
  );
  assert.equal(m.input, input, "the input is kept");
  assert.deepEqual(
    m.rewrites.map((r) => r.kind),
    ["packet", "named", "other", "other", "named", "other"],
  );
  // Outside the citations' reference tokens, every character is the receiver's, in order.
  let rebuilt = m.output;
  for (const r of [...m.rewrites].reverse()) {
    const at = rebuilt.lastIndexOf(r.to);
    rebuilt = rebuilt.slice(0, at) + r.from + rebuilt.slice(at + r.to.length);
  }
  assert.equal(rebuilt, input);
});

test("R1 masking (finding 9): brackets that aren't citations are never changed", () => {
  const text = [
    "values[1.5] and arr[i@x] and x[1]@y and map[docs/a.md@r]",
    "- [x] done; [ ] open; a [link@site](https://example.com); [plain words here]; [1.5]; [v2.0]; [sic]; [TODO]",
    "[docs/a.md](https://example.com/a) and [docs/a.md][1] and values[docs/a.md] and [REC-12]: https://example.com",
  ].join("\n");
  const m = maskAnswer(text, entries);
  assert.equal(m.output, text);
  assert.deepEqual(m.rewrites, []);
});

test("R1 masking (review 2, finding 6): a standalone source becomes [source@?], in one common form", () => {
  const m = maskAnswer('See [docs/a.md] and [docs/a.md@?]. Also [notes/2026.md "a quote"], [README.md] and [REC-12].', entries);
  assert.equal(m.output, 'See [docs/a.md@?] and [docs/a.md@?]. Also [notes/2026.md@? "a quote"], [README.md@?] and [REC-12@?].');
  assert.deepEqual(
    m.rewrites.map((r) => r.kind),
    ["other", "other", "other", "other", "other"],
  );
  assert.equal(m.grammar, "r1-citations/3");
  // The receivers' shared instruction states the same syntax.
  assert.match(RECEIVER_CITATION_INSTRUCTION, /\[source@revision\]/);
  assert.match(RECEIVER_CITATION_INSTRUCTION, /\[source@\?\]/);
});

test("R1 masking (finding 9): every packet citation the engine recognizes is masked, including long multi-line quotes", () => {
  const quote = `${"word ".repeat(120)}\nand a second line`;
  const text = `Before x[${ref1} "${quote}"] after.`;
  const m = maskAnswer(text, entries);
  assert.equal(m.output, `Before x[docs/a.md@rev-7 "${quote}"] after.`);
  assert.equal(m.rewrites.length, 1);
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
