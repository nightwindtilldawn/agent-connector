// The workbench only for a signed-in page (docs/stage-7-design.md §7.11). The desktop app's windows are
// always signed in; a browser signs in once through a one-time link from the app's tray or `npm run open`.
import { useEffect, useState, type ReactNode } from "react";
import { onSignedOut, pairFromLink, signedIn } from "./api.ts";

type Gate = { state: "checking" } | { state: "in" } | { state: "out"; error?: string };

export function SignInGate({ children }: { children: ReactNode }) {
  const [gate, setGate] = useState<Gate>({ state: "checking" });
  useEffect(() => {
    let live = true;
    const off = onSignedOut(() => live && setGate({ state: "out" }));
    const check = async () => {
      const error = await pairFromLink().catch(() => "The engine couldn't be reached.");
      const ok = await signedIn().catch(() => true); // unreachable: the workbench says so itself
      if (live) setGate(ok ? { state: "in" } : { state: "out", error: error ?? undefined });
    };
    check();
    // A sign-in link opened in a tab already on this page may change only the address: no reload.
    const onHash = () => {
      if (/[?#&]pair=/.test(window.location.href)) check();
    };
    window.addEventListener("hashchange", onHash);
    window.addEventListener("popstate", onHash);
    return () => {
      live = false;
      off();
      window.removeEventListener("hashchange", onHash);
      window.removeEventListener("popstate", onHash);
    };
  }, []);
  if (gate.state === "checking") return null;
  if (gate.state === "in") return <>{children}</>;
  return <SignIn error={gate.error} />;
}

function SignIn({ error }: { error?: string }) {
  return (
    <main className="signin">
      <div className="signin-card">
        <h1>Sign in to Agent Connector</h1>
        {error ? <p className="signin-error">{error}</p> : null}
        <p>This browser isn't signed in to the workbench. To sign it in:</p>
        <ul>
          <li>
            in the Agent Connector app, open the tray icon's menu and choose <strong>Open in browser</strong>, or
          </li>
          <li>
            run <code>npm run open</code> in the Agent Connector folder.
          </li>
        </ul>
        <p>Either opens a one-time link; this browser then stays signed in for 30 days after it was last used.</p>
      </div>
    </main>
  );
}
