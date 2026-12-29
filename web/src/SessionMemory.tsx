import { useEffect, useState } from "react";
import type { SessionMemoryPair, SessionMemoryView } from "../../src/api-types.ts";
import { api, ApiWriteError } from "./api.ts";
import { AccessHistory, permissions, ProjectTrust } from "./ProjectTrust.tsx";
import { Confirm, Group, providerName } from "./settingsParts.tsx";
import { Actions, Button, Checkbox, Disclosure, Notice } from "./ui/index.ts";
import { watchQuery } from "./watchQuery.ts";

function Identity({ session, root }: { session: SessionMemoryPair; root?: string }) {
  return (
    <>
      <strong>{providerName(session.agent)}</strong> · <code>{session.sessionId}</code>
      {root && (
        <div>
          Enrolled project · <bdi>{root}</bdi>
        </div>
      )}
      {session.workspace !== root && (
        <div>
          Workspace · <bdi>{session.workspace}</bdi>
        </div>
      )}
      <span className="ms-help">
        {root ? "Request expires by" : "Expires if idle until"} {new Date(session.expiresAt).toLocaleString()}
      </span>
    </>
  );
}

function ReviewRequest({
  pending,
  root,
  busy,
  allow,
  cancel,
}: {
  pending: SessionMemoryPair;
  root: string;
  busy: boolean;
  allow: (read: boolean, contribute: boolean) => void;
  cancel: () => void;
}) {
  const [read, setRead] = useState(false);
  const [contribute, setContribute] = useState(false);
  const [trusted, setTrusted] = useState(false);
  return (
    <fieldset disabled={busy} className="ms-panel ms-revoke session-pair">
      <legend>Confirm the requesting session</legend>
      <div>
        <Identity session={pending} root={root} />
      </div>
      <Checkbox consent checked={read} onChange={(e) => setRead(e.target.checked)} label="Read shared excerpts and unverified free text from other agents." />
      <Checkbox
        consent
        checked={contribute}
        onChange={(e) => setContribute(e.target.checked)}
        label="Contribute unverified findings. Free text, including pasted material, becomes visible to this project's readers."
      />
      <div className="ms-help">
        Access stays with this project when the shell changes folders. Each session needs approval. Keep private material out. A shared relay relies on client
        routing. It cannot identify individual workers. Forwarding or misrouting can expose records or misattribute findings. Decline forwarded codes and
        channels open to unrelated callers.
      </div>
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
  const [failed, setFailed] = useState(false);
  const canPair = available && !!view && !view.recordsUnavailable;
  const automatic = view?.trust.configured && view.trust.mode === "project";
  const policyKey = JSON.stringify([view?.trust.revision, view?.providers, canPair]);
  const normalized = code.replace(/[\s-]/g, "").toLowerCase();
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
      setPending(undefined);
      setMessage("The request expired. Ask the session for a new code.");
    }, pending.expiresAt - Date.now());
    return () => clearTimeout(timer);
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
    setPending(undefined);
    setCode("");
    try {
      const next = await api.sessionMemory(enrollment, action);
      setBefore(null);
      setView(next);
      if (action.action === "inspect") {
        if (next.recordsUnavailable) return;
        if (!next.pending) throw Error();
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
      setMessage(e instanceof ApiWriteError ? e.message : "The request could not be confirmed. Refresh to check current access.");
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="session-memory" style={{ overflowWrap: "anywhere" }}>
      <Group
        id="memory-sessions"
        title="Shared Memory"
        help="Manage who can use the shared records of this enrolled project. Private records stay private unless you share a revision."
      >
        {view && <ProjectTrust key={policyKey} view={view} editable={canPair} busy={busy} change={change} />}
        <div className="ms-item-row">
          {!available ? (
            <p className="ms-help">The project is unavailable. You can still revoke individual session grants.</p>
          ) : automatic ? (
            <p className="ms-help">
              Sessions receive project access on their next eligible Memory call. Revoking access excludes the session from automatic grants.
            </p>
          ) : (
            <p className="ms-help">
              Ask the agent to call <code>project_memory_request</code> in the intended session. Compare the session ID and enter its code within five minutes.
            </p>
          )}
          <Button disabled={busy} onClick={refresh}>
            Refresh access
          </Button>
        </div>
        {failed && <Notice tone="danger">Shared Memory could not be loaded. Refresh access to try again.</Notice>}
        {available && view?.recordsUnavailable && (
          <Notice tone="danger">Shared records could not be listed. You can still revoke session access. Refresh access to try again.</Notice>
        )}
        {!automatic &&
          (pending && canPair ? (
            <ReviewRequest
              key={pending.id}
              pending={pending}
              root={root}
              busy={busy}
              cancel={() => setPending(undefined)}
              allow={(read, contribute) => change({ action: "allow", id: pending.id, read, contribute, trustedSession: true })}
            />
          ) : (
            available && (
              <form
                className="ms-add session-code"
                onSubmit={(e) => {
                  e.preventDefault();
                  if (/^[0-9a-f]{12}$/.test(normalized)) void change({ action: "inspect", code: normalized });
                }}
              >
                <label className="ms-field">
                  Session code
                  <input
                    className="ui-input"
                    type="text"
                    autoComplete="off"
                    spellCheck={false}
                    maxLength={32}
                    placeholder="xxxx-xxxx-xxxx"
                    value={code}
                    disabled={busy || !canPair}
                    onChange={(e) => setCode(e.target.value)}
                  />
                </label>
                <Button type="submit" disabled={busy || !canPair || !/^[0-9a-f]{12}$/.test(normalized)}>
                  Check session
                </Button>
              </form>
            )
          ))}
        {message && <p role="status">{message}</p>}
        {view && !view.grants.length && <p className="ms-empty">{automatic ? "No active session grants." : "No sessions have access."}</p>}
        {!!view?.grants.length && (
          <p className="ms-help">
            These grants reflect the last access check. Each Memory call checks eligibility again. MCP activity renews the 10-minute idle window, up to 8 hours.
            New connections require a fresh check or manual pairing. Revoked sessions stay excluded from automatic access.
          </p>
        )}
        {view?.grants.map((g) => (
          <div className="ms-item session-grant" key={g.id}>
            <div className="ms-item-main">
              <div>
                <Identity session={g} />
              </div>
              <span className="ms-label">
                {permissions(g)} · {g.source === "project" ? "Inherited from project" : "Paired manually"}
              </span>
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
      </Group>
      {available && (
        <Group
          id="memory-records"
          title="Shared records"
          help="Share a revision from Owner submissions below. Before sharing a correction, stop sharing the previous revision here. Authorized agents can still read disputed records. Stale and superseded records are hidden from agents."
        >
          {view && !view.recordsUnavailable && !view.rows.length && <p className="ms-empty">No shared records on this page.</p>}
          {!view?.recordsUnavailable &&
            view?.rows.map((row) => (
              <Disclosure
                className="ms-item ms-item-block"
                key={row.shareId}
                summary={
                  <>
                    <strong>
                      {row.kind === "owner" ? "Owner excerpt" : "Agent contribution"} · Unverified
                      {row.lifecycle === "stale" && " · Stale"}
                      {row.lifecycle === "superseded" && " · Superseded"}
                      {row.disputed && " · Disputed"}
                    </strong>{" "}
                    · <bdi>{row.body.slice(0, 90)}</bdi>
                  </>
                }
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
                <p className="ms-help">
                  Source <code>{row.source}</code>
                  <br />
                  Revision <code>{row.revision}</code>
                  <br />
                  SHA-256 <code>{row.digest}</code>
                </p>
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
              </Disclosure>
            ))}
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
        </Group>
      )}
    </div>
  );
}
