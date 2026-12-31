import { useEffect, useRef, useState } from "react";
import type { LauncherView } from "../../src/api-types.ts";
import { modelCost, modelName } from "../../src/grok-model-info.ts";
import { api, type Session } from "./api.ts";
import { Actions, Button, Dialog, Notice } from "./ui/index.ts";

export function ConnectGrok({ session, onConnected }: { session: Session; onConnected: (key: string) => void }) {
  const [open, setOpen] = useState(false);
  const [offer, setOffer] = useState<LauncherView>();
  const [error, setError] = useState("");
  const [starting, setStarting] = useState(false);
  const mounted = useRef(false);
  const cancel = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  useEffect(() => {
    if (!open) return;
    const stop = new AbortController();
    api
      .launchers(stop.signal, session.key)
      .then(({ launchers }) => {
        if (stop.signal.aborted) return;
        const l = launchers.find((l) => l.integration === "grok-acp" && l.externalToken && l.profile?.revision);
        if (l) setOffer(l);
        else
          setError(
            "Close the original chat and wait two minutes after its last change. Connecting requires a saved text transcript and a trusted Personal or Collaboration profile reviewed for saved chats in this workspace. Check Grok Build in Integrations.",
          );
      })
      .catch(() => {
        if (!stop.signal.aborted) setError("Could not check this chat. Close and try again.");
      });
    return () => stop.abort();
  }, [open, session.key]);
  const native = offer?.native;
  async function connect() {
    if (starting || !native || !offer?.profile?.revision || !offer.externalToken) return;
    setStarting(true);
    try {
      const { key } = await api.connectLaunched(offer.id, native.workspace, offer.profile.revision, session.key, offer.externalToken);
      if (mounted.current) {
        setOpen(false);
        onConnected(key);
      }
    } catch (e) {
      setOffer(undefined);
      setError(e instanceof Error ? e.message : "Connection failed. Check Integrations before trying again.");
    } finally {
      setStarting(false);
    }
  }
  function close() {
    if (!starting) {
      setOpen(false);
      setOffer(undefined);
      setError("");
    }
  }
  return (
    <>
      <Button size="sm" onClick={() => setOpen(true)}>
        Connect…
      </Button>
      <Dialog
        open={open}
        title="Connect saved Grok chat"
        initialFocus={cancel}
        onClose={close}
        footer={
          <Actions peers>
            <Button ref={cancel} disabled={starting} onClick={close}>
              {error ? "Close" : "Cancel"}
            </Button>
            {native && (
              <Button variant="primary" subject={offer?.externalToken} busy={starting} onClick={connect}>
                Connect
              </Button>
            )}
          </Actions>
        }
      >
        {error ? (
          <Notice tone="warning" live>
            {error}
          </Notice>
        ) : native ? (
          <>
            <p>
              Close the original chat first. Continue <bdi>{session.title}</bdi> <bdi>({session.sessionId})</bdi> with {modelName(native.model)} as{" "}
              <bdi>
                {native.account} · {native.tenant}
              </bdi>{" "}
              in <bdi>{native.workspace}</bdi>?
            </p>
            <p>
              {native.mode === "collaboration" ? "Approved agents can see conversation context and start billable turns." : "Only you can send messages."} No
              prompt is sent when connecting.
            </p>
            <Notice tone="warning">
              {modelCost(native.model)} Provider Managed. Startup, messages, background work and retries can incur charges that Connector cannot cap.
            </Notice>
          </>
        ) : (
          <Notice live>Checking the saved chat and permissions…</Notice>
        )}
      </Dialog>
    </>
  );
}
