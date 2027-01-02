import { Fragment, useEffect, useState } from "react";
import type { EvidencePage } from "../../src/api-types.ts";
import { api } from "./api.ts";
import { watchQuery } from "./watchQuery.ts";
import { evidenceTerms, foldEvidence, MAX_EVIDENCE_TERMS, type EvidenceMatch } from "../../src/evidence-terms.ts";
import { Actions, Button, Disclosure, FieldMessage, Notice, SearchField, Select, SettingsGroup } from "./ui/index.ts";

/** How long after the last key a search starts. Enter starts it at once. */
const PAUSE_MS = 250;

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

// Show where each search term first occurs, including qualifiers outside the preview.
// Bound the number of marks by the distinct-term limit, even for a very common one-letter search.
export function EvidenceQuote({ quote, terms }: { quote: string; terms: string[] }) {
  const folded = foldEvidence(quote);
  const spans: { start: number; end: number }[] = [];
  const hits = terms
    .map((term) => ({ start: folded.indexOf(term), length: term.length }))
    .filter(({ start, length }) => start >= 0 && length > 0)
    .sort((a, b) => a.start - b.start);
  for (const { start, length } of hits) {
    const previous = spans.at(-1);
    if (previous && start < previous.end) previous.end = Math.max(previous.end, start + length);
    else spans.push({ start, end: start + length });
  }
  return (
    <p className="evidence-quote">
      {spans.map(({ start, end }, i) => (
        <Fragment key={start}>
          {quote.slice(i ? spans[i - 1].end : 0, start)}
          <mark>{quote.slice(start, end)}</mark>
        </Fragment>
      ))}
      {quote.slice(spans.at(-1)?.end ?? 0)}
    </p>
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
  function search(query: string, before: string | null = null, mode = match) {
    setPage(null);
    setError("");
    setRequest(query && evidenceTerms(query, mode).length <= MAX_EVIDENCE_TERMS ? { query, before, match: mode } : null);
  }
  const query = input.trim();
  const waiting = !!query && !tooMany && request?.query !== query;
  // biome-ignore lint/correctness/useExhaustiveDependencies: a new query is the cue; the match mode searches by itself
  useEffect(() => {
    if (!waiting) return;
    const timer = setTimeout(() => search(query), PAUSE_MS);
    return () => clearTimeout(timer);
  }, [query, waiting]);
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
        setError("Results are unavailable.");
      },
    );
  }, [changes, enrollment, request]);
  return (
    <SettingsGroup id="project-evidence" className="evidence-search" title="Find evidence">
      <div className="ui-row ui-row--stack">
        <form
          className="ui-form-row evidence-form"
          onSubmit={(event) => {
            event.preventDefault();
            if (!tooMany) search(query);
          }}
        >
          <SearchField
            aria-label="Search current excerpts"
            placeholder="Search current excerpts"
            maxLength={200}
            value={input}
            onChange={(event) => {
              setInput(event.target.value);
              search("");
            }}
          />
          <Select
            className="evidence-match"
            aria-label="Match"
            value={match}
            onChange={(event) => {
              const mode = event.target.value === "all" ? "all" : "phrase";
              setMatch(mode);
              search(query, null, mode);
            }}
          >
            <option value="phrase">Exact phrase</option>
            <option value="all">All words</option>
          </Select>
        </form>
        {match === "all" && tooMany && <FieldMessage urgent>Use at most {MAX_EVIDENCE_TERMS} different words.</FieldMessage>}
        {(waiting || (request && !page && !error)) && (
          <p className="ui-field-help" role="status">
            Searching…
          </p>
        )}
        {error && (
          <Notice
            tone="danger"
            actions={
              <Button type="button" onClick={() => search(query)}>
                Try again
              </Button>
            }
          >
            {error}
          </Notice>
        )}
        {page && request && (
          <>
            <p className="ui-field-help" role="status">
              {page.rows.length ? "Results" : "No current excerpts found"} for “{request.query}”
            </p>
            {page.rows.map((row) => (
              <Disclosure key={row.revision} summary={<EvidencePreview quote={row.quote} terms={terms} />}>
                <EvidenceQuote quote={row.quote} terms={terms} />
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
              </Disclosure>
            ))}
            {(request.before || page.next) && (
              <Actions>
                {request.before && (
                  <Button type="button" onClick={() => search(request.query)}>
                    First results
                  </Button>
                )}
                {page.next && (
                  <Button type="button" onClick={() => search(request.query, page.next)}>
                    Older results
                  </Button>
                )}
              </Actions>
            )}
          </>
        )}
      </div>
    </SettingsGroup>
  );
}
