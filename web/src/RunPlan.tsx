import { useId, useState, type ReactNode } from "react";
import { hasTranscriptSource, type PlanStatus, type PlanView, type RunPlan } from "../../src/run-plan.ts";
import { timeAgo } from "./api.ts";

const states: Record<PlanStatus, [string, string]> = {
  pending: ["○", "Pending"],
  in_progress: ["◐", "In progress"],
  completed: ["✓", "Completed"],
  blocked: ["!", "Blocked"],
  waiting: ["Ⅱ", "Waiting"],
};

/** How the panel names the tool that reported a plan. */
const viaName = (via: string) => (via === "publish_plan" ? "Agent Connector's publish_plan" : via);

/** When the plan was last reported, if its records say. */
function updatedAt(plan: RunPlan): number | undefined {
  const times = [...plan.revisions.map((r) => r.at), ...plan.headings.map((h) => h.at)].filter((t): t is number => t !== undefined);
  return times.length ? Math.max(...times) : undefined;
}

/** A step's words, linked to the event that reported them when the transcript has one. */
function SourceText({ source, text, onSource }: { source: string; text: string; onSource: (id: string) => void }) {
  return hasTranscriptSource(source) ? (
    <button type="button" className="run-source" onClick={() => onSource(source)} title="Show the source event in the conversation">
      {text}
    </button>
  ) : (
    <span className="run-source-text">{text}</span>
  );
}

function objectiveLabel(plan: RunPlan, previous: boolean) {
  if (previous) return "Earlier run's objective";
  return plan.peerObjective || plan.objective?.startsWith("[Agent Connector · message from another agent") ? "Agent-relayed objective" : "Run objective";
}

/** Codex's running summary: the objectives the agent named, the latest first while the run goes on. */
function Headings({ plan, onSource }: { plan: RunPlan; onSource: (id: string) => void }) {
  const last = plan.headings.length - 1;
  return (
    <>
      <h2>Running summary</h2>
      <ol>
        {plan.headings.map((h, i) => {
          // Only the latest objective of a running run is current; one the agent moved on from is worded as done.
          const current = i === last && plan.state === "running";
          const interrupted = i === last && plan.state === "interrupted";
          return (
            <li key={h.id} className={"run-step " + (current ? "in_progress" : "heading")}>
              <span className="run-mark" aria-hidden="true">
                {current ? "◐" : "•"}
              </span>
              <div>
                <SourceText source={h.source} text={current || interrupted ? h.active : h.done} onSource={onSource} />
                {(current || interrupted) && <small>{current ? "Current objective" : "Interrupted"}</small>}
              </div>
            </li>
          );
        })}
      </ol>
      <p className="run-attribution">Reported by the agent with {viaName(plan.headings[last].via)}</p>
    </>
  );
}

function Checklist({ view, onSource }: { view: PlanView; onSource: (id: string) => void }) {
  const plan = (view.plan ?? view.previous)!;
  const previous = !view.plan;
  const [selection, setSelection] = useState("latest");
  const latest = plan.revisions.length - 1;
  const index = selection === "latest" ? latest : Math.min(Number(selection), latest);
  const revision = plan.revisions[index];
  const done = revision?.steps.filter((s) => s.status === "completed").length ?? 0;
  // Statuses of a run that is over, or of an earlier run, are as they were last reported.
  const settled = previous || (plan.scope === "run" && plan.state !== "running");
  const updated = updatedAt(plan);
  return (
    <div className={"run-plan" + (previous ? " previous" : "")}>
      {previous && (
        <div className="run-stale" role="status">
          <strong>From an earlier run</strong>
          <p>
            {view.run?.state === "running" ? "The current run hasn't reported a plan yet. " : "The latest run reported no plan. "}
            This is the earlier plan as last reported{updated ? `, ${timeAgo(updated)}` : ""}.
          </p>
        </div>
      )}
      {plan.objective && (
        <>
          <h2>{objectiveLabel(plan, previous)}</h2>
          <p className="run-objective">{plan.objective}</p>
        </>
      )}
      {revision && (
        <>
          <div className="run-count" role="status">
            {done} of {revision.steps.length} completed{settled ? " when last reported" : ""}
          </div>
          {revision.steps.length > 0 && <progress aria-label="Agent-reported step completion" value={done} max={revision.steps.length} />}
          <p className="run-attribution">
            Reported by the agent with {viaName(revision.via)}
            {revision.at ? ` · ${timeAgo(revision.at)}` : ""}
          </p>
          <ol>
            {revision.steps.map((step) => (
              <li key={step.id} className={"run-step " + step.status}>
                <span className="run-mark" aria-hidden="true">
                  {states[step.status][0]}
                </span>
                <div>
                  <SourceText source={step.source} text={step.text} onSource={onSource} />
                  {step.description && step.description !== step.text && <p>{step.description}</p>}
                  <small>{states[step.status][1]}</small>
                </div>
              </li>
            ))}
          </ol>
        </>
      )}
      {plan.headings.length > 0 && <Headings plan={plan} onSource={onSource} />}
      {!previous && plan.scope === "run" && plan.state !== "running" && (
        <p className="run-attribution">{plan.state === "interrupted" ? "This run was interrupted." : "This run has ended."} Statuses are as last reported.</p>
      )}
      {latest > 0 && (
        <label className="run-revision">
          Revision{" "}
          <select value={selection} onChange={(e) => setSelection(e.target.value)}>
            <option value="latest">Latest ({latest + 1})</option>
            {plan.revisions.slice(0, -1).map((r, i) => (
              <option key={r.source} value={String(i)}>
                {i + 1}
              </option>
            ))}
          </select>
        </label>
      )}
    </div>
  );
}

/** What the panel says when there's no plan to show. */
function emptyText(view: PlanView | null, loading: boolean, supported: boolean) {
  if (loading || !view) return "Loading plan…";
  if (!supported) return "Plan data is unavailable for this session.";
  return view.run?.state === "running" ? "No plan reported for the current run yet." : "No plan reported for this run.";
}

export function RunInspector({
  tab,
  setTab,
  view,
  loading,
  supported,
  failed,
  children,
  onSource,
}: {
  tab: "Plan" | "Details";
  setTab: (tab: "Plan" | "Details") => void;
  view: PlanView | null;
  loading: boolean;
  supported: boolean;
  failed: boolean;
  children: ReactNode;
  onSource: (id: string) => void;
}) {
  const base = useId();
  const shown = view?.plan ?? view?.previous;
  return (
    <aside className="details run-inspector" aria-label="Session inspector">
      <div role="tablist" aria-label="Session views">
        {(["Plan", "Details"] as const).map((name) => (
          <button
            type="button"
            role="tab"
            key={name}
            id={base + name}
            aria-selected={tab === name}
            aria-controls={base + name + "panel"}
            tabIndex={tab === name ? 0 : -1}
            onClick={() => setTab(name)}
            onKeyDown={(e) => {
              let next: typeof tab;
              if (e.key === "Home") next = "Plan";
              else if (e.key === "End") next = "Details";
              else if (e.key === "ArrowRight" || e.key === "ArrowLeft") next = name === "Plan" ? "Details" : "Plan";
              else return;
              e.preventDefault();
              setTab(next);
              document.getElementById(base + next)?.focus();
            }}
          >
            {name}
          </button>
        ))}
      </div>
      <section role="tabpanel" id={base + "Planpanel"} aria-labelledby={base + "Plan"} hidden={tab !== "Plan"} tabIndex={0}>
        {failed && (
          <p className="run-empty" role="status">
            Plan updates are unavailable.
          </p>
        )}
        {view && shown ? (
          <Checklist key={shown.id} view={view} onSource={onSource} />
        ) : (
          !failed && (
            <div className="run-empty">
              <p>{emptyText(view, loading, supported)}</p>
              {!loading && supported && <p>Plans appear here when the agent reports one, with its own planning tool or with Agent Connector's publish_plan.</p>}
            </div>
          )
        )}
      </section>
      <section role="tabpanel" id={base + "Detailspanel"} aria-labelledby={base + "Details"} hidden={tab !== "Details"} tabIndex={0}>
        {children}
      </section>
    </aside>
  );
}
