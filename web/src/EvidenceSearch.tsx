import { useEffect, useState } from "react";
import type { EvidencePage } from "../../src/api-types.ts";
import { api } from "./api.ts";
import { watchQuery } from "./watchQuery.ts";

export function EvidenceSearch({ enrollment, changes }: { enrollment: string; changes: EventTarget }) {
  const [input, setInput] = useState("");
  const [request, setRequest] = useState<{ query: string; before: string | null } | null>(null);
  const [page, setPage] = useState<EvidencePage | null>(null);
  const [error, setError] = useState("");
  function search(query: string, before: string | null = null) {
    setPage(null);
    setError("");
    setRequest(query ? { query, before } : null);
  }
  useEffect(() => {
    if (!request) return;
    return watchQuery(
      changes,
      (signal) => api.searchKnowledge(enrollment, request.query, request.before, signal),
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
          search(input.trim());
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
              if (!event.target.value.trim()) search("");
            }}
          />
        </label>
        <button type="submit" disabled={!input.trim()}>
          Search
        </button>
      </form>
      {request && !page && !error && <p role="status">Searching…</p>}
      {error && <p role="alert">{error}</p>}
      {page && request && (
        <>
          <p role="status">
            {page.rows.length ? "Results" : "No current excerpts found"} for “{request.query}”
          </p>
          {page.rows.map((row) => (
            <details key={row.revision}>
              <summary>
                {row.quote.slice(0, 80)}
                {row.quote.length > 80 ? "…" : ""}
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
