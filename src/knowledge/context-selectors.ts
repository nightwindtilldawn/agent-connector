import { DatabaseSync } from "node:sqlite";

/**
 * Context selectors (docs/retrieval-and-citations.md §5). A selector ranks the unit's visible revisions for its query
 * and says where to cut a quote that doesn't fit. Packing, the entry limit and the exact model-visible text stay in
 * one shared packer. A selector sees only the visible set, already bounded, so it can't rank what the unit can't see.
 */
export interface VisibleRevision {
  source: string;
  revision: string;
  digest: string;
  body: string;
  observedAt: number;
}
export interface RankedCandidate {
  revision: VisibleRevision;
  /** The first code point of the quote when only `length` code points of the body fit. */
  window(length: number): number;
}
export interface ContextSelector {
  readonly id: string;
  /** `visible` is newest first; `terms` are the query's distinct terms, already normalized by `contextTerms`. */
  rank(visible: readonly VisibleRevision[], terms: readonly string[]): RankedCandidate[];
}

const prefix = () => 0;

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
      .map(({ revision }) => ({ revision, window: prefix }));
  },
});

/** Folded as FTS5's unicode61 tokenizer with remove_diacritics 2 folds: lower case, combining marks removed. */
const fold = (word: string) => word.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();

/** The body's words as code-point ranges, each marked if it is a query term. */
function words(points: readonly string[], terms: ReadonlySet<string>) {
  const found: Array<{ start: number; end: number; hit: boolean }> = [];
  let start = -1;
  for (let i = 0; i <= points.length; i++) {
    const inWord = i < points.length && /[\p{L}\p{N}\p{M}]/u.test(points[i]);
    if (inWord && start < 0) start = i;
    if (!inWord && start >= 0) {
      found.push({ start, end: i, hit: terms.has(fold(points.slice(start, i).join(""))) });
      start = -1;
    }
  }
  return found;
}

/**
 * The window of `length` code points with the most query-term words wholly inside it; ties go to the earliest. Windows
 * start at the body's start or at a word, kept inside the body.
 */
export function bestWindow(body: string, terms: readonly string[]): (length: number) => number {
  const points = [...body];
  const found = words(points, new Set(terms.map(fold)));
  return (length) => {
    if (length >= points.length) return 0;
    const last = points.length - length;
    let best = 0;
    let most = -1;
    for (const start of [0, ...found.map((w) => Math.min(w.start, last))]) {
      const hits = found.filter((w) => w.hit && w.start >= start && w.end <= start + length).length;
      if (hits > most || (hits === most && start < best)) {
        best = start;
        most = hits;
      }
    }
    return best;
  };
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
      const rows = db.prepare("SELECT rowid,bm25(visible) AS score FROM visible WHERE visible MATCH ?").all(match) as Array<{
        rowid: number;
        score: number;
      }>;
      // Lower bm25 is better; ties go to the newer revision, then the revision id.
      return rows
        .map((row) => ({ recency: Number(row.rowid) - 1, score: Number(row.score) }))
        .sort(
          (a, b) =>
            a.score - b.score ||
            a.recency - b.recency ||
            (visible[a.recency].revision < visible[b.recency].revision ? -1 : visible[a.recency].revision > visible[b.recency].revision ? 1 : 0),
        )
        .map(({ recency }) => ({ revision: visible[recency], window: bestWindow(visible[recency].body, terms) }));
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
