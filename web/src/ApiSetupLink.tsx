import { useState } from "react";
import { apiProviders, type ApiProvider } from "../../src/api-routes/provider-catalog.ts";
import { Button, FieldMessage, SettingsGroup, SettingRow } from "./ui/index.ts";
import { AgentLogo } from "./AgentLogo.tsx";

export function ApiSetupLink({ agent }: { agent?: string }) {
  const open = typeof window !== "undefined" && window.agentConnector?.openApiSetup;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);
  if (!open) return null;
  const providers = apiProviders.filter((p) => agent === undefined || p.agent === agent);
  if (!providers.length) return null;
  async function edit(id: ApiProvider) {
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
          <AgentLogo agent={p.agent} size={16} label={p.name} />
          {p.name} API
        </span>
      }
      help={agent ? "Separate key and budget · Spending off" : undefined}
    >
      <Button size="sm" disabled={busy} onClick={() => edit(p.id)}>
        Key &amp; budget
      </Button>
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
    <SettingsGroup id="private-api-setup" title="API keys and spending" help="Store a key and set limits for each provider. Live API spending is off.">
      {content}
    </SettingsGroup>
  );
}
