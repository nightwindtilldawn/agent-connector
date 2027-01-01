import { IntegrationDetails } from "./IntegrationDetails.tsx";
import { useReleaseClock } from "./useReleaseClock.ts";
import { nextRecheck } from "./registry-view.ts";
import { IntegrationCatalog, type CatalogEntry } from "./IntegrationCatalog.tsx";
import { readIntegrations, saveIntegrations } from "./integration-list.ts";
import { ApiSetupLink } from "./ApiSetupLink.tsx";
import { ApiAgentRow } from "./ApiRoute.tsx";
import { apiProviders } from "../../src/api-routes/provider-catalog.ts";
import { showsClient } from "./settings-clients.ts";
import { createPortal } from "react-dom";
import { createContext, useContext, useState, useEffect, useLayoutEffect, useImperativeHandle, useId, type ReactNode, type RefObject } from "react";
import type { RegistryView, AgentUsage, NativeReleaseView } from "../../src/api-types.ts";
import { api, type QuotaReading } from "./api.ts";
import { profileFor } from "./agent-profiles.ts";

import { AgentLogo } from "./AgentLogo.tsx";
import { AgentBanner } from "./AgentBanner.tsx";
import { SettingsLinks, Jump } from "./SettingsLinks.tsx";
import { UsageSummary } from "./UsageSummary.tsx";
import { UsageContext } from "./AgentUsage.tsx";
import { sourceForIntegration } from "./usage-sources.ts";
import { usageEdges } from "./agent-usage.ts";
import { Actions, Picker, Button, Dialog, IconButton, InfoIcon, StatusDot, CardHelp, SettingsGroup, SettingRow } from "./ui/index.ts";
import "./agent-workspace.css";

const AccountContext = createContext<{ registry?: RegistryView; now: number }>({ now: 0 });
const Pending = createContext(new Set<string>());
export function useAgentDraft(agent: string, dirty: boolean) {
  const pending = useContext(Pending);
  const key = agent + useId();
  useLayoutEffect(() => {
    if (dirty) pending.add(key);
    return () => {
      pending.delete(key);
    };
  }, [pending, key, dirty]);
}

export function ProviderTabs({
  panes,
  logoFor = sourceForIntegration,
  current,
  order,
  select,
}: {
  logoFor?: (id: string) => string;
  panes: { id: string; title: string; short?: string }[];
  current: string;
  order: string[];
  select: (id: string) => void;
}) {
  return (
    <>
      {!!panes.length && (
        <div className="agent-select">
          {order.includes(current) && <AgentLogo agent={logoFor(current)} size={23} />}
          <Picker
            label="Provider"
            name="integrations"
            value={panes.some((p) => p.id === current) ? current : ""}
            onChange={select}
            options={(!panes.some((p) => p.id === current) ? [{ id: "", title: "Choose provider" }, ...panes] : panes).map((p) => ({
              id: p.id,
              label: p.title,
            }))}
          />
        </div>
      )}
      {!!panes.length && (
        <nav aria-label="Providers" className="agent-nav" style={{ gridTemplateColumns: "repeat(" + panes.length + ",minmax(0,1fr))" }}>
          {panes.map(({ id, title, short }) => (
            <Button
              variant="quiet"
              key={id}
              data-agent={id}
              aria-label={title}
              aria-current={id === current ? "page" : undefined}
              onKeyDown={(e) => {
                const dir = ["ArrowRight", "ArrowDown"].includes(e.key) ? 1 : ["ArrowUp", "ArrowLeft"].includes(e.key) ? -1 : 0;
                if (!dir && e.key !== "Home" && e.key !== "End") return;
                e.preventDefault();
                const at = panes.findIndex((p) => p.id === id);
                const next = e.key === "Home" ? 0 : e.key === "End" ? panes.length - 1 : (at + dir + panes.length) % panes.length;
                e.currentTarget.parentElement?.querySelectorAll("button")[next]?.focus();
              }}
              onClick={(e) => {
                select(id);
                e.currentTarget.scrollIntoView({ block: "nearest", inline: "nearest" });
              }}
            >
              <AgentLogo agent={logoFor(id)} size={21} />
              {short ?? title}
            </Button>
          ))}
        </nav>
      )}
    </>
  );
}
export function AgentWorkspace({
  guard,
  refreshing,
  panes: entries,
  children,
}: {
  guard: RefObject<((next: () => void) => void) | null>;
  refreshing: boolean;
  panes: (CatalogEntry & { content: ReactNode })[];
  children?: ReactNode;
}) {
  const { provider: active, select, days, setDays } = useContext(SettingsLinks);
  // Keep the pre-catalog integrations on upgrade. New launcher discoveries stay in the catalog.
  const [saved, setSaved] = useState(readIntegrations);
  const [problem, setProblem] = useState("");
  const order = saved ?? entries.filter((e) => !e.preview).map((e) => e.id);
  const long = entries.some((entry) => order.includes(entry.id) && (entry.short ?? entry.title).length > 18);
  const panes = order.flatMap((id) => entries.filter((e) => e.id === id));
  const current = active;
  const missing = !entries.some((p) => p.id === active);
  function change(next: string[]) {
    try {
      saveIntegrations(next);
    } catch {
      setProblem("Couldn’t save this list on your device. Check local storage and try again.");
      return false;
    }
    setSaved(next);
    setProblem("");
    if (!next.includes(active) && order.includes(active)) select(next.find((id) => entries.some((e) => e.id === id)) ?? "");
    return true;
  }
  const [quotaFailed, failQuota] = useState(false);
  const [reading, setReading] = useState<{ usage?: AgentUsage; edges: number[]; failed?: boolean; days?: number; loading?: boolean }>({ edges: [] });
  // A late plan can wrap the banner. Restore Back focus and scroll only once
  // the first account read settles (null on failure, undefined while pending).
  const [registry, setRegistry] = useState<RegistryView | null>(),
    [quotas, setQuotas] = useState<QuotaReading[]>();
  const now = useReleaseClock(registry ? [nextRecheck(registry, Date.now())] : []);
  const [pending] = useState(() => new Set<string>());
  const [leave, ask] = useState<() => void>();
  useImperativeHandle(
    guard,
    () => (next) => {
      if (pending.size) ask(() => next);
      else next();
    },
    [pending],
  );
  useEffect(() => {
    if (refreshing) return;
    const controller = new AbortController(),
      s = controller.signal;
    const edges = usageEdges(days);
    setReading((old) => ({ edges, days, loading: true, usage: old.days === days && old.edges[0] === edges[0] ? old.usage : undefined }));
    api.agentUsage(edges, s).then(
      (usage) => {
        if (!s.aborted) setReading({ days, edges, usage });
      },
      () => {
        if (!s.aborted) setReading((old) => ({ ...old, loading: false, failed: true }));
      },
    );
    return () => controller.abort();
  }, [days, refreshing]);
  useEffect(() => {
    if (refreshing) return;
    const c = new AbortController(),
      s = c.signal;
    api.quotas(s).then(
      (q) => {
        if (!s.aborted) {
          setQuotas(q);
          failQuota(false);
        }
      },
      () => {
        if (!s.aborted) failQuota(true);
      },
    );
    api.registry(s).then(
      (r) => {
        if (!s.aborted) setRegistry(r);
      },
      () => {
        if (!s.aborted) setRegistry(null);
      },
    );
    return () => c.abort();
  }, [refreshing]);
  return (
    <Pending.Provider value={pending}>
      <AccountContext.Provider value={{ registry: registry ?? undefined, now }}>
        <UsageContext.Provider
          value={{
            ...(reading.days === days ? reading : { edges: [] }),
            days,
            setDays,
            quotas,
            quotaFailed,
            refreshing: refreshing || !!reading.loading,
          }}
        >
          <div
            data-missing-provider={missing && !refreshing ? current : undefined}
            aria-busy={refreshing || registry === undefined || (!quotas && !quotaFailed) || (!reading.usage && !reading.failed)}
            className={"agent-workspace" + (panes.length > 6 || long ? " agent-many" : "")}
          >
            <div className="integration-switch">
              <ProviderTabs panes={panes} current={current} order={order} select={select} />
              <IntegrationCatalog order={order} entries={entries} dirty={() => !!pending.size} error={problem} change={change} visit={select} />
            </div>
            <div className="agent-panes">
              {!panes.length && !current && <CardHelp>Choose an integration to see its settings.</CardHelp>}
              {current && !missing && !order.includes(current) && (
                <CardHelp>{entries.find((p) => p.id === current)?.title} is outside your list. Add it from the catalog to keep a shortcut.</CardHelp>
              )}
              {current && missing && !refreshing && <CardHelp>This integration is unavailable. Choose another provider above to see its settings.</CardHelp>}
              {children}
              {entries.map((p) => (
                <div className="agent-pane" key={p.id} hidden={current !== p.id}>
                  {p.content}
                </div>
              ))}
            </div>
          </div>
          <Dialog
            open={!!leave}
            title="Discard unsaved agent changes?"
            onClose={() => ask(undefined)}
            footer={
              <Actions>
                <Button onClick={() => ask(undefined)}>Keep editing</Button>
                <Button
                  variant="danger"
                  onClick={() => {
                    ask(undefined);
                    leave?.();
                  }}
                >
                  Discard changes
                </Button>
              </Actions>
            }
          >
            Applied changes and separate approvals will stay in place.
          </Dialog>
        </UsageContext.Provider>
      </AccountContext.Provider>
    </Pending.Provider>
  );
}

export function SessionInfo() {
  const [open, set] = useState(false);
  return (
    <>
      <IconButton className="agent-session-info" label="About session types" icon={<InfoIcon />} size="sm" onClick={() => set(true)} />
      <Dialog title="Session types" open={open} onClose={() => set(false)} footer={<Button onClick={() => set(false)}>Got it</Button>}>
        <div className="agent-report">
          <strong>Personal</strong>Only you interact directly with this session.
          <strong>Collaboration</strong>Approved agents can exchange messages and start billable turns.
          <strong>Team</strong>Eligible sessions can lead, work or review independently when assigned. Each role still needs project permission.
          <CardHelp>Availability depends on the integration. Selecting a type doesn’t grant access or approve spending.</CardHelp>
        </div>
      </Dialog>
    </>
  );
}

// Keep one launcher and one set of event handlers even when a hosted session
// starts or ends while its integration details are collapsed.
const SessionSlot = createContext<HTMLElement | null>(null);
export function SessionActions({ visible, children }: { visible: boolean; children: ReactNode }) {
  const target = useContext(SessionSlot);
  return visible && target ? createPortal(children, target) : children;
}

export function AgentPage({
  agent,
  title,
  status,
  connection,
  connected,
  setup,
  warn,
  fields,
  usageCard,
  weeklyAllowance,
  children,
  details,
  footer,
}: {
  agent: string;
  title: string;
  status: string;
  connection?: ReactNode;
  connected?: boolean;
  setup?: boolean;
  warn?: boolean;
  fields?: ReactNode;
  /** For routes that account through a dedicated ledger, separate from imported session usage. */
  usageCard?: ReactNode;
  weeklyAllowance?: NativeReleaseView["weeklyAllowance"];
  children?: ReactNode;
  details: ReactNode;
  footer?: ReactNode;
}) {
  const [detailsOpen, showDetails] = useState(false);
  const [sessionSlot, setSessionSlot] = useState<HTMLDivElement | null>(null);
  const { registry, now } = useContext(AccountContext);
  // The registry's "grok" quota reader describes CLI, never the selected Build setup.
  // Build shows its own reviewed account in the launch controls.
  const accounts = agent === "grok" ? [] : (registry?.accounts.filter((a) => a.agent === agent) ?? []);
  const plan =
    accounts.length === 1 && !accounts[0].readError
      ? accounts[0].facts.find((f) => f.field === "plan" && f.status === "resolved" && (f.recheckAt === undefined || f.recheckAt > now))?.value
      : undefined;
  const installations = registry?.clients?.installations.filter((i) => showsClient(agent === "grok" ? "grok-unified" : agent, i.harness)) ?? [];
  const profile = profileFor(agent);

  const { go } = useContext(SettingsLinks);
  return (
    <section aria-label={title} className="agent-profile" data-profile={agent}>
      <div className="agent-hero">
        <AgentBanner agent={agent} />
        <div className="agent-mark" aria-hidden="true">
          <AgentLogo agent={sourceForIntegration(agent)} size={42} />
        </div>
        <div>
          <h3>{title}</h3>
          <span>
            <StatusDot tone={warn ? "warning" : connected ? "success" : "neutral"} />
            {status}
            {plan && <span className="agent-plan">· {plan}</span>}
          </span>
        </div>
        {setup && (
          <Button size="sm" aria-haspopup="dialog" aria-expanded={detailsOpen} onClick={() => showDetails(true)}>
            Finish setup
          </Button>
        )}
      </div>
      <div className="agent-body management-grid">
        <div className="manage-stack">
          <SettingsGroup id={agent + "-configuration"} title="Configuration">
            <div className="agent-session-actions" ref={setSessionSlot} />
            {fields ?? (
              <>
                <SettingRow
                  id={agent + "-model"}
                  label="Default model"
                  help={profile.unavailable ? "No approved launcher" : agent === "claude" || agent === "codex" ? "For new sessions" : "Managed by the client"}
                >
                  <span>{profile.unavailable ? "Unavailable" : agent === "claude" || agent === "codex" ? "Ask each time" : "Client default"}</span>
                </SettingRow>
                <SettingRow
                  id={agent + "-sessions"}
                  label={
                    <span className="ui-topic">
                      Supported sessions <SessionInfo />
                    </span>
                  }
                >
                  {profile.sessions}
                </SettingRow>
              </>
            )}
            {children}
            <IntegrationDetails
              agent={agent}
              open={detailsOpen}
              show={showDetails}
              title={title}
              status={connection ?? status}
              accounts={accounts}
              installations={installations}
              now={now}
            >
              <SessionSlot.Provider value={sessionSlot}>{details}</SessionSlot.Provider>
            </IntegrationDetails>
          </SettingsGroup>
          {(agent === "claude" || apiProviders.some((p) => p.agent === agent)) && (
            <SettingsGroup id={agent + "-api"} title="API connection">
              {agent === "claude" && !window.agentConnector?.openApiSetup ? <ApiAgentRow /> : <ApiSetupLink agent={agent} />}
              <Jump to="billing" mark="wallet" label="Spending controls" agent={agent} />
            </SettingsGroup>
          )}
          {footer && <footer className="agent-footer">{footer}</footer>}
        </div>
        <div className="manage-stack">
          {usageCard ?? <UsageSummary agent={sourceForIntegration(agent)} weeklyAllowance={weeklyAllowance} onOpen={() => go("usage", agent)} />}
          <SettingsGroup id={agent + "-related"} title="Related">
            <Jump to="messaging" mark="access" label="Access rules" agent={agent} />
            <Jump to="capabilities" mark="diagnostics" label="Diagnostics" agent={agent} detail={warn ? "Check setup" : undefined} />
          </SettingsGroup>
        </div>
      </div>
    </section>
  );
}
