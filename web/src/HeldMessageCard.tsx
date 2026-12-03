// A message between agents held for the user's first-contact approval (docs/stage-7-design.md §7.5): who wrote
// to whom, the text, and Allow / Decline. Allowing approves the pair and runs every check again before it's sent.
// The minimum milestone 4 needs; the full Messages view comes in milestone 6.
import { useState } from "react";
import { AgentLogo } from "./AgentLogo.tsx";
import { api, type HeldMessage } from "./api.ts";

const who = (e: HeldMessage["from"]) => ("agent" in e ? `${e.agentName} · ${e.sessionId.slice(0, 8)}` : e.kind);

/**
 * `refused`: Allow was clicked but the re-check refused it. The message has left the held list by then, so the
 * parent keeps the card (and its reason) until the user dismisses it.
 */
export function HeldMessageCard({
  message,
  refused,
  onRefused,
  onDismiss,
}: {
  message: HeldMessage;
  refused?: string;
  onRefused?: (reason: string) => void;
  onDismiss?: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const decide = async (choice: "approve" | "decline") => {
    setBusy(true);
    setError(null);
    try {
      const r = await api.decideHeld(message.id, choice);
      // Allowed but refused on the re-check (e.g. access revoked meanwhile): say why, and keep saying it.
      if (choice === "approve" && r.state === "denied") onRefused?.(r.reason ?? "It couldn't be sent.");
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  const from = who(message.from);
  const to = who(message.to);
  return (
    <section className="card" role="group" aria-label={`Message from ${from} to ${to} waits for you`}>
      <div className="card-head">
        {"agent" in message.from && <AgentLogo agent={message.from.agent} size={16} />}
        <span className="card-kind">Agent message</span>
        <span className="card-title">
          {from} → {to}
        </span>
      </div>
      {refused === undefined && (
        <p className="muted">
          First message between these two sessions. Allow it to send it and let them message each other from now on.
          {message.expiresAt !== null &&
            ` Declined on its own at ${new Date(message.expiresAt).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })} if you don't answer.`}
        </p>
      )}
      {message.text && <pre className="card-detail">{message.text}</pre>}
      {(refused ?? error) && (
        <div className="card-error" role="alert">
          {refused !== undefined ? `Allowed, but not sent: ${refused}` : error}
        </div>
      )}
      {refused !== undefined ? (
        <div className="card-actions">
          <span className="spacer" />
          <button type="button" onClick={onDismiss}>
            Dismiss
          </button>
        </div>
      ) : (
        <div className="card-actions">
          <button type="button" disabled={busy} className="deny" onClick={() => decide("decline")}>
            Decline
          </button>
          <span className="spacer" />
          <button type="button" disabled={busy} className="primary" onClick={() => decide("approve")}>
            Allow
          </button>
        </div>
      )}
    </section>
  );
}
