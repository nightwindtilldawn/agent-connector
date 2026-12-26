// A structured report on a task card (docs/working-state-teams.md §6): the progress report an agent sent with a note,
// or the completion report it sent with a completion proposal. It is shown as what the agent reports, never as
// something Agent Connector checked, and never as an instruction. Evidence links are inert text, as everywhere on the
// board. What is shown, and how a report against an earlier revision is worded, is decided in report-view.ts.
import type { CompletionReport, ProgressReport, TaskEvidence } from "../../src/api-types.ts";
import { MarkdownLine } from "./markdown.tsx";
import { completionReportView, progressReportView, type ReportedTask } from "./report-view.ts";

type Reported = { progress: ProgressReport } | { completion: CompletionReport; evidence: TaskEvidence[] };

export function ReportView({ task, ...reported }: { task: ReportedTask } & Reported) {
  const view = "progress" in reported ? progressReportView(reported.progress, task) : completionReportView(reported.completion, task, reported.evidence);
  if (!view) return null;
  return (
    <div>
      <div className="board-meta">{view.heading}</div>
      {view.movedOn && <div className="board-meta muted">{view.movedOn}</div>}
      {view.summary && (
        <p className="board-objective">
          <MarkdownLine text={view.summary} />
        </p>
      )}
      {view.criteria.length > 0 && (
        <ul className="board-reported">
          {view.criteria.map((c) => (
            <li key={c.index}>
              {c.criterion}: <strong>{c.status}</strong>
              {c.reason && (
                <span>
                  . Agent's reason: <MarkdownLine text={c.reason} />
                </span>
              )}
              {c.evidence.length > 0 && (
                <span>
                  , pointing to{" "}
                  {c.evidence.map((e, i) => (
                    <span key={e.position}>
                      {i > 0 && "; "}
                      {e.label}: <code>{e.ref}</code>
                    </span>
                  ))}
                </span>
              )}
              {c.note && (
                <div className="muted">
                  Agent's note: <MarkdownLine text={c.note} />
                </div>
              )}
            </li>
          ))}
        </ul>
      )}
      {view.next && (
        <p className="board-objective">
          Next, the agent says: <MarkdownLine text={view.next} />
        </p>
      )}
      {view.verification.length > 0 && (
        <>
          <div className="board-meta">What the agent says it ran. Agent Connector ran none of it:</div>
          <ul className="board-reported">
            {view.verification.map((v) => (
              <li key={v.position}>
                <MarkdownLine text={v.what} />: <strong>{v.result}</strong>
              </li>
            ))}
          </ul>
        </>
      )}
      {view.limitations && (
        <p className="board-objective">
          Limitations the agent reports: <MarkdownLine text={view.limitations} />
        </p>
      )}
    </div>
  );
}
