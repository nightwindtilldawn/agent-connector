import { DatabaseSync } from "node:sqlite";

/**
 * Context selectors (docs/retrieval-and-citations.md §5). A selector ranks the unit's visible revisions for its query
 * and marks where the query matched in each. Packing, quote windows, the entry limit and the exact model-visible text
 * stay in one shared packer. A selector sees only the visible set, already bounded, so it can't rank what the unit
 * can't see.
 */
export interface VisibleRevision {
  source: string;
  revision: string;
  digest: string;
  body: string;
  observedAt: number;
}
/** A code-point span [start, end) of the body. */
export type Span = readonly [number, number];
export interface RankedCandidate {
  revision: VisibleRevision;
  /** Where the query matched, as sorted, non-overlapping code-point spans. A quote that is cut keeps the most of them. */
  hits: readonly Span[];
}
export interface ContextSelector {
  readonly id: string;
  /** `visible` is newest first; `terms` are the query's distinct terms, already normalized by `contextTerms`. */
  rank(visible: readonly VisibleRevision[], terms: readonly string[]): RankedCandidate[];
}

/** Today's selection, unchanged: distinct query terms found as substrings, newest first on a tie, the prefix as the quote. */
const substringV1: ContextSelector = Object.freeze({
  id: "substring-v1",
  rank(visible: readonly VisibleRevision[], terms: readonly string[]) {
    return visible
      .map((revision, recency) => {
        const body = revision.body.toLowerCase();
        return { revision, recency, score: terms.filter((t) => body.includes(t)).length };
      })
      .filter((r) => r.score > 0)
      .sort((a, b) => b.score - a.score || a.recency - b.recency)
      .map(({ revision }) => ({ revision, hits: [] }));
  },
});

const OPEN = "\u0001";
const CLOSE = "\u0002";
/**
 * The spans FTS5's own tokenizer matched, read from its `highlight()` markers. Owner text never holds control
 * characters other than tab and line breaks (curation refuses them), so the markers can't collide with the body.
 */
export function markedSpans(marked: string): Span[] {
  const spans: Span[] = [];
  let at = 0;
  let open = -1;
  for (const point of marked) {
    if (point === OPEN) open = at;
    else if (point === CLOSE) {
      if (open >= 0 && at > open) spans.push([open, at]);
      open = -1;
    } else at++;
  }
  return spans;
}

/**
 * FTS5's native bm25 over a private in-memory index of the visible set, built for this selection and discarded with it:
 * its statistics are those of what the unit may see. Terms are quoted as phrases, so no query syntax reaches FTS5.
 */
const fts5Bm25V1: ContextSelector = Object.freeze({
  id: "fts5-bm25-v1",
  rank(visible: readonly VisibleRevision[], terms: readonly string[]) {
    if (visible.length === 0 || terms.length === 0) return [];
    const db = new DatabaseSync(":memory:");
    try {
      db.exec("CREATE VIRTUAL TABLE visible USING fts5(body, tokenize='unicode61 remove_diacritics 2')");
      const insert = db.prepare("INSERT INTO visible(rowid,body) VALUES (?,?)");
      db.exec("BEGIN");
      for (const [i, r] of visible.entries()) insert.run(i + 1, r.body);
      db.exec("COMMIT");
      const match = terms.map((t) => `"${t.replaceAll('"', '""')}"`).join(" OR ");
      const rows = db
        .prepare("SELECT rowid,bm25(visible) AS score,highlight(visible,0,char(1),char(2)) AS marked FROM visible WHERE visible MATCH ?")
        .all(match) as Array<{ rowid: number; score: number; marked: string }>;
      // Lower bm25 is better; ties go to the later observation, then the lower revision id.
      return rows
        .map((row) => ({ revision: visible[Number(row.rowid) - 1], score: Number(row.score), hits: markedSpans(String(row.marked)) }))
        .sort(
          (a, b) =>
            a.score - b.score ||
            b.revision.observedAt - a.revision.observedAt ||
            (a.revision.revision < b.revision.revision ? -1 : a.revision.revision > b.revision.revision ? 1 : 0),
        )
        .map(({ revision, hits }) => ({ revision, hits }));
    } finally {
      db.close();
    }
  },
});

const SELECTORS: ReadonlyMap<string, ContextSelector> = new Map([substringV1, fts5Bm25V1].map((s) => [s.id, s]));
/** The selector a grant names by default. */
export const DEFAULT_CONTEXT_SELECTOR = substringV1.id;
export const contextSelector = (id: string): ContextSelector | undefined => SELECTORS.get(id);
export const contextSelectorIds = (): string[] => [...SELECTORS.keys()];

/** How many spans lie wholly inside [start, end): spans are sorted and non-overlapping, so it's an index range. */
export function spansWithin(spans: readonly Span[], start: number, end: number): number {
  let lo = 0,
    hi = spans.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (spans[mid][0] < start) lo = mid + 1;
    else hi = mid;
  }
  const first = lo;
  lo = 0;
  hi = spans.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (spans[mid][1] <= end) lo = mid + 1;
    else hi = mid;
  }
  return Math.max(0, lo - first);
}
