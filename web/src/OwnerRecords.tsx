import { useEffect, useState } from "react";
import type { KnowledgeRevision } from "../../src/api-types.ts";
import { api } from "./api.ts";
import { watchQuery } from "./watchQuery.ts";

export function OwnerRecords({ enrollment, changes }: { enrollment: string; changes: EventTarget }) {
  const [before, setBefore] = useState<string>();
  const [older, setOlder] = useState<string>();
  const [rows, setRows] = useState<KnowledgeRevision[]>([]);
  const [history, setHistory] = useState<KnowledgeRevision[]>([]);
  const [selected, setSelected] = useState<KnowledgeRevision | null>(null);
  const [version, setVersion] = useState(0);
  const [body, setBody] = useState("");
  const [grounds, setGrounds] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [retryId, setRetryId] = useState(() => crypto.randomUUID());
  useEffect(() => {
    return watchQuery(
      changes,
      () =>
        Promise.all([
          api.knowledgeRecords(enrollment, undefined, before),
          selected ? api.knowledgeRecords(enrollment, selected.item, older) : Promise.resolve([]),
        ]),
      ([list, revisions]) => {
        setRows(list);
        setHistory(revisions);
        if (selected && !older && !revisions.length) {
          setSelected(null);
          setBody("");
          setGrounds("");
          setRetryId(crypto.randomUUID());
        }
      },
      () => {
        setRows([]);
        setHistory([]);
        setSelected(null);
        setBody("");
        setGrounds("");
        setError("Project records are unavailable. Refresh the enrollment.");
      },
    );
  }, [changes, enrollment, version, selected, before, older]);
  function edit(row: KnowledgeRevision | null) {
    setOlder(undefined);
    setSelected(row);
    setBody(row?.body ?? "");
    setGrounds("");
    setHistory([]);
    setError("");
    setRetryId(crypto.randomUUID());
  }
  async function save(deleting = false) {
    if (busy || (deleting && (!selected || !window.confirm("Delete this record and its revision history?")))) return;
    setBusy(true);
    setError("");
    try {
      await api.changeKnowledgeRecord({
        action: deleting ? "delete" : selected ? "correct" : "submit",
        enrollment,
        item: selected?.item ?? retryId,
        id: retryId,
        predecessor: selected?.id ?? null,
        body,
        grounds,
      });
      edit(null);
      setVersion((v) => v + 1);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  return (
    <section className="owner-records">
      <h4>Owner submissions</h4>
      {before && (
        <button
          type="button"
          onClick={() => {
            edit(null);
            setBefore(undefined);
          }}
        >
          Latest records
        </button>
      )}
      {rows.length === 50 && (
        <button
          type="button"
          onClick={() => {
            edit(null);
            setBefore(rows.at(-1)?.id);
          }}
        >
          Older records
        </button>
      )}
      <p>Paste a shareable project excerpt. Its text is pinned to a SHA-256 digest.</p>
      {rows.length > 0 && (
        <label>
          Recent records{" "}
          <select value={selected?.item ?? ""} disabled={busy} onChange={(e) => edit(rows.find((r) => r.item === e.target.value) ?? null)}>
            <option value="">New submission</option>
            {rows.map((row) => (
              <option key={row.item} value={row.item}>
                {row.body.slice(0, 70)}
              </option>
            ))}
          </select>
        </label>
      )}
      <label>
        Excerpt (up to 4,000 characters)
        <textarea
          value={body}
          maxLength={4000}
          disabled={busy}
          onChange={(e) => {
            setBody(e.target.value);
            setRetryId(crypto.randomUUID());
          }}
        />
      </label>
      {selected && (
        <label>
          Reason for correction (up to 500 characters)
          <input
            value={grounds}
            maxLength={500}
            disabled={busy}
            onChange={(e) => {
              setGrounds(e.target.value);
              setRetryId(crypto.randomUUID());
            }}
          />
        </label>
      )}
      <div>
        <button type="button" disabled={busy || !body.trim() || (!!selected && !grounds.trim())} onClick={() => save()}>
          {selected ? "Apply correction" : "Save submission"}
        </button>
        {selected && (
          <button type="button" disabled={busy} onClick={() => save(true)}>
            Delete record
          </button>
        )}
      </div>
      {(history.length > 0 || older) && (
        <details>
          <summary>Revision history ({history.length} shown)</summary>
          {older && (
            <button type="button" onClick={() => setOlder(undefined)}>
              Latest revisions
            </button>
          )}
          {history.length === 50 && (
            <button type="button" onClick={() => setOlder(history.at(-1)?.id)}>
              Older revisions
            </button>
          )}
          <ol>
            {history.map((r) => (
              <li key={r.id}>
                <strong>Owner submission</strong> · {new Date(r.observedAt).toLocaleString()}
                <p>{r.body}</p>
                {r.grounds && <p>Correction reason · {r.grounds}</p>}
                <code>SHA-256 {r.digest}</code>
              </li>
            ))}
          </ol>
        </details>
      )}
      {error && <p role="alert">{error}</p>}
    </section>
  );
}
