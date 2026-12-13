// Messaging's permission subpages: projects and directions, approved session
// pairs and agent access. Each record is shown by what it means (whose
// sessions, which way) and keeps its full identifiers under Details; a session
// that's no longer in the session list keeps its record, marked "Not found".
// Every change goes through the same workbench routes as before.
import { useMemo, useState } from "react";
import { AGENTS, type Session } from "./api.ts";
import {
  AgentIdentity,
  Confirm,
  Filters,
  folderName,
  Group,
  providerName,
  resolveSession,
  SESSION_KEY,
  SessionIdentity,
  SessionPicker,
  sessionTitle,
  shortDate,
  TechnicalDetails,
} from "./settingsParts.tsx";

/** Runs a change through a messaging route; resolves true when it was accepted. */
export type Act = (route: string, body: unknown, success: string) => Promise<boolean>;

type Subject = { kind: "session"; agent: string; sessionId: string } | { kind: "integration"; integration: string };
export interface PermissionData {
  registered: Array<{ root: string; display: string }>;
  directions: Array<{ from: string; to: string; replies: boolean }>;
  manual: Array<{ a: string; b: string; createdAt: number }>;
  pairs: Array<{ a: string; b: string; createdAt?: number }>;
  revocations: Array<{ subject: Subject; revokedAt?: number; reason?: string | null }>;
}

const matches = (query: string, ...texts: Array<string | null | undefined>) => {
  const q = query.trim().toLowerCase();
  return !q || texts.some((t) => t?.toLowerCase().includes(q));
};

// ---- Projects and directions ----

export function ProjectsPage({ data, act, busy }: { data: PermissionData; act: Act; busy: boolean }) {
  const [path, setPath] = useState("");
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const [replies, setReplies] = useState(true);
  const name = (root: string) => {
    const p = data.registered.find((r) => r.root === root);
    return folderName(p?.display ?? root);
  };
  return (
    <div className="ms-page">
      <Group
        id="ms-projects"
        title="Projects"
        help="A registered folder is one project. Sessions working in the same project may message each other; across projects they need a direction."
      >
        {data.registered.length === 0 && <p className="ms-empty">No projects registered yet.</p>}
        <ul className="ms-list">
          {data.registered.map((p) => (
            <li key={p.root} className="ms-item">
              <span className="ms-item-main">
                <span className="ms-id-title">{folderName(p.display)}</span>
                <span className="ms-path" title={p.display}>
                  {p.display}
                </span>
              </span>
              <Confirm
                label="Remove"
                question={`Remove ${folderName(p.display)} from projects?`}
                danger
                disabled={busy}
                onConfirm={() => act("projects", { action: "unregister", path: p.root }, "Project removed.")}
              />
            </li>
          ))}
        </ul>
        <form
          className="ms-add"
          onSubmit={async (e) => {
            e.preventDefault();
            if (await act("projects", { action: "register", path }, "Project added.")) setPath("");
          }}
        >
          <label className="ms-field grow" htmlFor="ms-project-path">
            <span>Add a project folder</span>
            <input
              id="ms-project-path"
              className="ms-input"
              required
              value={path}
              onChange={(e) => setPath(e.target.value)}
              placeholder="C:\\path\\to\\project"
            />
          </label>
          <button type="submit" className="ms-button" disabled={busy || !path.trim()}>
            Add project
          </button>
        </form>
      </Group>

      <Group
        id="ms-directions"
        title="Directions"
        help="A direction lets sessions in one project start messages to sessions in another. With replies allowed, the other side may answer within that exchange; starting its own messages back needs the opposite direction."
      >
        {data.directions.length === 0 && <p className="ms-empty">No directions: sessions only message within their own project.</p>}
        <ul className="ms-list">
          {data.directions.map((d) => (
            <li key={`${d.from}\n${d.to}`} className="ms-item">
              <span className="ms-item-main">
                <span className="ms-route">
                  <span title={d.from}>{name(d.from)}</span>
                  <span className="ms-arrow" role="img" aria-label="to">
                    →
                  </span>
                  <span title={d.to}>{name(d.to)}</span>
                </span>
                <span className="ms-help">{d.replies ? "Replies allowed in each exchange" : "One way: no replies"}</span>
              </span>
              <Confirm
                label="Remove"
                question={`Stop ${name(d.from)} from messaging ${name(d.to)}?`}
                danger
                disabled={busy}
                onConfirm={() => act("directions", { ...d, action: "remove" }, "Direction removed.")}
              />
            </li>
          ))}
        </ul>
        {data.registered.length >= 2 ? (
          <form
            className="ms-add"
            onSubmit={async (e) => {
              e.preventDefault();
              if (await act("directions", { action: "allow", from, to, replies }, "Direction allowed.")) {
                setFrom("");
                setTo("");
              }
            }}
          >
            <label className="ms-field" htmlFor="ms-dir-from">
              <span>From</span>
              <select id="ms-dir-from" className="ms-input" required value={from} onChange={(e) => setFrom(e.target.value)}>
                <option value="">Choose a project</option>
                {data.registered.map((p) => (
                  <option key={p.root} value={p.root}>
                    {folderName(p.display)}
                  </option>
                ))}
              </select>
            </label>
            <label className="ms-field" htmlFor="ms-dir-to">
              <span>To</span>
              <select id="ms-dir-to" className="ms-input" required value={to} onChange={(e) => setTo(e.target.value)}>
                <option value="">Choose a project</option>
                {data.registered
                  .filter((p) => p.root !== from)
                  .map((p) => (
                    <option key={p.root} value={p.root}>
                      {folderName(p.display)}
                    </option>
                  ))}
              </select>
            </label>
            <label className="ms-check">
              <input type="checkbox" checked={replies} onChange={(e) => setReplies(e.target.checked)} /> Allow replies
            </label>
            <button type="submit" className="ms-button" disabled={busy || !from || !to || from === to}>
              Add direction
            </button>
          </form>
        ) : (
          <p className="ms-help">Register two projects to add a direction between them.</p>
        )}
      </Group>
    </div>
  );
}

// ---- Session pairs ----

export function PairsPage({ data, sessions, act, busy }: { data: PermissionData; sessions: Session[]; act: Act; busy: boolean }) {
  const byKey = useMemo(() => new Map(sessions.map((s) => [s.key, s])), [sessions]);
  const [query, setQuery] = useState("");
  const [provider, setProvider] = useState("");
  const [adding, setAdding] = useState(false);
  const [a, setA] = useState("");
  const [b, setB] = useState("");
  const rows = data.pairs.map((p) => ({ ...p, left: resolveSession(p.a, byKey), right: resolveSession(p.b, byKey) }));
  const providers = [...new Set(rows.flatMap((r) => [r.left.agent, r.right.agent]))].sort();
  const shown = rows.filter(
    (r) =>
      (!provider || r.left.agent === provider || r.right.agent === provider) &&
      matches(query, sessionTitle(r.left), sessionTitle(r.right), providerName(r.left.agent), providerName(r.right.agent), r.a, r.b),
  );
  const invalid = !SESSION_KEY.test(a) || !SESSION_KEY.test(b) || a === b;
  return (
    <div className="ms-page">
      <Group
        id="ms-pairs"
        title="Approved session pairs"
        help="Two sessions you've let talk: either may message the other without asking you first. A pair doesn't grant project access; sessions in different projects still need a direction."
      >
        {rows.length > 0 && (
          <Filters query={query} onQuery={setQuery} provider={provider} onProvider={setProvider} providers={providers} placeholder="Search pairs" />
        )}
        {rows.length === 0 && <p className="ms-empty">No approved pairs. When you allow a first-contact message, its two sessions appear here.</p>}
        {rows.length > 0 && shown.length === 0 && <p className="ms-empty">No pairs match.</p>}
        <ul className="ms-list">
          {shown.map((r) => (
            <li key={`${r.a}\n${r.b}`} className="ms-item ms-item-block">
              <div className="ms-item-row">
                <span className="ms-pair">
                  <SessionIdentity who={r.left} />
                  <span className="ms-arrow" role="img" aria-label="and">
                    ↔
                  </span>
                  <SessionIdentity who={r.right} />
                </span>
                <Confirm
                  label="Revoke"
                  question="Require manual approval for this pair, even in selected projects?"
                  danger
                  disabled={busy}
                  onConfirm={() => act("pairs", { action: "revoke", a: r.a, b: r.b }, "Approval revoked.")}
                />
              </div>
              <TechnicalDetails
                rows={[
                  ["Session", r.a],
                  ["Session", r.b],
                ]}
                note={
                  <>
                    {r.createdAt ? `Approved ${shortDate(r.createdAt)}. ` : ""}
                    {!r.left.found || !r.right.found
                      ? "A session marked Not found isn't in the session list now (it may have ended long ago, or be hidden); the approval is kept until you revoke it."
                      : ""}
                  </>
                }
              />
            </li>
          ))}
        </ul>
        {!adding ? (
          <div className="ms-actions start">
            <button type="button" className="ms-button" onClick={() => setAdding(true)} disabled={busy}>
              Manage a pair…
            </button>
          </div>
        ) : (
          <form
            className="ms-add ms-panel"
            onSubmit={async (e) => {
              e.preventDefault();
              if (await act("pairs", { action: "approve", a, b }, "Pair approved.")) {
                setA("");
                setB("");
                setAdding(false);
              }
            }}
          >
            <SessionPicker id="ms-pair-a" label="First session" value={a} onChange={setA} sessions={sessions} />
            <SessionPicker id="ms-pair-b" label="Second session" value={b} onChange={setB} sessions={sessions} />
            <span className="ms-actions">
              <button type="button" className="ms-button" onClick={() => setAdding(false)}>
                Cancel
              </button>
              <button
                type="button"
                className="ms-button"
                disabled={busy || invalid}
                onClick={async () => {
                  if (await act("pairs", { action: "revoke", a, b }, "Pair set to ask again.")) {
                    setA("");
                    setB("");
                    setAdding(false);
                  }
                }}
              >
                Ask again for this pair
              </button>
              <button type="submit" className="ms-button primary" disabled={busy || invalid}>
                Approve pair
              </button>
            </span>
          </form>
        )}
      </Group>
      <Group
        id="ms-manual"
        title="Ask again"
        help="These pairs require manual approval even within selected projects. Ask again is inactive while Require first-contact approval is off. Approving a pair clears its exception."
      >
        {data.manual.length === 0 ? (
          <p className="ms-empty">No exceptions.</p>
        ) : (
          <ul className="ms-list">
            {data.manual.map((r) => (
              <li key={JSON.stringify([r.a, r.b])} className="ms-item" style={{ overflowWrap: "anywhere" }}>
                {r.a} ↔ {r.b}
              </li>
            ))}
          </ul>
        )}
      </Group>
    </div>
  );
}

// ---- Agent access ----

export function AccessPage({ data, sessions, act, busy }: { data: PermissionData; sessions: Session[]; act: Act; busy: boolean }) {
  const byKey = useMemo(() => new Map(sessions.map((s) => [s.key, s])), [sessions]);
  const [query, setQuery] = useState("");
  const [provider, setProvider] = useState("");
  const [revoking, setRevoking] = useState(false);
  const [scope, setScope] = useState<"session" | "integration">("session");
  const [session, setSession] = useState("");
  const [agent, setAgent] = useState("");
  const [reason, setReason] = useState("");
  const rows = data.revocations.map((r) => {
    const who = r.subject.kind === "session" ? resolveSession(`${r.subject.agent}:${r.subject.sessionId}`, byKey) : null;
    const agentId = r.subject.kind === "session" ? r.subject.agent : r.subject.integration;
    const id = r.subject.kind === "session" ? `${r.subject.agent}:${r.subject.sessionId}` : r.subject.integration;
    return { ...r, who, agentId, id };
  });
  const providers = [...new Set(rows.map((r) => r.agentId))].sort();
  const shown = rows.filter(
    (r) => (!provider || r.agentId === provider) && matches(query, r.who ? sessionTitle(r.who) : null, providerName(r.agentId), r.id, r.reason),
  );
  // Agents to revoke as a whole: the registry's, and any other an open session belongs to.
  const agents = [...new Set([...Object.keys(AGENTS), ...sessions.map((s) => s.agent)])].sort((x, y) => providerName(x).localeCompare(providerName(y)));
  const target = scope === "session" ? session : agent;
  const targetName =
    scope === "session" ? (SESSION_KEY.test(session) ? sessionTitle(resolveSession(session, byKey)) : "") : agent ? `every ${providerName(agent)} session` : "";
  const ready = scope === "session" ? SESSION_KEY.test(session) : !!agent;
  const close = () => {
    setRevoking(false);
    setSession("");
    setAgent("");
    setReason("");
  };
  return (
    <div className="ms-page">
      <Group
        id="ms-access"
        title="Revoked access"
        help="A revoked session, or every session of a revoked agent, can't use Agent Connector: it can't identify itself, list sessions or send. Its connections end at once and stay refused until you restore it."
      >
        {rows.length > 0 && (
          <Filters query={query} onQuery={setQuery} provider={provider} onProvider={setProvider} providers={providers} placeholder="Search revoked access" />
        )}
        {rows.length === 0 && <p className="ms-empty">Nothing revoked: every eligible session can use Agent Connector.</p>}
        {rows.length > 0 && shown.length === 0 && <p className="ms-empty">Nothing matches.</p>}
        <ul className="ms-list">
          {shown.map((r) => (
            <li key={r.id} className="ms-item ms-item-block">
              <div className="ms-item-row">
                <span className="ms-item-main">
                  {r.who ? <SessionIdentity who={r.who} /> : <AgentIdentity agent={r.agentId} note="Every session of this agent" />}
                  {(r.reason || r.revokedAt) && (
                    <span className="ms-help ms-indent">
                      {r.revokedAt ? `Revoked ${shortDate(r.revokedAt)}` : "Revoked"}
                      {r.reason ? ` · ${r.reason}` : ""}
                    </span>
                  )}
                </span>
                <Confirm
                  label="Restore"
                  question={
                    r.who
                      ? `Restore access for ${sessionTitle(r.who)}? It can use Agent Connector again at once.`
                      : `Restore access for every ${providerName(r.agentId)} session? They can use Agent Connector again at once.`
                  }
                  confirmLabel="Restore access"
                  disabled={busy}
                  onConfirm={() =>
                    act("access", { action: "restore", ...(r.subject.kind === "session" ? { session: r.id } : { integration: r.id }) }, "Access restored.")
                  }
                />
              </div>
              <TechnicalDetails rows={[[r.who ? "Session" : "Agent", r.id]]} />
            </li>
          ))}
        </ul>
        {!revoking ? (
          <div className="ms-actions start">
            <button type="button" className="ms-button" onClick={() => setRevoking(true)} disabled={busy}>
              Revoke access…
            </button>
          </div>
        ) : (
          <form
            className="ms-panel ms-revoke"
            onSubmit={async (e) => {
              e.preventDefault();
              const body = {
                action: "revoke",
                ...(scope === "session" ? { session } : { integration: agent }),
                ...(reason.trim() ? { reason: reason.trim() } : {}),
              };
              if (await act("access", body, "Access revoked.")) close();
            }}
          >
            <div className="segmented small" role="radiogroup" aria-label="Revoke access for">
              {(
                [
                  ["session", "One session"],
                  ["integration", "Every session of an agent"],
                ] as const
              ).map(([value, label]) => (
                // biome-ignore lint/a11y/useSemanticElements: the app's segmented control, as in General
                <button
                  key={value}
                  type="button"
                  role="radio"
                  aria-checked={scope === value}
                  className={scope === value ? "on" : ""}
                  onClick={() => setScope(value)}
                >
                  {label}
                </button>
              ))}
            </div>
            {scope === "session" ? (
              <SessionPicker id="ms-revoke-session" label="Session" value={session} onChange={setSession} sessions={sessions} />
            ) : (
              <label className="ms-field" htmlFor="ms-revoke-agent">
                <span>Agent</span>
                <select id="ms-revoke-agent" className="ms-input" value={agent} onChange={(e) => setAgent(e.target.value)}>
                  <option value="">Choose an agent</option>
                  {agents.map((x) => (
                    <option key={x} value={x}>
                      {providerName(x)}
                    </option>
                  ))}
                </select>
              </label>
            )}
            <label className="ms-field" htmlFor="ms-revoke-reason">
              <span>Reason (optional, only you see it)</span>
              <input id="ms-revoke-reason" className="ms-input" maxLength={200} value={reason} onChange={(e) => setReason(e.target.value)} />
            </label>
            {ready && (
              <p className="ms-confirm-text tone-danger" role="status">
                Revoke access for {targetName || target}? Its connections end now, and it stays refused until you restore it here.
              </p>
            )}
            <span className="ms-actions">
              <button type="button" className="ms-button" onClick={close}>
                Cancel
              </button>
              <button type="submit" className="ms-button danger" disabled={busy || !ready}>
                Revoke access
              </button>
            </span>
          </form>
        )}
      </Group>

      <Group
        id="ms-reset"
        title="Reset agent access"
        help="Replaces the agent key and ends every active connection, for every agent. Revoked records above stay as they are."
      >
        <div className="ms-actions start">
          <Confirm
            label="Reset agent access…"
            question="Replace the agent key and end every active connection now?"
            confirmLabel="Reset"
            danger
            disabled={busy}
            onConfirm={() => act("access/reset", { confirmed: true }, "Agent access reset: every connection ended.")}
          />
        </div>
      </Group>
    </div>
  );
}
