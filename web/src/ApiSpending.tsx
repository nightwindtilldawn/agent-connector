import { useLayoutEffect, useRef, useState, useContext } from "react";
import { threshold } from "../../src/billing-types.ts";
import { setupProviders } from "../../src/api-routes/provider-catalog.ts";
import { AgentBanner } from "./AgentBanner.tsx";
import { AgentLogo } from "./AgentLogo.tsx";
import { ProviderTabs } from "./AgentWorkspace.tsx";
import { Button, Card, CardHelp, EditIcon, Disclosure, Notice, NavRow, RefreshButton, SettingRow, SettingsGroup, ProgressBar, Spinner } from "./ui/index.ts";
import { SettingsHeaderActions } from "./settingsParts.tsx";

import { SpendingActivity, SpendingChart } from "./SpendingChart.tsx";
import { apiLabel, figures, measured, money, monthName, shortcuts, SpendingContext, type Route } from "./spending.ts";
import "./spending.css";

function Refresh() {
  const { loading, refreshing, refresh } = useContext(SpendingContext);
  return <RefreshButton label="Refresh API spending" busy={loading || refreshing} onClick={refresh} />;
}
function Meter({ used, max, stop }: { used: number; max: number; stop?: number }) {
  return (
    <div className="spend-meter">
      <ProgressBar label="Budget used in cents" max={max} value={Math.min(used, max)} />
      {stop !== undefined && <i style={{ left: (stop / max) * 100 + "%" }} />}
    </div>
  );
}
export function ApiOverview() {
  const { rows, loading, open } = useContext(SpendingContext);
  const current = shortcuts();
  const ledgers = rows?.flatMap((row) => figures(row).ledger ?? []) ?? [];
  const partial = rows?.some((r) => r.ledger === "unavailable");
  const extra = setupProviders.filter((p) => !current.includes(p));
  function row(profile: Route) {
    const { ledger, limits, summary } = figures(rows?.find((r) => r.id === profile.id));
    return (
      <NavRow
        id={"spend-usage-" + profile.id}
        key={profile.id}
        label={apiLabel(profile)}
        icon={<AgentLogo agent={profile.agent} size={22} />}
        onOpen={() => open(profile.id)}
        summary={
          <span className="spend-summary">
            {ledger && !!limits?.monthlyCents && <Meter used={ledger.counted} max={limits.monthlyCents} />} {summary}
          </span>
        }
      />
    );
  }
  return (
    <div className="manage-stack">
      <Card title={"API spending" + (ledgers.length ? " · " + monthName(ledgers[0].month) : "")} status={<Refresh />}>
        {loading ? (
          <Spinner />
        ) : !rows ? (
          <Notice tone="warning">Couldn’t read desktop spending. Refresh to try again.</Notice>
        ) : (
          <>
            {ledgers.length ? (
              <>
                <strong className="spend-total">{money(ledgers.reduce((sum, r) => sum + r.counted, 0))}</strong>
                <CardHelp>
                  Counted toward budgets across local API accounts · Includes holds and buffered estimates. Excludes subscriptions and provider-managed charges.
                </CardHelp>
              </>
            ) : (
              <CardHelp>No API spending records available on this computer.</CardHelp>
            )}
            {partial && <Notice tone="warning">Some records are unavailable. Totals are incomplete.</Notice>}
          </>
        )}
      </Card>
      {!loading && (
        <SettingsGroup title="By provider" id="api-providers">
          {current.map(row)}
          {extra.length > 0 && <Disclosure summary="Other API connections">{extra.map(row)}</Disclosure>}
        </SettingsGroup>
      )}
    </div>
  );
}

export function ApiSpending({ profile, select }: { profile: Route; select: (p: Route) => void }) {
  const options = shortcuts();
  if (!options.includes(profile)) options.push(profile);

  return (
    <div className={"agent-workspace" + (options.length > 6 ? " agent-many" : "")}>
      <SettingsHeaderActions>
        <Refresh />
      </SettingsHeaderActions>
      <ProviderTabs
        logoFor={(id) => id}
        panes={options.map((p) => ({ id: p.agent, title: apiLabel(p) }))}
        current={profile.agent}
        order={options.map((p) => p.agent)}
        select={(agent) => {
          const p = options.find((p) => p.agent === agent);
          if (p) select(p);
        }}
      />
      <Details key={profile.id} profile={profile} />
    </div>
  );
}
function Details({ profile }: { profile: Route }) {
  const { rows, loading, refresh } = useContext(SpendingContext);
  const [busy, working] = useState(false);
  const [error, fail] = useState(false);
  const opener = useRef<HTMLElement | null>(null);
  useLayoutEffect(() => {
    if (!busy && opener.current) {
      opener.current.focus({ preventScroll: true });
      opener.current = null;
    }
  }, [busy]);
  const data = rows?.find((r) => r.id === profile.id);
  const { limits, ledger, account, total } = figures(data);
  const supervised = !!data && data.ledger !== undefined;
  async function edit(which: "openApiSetup" | "openApiChat" | "editApiLimits" | "openApiReporting") {
    if (busy) return;
    opener.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    working(true);
    fail(false);
    try {
      if (!(await window.agentConnector?.[which]?.(profile.id))) fail(true);
      else refresh();
    } catch {
      fail(true);
    } finally {
      working(false);
    }
  }
  const stop = limits ? threshold(limits.monthlyCents, limits.stopPercent) : 0;
  const budget = limits?.monthlyCents;
  const exhausted = !!(ledger && stop && ledger.counted >= stop);
  if (loading) return <Spinner />;
  return (
    <>
      {error && <Notice tone="danger">Couldn’t open the private window. Close any other setup window and try again.</Notice>}
      {(!data || data.ledger === "unavailable" || data.limits === "unavailable") && (
        <Notice tone="warning">Some desktop records are unavailable. Refresh to try again.</Notice>
      )}
      {ledger?.ownerPaused && <Notice tone="warning">Paused by owner. Resume in the private chat window.</Notice>}
      {ledger?.blocked && <Notice tone="warning">Spending paused. Review unresolved usage or reporting in the private window.</Notice>}
      <div className="spend-grid">
        <section className="agent-hero spend-banner" aria-label="Monthly spending">
          <AgentBanner agent={profile.agent} />
          <div className="spend-between">
            <strong className="billing-name">
              <AgentLogo agent={profile.agent} size={24} />
              {apiLabel(profile)}
            </strong>
            {ledger && <span>{monthName(ledger.month)}</span>}
          </div>
          <div>
            <div className="spend-amount">
              <strong className="spend-total">{total}</strong> {limits && ledger && <span>of {money(limits.monthlyCents)}</span>}
            </div>
            {ledger && <span>Monthly spend · Includes holds and estimates</span>}
          </div>
          {ledger && budget ? (
            <div>
              <Meter used={ledger.counted} max={budget} stop={stop} />
              <div className="spend-between">
                <span>
                  {((100 * ledger.counted) / budget).toFixed(1)}% used · {money(Math.max(0, budget - ledger.counted))} remaining
                </span>
                <span>{exhausted ? "Stop reached" : money(stop - ledger.counted) + " until stop"}</span>
              </div>
            </div>
          ) : (
            <span>
              {!data ? "Refresh to check setup" : !supervised ? "Supervised spending unavailable" : budget === 0 ? "Budget closed" : "Local API accounts · USD"}
            </span>
          )}
        </section>
        <Card
          title="Spending limits"
          status={
            <Button
              variant="quiet"
              size="sm"
              icon={limits?.saved ? <EditIcon /> : undefined}
              aria-haspopup="dialog"
              subject={profile.id + (limits?.saved ? "-limits" : "-key")}
              disabled={busy}
              onClick={() => edit(limits?.saved ? "editApiLimits" : "openApiSetup")}
            >
              {limits?.saved ? "Edit limits" : "Set up key"}
            </Button>
          }
        >
          {limits ? (
            <>
              <SettingRow id="limit-value1" label="Monthly budget">
                {money(limits.monthlyCents)}
              </SettingRow>
              <SettingRow id="limit-value2" label="Per prompt">
                {money(limits.taskCents)}
              </SettingRow>
              <SettingRow id="limit-value3" label="Stop at">
                {limits.stopPercent}% ({money(stop)})
              </SettingRow>
            </>
          ) : (
            <CardHelp>{data?.limits === null ? "Save a key to set limits on this computer." : "Limits unavailable"}</CardHelp>
          )}
        </Card>
        {ledger ? (
          <SpendingChart daily={ledger.daily} />
        ) : (
          <Card title="Daily spend">
            <CardHelp>
              {!data
                ? "Refresh to read activity."
                : !supervised
                  ? "No supervised usage meter for this connection."
                  : data?.ledger === null
                    ? "No local ledger yet. Completed prompts appear here."
                    : "Daily amounts unavailable."}
            </CardHelp>
          </Card>
        )}
        <Card title="Connection">
          <NavRow opensDialog label="API key" summary={account} disabled={busy} onOpen={() => edit("openApiSetup")} />
          {supervised && (
            <>
              <NavRow
                opensDialog
                label="Cost reporting"
                summary={ledger?.reported != null ? money(ledger.reported) + " reported" : "Optional · Private setup"}
                disabled={busy}
                onOpen={() => edit("openApiReporting")}
              />
              <NavRow opensDialog label="Supervised chat" summary="Confirm each paid send" disabled={busy} onOpen={() => edit("openApiChat")} />
            </>
          )}
          <CardHelp>
            {!data
              ? "Check setup in the private window."
              : supervised
                ? "Opening setup sends no prompts."
                : "Key and budget setup only. Paid sessions are unavailable."}
          </CardHelp>
        </Card>
        {ledger && (
          <div className="spend-wide manage-stack">
            <div className="spend-between">
              <span>
                Reserved <strong>{money(ledger.reserved)}</strong>
              </span>
              <span>
                Prompt estimates <strong>{measured(ledger.estimated)}</strong>
              </span>
              {ledger.confirmed > 0 && (
                <span>
                  Confirmed charges <strong>{money(ledger.confirmed)}</strong>
                </span>
              )}
              {ledger.included !== null && (
                <span>
                  Included <strong>{money(ledger.included)}</strong>
                </span>
              )}
              {ledger.paid !== null && (
                <span>
                  Paid <strong>{money(ledger.paid)}</strong>
                </span>
              )}
            </div>
            <CardHelp>
              Unreported estimates include a 20% buffer in the budget. Reports cover a period and may include credits. Holds can carry over from earlier months.
            </CardHelp>
            <SpendingActivity recent={ledger.recent} />
          </div>
        )}
      </div>
    </>
  );
}
