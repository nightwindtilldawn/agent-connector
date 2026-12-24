// What the owner's confirmation of a completion proposal still needs, in words: one wording for the board, the
// workbench and the Team page.

/** An engine's code as plain words, for one that has no sentence of its own. */
export const words = (code: string | null) => (code ?? "").replaceAll("-", " ");

/** What the owner's confirmation still needs, in the engine's own reasons. */
const NEEDS: Record<string, string> = {
  "needs-report": "the agent’s completion report: this proposal has none, so it can be declined but not confirmed",
  "needs-approving-review": "an approving review that counts, as the latest counting verdict",
  "reviewer-revoked": "an approving reviewer whose access isn’t revoked: the one who approved is revoked now",
  separation: "an approving reviewer separate from the sessions that held the task: the one who approved isn’t, as this project is set now",
  "evidence-full": "room on the task for all of its evidence, and it has none: decline it, and ask its worker to propose it again with less",
  "changes-unread": "the open turn of one of its sessions to end and be measured: it may still be changing files",
  "separation-unknown": "to know that the approving reviewer is separate from the sessions that held the task, which can’t be told now",
};

/** Said where the project's plan shows a run's task and not what its run found about it (ProposalView.onTeamPage). */
const FOUND = "Its run found something about it that you haven’t been shown here.";
export const ON_TEAM_PAGE = `${FOUND} Confirm it on the project’s Team page, which shows it. You can still decline here.`;
/** The same before the owner sets the task to Done themselves, which nothing refuses. */
export const FOUND_ON_TEAM_PAGE = `${FOUND} The project’s Team page shows it.`;

/** `turn`: whose turn `changes-unread` waits for, as the engine says it (`openTurn`), with `name` as that place names a session. */
export function confirmationNeed(code: string, turn?: { session: string; ended: boolean }, name = (session: string) => session) {
  if (code === "changes-unread" && turn)
    return turn.ended ? `what ${name(turn.session)}’s last turn changed to be measured` : `${name(turn.session)}’s turn to end: it may still be changing files`;
  return NEEDS[code] ?? words(code);
}
