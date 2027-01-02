// Pause all, on every view while it is on: it holds agents' messages in every project, so the owner has to see it, and
// be able to lift it, wherever they are and whatever any project's Team setting (docs/team.md, "The Team page"). With
// it off, nothing is added. It takes the app's error line as its child, because both belong in the shell's one row
// under the top bar, and every view places itself below that row by number.
import { type ReactNode, useCallback, useEffect, useState } from "react";
import { act, pausedEverywhere } from "./team-source.ts";
import { Actions, Button, FieldMessage, Notice } from "./ui/index.ts";
import { watchKept } from "./watchQuery.ts";

export function PausedNotice({ changes, children }: { changes: EventTarget; children?: ReactNode }) {
  const [paused, show] = useState(false);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState<string | null>(null);
  const [unread, setUnread] = useState(false);
  // Cancel any pre-write read. Read again after the write, including when its
  // receipt was lost and no change event followed. A failed read keeps what was
  // last read and says so: it isn't "not paused". It is read again by itself.
  useEffect(() => {
    if (busy) return;
    return watchKept(
      changes,
      pausedEverywhere,
      (now) => {
        setUnread(false);
        show(now);
        // Why an earlier press did nothing isn't said of a later pause.
        if (!now) setFailed(null);
      },
      () => setUnread(true),
    );
  }, [busy, changes]);
  const resume = useCallback(async () => {
    setBusy(true);
    setFailed(null);
    // The pause is the app's own, never a sample's: it is lifted for real on every page.
    const outcome = await act({ to: "runs", change: { action: "resume-all" } }, "");
    setBusy(false);
    if (outcome.ok) show(false);
    else setFailed(outcome.message);
  }, []);
  return (
    <PausedBar paused={paused} unread={unread} busy={busy} failed={failed} resume={resume}>
      {children}
    </PausedBar>
  );
}

type Bar = {
  paused: boolean;
  /** Whether everything is paused couldn't be read: `paused` is from the last read that was answered. */
  unread?: boolean;
  busy: boolean;
  failed: string | null;
  resume: () => void;
  /** The app's own error line. It says already that the engine can't be reached, so nothing is said twice. */
  children?: ReactNode;
};

export function PausedBar({ paused, unread, busy, failed, resume, children }: Bar) {
  if (!paused && unread && !children)
    return (
      <div className="app-paused">
        <Notice tone="warning" title="Whether everything is paused couldn't be read">
          If it is, no agent's message is delivered. It is read again by itself.
        </Notice>
      </div>
    );
  if (!paused) return children;
  return (
    <div className="app-paused">
      {children}
      <Notice
        tone="warning"
        title="Everything is paused"
        actions={
          <Actions>
            <Button size="sm" variant="primary" busy={busy} subject="resume-all" onClick={resume}>
              Resume all
            </Button>
            {failed && (
              <FieldMessage tone="danger" urgent>
                {failed}
              </FieldMessage>
            )}
          </Actions>
        }
      >
        No agent's message is delivered in any project until you resume. Your own messages still go through, and turns already running finish.
        {unread && !children && " This was read before Agent Connector stopped answering, and is read again by itself."}
      </Notice>
    </div>
  );
}
