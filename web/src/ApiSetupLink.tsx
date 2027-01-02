import { apiLabel, SpendingContext, figures } from "./spending.ts";
export { apiLabel } from "./spending.ts";
import { Fragment, useState, useContext } from "react";
import { setupProviders as apiProviders, type SetupProvider } from "../../src/api-routes/provider-catalog.ts";
import { Button, NavRow, FieldMessage, SettingsGroup, SettingRow } from "./ui/index.ts";
import { AgentLogo } from "./AgentLogo.tsx";

export function ApiSetupLink({ agent, onNavigate }: { agent?: string; onNavigate?: () => void }) {
  const open = typeof window !== "undefined" && window.agentConnector?.openApiSetup;
  const spend = useContext(SpendingContext);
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
      spend.refresh();
    }
  }
  const rows = providers.map((p) => {
    const info = figures(spend.rows?.find((r) => r.id === p.id));
    const available = typeof window !== "undefined" && !!window.agentConnector?.apiSpending;
    const destination = "spend-" + (agent ? "agent" : "billing") + "-" + p.id;
    function dashboard() {
      onNavigate?.();
      spend.open(p.id);
    }
    return (
      <Fragment key={p.id}>
        <SettingRow
          id={"api-" + p.id + (agent ? "-agent" : "")}
          label={
            <span className="billing-name">
              <AgentLogo agent={p.agent} size={16} />
              {apiLabel(p)}
            </span>
          }
          help={
            available
              ? spend.loading
                ? "Reading setup…"
                : info.account
              : open
                ? "Separate key and budget · Saving sends no requests"
                : "Requires desktop API setup"
          }
        >
          {open ? (
            <Button
              size="sm"
              variant="quiet"
              aria-label={available ? "Manage " + apiLabel(p) : undefined}
              data-return={available ? destination + "-manage" : undefined}
              disabled={busy}
              onClick={available ? dashboard : () => edit(p.id)}
            >
              {available ? "Manage" : "Key & budget"}
            </Button>
          ) : (
            <span>Unavailable</span>
          )}
        </SettingRow>
        {available && <NavRow id={destination} label="API spending" summary={spend.loading ? "Reading…" : info.summary} onOpen={dashboard} />}
      </Fragment>
    );
  });
  const content = (
    <>
      {rows}
      {error && <FieldMessage tone="danger">Couldn’t open the private key window. Check the desktop installation.</FieldMessage>}
    </>
  );
  return agent ? (
    content
  ) : (
    <SettingsGroup id="private-api-setup" title="API budgets" help="Choose a provider to manage API spending. Subscription sessions are separate.">
      {content}
    </SettingsGroup>
  );
}
