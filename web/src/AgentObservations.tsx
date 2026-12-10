import { useEffect, useState } from "react";
import type { CandidatePage } from "../../src/api-types.ts";
import { api } from "./api.ts";
import { watchQuery } from "./watchQuery.ts";

/** Unverified agent observations. Each cites an exact span; the text shown is read from the cited revision now. */
export function AgentObservations({ enrollment, changes }: { enrollment: string; changes: EventTarget }) {
  const [before, setBefore] = useState<string | null>(null);
  const [page, setPage] = useState<CandidatePage | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [version, setVersion] = useState(0);
  useEffect(() => {
    return watchQuery(
      changes,
      (signal) => api.knowledgeCandidates(enrollment, before, signal),
      (result) => {
        setPage(result);
        setError("");
      },
      () => {
        setPage(null);
        setError("Observations could not be loaded.");
      },
    );
  }, [changes, enrollment, before, version]);

  async function dismiss(id: string) {
    if (busy) return;
    setBusy(true);
    try {
      await api.dismissCandidate(enrollment, id);
      setError("");
      setVersion((v) => v + 1);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  if (!page?.rows.length && !before && !error) return null;
  return (
    <section className="agent-observations" aria-label="Agent observations">
      <h4>Agent observations</h4>
      <p>Agents proposed these from shared records. They are unverified and change no record.</p>
      {page?.rows.map((row) => (
        <details key={row.id}>
          <summary>
            {row.excerpt === null ? "Cited text unavailable" : `“${row.excerpt}”`} · {row.status === "dismissed" ? "Dismissed" : "Unverified"}
            {row.excerpt !== null && !row.current && " · Source since corrected"}
          </summary>
          <dl>
            <dt>Source</dt>
            <dd>
              <code>{row.item}</code>
            </dd>
            <dt>Revision</dt>
            <dd>
              <code>{row.revision}</code> · characters {row.start + 1}–{row.end}
            </dd>
            <dt>Proposed by task</dt>
            <dd>
              <code>{row.author}</code>
            </dd>
            <dt>Proposed</dt>
            <dd>{new Date(row.proposedAt).toLocaleString()}</dd>
          </dl>
          {row.status === "candidate" && (
            <button type="button" disabled={busy} onClick={() => dismiss(row.id)}>
              Dismiss
            </button>
          )}
        </details>
      ))}
      {before && (
        <button type="button" onClick={() => setBefore(null)}>
          Latest observations
        </button>
      )}
      {page?.next && (
        <button type="button" onClick={() => setBefore(page.next)}>
          Older observations
        </button>
      )}
      {error && <p role="alert">{error}</p>}
    </section>
  );
}
