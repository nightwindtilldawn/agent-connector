import { useImperativeHandle, useState, type Ref, type RefObject } from "react";
import { createPortal } from "react-dom";
import type { LeaveGuard } from "./Settings.tsx";
import { Actions, Button, Dialog } from "./ui/index.ts";

/** Asks before unsent Knowledge text is dropped. It shows in the page's own host, which stays visible while an editor is hidden. */
export function LeaveDialog({
  host,
  busy = false,
  record = false,
  task,
  onStay,
  onLeave,
}: {
  host: HTMLDivElement;
  busy?: boolean;
  /** An excerpt or correction is unfinished. */
  record?: boolean;
  /** Claude task text is unsent. */
  task: boolean;
  onStay: () => void;
  onLeave: () => void;
}) {
  return createPortal(
    <Dialog
      open
      title="Discard unsaved changes?"
      onClose={onStay}
      footer={
        <Actions>
          <Button onClick={onStay}>Keep editing</Button>
          <Button variant="danger" onClick={onLeave}>
            Discard changes
          </Button>
        </Actions>
      }
    >
      {busy ? "Leaving won’t cancel the request in progress." : record && "Unsaved edits to the excerpt or correction reason will be lost."}
      {task && " Leaving will clear the Claude task text from this form."}
    </Dialog>,
    host,
  );
}

/** Stands in for the record editor's guard while the project folder is unavailable. The hidden task editor still holds its text. */
export function TaskLeaveGuard({
  guard,
  taskDraft,
  dialogHost,
}: {
  guard: Ref<LeaveGuard>;
  taskDraft: RefObject<boolean | null>;
  dialogHost: HTMLDivElement | null;
}) {
  const [leave, ask] = useState<{ proceed: () => void }>();
  useImperativeHandle(guard, () => (proceed) => (taskDraft.current ? ask({ proceed }) : proceed()));
  if (!dialogHost || !leave) return null;
  return (
    <LeaveDialog
      host={dialogHost}
      task
      onStay={() => ask(undefined)}
      onLeave={() => {
        ask(undefined);
        leave.proceed();
      }}
    />
  );
}
