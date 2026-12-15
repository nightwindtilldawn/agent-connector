// Offline P1 diagnostic only. No grants, selector registration, rendering, or model delivery.
import { contextSelector, type VisibleRevision } from "../../src/knowledge/context-selectors.ts";
import { CONTEXT_LIMITS, contextTerms } from "../../src/knowledge/task-reads.ts";
import type { PreparedEvidence } from "./evidence.ts";

export interface Shortlist {
  ids: string[];
  bytes: number;
  skippedForSize: number;
}
export interface LexicalComparison {
  scanned: number;
  // Null means no eligible automatic query terms. An empty shortlist denotes a valid query.
  substring: Shortlist | null;
  bm25: Shortlist | null;
  literal: Shortlist | "unsupported" | "ambiguous";
}

// Shared diagnostic cost only: a JSON array of complete revision IDs and bodies.
// Do not compare these bytes with real packet costs or use this list for delivery.
function shortlist(rows: readonly VisibleRevision[], budget: number, topK: number): Shortlist {
  const result: Shortlist = { ids: [], bytes: 2, skippedForSize: 0 };
  for (const { revision, body } of rows) {
    const extra = Buffer.byteLength(JSON.stringify({ revision, body })) + Number(result.ids.length > 0);
    if (result.bytes + extra > budget) {
      result.skippedForSize++;
      continue;
    }
    result.ids.push(revision);
    result.bytes += extra;
    if (result.ids.length === topK) break;
  }
  return result;
}

const han = /^\p{Script=Han}+$/u;
const identifier = /^[A-Za-z][A-Za-z0-9]*(?:_[A-Za-z0-9]+)*$/;
function diagnostic(rows: readonly VisibleRevision[], query: string, budget: number, topK: number): LexicalComparison["literal"] {
  const terms = [...new Set(query.trim().split(/\s+/u))];
  if (terms.length > CONTEXT_LIMITS.terms) return "unsupported";
  const literals: string[] = [],
    names: string[] = [];
  for (const term of terms) {
    if (han.test(term) && [...term].length >= 2) literals.push(term);
    else if (identifier.test(term) && /_|[a-z][A-Z]|[A-Za-z][0-9]/.test(term)) names.push(term);
    else return "unsupported"; // Never quietly throw away an unrecognised qualifier.
  }
  const matches = rows.filter(({ body }) => {
    if (!literals.every((phrase) => body.includes(phrase))) return false;
    if (!names.length) return true;
    const tokens = new Set(body.match(/[A-Za-z0-9_]+/g));
    return names.every((name) => tokens.has(name));
  });
  // Ambiguity must be checked before the size and hit cutoffs, not just among the surviving hits.
  if (terms.length === 1 && [...terms[0]].length === 2 && matches.length > 1) return "ambiguous";
  return shortlist(matches, budget, topK);
}

export function compareLexical(projected: Pick<PreparedEvidence, "visible">, query: string, budget = 2048, topK = 3): LexicalComparison {
  if (
    !query.trim() ||
    query.length > CONTEXT_LIMITS.query ||
    !Number.isSafeInteger(topK) ||
    topK < 1 ||
    topK > CONTEXT_LIMITS.entries ||
    !Number.isSafeInteger(budget) ||
    budget < CONTEXT_LIMITS.minBudget ||
    budget > CONTEXT_LIMITS.maxBudget
  )
    throw new Error("Invalid diagnostic limits or query");
  const rows = projected.visible.filter((row) => row.visible).slice(0, CONTEXT_LIMITS.scan);
  const terms = contextTerms(query);
  const baseline = (id: string) =>
    terms.length
      ? shortlist(
          contextSelector(id)!
            .rank(rows, terms)
            .map((hit) => hit.revision),
          budget,
          topK,
        )
      : null;
  return {
    scanned: rows.length,
    substring: baseline("substring-v1"),
    bm25: baseline("fts5-bm25-v1"),
    literal: diagnostic(rows, query, budget, topK),
  };
}
