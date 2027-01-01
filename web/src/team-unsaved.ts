// What the owner typed on the Team page and hasn't saved: an edit of a plan, the goal of the next run, what leaders
// read of a workstream. The page is taken away when the engine stops answering and when the owner looks at another
// view, so its text is kept here instead, for as long as this window is open. Each is held under what it was typed
// for, and whoever shows it again checks that it still is (a plan edit names its run, plan and revision).
import type { GoalFrom } from "./team-activity.ts";

const kept = new Map<string, unknown>();

export const unsaved = {
  get: (about: string): unknown => kept.get(about),
  /** Undefined forgets it. */
  set(about: string, value: unknown): void {
    if (value === undefined) kept.delete(about);
    else kept.set(about, value);
  },
  /** Forgets what was sent and saved, and nothing the owner wrote after it. */
  saved(about: string, sent: unknown): void {
    if (kept.get(about) === sent) kept.delete(about);
  },
};

export const messageKey = (project: string, stream: string | null) => `message:${JSON.stringify([project, stream])}`;
/** Under what a draft's recipient is kept: who it was begun for, or who the owner chose for its view (web/src/team-address.ts). */
export const recipientKey = (draft: string) => `to:${draft}`;

/**
 * A project goal can be reopened from another thread. Clear only its original, unchanged draft. Who that draft was
 * begun for goes with it: nothing is left that would hold the empty field to a recipient as it was before the run.
 * A session the owner chose for the view stays the view's.
 */
export function usedDraft(project: string, started: string, from: GoalFrom | undefined) {
  if (from?.kind !== "draft" || from.text !== started) return;
  const key = messageKey(project, from.draftStream ?? null);
  const current = unsaved.get(key);
  if (typeof current !== "string" || current.trim() !== started) return;
  unsaved.saved(key, current);
  if ((unsaved.get(recipientKey(key)) as { chosen?: unknown } | undefined)?.chosen !== true) unsaved.set(recipientKey(key), undefined);
}
