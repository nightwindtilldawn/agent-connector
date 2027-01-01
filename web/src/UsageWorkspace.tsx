import { useContext, useCallback, useEffect, useRef, useState } from "react";
import { AGENTS, api, defaultAgents } from "./api.ts";
import { AgentLogo } from "./AgentLogo.tsx";
import { Period, SourceReport, UsageCard, UsageContext } from "./AgentUsage.tsx";
import { LimitsPanel, type usePlanLimits } from "./Limits.tsx";
import { aggregate, cursorCoverage, usageEdges } from "./agent-usage.ts";
import { usageSources, integrationForSource } from "./usage-sources.ts";
import { describeRule, dollars } from "./billing-draft.ts";
import { useUsage } from "./usageRead.ts";
import { costText } from "./UsageAccount.tsx";
import { SettingsLinks, Jump } from "./SettingsLinks.tsx";
import { UsageChart, type Metric } from "./UsageChart.tsx";
import { Button, RefreshButton, CardHelp, Notice, Segmented, Spinner } from "./ui/index.ts";
import "./usage-workspace.css";
import { ApiOverview } from "./ApiSpending.tsx";

export type Limits = ReturnType<typeof usePlanLimits>;
type Props = {
  changes: EventTarget;
  limits: Limits;
  source?: string;
  open: (id?: string) => void;
  view: (typeof views)[number][0] | "api";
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
        <RefreshButton label="Refresh budgets" busy={loading} onClick={() => request?.()} />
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

function Detail({ source }: { source: string }) {
  const [filter, setFilter] = useState("");
  const { quotas, quotaFailed } = useContext(UsageContext);
  return (
    <>
      {source === "grok-acp" && quotaFailed && <Notice tone="warning">Shared allowance unavailable.</Notice>}
      {source === "grok-acp" && !quotas && !quotaFailed && <Spinner label="Reading shared allowance…" />}
      <SourceReport agent={source} filter={filter} setFilter={setFilter} />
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
      return { edges, ...usageSources(defaultAgents, await api.agentUsage(edges, signal)) };
    },
    [days, today],
  );
  const { value: current, updatedAt, request, loading, failure } = useUsage(changes, read);
  const usage = current?.usage;
  const total = usage && aggregate(usage.models);
  const coverage = cursorCoverage(usage?.availability?.["grok-acp"], !!usage?.cursorReading);
  const [metric, pick] = useState<Metric>("tokens");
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
        <RefreshButton
          label="Refresh usage"
          busy={loading}
          onClick={() => {
            request?.();
            limits.reread();
          }}
        />
      </div>
      {source ? (
        <Detail key={source} source={source} />
      ) : (
        <>
          {failure && <Notice tone="warning">Usage read failed.{current && updatedAt && " Last read " + new Date(updatedAt).toLocaleString()}</Notice>}
          {usage && (
            <>
              <div className="usage-content">
                <div className="usage-heading usage-totals">
                  <h3>{days === 1 ? "Hourly" : "Daily"} tokens</h3>
                  <span>
                    Additional charges <strong>{costText(usage.charges)}</strong>
                  </span>
                </div>
                {total && (
                  <UsageChart metric={metric} pick={pick} rows={usage.models} total={total} edges={current?.edges ?? []} hourly={days === 1} exact={false} />
                )}
              </div>
              <CardHelp>
                {coverage ?? (total ? "Only reported activity is included." : "No token activity recorded in this period.")} Other costs may appear on your
                bill.
              </CardHelp>
            </>
          )}
          {(current?.ids ?? defaultAgents).map((id) => (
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
        {!source && view !== "api" && <Segmented peers label="Usage view" value={view} options={views} onChange={select} />}
        <div className="usage-page agent-report">
          {view === "api" ? (
            <ApiOverview />
          ) : view === "budget" ? (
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
