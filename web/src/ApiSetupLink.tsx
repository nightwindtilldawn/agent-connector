import { useState } from "react";
import { setupProviders as apiProviders, type SetupProvider } from "../../src/api-routes/provider-catalog.ts";
import { Button, FieldMessage, SettingsGroup, SettingRow } from "./ui/index.ts";
import { AgentLogo } from "./AgentLogo.tsx";

export const apiLabel = (provider: (typeof apiProviders)[number]) => (provider.id === "xai-api" ? "xAI" : provider.name) + " API";

export function ApiSetupLink({ agent }: { agent?: string }) {
  const open = typeof window !== "undefined" && window.agentConnector?.openApiSetup;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);
  const providers = apiProviders.filter((p) => agent === undefined || p.agent === agent);
  if (!providers.length) return null;
  async function edit(id: SetupProvider) {
    if (!open || busy) return;
    setBusy(true);
    setError(false);
    try {
      setError(!(await open(id)));
    } catch {
      setError(true);
    } finally {
      setBusy(false);
    }
  }
  const rows = providers.map((p) => (
    <SettingRow
      key={p.id}
      id={"api-" + p.id + (agent ? "-agent" : "")}
      label={
        <span className="billing-name">
          <AgentLogo agent={p.agent} size={16} />
          {apiLabel(p)}
        </span>
      }
      help={open ? "Separate key and budget · Saving sends no requests" : "Requires desktop API setup"}
    >
      {open ? (
        <Button size="sm" disabled={busy} onClick={() => edit(p.id)}>
          Key &amp; budget
        </Button>
      ) : (
        <span>Unavailable</span>
      )}
    </SettingRow>
  ));
  const content = (
    <>
      {rows}
      {error && <FieldMessage tone="danger">Couldn’t open the private key window. Check the desktop installation.</FieldMessage>}
    </>
  );
  return agent ? (
    content
  ) : (
    <SettingsGroup
      id="private-api-setup"
      title="API budgets"
      help="Keys and budgets use the private desktop setup window. They do not change subscription sessions."
    >
      {content}
    </SettingsGroup>
  );
}
