// Operations only the owner can start (docs/operation-authorization.md). Everything shown comes from the engine's
// registry and ledger. A decision sends back the digest of what was shown, and the engine enforces all of it: this page
// only offers the buttons that could succeed. The Workbench shows them beside its task decisions, counted apart, and
// also when it has no tasks or can't read them: the operations are read on their own.
import { useEffect, useRef, useState } from "react";
import type { OperationRequestView, OperationState, OperationsView } from "../../src/api-types.ts";
import type { PlanView } from "../../src/deployment/types.ts";
import { api, ApiReadError, timeAgo } from "./api.ts";
import { PlanDetails } from "./Deployments.tsx";
import { refused } from "./organization.ts";
import { Actions, Button, Notice, RefreshButton } from "./ui/index.ts";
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

type Decision = Parameters<typeof api.decideOperation>[1];
type Act = (request: OperationRequestView, action: Decision) => void;
export interface Operations {
  busy: { id: string; action: Decision } | null;
  said: string;
  decide: Act;
  /** As last read. */
  view: OperationsView | null;
  /** Why the last read failed. `missing`: the engine is from before this, and has no such route. */
  problem: "missing" | "unavailable" | null;
}

export function useOperations(changes: EventTarget): Operations {
  const [view, setView] = useState<OperationsView | null>(null);
  const [problem, setProblem] = useState<Operations["problem"]>(null);
  // Keep the existing single decision lock across closing and reopening the panel.
  const phase = useRef<"writing" | "refreshing" | null>(null);
  const [busy, setBusy] = useState<Operations["busy"]>(null);
  const [said, say] = useState("");
  /** Sends one decision, once. What is shown is read again whatever the answer. */
  async function decide(request: OperationRequestView, action: Decision) {
    if (phase.current) return;
    phase.current = "writing";
    setBusy({ id: request.id, action });
    say("");
    const report = (text: string) => say(`Request ${request.id.slice(0, 8)} · ${text}`);
    try {
      const state = ((await api.decideOperation(request, action)) as { result?: { state?: OperationState } }).result?.state;
      report(state ? `${STATES[state]}.` : "Your decision is recorded.");
    } catch (error) {
      report(
        refused(error)
          ? `Nothing changed. ${error.message}`
          : "The engine didn’t answer, so your decision may or may not be recorded. Check the request before you decide again.",
      );
    } finally {
      phase.current = "refreshing";
      changes.dispatchEvent(new Event("change"));
    }
  }
  useEffect(
    () =>
      watchQuery(
        changes,
        // A read already in flight when the decision finished cannot settle it.
        async (signal) => ({ refresh: phase.current === "refreshing", result: await api.operations(signal) }),
        ({ result, refresh }) => {
          if (refresh) {
            phase.current = null;
            setBusy(null);
          }
          setProblem(null);
          setView(result);
        },
        (error) => setProblem(error instanceof ApiReadError && error.status === 404 ? "missing" : "unavailable"),
      ),
    [changes],
  );
  return { view, problem, busy, said, decide };
}
export const pendingOperations = ({ view }: Operations) => view?.open.filter((r) => r.state === "pending").length ?? 0;
/** Whether there is anything to show: open or earlier operations, or that they can't be read. */
export const hasOperations = ({ view, problem }: Operations) => (view ? view.open.length + view.closed.length > 0 || !!problem : problem === "unavailable");

/** The operations in the Workbench, with what came of the last decision made there. */
export function OperationsPanel({ changes, operations }: { changes: EventTarget; operations: Operations }) {
  const { said } = operations;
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
      {operations.problem && operations.busy && <RefreshButton label="Refresh operations" onClick={() => changes.dispatchEvent(new Event("change"))} />}
      <OperationList operations={operations} />
    </>
  );
}

function OperationList({ operations: { view, problem, busy, decide } }: { operations: Operations }) {
  const failed = !!problem;
  if (!view) return null;
  if (view.open.length === 0 && view.closed.length === 0) return null;
  return (
    <section className="board-operations" aria-label="Operations that need your approval">
      <h3>Operations that need your approval</h3>
      {failed && <p className="board-notice">Couldn’t refresh these. What’s shown may be out of date.</p>}
      {view.open.map((r) => (
        <OpenOperation key={r.id} r={r} canApprove={view.canApprove} act={decide} busy={busy} />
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

/** Operations whose request names a plan the engine worked out and keeps itself (docs/operation-authorization.md). */
const PLANNED = new Set(["deployment", "restoration"]);

function OpenOperation({ r, canApprove, act, busy }: { r: OperationRequestView; canApprove: boolean; act: Act; busy: Operations["busy"] }) {
  const decision = (action: Decision, label: string) => {
    const sending = busy?.id === r.id && busy.action === action;
    return (
      <Button wrap subject={JSON.stringify([r.id, r.digest, action])} busy={sending} disabled={!!busy && !sending} onClick={() => act(r, action)}>
        {label}
      </Button>
    );
  };
  const pending = r.state === "pending";
  const planned = PLANNED.has(r.operation);
  const digest = r.binds.find((b) => b.name === "plan")?.value;
  // The engine's own plan, by its digest. Without it on the page there is nothing to approve.
  const [plan, setPlan] = useState<PlanView | "missing" | null>(null);
  useEffect(() => {
    if (!planned || !digest) return;
    const reading = new AbortController();
    api.deploymentPlan(digest, reading.signal).then(
      (p) => setPlan(p.digest === digest && p.kind === r.operation ? p : "missing"),
      () => !reading.signal.aborted && setPlan("missing"),
    );
    return () => reading.abort();
  }, [planned, digest, r.operation]);
  const seen = !planned || (plan !== null && plan !== "missing");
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
      {planned && plan === null && <p role="status">Reading the plan…</p>}
      {plan === "missing" && (
        <Notice tone="danger">The plan of this request couldn’t be read, so it can’t be approved here. Decline it, or open this page again.</Notice>
      )}
      {plan !== null && plan !== "missing" && <PlanDetails plan={plan} />}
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
        <p className="board-meta muted">
          {planned
            ? "The engine found this plan on its own record, and refuses a request that says anything else."
            : "The program that asked reported the revision and digests. Compare them with the plan you were given."}
        </p>
      </details>
      <Actions peers>
        {pending && canApprove && seen && decision("approve", planned ? "Approve this plan" : "Approve this run")}
        {pending ? decision("decline", "Decline") : decision("revoke", "Revoke approval")}
      </Actions>
      {pending && canApprove && <div className="board-meta muted">Approve only a request you expect: its number must match the one the program printed.</div>}
      {pending && !canApprove && <div className="board-meta muted">To approve this, open the Workbench in the Agent Connector app.</div>}
    </article>
  );
}
