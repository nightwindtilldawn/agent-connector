import { useEffect, useState } from "react";
import type { WorkbenchMessage as Entry, MessageState } from "../../src/messaging/workbench-types.ts";
import { AGENTS, messaging } from "./api.ts";
import { watchQuery } from "./watchQuery.ts";

const who = (e: Entry["from"]) => ("agent" in e ? (AGENTS[e.agent]?.name ?? e.agent) + " · " + e.sessionId.slice(0, 8) : e.kind === "user" ? "You" : e.kind);
const evidence: Record<MessageState, string> = {
  held: "Waiting for your approval.",
  accepted: "Accepted for handoff; no receipt yet.",
  queued: "Queued for the recipient. Runtime observation is pending.",
  observed: "The recipient runtime recorded this message.",
  failed: "Delivery failed.",
  uncertain: "Delivery could not be confirmed. The recipient may have received it.",
  denied: "Permission to send was denied.",
  expired: "Approval expired before dispatch.",
};

export function MessagesPage({ changes, approvals }: { changes: EventTarget; approvals: string[] }) {
  const [rows, setRows] = useState<Entry[] | null>(null);
  const [error, setError] = useState("");
  useEffect(
    () =>
      watchQuery(
        changes,
        (signal) => messaging.get<Entry[]>("messages", signal),
        (rows) => {
          setRows(rows);
          setError("");
        },
        () => setError("Could not refresh messages."),
      ),
    [changes],
  );
  return (
    <section className="message-page pad" aria-label="Message journal">
      <h2>Messages</h2>
      {error && <p role="alert">{error}</p>}
      {rows === null ? (
        <p className="muted">Loading messages…</p>
      ) : !rows.length ? (
        <p className="muted">No messages yet.</p>
      ) : (
        rows.filter((m) => !approvals.includes(m.id)).map((m) => <MessageCard key={m.id} m={m} refresh={() => changes.dispatchEvent(new Event("change"))} />)
      )}
      {rows?.length === 100 && <p className="muted">Showing the latest 100 messages.</p>}
    </section>
  );
}

function MessageCard({ m, refresh }: { m: Entry; refresh: () => void }) {
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState("");
  const [more, setMore] = useState(1);
  const run = async (action: "resend" | "extend" | "stop") => {
    setBusy(true);
    setNotice("");
    try {
      if (action === "resend") {
        const slot = "ac-resend/" + m.id;
        const key = sessionStorage.getItem(slot) ?? crypto.randomUUID();
        sessionStorage.setItem(slot, key);
        const result = await messaging.post<{ id: string | null; state: MessageState; reason?: string }>("messages/" + m.id + "/resend", {
          confirmed: true,
          idempotencyKey: key,
        });
        sessionStorage.removeItem(slot);
        setNotice(result.reason ?? "New attempt " + result.id + " · " + result.state);
        setConfirm(false);
      } else {
        await messaging.post("exchanges/" + m.exchangeId + "/" + action, { more });
        setNotice(action === "extend" ? "Exchange extended." : "Exchange stopped.");
      }
      refresh();
    } catch (e) {
      setNotice((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <article className="card journal-card">
      <header className="card-head">
        <strong className="card-title">
          {who(m.from)} → {who(m.to)}
        </strong>
        <span className="chip delivery-state">{m.state}</span>
      </header>
      {m.text === null ? (
        <p className="muted">Content unavailable</p>
      ) : (
        <details>
          <summary className="message-preview">{m.text.split("\n")[0].slice(0, 110) || "Message content"}</summary>
          <pre className="card-detail">{m.text}</pre>
        </details>
      )}
      <details>
        <summary>Delivery and exchange</summary>
        <p>
          {evidence[m.state]} {m.reason}
        </p>
        <dl className="message-facts">
          <dt>Message</dt>
          <dd>{m.id}</dd>
          <dt>Sender</dt>
          <dd>{"agent" in m.from ? m.from.agent + ":" + m.from.sessionId : who(m.from)}</dd>
          <dt>Recipient</dt>
          <dd>
            {m.to.agent}:{m.to.sessionId}
          </dd>
          <dt>Updated</dt>
          <dd>{new Date(m.updatedAt).toLocaleString()}</dd>
          {m.receipt && (
            <>
              <dt>Receipt</dt>
              <dd>{m.receipt}</dd>
            </>
          )}
          {m.replyTo && (
            <>
              <dt>Reply to</dt>
              <dd>{m.replyTo}</dd>
            </>
          )}
          {m.resendOf && (
            <>
              <dt>Sent again from</dt>
              <dd>{m.resendOf}</dd>
            </>
          )}
          <dt>Exchange</dt>
          <dd>
            {m.exchangeId}
            {m.exchange && " · " + m.exchange.state + " · " + m.exchange.used + "/" + m.exchange.budget + " agent sends"}
          </dd>
        </dl>
        {m.exchange && m.exchange.state !== "stopped" && (
          <div className="message-actions">
            <button disabled={busy} onClick={() => run("stop")}>
              Stop exchange
            </button>
            <label>
              Add <input type="number" min={1} max={50} value={more} onChange={(e) => setMore(e.target.valueAsNumber)} />
            </label>
            <button disabled={busy || !(more >= 1 && more <= 50 && Number.isInteger(more))} onClick={() => run("extend")}>
              Extend
            </button>
          </div>
        )}
        {!m.resendOriginKnown && m.text !== null && ["uncertain", "failed"].includes(m.state) && (
          <p className="muted">The original relay was not recorded. Send Again is unavailable for this older message.</p>
        )}
        {m.resendOriginKnown &&
          m.text !== null &&
          ["uncertain", "failed"].includes(m.state) &&
          (confirm ? (
            <div className="message-confirm">
              <p>The recipient may receive this twice or execute the request twice.</p>
              <button disabled={busy} onClick={() => run("resend")}>
                Confirm Send Again
              </button>{" "}
              <button disabled={busy} onClick={() => setConfirm(false)}>
                Cancel
              </button>
            </div>
          ) : (
            <button disabled={busy} onClick={() => setConfirm(true)}>
              Send Again
            </button>
          ))}
        {notice && <p role="status">{notice}</p>}
      </details>
    </article>
  );
}
