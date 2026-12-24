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
  "separation-unknown": "to know that the approving reviewer is separate from the sessions that held the task, which can’t be told now",
};

export function confirmationNeed(code: string) {
  return NEEDS[code] ?? words(code);
}
