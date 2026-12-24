// A choice the owner made in one of the Team page's selects and hasn't saved. The page reads its data again on every
// change, so what can be chosen, and what the choice was made over, can move under it. One rule for every select: what
// is saved is what is shown. A choice that can't be made any more is said to be gone, and nothing is saved until the
// owner chooses again, also if it comes back meanwhile. Pure functions, tested in test/team-pick.test.ts.

export interface Held {
  /** What it was chosen over: the name that stood, the run, the leader. */
  about: string;
  value: string;
  /** `gone`: it isn't among the choices now. `moved`: what it was chosen over is something else now. */
  dropped: "gone" | "moved" | null;
}

export interface Pick {
  /** What the select shows, and all that may be saved: "" while the choice is gone. */
  value: string;
  dropped: Held["dropped"];
}

/** The value a select shows in place of a choice that is gone. No session's key and no workstream's id is it. */
export const LOST = "lost:";

/**
 * The choice as it stands once the page has read its data again. `stands`: what is saved now. `options`: what can be
 * chosen now, or null where that isn't a list, or couldn't be read: a choice is only gone where that is known.
 */
export function heldNow(held: Held | null, about: string, stands: string, options: readonly string[] | null): Held | null {
  if (!held) return null;
  if (held.about !== about) return held.value === stands ? null : { about, value: held.value, dropped: "moved" };
  if (held.dropped || held.value === "" || held.value === stands || !options || options.includes(held.value)) return held;
  return { ...held, dropped: "gone" };
}

export const pickOf = (held: Held | null, stands: string): Pick => ({
  value: held?.dropped === "gone" ? "" : held && !held.dropped ? held.value : stands,
  dropped: held?.dropped ?? null,
});

export const GONE = "What was chosen here isn't offered any more. Choose again.";
export const MOVED = "This was changed meanwhile, so your choice was dropped. Nothing of it was saved.";
