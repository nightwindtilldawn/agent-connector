import { useEffect, useImperativeHandle, useState, type Ref, type RefObject } from "react";
import type { LeaveGuard } from "./Settings.tsx";
import type { KnowledgeRevision } from "../../src/api-types.ts";
import { Confirm } from "./settingsParts.tsx";
import { api, ApiReadError, isTransientReadError } from "./api.ts";
import { watchQuery } from "./watchQuery.ts";
import { LeaveDialog } from "./KnowledgeLeave.tsx";
import { Actions, Button, DisclosureRow, Notice, Select, SettingsGroup, TextArea, TextField } from "./ui/index.ts";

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
  // Whether sessions can read any earlier revision of the open record. Unknown until its history was read.
  const [earlierShare, setEarlierShare] = useState<boolean>();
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
          api.knowledgeRecords(enrollment, before),
          selected ? api.knowledgeHistory(enrollment, selected.item, older) : Promise.resolve({ rows: [], next: null, hasEarlierShare: undefined }),
        ]),
      ([list, revisions]) => {
        setRows(list.rows);
        setEarlierShare(revisions.hasEarlierShare);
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
        setEarlierShare(undefined);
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
    setEarlierShare(undefined);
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
  // What is shown is the record as last read. `selected` stays as it was opened: a correction names that state.
  const latest = rows.find((row) => row.item === selected?.item);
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
    <SettingsGroup
      id="owner-records"
      className="owner-records"
      title="Your records"
      about="Paste a shareable project excerpt. Its text is pinned to a SHA-256 digest. Sharing with Claude tasks and sharing with sessions are separate. Neither happens until you choose it."
      actions={
        (before || nextRecords) && (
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
        )
      }
    >
      <div className="ui-row ui-row--stack record-form">
        {!selected && intake && (
          <Select label="Who can read it" value={destination === intake.id ? destination : ""} disabled={busy} onChange={(e) => setDestination(e.target.value)}>
            <option value="">Owner only</option>
            <option value={intake.id}>Claude task collection · {intake.name}</option>
          </Select>
        )}
        {rows.length > 0 && (
          <Select
            label="Record"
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
          </Select>
        )}
        <TextArea
          label="Excerpt"
          placeholder="Up to 4,000 characters"
          help={latest?.sharedCollection && "Authorized Claude tasks can read the corrected text."}
          value={body}
          maxLength={4000}
          disabled={busy}
          onChange={(e) => {
            setError("");
            setBody(e.target.value);
            setRetryId(crypto.randomUUID());
          }}
        />
        {selected && (
          <TextField
            label="Reason for correction"
            placeholder="Up to 500 characters"
            value={grounds}
            maxLength={500}
            disabled={busy}
            onChange={(e) => {
              setError("");
              setGrounds(e.target.value);
              setRetryId(crypto.randomUUID());
            }}
          />
        )}
        {error && <Notice tone="danger">{error}</Notice>}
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
        <Actions align="end">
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
          <Button type="button" variant="primary" disabled={busy || !!loadError || !body.trim() || (!!selected && !grounds.trim())} onClick={() => save()}>
            {selected ? "Apply correction" : "Save submission"}
          </Button>
        </Actions>
      </div>
      {latest && (
        <div className="ui-row record-claude">
          <div className="ui-row-text">
            <span className="ui-row-label">Claude tasks</span>
            <span className="ui-row-help">
              {latest.sharedCollection
                ? "Authorized tasks can read this record and its corrections. Change this in Claude memory task below."
                : "Not shared with Claude tasks"}
            </span>
          </div>
        </div>
      )}
      {latest && (
        <div className="ui-row record-sessions">
          <div className="ui-row-text">
            <span className="ui-row-label">Shared Memory</span>
            <span className="ui-row-help">
              {latest.sharedWithSessions && !current
                ? "A newer revision is shared with sessions. Select this record again to see it. Stop sharing it in Shared records above."
                : latest.sharedWithSessions
                  ? "Authorized sessions can read this saved revision. A correction leaves this revision shared. Stop sharing it in Shared records above."
                  : earlierShare === undefined
                    ? "Checking for shared revisions…"
                    : earlierShare
                      ? "An earlier revision is still shared. Stop sharing it in Shared records above before sharing this revision."
                      : !current
                        ? "Not shared with sessions. This record has a newer revision. Select it again to share that one."
                        : body !== current.body || grounds
                          ? "Not shared with sessions. Save changes and select the saved revision to share it."
                          : "Not shared with sessions"}
            </span>
          </div>
          {current && !current.sharedWithSessions && earlierShare === false && body === current.body && !grounds && (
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
        <DisclosureRow label="Revision history" meta={`${history.length} shown`}>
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
        </DisclosureRow>
      )}
      {dialogHost && leave && (
        <LeaveDialog
          host={dialogHost}
          busy={busy}
          record={dirty}
          task={leave.task}
          onStay={() => ask(undefined)}
          onLeave={() => {
            ask(undefined);
            leave.proceed();
          }}
        />
      )}
    </SettingsGroup>
  );
}
