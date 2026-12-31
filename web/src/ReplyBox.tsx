// The bottom of a conversation, by what the session can do now:
// - active: a composer for a session that currently allows replies;
// - ended: one line, "Session ended", with the command to resume it;
// - not connected: one line saying what is missing, such as a plugin;
// - read-only: one line naming the agent (DeepSeek Harness, Grok CLI, Grok Bot; Codex when its
//   program can't be found).
// Which state applies is decided exactly as before; only how it looks changed.
import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { AGENTS, api, ApiReadError, type ReplyStatus, type Session, type StopStatus } from "./api.ts";
import { CopyButton } from "./markdown.tsx";
import { OpenInApp } from "./OpenInApp.tsx";
import { replyDrafts } from "./reply-drafts.ts";
import { FieldMessage, IconButton } from "./ui/index.ts";

const NOTE: Record<ReplyStatus["state"], string> = {
  waiting: "Sent. Waiting for the session to pick it up…",
  taken: "Queued · it goes in when the current turn ends",
  started: "Delivered.",
  refused: "The session didn't take it",
};
/** Failed status checks in a row (one a second) before the line says it can't tell. */
const LOST_AFTER = 5;

/** A filled square: the usual "stop" mark. */
function StopMark() {
  return (
    <svg width="14" height="14" viewBox="0 0 14 14" aria-hidden="true">
      <rect x="2" y="2" width="10" height="10" rx="2" fill="currentColor" />
    </svg>
  );
}

function ArrowUp() {
  return (
    <svg
      width="16"
      height="16"
      viewBox="0 0 20 20"
      fill="none"
      stroke="currentColor"
      strokeWidth="2.2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M10 16V4M5 9l5-5 5 5" />
    </svg>
  );
}

const drafts = replyDrafts();
export const observeReplyHolds = drafts.observeHolds;
export const keepDraftsForReload = drafts.keepForReload;

/** The field's tallest, before it scrolls inside (also capped at 40% of the window). */
const MAX_FIELD = 240;

/**
 * Sizes the field to its text. Empty, it keeps the stylesheet's one-line
 * height: the placeholder is never measured, as Chrome counts a wrapped
 * placeholder in scrollHeight. Below the cap the field can't scroll at all
 * (overflow hidden, scrolled to the top), so its caret, text and placeholder
 * always sit where the padding puts them; past the cap it scrolls inside.
 * Measured with no scrollbar, which would narrow the field and rewrap it.
 */
function fitField(el: HTMLTextAreaElement) {
  const cap = Math.min(MAX_FIELD, window.innerHeight * 0.4);
  el.style.overflowY = "hidden";
  el.style.height = "";
  if (el.value) {
    const line = el.offsetHeight;
    el.style.height = "auto";
    const needed = Math.max(line, el.scrollHeight);
    el.style.height = `${Math.min(needed, Math.max(cap, line))}px`;
    if (needed > cap) {
      el.style.overflowY = "auto";
      return;
    }
  }
  el.scrollTop = 0;
}

/**
 * The composer: one surface holding the field and its send button; Enter
 * sends, Shift+Enter adds a line. Under it, one quiet line: how the last reply
 * stands, or that words wait for the current turn, and the session's
 * "Open in …" action. That line keeps its height, so nothing jumps.
 */
export function ReplyBox({ session, working }: { session: Session; working?: boolean }) {
  const composing = session.reply?.kind === "composer" || (!session.reply && session.reachable);
  const current = () => drafts.get(session.key);
  const draft = useSyncExternalStore(drafts.subscribe, current, current);
  const { text, busy, error } = draft;
  const receipt = () => drafts.receipt(session.key);
  const sent = useSyncExternalStore(drafts.subscribe, receipt, receipt);
  const field = useRef<HTMLTextAreaElement>(null);
  // The field grows with its text, then scrolls inside: measured again when the
  // text changes, and when what it depends on does: the field's width (window,
  // sidebar, column width), the window's height (the cap) and the font.
  // biome-ignore lint/correctness/useExhaustiveDependencies: text isn't read here; a new draft is the cue to measure the field again
  useLayoutEffect(() => {
    if (composing && field.current) fitField(field.current);
  }, [text, composing]);
  useEffect(() => {
    const el = field.current;
    if (!composing || !el) return;
    // The surface's width, not the field's: the field's own scrollbar (past the cap)
    // changes the field's width and would set this off again.
    const surface = el.parentElement ?? el;
    let width = surface.clientWidth;
    const refit = () => fitField(el);
    // Only a new width needs a new height; height changes (the field's own) are ignored.
    const observer = new ResizeObserver(() => {
      if (surface.clientWidth === width) return;
      width = surface.clientWidth;
      refit();
    });
    observer.observe(surface);
    window.addEventListener("resize", refit);
    let live = true;
    document.fonts?.ready.then(() => live && refit());
    return () => {
      live = false;
      observer.disconnect();
      window.removeEventListener("resize", refit);
    };
  }, [composing]);

  // "Delivered" says so briefly, then the line goes back to the session's state.
  useEffect(() => {
    if (sent?.state !== "started") return;
    // Expire this exact receipt even if the owner switches conversations.
    window.setTimeout(() => drafts.updateReceipt(session.key, sent, null), 3000);
  }, [sent, session.key]);

  // Only poll while this conversation is open. A single 404 can be transient,
  // but settled replies eventually expire and the engine forgets their IDs.
  const [lost, setLost] = useState<ReplyStatus>();
  useEffect(() => {
    if (sent?.state !== "waiting" && sent?.state !== "taken") return;
    let misses = 0;
    let checking = false;
    const timer = window.setInterval(async () => {
      if (checking) return;
      checking = true;
      try {
        const status = await api.replyStatus(session.key, sent.id);
        drafts.updateReceipt(session.key, sent, status);
      } catch (error) {
        if (++misses >= LOST_AFTER) {
          if (error instanceof ApiReadError && error.status === 404) drafts.updateReceipt(session.key, sent, { state: "unknown" });
          else setLost(sent);
        }
      } finally {
        checking = false;
      }
    }, 1000);
    return () => clearInterval(timer);
  }, [sent, session.key]);

  // The Stop button: asks the agent to stop the turn it's running, then follows the request for a few seconds.
  const [stop, setStop] = useState<({ id: string | null; state: "asking" } | ({ id: string | null } & StopStatus)) | null>(null);
  const hold = () => drafts.held(session.key);
  const held = useSyncExternalStore(drafts.subscribe, hold, hold);
  useEffect(() => {
    if (held) drafts.observeHolds([session]);
  }, [held, session]);
  useEffect(() => {
    if (!stop?.id || stop.state !== "waiting") return;
    let tries = 0;
    let checking = false;
    const timer = window.setInterval(async () => {
      if (checking) return;
      checking = true;
      try {
        const status = await api.stopStatus(session.key, stop.id!);
        if (status.state === "stopped" && status.holdsInput) {
          drafts.hold(session.key, status.note ?? "This session takes no messages from Agent Connector until you act in it.");
        }
        if (status.state !== "waiting" || ++tries > 20)
          setStop({ id: stop.id, ...status, ...(status.state === "waiting" ? { state: "refused", reason: "no answer from the session" } : {}) });
      } catch {
        if (++tries > 20) setStop({ id: stop.id, state: "refused", reason: "the engine isn't answering" });
      } finally {
        checking = false;
      }
    }, 500);
    return () => clearInterval(timer);
  }, [stop, session.key]);
  useEffect(() => {
    if (stop?.state !== "stopped" && stop?.state !== "refused") return;
    const t = window.setTimeout(() => setStop(null), 4000);
    return () => clearTimeout(t);
  }, [stop]);
  const askStop = async () => {
    if (stop && (stop.state === "asking" || stop.state === "waiting")) return;
    setStop({ id: null, state: "asking" });
    try {
      const { id } = await api.stop(session.key);
      setStop({ id, state: "waiting" });
    } catch (e) {
      setStop({ id: null, state: "refused", reason: (e as Error).message });
    }
  };
  const canStop = Boolean(working && session.canStop);

  const send = async () => {
    if (!text.trim() || busy || held) return;
    const id = await drafts.send(session.key, draft);
    if (!id) return;
    if (!current().text) field.current?.focus();
  };

  const agent = AGENTS[session.agent];
  const short = agent?.short ?? session.agent;
  // Words wait for the turn only where the agent really holds them.
  const composer = session.reply?.kind === "composer" ? session.reply : undefined;
  const queues = Boolean(working && composer?.queuesWhileWorking);
  const ready = Boolean(text.trim()) && !busy && !held;
  const stopNote = held ? (
    <span className="composer-note held" role="status">
      {held}
    </span>
  ) : stop ? (
    <span className={`composer-note ${stop.state === "refused" ? "error" : ""}`} role="status">
      {stop.state === "stopped" ? "Stopped." : stop.state === "refused" ? `Couldn't stop${stop.reason ? `: ${stop.reason}` : "."}` : "Stopping…"}
    </span>
  ) : null;
  // Interrupt and reply are independent engine decisions. Keep tracking the
  // same Stop request across a change to or from a read-only footer.
  const stopButton = canStop && (
    <IconButton
      className={composing ? "send stop" : undefined}
      label={`Stop ${short}'s turn`}
      subject={session.key}
      busy={stop?.state === "asking" || stop?.state === "waiting"}
      icon={<StopMark />}
      onClick={askStop}
    />
  );
  if (!composing) return <Unavailable session={session} stopButton={stopButton} stopNote={stopNote} />;
  const status =
    stopNote ??
    (error ? (
      <FieldMessage urgent>{error}</FieldMessage>
    ) : sent?.state === "unknown" ? (
      <span className="composer-note" role="status">
        No result is recorded for the last reply. Check the conversation.
      </span>
    ) : sent && lost === sent ? (
      <span className="composer-note error" role="status">
        Can't check on this reply: the engine isn't answering.
      </span>
    ) : sent ? (
      <span className={`composer-note ${sent.state === "refused" ? "error" : ""}`} role="status">
        {(sent.state === "taken" && composer?.takenNote) || NOTE[sent.state]}
        {sent.state === "refused" && sent.reason ? `: ${sent.reason}` : sent.state === "refused" ? "." : ""}
      </span>
    ) : queues ? (
      <span className="composer-note" role="status">
        {short} is working · a message waits for this turn to end
      </span>
    ) : null);
  return (
    <div className="composer-wrap">
      <div
        className={`composer ${busy ? "sending" : ""} ${ready ? "ready" : ""}`}
        // The whole surface is the field: a click on its padding focuses the field
        // instead of leaving focus on the page with the caret on the box itself.
        onMouseDown={(e) => {
          const target = e.target as Element;
          // An enabled button keeps its own click; a disabled one is just more surface.
          if (e.button !== 0 || target === field.current || target.closest("button:not(:disabled)")) return;
          e.preventDefault();
          field.current?.focus();
        }}
      >
        <textarea
          ref={field}
          rows={1}
          value={text}
          aria-label={`Reply to ${agent?.name ?? session.agent}`}
          aria-describedby={`reply-hint-${session.key}`}
          placeholder={queues ? "Queue a follow-up…" : `Reply to ${short}…`}
          onChange={(e) => drafts.edit(session.key, e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
              e.preventDefault();
              send();
            }
          }}
        />
        {stopButton}
        <button
          type="button"
          className={`send ${canStop && !text.trim() ? "hidden-send" : ""}`}
          disabled={!ready}
          onClick={send}
          aria-label={busy ? "Sending" : queues ? "Queue message" : "Send message"}
          title={queues ? "Queue (Enter)" : "Send (Enter)"}
        >
          {busy ? <span className="send-spinner" aria-hidden="true" /> : <ArrowUp />}
        </button>
      </div>
      <span id={`reply-hint-${session.key}`} className="sr-only">
        Enter sends. Shift+Enter starts a new line.
      </span>
      <div className="composer-meta">
        {status ?? <span />}
        <OpenInApp session={session} />
      </div>
    </div>
  );
}

/** PowerShell quoting: single quotes, doubled inside. */
const psQuote = (s: string) => `'${s.replaceAll("'", "''")}'`;

/** A one-line state bar: a mark, what it is, and its actions; `detail` opens under it when asked. */
function StateBar({
  tone,
  title,
  status,
  children,
  detail,
  detailLabel,
}: {
  tone: "ended" | "offline" | "readonly";
  title: string;
  status?: ReactNode;
  children?: ReactNode;
  detail?: ReactNode;
  detailLabel?: string;
}) {
  const [open, setOpen] = useState(false);
  return (
    <div className={`state-bar ${tone}`} role="status">
      <div className="state-line">
        <span className={`state-mark ${tone}`} aria-hidden="true" />
        <span className="state-title">{title}</span>
        <span className="state-actions">
          {children}
          {detail && (
            <button type="button" className="bar-action quiet" aria-expanded={open} onClick={() => setOpen((o) => !o)}>
              {open ? "Hide" : (detailLabel ?? "Details")}
            </button>
          )}
        </span>
      </div>
      {status && <div className="state-detail">{status}</div>}
      {open && detail && <div className="state-detail">{detail}</div>}
    </div>
  );
}

/** Under every conversation: the composer when the session takes words now, else one line saying why not and what to do. */
import { ConnectGrok } from "./ConnectGrok.tsx";
export function SessionFooter({ session, working, onConnected }: { session: Session; working?: boolean; onConnected?: (key: string) => void }) {
  if (session.agent === "grok-build" && session.reply?.kind === "readonly" && onConnected && typeof window !== "undefined" && window.agentConnector) {
    return (
      <StateBar tone="readonly" title="View-only · Grok Build">
        <ConnectGrok key={session.key} session={session} onConnected={onConnected} />
      </StateBar>
    );
  }

  return <ReplyBox key={session.key} session={session} working={working} />;
}

function Unavailable({ session, stopButton, stopNote }: { session: Session; stopButton: ReactNode; stopNote: ReactNode }) {
  const reply = session.reply?.kind === "composer" ? undefined : session.reply;
  if (reply?.kind === "ended") {
    const resume = `${session.cwd ? `cd ${psQuote(session.cwd)}; ` : ""}${reply.resumeCli} --resume ${session.sessionId}`;
    return (
      <StateBar tone="ended" title={reply.title} status={stopNote} detailLabel="Show command" detail={<code className="state-code">{resume}</code>}>
        <CopyButton text={resume} label="Copy resume command" className="bar-action" />
      </StateBar>
    );
  }
  const help = reply?.help?.map((part, index) => {
    if (typeof part === "string") return part;
    // biome-ignore lint/suspicious/noArrayIndexKey: these are fixed positions within a sentence, and a command may repeat.
    return <code key={index}>{part.code}</code>;
  });
  return (
    <StateBar
      tone={reply?.kind ?? "readonly"}
      title={reply?.title ?? `Read-only session · ${AGENTS[session.agent]?.name ?? session.agent}`}
      status={stopNote}
      detailLabel="How to connect"
      detail={help}
    >
      {stopButton}
      {!help && session.openIn && <OpenInApp session={session} />}
    </StateBar>
  );
}
