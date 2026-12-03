import { useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import type { WorkbenchMessage as Entry, MessageState } from "../../src/messaging/workbench-types.ts";
import { AGENTS, api, messaging, type HeldMessage, type Session } from "./api.ts";
import { AgentLogo } from "./AgentLogo.tsx";
import { watchQuery } from "./watchQuery.ts";

type Participant = Entry["from"];
type NameOf = (p: Participant) => string;
const address = (p: Participant) => ("agent" in p ? p.agent + ":" + p.sessionId : p.kind);
const agentName = (p: Participant) => ("agent" in p ? (AGENTS[p.agent]?.name ?? p.agent) : p.kind === "user" ? "You" : p.kind);
const labels: Record<MessageState, string> = {
  held: "Needs approval",
  accepted: "Accepted",
  queued: "Queued",
  observed: "Delivered",
  failed: "Failed",
  uncertain: "Uncertain",
  denied: "Denied",
  expired: "Expired",
};
const evidence: Record<MessageState, string> = {
  held: "Waiting for first-contact approval.",
  accepted: "Accepted for handoff. No receipt yet.",
  queued: "Queued for the recipient. Runtime confirmation is pending.",
  observed: "The recipient runtime recorded this message.",
  failed: "Delivery failed.",
  uncertain: "Delivery could not be confirmed. The message may have arrived.",
  denied: "Permission to send was denied.",
  expired: "Approval expired before dispatch.",
};
const clock = new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" });
const date = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric", year: "numeric" });
const statusPaths: Record<MessageState, string> = {
  observed: "m1.5 8 3 3 7-8 M8 10l1.5 1.5 5-6",
  held: "M5 4v8 M11 4v8",
  queued: "M8 2a6 6 0 1 0 0 12 6 6 0 0 0 0-12 M8 4.5V8l2.5 1.5",
  accepted: "M2 8h11 M9 4l4 4-4 4",
  failed: "M3 3l10 10 M13 3 3 13",
  uncertain: "M5.5 5.5a2.5 2.5 0 1 1 4 2c-1 .7-1.5 1-1.5 2.5 M8 12.5v.2",
  denied: "M8 2a6 6 0 1 0 0 12 6 6 0 0 0 0-12 M4 12l8-8",
  expired: "M4 2h8 M4 14h8 M5 2v2c0 2 2 3 3 4 1-1 3-2 3-4V2 M5 14v-2c0-2 2-3 3-4 1 1 3 2 3 4v2",
};
export function DeliveryStatus({ state, compact = false }: { state: MessageState; compact?: boolean }) {
  return (
    <span className="msg-status" data-state={state} title={labels[state] + " · " + evidence[state]}>
      <svg
        aria-hidden="true"
        width="14"
        height="14"
        viewBox="0 0 16 16"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
        strokeLinejoin="round"
      >
        <path d={statusPaths[state]} />
      </svg>
      <span className={compact && state === "observed" ? "sr-only" : undefined}>{labels[state]}</span>
    </span>
  );
}
function Mark({ p, size = 18 }: { p: Participant; size?: number }) {
  return "agent" in p ? (
    <AgentLogo agent={p.agent} size={size} />
  ) : (
    <span className="msg-person" aria-label={agentName(p)}>
      Y
    </span>
  );
}

function SessionTitle({ p, title, open, showAddress }: { p: Participant; title: string; open: (key: string) => void; showAddress?: boolean }) {
  if (!("agent" in p)) return <span className="msg-session-name">{title}</span>;
  const key = address(p);
  return (
    <a
      className="msg-session-name"
      href={"?session=" + encodeURIComponent(key)}
      title={showAddress ? title + " · " + key : title}
      aria-label={`Open ${agentName(p)} session ${title}`}
      onClick={(e) => {
        if (e.button !== 0 || e.ctrlKey || e.metaKey || e.shiftKey || e.altKey) return;
        e.preventDefault();
        open(key);
      }}
    >
      {title}
    </a>
  );
}

/** Visible names use sidebar aliases. Repeated titles get distinct labels in the list and filters. */
export function messageSessionNames(people: Map<string, Participant>, sessions: Session[], aliases: Record<string, { name?: string }>) {
  const titles = new Map(sessions.map((s) => [s.key, s.title]));
  const groups = new Map<string, string[]>();
  const names = new Map<string, string>();
  const ambiguous = new Set<string>();
  for (const [id, p] of people) {
    const title = aliases[id]?.name || titles.get(id);
    if (!title && "agent" in p) ambiguous.add(id);
    const name = title || ("agent" in p ? agentName(p) + " session" : agentName(p));
    names.set(id, name);
    const groupKey = JSON.stringify([agentName(p), name]);
    const group = groups.get(groupKey);
    if (group) group.push(id);
    else groups.set(groupKey, [id]);
  }
  for (const ids of groups.values()) {
    if (ids.length < 2) continue;
    ids.sort().forEach((id, i) => {
      names.set(id, names.get(id) + " (" + (i + 1) + ")");
      ambiguous.add(id);
    });
  }
  return { name: (p: Participant) => names.get(address(p)) ?? agentName(p), ambiguous };
}

export function MessagesPage({
  changes,
  sessions,
  aliases,
  planLimits,
  onOpenSession,
  onRefused,
  refusedNotices,
}: {
  changes: EventTarget;
  sessions: Session[];
  aliases: Record<string, { name?: string }>;
  planLimits: ReactNode;
  onOpenSession: (key: string) => void;
  onRefused: (message: HeldMessage, reason: string) => void;
  refusedNotices: ReactNode;
}) {
  const [rows, setRows] = useState<Entry[] | null>(null);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [selected, setSelected] = useState<string | null>(() => window.history.state?.messageList?.selected ?? null);
  const [session, setSession] = useState<string>(() => window.history.state?.messageList?.session ?? "");
  const [state, setState] = useState<string>(() => window.history.state?.messageList?.state ?? "");
  const [panel, setPanel] = useState<"details" | "limits">("details");
  useEffect(
    () =>
      watchQuery(
        changes,
        (signal) => messaging.get<Entry[]>("messages", signal),
        (entries) => {
          setRows(entries);
          setError("");
        },
        () => setError("Could not refresh messages."),
      ),
    [changes],
  );
  const people = new Map<string, Participant>();
  const participants = new Map<string, Participant>();
  for (const m of rows ?? []) {
    for (const p of [m.from, m.to]) people.set(address(p), p);
    for (const p of m.exchange?.participants ?? []) participants.set(address(p), p);
  }
  const { name, ambiguous } = messageSessionNames(new Map([...participants, ...people]), sessions, aliases);
  const matches = (m: Entry) => (!state || m.state === state) && (!session || address(m.from) === session || address(m.to) === session);
  const visible = rows?.filter(matches) ?? [];
  const active = visible.find((m) => m.id === selected) ?? visible[0];
  useEffect(() => {
    if (active) setSelected(active.id);
  }, [active?.id]);
  const pick = (m: Entry) => {
    if (state && m.state !== state) setState("");
    if (session && address(m.from) !== session && address(m.to) !== session) setSession("");
    setSelected(m.id);
    setPanel("details");
  };
  const openSession = (key: string, messageId: string) => {
    window.history.replaceState({ ...window.history.state, messageList: { selected: messageId, session, state } }, "");
    onOpenSession(key);
  };
  const held = rows?.filter((m) => m.state === "held").length ?? 0;
  return (
    <>
      <main className="conversation msg-workbench">
        <header className="msg-header">
          <div className="msg-heading">
            <h2>Messages</h2>
            {held > 0 && (
              <button
                className="msg-pending"
                onClick={() => {
                  setState("held");
                  setSession("");
                  setPanel("details");
                }}
              >
                {held} awaiting approval
              </button>
            )}
          </div>
          <div className="msg-filters">
            <select value={session} aria-label="Filter by session" onChange={(e) => setSession(e.target.value)}>
              <option value="">All sessions</option>
              {session && !people.has(session) && <option value={session}>Previously selected session</option>}
              {[...people]
                .sort(([, a], [, b]) => name(a).localeCompare(name(b)))
                .map(([id, p]) => (
                  <option key={id} value={id}>
                    {name(p)}
                    {"agent" in p ? " · " + agentName(p) : ""}
                  </option>
                ))}
            </select>
            <select value={state} aria-label="Filter by delivery state" onChange={(e) => setState(e.target.value)}>
              <option value="">All delivery states</option>
              {Object.entries(labels).map(([value, label]) => (
                <option key={value} value={value}>
                  {label}
                </option>
              ))}
            </select>
            {(state || session) && (
              <button
                className="msg-link"
                onClick={() => {
                  setSession("");
                  setState("");
                }}
              >
                Clear filters
              </button>
            )}
          </div>
          {refusedNotices}
          {notice && (
            <div className="msg-feedback" role="status">
              {notice}{" "}
              <button className="msg-link" onClick={() => setNotice("")}>
                Dismiss
              </button>
            </div>
          )}
        </header>
        <section className="msg-journal" aria-label="Message journal">
          {error && <p role="alert">{error}</p>}
          {rows === null ? (
            <p className="muted">Loading messages…</p>
          ) : !visible.length ? (
            <p className="muted">{rows.length ? "No messages match these filters." : "No messages yet."}</p>
          ) : (
            visible.map((m, i) => {
              const day = date.format(m.createdAt);
              return (
                <div key={m.id}>
                  {(!i || date.format(visible[i - 1].createdAt) !== day) && <h3 className="msg-date">{day === date.format(Date.now()) ? "Today" : day}</h3>}
                  <div className="msg-row" data-selected={active?.id === m.id}>
                    <button
                      className="msg-row-pick"
                      type="button"
                      title={labels[m.state] + " · " + evidence[m.state]}
                      aria-pressed={active?.id === m.id}
                      onClick={() => pick(m)}
                      aria-label={`Message from ${name(m.from)} to ${name(m.to)}, ${clock.format(m.createdAt)}, ${labels[m.state]}. ${(m.text ?? "Content unavailable").slice(0, 110)}`}
                    />
                    <div className="msg-origin msg-agent">
                      <Mark p={m.from} />
                      <strong>{agentName(m.from)}</strong>
                    </div>
                    <span className="msg-arrow" aria-label="to">
                      →
                    </span>
                    <div className="msg-destination msg-agent">
                      <Mark p={m.to} />
                      <strong>{agentName(m.to)}</strong>
                    </div>
                    <time dateTime={new Date(m.createdAt).toISOString()}>{clock.format(m.createdAt)}</time>
                    <div className="msg-origin-title">
                      <SessionTitle p={m.from} title={name(m.from)} open={(key) => openSession(key, m.id)} />
                    </div>
                    <div className="msg-destination-title">
                      <SessionTitle p={m.to} title={name(m.to)} open={(key) => openSession(key, m.id)} />
                    </div>
                    <div className="msg-snippet">
                      <span className="msg-preview">{m.text?.trim() || "Content unavailable"}</span>
                      <DeliveryStatus state={m.state} compact />
                    </div>
                  </div>
                </div>
              );
            })
          )}
          {rows && rows.length >= 100 && <p className="muted">Showing the latest 100 messages and outstanding approvals.</p>}
        </section>
      </main>
      <aside className="details msg-inspector">
        <nav aria-label="Message sidebar">
          <button aria-pressed={panel === "details"} onClick={() => setPanel("details")}>
            Details
          </button>
          <button aria-pressed={panel === "limits"} onClick={() => setPanel("limits")}>
            Plan limits
          </button>
        </nav>
        {panel === "limits" ? (
          planLimits
        ) : active && rows ? (
          <MessageDetails
            openSession={(key) => openSession(key, active.id)}
            ambiguous={ambiguous}
            onRefused={onRefused}
            notify={(msg) => setNotice(msg ? name(active.from) + " → " + name(active.to) + " · " + msg : "")}
            key={active.id}
            m={active}
            rows={rows}
            name={name}
            pick={pick}
            refresh={() => changes.dispatchEvent(new Event("change"))}
          />
        ) : (
          <p className="muted pad">Select a message to see its details.</p>
        )}
      </aside>
    </>
  );
}

function MessageContent({ text }: { text: string | null }) {
  const preview = useRef<HTMLParagraphElement>(null);
  const reader = useRef<HTMLDialogElement>(null);
  const title = useId();
  const [clipped, setClipped] = useState(false);
  useLayoutEffect(() => {
    const node = preview.current;
    if (!node) return;
    const measure = () => setClipped(node.scrollHeight > node.clientHeight + 1);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => observer.disconnect();
  }, [text]);
  return (
    <div className="msg-content">
      <p className="msg-body" ref={preview}>
        {text ?? "Content unavailable"}
      </p>
      {text !== null && clipped && (
        <>
          <button className="msg-link" aria-haspopup="dialog" onClick={() => reader.current?.showModal()}>
            Read full message
          </button>
          <dialog ref={reader} className="msg-reader" aria-labelledby={title}>
            <header>
              <h2 id={title}>Full message</h2>
              <button className="msg-link" onClick={() => reader.current?.close()}>
                Close
              </button>
            </header>
            <p tabIndex={0} aria-label="Message text">
              {text}
            </p>
          </dialog>
        </>
      )}
    </div>
  );
}

function MessageDetails({
  m,
  rows,
  name,
  pick,
  refresh,
  notify,
  onRefused,
  ambiguous,
  openSession,
}: {
  openSession: (key: string) => void;
  ambiguous: Set<string>;
  notify: (message: string) => void;
  onRefused: (message: HeldMessage, reason: string) => void;
  m: Entry;
  rows: Entry[];
  name: NameOf;
  pick: (m: Entry) => void;
  refresh: () => void;
}) {
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);

  const [more, setMore] = useState("1");
  const [editingBudget, setEditingBudget] = useState(false);
  const extendButton = useRef<HTMLButtonElement>(null);
  const restoreBudgetFocus = useRef(false);
  useLayoutEffect(() => {
    if (!editingBudget && !busy && restoreBudgetFocus.current) {
      extendButton.current?.focus();
      restoreBudgetFocus.current = false;
    }
  }, [editingBudget, busy]);
  const [stopPrompt, setStopPrompt] = useState(false);
  const run = async (action: "approve" | "decline" | "stop" | "extend" | "resend") => {
    setBusy(true);
    notify("");
    try {
      if (action === "approve" || action === "decline") {
        const result = await api.decideHeld(m.id, action);
        if (action === "approve" && result.state === "denied" && result.id) {
          const from = "agent" in m.from ? { ...m.from, agentName: agentName(m.from) } : m.from;
          onRefused(
            {
              id: m.id,
              from,
              to: { ...m.to, agentName: agentName(m.to) },
              requireReply: m.requireReply,
              text: null,
              reason: m.reason,
              createdAt: m.createdAt,
              expiresAt: m.expiresAt,
            },
            result.reason ?? "Approval was refused.",
          );
        } else {
          notify(result.reason ?? (action === "approve" ? "Approval recorded." : "Message declined."));
        }
      } else if (action === "resend") {
        const slot = "ac-resend/" + m.id;
        const key = sessionStorage.getItem(slot) ?? crypto.randomUUID();
        sessionStorage.setItem(slot, key);
        const result = await messaging.post<{ id: string | null; state: MessageState; reason?: string }>("messages/" + m.id + "/resend", {
          confirmed: true,
          idempotencyKey: key,
        });
        sessionStorage.removeItem(slot);
        notify(result.reason ?? "New attempt recorded.");
        setConfirm(false);
      } else {
        await messaging.post("exchanges/" + m.exchangeId + "/" + action, { more: Number(more) });
        if (action === "extend") {
          restoreBudgetFocus.current = true;
          setEditingBudget(false);
          setMore("1");
        }
        notify(action === "extend" ? "Exchange extended." : "Exchange stopped.");
      }
      refresh();
    } catch (e) {
      notify((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  const related = (label: string, id: string) => {
    const item = rows.find((r) => r.id === id);
    return (
      <div key={label + id} className="msg-relation">
        <span>{label}</span>
        {item ? (
          <button className="msg-link" onClick={() => pick(item)}>
            {name(item.from)} · {clock.format(item.createdAt)}
          </button>
        ) : (
          <span>Earlier message · {id}</span>
        )}
      </div>
    );
  };
  const parties = [m.from, m.to];
  const additional = m.exchange?.participants.filter((p) => !parties.some((e) => address(e) === address(p))) ?? [];
  const canAttemptAgain = m.text !== null && (m.state === "failed" || m.state === "uncertain");
  return (
    <div className="msg-detail-body">
      <section>
        <h2>Message details</h2>
        <div className="msg-parties">
          {parties.map((p, i) => (
            <div key={i}>
              <Mark p={p} size={21} />
              <div>
                <div className="msg-party-heading">
                  <small>{i === 0 ? "From" : "To"}</small>
                  <strong>{agentName(p)}</strong>
                </div>
                <SessionTitle p={p} title={name(p)} open={openSession} showAddress={ambiguous.has(address(p))} />
              </div>
            </div>
          ))}
        </div>
        <div className="msg-evidence">
          <DeliveryStatus state={m.state} />
          <time dateTime={new Date(m.updatedAt).toISOString()} title={new Date(m.updatedAt).toLocaleString()}>
            {clock.format(m.updatedAt)}
          </time>
        </div>
        <p className="msg-note">{evidence[m.state]}</p>
        {m.reason && <p className="msg-note">{m.reason}</p>}
        <MessageContent text={m.text} />
        {m.state === "held" && (
          <>
            <p className="msg-note">
              Allow approves future contact between these sessions.{m.expiresAt ? " Expires at " + clock.format(m.expiresAt) + "." : ""}
            </p>
            <div className="msg-controls">
              <button disabled={busy} onClick={() => run("approve")}>
                Allow
              </button>
              <button className="msg-danger" disabled={busy} onClick={() => run("decline")}>
                Decline
              </button>
            </div>
          </>
        )}
        {m.requireReply && <p className="msg-note">Reply requested</p>}
        {m.replyTo && related("In reply to", m.replyTo)}
        {m.resendOf && related("Sent again from", m.resendOf)}
        {rows.filter((r) => r.replyTo === m.id || r.resendOf === m.id).map((r) => related(r.resendOf === m.id ? "New attempt" : "Reply", r.id))}
        {canAttemptAgain &&
          (m.resendOriginKnown ? (
            confirm ? (
              <div className="message-confirm">
                <p>The recipient may receive this twice or execute the request twice.</p>
                <div className="msg-controls">
                  <button disabled={busy} onClick={() => run("resend")}>
                    Confirm Send Again
                  </button>
                  <button disabled={busy} onClick={() => setConfirm(false)}>
                    Cancel
                  </button>
                </div>
              </div>
            ) : (
              <div className="msg-controls">
                <button disabled={busy} onClick={() => setConfirm(true)}>
                  Send Again
                </button>
              </div>
            )
          ) : (
            <p className="msg-note">The original relay was not recorded. Send Again is unavailable.</p>
          ))}
      </section>
      <section>
        <h2>Exchange details</h2>
        {m.exchange ? (
          <>
            <div className="msg-budget">
              <span>Agent sends</span>
              <strong>
                {m.exchange.used} / {m.exchange.budget}
              </strong>
            </div>
            <meter aria-label="Exchange budget used" value={m.exchange.used} min={0} max={m.exchange.budget} />
            <p className="msg-note">Exchange {m.exchange.state}.</p>
            {!!additional.length && (
              <div className="msg-other">
                <small>Also in this exchange</small>
                {additional.map((p) => (
                  <span key={address(p)}>
                    <Mark p={p} />
                    <SessionTitle p={p} title={name(p)} open={openSession} />
                  </span>
                ))}
              </div>
            )}
            {m.exchange.state !== "stopped" && (
              <div className="msg-exchange-actions">
                <button
                  className="msg-link"
                  disabled={busy}
                  aria-expanded={editingBudget}
                  ref={extendButton}
                  onClick={() => {
                    setEditingBudget(!editingBudget);
                    setMore("1");
                    setStopPrompt(false);
                  }}
                >
                  Extend budget
                </button>
                {editingBudget && (
                  <form
                    className="msg-controls msg-add-sends"
                    onSubmit={(e) => {
                      e.preventDefault();
                      if (!busy) void run("extend");
                    }}
                  >
                    <input
                      autoFocus
                      type="number"
                      aria-label="Additional agent sends"
                      required
                      min={1}
                      max={50}
                      step={1}
                      value={more}
                      onChange={(e) => setMore(e.target.value)}
                    />
                    <button disabled={busy}>Add to budget</button>
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => {
                        setEditingBudget(false);
                        extendButton.current?.focus();
                      }}
                    >
                      Cancel
                    </button>
                  </form>
                )}
                {stopPrompt ? (
                  <div className="msg-stop-confirm">
                    <p className="msg-note">Stopping this exchange blocks future sends in it.</p>
                    <div className="msg-controls">
                      <button className="msg-danger" disabled={busy} onClick={() => run("stop")}>
                        Confirm stop
                      </button>
                      <button disabled={busy} onClick={() => setStopPrompt(false)}>
                        Cancel
                      </button>
                    </div>
                  </div>
                ) : (
                  <button
                    className="msg-stop"
                    disabled={busy}
                    onClick={() => {
                      setStopPrompt(true);
                      setEditingBudget(false);
                    }}
                  >
                    Stop exchange…
                  </button>
                )}
              </div>
            )}
          </>
        ) : (
          <p className="msg-note">No exchange budget has been reserved.</p>
        )}
      </section>
      <details className="msg-technical">
        <summary>Technical details</summary>
        <dl>
          {Object.entries({
            Message: m.id,
            Exchange: m.exchangeId,
            Sender: address(m.from),
            Recipient: address(m.to),
            Created: new Date(m.createdAt).toLocaleString(),
            Updated: new Date(m.updatedAt).toLocaleString(),
            State: m.state,
            Receipt: m.receipt,
            "Reply to": m.replyTo,
            "Resend of": m.resendOf,
          })
            .filter(([, v]) => v != null)
            .map(([k, v]) => (
              <div key={k}>
                <dt>{k}</dt>
                <dd>{v}</dd>
              </div>
            ))}
        </dl>
      </details>
    </div>
  );
}
