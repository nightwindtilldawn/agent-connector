import assert from "node:assert/strict";
import { test } from "node:test";
import { maskAnswer, scorerFile, shuffle, sourceInventory } from "../experiments/delivery-experiment/evaluation/mask.ts";
import { RECEIVER_CITATION_INSTRUCTION } from "../experiments/delivery-experiment/protocol.ts";

const ref1 = "ctx-abcdefghijklmnopqrstuvwxyz.1";
const ref2 = "ctx-abcdefghijklmnopqrstuvwxyz.2";
const entries = [{ ref: ref1, source: "docs/a.md", revision: "rev-7", digest: "e".repeat(64) }];
const seed = `${"0".repeat(63)}1`;
// A synthetic case packet's file list. No real case material is used.
const inv = sourceInventory(1, ["README", ".gitignore", "docs/a.md", "docs/notes", "notes/2026.md"]);
const empty = sourceInventory(1, []);

test("R1 masking: citations take one common form, and a quote stays word for word (reading 2)", () => {
  const input = [
    `The cap is 3 [${ref1} "cap is 3"].`,
    `It was raised in [docs/b.md@abc123].`,
    `See [docs/c.md@?] and [docs/d.md@] and [docs/e.md@r2 "a quoted line"].`,
    `Unknown packet entry [${ref2}].`,
  ].join("\n");
  const m = maskAnswer(input, entries, inv);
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
    "- [x] done; [ ] open; a [link@site](https://example.com); [plain words here]; [1.5]; [v2.0]; [sic]; [TODO]; [and/or]",
    "[docs/a.md](https://example.com/a) and [docs/a.md][1] and values[docs/a.md]; [1/2] and [24/7]",
    "[README]: https://example.com",
    "   [docs/a.md]: https://example.com/a",
    "1. [X] checked; [e.g. this]",
  ].join("\n");
  const m = maskAnswer(text, entries, inv);
  assert.equal(m.output, text);
  assert.deepEqual(m.rewrites, []);
});

test("R1 masking (review 3, finding 1): UUIDs, case paths, extensionless names and dotfiles take one common form", () => {
  const id = "12345678-1234-4abc-8abc-123456789abc";
  // The verdict's examples: each pair is the same incomplete citation, and must mask identically.
  for (const [a, b] of [
    [`[${id}]`, `[${id}@]`],
    [`[${id.toUpperCase()}]`, `[${id.toUpperCase()}@?]`],
    ["[README]", "[README@?]"],
    ["[.gitignore]", "[.gitignore@]"],
    ["[docs/a.md]", "[docs/a.md@?]"],
    ["[docs/notes]", "[docs/notes@?]"],
  ])
    assert.equal(maskAnswer(a, [], inv).output, maskAnswer(b, [], inv).output, a);
  assert.equal(maskAnswer(`[${id}]`, [], inv).output, `[${id}@?]`);
  assert.equal(maskAnswer(`[${id}@${id}]`, [], inv).output, `[${id}@${id}]`, "a named revision is kept, never inferred");
  // Case-independent forms need no inventory: UUIDs, file-like paths and names.
  for (const x of [id, "src/a-b/c.ts", "README.md", ".gitignore", "notes/2026.md", "docs/.env"])
    assert.equal(maskAnswer(`[${x}]`, [], empty).output, `[${x}@?]`, x);
  // Ambiguous single words count only when the case's inventory names them; it is the same for both arms.
  assert.equal(maskAnswer("[README]", [], empty).output, "[README]");
  assert.equal(maskAnswer("[README]", [], inv).output, "[README@?]");
  assert.equal(maskAnswer("[notes]", [], inv).output, "[notes@?]", "the last segment of docs/notes");
  // Quotes stay verbatim.
  assert.equal(maskAnswer('[README "the first line"]', [], inv).output, '[README@? "the first line"]');
  // A list item may start with a citation; only the [x] checkbox is excluded.
  assert.equal(maskAnswer("- [docs/a.md] says so", [], inv).output, "- [docs/a.md@?] says so");
  assert.equal(maskAnswer("- [x] done", [], sourceInventory(1, ["x"])).output, "- [x] done");
  // The shared instruction states the syntax; the grammar is version 8; the inventory is mechanical and validated.
  assert.equal(maskAnswer("", [], inv).grammar, "r1-citations/8");
  assert.match(RECEIVER_CITATION_INSTRUCTION, /\[source@revision\]/);
  assert.match(RECEIVER_CITATION_INSTRUCTION, /\[source@\?\]/);
  assert.throws(() => sourceInventory(1, ["../escape"]));
  assert.throws(() => maskAnswer("[README]", [], undefined as never), /inventory/);
});

test("R1 masking (review 4, finding 3): ambiguous paths need the inventory; only a line-start bracket is a link definition", () => {
  // The verdict's examples, with an inventory naming neither numeric path.
  assert.equal(maskAnswer("Checks [1/2] completed.", [], inv).output, "Checks [1/2] completed.");
  assert.equal(maskAnswer("The service runs [24/7].", [], inv).output, "The service runs [24/7].");
  assert.equal(maskAnswer("See [README]: it requires a restart.", [], inv).output, "See [README@?]: it requires a restart.");
  // Inventoried, the same forms are citations.
  const numeric = sourceInventory(1, ["1/2", "24/7"]);
  assert.equal(maskAnswer("Checks [1/2] completed.", [], numeric).output, "Checks [1/2@?] completed.");
  assert.equal(maskAnswer("The service runs [24/7].", [], numeric).output, "The service runs [24/7@?].");
  // An extensionless slash path is ambiguous: a citation only when inventoried.
  assert.equal(maskAnswer("[src/a-b/c]", [], empty).output, "[src/a-b/c]");
  assert.equal(maskAnswer("[docs/notes]", [], inv).output, "[docs/notes@?]");
  // Real link reference definitions, at the start of a line, are left alone; so are named ones.
  assert.equal(maskAnswer("[README]: https://example.com", [], inv).output, "[README]: https://example.com");
  assert.equal(maskAnswer("Intro\n  [docs/a.md@r1]: https://example.com", [], inv).output, "Intro\n  [docs/a.md@r1]: https://example.com");
  assert.equal(
    maskAnswer("    [README]: indented four spaces is code, not a definition", [], inv).output,
    "    [README@?]: indented four spaces is code, not a definition",
  );
});

test("R1 masking (review 5, finding 2): only a whole CommonMark reference-definition line is a definition", () => {
  // The verdict's pair: prose at the start of a line is masked exactly as it is mid-line.
  assert.equal(maskAnswer("[README]: it requires a restart.", [], inv).output, "[README@?]: it requires a restart.");
  assert.equal(maskAnswer("See [README]: it requires a restart.", [], inv).output, "See [README@?]: it requires a restart.");
  assert.equal(maskAnswer("Intro\n[README]: it requires a restart.", [], inv).output, "Intro\n[README@?]: it requires a restart.");
  // Real definitions stay unchanged.
  for (const line of [
    "[ref]: https://x.y",
    '[ref]: <a b> "t"',
    "[README]: https://example.com",
    "   [docs/a.md]: ./docs/a.md 'The A doc'",
    "[README]: <>",
    "[README]: https://example.com (Title)  ",
    "Intro\n  [docs/a.md@r1]: https://example.com\nMore",
  ])
    assert.equal(maskAnswer(line, [], inv).output, line, line);
  // Not definitions: more than three spaces, an unquoted title, or text after the title.
  assert.equal(maskAnswer("    [README]: x", [], inv).output, "    [README@?]: x");
  assert.equal(maskAnswer("[README]: see the docs", [], inv).output, "[README@?]: see the docs");
  assert.equal(maskAnswer('[README]: x "t" more', [], inv).output, '[README@?]: x "t" more');
});

test("R1 masking (finding 9): every packet citation the engine recognizes is masked, including long multi-line quotes", () => {
  const quote = `${"word ".repeat(120)}\nand a second line`;
  const text = `Before x[${ref1} "${quote}"] after.`;
  const m = maskAnswer(text, entries, inv);
  assert.equal(m.output, `Before x[docs/a.md@rev-7 "${quote}"] after.`);
  assert.equal(m.rewrites.length, 1);
});

test("R1 masking: a packet reference maps only through the delivery record, never inferred", () => {
  assert.equal(maskAnswer(`[${ref1}]`, [], inv).output, `[${ref1}@?]`, "B, or a D receiver whose packet wasn't handed, has no entries");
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
    { 1: inv },
  );
  assert.equal(f.seed, seed);
  assert.throws(() => scorerFile([{ case: 2, arm: "B", attempt: 1, text: "", entries: [] }], seed, { 1: inv }), /inventory for case 2/);
  assert.throws(() => scorerFile([{ case: 1, arm: "B", attempt: 1, text: "", entries: [] }], seed, { 1: sourceInventory(2, []) }), /inventory/);
  for (const r of f.readers) assert.deepEqual(Object.keys(r).sort(), ["id", "text"]);
  assert.ok(f.readers.every((r) => !r.text.includes("ctx-")));
  assert.deepEqual(
    f.coordinator.map((c) => c.id),
    f.readers.map((r) => r.id),
  );
});

test("R1 masking (review 6): definitions are recognized across line terminators and with escaped title quotes", () => {
  // The verdict's CRLF reproduction: the definition stays a definition, and the answer's bytes are kept.
  for (const eol of ["\r\n", "\r", "\n"]) {
    const answer = `[Read it][docs/a.md]${eol}${eol}[docs/a.md]: /guide${eol}`;
    assert.equal(maskAnswer(answer, [], inv).output, answer, JSON.stringify(eol));
  }
  // Prose after a CRLF is still masked, with the terminator kept.
  assert.equal(maskAnswer("Intro\r\n[README]: it requires a restart.", [], inv).output, "Intro\r\n[README@?]: it requires a restart.");
  // Escapes in the title, the destination and the label.
  for (const line of ['[README]: /x "say \\"hi\\""', "[README]: /x 'it\\'s'", "[README]: /x (a \\) b)", "[README]: <a\\>b>", "[re\\]f]: /x/[README]"])
    assert.equal(maskAnswer(line, [], inv).output, line, line);
});

test("R1 masking (GitHub review of b5096b3): nothing on a definition line changes, and checkboxes follow every line terminator", () => {
  // The destination and the title belong to the definition, whether or not the label is inventoried.
  for (const line of [
    "[docs/a.md]: /guide/[README]",
    '[help]: /guide "See [docs/a.md]"',
    "[help]: /guide 'See [docs/a.md@r1]'",
    "[help]: <a [README] b> (Also [docs/notes])",
    "[help]: [docs/a.md]",
    `[help]: /guide '[README "x"]'`,
  ])
    for (const eol of ["\n", "\r\n", "\r"]) {
      const answer = `Intro${eol}${eol}${line}${eol}`;
      assert.equal(maskAnswer(answer, [], inv).output, answer, JSON.stringify(answer));
      // The lines around it are still masked.
      assert.equal(maskAnswer(`[README]${eol}${line}${eol}[README]`, [], inv).output, `[README@?]${eol}${line}${eol}[README@?]`);
    }
  // The engine recognizes a packet entry reference anywhere, so it is still masked there.
  assert.equal(maskAnswer(`[help]: /guide "See [${ref1}] and [README]"`, entries, inv).output, '[help]: /guide "See [docs/a.md@rev-7] and [README]"');
  // Not definitions: an unquoted title, an unescaped bracket in the label, a blank label, a footnote.
  assert.equal(maskAnswer("[help]: see [README]", [], inv).output, "[help]: see [README@?]");
  assert.equal(maskAnswer("[see [README]: /x", [], inv).output, "[see [README@?]: /x");
  assert.equal(maskAnswer("[ ]: [README]", [], inv).output, "[ ]: [README@?]");
  assert.equal(maskAnswer("[^1]: [docs/a.md]", [], inv).output, "[^1]: [docs/a.md@?]");
  // Checkboxes, after every terminator; a citation elsewhere on the line is still one.
  const x = sourceInventory(1, ["x"]);
  for (const eol of ["\n", "\r\n", "\r"]) assert.equal(maskAnswer(`Intro${eol}- [x] done, see [x]`, [], x).output, `Intro${eol}- [x] done, see [x@?]`);
});

test("R1 masking: a citation inside a bracket that isn't one is still masked, and a citation's own quote is kept", () => {
  assert.equal(maskAnswer('[aside "see [docs/a.md]"]', [], inv).output, '[aside "see [docs/a.md@?]"]');
  assert.equal(maskAnswer(`[aside "see [${ref1}]"]`, entries, inv).output, '[aside "see [docs/a.md@rev-7]"]');
  assert.equal(maskAnswer('[README "see [docs/a.md]"]', [], inv).output, '[README@? "see [docs/a.md]"]');
});
