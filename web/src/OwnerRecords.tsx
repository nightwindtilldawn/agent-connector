import { useEffect, useImperativeHandle, useState, type Ref, type RefObject } from "react";
import { createPortal } from "react-dom";
import type { LeaveGuard } from "./Settings.tsx";
import type { KnowledgeRevision } from "../../src/api-types.ts";
import { Confirm } from "./settingsParts.tsx";
import { api, ApiReadError, isTransientReadError } from "./api.ts";
import { watchQuery } from "./watchQuery.ts";
import { Actions, Button, Dialog, Disclosure, Notice } from "./ui/index.ts";

export function OwnerRecords({
  enrollment,
  changes,
  intake,
  guard,
  taskDraft,
  dialogHost,
}: {
  dialogHost: HTMLDivElement | null;
  guard: Ref<LeaveGuard>;
  taskDraft: RefObject<boolean | null>;
  enrollment: string;
  changes: EventTarget;
  intake?: { id: string; name: string };
}) {
  const [destination, setDestination] = useState("");
  const [before, setBefore] = useState<string>();
  const [older, setOlder] = useState<string>();
  const [rows, setRows] = useState<KnowledgeRevision[]>([]);
  const [nextRecords, setNextRecords] = useState<string | null>(null);
  const [nextHistory, setNextHistory] = useState<string | null>(null);
  const [loadError, setLoadError] = useState("");
  const [history, setHistory] = useState<KnowledgeRevision[]>([]);
  const [selected, setSelected] = useState<KnowledgeRevision | null>(null);
  const [version, setVersion] = useState(0);
  const [body, setBody] = useState("");
  const [grounds, setGrounds] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [retryId, setRetryId] = useState(() => crypto.randomUUID());
  const [leave, ask] = useState<{ proceed: () => void; task: boolean }>();
  const dirty = body !== (selected?.body ?? "") || !!grounds;
  function beforeLeaving(proceed: () => void, task = false) {
    if (dirty || task) ask({ proceed, task });
    else proceed();
  }
  // Changing records leaves the task editor mounted. Leaving Knowledge affects both drafts.
  useImperativeHandle(guard, () => (proceed) => beforeLeaving(proceed, !!taskDraft.current));

  // biome-ignore lint/correctness/useExhaustiveDependencies: version isn't read here; a new one is the cue to read again
  useEffect(() => {
    return watchQuery(
      changes,
      () =>
        Promise.all([
          api.knowledgeRecords(enrollment, undefined, before),
          selected ? api.knowledgeRecords(enrollment, selected.item, older) : Promise.resolve({ rows: [], next: null }),
        ]),
      ([list, revisions]) => {
        setRows(list.rows);
        setHistory(revisions.rows);
        setNextRecords(list.next);
        setNextHistory(revisions.next);
        setLoadError("");
        if (selected && !older && !revisions.rows.length) {
          ask(undefined);
          setSelected(null);
          setBody("");
          setGrounds("");
          setRetryId(crypto.randomUUID());
        }
      },
      (failure) => {
        setNextHistory(null);
        setNextRecords(null);
        setRows([]);
        setHistory([]);
        if (!isTransientReadError(failure)) {
          ask(undefined);
          setBody("");
          setGrounds("");
          setSelected(null);
          setRetryId(crypto.randomUUID());
        }
        setLoadError(
          (before || older) && failure instanceof ApiReadError && failure.status === 409
            ? "This page changed. Return to the latest page."
            : "Project records are unavailable. Refresh the enrollment.",
        );
      },
    );
  }, [changes, enrollment, version, selected, before, older]);
  function edit(row: KnowledgeRevision | null) {
    setDestination("");
    setOlder(undefined);
    setSelected(row);
    setBody(row?.body ?? "");
    setGrounds("");
    setHistory([]);
    setError("");
    setRetryId(crypto.randomUUID());
  }
  function page(cursor?: string) {
    beforeLeaving(() => {
      edit(null);
      setBefore(cursor);
    });
  }
  async function save(deleting = false) {
    if (busy || (deleting && !selected)) return;
    setBusy(true);
    setError("");
    try {
      await api.changeKnowledgeRecord({
        action: deleting ? "delete" : selected ? "correct" : "submit",
        enrollment,
        item: selected?.item ?? retryId,
        id: retryId,
        predecessor: selected?.id ?? null,
        ...(selected && !deleting && { expectedCollection: selected.sharedCollection }),
        ...(!selected && intake && destination === intake.id && { intakeCollection: intake.id }),
        body,
        grounds,
      });
      ask(undefined);
      edit(null);
      setVersion((v) => v + 1);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  const current = rows.find((row) => row.id === selected?.id);
  async function share(row: KnowledgeRevision) {
    if (busy || row.id !== current?.id || body !== row.body || grounds || row.sharedWithSessions) return;
    setBusy(true);
    setError("");
    try {
      await api.sessionMemory(enrollment, { action: "share", revision: row.id, digest: row.digest, actionId: crypto.randomUUID() });
    } catch (e) {
      setError((e as Error).message);
    } finally {
      changes.dispatchEvent(new Event("change"));
      setBusy(false);
    }
  }
  return (
    <section className="ui-group owner-records">
      <h4 className="ui-group-title">Owner submissions</h4>
      <p className="ui-group-help">Paste a shareable project excerpt. Its text is pinned to a SHA-256 digest.</p>
      {(before || nextRecords) && (
        <Actions>
          {before && (
            <Button type="button" onClick={() => page()}>
              Latest records
            </Button>
          )}
          {nextRecords && (
            <Button type="button" onClick={() => page(nextRecords)}>
              Older records
            </Button>
          )}
        </Actions>
      )}
      {selected?.sharedCollection && <p className="ui-group-help">This record is shared with Claude. Authorized tasks can read the corrected text.</p>}
      {!selected && intake && (
        <label className="ui-field">
          Record audience
          <select className="ui-input" value={destination === intake.id ? destination : ""} disabled={busy} onChange={(e) => setDestination(e.target.value)}>
            <option value="">Owner only</option>
            <option value={intake.id}>Claude task collection · {intake.name}</option>
          </select>
        </label>
      )}
      {rows.length > 0 && (
        <label className="ui-field">
          Recent records
          <select
            className="ui-input"
            value={selected?.item ?? ""}
            disabled={busy}
            onChange={(e) => {
              const row = rows.find((r) => r.item === e.target.value) ?? null;
              beforeLeaving(() => edit(row));
            }}
          >
            <option value="">New submission</option>
            {rows.map((row) => (
              <option key={row.item} value={row.item}>
                {row.body.slice(0, 70)}
              </option>
            ))}
          </select>
        </label>
      )}
      <label className="ui-field">
        Excerpt (up to 4,000 characters)
        <textarea
          className="ui-input"
          value={body}
          maxLength={4000}
          disabled={busy}
          onChange={(e) => {
            setError("");
            setBody(e.target.value);
            setRetryId(crypto.randomUUID());
          }}
        />
      </label>
      {selected && (
        <label className="ui-field">
          Reason for correction (up to 500 characters)
          <input
            className="ui-input"
            value={grounds}
            maxLength={500}
            disabled={busy}
            onChange={(e) => {
              setError("");
              setGrounds(e.target.value);
              setRetryId(crypto.randomUUID());
            }}
          />
        </label>
      )}
      <Actions>
        <Button type="button" disabled={busy || !!loadError || !body.trim() || (!!selected && !grounds.trim())} onClick={() => save()}>
          {selected ? "Apply correction" : "Save submission"}
        </Button>
        {selected && (
          <Confirm
            key={selected.id}
            label="Delete record"
            confirmLabel="Delete text"
            question="Delete the text, reasons and digests for all revisions? Revision IDs, links and timestamps remain."
            danger
            disabled={busy || !!loadError}
            onConfirm={() => save(true)}
          />
        )}
      </Actions>
      {current && (
        <div className="ms-panel">
          {current.sharedWithSessions ? (
            <p>Authorized sessions can read this saved revision. A correction leaves this revision shared. Stop sharing it in Shared records above.</p>
          ) : history.some((row) => row.item === current.item && row.sharedWithSessions) ? (
            <p>An earlier revision is still shared. Stop sharing it in Shared records above before sharing this revision.</p>
          ) : body !== current.body || grounds ? (
            <p>Save changes and select the saved revision to share it with authorized sessions.</p>
          ) : (
            <Confirm
              key={current.id}
              label="Share with sessions"
              disabled={busy || !!loadError}
              question={
                <>
                  Share this exact text with current and future readers of this project's Shared Memory? It stays shared even after a correction. Other
                  revisions and correction reasons are excluded.
                  <br />
                  <bdi className="evidence-quote">{current.body}</bdi>
                  <br />
                  <code>SHA-256 {current.digest}</code>
                </>
              }
              confirmLabel="Share this revision"
              onConfirm={() => share(current)}
            />
          )}
        </div>
      )}
      {(history.length > 0 || older) && (
        <Disclosure summary={`Revision history (${history.length} shown)`}>
          {(older || nextHistory) && (
            <Actions>
              {older && (
                <Button type="button" onClick={() => setOlder(undefined)}>
                  Latest revisions
                </Button>
              )}
              {nextHistory && (
                <Button type="button" onClick={() => setOlder(nextHistory)}>
                  Older revisions
                </Button>
              )}
            </Actions>
          )}
          <ol>
            {history.map((r) => (
              <li key={r.id}>
                <strong>Owner submission</strong> · {new Date(r.observedAt).toLocaleString()}
                {r.sharedWithSessions && " · Shared with sessions"}
                <p>{r.body}</p>
                {r.grounds && <p>Correction reason · {r.grounds}</p>}
                <code>SHA-256 {r.digest}</code>
              </li>
            ))}
          </ol>
        </Disclosure>
      )}
      {loadError && (
        <Notice
          tone="danger"
          actions={
            <Button
              type="button"
              onClick={() => {
                setOlder(undefined);
                setBefore(undefined);
                setVersion((v) => v + 1);
              }}
            >
              Refresh latest
            </Button>
          }
        >
          {loadError}
        </Notice>
      )}
      {error && <Notice tone="danger">{error}</Notice>}
      {dialogHost &&
        leave &&
        createPortal(
          <Dialog
            open
            title="Discard unsaved changes?"
            onClose={() => ask(undefined)}
            footer={
              <Actions>
                <Button onClick={() => ask(undefined)}>Keep editing</Button>
                <Button
                  variant="danger"
                  onClick={() => {
                    ask(undefined);
                    leave.proceed();
                  }}
                >
                  Discard changes
                </Button>
              </Actions>
            }
          >
            {busy ? "Leaving won’t cancel the request in progress." : dirty && "Unsaved edits to the excerpt or correction reason will be lost."}
            {leave.task && " Leaving will clear the Claude task text from this form."}
          </Dialog>,
          dialogHost,
        )}
    </section>
  );
}
