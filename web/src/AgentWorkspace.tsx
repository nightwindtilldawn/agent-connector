import { createPortal } from "react-dom";
import { createContext, useContext, useState, useEffect, useLayoutEffect, useImperativeHandle, type ReactNode, type RefObject } from "react";
import type { RegistryView, AgentUsage } from "../../src/api-types.ts";
import { api, type QuotaReading } from "./api.ts";
import { profileFor } from "./agent-profiles.ts";
import { modelName } from "../../src/grok-model-info.ts";
import { AgentLogo } from "./AgentLogo.tsx";
import { AgentBanner } from "./AgentBanner.tsx";
import { UsageContext, Period, UsageCard } from "./AgentUsage.tsx";
import { usageEdges } from "./agent-usage.ts";
import { Actions, Picker, Button, Dialog, Disclosure, IconButton, InfoIcon, StatusDot, CardHelp } from "./ui/index.ts";
import "./agent-workspace.css";

const AccountContext = createContext<RegistryView | undefined>(undefined);
const Pending = createContext(new Set<string>());
export function useAgentDraft(agent: string, dirty: boolean) {
  const pending = useContext(Pending);
  useLayoutEffect(() => {
    if (dirty) pending.add(agent);
    return () => {
      pending.delete(agent);
    };
  }, [pending, agent, dirty]);
}

export function AgentWorkspace({
  guard,
  refreshing,
  panes,
  children,
}: {
  guard: RefObject<((next: () => void) => void) | null>;
  refreshing: boolean;
  panes: { id: string; title: string; content: ReactNode }[];
  children?: ReactNode;
}) {
  const [active, select] = useState("claude");
  const current = panes.some((p) => p.id === active) ? active : panes[0].id;
  const [days, setDays] = useState(7);
  const [reading, setReading] = useState<{ usage?: AgentUsage; edges: number[]; failed?: boolean }>({ edges: [] });
  const [registry, setRegistry] = useState<RegistryView>(),
    [quotas, setQuotas] = useState<QuotaReading[]>();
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
    setReading({ edges });
    api.agentUsage(edges, s).then(
      (usage) => {
        if (!s.aborted) setReading({ edges, usage });
      },
      () => {
        if (!s.aborted) setReading({ edges, failed: true });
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
        if (!s.aborted) setQuotas(q);
      },
      () => {
        if (!s.aborted) setQuotas(undefined);
      },
    );
    api.registry(s).then(
      (r) => {
        if (!s.aborted) setRegistry(r);
      },
      () => {
        if (!s.aborted) setRegistry(undefined);
      },
    );
    return () => c.abort();
  }, [refreshing]);
  return (
    <Pending.Provider value={pending}>
      <AccountContext.Provider value={registry}>
        <UsageContext.Provider value={{ days, setDays, ...reading, quotas }}>
          <div className="agent-workspace">
            <nav aria-label="Integrations" className="agent-nav">
              <strong>Integrations</strong>
              {panes.map(({ id, title }) => (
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
                  <AgentLogo agent={id} size={21} />
                  {title}
                </Button>
              ))}
            </nav>
            <div className="agent-panes">
              {children}
              {panes.map((p) => (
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
  connected,
  warn,
  fields,
  children,
  details,
  footer,
}: {
  agent: string;
  title: string;
  status: string;
  connected?: boolean;
  warn?: boolean;
  fields?: ReactNode;
  children?: ReactNode;
  details: ReactNode;
  footer?: ReactNode;
}) {
  const [sessionSlot, setSessionSlot] = useState<HTMLDivElement | null>(null);
  const registry = useContext(AccountContext);
  const accounts = registry?.accounts.filter((a) => a.agent === agent) ?? [];
  const plan =
    accounts.length === 1 && !accounts[0].readError ? accounts[0].facts.find((f) => f.field === "plan" && f.status === "resolved")?.value : undefined;
  const installations = registry?.clients?.installations.filter((i) => i.harness === agent || i.harness === agent + "-native") ?? [];
  const profile = profileFor(agent);
  const { usage } = useContext(UsageContext);
  const [filter, setFilter] = useState("");
  const observed = [...new Set(usage?.models.filter((m) => m.agent === agent).map((m) => m.model))];
  const selected = observed.includes(filter) ? filter : "";
  return (
    <section aria-label={title} className="agent-profile" data-profile={agent}>
      <div className="agent-scroll">
        <div className="agent-hero">
          <AgentBanner />
          <div className="agent-mark">
            <span aria-hidden="true">
              <AgentLogo agent={agent} size={34} />
            </span>
          </div>
          <div>
            <h3>{title}</h3>
            <span>
              <StatusDot tone={warn ? "warning" : connected ? "success" : "neutral"} />
              {status}
              {plan && " · " + plan}
            </span>
          </div>
        </div>
        <div className="agent-body">
          <div className="agent-session-actions" ref={setSessionSlot} />
          {fields ?? (
            <>
              <div className="agent-heading">
                Usage and sessions
                <Period />
              </div>
              <div className="agent-fields">
                <div>
                  <strong>Model usage</strong>
                  {observed.length ? (
                    <Picker
                      label="Model usage"
                      name="usage-model"
                      value={selected}
                      onChange={setFilter}
                      options={[
                        { id: "", label: "All models" },
                        ...observed.map((id) => ({
                          id,
                          label: observed.some((other) => other !== id && modelName(other) === modelName(id)) ? id : modelName(id),
                        })),
                      ]}
                    />
                  ) : (
                    <div className="agent-read">{profile.unavailable ? "Unavailable" : "No recorded models"}</div>
                  )}
                </div>
                <div>
                  <strong>
                    Session type <SessionInfo />
                  </strong>
                  <div className="agent-read">{profile.sessions}</div>
                </div>
              </div>
              <CardHelp>{profile.hint}</CardHelp>
            </>
          )}
          <UsageCard agent={agent} title={title} filter={fields ? undefined : selected} />
          {children}
          <Disclosure className="agent-details" summary="Integration details" chevron="end">
            {accounts.map((a) => (
              <CardHelp key={a.label ?? a.agent}>
                {a.label ?? "Account"} · {a.readError ?? a.facts.find((f) => f.field === "plan")?.status ?? "Plan unknown"}
              </CardHelp>
            ))}
            {installations.map((i) => (
              <CardHelp key={i.slot}>
                {i.displayHarness ?? i.harness} · {i.version} · {i.state}
              </CardHelp>
            ))}
            <SessionSlot.Provider value={sessionSlot}>{details}</SessionSlot.Provider>
          </Disclosure>
        </div>
      </div>
      <footer className="agent-footer">{footer ?? <CardHelp>Manage this integration in its client.</CardHelp>}</footer>
    </section>
  );
}
