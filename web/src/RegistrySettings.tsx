import { useCallback, useEffect, useState } from "react";
import type { RegistryAccountView, RegistryView } from "../../src/api-types.ts";
import { AgentLogo } from "./AgentLogo.tsx";
import { api } from "./api.ts";
import { FACT_LABELS, factLine } from "./registry-view.ts";
import { PageRefresh, providerName } from "./settingsParts.tsx";
import { Card, CardHelp, EmptyState, Footnote, Notice, StatusItem, StatusList } from "./ui/index.ts";

function Account({ account, now }: { account: RegistryAccountView; now: number }) {
  return (
    <Card title={providerName(account.agent)} mark={<AgentLogo agent={account.agent} size={18} />}>
      {account.label && <CardHelp>Signed in as {account.label}</CardHelp>}
      {account.readError && (
        <Notice tone="warning" title="Latest read failed" live={false}>
          {account.readError} What is shown is from an earlier read.
        </Notice>
      )}
      <StatusList>
        {account.facts.map((fact) => {
          const line = factLine(fact, now);
          return <StatusItem key={fact.field} tone={line.tone} label={FACT_LABELS[fact.field]} value={line.value} />;
        })}
        <StatusItem tone="off" label="Models this account can use" value="Not checked. No source for this is connected." />
      </StatusList>
    </Card>
  );
}

/**
 * Capabilities: what the Provider Capability Registry has recorded about each agent's signed-in account
 * (docs/provider-capability-registry.md §11). Read-only. The header's refresh asks the agents' own readers to read
 * again, as the toolbar's usage does; it reaches nothing they don't already reach.
 */
export function RegistrySettings() {
  const [view, setView] = useState<RegistryView>();
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [now, setNow] = useState(() => Date.now());
  const reload = useCallback(async (reread: boolean, signal?: AbortSignal) => {
    setLoading(true);
    try {
      if (reread) await api.refreshQuotas();
      const data = await api.registry(signal);
      if (signal?.aborted) return false;
      setView(data);
      setNow(Date.now());
      setError("");
      return true;
    } catch (e) {
      if (!signal?.aborted) setError((e as Error).message);
      return false;
    } finally {
      if (!signal?.aborted) setLoading(false);
    }
  }, []);
  useEffect(() => {
    const controller = new AbortController();
    void reload(false, controller.signal);
    return () => controller.abort();
  }, [reload]);
  return (
    <div className="ui-page" aria-busy={loading}>
      <PageRefresh
        label="Read account details again"
        busy={loading}
        refresh={() => reload(true)}
        progress="Reading account details…"
        done="Account details updated."
      />
      <Footnote intro>
        What Agent Connector has recorded about each agent's account, and how recently. This is information only: nothing here turns on a model, spending or a
        permission.
      </Footnote>
      {error && (
        <Notice tone="danger" title="Account details not updated">
          {error}
        </Notice>
      )}
      {!view && !error && <Footnote>Reading account details…</Footnote>}
      {view && !view.accounts.length && <EmptyState>No agent has reported its account yet.</EmptyState>}
      {view?.accounts.map((account) => (
        <Account key={account.agent} account={account} now={now} />
      ))}
      {view && (
        <Footnote>
          {view.snapshot
            ? `Reference data: version ${view.snapshot.id}, covering ${view.harnesses.length} agent${view.harnesses.length === 1 ? "" : "s"}. No outside catalogue is connected.`
            : "No reference data yet."}
        </Footnote>
      )}
    </div>
  );
}
