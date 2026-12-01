// The bottom of a conversation, by what the session can do now:
// - active: a composer (Claude Code through its plugin, DeepSeek Harness
//   through its plugin, Codex through its queue);
// - ended: one line, "Session ended", with the command to resume it;
// - not connected: one line saying what's missing (Claude Code's plugin not
//   loaded in a running session; a DeepSeek session not open in the Harness);
// - read-only: one line naming the agent (Grok CLI, Grok Bot; Codex when its
//   program can't be found).
// Which state applies is decided exactly as before; only how it looks changed.
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { AGENTS, api, type ReplyStatus, type Session, type StopStatus } from "./api.ts";
import { OpenInApp } from "./OpenInApp.tsx";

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

/** Unsent words per session, so switching away and back keeps them (for as long as the page is open). */
const drafts = new Map<string, string>();

/** Where drafts wait across a reload for a new version: this window's sessionStorage, read once and removed. */
const RELOAD_DRAFTS = "agent-connector.reload-drafts";
try {
  const kept = JSON.parse(sessionStorage.getItem(RELOAD_DRAFTS) ?? "null");
  sessionStorage.removeItem(RELOAD_DRAFTS);
  if (kept && typeof kept === "object") for (const [key, text] of Object.entries(kept)) if (typeof text === "string" && text) drafts.set(key, text);
} catch {} // no storage, or not ours: start with none

/** Before reloading for a new version: keeps every unsent draft for the reloaded page. False if they couldn't be kept. */
export function keepDraftsForReload(): boolean {
  if (!drafts.size) return true;
  try {
    sessionStorage.setItem(RELOAD_DRAFTS, JSON.stringify(Object.fromEntries(drafts)));
    return true;
  } catch {
    return false; // storage full or turned off
  }
}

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
  const [text, setTextState] = useState(() => drafts.get(session.key) ?? "");
  const setText = (t: string) => {
    setTextState(t);
    if (t) drafts.set(session.key, t);
    else drafts.delete(session.key);
  };
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [sent, setSent] = useState<ReplyStatus | null>(null);
  const field = useRef<HTMLTextAreaElement>(null);
  // The field grows with its text, then scrolls inside: measured again when the
  // text changes, and when what it depends on does: the field's width (window,
  // sidebar, column width), the window's height (the cap) and the font.
  // biome-ignore lint/correctness/useExhaustiveDependencies: text isn't read here; a new draft is the cue to measure the field again
  useLayoutEffect(() => {
    if (field.current) fitField(field.current);
  }, [text]);
  useEffect(() => {
    const el = field.current;
    if (!el) return;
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
  }, []);

  // "Delivered" says so briefly, then the line goes back to the session's state.
  useEffect(() => {
    if (sent?.state !== "started") return;
    const t = window.setTimeout(() => setSent(null), 3000);
    return () => clearTimeout(t);
  }, [sent]);

  // Follow the last reply until it settles. One missed check is a blip; several
  // in a row (the engine stopped, or restarted and no longer knows the reply)
  // say so instead of leaving "waiting" up. Checking goes on, and clears it.
  const misses = useRef(0);
  const [lost, setLost] = useState(false);
  useEffect(() => {
    if (!sent || sent.state === "started" || sent.state === "refused") return;
    const timer = window.setInterval(async () => {
      try {
        const status = await api.replyStatus(session.key, sent.id);
        misses.current = 0;
        setLost(false);
        setSent(status);
      } catch {
        if (++misses.current >= LOST_AFTER) setLost(true);
      }
    }, 1000);
    return () => clearInterval(timer);
  }, [sent, session.key]);

  // The Stop button: asks the agent to stop the turn it's running, then follows the request for a few seconds.
  const [stop, setStop] = useState<({ id: string | null; state: "asking" } | ({ id: string | null } & StopStatus)) | null>(null);
  // After a stop, some agents refuse messages from Agent Connector until the user acts in the agent itself
  // (Claude Code: until you type in its terminal). Its integration says so and how; the note stays until the
  // session runs again, which means the user did.
  const [held, setHeld] = useState<string | null>(null);
  const idleSinceHeld = useRef(false);
  useEffect(() => {
    if (stop?.state === "stopped" && stop.holdsInput) {
      setHeld(stop.note ?? "This session takes no messages from Agent Connector until you act in it.");
      idleSinceHeld.current = false;
    }
  }, [stop]);
  useEffect(() => {
    if (!held) return;
    if (!working) idleSinceHeld.current = true;
    else if (idleSinceHeld.current) setHeld(null);
  }, [held, working]);
  useEffect(() => {
    if (!stop?.id || stop.state !== "waiting") return;
    let tries = 0;
    const timer = window.setInterval(async () => {
      try {
        const status = await api.stopStatus(session.key, stop.id!);
        if (status.state !== "waiting" || ++tries > 20)
          setStop({ id: stop.id, ...status, ...(status.state === "waiting" ? { state: "refused", reason: "no answer from the session" } : {}) });
      } catch {
        if (++tries > 20) setStop({ id: stop.id, state: "refused", reason: "the engine isn't answering" });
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
    setBusy(true);
    setError(null);
    try {
      const { id } = await api.reply(session.key, text);
      misses.current = 0;
      setLost(false);
      setSent({ id, state: "waiting" });
      setText("");
      field.current?.focus();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const agent = AGENTS[session.agent];
  const short = agent?.short ?? session.agent;
  // Words wait for the turn only where the agent really holds them.
  const queues = Boolean(working && agent?.queuesWhileWorking);
  const ready = Boolean(text.trim()) && !busy && !held;
  const stopNote = held ? (
    <span className="composer-note" role="status">
      {held}
    </span>
  ) : stop ? (
    <span className={`composer-note ${stop.state === "refused" ? "error" : ""}`} role="status">
      {stop.state === "stopped" ? "Stopped." : stop.state === "refused" ? `Couldn't stop${stop.reason ? `: ${stop.reason}` : "."}` : "Stopping…"}
    </span>
  ) : null;
  const status =
    stopNote ??
    (error ? (
      <span className="composer-note error" role="alert">
        {error}
      </span>
    ) : sent && lost ? (
      <span className="composer-note error" role="status">
        Can't check on this reply: the engine isn't answering.
      </span>
    ) : sent ? (
      <span className={`composer-note ${sent.state === "refused" ? "error" : ""}`} role="status">
        {session.agent === "antigravity" && sent.state === "taken" ? "Sending to Antigravity…" : NOTE[sent.state]}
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
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
              e.preventDefault();
              send();
            }
          }}
        />
        {canStop && (
          <button
            type="button"
            className="send stop"
            disabled={stop?.state === "asking" || stop?.state === "waiting"}
            onClick={askStop}
            aria-label={`Stop ${short}'s turn`}
            title={`Stop ${short}`}
          >
            {stop?.state === "asking" || stop?.state === "waiting" ? <span className="send-spinner" aria-hidden="true" /> : <StopMark />}
          </button>
        )}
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
  children,
  detail,
  detailLabel,
}: {
  tone: "ended" | "offline" | "readonly";
  title: string;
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
            <button className="bar-action quiet" aria-expanded={open} onClick={() => setOpen((o) => !o)}>
              {open ? "Hide" : (detailLabel ?? "Details")}
            </button>
          )}
        </span>
      </div>
      {open && detail && <div className="state-detail">{detail}</div>}
    </div>
  );
}

function CopyAction({ text, label }: { text: string; label: string }) {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const t = window.setTimeout(() => setCopied(false), 2000);
    return () => clearTimeout(t);
  }, [copied]);
  return (
    <button
      className="bar-action"
      onClick={async () => {
        try {
          await navigator.clipboard.writeText(text);
          setCopied(true);
        } catch {} // no clipboard access: the button stays as it was
      }}
    >
      {copied ? "Copied" : label}
    </button>
  );
}

/** Under every conversation: the composer when the session takes words now, else one line saying why not and what to do. */
export function SessionFooter({ session, working }: { session: Session; working?: boolean }) {
  const closed = session.state === "closed";
  const name = AGENTS[session.agent]?.name ?? session.agent;
  const open = session.openIn ? <OpenInApp session={session} /> : null;

  // An ended Claude Code or Grok CLI session can be resumed from a terminal.
  const ended = (title: string, cli: string) => {
    const resume = `${session.cwd ? `cd ${psQuote(session.cwd)}; ` : ""}${cli} --resume ${session.sessionId}`;
    return (
      <StateBar tone="ended" title={title} detailLabel="Show command" detail={<code className="state-code">{resume}</code>}>
        <CopyAction text={resume} label="Copy resume command" />
      </StateBar>
    );
  };

  // Claude Code: running sessions take words through the plugin; an ended one can be resumed.
  if (session.agent === "claude") {
    if (closed) return ended("Session ended", "claude");
    if (!session.reachable)
      return (
        <StateBar
          tone="offline"
          title="Not connected · the Agent Connector plugin isn't loaded in this session"
          detailLabel="How to connect"
          detail={
            <>
              Run <code>npm run plugin:install</code>, then start Claude Code again or type <code>/reload-plugins</code> in it.
            </>
          }
        />
      );
    return <ReplyBox key={session.key} session={session} working={working} />;
  }
  // DeepSeek Harness (plugin) and Codex (its queue): the composer while reachable.
  if ((session.agent === "deepseek" || session.agent === "codex" || session.agent === "antigravity") && session.reachable) {
    return <ReplyBox key={session.key} session={session} working={working} />;
  }
  if (session.agent === "deepseek")
    return (
      <StateBar tone="offline" title="Not open in DeepSeek Harness · open it there to reply from here">
        {open}
      </StateBar>
    );
  if (session.agent === "codex")
    return (
      <StateBar tone="readonly" title="Read-only session · Codex isn't installed where Agent Connector can find it">
        {open}
      </StateBar>
    );
  if (session.agent === "antigravity")
    return (
      <StateBar
        tone="offline"
        title="Antigravity reply helper is offline"
        detailLabel="How to connect"
        detail={
          <>
            Run <code>npm run antigravity:install</code>, then restart Antigravity Desktop.
          </>
        }
      />
    );
  if (session.agent === "grok" && closed) return ended("Session ended · Grok CLI", "grok");
  return (
    <StateBar tone="readonly" title={`Read-only session · ${name}`}>
      {open}
    </StateBar>
  );
}
