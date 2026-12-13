// The planning board (docs/working-state.md, docs/working-state-claiming.md): the task records the owner keeps, with
// agents' claims, requests, progress notes and completion proposals beside them. A task record describes work: its
// assignee, status and evidence grant no agent anything and verify nothing. What agents wrote is shown as what they
// reported, never as instructions, and links as inert text. The owner decides requests, claims and proposals here,
// and each project's agent setting. Offers and blockers on a task (docs/working-state-teams.md §4-5) are shown the
// same way: BoardOffers.tsx draws a task's offers and the owner's decisions on them.
import { useEffect, useRef, useState } from "react";
import type { AgentWriteMode, Board, BoardColumn, BoardTask } from "../../src/api-types.ts";
import { api, ApiReadError, type Session, timeAgo } from "./api.ts";
import { BoardGuidelinesList } from "./BoardGuidelines.tsx";
import { OffersSetting, offersSupported, TaskOffers } from "./BoardOffers.tsx";
import { ProposalReviews, ReviewSettings, reviewsSupported } from "./BoardReviews.tsx";
import { BoardRoles } from "./BoardRoles.tsx";
import { ROLES_NEED_RESTART, rolesSupported } from "./roles-view.ts";
import { OperationApprovals } from "./OperationApprovals.tsx";
import { reportTarget } from "./report-view.ts";
import { ReportView } from "./ReportView.tsx";
import { watchQuery } from "./watchQuery.ts";

const COLUMNS: Array<{ id: BoardColumn; label: string; help: string }> = [
  { id: "ready", label: "Ready", help: "Open, with every dependency done." },
  { id: "waiting", label: "Waiting", help: "Open, with a dependency not yet done." },
  { id: "in_progress", label: "In progress", help: "" },
  { id: "blocked", label: "Blocked", help: "" },
  { id: "done", label: "Done", help: "" },
];

export function BoardPage({ changes, sessions }: { changes: EventTarget; sessions: Session[] }) {
  const [board, setBoard] = useState<Board | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const file = useRef<HTMLInputElement>(null);

  useEffect(
    () =>
      watchQuery(
        changes,
        (signal) => api.board(signal),
        (result) => {
          setError(null);
          setBoard(result);
        },
        (cause) =>
          setError(
            cause instanceof ApiReadError && cause.status === 404
              ? "This engine has no planning board. Restart the engine with the current version of Agent Connector."
              : "Couldn’t load the planning board. Check the engine connection and try again.",
          ),
      ),
    [changes],
  );

  async function importFile(chosen: File | undefined) {
    if (!chosen) return;
    setNotice(null);
    try {
      const parsed = JSON.parse(await chosen.text());
      const { added } = await api.importTasks(parsed);
      setNotice(`Added ${added.length} ${added.length === 1 ? "task" : "tasks"}.`);
    } catch (cause) {
      setNotice(cause instanceof SyntaxError ? "That file isn’t JSON." : `Nothing was added. ${cause instanceof Error ? cause.message : ""}`);
    } finally {
      if (file.current) file.current.value = "";
    }
  }

  async function act(run: () => Promise<{ result?: { state?: string; reason?: string } } | unknown>) {
    setNotice(null);
    try {
      const done = (await run()) as { result?: { state?: string; reason?: string } } | undefined;
      const r = done?.result;
      if (r?.reason) setNotice(`Not applied (${r.state}): ${r.reason.replaceAll("-", " ")}.`);
    } catch (cause) {
      setNotice(`Nothing changed. ${cause instanceof Error ? cause.message : ""}`);
    }
  }

  const byId = new Map(board?.tasks.map((t) => [t.id, t]) ?? []);
  const projects = [
    ...new Set([...(board?.tasks.flatMap((t) => (t.project ? [t.project] : [])) ?? []), ...(board?.projects.map((p) => p.project) ?? [])]),
  ].sort();
  const modeOf = (project: string) => board?.projects.find((p) => p.project === project)?.mode ?? "off";
  const cancelled = board?.tasks.filter((t) => t.column === "cancelled") ?? [];
  // A running engine older than this page keeps no offers: nothing of them is drawn, and the rest works as it did.
  const offers = board && offersSupported(board) ? { modeOf, sessions } : undefined;
  // Nor reviews: their settings aren't drawn for an engine that doesn't know them.
  const reviews = !!board && reviewsSupported(board);
  return (
    <div className="stats board">
      <div className="stats-head">
        <div>
          <h2 className="stats-title">Planning board</h2>
          <p className="stats-intro">The tasks you keep. A task record describes work; it grants no agent any access.</p>
        </div>
        <div className="stats-controls">
          <button type="button" className="set-button" onClick={() => file.current?.click()}>
            Import tasks…
          </button>
          <input ref={file} type="file" accept=".json,application/json" hidden onChange={(e) => importFile(e.target.files?.[0])} />
        </div>
      </div>
      {notice && (
        <p className="board-notice" role="status">
          {notice}
        </p>
      )}
      {error && <div className="error">{error}</div>}
      <OperationApprovals changes={changes} act={act} />
      {projects.length > 0 && (
        <div className="board-projects">
          <span className="muted">Agents claiming tasks in:</span>
          {projects.map((project) => (
            <label key={project} className="board-project">
              <code>{project}</code>
              <select
                value={modeOf(project)}
                onChange={(e) => act(() => api.setProjectMode(project, e.target.value as AgentWriteMode))}
                title="Off: agents can't claim, and live claims end. Off also ends this project's roles, and turning it back on doesn't bring them back: you give them again. Ask: each claim waits for you. Allow: claims by corroborated sessions take effect at once; leaving Allow ends them."
              >
                <option value="off">Off</option>
                <option value="ask">Ask</option>
                <option value="allow">Allow</option>
              </select>
              {offers && <OffersSetting project={project} settings={board?.projects.find((p) => p.project === project)} act={act} />}
              {reviews && <ReviewSettings project={project} settings={board?.projects.find((p) => p.project === project)} act={act} />}
            </label>
          ))}
        </div>
      )}
      {/* A running engine older than this page has no roles to show: the rest of the board works as it did. */}
      {board &&
        rolesSupported(board) &&
        projects.map((project) => (
          <BoardRoles key={project} project={project} mode={modeOf(project)} board={board} sessions={sessions} changes={changes} act={act} />
        ))}
      {board && !rolesSupported(board) && projects.length > 0 && <p className="muted">{ROLES_NEED_RESTART}</p>}
      {/* Advice to agents, one editor per project: apart from the settings above, which are what Agent Connector enforces. */}
      <BoardGuidelinesList projects={projects} changes={changes} />
      {board && board.tasks.length === 0 && (
        <p className="muted">
          No tasks yet. Import a <code>tasks/1</code> file to start the board.
        </p>
      )}
      {board && board.tasks.length > 0 && (
        <div className="board-columns">
          {COLUMNS.map((column) => {
            const tasks = board.tasks.filter((t) => t.column === column.id);
            return (
              <section key={column.id} className="board-column" aria-label={column.label}>
                <h3 title={column.help || undefined}>
                  {column.label} <span className="muted">{tasks.length}</span>
                </h3>
                {tasks.map((t) => (
                  <TaskCard key={t.id} task={t} byId={byId} act={act} offers={offers} />
                ))}
              </section>
            );
          })}
        </div>
      )}
      {cancelled.length > 0 && (
        <details className="board-cancelled">
          <summary>Cancelled ({cancelled.length})</summary>
          {cancelled.map((t) => (
            <TaskCard key={t.id} task={t} byId={byId} act={act} offers={offers} />
          ))}
        </details>
      )}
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
  act: (run: () => Promise<unknown>) => void;
  /** What the offers on a card need; absent when the running engine keeps none. */
  offers?: { modeOf: (project: string) => AgentWriteMode; sessions: Session[] };
}) {
  const { claim, proposal } = task;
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
          {task.notes.length > 0 && (
            <details>
              <summary>Agent-reported notes ({task.notes.length})</summary>
              <ul className="board-reported">
                {task.notes.map((n) => (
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
              <div className="board-actions">
                <button
                  type="button"
                  className="set-button"
                  disabled={!!proposal.confirmationNeeds}
                  onClick={() => act(() => api.decideProposal(proposal.id, "confirm"))}
                >
                  Confirm done
                </button>
                <button type="button" className="set-button" onClick={() => act(() => api.decideProposal(proposal.id, "decline"))}>
                  Decline
                </button>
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
                {c.notes.length > 0 && (
                  <ul>
                    {c.notes.map((n) => (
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
                  · reported by <code>{by.reportedBy}</code>, you confirmed {timeAgo(by.confirmedAt)}
                </span>
              )}
            </li>
          );
        })}
      </ul>
    </details>
  );
}
