import { useEffect, useRef, useState, type RefObject } from "react";
import type { SessionMemoryPair, SessionMemoryView } from "../../src/api-types.ts";
import { api, ApiWriteError } from "./api.ts";
import { AccessHistory, permissions, ProjectTrust } from "./ProjectTrust.tsx";
import { AgentLogo } from "./AgentLogo.tsx";
import { Confirm, providerName } from "./settingsParts.tsx";
import { Actions, Button, Checkbox, DisclosureRow, EmptyState, FieldMessage, Notice, SettingsGroup, TextField } from "./ui/index.ts";
import { watchQuery } from "./watchQuery.ts";

/** A code as it is shown to the person: groups of four. What can't be part of one is kept, so they can see it. */
const CODE = /^[0-9a-f]{12}$/;
const plainCode = (text: string) => text.replace(/[\s-]/g, "").toLowerCase();
export const groupCode = (text: string) => plainCode(text).replace(/(.{4})(?=.)/gu, "$1-");

/** What a session is, for a decision about it: its ID to compare, where it works and until when. */
function Identity({ session, root }: { session: SessionMemoryPair; root?: string }) {
  return (
    <>
      <code className="session-id">{session.sessionId}</code>
      {root && (
        <span className="ui-row-help">
          Enrolled project · <bdi>{root}</bdi>
        </span>
      )}
      {session.workspace !== root && (
        <span className="ui-row-help">
          Workspace · <bdi>{session.workspace}</bdi>
        </span>
      )}
      <span className="ui-row-help">
        {root ? "Request expires by" : "Expires if idle until"} {new Date(session.expiresAt).toLocaleString()}
      </span>
    </>
  );
}

function ReviewRequest({
  pending,
  root,
  busy,
  ref,
  allow,
  cancel,
}: {
  pending: SessionMemoryPair;
  root: string;
  busy: boolean;
  ref: RefObject<HTMLFieldSetElement | null>;
  allow: (read: boolean, contribute: boolean) => void;
  cancel: () => void;
}) {
  const [read, setRead] = useState(false);
  const [contribute, setContribute] = useState(false);
  const [trusted, setTrusted] = useState(false);
  // The code field it replaces had the focus.
  useEffect(() => ref.current?.focus(), [ref]);
  return (
    <div className="ui-row ui-row--stack">
      <fieldset ref={ref} tabIndex={-1} disabled={busy} className="ui-fieldset ui-stack session-pair" aria-label="Confirm the requesting session">
        <div className="session-who">
          <AgentLogo agent={pending.agent} size={21} />
          <div>
            <span className="ui-row-label">Does {providerName(pending.agent)} show this session ID?</span>
            <Identity session={pending} root={root} />
          </div>
        </div>
        <Checkbox consent checked={read} onChange={(e) => setRead(e.target.checked)} label="Read shared excerpts and unverified free text from other agents." />
        <Checkbox
          consent
          checked={contribute}
          onChange={(e) => setContribute(e.target.checked)}
          label="Contribute unverified findings. Free text, including pasted material, becomes visible to this project's readers."
        />
        <span className="ui-row-help">Access stays with this project when the shell changes folders. Each session needs its own approval.</span>
        <FieldMessage tone="warning">
          Decline forwarded codes and channels open to unrelated callers. A shared relay cannot identify individual workers. Misrouting can expose records or
          misattribute findings. Keep private material out.
        </FieldMessage>
        <Checkbox
          consent
          checked={trusted}
          onChange={(e) => setTrusted(e.target.checked)}
          label="I confirmed the code in this local session and trust its client routing, provider, transcript, hooks and all workers using this channel with project data."
        />
        <Actions align="end">
          <Button onClick={cancel}>Cancel</Button>
          <Button variant="primary" disabled={!trusted || (!read && !contribute)} onClick={() => allow(read, contribute)}>
            Allow selected access
          </Button>
        </Actions>
      </fieldset>
    </div>
  );
}

type Action = Parameters<typeof api.sessionMemory>[1];
export function SessionMemory({ enrollment, changes, root, available }: { enrollment: string; changes: EventTarget; root: string; available: boolean }) {
  const [view, setView] = useState<SessionMemoryView | null>(null);
  const [before, setBefore] = useState<string | null>(null);
  const [pending, setPending] = useState<SessionMemoryPair>();
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [codeError, setCodeError] = useState("");
  const codeField = useRef<HTMLInputElement>(null);
  const review = useRef<HTMLFieldSetElement>(null);
  // The review took the code field's place: the focus goes back to the field when it closes.
  const returnFocus = useRef(false);
  const [failed, setFailed] = useState(false);
  const canPair = available && !!view && !view.recordsUnavailable;
  const automatic = view?.trust.configured && view.trust.mode === "project";
  const policyKey = JSON.stringify([view?.trust.revision, view?.providers, canPair]);
  const refresh = () => changes.dispatchEvent(new Event("change"));
  useEffect(() => {
    if (busy) return;
    return watchQuery(
      changes,
      (signal) => api.sessionMemory(enrollment, { action: "list", before }, signal),
      (page) => {
        if (page.recordsUnavailable || (page.trust.configured && page.trust.mode === "project")) {
          setPending(undefined);
          setCode("");
        }
        setView(page);
        setFailed(false);
      },
      () => {
        setView(null);
        setPending(undefined);
        setCode("");
        setFailed(true);
      },
    );
  }, [changes, enrollment, before, busy]);

  useEffect(() => {
    if (!pending) return;
    const timer = setTimeout(() => {
      // Only if the focus would be lost with the review: the owner may be working elsewhere on the page.
      returnFocus.current = !!review.current?.contains(document.activeElement);
      setPending(undefined);
      setCodeError("The request expired. Ask the session for a new code.");
    }, pending.expiresAt - Date.now());
    return () => clearTimeout(timer);
  }, [pending]);

  useEffect(() => {
    if (pending || !returnFocus.current) return;
    returnFocus.current = false;
    codeField.current?.focus();
  }, [pending]);

  useEffect(() => {
    if (!view?.grants.length) return;
    const expiry = Math.min(...view.grants.map((g) => g.expiresAt));
    const timer = setTimeout(() => changes.dispatchEvent(new Event("change")), Math.max(1000, expiry - Date.now()));
    return () => clearTimeout(timer);
  }, [view, changes]);

  function page(cursor: string | null) {
    setView(null);
    setBefore(cursor);
  }
  async function change(action: Action) {
    const disable = automatic && action.action === "policy" && action.mode === "manual" && !action.rules.length && !action.trustedRecipients;
    if (busy || !view || (!canPair && !disable && action.action !== "revoke" && action.action !== "exclude")) return;
    setBusy(true);
    setMessage("");
    setCodeError("");
    setPending(undefined);
    // A code that isn't accepted stays, to be corrected.
    if (action.action !== "inspect") setCode("");
    try {
      const next = await api.sessionMemory(enrollment, action);
      setBefore(null);
      setView(next);
      if (action.action === "inspect") {
        if (next.recordsUnavailable) return;
        if (!next.pending) throw Error();
        setCode("");
        setPending(next.pending);
      } else {
        const feedback: Partial<Record<Action["action"], string>> = {
          allow: "Access granted.",
          revoke: "Access revoked.",
          policy: "Policy saved.",
          exclude: "Session excluded from automatic access.",
          restore: "Session exclusion removed.",
        };
        setMessage(feedback[action.action] ?? "No longer shared.");
        refresh();
      }
    } catch (e) {
      const why = e instanceof ApiWriteError ? e.message : "The request could not be confirmed. Refresh to check current access.";
      if (action.action === "inspect") setCodeError(why);
      else setMessage(why);
    } finally {
      setBusy(false);
    }
  }
  // A whole code is looked up at once. That only finds the session it belongs to: access is given in the review.
  function check(text: string) {
    const typed = plainCode(text);
    if (CODE.test(typed)) void change({ action: "inspect", code: typed });
    else if (typed.length >= 12) setCodeError("A code has 12 characters, 0–9 and a–f.");
  }
  return (
    <div className="session-memory manage-stack">
      <SettingsGroup
        id="memory-sessions"
        title="Shared Memory"
        about="Who can use the shared records of this project. Private records stay private unless you share a revision. Readers see shared excerpts and unverified findings. Contributions become visible to current and future project readers. In Project Trusted, sessions keep access through reconnects and restarts."
      >
        {failed && (
          <div className="ui-row ui-row--stack">
            <Notice tone="danger">Shared Memory could not be loaded. Refresh access to try again.</Notice>
          </div>
        )}
        {view && <ProjectTrust key={policyKey} view={view} editable={canPair} busy={busy} change={change} />}
      </SettingsGroup>
      <SettingsGroup
        id="memory-access"
        title="Sessions"
        about="Each Memory call checks eligibility again. Activity renews the 10-minute idle window, up to 8 hours. A new connection needs a fresh check or a new code. Revoked sessions stay excluded from automatic access. Access stays with this project when the shell changes folders."
        actions={
          <Button disabled={busy} onClick={refresh}>
            Refresh access
          </Button>
        }
      >
        {message && (
          <p role="status" className="ui-row session-message">
            {message}
          </p>
        )}
        {!available && <p className="ui-empty">The project is unavailable. You can still revoke individual session grants.</p>}
        {!automatic &&
          (pending && canPair ? (
            <ReviewRequest
              key={pending.id}
              ref={review}
              pending={pending}
              root={root}
              busy={busy}
              cancel={() => {
                returnFocus.current = true;
                setPending(undefined);
              }}
              allow={(read, contribute) => {
                returnFocus.current = true;
                void change({ action: "allow", id: pending.id, read, contribute, trustedSession: true });
              }}
            />
          ) : (
            available && (
              <form
                className="ui-row session-code"
                onSubmit={(e) => {
                  e.preventDefault();
                  check(code);
                }}
              >
                <div className="ui-row-text">
                  <span className="ui-row-label" id="session-code-label">
                    Session code
                  </span>
                  <span className="ui-row-help" id="session-code-help">
                    Ask the agent to call <code>project_memory_request</code>. Enter its code within five minutes.
                  </span>
                </div>
                <TextField
                  ref={codeField}
                  className="ui-field--code"
                  type="text"
                  aria-labelledby="session-code-label"
                  aria-describedby="session-code-help"
                  error={codeError}
                  autoComplete="off"
                  spellCheck={false}
                  maxLength={32}
                  placeholder="xxxx-xxxx-xxxx"
                  value={code}
                  disabled={!canPair}
                  readOnly={busy}
                  onChange={(e) => {
                    const { value, selectionEnd } = e.target;
                    // Grouped while typing at the end, so a correction inside the code keeps its place.
                    const next = selectionEnd === value.length && value.length > code.length ? groupCode(value) : value;
                    setCode(next);
                    setCodeError("");
                    if (plainCode(next) !== plainCode(code)) check(next);
                  }}
                />
              </form>
            )
          ))}
        {view && !view.grants.length && (
          <p className="ui-empty">
            {automatic ? "No active session grants. Sessions get access on their next eligible Memory call." : "No sessions have access."}
          </p>
        )}
        {view?.grants.map((g) => (
          <div className="ui-row session-grant" key={g.id}>
            <AgentLogo agent={g.agent} size={21} />
            <div className="ui-row-text">
              <span className="ui-row-label">{providerName(g.agent)}</span>
              <span className="ui-row-help">
                {permissions(g)} · {g.source === "project" ? "Inherited from project" : "Paired manually"}
              </span>
              <Identity session={g} />
            </div>
            <Button
              variant="danger-quiet"
              disabled={busy}
              onClick={() => change(g.source === "project" ? { action: "exclude", agent: g.agent, sessionId: g.sessionId } : { action: "revoke", id: g.id })}
            >
              Revoke access
            </Button>
          </div>
        ))}
        {view && <AccessHistory key={"history-" + policyKey} view={view} editable={canPair} busy={busy} change={change} />}
      </SettingsGroup>
      {available && (
        <SettingsGroup
          id="memory-records"
          title="Shared records"
          about="To share one revision, select a saved record in Your records below. Before sharing a correction, stop sharing the previous revision here. Readers can also see unverified agent contributions."
        >
          {view?.recordsUnavailable && (
            <div className="ui-row ui-row--stack">
              <Notice tone="danger">Shared records could not be listed. You can still revoke session access. Refresh access to try again.</Notice>
            </div>
          )}
          {view && !view.recordsUnavailable && !view.rows.length && <EmptyState>No shared records on this page.</EmptyState>}
          {!view?.recordsUnavailable &&
            view?.rows.map((row) => (
              <DisclosureRow
                key={row.shareId}
                label={<bdi>{row.body.slice(0, 90)}</bdi>}
                help={`${row.kind === "owner" ? "Owner excerpt" : "Agent contribution"} · Unverified`}
              >
                <p className="evidence-quote" dir="auto">
                  {row.body}
                </p>
                {row.grounds && (
                  <p className="evidence-quote">
                    Basis · <bdi>{row.grounds}</bdi>
                  </p>
                )}
                <p>
                  {row.author} · {new Date(row.observedAt).toLocaleString()}
                </p>
                <p className="ui-row-help">
                  Source <code>{row.source}</code>
                  <br />
                  Revision <code>{row.revision}</code>
                  <br />
                  SHA-256 <code>{row.digest}</code>
                </p>
                <Actions>
                  <Confirm
                    label={row.kind === "owner" ? "Stop sharing" : "Remove contribution"}
                    confirmLabel={row.kind === "owner" ? "Remove from Shared Memory" : "Delete contribution"}
                    disabled={busy}
                    danger={row.kind === "contribution"}
                    question={
                      row.kind === "owner"
                        ? "Stop sharing this revision? Your private copy remains. This cannot retract copies already received."
                        : "Permanently delete this finding and its basis from Shared Memory? This cannot retract copies already received."
                    }
                    onConfirm={() => change({ action: "hide", revision: row.revision, digest: row.digest, shareId: row.shareId })}
                  />
                </Actions>
              </DisclosureRow>
            ))}
          {(before || (!view?.recordsUnavailable && view?.next)) && (
            <div className="ui-row ui-row--stack">
              <Actions align="end">
                {before && (
                  <Button disabled={busy} onClick={() => page(null)}>
                    Latest shared records
                  </Button>
                )}
                {!view?.recordsUnavailable && view?.next && (
                  <Button disabled={busy} onClick={() => page(view.next)}>
                    Older shared records
                  </Button>
                )}
              </Actions>
            </div>
          )}
        </SettingsGroup>
      )}
    </div>
  );
}
