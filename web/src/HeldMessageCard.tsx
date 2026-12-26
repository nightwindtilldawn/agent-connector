import { Actions, Button, FieldMessage } from "./ui/index.ts";
import { releaseHelp, releaseLabel, outcome } from "./heldContacts.ts";
import { useState } from "react";
import { AgentLogo } from "./AgentLogo.tsx";
import { api, type HeldMessage } from "./api.ts";

const who = (e: HeldMessage["from"]) => ("agent" in e ? `${e.agentName} · ${e.sessionId.slice(0, 8)}` : e.kind);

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
      const r = await api.decideHeld(message.id, choice, message.decisionKey);
      // A successful pair decision can still leave delivery pending or refused.
      if (choice === "approve") {
        if (r.state === "held") setError(outcome(r));
        else onRefused?.(outcome(r));
      }
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  const from = who(message.from);
  const to = who(message.to);
  return (
    <section className="card" role="group" aria-label={`Message from ${from} to ${to}`}>
      <div className="card-head">
        {"agent" in message.from && <AgentLogo agent={message.from.agent} size={16} />}
        <span className="card-kind">Agent message</span>
        <span className="card-title">
          {from} → {to}
        </span>
      </div>
      {refused === undefined && (
        <p className="muted">
          {releaseHelp(message.pairApproved)}
          {message.expiresAt !== null &&
            ` Declined on its own at ${new Date(message.expiresAt).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })} if you don't answer.`}
        </p>
      )}
      {"agent" in message.from && (
        <p className="muted" style={{ overflowWrap: "anywhere" }}>
          {message.from.agent}:{message.from.sessionId} → {message.to.agent}:{message.to.sessionId}
        </p>
      )}
      {message.text && <pre className="card-detail">{message.text}</pre>}
      {refused !== undefined ? (
        <div className="muted" role="status">
          {refused}
        </div>
      ) : (
        error && <FieldMessage>{error}</FieldMessage>
      )}
      {refused !== undefined ? (
        <Actions block>
          <span className="spacer" />
          <Button wrap subject={JSON.stringify(["dismiss", message.id, message.decisionKey, message.pairApproved])} onClick={onDismiss}>
            Dismiss
          </Button>
        </Actions>
      ) : (
        <Actions block>
          <Button
            wrap
            subject={JSON.stringify(["decline", message.id, message.decisionKey, message.pairApproved])}
            disabled={busy}
            variant="danger-quiet"
            onClick={() => decide("decline")}
          >
            Decline this message
          </Button>
          <span className="spacer" />
          <Button
            wrap
            subject={JSON.stringify(["approve", message.id, message.decisionKey, message.pairApproved])}
            disabled={busy}
            variant="primary"
            onClick={() => decide("approve")}
          >
            {releaseLabel(message.pairApproved)}
          </Button>
        </Actions>
      )}
    </section>
  );
}
