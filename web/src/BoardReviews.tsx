// Reviews on the planning board (docs/working-state-teams.md §7). A review is one designated session's verdict on a
// completion proposal. It advises the owner: it closes nothing, and only the owner's own confirmation completes a
// task. Everything a reviewer wrote is shown as what that session reported, as inert text. Whether a verdict counts,
// how separate its reviewer is, and what a confirmation still needs are worked out by the engine and shown as given:
// this page decides nothing.
import type { AcceptancePolicy, BoardTask, ProjectWorkSettings, ProposalView, ReviewSeparation, ReviewTrust, ReviewView } from "../../src/api-types.ts";
import { findingCriterion, matchesProposal, verdictBody } from "./report-view.ts";
import { api } from "./api.ts";

/**
 * Whether the running engine keeps reviews. A page newer than a still-running engine gets a board without them, and
 * must neither draw the controls nor send that engine a setting it doesn't know.
 */
export function reviewsSupported(board: unknown): boolean {
  const b = board as { tasks?: Array<{ earlierReviews?: unknown }>; projects?: Array<{ reviewTrust?: unknown }> } | null;
  return !!b && ((b.tasks ?? []).some((t) => Array.isArray(t.earlierReviews)) || (b.projects ?? []).some((p) => typeof p.reviewTrust === "string"));
}

/** What a project's task needs to be set done by a proposal, and which reviews count toward it. */
export function ReviewSettings({
  project,
  settings,
  act,
}: {
  project: string;
  settings: ProjectWorkSettings | undefined;
  act: (run: () => Promise<unknown>) => void;
}) {
  const off = (settings?.mode ?? "off") === "off";
  const afterReview = settings?.acceptance === "owner-after-review";
  return (
    <>
      <label className="board-project">
        done needs
        <select
          value={settings?.acceptance ?? "owner"}
          disabled={off}
          onChange={(e) => act(() => api.setProjectReviews(project, { acceptance: e.target.value as AcceptancePolicy }))}
          title="What confirming an agent's completion proposal needs. Either way only you confirm, you can always decline, and you can set a task done yourself. After a review: your confirmation also needs the agent's completion report and an approving review that counts, from a session separate from every session that held the task."
        >
          <option value="owner">Your confirmation</option>
          <option value="owner-after-review">Your confirmation, after an approving review</option>
        </select>
      </label>
      <label className="board-project">
        reviewed by
        <select
          value={settings?.reviewSeparation ?? "session"}
          disabled={off}
          onChange={(e) => act(() => api.setProjectReviews(project, { reviewSeparation: e.target.value as ReviewSeparation }))}
          title="How separate a session must be to review a task. Always: it never held the task, and neither works for a session that did nor has one working for it. Another integration: it also runs under a different integration from every session that held the task. Two integrations can still use the same provider's models; the board says which integration each one is."
        >
          <option value="session">Another session</option>
          <option value="integration">A session of another integration</option>
        </select>
      </label>
      <label className="board-project">
        reviews count from
        <select
          value={settings?.reviewTrust ?? "corroborated"}
          disabled={off}
          onChange={(e) => act(() => api.setProjectReviews(project, { reviewTrust: e.target.value as ReviewTrust }))}
          title={`Which verdicts count toward a review this project requires${afterReview ? "" : " (used when done needs an approving review)"}. A verdict keeps the identity level it was given at. Below the level you choose here it is shown as advice and counts for nothing.`}
        >
          <option value="corroborated">Sessions with corroborated identity</option>
          <option value="routing">Any session, routing-level identity too</option>
        </select>
      </label>
    </>
  );
}

const when = (at: number | null) => (at === null ? "" : new Date(at).toLocaleString());
const words = (code: string | null) => (code ?? "").replaceAll("-", " ");

/** How separate the reviewer is from the sessions that held the task, as the engine can show now. */
export const SEPARATION: Record<ReviewView["independence"], string> = {
  "cross-integration": "another integration than every session that held the task",
  "same-integration": "another session of an integration that held the task",
  none: "not separate now from a session that held the task",
  unknown: "its separation from the sessions that held the task can’t be told now",
};

/** What the owner's confirmation still needs, in the engine's own reasons. */
const NEEDS: Record<string, string> = {
  "needs-report": "the agent’s completion report: this proposal has none, so it can be declined but not confirmed",
  "needs-approving-review": "an approving review that counts, as the latest counting verdict",
  "reviewer-revoked": "an approving reviewer whose access isn’t revoked: the one who approved is revoked now",
  separation: "an approving reviewer separate from the sessions that held the task: the one who approved isn’t, as this project is set now",
  "separation-unknown": "to know that the approving reviewer is separate from the sessions that held the task, which can’t be told now",
};

export function confirmationNeed(code: string) {
  return NEEDS[code] ?? words(code);
}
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
          Confirming needs {confirmationNeed(proposal.confirmationNeeds)}.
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
