import { showsClient } from "./settings-clients.ts";
import { SettingsLinks, Jump, providers, providerTitle } from "./SettingsLinks.tsx";
import { useContext, useCallback, useEffect, useRef, useState } from "react";
import type { RegistryAccountView, RegistryView } from "../../src/api-types.ts";
import { ClientEvidence } from "./ClientEvidence.tsx";
import { AgentLogo } from "./AgentLogo.tsx";
import { sourceForIntegration } from "./usage-sources.ts";
import { api } from "./api.ts";
import { CHECK_LABELS, checkLine, FACT_LABELS, factLine, nextRecheck, UNCHECKED } from "./registry-view.ts";
import { PageRefresh, providerName } from "./settingsParts.tsx";
import { DisclosureRow, Footnote, Notice, SettingsGroup, StatusItem, StatusList } from "./ui/index.ts";

/** One agent: whether its account was read, and what the read said. Checks nobody has made are one line. */
function Health({ agent, name, account, now, open }: { agent: string; name: string; account?: RegistryAccountView; now: number; open?: boolean }) {
  const facts = account?.facts.map((fact) => ({ key: fact.field, label: FACT_LABELS[fact.field], ...factLine(fact, now) })) ?? [];
  const checks = account?.checks.map((check) => ({ key: check.dimension, label: CHECK_LABELS[check.dimension], ...checkLine(check, now) })) ?? [];
  const made = [...facts, ...checks.filter((line) => line.value !== UNCHECKED)];
  const unchecked = checks.filter((line) => line.value === UNCHECKED).map((line) => line.label);
  // The first thing to act on, in its own words: "Needs a new read", "Sources disagree, so this is not counted".
  const attention = account?.readError ? "Read failed" : made.find((line) => line.tone === "warning")?.value.split(/[.,]/)[0];
  return (
    <DisclosureRow
      className="provider-health"
      icon={<AgentLogo agent={sourceForIntegration(agent)} size={21} />}
      label={name}
      meta={attention ?? (account ? "Account reported" : "No reading")}
      tone={attention ? "warning" : undefined}
      open={open}
    >
      {!account && <p>No account reading from this agent.</p>}
      {account?.label && <p>Signed in as {account.label}</p>}
      {account?.readError && (
        <Notice tone="warning" title="Latest read failed" live={false}>
          {account.readError} What is shown is from an earlier read.
        </Notice>
      )}
      {made.length > 0 && (
        <StatusList wrap>
          {made.map((line) => (
            <StatusItem key={line.key} tone={line.tone} label={line.label} value={line.value} />
          ))}
        </StatusList>
      )}
      {unchecked.length > 0 && <p>Not checked: {unchecked.join(", ")}</p>}
    </DisclosureRow>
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
  const { provider } = useContext(SettingsLinks);
  const all = provider === "all";
  // Every agent Settings knows, and any other an account was read for.
  const shownAgents: string[] = all ? [...new Set([...providers.map(([id]) => id as string), ...(view?.accounts.map((a) => a.agent) ?? [])])] : [provider];
  const match = (i: { harness: string }) => all || showsClient(provider, i.harness);
  const clients = view?.clients && { installations: view.clients.installations.filter(match), checks: view.clients.checks.filter(match) };
  return (
    <div className="ui-page diagnostics-page" aria-busy={loading}>
      <PageRefresh
        label="Read account details again"
        busy={loading}
        refresh={() => reload("refresh")}
        progress="Reading account details…"
        done="Account details updated."
      />
      <div className="manage-stack">
        {error && (
          <Notice tone="danger" title="Account details not updated">
            {error}
          </Notice>
        )}
        <SettingsGroup
          id="diagnostic-providers"
          title="Integration health"
          about="Each result applies to the agent shown. Results grant no permissions and do not enable spending or model access."
        >
          {!view && !error && <p className="ui-empty">Reading account details…</p>}
          {view &&
            shownAgents.map((id) => (
              <Health
                key={id}
                agent={id}
                name={providers.find(([known]) => known === id)?.[1] ?? providerName(id)}
                account={view.accounts.find((a) => a.agent === id)}
                now={now}
                open={!all}
              />
            ))}
          {!all && <Jump to="agents" label="Integration settings" agent={provider} detail={providerTitle(provider)} />}
        </SettingsGroup>
        {clients && <ClientEvidence clients={clients} now={now} />}
        {view && (
          <Footnote>
            {view.snapshot
              ? `Reference data: version ${view.snapshot.id}, covering ${view.harnesses.length} agent${view.harnesses.length === 1 ? "" : "s"}. No outside catalogue is connected.`
              : "No reference data yet."}
          </Footnote>
        )}
      </div>
    </div>
  );
}
