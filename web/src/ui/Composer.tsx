// The message composer: one surface with the field, what goes beside it, and the send button. Enter sends,
// Shift+Enter adds a line. The field grows with its text up to a share of the window, then scrolls.
import type { ReactNode, Ref } from "react";
import { SendIcon } from "./icons.tsx";
import { useTooltip } from "./Tooltip.tsx";

export function Composer({
  label,
  value,
  onChange,
  onSend,
  placeholder,
  disabled = false,
  busy = false,
  tools,
  hint = "Enter to send · Shift+Enter for a new line",
  status,
  ref,
}: {
  /** The field's accessible name: who the message goes to. */
  label: string;
  value: string;
  onChange: (value: string) => void;
  onSend: () => void;
  placeholder?: string;
  /** Nothing can be written: there is nobody to write to. Say why in `status`. */
  disabled?: boolean;
  /** A message is on its way: the field keeps what is typed, and nothing more is sent until it is. */
  busy?: boolean;
  /** Controls at the foot's start: a menu of prompts, the recipient. */
  tools?: ReactNode;
  hint?: string;
  /** One line under the surface: how the last message stands, or why nothing can be written. */
  status?: ReactNode;
  ref?: Ref<HTMLTextAreaElement>;
}) {
  const ready = !disabled && !busy && value.trim() !== "";
  const { triggerProps, tooltip } = useTooltip("Send");
  return (
    <div className="ui-composer-wrap">
      <div className="ui-composer" data-disabled={disabled || undefined}>
        <textarea
          ref={ref}
          rows={1}
          aria-label={label}
          placeholder={placeholder}
          value={value}
          disabled={disabled}
          onChange={(e) => onChange(e.target.value)}
          onKeyDown={(e) => {
            // Enter while a word is being composed belongs to the input method.
            if (e.key !== "Enter" || e.shiftKey || e.nativeEvent.isComposing) return;
            e.preventDefault();
            if (ready) onSend();
          }}
        />
        <div className="ui-composer-foot">
          <div className="ui-composer-tools">{tools}</div>
          <span className="ui-composer-hint">{hint}</span>
          <button
            type="button"
            className="ui-composer-send"
            aria-label="Send"
            aria-busy={busy || undefined}
            aria-disabled={!ready || undefined}
            onClick={() => ready && onSend()}
            {...triggerProps}
          >
            {busy ? <span className="ui-spinner" aria-hidden="true" /> : <SendIcon />}
          </button>
          {tooltip}
        </div>
      </div>
      <div className="ui-composer-status">{status}</div>
    </div>
  );
}
