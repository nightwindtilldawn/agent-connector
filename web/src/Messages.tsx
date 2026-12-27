import { contacts, releaseHelp, releaseLabel, outcome } from "./heldContacts.ts";
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import type { WorkbenchMessage as Entry, MessageState } from "../../src/messaging/workbench-types.ts";
import { AGENTS, api, messaging, type HeldMessage, type Session } from "./api.ts";
import { CopyButton, Markdown } from "./markdown.tsx";
import { AgentLogo } from "./AgentLogo.tsx";
import { watchQuery } from "./watchQuery.ts";
import { Actions, Button, Dialog } from "./ui/index.ts";

type Participant = Entry["from"];
type NameOf = (p: Participant) => string;
const address = (p: Participant) => ("agent" in p ? p.agent + ":" + p.sessionId : p.kind);
const agentName = (p: Participant) => ("agent" in p ? (AGENTS[p.agent]?.name ?? p.agent) : p.kind === "user" ? "You" : p.kind);
const labels: Record<MessageState, string> = {
  held: "Needs approval",
  accepted: "Accepted",
  retrievable: "Waiting for pickup",
  retrieved: "Picked up",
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
  retrievable:
    "Pull replies can be collected with get_replies. When billing blocks native delivery they wait until collection or expiry. Busy sessions receive other replies after the turn ends.",
  retrieved: "Handed to the requesting session by get_replies. It isn't also delivered as a message.",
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
  retrievable: "M3 6l5-3 5 3v7H3z M3 6l5 3 5-3",
  retrieved: "M3 6l5-3 5 3v7H3z M6 10l1.5 1.5L10 9",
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
      {agentName(p).slice(0, 1).toUpperCase()}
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

// In short panes the filters or addresses scroll with the content. CSS can reset
// scrollTop to zero before ResizeObserver runs, so remember the last reading
// position relative to the content, independent of which box owns the scroll.
function keepMessagePosition(content: HTMLElement | null) {
  const pane = content?.parentElement;
  if (!content || !pane) return;
  const host = () => (getComputedStyle(content).overflowY === "visible" ? pane : content);
  const headerHeight = () => content.getBoundingClientRect().top - pane.getBoundingClientRect().top + pane.scrollTop;
  let current = host();
  let position = 0;
  // Wheel and Page Up can leave focus on a control the reader has passed.
  // Only follow focus through a resize if it was still in view beforehand.
  let away = false;
  const rememberFocus = () => {
    const focus = document.activeElement;
    if (!focus || focus === content || !pane.contains(focus)) return;
    const bounds = (content.contains(focus) ? current : pane).getBoundingClientRect();
    const rect = focus.getBoundingClientRect();
    away = rect.bottom <= bounds.top || rect.top >= bounds.bottom;
  };
  const remember = () => {
    if (!pane.clientHeight || current !== host()) return;
    position = current === pane ? pane.scrollTop - headerHeight() : content.scrollTop;
    rememberFocus();
  };
  remember();
  const observer = new ResizeObserver(() => {
    if (!pane.clientHeight) return;
    const next = host();
    if (current !== next) {
      current = next;
      current.scrollTop = position > 0 ? position + (current === pane ? headerHeight() : 0) : 0;
    }
    const focus = document.activeElement;
    if (!away && focus && focus !== content && pane.contains(focus) && focus.matches(":focus-visible")) {
      focus.scrollIntoView({ block: "nearest", inline: "nearest", behavior: "instant" });
    }
  });
  observer.observe(pane);
  pane.addEventListener("focusin", rememberFocus);
  pane.addEventListener("scroll", remember);
  content.addEventListener("scroll", remember);
  return () => {
    observer.disconnect();
    pane.removeEventListener("focusin", rememberFocus);
    pane.removeEventListener("scroll", remember);
    content.removeEventListener("scroll", remember);
  };
}

export function MessagesPage({
  changes,
  sessions,
  aliases,
  divider,
  planLimits,
  onOpenSession,
  onRefused,
  refusedNotices,
}: {
  changes: EventTarget;
  sessions: Session[];
  aliases: Record<string, { name?: string }>;
  divider: ReactNode;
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
  const journal = useRef<HTMLElement>(null);
  useLayoutEffect(() => keepMessagePosition(journal.current), []);
  const inspector = useRef<HTMLElement>(null);
  const back = useRef<HTMLButtonElement>(null);
  const showInspectorButton = useRef<HTMLButtonElement>(null);
  const [inspecting, setInspecting] = useState(false);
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
  const inspect = (focusDetails = false) => {
    setInspecting(true);
    requestAnimationFrame(() => {
      if (back.current?.offsetWidth) back.current.focus();
      else if (focusDetails) inspector.current?.querySelector<HTMLButtonElement>('[role="tab"][aria-selected="true"]')?.focus();
    });
  };
  const returnToList = () => {
    setInspecting(false);
    requestAnimationFrame(() => (journal.current?.querySelector<HTMLButtonElement>('[aria-pressed="true"]') ?? showInspectorButton.current)?.focus());
  };
  const openSession = (key: string, messageId: string) => {
    window.history.replaceState({ ...window.history.state, messageList: { selected: messageId, session, state } }, "");
    onOpenSession(key);
  };
  const held = contacts(rows?.filter((m) => m.state === "held") ?? []).size;
  const feedback = (
    <>
      {refusedNotices}
      {notice && (
        <div className="msg-feedback" role="status">
          {notice}{" "}
          <button className="msg-link" onClick={() => setNotice("")}>
            Dismiss
          </button>
        </div>
      )}
    </>
  );
  const mobileFeedback = (
    <div className="msg-mobile-feedback">
      {feedback}
      {error && <p role="alert">{error}</p>}
    </div>
  );
  return (
    <div className="msg-layout" data-inspecting={inspecting}>
      {divider}
      <main className="conversation msg-workbench">
        <header className="msg-header">
          <div className="msg-heading">
            <h2>Messages</h2>
            <div className="msg-heading-actions">
              <button className="set-button msg-narrow" ref={showInspectorButton} onClick={() => inspect(true)}>
                Inspector
              </button>
              {held > 0 && (
                <button
                  className="msg-pending"
                  onClick={() => {
                    setState("held");
                    setSession("");
                    setPanel("details");
                  }}
                >
                  {held} {held === 1 ? "pair" : "pairs"} awaiting a decision
                </button>
              )}
            </div>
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
          {feedback}
        </header>
        <section ref={journal} className="msg-journal" aria-label="Message journal">
          {error && <p role="alert">{error}</p>}
          {rows === null ? (
            !error && (
              <p className="muted" role="status">
                Loading messages…
              </p>
            )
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
                      onClick={(event) => {
                        pick(m);
                        inspect(event.detail === 0);
                      }}
                      onKeyDown={(event) => {
                        const index =
                          event.key === "ArrowDown"
                            ? i + 1
                            : event.key === "ArrowUp"
                              ? i - 1
                              : event.key === "Home"
                                ? 0
                                : event.key === "End"
                                  ? visible.length - 1
                                  : null;
                        if (index === null || event.altKey || event.metaKey || event.ctrlKey) return;
                        event.preventDefault();
                        const target = Math.max(0, Math.min(visible.length - 1, index));
                        pick(visible[target]);
                        journal.current?.querySelectorAll<HTMLButtonElement>(".msg-row-pick")[target]?.focus();
                      }}
                      aria-label={`Message from ${name(m.from)} to ${name(m.to)}, ${clock.format(m.createdAt)}, ${labels[m.state]}. ${(m.text ?? "Content unavailable").slice(0, 110)}`}
                    />
                    <div className="msg-route">
                      <span className="msg-agent">
                        <Mark p={m.from} size={15} />
                        {agentName(m.from)}
                      </span>
                      <span aria-label="to">→</span>
                      <span className="msg-agent">
                        <Mark p={m.to} size={15} />
                        {agentName(m.to)}
                      </span>
                    </div>
                    <time dateTime={new Date(m.createdAt).toISOString()}>{clock.format(m.createdAt)}</time>
                    <span className="msg-preview">{m.text?.trim() || "Content unavailable"}</span>
                    <div className="msg-context">
                      <SessionTitle p={m.from} title={name(m.from)} open={(key) => openSession(key, m.id)} />
                      <span aria-label="to">→</span>
                      <SessionTitle p={m.to} title={name(m.to)} open={(key) => openSession(key, m.id)} />
                    </div>
                    <DeliveryStatus state={m.state} compact />
                  </div>
                </div>
              );
            })
          )}
          {rows && rows.length >= 100 && <p className="muted">Showing the latest 100 messages and outstanding approvals.</p>}
        </section>
      </main>
      <aside ref={inspector} className="details msg-inspector" aria-label="Message inspector">
        <nav aria-label="Message sidebar">
          <button className="msg-narrow" ref={back} onClick={returnToList}>
            ← Messages
          </button>
          <div role="tablist" aria-label="Inspector views">
            {(["details", "limits"] as const).map((tab) => (
              <button
                key={tab}
                role="tab"
                id={"msg-tab-" + tab}
                aria-controls={"msg-panel-" + tab}
                aria-selected={panel === tab}
                tabIndex={panel === tab ? 0 : -1}
                onClick={() => setPanel(tab)}
                onKeyDown={(e) => {
                  let next: typeof tab;
                  if (e.key === "Home") next = "details";
                  else if (e.key === "End") next = "limits";
                  else if (e.key === "ArrowLeft" || e.key === "ArrowRight") next = tab === "details" ? "limits" : "details";
                  else return;
                  e.preventDefault();
                  setPanel(next);
                  document.getElementById("msg-tab-" + next)?.focus();
                }}
              >
                {tab === "details" ? "Details" : "Plan limits"}
              </button>
            ))}
          </div>
        </nav>
        <div id="msg-panel-limits" role="tabpanel" aria-labelledby="msg-tab-limits" hidden={panel !== "limits"}>
          {panel === "limits" && (
            <div className="msg-inspector-scroll" role="region" aria-label="Plan usage" tabIndex={0}>
              {mobileFeedback}
              {planLimits}
            </div>
          )}
        </div>
        <div key={active?.id} id="msg-panel-details" role="tabpanel" aria-labelledby="msg-tab-details" hidden={panel !== "details"}>
          {panel === "details" &&
            (active && rows ? (
              <>
                <MessageParties m={active} name={name} ambiguous={ambiguous} openSession={(key) => openSession(key, active.id)} />
                <MessageDetails
                  mobileFeedback={mobileFeedback}
                  openSession={(key) => openSession(key, active.id)}
                  onRefused={onRefused}
                  notify={(msg) => setNotice(msg ? name(active.from) + " → " + name(active.to) + " · " + msg : "")}
                  m={active}
                  rows={rows}
                  name={name}
                  pick={(message) => {
                    pick(message);
                    inspector.current?.querySelector<HTMLButtonElement>("#msg-tab-details")?.focus({ preventScroll: true });
                  }}
                  refresh={() => changes.dispatchEvent(new Event("change"))}
                />
              </>
            ) : (
              <div className="msg-inspector-scroll">
                {mobileFeedback}
                <p className="muted pad">Select a message to see its details.</p>
              </div>
            ))}
        </div>
      </aside>
    </div>
  );
}

export function MessageContent({ text }: { text: string | null }) {
  return text === null ? <p className="msg-note">Content unavailable</p> : <ReadableMessage text={text} />;
}

function ReadableMessage({ text }: { text: string }) {
  const body = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const [clipped, setClipped] = useState(false);
  useLayoutEffect(() => {
    const node = body.current;
    if (!node) return;
    const measure = () => {
      const { overflowX, overflowY } = getComputedStyle(node);
      setClipped(
        (node.scrollWidth > node.clientWidth && (overflowX === "hidden" || overflowX === "clip")) ||
          (node.scrollHeight > node.clientHeight && (overflowY === "hidden" || overflowY === "clip")),
      );
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => observer.disconnect();
  }, [text]);
  return (
    <div className="msg-content">
      <div ref={body} className="msg-body" tabIndex={-1}>
        <Markdown text={text} />
      </div>
      <div className="msg-reading-actions">
        <Actions>
          <CopyButton text={text} label="Copy message" />
          {clipped && (
            <Button size="sm" variant="quiet" aria-haspopup="dialog" onClick={() => setOpen(true)}>
              Expand
            </Button>
          )}
        </Actions>
      </div>
      <Dialog open={open} title="Message" wide onClose={() => setOpen(false)} returnFocus={body}>
        <div className="msg-body" tabIndex={0}>
          <Markdown text={text} />
        </div>
      </Dialog>
    </div>
  );
}

function MessageParties({ m, name, ambiguous, openSession }: { m: Entry; name: NameOf; ambiguous: Set<string>; openSession: (key: string) => void }) {
  return (
    <header className="msg-parties">
      <h2 className="sr-only">Message details</h2>
      {[m.from, m.to].map((p, i) => (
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
    </header>
  );
}

export function MessageDetails({
  mobileFeedback,
  m,
  rows,
  name,
  pick,
  refresh,
  notify,
  onRefused,
  openSession,
}: {
  mobileFeedback: ReactNode;
  openSession: (key: string) => void;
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
  const run = async (action: "manual" | "approve" | "decline" | "stop" | "extend" | "resend") => {
    setBusy(true);
    notify("");
    try {
      if (action === "manual") {
        await messaging.post("pairs", { action: "revoke", a: address(m.from), b: address(m.to) });
        notify("Pair set to ask again. This applies while first-contact approval is required.");
      } else if (action === "approve" || action === "decline") {
        const result = await api.decideHeld(m.id, action, m.decisionKey);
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
            outcome(result),
          );
        } else {
          notify(action === "approve" ? outcome(result) : "Message declined.");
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
  const exchangeHeading = useRef<HTMLHeadingElement>(null);
  const longBody = !!m.text && (m.text.length > 600 || m.text.split("\n").length > 8);
  const undelivered = m.state === "failed" || m.state === "uncertain";
  // The engine's own messages are its team wake-ups and its notices about branches and checks. It sends none of them
  // again on request (Messenger.sendRequest): each says where it is handled instead.
  const byEngine = !("agent" in m.from) && m.from.kind === "system";
  const aboutBranch = !("agent" in m.from) && m.from.component === "development";
  const canAttemptAgain = undelivered && m.text !== null && !byEngine;
  return (
    <div ref={keepMessagePosition} className="msg-detail-body msg-inspector-scroll" role="region" aria-label="Message content and exchange" tabIndex={0}>
      {mobileFeedback}
      <section>
        <div className="msg-evidence">
          <DeliveryStatus state={m.state} />
          <time dateTime={new Date(m.updatedAt).toISOString()} title={new Date(m.updatedAt).toLocaleString()}>
            {clock.format(m.updatedAt)}
          </time>
        </div>
        {m.reason && <p className="msg-note">{m.reason}</p>}
        {m.state === "held" && (
          <>
            <p className="msg-note">
              {releaseHelp(m.pairApproved)}
              {m.expiresAt ? " Expires at " + clock.format(m.expiresAt) + "." : ""}
            </p>
            <div className="msg-controls">
              <button className="set-button" disabled={busy} onClick={() => run("approve")}>
                {releaseLabel(m.pairApproved)}
              </button>
              <button className="set-button msg-danger" disabled={busy} onClick={() => run("decline")}>
                Decline this message
              </button>
            </div>
          </>
        )}
        {"agent" in m.from && (
          <div className="msg-note">
            <button className="set-button" disabled={busy} onClick={() => run("manual")}>
              Ask again for this pair
            </button>{" "}
            Removes pair approval. Inactive while first-contact approval is off.
          </div>
        )}
        {undelivered && byEngine && (
          <p className="msg-note">
            {aboutBranch
              ? "Agent Connector sent this about a branch or its checks. What it is about is under Development on the project's Team page, and the session is told there again."
              : "Agent Connector sent this for a team run. If it needs anything from you, that is under “Needs you” on the project's Team page."}
          </p>
        )}
        {canAttemptAgain &&
          (m.resendOriginKnown ? (
            confirm ? (
              <div className="message-confirm">
                <p>The recipient may receive this twice or execute the request twice.</p>
                <div className="msg-controls">
                  <button className="set-button" disabled={busy} onClick={() => run("resend")}>
                    Confirm Send Again
                  </button>
                  <button className="set-button" disabled={busy} onClick={() => setConfirm(false)}>
                    Cancel
                  </button>
                </div>
              </div>
            ) : (
              <div className="msg-controls">
                <button className="set-button" disabled={busy} onClick={() => setConfirm(true)}>
                  Send Again
                </button>
              </div>
            )
          ) : (
            <p className="msg-note">The original relay was not recorded. Send Again is unavailable.</p>
          ))}
        {longBody && (
          <button
            className="msg-link msg-jump"
            onClick={() => {
              exchangeHeading.current?.focus({ preventScroll: true });
              exchangeHeading.current?.scrollIntoView({ block: "start" });
            }}
          >
            Go to exchange
          </button>
        )}
        <MessageContent text={m.text} />
        {m.requireReply && <p className="msg-note">Reply requested</p>}
        {m.replyTo && related("In reply to", m.replyTo)}
        {m.resendOf && related("Sent again from", m.resendOf)}
        {rows.filter((r) => r.replyTo === m.id || r.resendOf === m.id).map((r) => related(r.resendOf === m.id ? "New attempt" : "Reply", r.id))}
      </section>
      <section>
        <h2 ref={exchangeHeading} tabIndex={-1}>
          Exchange
        </h2>
        {m.exchange ? (
          <>
            <div className="msg-budget">
              <span>Messages used</span>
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
                  className="set-button"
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
                    <button className="set-button" disabled={busy}>
                      Add to budget
                    </button>
                    <button
                      type="button"
                      className="set-button"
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
                      <button className="set-button msg-danger-confirm" disabled={busy} onClick={() => run("stop")}>
                        Confirm stop
                      </button>
                      <button className="set-button" disabled={busy} onClick={() => setStopPrompt(false)}>
                        Cancel
                      </button>
                    </div>
                  </div>
                ) : (
                  <button
                    className="set-button msg-stop"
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
            Evidence: evidence[m.state],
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
