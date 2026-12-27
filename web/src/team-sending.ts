// Sending the owner's changes from the Team page, one at a time. A press made while another change is under way isn't
// sent, and says so: it was made over something that is about to change. Tested in test/team-pick.test.ts.
import type { TeamAction } from "./team-contract.ts";
import type { TeamResult } from "./team-source.ts";

export interface Refused {
  /** The control that was pressed. */
  id: string;
  action: TeamAction;
  message: string;
  /** The change was made all the same, and the message is what was left out of it or came with it. */
  done?: true;
  /** No reliable receipt. The engine may have made this change. */
  unknown?: true;
}

export interface Sending {
  /** The control whose change is under way. */
  busy: string | null;
  /** What wasn't done since the last change was begun, and why. */
  refused: readonly Refused[];
}

/**
 * A sender that changes nothing by data that isn't current: the leader, the run or the task a control was drawn for
 * may be another by now. `wrote` is told when a change is sent (`began`) and again when it was answered or failed
 * (`answered`), so the page knows that one is on its way, and what it has to read before it is current again
 * (Currency in team-room.ts).
 */
export const whenCurrent =
  (send: (action: TeamAction) => Promise<TeamResult>, current: () => boolean, wrote: (phase: "began" | "answered") => void, refusal: string) =>
  async (action: TeamAction): Promise<TeamResult> => {
    if (!current()) return { ok: false, message: refusal };
    wrote("began");
    try {
      return await send(action);
    } finally {
      wrote("answered");
    }
  };

export const IDLE: Sending = { busy: null, refused: [] };
export const STILL_SENDING = "Another change was still being made, so this one wasn't sent. Look again, then press it again.";

export function oneAtATime(send: (action: TeamAction) => Promise<TeamResult>, show: (now: Sending) => void) {
  let now = IDLE;
  const set = (next: Sending) => {
    now = next;
    show(next);
  };
  const without = (id: string) => now.refused.filter((r) => r.id !== id);
  return {
    /** Resolves true when the engine made the change. */
    async press(id: string, action: TeamAction): Promise<boolean> {
      if (now.busy !== null) {
        set({ ...now, refused: [...without(id), { id, action, message: STILL_SENDING }] });
        return false;
      }
      set({ busy: id, refused: [] });
      const outcome = await send(action);
      const told = outcome.ok
        ? outcome.note && { message: outcome.note, done: true as const }
        : { message: outcome.message, ...(outcome.unknown && { unknown: outcome.unknown }) };
      set({ busy: null, refused: told ? [...without(id), { id, action, ...told }] : now.refused });
      return outcome.ok;
    },
    /** The owner has read why. */
    dismiss: (id: string) => set({ ...now, refused: without(id) }),
  };
}
