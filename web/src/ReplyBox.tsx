// Sends the user's words into a running Claude Code or DeepSeek Harness
// session, through Agent Connector's plugin for it. They are queued until the
// session is idle and then arrive as the user's next message.
import { useEffect, useState } from "react";
import { api, type ReplyStatus, type Session } from "./api.ts";

const NOTE: Record<ReplyStatus["state"], string> = {
  waiting: "Sent. Waiting for the session to pick it up…",
  taken: "Queued in the session. It goes in when the current turn is done.",
  started: "Delivered.",
  refused: "The session didn't take it",
};

export function ReplyBox({ session }: { session: Session }) {
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [sent, setSent] = useState<ReplyStatus | null>(null);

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
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const deepseek = session.agent === "deepseek";
  if (!session.reachable) {
    return (
      <div className="reply">
        <span className="reply-note">
          {deepseek ? (
            <>
              Replies aren't available for this session. Agent Connector's DeepSeek Harness plugin needs to be loaded:
              run <code>npm run dsh-plugin:install</code>, and keep the session open in DeepSeek Harness.
            </>
          ) : (
            <>
              Replies aren't available for this session. The Agent Connector plugin needs to be loaded in it:
              run <code>npm run plugin:install</code>, then start Claude Code again or type <code>/reload-plugins</code> in it.
            </>
          )}
        </span>
      </div>
    );
  }
  return (
    <div className="reply">
      <div className="reply-row">
        <textarea
          rows={2}
          value={text}
          disabled={busy}
          placeholder={`Reply to ${deepseek ? "DeepSeek" : "Claude"}… (Enter to send, Shift+Enter for a new line)`}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
              e.preventDefault();
              send();
            }
          }}
        />
        <button disabled={busy || !text.trim()} onClick={send}>
          Send
        </button>
      </div>
      {error && <span className="reply-note error">{error}</span>}
      {!error && sent && (
        <span className={`reply-note ${sent.state === "refused" ? "error" : ""}`}>
          {NOTE[sent.state]}
          {sent.state === "refused" && sent.reason ? `: ${sent.reason}` : sent.state === "refused" ? "." : ""}
        </span>
      )}
    </div>
  );
}

/** Why a session takes no words from here, when its agent has no way in. */
const NO_REPLIES: Record<string, string> = {
  grok: "Grok CLI can't take messages from Agent Connector; type in its terminal.",
  "grok-bot": "Grok Bot can't take messages from Agent Connector; reply in the Grok Bot app.",
};
const APP_NAME: Record<string, string> = { "grok-bot": "Grok Bot", deepseek: "DeepSeek Harness" };

function OpenInApp({ session }: { session: Session }) {
  const [error, setError] = useState<string | null>(null);
  return (
    <>
      <button
        className="link"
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
      {error && <span className="reply-note error">{error}</span>}
    </>
  );
}

/** Under a conversation: the reply box, the way back to the agent's app, or why neither. */
export function SessionFooter({ session }: { session: Session }) {
  // DeepSeek's box shows even when closed: without the plugin it says how to get it.
  const canReply = (session.agent === "claude" && session.state !== "closed") || session.agent === "deepseek";
  const note = session.state !== "closed" || session.agent === "grok-bot" ? NO_REPLIES[session.agent] : undefined;
  if (!canReply && !note && !session.openable) return null;
  return (
    <>
      {canReply && <ReplyBox key={session.key} session={session} />}
      {(note || session.openable) && (
        <div className="reply open-row">
          {note && <span className="reply-note">{note}</span>}
          {session.openable && <OpenInApp session={session} />}
        </div>
      )}
    </>
  );
}
