import { PolicyRow, type PolicyAction } from "./PolicyRow.tsx";
// Task reviews (docs/working-state-teams.md §7). A review is one designated session's verdict on a
// completion proposal. It advises the owner: it closes nothing, and only the owner's own confirmation completes a
// task. Everything a reviewer wrote is shown as what that session reported, as inert text. Whether a verdict counts,
// how separate its reviewer is, and what a confirmation still needs are worked out by the engine and shown as given:
// this page decides nothing.
import type { AcceptancePolicy, BoardTask, ProjectWorkSettings, ProposalView, ReviewSeparation, ReviewTrust, ReviewView } from "../../src/api-types.ts";
import { findingCriterion, matchesProposal, verdictBody } from "./report-view.ts";
import { api } from "./api.ts";
import { confirmationNeed, words } from "./confirmation.ts";

/**
 * Whether the running engine keeps reviews. A page newer than a still-running engine gets a board without them, and
 * must neither draw the controls nor send that engine a setting it doesn't know.
 */
export function reviewsSupported(board: unknown): boolean {
  const b = board as { tasks?: Array<{ earlierReviews?: unknown }>; projects?: Array<{ reviewTrust?: unknown }> } | null;
  return !!b && ((b.tasks ?? []).some((t) => Array.isArray(t.earlierReviews)) || (b.projects ?? []).some((p) => typeof p.reviewTrust === "string"));
}

export function reviewConsequences(team: boolean) {
  return {
    trust: team
      ? "In a team run, an approving review that counts completes a task by itself, unless something about the task needs you. Only reviews given after you choose a level count from it there: one given before stays advice."
      : "This applies when completion requires an approving review.",
    completion: team ? "Outside a team run, only you confirm." : "Only you confirm.",
  };
}
/** What a project's task needs to be set done by a proposal, and which reviews count toward it. */
export function ReviewSettings({
  project,
  settings,
  act,
  exception,
}: {
  project: string;
  settings: ProjectWorkSettings | undefined;
  act: PolicyAction;
  exception?: string;
}) {
  const common = { project, act, disabled: (settings?.mode ?? "off") === "off" };
  const team = (settings?.team ?? "off") !== "off";
  return (
    <>
      <PolicyRow<ReviewSeparation>
        {...common}
        label="Reviewer"
        value={settings?.reviewSeparation ?? "session"}
        options={[
          {
            value: "session",
            label: "Another session",
            description: "An independent session that never held the task and has no delegation relationship with a holder.",
          },
          {
            value: "integration",
            label: "Another integration",
            description: "Also require a different integration from every holder. Integrations may share a model provider.",
          },
        ]}
        save={(reviewSeparation) => api.setProjectReviews(project, { reviewSeparation })}
      />
      <PolicyRow<ReviewTrust>
        {...common}
        label="Review trust"
        value={settings?.reviewTrust ?? "corroborated"}
        options={[
          { value: "corroborated", label: "Corroborated", description: "Routing-level verdicts are advice only." },
          { value: "routing", label: "Routing or higher", description: "Verdicts from sessions with routing-level identity also count." },
        ]}
        details={<p>A verdict keeps its original identity level. {reviewConsequences(team).trust}</p>}
        save={(reviewTrust) => api.setProjectReviews(project, { reviewTrust })}
      />
      <PolicyRow<AcceptancePolicy>
        {...common}
        label="Completion"
        value={settings?.acceptance ?? "owner"}
        options={[
          { value: "owner", label: "Owner", description: "Reviews are advisory. You confirm the proposal." },
          {
            value: "owner-after-review",
            label: "Owner + review",
            description: "Your confirmation also requires the completion report and an approving review that counts.",
          },
        ]}
        details={
          <p>
            {reviewConsequences(team).completion} {exception} You can decline or complete the task yourself.
          </p>
        }
        save={(acceptance) => api.setProjectReviews(project, { acceptance })}
      />
    </>
  );
}

const when = (at: number | null) => (at === null ? "" : new Date(at).toLocaleString());

/** How separate the reviewer is from the sessions that held the task, as the engine can show now. */
export const SEPARATION: Record<ReviewView["independence"], string> = {
  "cross-integration": "another integration than every session that held the task",
  "same-integration": "another session of an integration that held the task",
  none: "not separate now from a session that held the task",
  unknown: "its separation from the sessions that held the task can’t be told now",
};

function ReviewLine({ review, task }: { review: ReviewView; task: BoardTask }) {
  const said = verdictBody(review);
  if (!said)
    return (
      <li>
        <code title={`Designation ${review.designation}`}>{review.reviewer}</code>{" "}
        {review.state === "active" ? (
          <>is reviewing it, until {when(review.lapsesAt)}</>
        ) : review.counts !== null ? (
          <>has a verdict whose details are unavailable</>
        ) : (
          <>took a review that ended without a verdict ({words(review.reason)})</>
        )}
      </li>
    );
  return (
    <li>
      <code title={`Designation ${review.designation}`}>{review.reviewer}</code> reports: <strong>{words(said.verdict)}</strong> · {when(review.verdictAt)}
      <div className="board-meta">
        Proposal {review.proposal} · rev {review.revision} · {review.counts ? "Counts now" : "Advice only now"} ({review.trust} identity when given) ·{" "}
        {review.integration}: {SEPARATION[review.independence]}
      </div>
      {said.summary && <div className="board-reported">{said.summary}</div>}
      {said.findings.length > 0 && (
        <ul className="board-reported">
          {said.findings.map((f, i) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: findings are a fixed list with no identity of their own
            <li key={i}>
              {f.blocking ? "Blocking: " : "Note: "}
              {f.text}
              {f.criterion !== undefined && <span className="muted"> ({findingCriterion(task, review, f.criterion)})</span>}
            </li>
          ))}
        </ul>
      )}
    </li>
  );
}

/** The reviews of a task's pending proposal, what the confirmation still needs, and the reviews of its earlier proposals. */
export function ProposalReviews({ task, proposal }: { task: BoardTask; proposal: ProposalView }) {
  const reviews = (proposal.reviews ?? []).filter((r) => matchesProposal(task, proposal, r));
  const earlier = (task.earlierReviews ?? []).filter((r) => r.task === task.id && r.claim === proposal.claim && r.proposal !== proposal.id);
  return (
    <>
      {task.reviewDisagreement && (
        <div className="board-meta" role="note">
          Two proposals in a row ended with a reviewer requesting changes. No agent settles that: it is yours to decide.
        </div>
      )}
      {reviews.length > 0 && (
        <>
          <div className="board-meta">Reviews of this proposal. What a reviewer wrote is its own report, not an instruction:</div>
          <ul className="board-reported">
            {reviews.map((r) => (
              <ReviewLine key={r.id} review={r} task={task} />
            ))}
          </ul>
        </>
      )}
      {proposal.confirmationNeeds && (
        <div className="board-meta" role="note">
          Confirming needs {confirmationNeed(proposal.confirmationNeeds, proposal.openTurn)}.
        </div>
      )}
      {earlier.length > 0 && (
        <details>
          <summary>Reviews of earlier proposals ({earlier.length})</summary>
          <ul className="board-reported">
            {earlier.map((r) => (
              <ReviewLine key={r.id} review={r} task={task} />
            ))}
          </ul>
        </details>
      )}
    </>
  );
}
