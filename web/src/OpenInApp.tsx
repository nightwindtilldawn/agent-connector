// "Open in {app}": a quiet secondary action that brings a session up in its
// agent's own app. Which app, and how it opens, come from the engine
// (`session.openIn`, built from src/open-app.ts): nothing here names a
// provider, so a new app needs no change in this file. Renders nothing for a
// session no app can open.
import { useState } from "react";
import { api, type Session } from "./api.ts";

function ExternalIcon() {
  return (
    <svg
      width="12"
      height="12"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.6"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M9 3h4v4M13 3 7.5 8.5M12 9.5V12a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1h2.5" />
    </svg>
  );
}

export function OpenInApp({ session }: { session: Session }) {
  const [error, setError] = useState<string | null>(null);
  const app = session.openIn;
  if (!app) return null;
  return (
    <span className="external-action-wrap">
      {error && (
        <span className="external-action-error" role="alert">
          {error}
        </span>
      )}
      <button
        type="button"
        className="external-action"
        title={`Open this session in ${app}`}
        // A mouse click opens the app without taking focus (or the caret) from where
        // it was, usually the reply box, so it's still there on coming back.
        // Keyboard use is unchanged.
        onMouseDown={(e) => e.preventDefault()}
        onClick={async () => {
          setError(null);
          try {
            await api.openInApp(session.key);
          } catch (e) {
            setError((e as Error).message);
          }
        }}
      >
        <span className="external-action-label">Open in {app}</span>
        <ExternalIcon />
      </button>
    </span>
  );
}
