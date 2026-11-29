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
import { AGENTS, api, type ReplyStatus, type Session } from "./api.ts";

const NOTE: Record<ReplyStatus["state"], string> = {
  waiting: "Sent. Waiting for the session to pick it up…",
  taken: "Queued in the session. It goes in when the current turn is done.",
  started: "Delivered.",
  refused: "The session didn't take it",
};

function ArrowUp() {
  return (
    <svg width="16" height="16" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M10 16V4M5 9l5-5 5 5" />
    </svg>
  );
}

/** Unsent words per session, so switching away and back keeps them (for as long as the page is open). */
const drafts = new Map<string, string>();

/** The composer: the field and its send button in one rounded box; Enter sends, Shift+Enter adds a line. */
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
  // The field grows with its text up to 40% of the window, then scrolls inside.
  useLayoutEffect(() => {
    const el = field.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, window.innerHeight * 0.4)}px`;
  }, [text]);

  // Follow the last reply until it settles.
  useEffect(() => {
    if (!sent || sent.state === "started" || sent.state === "refused") return;
    const timer = window.setInterval(async () => {
      try {
        setSent(await api.replyStatus(session.key, sent.id));
      } catch {}
    }, 1000);
    return () => clearInterval(timer);
  }, [sent, session.key]);

  const send = async () => {
    if (!text.trim() || busy) return;
    setBusy(true);
    setError(null);
    try {
      const { id } = await api.reply(session.key, text);
      setSent({ id, state: "waiting" });
      setText("");
      field.current?.focus();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const short = AGENTS[session.agent]?.short ?? session.agent;
  return (
    <div className="composer-wrap">
      <div className={`composer ${busy ? "sending" : ""}`}>
        <textarea
          ref={field}
          rows={1}
          value={text}
          aria-label={`Reply to ${AGENTS[session.agent]?.name ?? session.agent}`}
          aria-describedby={`reply-hint-${session.key}`}
          placeholder={working ? `Reply to ${short}… (goes in after the current turn)` : `Reply to ${short}…`}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
              e.preventDefault();
              send();
            }
          }}
        />
        <button className="send" disabled={busy || !text.trim()} onClick={send} aria-label={busy ? "Sending" : "Send"} title="Send (Enter)">
          {busy ? <span className="send-spinner" aria-hidden="true" /> : <ArrowUp />}
        </button>
      </div>
      <span id={`reply-hint-${session.key}`} className="sr-only">
        Enter sends. Shift+Enter starts a new line.
      </span>
      {error ? (
        <span className="composer-note error" role="alert">
          {error}
        </span>
      ) : sent ? (
        <span className={`composer-note ${sent.state === "refused" ? "error" : ""}`} role="status">
          {NOTE[sent.state]}
          {sent.state === "refused" && sent.reason ? `: ${sent.reason}` : sent.state === "refused" ? "." : ""}
        </span>
      ) : null}
    </div>
  );
}

const APP_NAME: Record<string, string> = { "grok-bot": "Grok Bot", deepseek: "DeepSeek Harness", codex: "Codex" };

/** PowerShell quoting: single quotes, doubled inside. */
const psQuote = (s: string) => `'${s.replaceAll("'", "''")}'`;

function OpenInApp({ session }: { session: Session }) {
  const [error, setError] = useState<string | null>(null);
  return (
    <>
      <button
        className="bar-action"
        onClick={async () => {
          setError(null);
          try {
            await api.openInApp(session.key);
          } catch (e) {
            setError((e as Error).message);
          }
        }}
      >
        Open in {APP_NAME[session.agent] ?? "its app"} ↗
      </button>
      {error && <span className="bar-error">{error}</span>}
    </>
  );
}

/** A one-line state bar: a mark, what it is, and its actions; `detail` opens under it when asked. */
function StateBar({ tone, title, children, detail, detailLabel }: { tone: "ended" | "offline" | "readonly"; title: string; children?: ReactNode; detail?: ReactNode; detailLabel?: string }) {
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
              {open ? "Hide" : detailLabel ?? "Details"}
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
        } catch {}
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
  const open = session.openable ? <OpenInApp session={session} /> : null;

  // Claude Code: running sessions take words through the plugin; an ended one can be resumed.
  if (session.agent === "claude") {
    if (closed) {
      const resume = `${session.cwd ? `cd ${psQuote(session.cwd)}; ` : ""}claude --resume ${session.sessionId}`;
      return (
        <StateBar tone="ended" title="Session ended" detailLabel="Show command" detail={<code className="state-code">{resume}</code>}>
          <CopyAction text={resume} label="Copy resume command" />
        </StateBar>
      );
    }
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
    return (
      <>
        <ReplyBox key={session.key} session={session} working={working} />
        {open && <div className="composer-links">{open}</div>}
      </>
    );
  }
  // DeepSeek Harness (plugin) and Codex (its queue): the composer while reachable.
  if ((session.agent === "deepseek" || session.agent === "codex") && session.reachable) {
    return (
      <>
        <ReplyBox key={session.key} session={session} working={working} />
        {open && <div className="composer-links">{open}</div>}
      </>
    );
  }
  if (session.agent === "deepseek") return <StateBar tone="offline" title="Not open in DeepSeek Harness · open it there to reply from here">{open}</StateBar>;
  if (session.agent === "codex")
    return (
      <StateBar tone="readonly" title="Read-only session · Codex isn't installed where Agent Connector can find it">
        {open}
      </StateBar>
    );
  if (session.agent === "grok" && closed) return open ? <StateBar tone="ended" title="Session ended · Grok CLI">{open}</StateBar> : null;
  return <StateBar tone="readonly" title={`Read-only session · ${name}`}>{open}</StateBar>;
}
