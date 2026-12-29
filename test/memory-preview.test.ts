import assert from "node:assert/strict";
import test from "node:test";
import { HANDOFF_LIMIT } from "../src/context-budget.ts";
import { evidenceTerms } from "../src/evidence-terms.ts";
import { packPreview, preview } from "../src/knowledge/memory-preview.ts";

test("compact previews preserve short bodies and use the prefix when browsing or when there are no hits", () => {
  const prefix = "🧭".repeat(240);
  assert.deepEqual(preview(prefix, ["🧭"]), { excerpt: prefix, truncated: false });
  for (const terms of [[], ["absent"], ["🧭"]]) {
    assert.deepEqual(preview(prefix + "extra", terms), { excerpt: prefix, truncated: true });
  }
});

test("compact search centers distant Unicode hits, with offsets measured in code points", () => {
  const body = "😀".repeat(350) + "NEEDLE🧭山" + "é".repeat(180);
  const hit = preview(body, evidenceTerms("needle🧭山", "all"));
  assert.deepEqual(hit, { excerpt: "😀".repeat(116) + "NEEDLE🧭山" + "é".repeat(116), offset: 234, truncated: true });
  assert.equal(
    Array.from(body)
      .slice(hit.offset, hit.offset! + 240)
      .join(""),
    hit.excerpt,
  );
  assert.equal(preview(body, ["É"]).offset, undefined);
});

test("distinct terms outweigh repeated hits, including when the complete span fits exactly", () => {
  const body = "alpha ".repeat(90) + "alpha" + ".".repeat(231) + "BETA";
  assert.deepEqual(preview(body, ["alpha", "alpha", "beta"]), { excerpt: body.slice(-240), offset: 540, truncated: true });
  const near = "a".repeat(300) + "bcd" + ".".repeat(150);
  assert.ok(preview(near, ["abc", "bcd"]).excerpt.includes("abcd"));
});

const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value, null, 2), "utf8");

test("compact pages count UTF-8, escaped content and the cursor down to the last byte", () => {
  const row = { revision: "r", excerpt: '屏😀"\\\n' };
  const page = { rows: [row], next: "r" };
  row.excerpt += "x".repeat(HANDOFF_LIMIT - bytes(page));
  assert.equal(bytes(page), 4096);
  assert.deepEqual(packPreview(page.rows, page.next), page);
  assert.throws(() => packPreview(page.rows, "rr"), RangeError);
  assert.throws(() => packPreview([{ ...row, excerpt: row.excerpt + "x" }, { revision: "s" }], page.next), RangeError);
});

test("compact paging returns complete prefixes and resumes without skips, repeats or a phantom last page", () => {
  const rows = Array.from({ length: 10 }, (_, i) => ({ revision: "rev-" + i, author: "山".repeat(512), excerpt: "🌠".repeat(240) }));
  const expected = rows.slice();
  for (const [i, row] of rows.entries()) {
    const page = packPreview(rows.slice(i), null);
    assert.deepEqual(page.rows, [row]);
    assert.equal(page.next, i === rows.length - 1 ? null : row.revision);
    assert.ok(bytes(page) <= HANDOFF_LIMIT);
  }
  assert.deepEqual(rows, expected);
  assert.deepEqual(packPreview([], null), { rows: [], next: null });
  assert.deepEqual(packPreview(rows.slice(0, 2), "rev-1"), { rows: [rows[0]], next: "rev-0" });
});
