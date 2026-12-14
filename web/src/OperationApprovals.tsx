// Operations only the owner can start (docs/operation-authorization.md). Everything shown comes from the engine's
// registry and ledger. A decision sends back the digest of what was shown, and the engine enforces all of it: this page
// only offers the buttons that could succeed. The Workbench shows them beside its task decisions, counted apart, and
// also when it has no tasks or can't read them: the operations are read on their own. The planning board shows them too.
import { useEffect, useRef, useState } from "react";
import type { OperationRequestView, OperationState, OperationsView } from "../../src/api-types.ts";
import { api, ApiReadError, timeAgo } from "./api.ts";
import { refused } from "./organization.ts";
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

type Act = (run: () => Promise<unknown>) => void;
export interface Operations {
  /** As last read. */
  view: OperationsView | null;
  /** Why the last read failed. `missing`: the engine is from before this, and has no such route. */
  problem: "missing" | "unavailable" | null;
}

export function useOperations(changes: EventTarget): Operations {
  const [view, setView] = useState<OperationsView | null>(null);
  const [problem, setProblem] = useState<Operations["problem"]>(null);
  useEffect(
    () =>
      watchQuery(
        changes,
        (signal) => api.operations(signal),
        (result) => {
          setProblem(null);
          setView(result);
        },
        (error) => setProblem(error instanceof ApiReadError && error.status === 404 ? "missing" : "unavailable"),
      ),
    [changes],
  );
  return { view, problem };
}
export const pendingOperations = ({ view }: Operations) => view?.open.filter((r) => r.state === "pending").length ?? 0;
/** Whether there is anything to show: open or earlier operations, or that they can't be read. */
export const hasOperations = ({ view, problem }: Operations) => (view ? view.open.length + view.closed.length > 0 || !!problem : problem === "unavailable");

/** The operations in the Workbench, with what came of the last decision made there. */
export function OperationsPanel({ changes, operations }: { changes: EventTarget; operations: Operations }) {
  const [said, say] = useState("");
  const busy = useRef(false);
  /** Sends one decision, once. What is shown is read again whatever the answer. */
  async function decide(run: () => Promise<unknown>) {
    if (busy.current) return;
    busy.current = true;
    say("");
    try {
      const state = ((await run()) as { result?: { state?: OperationState } }).result?.state;
      say(state ? `${STATES[state]}.` : "Your decision is recorded.");
    } catch (error) {
      say(
        refused(error)
          ? `Nothing changed. ${error.message}`
          : "The engine didn’t answer, so your decision may or may not be recorded. Check the request before you decide again.",
      );
    } finally {
      busy.current = false;
      changes.dispatchEvent(new Event("change"));
    }
  }
  return (
    <>
      {said && (
        <p className="board-notice" role="status">
          {said}
        </p>
      )}
      {!operations.view && operations.problem === "unavailable" && (
        <p role="status">Operations couldn’t be loaded, so whether one is waiting for you isn’t known. Check the engine connection.</p>
      )}
      {!operations.view && !operations.problem && <p role="status">Loading operations…</p>}
      {operations.view && operations.view.open.length + operations.view.closed.length === 0 && (
        <p role="status">
          {operations.problem ? "Couldn’t refresh. No operation was waiting for you when they were last read." : "No operation is waiting for you."}
        </p>
      )}
      <OperationList operations={operations} act={decide} />
    </>
  );
}

/** The operations on the planning board, whose own notice says what came of a decision. */
export function OperationApprovals({ changes, act }: { changes: EventTarget; act: Act }) {
  return <OperationList operations={useOperations(changes)} act={act} />;
}

function OperationList({ operations: { view, problem }, act }: { operations: Operations; act: Act }) {
  const failed = !!problem;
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

function OpenOperation({ r, canApprove, act }: { r: OperationRequestView; canApprove: boolean; act: Act }) {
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
      {pending && !canApprove && <div className="board-meta muted">To approve this, open the Workbench in the Agent Connector app.</div>}
    </article>
  );
}
