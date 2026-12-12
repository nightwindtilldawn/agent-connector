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
    "",
    "[docs/a.md](https://example.com/a) and [docs/a.md][1] and values[docs/a.md]; [1/2] and [24/7]",
    "1. [X] checked; [e.g. this]",
    "",
    "[1]: https://example.com",
    "   [docs/notes]: https://example.com/a",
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
  // The shared instruction states the syntax; the grammar is version 9; the inventory is mechanical and validated.
  assert.equal(maskAnswer("", [], inv).grammar, "r1-citations/9");
  assert.match(RECEIVER_CITATION_INSTRUCTION, /\[source@revision\]/);
  assert.match(RECEIVER_CITATION_INSTRUCTION, /\[source@\?\]/);
  assert.throws(() => sourceInventory(1, ["../escape"]));
  assert.throws(() => maskAnswer("[README]", [], undefined as never), /inventory/);
});

test("R1 masking (review 4, finding 3): ambiguous paths need the inventory; only a definition is one", () => {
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
  assert.equal(maskAnswer("Intro\n\n  [docs/a.md@]: https://example.com", [], inv).output, "Intro\n\n  [docs/a.md@]: https://example.com");
  const code = "    [README]: indented four spaces is code, not a definition";
  assert.equal(maskAnswer(code, [], inv).output, code);
});

test("R1 masking (review 5, finding 2): only a CommonMark reference definition is a definition", () => {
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
    "Intro\n\n  [docs/a.md@]: https://example.com\nMore",
    // Over several lines.
    "[README]:\n  /guide\n  'See [docs/a.md]'",
  ])
    assert.equal(maskAnswer(line, [], inv).output, line, line);
  // Not definitions: inside a paragraph, an unquoted title, or text after the title.
  assert.equal(maskAnswer("Intro\n[README]: x", [], inv).output, "Intro\n[README@?]: x");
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
      assert.equal(maskAnswer(`[README]${eol}${eol}${line}${eol}[README]`, [], inv).output, `[README@?]${eol}${eol}${line}${eol}[README@?]`);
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

test("R1 masking (review of 81feb9b): the answer's Markdown structure decides what is prose", () => {
  const same = (text: string) => assert.equal(maskAnswer(text, [], inv).output, text, text);
  const masks = (from: string, to: string) => assert.equal(maskAnswer(from, [], inv).output, to, from);
  // A link's destination and title, inline or by reference, and what stands in angle brackets.
  same('[guide](/x/[README] "See [docs/a.md]")');
  same("[guide](</x/[README] y> '[docs/a.md]')");
  same("![docs/a.md](x.png) and ![see [README]](y.png)");
  same("<https://x.y/[README]> and https://x.y/[docs/a.md]");
  // Literal code, in spans and blocks.
  same("Set `[server.tls]` and ``[docs/a.md] ` [README]``.");
  for (const eol of ["\n", "\r\n", "\r"]) same(["```toml", "[server.tls]", "[README]", "```"].join(eol));
  same("~~~\n[docs/a.md]\nunclosed to the end");
  same("- item\n\n      [docs/a.md]");
  same('Text <b title="[README]">x</b> and <!-- [docs/a.md] -->.');
  // Shortcut, collapsed and full reference links, where the answer defines the label.
  same("See [docs/a.md], [README][] and [this][docs/a.md].\n\n[docs/a.md]: /a\n[README]: /r");
  // Without a definition, the same brackets are prose.
  masks("See [docs/a.md][b] and [docs/a.md](not a destination).", "See [docs/a.md@?][b] and [docs/a.md@?](not a destination).");
  // A label longer than 999 characters isn't one.
  const long = "a".repeat(1000);
  masks(`[${long}]: /x/[README]`, `[${long}]: /x/[README@?]`);
  same(`[${"a".repeat(999)}]: /x/[README]`);
  // A link's text is prose, and so are headings, lists, quotes, tables, emphasis and footnotes.
  masks("[see [docs/a.md]](/x)", "[see [docs/a.md@?]](/x)");
  masks(
    "# A [README]\n> - *so [docs/a.md]*\n\n| a | b |\n|---|---|\n| [README] | ~~[docs/a.md]~~ |",
    "# A [README@?]\n> - *so [docs/a.md@?]*\n\n| a | b |\n|---|---|\n| [README@?] | ~~[docs/a.md@?]~~ |",
  );
  masks("Yes[^1].\n\n[^1]: From [docs/a.md].", "Yes[^1].\n\n[^1]: From [docs/a.md@?].");
  // A quoted list's checkbox.
  assert.equal(maskAnswer("> - [x] done [x]", [], sourceInventory(1, ["x"])).output, "> - [x] done [x@?]");
  // Adjacent citations; an address-like source and revision; code inside a citation's quote.
  masks("Both [docs/a.md][README][docs/notes@3].", "Both [docs/a.md@?][README@?][docs/notes@3].");
  masks("From [docs/a.md@] and [README@v1.example] and [docs/a.md@].", "From [docs/a.md@?] and [README@v1.example] and [docs/a.md@?].");
  masks('[docs/a.md "set `cap` to 3"]', '[docs/a.md@? "set `cap` to 3"]');
  // Escaped brackets are literal text; an escaped backslash escapes nothing.
  same("\\[docs/a.md] and [docs/a.md@\\]");
  masks("\\\\[docs/a.md]", "\\\\[docs/a.md@?]");
  // Packet entries are masked wherever the engine counts them.
  assert.equal(maskAnswer(`\`[${ref1}]\` and [x](/y "[${ref1}]")`, entries, inv).output, '`[docs/a.md@rev-7]` and [x](/y "[docs/a.md@rev-7]")');
});

test("R1 masking (review of 81feb9b): offsets are the original answer's, and every other character is kept", () => {
  for (const lead of ["", "\uFEFF", "🙂é\u0301 ", "\t", "a\0b "]) {
    const text = `${lead}🙂 [docs/a.md]  \t\r\n\r\n\`[docs/a.md]\` ✓ [README "é🙂"]\u00a0\u2028 end \r`;
    const m = maskAnswer(text, [], inv);
    const at = text.indexOf("[docs/a.md]");
    if (lead !== "\t")
      assert.equal(m.output, text.slice(0, at) + "[docs/a.md@?]" + text.slice(at + 11).replace("[README ", "[README@? "), JSON.stringify(lead));
    // Undoing the rewrites, at their own offsets, gives the answer back exactly.
    let out = "",
      from = 0;
    for (const r of m.rewrites) {
      assert.equal(text.slice(r.at, r.at + r.from.length), r.from);
      out += text.slice(from, r.at) + r.to;
      from = r.at + r.from.length;
    }
    assert.equal(out + text.slice(from), m.output);
  }
});

test("R1 masking (review of e821767): quotes, checkboxes, HTML code, footnote labels and depth", () => {
  const mask = (text: string, inventory = inv) => maskAnswer(text, entries, inventory).output;
  // A packet entry inside another citation's quote is still rewritten; nothing else in the quote is.
  assert.equal(
    mask(`[README "see [${ref1}] and [docs/notes]"] [${ref1} "x [${ref2}]"]`),
    `[README@? "see [docs/a.md@rev-7] and [docs/notes]"] [docs/a.md@rev-7 "x [${ref2}@?]"]`,
  );
  // A checkbox, whatever follows it.
  const x = sourceInventory(1, ["x", "README"]);
  for (const after of ["**Done**", "`done`", "[done](/x)", "![d](/x)", "*done*", "~~done~~", "<b>done</b>", "done"])
    for (const item of ["-", "2.", "> -", "- -"]) assert.equal(mask(`${item} [x] ${after} [README]`, x), `${item} [x] ${after} [README@?]`, item + after);
  // HTML code elements, inline and over blocks; an unclosed one, and other elements, hide nothing.
  for (const tag of ["code", "kbd", "samp", "tt", "pre", "CODE"])
    assert.equal(mask(`Set <${tag} class="a">[server.tls]</${tag}> in [docs/a.md].`), `Set <${tag} class="a">[server.tls]</${tag}> in [docs/a.md@?].`);
  assert.equal(mask("A <code>\n\n[server.tls]\n\n</code> [README]"), "A <code>\n\n[server.tls]\n\n</code> [README@?]");
  assert.equal(mask("A <code>[README]"), "A <code>[README@?]");
  assert.equal(mask("A <codec>[README]</codec> <b>[README]</b>"), "A <codec>[README@?]</codec> <b>[README@?]</b>");
  // Footnote labels keep their association.
  assert.equal(mask("Result[^team@].\n\n[^team@]: [README]"), "Result[^team@].\n\n[^team@]: [README@?]");
  // Deep nesting is an answer like any other.
  for (const deep of [">".repeat(10_000), "- ".repeat(300)]) assert.equal(mask(`${deep} [README]`), `${deep} [README@?]`);
});

test("R1 masking (review of 52ab795): a name the case doesn't have is a source only with a real file extension", () => {
  const none = sourceInventory(1, []);
  const mask = (text: string, inventory = none) => maskAnswer(text, [], inventory).output;
  for (const prose of [
    "The policy check calls [IO.Path]::IsPathRooted($base) before combining paths [docs/a.md@r7].",
    ...["[IO.File]::ReadAllText", "[cs]::new", "[a.cs]::new()"],
    ...["[v2.x]", "[v1.2.x]", "[0..n-1]", "[1..n]", "[a..b]", "[1.5]", "[v2.0]", "[2.x/3.x]", "[24/7]", "[and/or]"],
    ...["[Node.js]", "[console.log]", "[process.env]", "[server.tls]", "[System.IO]", "[e.g.]", "[example.com]", "[.NET]", "[...]"],
  ])
    assert.equal(mask(prose), prose);
  for (const file of ["docs/a.md", "a.TS", "src/b.js", "logs/x.log", "pkg.v2.json", "src/.env", ".gitignore"]) assert.equal(mask(`[${file}]`), `[${file}@?]`);
  // The case's own files, and their extensions, always count.
  const own = sourceInventory(1, ["app/Node.js", "data/x.parquet", "v2.x", "rel/1.5"]);
  for (const file of ["Node.js", "v2.x", "1.5", "other.parquet"]) assert.equal(mask(`[${file}]`, own), `[${file}@?]`);
  assert.equal(mask("[2.5]", own), "[2.5]", "a numeric ending is never an extension");
});
