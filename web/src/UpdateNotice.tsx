// "A new version is ready · Reload": shown once the engine serves a newer build
// than this page runs (update.ts). Reloading keeps the open conversation (it's
// in the address) and session reply drafts (ReplyBox's keepDraftsForReload).
// "Later" hides it until the page is next opened; nothing reloads on its own.
import { useState } from "react";
import { keepDraftsForReload } from "./ReplyBox.tsx";
import { useNewVersion } from "./update.ts";

export function UpdateNotice() {
  const ready = useNewVersion();
  const [later, setLater] = useState(false);
  const [problem, setProblem] = useState(false);
  if (!ready || later) return null;
  return (
    <div className="update-toast" role="status" aria-live="polite">
      <span className="undo-text">
        <strong>A new version of Agent Connector is ready</strong>
        <span>
          {problem ? "Reply drafts couldn't be saved. Copy them before reloading." : "Reload keeps session reply drafts."} Copy Team drafts and other unsaved
          edits first.
        </span>
      </span>
      <button
        type="button"
        className="undo-button"
        onClick={() => {
          if (keepDraftsForReload()) location.reload();
          else setProblem(true);
        }}
      >
        Reload
      </button>
      <button type="button" className="undo-close" aria-label="Later" title="Later" onClick={() => setLater(true)}>
        ×
      </button>
    </div>
  );
}
