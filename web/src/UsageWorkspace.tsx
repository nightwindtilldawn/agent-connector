import { useContext, useCallback, useEffect, useRef, useState } from "react";
import type { NativeReleaseView } from "../../src/api-types.ts";
import { AGENTS, api } from "./api.ts";
import { AgentLogo } from "./AgentLogo.tsx";
import { Period, SourceReport, UsageCard, UsageContext } from "./AgentUsage.tsx";
import { LimitsPanel, type usePlanLimits } from "./Limits.tsx";
import { amount, aggregate, usageEdges } from "./agent-usage.ts";
import { usageSources, integrationForSource, isBuildRelease } from "./usage-sources.ts";
import { describeRule, dollars } from "./billing-draft.ts";
import { useUsage } from "./usageRead.ts";
import { costText } from "./UsageAccount.tsx";
import { SettingsLinks, Jump } from "./SettingsLinks.tsx";
import { UsageChart, type Metric } from "./UsageChart.tsx";
import { Button, CardHelp, Notice, Segmented, Spinner } from "./ui/index.ts";
import "./usage-workspace.css";

export type Limits = ReturnType<typeof usePlanLimits>;
type Props = {
  changes: EventTarget;
  limits: Limits;
  source?: string;
  open: (id?: string) => void;
  view: (typeof views)[number][0];
  select: (value: (typeof views)[number][0]) => void;
  onBilling: () => void;
};
const views = [
  ["activity", "Activity"],
  ["allowance", "Allowances"],
  ["budget", "Budgets"],
] as const;
const name = (id: string) => (Object.hasOwn(AGENTS, id) ? AGENTS[id].name : id);

function Budgets({ changes }: { changes: EventTarget }) {
  const { value, loading, request, failure, updatedAt } = useUsage(changes, api.billing);
  return (
    <>
      <div className="usage-heading">
        <h2>Budgeted spending{value && " · " + value.month}</h2>
        <Button size="sm" busy={loading} onClick={() => request?.()}>
          Refresh
        </Button>
      </div>
      {failure && <Notice tone="warning">Budget read failed.{updatedAt && " Last read " + new Date(updatedAt).toLocaleString()}</Notice>}
      {value && (
        <>
          <CardHelp>USD · UTC month. Reservations include earlier unsettled work. Provider Managed charges are outside Connector budgets.</CardHelp>
          {!value.providers.length && <CardHelp>No providers to report.</CardHelp>}
          {value.providers.map((p) => {
            const rule = p.override ?? value.rule;
            return (
              <section className="usage-budget" key={p.id}>
                <div>
                  <strong>{p.name}</strong>
                  <small>
                    {p.override ? "Override" : "Default"} · {describeRule(rule)}
                  </small>
                </div>
                <div>
                  <small>Charged</small>
                  <strong>${dollars(p.charged)}</strong>
                </div>
                <div>
                  <small>Reserved</small>
                  <strong>${dollars(p.reserved)}</strong>
                </div>
                <div>
                  <small>Pending</small>
                  <strong>{p.pending}</strong>
                </div>
                {p.blocked && <Notice tone="warning">Paid starts paused pending reliable usage or settlement.</Notice>}
              </section>
            );
          })}
        </>
      )}
    </>
  );
}

// Only an explicit visit to Build reads the desktop's existing, installation-
// specific cache. Never use the Bot's own remaining percentage as Build's.
async function buildReading(signal: AbortSignal) {
  const result = await api.launchers(signal);
  const releases = result.releaseLists ?? (result.releases ? [result.releases] : []);
  return releases.find(isBuildRelease)?.weeklyAllowance ?? null;
}
function Detail({ source, refresh }: { source: string; refresh: number }) {
  const [filter, setFilter] = useState("");
  const [allowance, setAllowance] = useState<{ value?: NativeReleaseView["weeklyAllowance"]; failure?: boolean; stamp: number }>();
  const read = source === "grok-acp";
  useEffect(() => {
    if (!read) return;
    const c = new AbortController();
    buildReading(c.signal).then(
      (value) => {
        if (!c.signal.aborted) setAllowance({ value: value ?? undefined, stamp: refresh });
      },
      () => {
        if (!c.signal.aborted) setAllowance({ failure: true, stamp: refresh });
      },
    );
    return () => c.abort();
  }, [read, refresh]);
  return (
    <>
      {read && allowance?.stamp !== refresh && <Spinner label="Reading shared allowance…" />}
      {read && allowance?.failure && <Notice tone="warning">Shared allowance unavailable.</Notice>}
      <SourceReport agent={source} weeklyAllowance={allowance?.stamp === refresh ? allowance.value : undefined} filter={filter} setFilter={setFilter} />
    </>
  );
}

function Activity({
  limits,
  changes,
  days,
  setDays,
  source,
  open,
}: {
  days: number;
  setDays: (days: number) => void;
  limits: Limits;
  changes: EventTarget;
  source?: string;
  open: (id: string) => void;
}) {
  const today = new Date().setHours(0, 0, 0, 0);
  const read = useCallback(
    async (signal: AbortSignal) => {
      const edges = usageEdges(days, new Date(today));
      return { edges, ...usageSources(Object.keys(AGENTS), await api.agentUsage(edges, signal)) };
    },
    [days, today],
  );
  const { value: current, updatedAt, request, loading, failure } = useUsage(changes, read);
  const usage = current?.usage;
  const total = usage && aggregate(usage.models);
  const [metric, pick] = useState<Metric>("tokens");
  const [refresh, tick] = useState(0);
  return (
    <UsageContext.Provider
      value={{
        days,
        setDays,
        edges: current?.edges ?? [],
        chargesBySource: current?.chargesBySource,
        usage,
        failed: !!failure,
        quotas: limits.updatedAt === null ? undefined : limits.quotas,
        quotaFailed: limits.unavailable,
        refreshing: loading,
        showReport: () => {},
      }}
    >
      <div className="usage-heading">
        <h2>
          {source ? (
            <>
              <AgentLogo agent={source} />
              {name(source)}
            </>
          ) : (
            "By provider"
          )}
        </h2>
        {!source && <Period />}
        <Button
          size="sm"
          busy={loading}
          onClick={() => {
            request?.();
            limits.reread();
            tick((v) => v + 1);
          }}
        >
          Refresh
        </Button>
      </div>
      {source ? (
        <Detail key={source} source={source} refresh={refresh} />
      ) : (
        <>
          {failure && <Notice tone="warning">Usage read failed.{current && updatedAt && " Last read " + new Date(updatedAt).toLocaleString()}</Notice>}
          {usage && (
            <>
              <div className="usage-totals">
                <div>
                  <small>Reported tokens</small>
                  <strong>{amount(total?.tokens)}</strong>
                </div>
                <div>
                  <small>Requests</small>
                  <strong>{amount(total?.requests)}</strong>
                </div>
                <div>
                  <small>Additional charges</small>
                  <strong>{costText(usage.charges)}</strong>
                </div>
              </div>
              {total && (
                <div className="usage-content">
                  <h3>{days === 1 ? "Hourly" : "Daily"} tokens</h3>
                  <UsageChart metric={metric} pick={pick} rows={usage.models} total={total} edges={current?.edges ?? []} hourly={days === 1} exact={false} />
                </div>
              )}
              <CardHelp>
                {!total && "No token activity recorded in this period. "}Only reported activity is included. Other costs may appear on your bill.
              </CardHelp>
            </>
          )}
          {(current?.ids ?? Object.keys(AGENTS)).map((id) => (
            <UsageCard
              key={id}
              sourceLabel={
                <>
                  <AgentLogo agent={id} />
                  {name(id)}
                </>
              }
              agent={id}
              filter=""
              onOpen={() => open(id)}
            />
          ))}
        </>
      )}
    </UsageContext.Provider>
  );
}

export function UsageWorkspace({ changes, limits, onBilling, view, select, source, open }: Props) {
  const { days, setDays } = useContext(SettingsLinks);
  const page = useRef<HTMLDivElement>(null);
  const from = useRef<{ id: string; top: number; entering: boolean } | null>(null);
  useEffect(() => {
    const root = page.current,
      panel = root?.closest<HTMLElement>(".settings-panel");
    if (!root || !panel) return;
    if (source) {
      if (from.current?.entering) {
        from.current.entering = false;
        panel.scrollTop = 0;
        panel.querySelector<HTMLElement>(".manage-back")?.focus({ preventScroll: true });
      }
      return;
    }
    if (!from.current) return;
    const { top, id } = from.current;
    const trigger = Array.from(root.querySelectorAll<HTMLButtonElement>(".agent-usage")).find((b) => b.dataset.usageSource === id);
    if (!trigger) return;
    from.current = null;
    panel.scrollTop = top;
    trigger.focus({ preventScroll: true });
    trigger.scrollIntoView({ block: "nearest" });
  }, [source]);
  return (
    <div className="usage-workspace" ref={page}>
      <div className="usage-shell">
        {!source && <Segmented peers label="Usage view" value={view} options={views} onChange={select} />}
        <div className="usage-page agent-report">
          {view === "budget" ? (
            <Budgets changes={changes} />
          ) : view === "allowance" ? (
            <LimitsPanel {...limits} refresh={false} onRead={limits.reread} />
          ) : (
            <Activity
              changes={changes}
              days={days}
              setDays={setDays}
              limits={limits}
              source={source}
              open={(id) => {
                from.current = { id, entering: true, top: page.current?.closest(".settings-panel")?.scrollTop ?? 0 };
                open(id);
              }}
            />
          )}
        </div>
        <div className="ui-stack">
          <Button data-return="usage-billing" onClick={onBilling}>
            Billing settings
          </Button>
          {source && integrationForSource(source) && <Jump to="agents" mark="integrations" label="Integration settings" />}
        </div>
      </div>
    </div>
  );
}
