import { useId, useState, type ReactNode } from "react";
import type { RunPlan, PlanStatus } from "../../src/run-plan.ts";

const states: Record<PlanStatus, [string, string]> = {
  pending: ["○", "Pending"],
  in_progress: ["◐", "In progress"],
  completed: ["✓", "Completed"],
  blocked: ["!", "Blocked"],
  waiting: ["Ⅱ", "Waiting"],
};

function Checklist({ plan, onSource }: { plan: RunPlan; onSource: (id: string) => void }) {
  const [selection, setSelection] = useState("latest");
  const latest = plan.revisions.length - 1;
  const index = selection === "latest" ? latest : Math.min(Number(selection), latest);
  const revision = plan.revisions[index];
  const done = revision.steps.filter((s) => s.status === "completed").length;
  return (
    <div className="run-plan">
      {plan.objective && (
        <>
          <h2>
            {plan.peerObjective || plan.objective.startsWith("[Agent Connector · message from another agent") ? "Agent-relayed objective" : "Run objective"}
          </h2>
          <p className="run-objective">{plan.objective}</p>
        </>
      )}
      <div className="run-count" role="status">
        {done} of {revision.steps.length} completed
      </div>
      {revision.steps.length > 0 && <progress aria-label="Agent-reported step completion" value={done} max={revision.steps.length} />}
      <p className="run-attribution">Reported by the agent for this run</p>
      <ol>
        {revision.steps.map((step) => (
          <li key={step.id} className={"run-step " + step.status}>
            <span className="run-mark" aria-hidden="true">
              {states[step.status][0]}
            </span>
            <div>
              <button type="button" className="run-source" onClick={() => onSource(step.source)} title="Show the source event in the conversation">
                {step.text}
              </button>
              {step.description && step.description !== step.text && <p>{step.description}</p>}
              <small>{states[step.status][1]}</small>
            </div>
          </li>
        ))}
      </ol>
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

export function RunInspector({
  tab,
  setTab,
  plan,
  loading,
  supported,
  failed,
  children,
  onSource,
}: {
  tab: "Plan" | "Details";
  setTab: (tab: "Plan" | "Details") => void;
  plan: RunPlan | null;
  loading: boolean;
  supported: boolean;
  failed: boolean;
  children: ReactNode;
  onSource: (id: string) => void;
}) {
  const base = useId();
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
        {plan ? (
          <Checklist key={plan.id} plan={plan} onSource={onSource} />
        ) : (
          !failed && (
            <p className="run-empty">{loading ? "Loading plan…" : supported ? "No plan for this run yet." : "Plan data is unavailable for this session."}</p>
          )
        )}
      </section>
      <section role="tabpanel" id={base + "Detailspanel"} aria-labelledby={base + "Details"} hidden={tab !== "Details"} tabIndex={0}>
        {children}
      </section>
    </aside>
  );
}
