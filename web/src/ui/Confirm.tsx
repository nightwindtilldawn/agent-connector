// Confirmation, asked in place: the button, then where it stood what will happen with Cancel and the action.
// Cancel takes the focus, so a second Enter doesn't confirm by accident, and gets it back to the button when the
// question closes. Escape inside it cancels, like Cancel, and goes no further: the dialog around it stays open.
// Destructive actions use `danger`. Settings uses this rather than a second dialog over its own.
//
// `subject` names what the question is about, where that can change behind it (a plan's revision, a run). A question
// opened about one never confirms another: when the subject changes, it closes and says so.
import { useEffect, useReducer, useRef, type ReactNode, type Ref } from "react";
import { Button } from "./Button.tsx";
import { confirmStep, RESTING } from "./confirm-state.ts";
import { FieldMessage } from "./fields.tsx";

export function Confirm({
  trigger,
  label,
  question,
  confirmLabel,
  onConfirm,
  danger,
  disabled,
  size,
  subject,
}: {
  /** A setting can ask in place of its entire row. Attach the ref to the control to restore focus. */
  trigger?: (ask: () => void, ref: Ref<HTMLButtonElement>) => ReactNode;
  /** The button that asks. */
  label: string;
  /** What confirming will do, in a sentence. */
  question: ReactNode;
  /** The confirming button; the label by default. */
  confirmLabel?: string;
  onConfirm: () => Promise<unknown> | unknown;
  danger?: boolean;
  /** It can't be done just now. An open question stays, and can only be cancelled until it can. */
  disabled?: boolean;
  size?: "sm" | "md";
  /** What the action is done to, when the page can come to show another: its id, with its revision where it has one. */
  subject?: string;
}) {
  const [state, step] = useReducer(confirmStep, RESTING);
  const about = confirmStep(state, { type: "about", subject });
  // Told while rendering, so no frame shows the old question over the new thing.
  if (about !== state) step({ type: "about", subject });
  const { asking, working, moved } = about;
  const cancel = useRef<HTMLButtonElement>(null);
  const opener = useRef<HTMLButtonElement>(null);
  const wasAsking = useRef(false);
  // Its own buttons are pressed over the same thing: a key held down since the first doesn't press the next.
  const over = subject === undefined ? {} : { subject };
  useEffect(() => {
    if (asking) cancel.current?.focus();
    else if (wasAsking.current) opener.current?.focus();
    wasAsking.current = asking;
  }, [asking]);
  const ask = () => step({ type: "ask", subject });
  if (!asking)
    return (
      <>
        {trigger ? (
          trigger(ask, opener)
        ) : (
          <Button {...over} ref={opener} size={size} variant={danger ? "danger-quiet" : "secondary"} disabled={disabled} onClick={ask}>
            {label}
          </Button>
        )}
        {moved && (
          <FieldMessage tone="info" urgent>
            What you were asked about changed meanwhile, so the question was closed. Nothing was done.
          </FieldMessage>
        )}
      </>
    );
  return (
    // biome-ignore lint/a11y/useSemanticElements: a fieldset's border and legend would fight the row's layout
    <div
      className={`ui-confirm${danger ? " ui-confirm--danger" : ""}`}
      role="group"
      aria-label={label}
      onKeyDown={(e) => {
        if (e.key !== "Escape" || working) return;
        e.preventDefault();
        e.stopPropagation();
        step({ type: "cancel" });
      }}
    >
      <span className="ui-confirm-text">{question}</span>
      <span className="ui-actions">
        <Button {...over} ref={cancel} size={size} disabled={working} onClick={() => step({ type: "cancel" })}>
          Cancel
        </Button>
        <Button
          {...over}
          size={size}
          variant={danger ? "danger" : "primary"}
          busy={working}
          disabled={disabled && !working}
          onClick={async () => {
            step({ type: "confirm" });
            try {
              await onConfirm();
            } finally {
              step({ type: "done" });
            }
          }}
        >
          {working ? "Working…" : (confirmLabel ?? label)}
        </Button>
      </span>
    </div>
  );
}
