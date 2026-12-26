// What a confirmation (Confirm.tsx) is doing, and about what. A question belongs to what stood when it was opened: its
// subject. When that changes while the question is open, the question closes and says so, and nothing is confirmed.

export interface ConfirmState {
  asking: boolean;
  /** The action was confirmed and is under way. What it changes itself doesn't close the question. */
  working: boolean;
  /** The last question closed because its subject changed. Said until the next one opens. */
  moved: boolean;
  /** What the open question is about. */
  subject: string | undefined;
}

export const RESTING: ConfirmState = { asking: false, working: false, moved: false, subject: undefined };

export type ConfirmStep =
  | { type: "ask"; subject: string | undefined }
  /** What the control is about now, as the page draws it. */
  | { type: "about"; subject: string | undefined }
  | { type: "confirm" }
  | { type: "cancel" }
  | { type: "done" };

export function confirmStep(state: ConfirmState, step: ConfirmStep): ConfirmState {
  switch (step.type) {
    case "ask":
      return { asking: true, working: false, moved: false, subject: step.subject };
    case "about":
      return state.asking && !state.working && state.subject !== step.subject ? { ...RESTING, moved: true } : state;
    case "confirm":
      return state.asking ? { ...state, working: true } : state;
    case "cancel":
      return state.working ? state : RESTING;
    case "done":
      return RESTING;
  }
}
