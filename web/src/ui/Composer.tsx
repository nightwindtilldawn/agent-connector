// The message composer: one surface with the field, what goes beside it, and the send button. Enter sends,
// Shift+Enter adds a line. The field grows with its text up to a share of the window, then scrolls.
//
// Who a message goes to can change while the page is read again. The send button is an IconButton that follows its
// press (`subject`, web/src/ui/press-state.ts): it sends only when the recipient at the release is the one at the
// start of the press, as every other button that acts for the owner does. Enter sends only as a press of its own in
// the field: a key held down since before the focus came here sends nothing (enterSends). With a name of its own
// (`action`) the send button is a `Button`, which follows its press the same way.
import type { ReactNode, Ref } from "react";
import { Button, IconButton } from "./Button.tsx";
import { SendIcon } from "./icons.tsx";
import { enterSends } from "./press-state.ts";

export function Composer({
  label,
  value,
  onChange,
  onSend,
  subject,
  placeholder,
  disabled = false,
  busy = false,
  held = false,
  to,
  dense = false,
  tools,
  action,
  beside,
  hint = "Enter to send · Shift+Enter for a new line",
  status,
  ref,
}: {
  /** The field's accessible name: who the message goes to. */
  label: string;
  value: string;
  onChange: (value: string) => void;
  onSend: () => void;
  /** Who the message goes to, as the page says it now. A press on the send button that began for another sends nothing. */
  subject: string;
  placeholder?: string;
  /** Nothing can be written: there is nobody to write to. Say why in `status`. */
  disabled?: boolean;
  /** A message is on its way: the field keeps what is typed, and nothing more is sent until it is. */
  busy?: boolean;
  /** Nothing can be sent just now, and the field still takes text: who it would go to isn't known for sure. Say why in `status`. */
  held?: boolean;
  /** Who the message goes to, in a row over the field, with the way to choose another. Left out where that never changes. */
  to?: ReactNode;
  /**
   * The window is short: the surface is two rows and no more, so the page keeps room for what is read. Who it goes to
   * keeps its row over the field, as in a tall window, and shares it with the tools; the button that sends stands
   * beside the field, and the hint isn't drawn. The order to read and to Tab through is the same: the recipient and
   * its control, the tools, the field, the button.
   */
  dense?: boolean;
  /** Controls at the foot's start: a menu of prompts. */
  tools?: ReactNode;
  /** What sending is called, on the button itself: for a page where something else can be done with the text as well. */
  action?: string;
  /** The other thing that can be done with the text, before the send button. Enter never does it. */
  beside?: ReactNode;
  hint?: string;
  /** One line under the surface: how the last message stands, or why nothing can be written. */
  status?: ReactNode;
  ref?: Ref<HTMLTextAreaElement>;
}) {
  const ready = !disabled && !busy && !held && value.trim() !== "";
  const field = (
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
        if (ready && enterSends({ key: e.key, shiftKey: e.shiftKey, repeat: e.repeat, composing: e.nativeEvent.isComposing })) onSend();
      }}
    />
  );
  const acts = (
    <div className="ui-composer-acts">
      {beside}
      {action === undefined ? (
        <IconButton
          className="ui-composer-send"
          label="Send"
          icon={<SendIcon />}
          busy={busy}
          subject={subject}
          aria-disabled={!ready || undefined}
          onClick={() => ready && onSend()}
        />
      ) : (
        <Button variant="primary" icon={<SendIcon />} busy={busy} subject={subject} aria-disabled={!ready || undefined} onClick={() => ready && onSend()}>
          {action}
        </Button>
      )}
    </div>
  );
  return (
    <div className="ui-composer-wrap">
      <div className="ui-composer" data-disabled={disabled || undefined}>
        {to && dense ? (
          <>
            <div className="ui-composer-head">
              <div className="ui-composer-to">{to}</div>
              <div className="ui-composer-tools">{tools}</div>
            </div>
            <div className="ui-composer-line">
              {field}
              {acts}
            </div>
          </>
        ) : (
          <>
            {to && <div className="ui-composer-to">{to}</div>}
            {field}
            <div className="ui-composer-foot">
              <div className="ui-composer-tools">{tools}</div>
              <span className="ui-composer-hint">{hint}</span>
              {acts}
            </div>
          </>
        )}
      </div>
      <div className="ui-composer-status">{status}</div>
    </div>
  );
}
