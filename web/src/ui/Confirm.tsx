// Confirmation, asked in place: the button, then where it stood what will happen with Cancel and the action.
// Cancel takes the focus, so a second Enter doesn't confirm by accident, and gets it back to the button when the
// question closes. Escape inside it cancels, like Cancel, and goes no further: the dialog around it stays open.
// Destructive actions use `danger`. Settings uses this rather than a second dialog over its own.
import { useEffect, useRef, useState, type ReactNode } from "react";
import { Button } from "./Button.tsx";

export function Confirm({
  label,
  question,
  confirmLabel,
  onConfirm,
  danger,
  disabled,
  size,
}: {
  /** The button that asks. */
  label: string;
  /** What confirming will do, in a sentence. */
  question: ReactNode;
  /** The confirming button; the label by default. */
  confirmLabel?: string;
  onConfirm: () => Promise<unknown> | unknown;
  danger?: boolean;
  disabled?: boolean;
  size?: "sm" | "md";
}) {
  const [asking, setAsking] = useState(false);
  const [working, setWorking] = useState(false);
  const cancel = useRef<HTMLButtonElement>(null);
  const opener = useRef<HTMLButtonElement>(null);
  const wasAsking = useRef(false);
  useEffect(() => {
    if (asking) cancel.current?.focus();
    else if (wasAsking.current) opener.current?.focus();
    wasAsking.current = asking;
  }, [asking]);
  if (!asking)
    return (
      <Button ref={opener} size={size} variant={danger ? "danger-quiet" : "secondary"} disabled={disabled} onClick={() => setAsking(true)}>
        {label}
      </Button>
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
        setAsking(false);
      }}
    >
      <span className="ui-confirm-text">{question}</span>
      <span className="ui-actions">
        <Button ref={cancel} size={size} disabled={working} onClick={() => setAsking(false)}>
          Cancel
        </Button>
        <Button
          size={size}
          variant={danger ? "danger" : "primary"}
          busy={working}
          onClick={async () => {
            setWorking(true);
            try {
              await onConfirm();
            } finally {
              setWorking(false);
              setAsking(false);
            }
          }}
        >
          {working ? "Working…" : (confirmLabel ?? label)}
        </Button>
      </span>
    </div>
  );
}
