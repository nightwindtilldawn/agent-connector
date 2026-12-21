import { useCallback, useEffect, useRef, useState } from "react";
import type { RegistryAccountView, RegistryView } from "../../src/api-types.ts";
import { ClientEvidence } from "./ClientEvidence.tsx";
import { AgentLogo } from "./AgentLogo.tsx";
import { api } from "./api.ts";
import { CHECK_LABELS, checkLine, FACT_LABELS, factLine, nextRecheck } from "./registry-view.ts";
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
        {account.checks.map((check) => {
          const line = checkLine(check, now);
          return <StatusItem key={check.dimension} tone={line.tone} label={CHECK_LABELS[check.dimension]} value={line.value} />;
        })}
      </StatusList>
    </Card>
  );
}

/**
 * Capabilities: what the Provider Capability Registry has recorded about each agent's signed-in account
 * (docs/provider-capability-registry.md §11). Read-only. The header's refresh asks the agents' own readers to read
 * again, as the toolbar's usage does; it reaches nothing they don't already reach.
 */
export function RegistrySettings({ changes }: { changes: EventTarget }) {
  const [view, setView] = useState<RegistryView>();
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [now, setNow] = useState(() => Date.now());
  const requested = useRef(0);
  const shown = useRef(0);
  const reload = useCallback(async (mode: "initial" | "refresh" | "background", signal?: AbortSignal) => {
    const strict = mode !== "background";
    if (strict) setLoading(true);
    let request = 0;
    try {
      if (mode === "refresh") await api.refreshQuotas();
      request = ++requested.current;
      const data = await api.registry(signal);
      if (signal?.aborted) return false;
      if (request > shown.current) {
        shown.current = request;
        setView(data);
        setNow(Date.now());
      }
      if (strict) setError("");
      return true;
    } catch (e) {
      if (signal?.aborted) return false;
      if (request && shown.current > request) return true;
      if (strict) setError((e as Error).message);
      return false;
    } finally {
      if (strict && !signal?.aborted) setLoading(false);
    }
  }, []);
  useEffect(() => {
    const controller = new AbortController();
    void reload("initial", controller.signal);
    const follow = () => {
      setNow(Date.now());
      void reload("background", controller.signal);
    };
    changes.addEventListener("change", follow);
    window.addEventListener("focus", follow);
    return () => {
      controller.abort();
      changes.removeEventListener("change", follow);
      window.removeEventListener("focus", follow);
    };
  }, [reload, changes]);
  useEffect(() => {
    if (!view) return;
    const deadline = nextRecheck(view, now);
    const timer = window.setTimeout(
      () => {
        const time = Date.now();
        setNow(time);
        if (time >= deadline) void reload("background");
      },
      Math.max(0, Math.min(60_000, deadline - Date.now())),
    );
    return () => window.clearTimeout(timer);
  }, [view, now, reload]);
  return (
    <div className="ui-page" aria-busy={loading}>
      <PageRefresh
        label="Read account details again"
        busy={loading}
        refresh={() => reload("refresh")}
        progress="Reading account details…"
        done="Account details updated."
      />
      <Footnote intro>Each check applies to the agent shown. These results grant no permissions and do not enable spending or model access.</Footnote>
      {error && (
        <Notice tone="danger" title="Account details not updated">
          {error}
        </Notice>
      )}
      {!view && !error && <Footnote>Reading account details…</Footnote>}
      {view?.clients && <ClientEvidence clients={view.clients} now={now} />}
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
