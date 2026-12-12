// Operations only the owner can start (docs/operation-authorization.md). Everything shown comes from the engine's
// registry and ledger. A decision sends back the digest of what was shown, and the engine enforces all of it: this page
// only offers the buttons that could succeed.
import { useEffect, useState } from "react";
import type { OperationRequestView, OperationState, OperationsView } from "../../src/api-types.ts";
import { api, timeAgo } from "./api.ts";
import { watchQuery } from "./watchQuery.ts";

const STATES: Record<OperationState, string> = {
  pending: "Waiting for you",
  approved: "Approved",
  declined: "Declined",
  withdrawn: "Withdrawn",
  ended: "Ended",
  revoked: "Revoked",
  expired: "Expired",
};
const duration = (ms: number) => {
  const minutes = Math.round(ms / 60_000);
  const hours = Math.floor(minutes / 60);
  return [hours && `${hours} h`, minutes % 60 && `${minutes % 60} min`].filter(Boolean).join(" ");
};
const time = (at: number) => new Date(at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });

export function OperationApprovals({ changes, act }: { changes: EventTarget; act: (run: () => Promise<unknown>) => void }) {
  const [view, setView] = useState<OperationsView | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(
    () =>
      watchQuery(
        changes,
        (signal) => api.operations(signal),
        (result) => {
          setFailed(false);
          setView(result);
        },
        () => setFailed(true),
      ),
    [changes],
  );
  // An engine from before this has no such route; the rest of the board says so when it matters.
  if (!view) return null;
  if (view.open.length === 0 && view.closed.length === 0) return null;
  return (
    <section className="board-operations" aria-label="Operations that need your approval">
      <h3>Operations that need your approval</h3>
      {failed && <p className="board-notice">Couldn’t refresh these. What’s shown may be out of date.</p>}
      {view.open.map((r) => (
        <OpenOperation key={r.id} r={r} canApprove={view.canApprove} act={act} />
      ))}
      {view.closed.length > 0 && (
        <details>
          <summary>Earlier ({view.closed.length})</summary>
          <ul className="board-reported">
            {view.closed.map((r) => (
              <li key={r.id}>
                {STATES[r.state]}: {r.title}, {r.uses.map((u) => u.label).join("; ")} · {r.steps.length} {r.steps.length === 1 ? "step" : "steps"} run ·{" "}
                {timeAgo(r.endedAt ?? r.createdAt)}
              </li>
            ))}
          </ul>
        </details>
      )}
    </section>
  );
}

function OpenOperation({ r, canApprove, act }: { r: OperationRequestView; canApprove: boolean; act: (run: () => Promise<unknown>) => void }) {
  const pending = r.state === "pending";
  return (
    <article className="board-card">
      <div className="board-card-head">
        <strong>{r.title}</strong>
        <span className="muted">{STATES[r.state]}</span>
      </div>
      <div className="board-meta">
        Request <code>{r.id.slice(0, 8)}</code> · asked {timeAgo(r.createdAt)}
      </div>
      <p className="board-objective">{r.summary}</p>
      <ul>
        {r.uses.map((u) => (
          <li key={u.name}>{u.label}</li>
        ))}
      </ul>
      <div className="board-meta">{r.billing}</div>
      <div className="board-meta">
        {pending
          ? `Once approved, it lasts ${duration(r.approvalMs)}. This request expires at ${time(r.expiresAt)}.`
          : `Approved until ${time(r.validUntil ?? 0)}. ${r.steps.length} ${r.steps.length === 1 ? "step" : "steps"} started.`}
      </div>
      <details>
        <summary>Exact scope</summary>
        <dl className="board-scope">
          {[
            { name: "id", label: "Request", value: r.id },
            ...r.uses.map((u) => ({ name: u.name, label: "Use", value: u.name })),
            ...r.binds,
            { name: "digest", label: "Scope digest", value: r.digest },
          ].map((b) => (
            <div key={b.name}>
              <dt>{b.label}</dt>
              <dd>
                <code>{b.value}</code>
              </dd>
            </div>
          ))}
        </dl>
        <p className="board-meta muted">The program that asked reported the revision and digests. Compare them with the plan you were given.</p>
      </details>
      <div className="board-actions">
        {pending ? (
          <>
            {canApprove && (
              <button type="button" className="set-button" onClick={() => act(() => api.decideOperation(r, "approve"))}>
                Approve this run
              </button>
            )}
            <button type="button" className="set-button" onClick={() => act(() => api.decideOperation(r, "decline"))}>
              Decline
            </button>
          </>
        ) : (
          <button type="button" className="set-button" onClick={() => act(() => api.decideOperation(r, "revoke"))}>
            Revoke approval
          </button>
        )}
      </div>
      {pending && canApprove && <div className="board-meta muted">Approve only a request you expect: its number must match the one the program printed.</div>}
      {pending && !canApprove && <div className="board-meta muted">To approve this, open the planning board in the Agent Connector app.</div>}
    </article>
  );
}
