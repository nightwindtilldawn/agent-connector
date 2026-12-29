import { HANDOFF_LIMIT } from "../context-budget.ts";
import { toolResultText } from "../tool-text.ts";
import { foldEvidence } from "../evidence-terms.ts";

const WIDTH = 240;

/** One verbatim window of an already visible body. Terms use the same ASCII folding as SQLite lower(). */
export function preview(body: string, terms: readonly string[]): { excerpt: string; truncated: boolean; offset?: number } {
  const points = Array.from(body);
  if (points.length <= WIDTH) return { excerpt: body, truncated: false };
  const words = [...new Set(terms)].filter(Boolean).map((term) => ({ term, length: Array.from(term).length, start: -WIDTH }));
  let offset = 0;
  if (words.length) {
    const folded = foldEvidence(body);
    let units = 0;
    let best = 0;
    let span = Infinity;
    // For each possible right edge, the latest hit of each term yields the shortest span covering those terms.
    // Match in UTF-16 units, but keep positions and length in code points so cuts never split a surrogate pair.
    for (let end = 1; end <= points.length; end++) {
      units += points[end - 1].length;
      let first = end;
      let hits = 0;
      for (const word of words) {
        if (folded.endsWith(word.term, units)) word.start = end - word.length;
        if (word.start >= end - WIDTH) {
          hits++;
          first = Math.min(first, word.start);
        }
      }
      if (hits && (hits > best || (hits === best && end - first < span))) {
        best = hits;
        span = end - first;
        offset = Math.max(0, Math.min(points.length - WIDTH, first - Math.floor((WIDTH - span) / 2)));
      }
    }
  }
  return { excerpt: points.slice(offset, offset + WIDTH).join(""), truncated: true, ...(offset ? { offset } : {}) };
}

/** The store supplies at most ten rows. Charge the actual JSON, including the continuation at the last returned row. */
export function packPreview<T extends { revision: string }>(rows: T[], next: string | null): { rows: T[]; next: string | null } {
  if (!rows.length) return { rows: [], next: null };
  for (let count = rows.length; count > 0; count--) {
    const page = { rows: rows.slice(0, count), next: count === rows.length ? next : rows[count - 1].revision };
    if (Buffer.byteLength(toolResultText(page), "utf8") <= HANDOFF_LIMIT) return page;
  }
  throw new RangeError("Memory preview exceeds the context budget.");
}
