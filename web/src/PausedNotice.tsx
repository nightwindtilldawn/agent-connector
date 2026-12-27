// Pause all, on every view while it is on: it holds agents' messages in every project, so the owner has to see it, and
// be able to lift it, wherever they are and whatever any project's Team setting (docs/team.md, "The Team page"). With
// it off, nothing is added. It takes the app's error line as its child, because both belong in the shell's one row
// under the top bar, and every view places itself below that row by number.
import { type ReactNode, useCallback, useEffect, useState } from "react";
import { act, pausedEverywhere } from "./team-source.ts";
import { Actions, Button, FieldMessage, Notice } from "./ui/index.ts";
import { watchQuery } from "./watchQuery.ts";

export function PausedNotice({ changes, children }: { changes: EventTarget; children?: ReactNode }) {
  const [paused, show] = useState(false);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState<string | null>(null);
  // Cancel any pre-write read. Read again after the write, including when its
  // receipt was lost and no change event followed. A failed read changes nothing.
  useEffect(() => {
    if (busy) return;
    return watchQuery(changes, pausedEverywhere, (now) => {
      show(now);
      // Why an earlier press did nothing isn't said of a later pause.
      if (!now) setFailed(null);
    });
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
    <PausedBar paused={paused} busy={busy} failed={failed} resume={resume}>
      {children}
    </PausedBar>
  );
}

type Bar = { paused: boolean; busy: boolean; failed: string | null; resume: () => void; children?: ReactNode };

export function PausedBar({ paused, busy, failed, resume, children }: Bar) {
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
      </Notice>
    </div>
  );
}
