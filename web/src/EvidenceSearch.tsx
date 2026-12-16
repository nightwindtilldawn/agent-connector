import { useEffect, useState } from "react";
import type { EvidencePage } from "../../src/api-types.ts";
import { api } from "./api.ts";
import { watchQuery } from "./watchQuery.ts";
import { evidenceTerms, foldEvidence, MAX_EVIDENCE_TERMS, type EvidenceMatch } from "../../src/evidence-terms.ts";

// Keep the complete, unchanged quote available below a match-centered preview.
export function EvidencePreview({ quote, terms }: { quote: string; terms: string[] }) {
  const folded = foldEvidence(quote);
  let start = -1;
  let length = 0;
  for (const term of terms) {
    const index = folded.indexOf(term);
    if (index !== -1 && (start === -1 || index < start || (index === start && term.length > length))) {
      start = index;
      length = term.length;
    }
  }
  if (start < 0) return <>{quote}</>;
  const left = Array.from(quote.slice(0, start));
  const right = Array.from(quote.slice(start + length));
  return (
    <>
      {left.length > 36 && "…"}
      {left.slice(-36).join("")}
      <mark>{quote.slice(start, start + length)}</mark>
      {right.slice(0, 48).join("")}
      {right.length > 48 && "…"}
    </>
  );
}

export function EvidenceSearch({ enrollment, changes }: { enrollment: string; changes: EventTarget }) {
  const [input, setInput] = useState("");
  const [match, setMatch] = useState<EvidenceMatch>("phrase");
  const [request, setRequest] = useState<{ query: string; before: string | null; match: EvidenceMatch } | null>(null);
  const terms = evidenceTerms(input, match);
  const tooMany = terms.length > MAX_EVIDENCE_TERMS;
  const [page, setPage] = useState<EvidencePage | null>(null);
  const [error, setError] = useState("");
  function search(query: string, before: string | null = null) {
    setPage(null);
    setError("");
    setRequest(query ? { query, before, match } : null);
  }
  useEffect(() => {
    if (!request) return;
    return watchQuery(
      changes,
      (signal) => api.searchKnowledge(enrollment, request.query, request.before, signal, request.match),
      (result) => {
        setPage(result);
        setError("");
      },
      () => {
        setPage(null);
        setError("Results are unavailable. Search again to refresh.");
      },
    );
  }, [changes, enrollment, request]);
  return (
    <section className="evidence-search" aria-label="Find project evidence">
      <h4>Find project evidence</h4>
      <form
        onSubmit={(event) => {
          event.preventDefault();
          if (!tooMany) search(input.trim());
        }}
      >
        <label>
          Search current excerpts{" "}
          <input
            type="search"
            maxLength={200}
            value={input}
            onChange={(event) => {
              setInput(event.target.value);
              search("");
            }}
          />
        </label>
        <label>
          Match
          <select
            value={match}
            onChange={(event) => {
              setMatch(event.target.value === "all" ? "all" : "phrase");
              search("");
            }}
          >
            <option value="phrase">Phrase</option>
            <option value="all">All terms</option>
          </select>
        </label>
        <button type="submit" disabled={!input.trim() || tooMany}>
          Search
        </button>
      </form>
      {match === "all" && (
        <small role={tooMany ? "alert" : undefined}>
          {tooMany ? `Use at most ${MAX_EVIDENCE_TERMS} distinct terms.` : "Separate terms with spaces. Each must appear somewhere in the same excerpt."}
        </small>
      )}
      {request && !page && !error && <p role="status">Searching…</p>}
      {error && <p role="alert">{error}</p>}
      {page && request && (
        <>
          <p role="status">
            {page.rows.length ? "Results" : "No current excerpts found"} for “{request.query}”
          </p>
          {!!page.rows.length && <small>Expand a result to check the full excerpt and its source.</small>}
          {page.rows.map((row) => (
            <details key={row.revision}>
              <summary>
                <EvidencePreview quote={row.quote} terms={terms} />
              </summary>
              <p className="evidence-quote">{row.quote}</p>
              <dl>
                <dt>Source</dt>
                <dd>
                  <code>{row.source}</code>
                </dd>
                <dt>Revision</dt>
                <dd>
                  <code>{row.revision}</code>
                </dd>
                <dt>SHA-256</dt>
                <dd>
                  <code>{row.digest}</code>
                </dd>
                <dt>Owner submission observed</dt>
                <dd>{new Date(row.observedAt).toLocaleString()}</dd>
              </dl>
            </details>
          ))}
          {request.before && (
            <button type="button" onClick={() => search(request.query)}>
              First results
            </button>
          )}
          {page.next && (
            <button type="button" onClick={() => search(request.query, page.next)}>
              Older results
            </button>
          )}
        </>
      )}
    </section>
  );
}
