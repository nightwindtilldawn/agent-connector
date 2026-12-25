import { useEffect, useState } from "react";
import type { CandidatePage } from "../../src/api-types.ts";
import { api } from "./api.ts";
import { watchQuery } from "./watchQuery.ts";
import { Actions, Button, Disclosure, Notice } from "./ui/index.ts";

/** Unverified agent observations. Each cites an exact span; the text shown is read from the cited revision now. */
export function AgentObservations({ enrollment, changes }: { enrollment: string; changes: EventTarget }) {
  const [before, setBefore] = useState<string | null>(null);
  const [page, setPage] = useState<CandidatePage | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [version, setVersion] = useState(0);
  // biome-ignore lint/correctness/useExhaustiveDependencies: version isn't read here; a new one is the cue to read again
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
    <section className="ui-group agent-observations" aria-label="Agent observations">
      <h4 className="ui-group-title">Agent observations</h4>
      <p className="ui-group-help">Agents proposed these from shared records. They are unverified and change no record.</p>
      {page?.rows.map((row) => (
        <Disclosure
          key={row.id}
          summary={
            <>
              {row.excerpt === null ? "Cited text unavailable" : `“${row.excerpt}”`} · {row.status === "dismissed" ? "Dismissed" : "Unverified"}
              {row.excerpt !== null && !row.current && " · Source since corrected"}
            </>
          }
        >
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
            <Button type="button" disabled={busy} onClick={() => dismiss(row.id)}>
              Dismiss
            </Button>
          )}
        </Disclosure>
      ))}
      {(before || page?.next) && (
        <Actions>
          {before && (
            <Button type="button" onClick={() => setBefore(null)}>
              Latest observations
            </Button>
          )}
          {page?.next && (
            <Button type="button" onClick={() => setBefore(page.next)}>
              Older observations
            </Button>
          )}
        </Actions>
      )}
      {error && <Notice tone="danger">{error}</Notice>}
    </section>
  );
}
