import type { AgentWriteMode, BoardTask, ProposalView } from "../../src/api-types.ts";
import { api, type Session, timeAgo } from "./api.ts";
import { TaskOffers } from "./BoardOffers.tsx";
import { ProposalReviews } from "./BoardReviews.tsx";
import { FOUND_ON_TEAM_PAGE, ON_TEAM_PAGE } from "./confirmation.ts";
import { readableNotes, reportTarget } from "./report-view.ts";
import { ReportView } from "./ReportView.tsx";
import { foundByRun } from "./team-view.ts";
import { Button } from "./ui/index.ts";

/** What a proposal's run marked its task for, and each thing it found, where that is shown with the project's plan. */
export function RunFound({ proposal }: { proposal: ProposalView }) {
  if (!proposal.runFound) return null;
  const { why, found } = foundByRun(proposal.runFound);
  return (
    <div className="board-meta" role="note">
      {why}
      <ul className="board-reported">
        {found.map(({ line, files }) => (
          <li key={JSON.stringify([line, files?.names])}>
            {line}
            {files && (
              <details>
                <summary>{files.label}</summary>
                <ul>
                  {files.names.map((name) => (
                    <li key={name}>
                      <code>{name}</code>
                    </li>
                  ))}
                </ul>
                {files.rest}
              </details>
            )}
          </li>
        ))}
      </ul>
    </div>
  );
}

export function TaskCard({
  task,
  byId,
  act,
  offers,
}: {
  task: BoardTask;
  byId: Map<string, BoardTask>;
  act: (run: () => Promise<unknown>) => Promise<void>;
  /** What the offers on a card need; absent when the running engine keeps none. */
  offers?: { modeOf: (project: string) => AgentWriteMode; sessions: Session[] };
}) {
  const { claim, proposal } = task;
  const notes = readableNotes(task.notes);
  return (
    <article className="board-card">
      <div className="board-card-head">
        <strong>{task.title}</strong>
        <code>{task.id}</code>
      </div>
      {task.assignee && <div className="board-meta">Assigned: {task.assignee}</div>}
      {task.project && (
        <div className="board-meta">
          Project: <code>{task.project}</code>
        </div>
      )}
      <p className="board-objective">{task.objective}</p>
      {task.blocker && <p className="board-blocker">Blocked: {task.blocker}</p>}
      {task.requests.map((r) => (
        <div key={r.id} className="board-claim">
          <div className="board-meta">
            Claim requested by <code>{r.session}</code> ({r.trust} identity) at revision {r.revision} · {timeAgo(r.createdAt)}
            {r.offer && " · accepting the offer made to it"}
          </div>
          <div className="board-actions">
            <button type="button" className="set-button" onClick={() => act(() => api.decideClaimRequest(r.id, "approve"))}>
              Approve this claim
            </button>
            <button type="button" className="set-button" onClick={() => act(() => api.decideClaimRequest(r.id, "decline"))}>
              Decline
            </button>
          </div>
        </div>
      ))}
      {offers && <TaskOffers task={task} mode={task.project ? offers.modeOf(task.project) : "off"} sessions={offers.sessions} act={act} />}
      {claim && (
        <div className="board-claim">
          <div className="board-meta">
            Claimed by <code>{claim.holder}</code> ({claim.basis === "owner-approved" ? "you approved" : "allowed automatically"}) · lapses{" "}
            {new Date(claim.lapsesAt).toLocaleString()}
          </div>
          {claim.progress === "blocked" && claim.blocker && <p className="board-blocker">Agent reports blocked: {claim.blocker}</p>}
          {claim.blockedOn && (
            <div className="board-meta">
              The agent reports it is waiting on task <code title={byId.get(claim.blockedOn)?.title}>{claim.blockedOn}</code>. That is its report: it changes no
              dependency.
            </div>
          )}
          <div className="board-actions">
            <button type="button" className="set-button" onClick={() => act(() => api.revokeClaim(claim.id))}>
              Revoke claim
            </button>
          </div>
          {notes.length > 0 && (
            <details>
              <summary>Agent-reported notes ({notes.length})</summary>
              <ul className="board-reported">
                {notes.map((n) => (
                  <li key={n.seq}>
                    <span className="muted">{timeAgo(n.at)}</span> {n.progress && `[${n.progress.replace("_", " ")}] `}
                    {n.text}
                    {n.report && <ReportView task={reportTarget(task, n.report.revision)} progress={n.report} />}
                  </li>
                ))}
              </ul>
            </details>
          )}
          {proposal && (
            <div>
              <div className="board-meta">
                Proposal {proposal.id} · The agent reports this task done at revision {proposal.revision} with this evidence:
              </div>
              <ul className="board-reported">
                {proposal.evidence.map((e) => (
                  <li key={e.label + e.ref}>
                    {e.label}: <code>{e.ref}</code>
                  </li>
                ))}
              </ul>
              {proposal.report?.revision === proposal.revision && (
                <ReportView task={reportTarget(task, proposal.revision)} completion={proposal.report} evidence={proposal.evidence} />
              )}
              <ProposalReviews task={task} proposal={proposal} />
              {proposal.onTeamPage && (
                <div className="board-meta" role="note">
                  {proposal.confirmationNeeds ? `${FOUND_ON_TEAM_PAGE} You can still decline here.` : ON_TEAM_PAGE}
                </div>
              )}
              <RunFound proposal={proposal} />
              <div className="board-actions">
                <Button
                  size="sm"
                  subject={proposal.shown ?? proposal.id}
                  disabled={!!proposal.confirmationNeeds || proposal.onTeamPage}
                  onClick={() => act(() => api.decideProposal(proposal.id, "confirm", proposal.shown))}
                >
                  Confirm done
                </Button>
                <Button size="sm" subject={proposal.id} onClick={() => act(() => api.decideProposal(proposal.id, "decline"))}>
                  Decline
                </Button>
              </div>
            </div>
          )}
        </div>
      )}
      {task.dependencies.length > 0 && (
        <div className="board-meta">
          Depends on:{" "}
          {task.dependencies.map((d, i) => (
            <span key={d}>
              {i > 0 && ", "}
              <code className={task.waitingOn.includes(d) ? "board-unmet" : undefined} title={byId.get(d)?.title}>
                {d}
              </code>
              {task.waitingOn.includes(d) && ` (${byId.get(d)?.status.replace("_", " ") ?? "missing"})`}
            </span>
          ))}
        </div>
      )}
      {task.dependents.length > 0 && <div className="board-meta">Needed by: {task.dependents.join(", ")}</div>}
      {(task.blocking ?? []).length > 0 && <div className="board-meta">Agents report waiting on this task: {task.blocking.join(", ")}</div>}
      <details>
        <summary>Acceptance criteria ({task.acceptance.length})</summary>
        <ul>
          {task.acceptance.map((c) => (
            <li key={c}>{c}</li>
          ))}
        </ul>
      </details>
      <TaskEvidenceList task={task} />
      {task.endedClaims.length > 0 && (
        <details>
          <summary>Earlier claims ({task.endedClaims.length})</summary>
          <ul className="board-reported">
            {task.endedClaims.map((c) => (
              <li key={c.id}>
                <code>{c.holder}</code>: {c.state.replace("-", " ")} ({c.reason.replace("-", " ")}) · {timeAgo(c.endedAt)}
                {c.blocker && <div>Agent-reported blocker: {c.blocker}</div>}
                {c.releaseReason && <div>Agent's reason: {c.releaseReason}</div>}
                {readableNotes(c.notes).length > 0 && (
                  <ul>
                    {readableNotes(c.notes).map((n) => (
                      <li key={n.seq}>
                        <span className="muted">{timeAgo(n.at)}</span> {n.progress && `[${n.progress.replace("_", " ")}] `}
                        {n.text}
                        {n.report && <ReportView task={reportTarget(task, n.report.revision)} progress={n.report} />}
                      </li>
                    ))}
                  </ul>
                )}
              </li>
            ))}
          </ul>
        </details>
      )}
      <div className="board-meta muted">
        Revision {task.revision} · updated {timeAgo(task.updatedAt)}
      </div>
    </article>
  );
}

export function TaskEvidenceList({ task }: { task: BoardTask }) {
  if (!task.evidence.length) return null;
  return (
    <details>
      <summary>Completion evidence ({task.evidence.length})</summary>
      <ul>
        {task.evidence.map((e) => {
          const by = task.reportedEvidence.find((r) => r.label === e.label && r.ref === e.ref);
          return (
            <li key={e.label + e.ref}>
              {e.label}: <code>{e.ref}</code>
              {by && (
                <span className="muted">
                  {" "}
                  · reported by <code>{by.reportedBy}</code>, {by.confirmedBy ? "completed by the project's rule" : "you confirmed"} {timeAgo(by.confirmedAt)}
                </span>
              )}
            </li>
          );
        })}
      </ul>
    </details>
  );
}
