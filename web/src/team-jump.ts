// Taking the owner to what a control shows: a plan, a task or the leader (docs/team.md, "The Team page"). Several cards
// can lie between the button and what it shows, and more in a narrow window. So the keyboard and a screen reader go
// there too, and don't stay on the button. Tested in test/team-jump.test.ts.

/** Moves the focus to `target` and puts it at the top of what is shown, at once: nothing moves on the way, for anyone. */
export function arriveAt(target: HTMLElement | null | undefined) {
  if (!target) return;
  // A task shown before may have been folded again since.
  const task = target.closest("details");
  if (task && target.tagName === "SUMMARY") task.open = true;
  // A heading takes the focus only once it is given a place, and none in the Tab order.
  if (target.tabIndex < 0) target.tabIndex = -1;
  target.focus({ preventScroll: true });
  target.scrollIntoView({ block: "start", behavior: "instant" });
}

/** The key that jumped to a task may still be down. A held key must not fold the task it has just opened. */
export function onceOnSummary(event: { repeat: boolean; key: string; target: unknown; preventDefault: () => void }) {
  const on = event.target as { tagName?: string } | null;
  if (event.repeat && (event.key === "Enter" || event.key === " ") && on?.tagName === "SUMMARY") event.preventDefault();
}
