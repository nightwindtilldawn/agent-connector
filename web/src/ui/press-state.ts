// Whether a press on a button (Button.tsx, `subject`) does anything. What a button does can change while it is held: its
// page is read again, and "Pause all" becomes "Resume all" under the owner's finger. So a press acts only when the button
// means the same at the release as it did at the start, whichever way it is pressed. Pure, tested in test/ui-press.test.ts.

export interface Press {
  by: "pointer" | "key";
  /** What the button meant when the press began. */
  subject: string;
  /** It acted already, or began on another control: a key that is held down keeps pressing, and must not press this. */
  spent: boolean;
}

export type PressEvent =
  /** A mouse button, a finger or a pen goes down on it. */
  | { type: "pointer" }
  /** Space or Enter goes down on it. `repeat`: it was down already. */
  | { type: "key"; repeat: boolean }
  /** Enter goes up again. Space presses only then, so its release is the click itself. */
  | { type: "enter-up" }
  | { type: "blur" }
  /** The browser's click. `detail` counts a pointer's clicks: 0 for a key, and for a program such as a screen reader. */
  | { type: "click"; detail: number };

/**
 * Whether a key going down in a composer's field sends what is written. Enter does, alone. Not with Shift, which adds
 * a line; not while an input method composes a word, whose Enter is its own; and not a key that was down already
 * (`repeat`): it went down somewhere else, on the button that put the text there or moved the focus here, and was
 * never a press on this field.
 */
export const enterSends = (key: { key: string; shiftKey: boolean; repeat: boolean; composing: boolean }): boolean =>
  key.key === "Enter" && !key.shiftKey && !key.composing && !key.repeat;

/** The press after `event` on a button that now means `subject`, and whether the button does its work. */
export function pressStep(press: Press | null, event: PressEvent, subject: string): { press: Press | null; acts: boolean } {
  switch (event.type) {
    case "pointer":
      return { press: { by: "pointer", subject, spent: false }, acts: false };
    case "key":
      if (!event.repeat) return { press: { by: "key", subject, spent: false }, acts: false };
      // Held down since before it was here, where nothing of this press is known.
      return { press: press?.by === "key" ? press : { by: "key", subject, spent: true }, acts: false };
    case "enter-up":
      return { press: press?.by === "key" ? null : press, acts: false };
    case "blur":
      return { press: null, acts: false };
    case "click": {
      if (event.detail > 0) return { press: null, acts: press?.by === "pointer" && press.subject === subject };
      // Neither a pointer nor a key: a press that begins and ends at once.
      if (press?.by !== "key") return { press, acts: true };
      return { press: { ...press, spent: true }, acts: !press.spent && press.subject === subject };
    }
  }
}
