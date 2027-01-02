import { useContext, createContext, useId, useState, type ReactNode, type RefObject } from "react";
import { AccountSummary, costsFor, costText } from "./UsageAccount.tsx";
import { UsageChart, type Metric } from "./UsageChart.tsx";
import "./usage-report.css";
import type { AgentUsage as Usage, ModelUsage, NativeReleaseView } from "../../src/api-types.ts";
import { AGENTS, type QuotaReading } from "./api.ts";
import { profileFor } from "./agent-profiles.ts";
import { modelName } from "../../src/grok-model-info.ts";
import { aggregate, amount, cursorCoverage, series } from "./agent-usage.ts";
import { originLabel } from "../../src/grok-usage.ts";
import { Button, ChevronRightIcon, Picker, Disclosure, Segmented, CardHelp, Notice, Menu } from "./ui/index.ts";

export const UsageContext = createContext<{
  days: number;
  setDays: (n: number) => void;
  edges: number[];
  usage?: Usage;
  chargesBySource?: ReadonlyMap<string, Usage["charges"]>;
  quotas?: QuotaReading[];
  failed?: boolean;
  quotaFailed?: boolean;
  refreshing?: boolean;
  report?: string;
  showReport?: (agent?: string) => void;
}>({ days: 7, setDays: () => {}, edges: [], showReport: () => {} });

const ranges = [
  ["1", "Today"],
  ["7", "Last 7 days"],
  ["30", "Last 30 days"],
];
export function Period() {
  const { days, setDays } = useContext(UsageContext);
  return (
    <Menu
      label="Usage period"
      variant="quiet"
      align="end"
      items={ranges.map(([id, label]) => ({ id, label, checked: +id === days }))}
      onChoose={(id) => setDays(+id)}
    >
      <svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7">
        <rect x="3" y="5" width="18" height="16" rx="2" />
        <path d="M3 10h18M7 2v6m10-6v6" />
      </svg>
      {ranges.find((r) => +r[0] === days)?.[1]}
    </Menu>
  );
}
export function Trend({ rows }: { rows: ModelUsage[] }) {
  const { edges } = useContext(UsageContext),
    id = useId();
  if (!rows.length) return null;
  const points = series(rows, edges).map((p) => p?.tokens);
  const max = Math.max(1, ...points.map((n) => n ?? 0));
  const x = (i: number) => 4 + (92 * i) / Math.max(1, points.length - 1);
  const y = (n: number) => 31 - (27 * n) / max;
  return (
    <svg className="agent-trend" aria-hidden="true" viewBox="0 0 100 36">
      <defs>
        <linearGradient id={id} x2="0" y2="1">
          <stop stopColor="currentColor" stopOpacity=".28" />
          <stop offset="100%" stopColor="currentColor" stopOpacity="0" />
        </linearGradient>
      </defs>
      {points.map((n, i) => {
        if (n == null) return null;
        const previous = points[i - 1],
          key = edges[i];
        return (
          <g key={key}>
            {previous != null && (
              <>
                <path fill={"url(#" + id + ")"} d={["M", x(i - 1), 35, "V", y(previous), "L", x(i), y(n), "V35Z"].join(" ")} />
                <line x1={x(i - 1)} y1={y(previous)} x2={x(i)} y2={y(n)} stroke="currentColor" strokeWidth="1.8" />
              </>
            )}
            <circle fill="currentColor" cx={x(i)} cy={y(n)} r={points[i + 1] == null ? 2.5 : 1}>
              <title>
                {new Date(key).toLocaleString()} · {n} tokens
              </title>
            </circle>
          </g>
        );
      })}
    </svg>
  );
}

type Filter = { filter: string; setFilter: (model: string) => void };
export function usageModels(usage: Usage | undefined, agent: string, filter: string) {
  const models = new Set(usage?.models.filter((r) => r.agent === agent).map((r) => r.model));
  if (filter) models.add(filter);
  return [...models];
}
function label(id: string, models: string[]) {
  const name = modelName(id);
  return models.some((other) => other !== id && modelName(other) === name) ? id : name;
}
export function UsageModel({ models, filter, setFilter }: { models: string[] } & Filter) {
  return (
    <Picker
      label="Model usage"
      name="usage-model"
      value={filter}
      onChange={setFilter}
      options={[{ id: "", label: "All models" }, ...models.map((id) => ({ id, label: label(id, models) }))]}
    />
  );
}

export function CursorSnapshot({ reading, prominent = false }: { reading: NonNullable<Usage["cursorReading"]>; prominent?: boolean }) {
  const tokens = amount(reading.input + reading.output, true);
  const when = new Date(reading.at).toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
  return (
    <>
      {prominent && (
        <div className="manage-stat">
          {tokens} <small>tokens</small>
        </div>
      )}
      <div>Latest desktop reading{!prominent && " · " + tokens + " tokens"}</div>
      <CardHelp>
        {modelName(reading.model)} · {when} · Single reading, excluded from totals.
      </CardHelp>
      <Disclosure summary="Token details">
        <CardHelp>
          {amount(reading.input, true)} input (including {amount(reading.cacheRead, true)} cache read and {amount(reading.cacheWrite, true)} cache write) ·{" "}
          {amount(reading.output, true)} output.
        </CardHelp>
        <CardHelp>
          From this device’s Cursor log. The reading has no account, session or request ID. Readings may overlap, so they can’t establish total usage or
          charges.
        </CardHelp>
      </Disclosure>
    </>
  );
}

function useReport(agent: string, filter: string) {
  const context = useContext(UsageContext);
  const { usage, failed, refreshing } = context;
  const rows = usage?.models.filter((r) => r.agent === agent && (!filter || r.model === filter)) ?? [];
  const total = aggregate(rows);
  const charges = context.chargesBySource ? (context.chargesBySource.get(agent) ?? []) : costsFor(usage, agent);
  const snapshot = agent === "grok-acp" && (!filter || filter === usage?.cursorReading?.model) ? usage?.cursorReading : undefined;
  const coverage = agent === "grok-acp" ? cursorCoverage(usage?.availability?.[agent], !!snapshot) : null;
  const missing = usage ? (coverage && !total ? "Unavailable" : "Unreported") : failed ? "Unavailable" : "Reading…";
  const status = failed
    ? usage
      ? "Refresh failed. Showing the previous reading."
      : "Usage unavailable. Refresh to retry."
    : refreshing || !usage
      ? "Reading usage…"
      : (coverage ?? (total || snapshot ? null : filter ? "No recorded tokens for this model in this period." : "No recorded tokens in this period."));
  return { ...context, rows, total, missing, status, charges, snapshot };
}

export function UsageCard({
  agent,
  filter,
  sourceLabel,
  trigger,
  onOpen,
}: {
  agent: string;
  filter: string;
  sourceLabel?: ReactNode;
  trigger?: RefObject<HTMLButtonElement | null>;
  onOpen: () => void;
}) {
  const { rows, total, missing, charges, status, usage, failed, snapshot } = useReport(agent, filter);
  return (
    <>
      <Button className="agent-usage" data-usage-source={sourceLabel ? agent : undefined} ref={trigger} onClick={onOpen}>
        <span>
          <strong>{sourceLabel ?? (agent === "grok-acp" ? "API usage · Cursor" : "API usage")}</strong>
          {!sourceLabel && <small>{filter ? label(filter, usageModels(usage, agent, filter)) : "All models"}</small>}
        </span>
        <Trend rows={rows} />
        <span>
          <small>Requests</small>
          <strong>{total?.requests == null ? missing : amount(total.requests)}</strong>
        </span>
        <span>
          <small>{!total && snapshot ? "Latest reading" : "Tokens"}</small>
          <strong>{total ? amount(total.tokens) : snapshot ? amount(snapshot.input + snapshot.output) + " tokens" : missing}</strong>
        </span>
        <span>
          <small>Extra cost{filter ? " · All models" : ""}</small>
          <strong>{usage ? costText(charges) : missing}</strong>
        </span>
        <ChevronRightIcon />
      </Button>
      {!sourceLabel && status && (
        <small className="agent-missing" role={failed ? "alert" : "status"}>
          {status}
        </small>
      )}
    </>
  );
}

type ReportProps = { agent: string; weeklyAllowance?: NativeReleaseView["weeklyAllowance"] } & Filter;
export function UsageReport(props: ReportProps) {
  const [source, choose] = useState(props.agent);
  const [cliFilter, setCliFilter] = useState("");
  const { usage } = useContext(UsageContext);
  const cli = usage?.models.some((m) => m.agent === "grok") || usage?.charges.some((c) => c.integration === "grok");
  if (props.agent !== "grok-acp" || (!cli && source !== "grok")) return <SourceReport {...props} />;
  return (
    <>
      <div className="agent-heading usage-source">
        <Segmented
          size="sm"
          label="Usage source"
          value={source}
          options={[
            ["grok-acp", AGENTS["grok-acp"].short],
            ["grok", "Grok CLI"],
          ]}
          onChange={choose}
        />
      </div>
      {source === "grok" ? <SourceReport key="cli" agent="grok" filter={cliFilter} setFilter={setCliFilter} /> : <SourceReport key="build" {...props} />}
    </>
  );
}

export function SourceReport({ agent, filter, setFilter, weeklyAllowance }: ReportProps) {
  const { rows, total, missing, charges, status, usage, edges, days, failed, quotas, quotaFailed, snapshot } = useReport(agent, filter);
  const [metric, pick] = useState<Metric>("tokens");
  const [exact, toggle] = useState(false);
  const [group, setGroup] = useState("model");
  const models = usageModels(usage, agent, filter);
  const profile = profileFor(agent);
  const byType = group === "type";
  const groups = byType ? ["Unclassified"] : [...new Set(rows.map((row) => (row.origin ? row.model + "\0" + row.origin : row.model)))];
  return (
    <>
      <AccountSummary
        build={agent === "grok-acp"}
        weeklyAllowance={weeklyAllowance}
        quotas={quotas?.filter((q) => q.agent === agent)}
        failed={quotaFailed}
        charges={charges}
        missing={usage ? undefined : missing}
      />
      <div className="usage-content">
        {status && (failed ? <Notice tone="warning">{status}</Notice> : <CardHelp>{status}</CardHelp>)}
        <div className="usage-heading">
          <h4>Token usage</h4>
          {models.length > 0 && <UsageModel models={models} filter={filter} setFilter={setFilter} />}
          <Period />
        </div>
        {snapshot && <CursorSnapshot reading={snapshot} />}
        {total && (
          <>
            <UsageChart metric={metric} pick={pick} rows={rows} total={total} edges={edges} hourly={days === 1} exact={exact} />
            <div className="usage-options">
              <Segmented
                size="sm"
                label="Breakdown"
                value={group}
                options={[
                  ["model", "By model"],
                  ["type", "By session type"],
                ]}
                onChange={setGroup}
              />
              <Button variant="quiet" size="sm" aria-pressed={exact} onClick={() => toggle(!exact)}>
                {exact ? "Compact values" : "Exact values"}
              </Button>
            </div>
            {byType && <CardHelp>Session types aren’t recorded with these tokens. Current settings can’t identify past sessions.</CardHelp>}
            <div className="usage-breakdown">
              <div className="usage-row usage-labels">
                <span>{byType ? "Session type" : "Model"}</span>
                <span>Input incl. cache</span>
                <span>Output</span>
                <span>Token share</span>
              </div>
              {groups.map((id) => {
                const [model, origin] = byType ? [id, undefined] : id.split("\0");
                const counts = byType ? total : aggregate(rows.filter((r) => r.model === model && (r.origin ?? "") === (origin ?? "")))!;
                const share = total.tokens ? (100 * counts.tokens) / total.tokens : null;
                const source = !byType && profile.source?.(model);
                const recorded = originLabel(origin);
                return (
                  <div className="usage-row" key={id}>
                    <div>
                      <strong>{byType ? id : label(model, models)}</strong>
                      <small>
                        {source && source + " · "}
                        {recorded && recorded + " · "}
                        {counts.requests === null ? "Requests unavailable" : amount(counts.requests, exact) + " requests"}
                      </small>
                    </div>
                    <span>
                      <small>Input incl. cache</small>
                      {amount(counts.input, exact)}
                    </span>
                    <span>
                      <small>Output</small>
                      {amount(counts.output, exact)}
                    </span>
                    <span>
                      <small>Token share</small>
                      {share === null ? (
                        "No tokens"
                      ) : (
                        <span className="usage-share">
                          <span aria-hidden="true">
                            <span style={{ width: share + "%" }} />
                          </span>
                          {share > 0 && share < 0.1 ? "<0.1" : share < 100 && share > 99.9 ? ">99.9" : Number(share.toFixed(1))}%
                        </span>
                      )}
                    </span>
                  </div>
                );
              })}
            </div>
          </>
        )}
        <Disclosure summary="How usage is counted">
          {agent === "grok-acp" && (
            <CardHelp>
              Cursor combines measured sessions, managed turns and earlier Grok CLI Build transcripts. Sessions without measurements are excluded.
            </CardHelp>
          )}
          <CardHelp>
            Recorded input includes cache reads and writes. Output includes reasoning. Token share divides each row’s input plus output by all tokens in the
            selected period and model.
          </CardHelp>
          <CardHelp>
            Requests count responses with stable IDs. One unidentified response makes the count unavailable for that group. Missing measurements leave gaps.
            Today is still in progress.
          </CardHelp>
          <CardHelp>
            Account readings use the provider’s own reset schedule. Charges are recorded for tasks opened in the selected period across all accounts and models.
            Estimates and reservations are excluded. Your provider may bill other amounts.
          </CardHelp>
        </Disclosure>
      </div>
    </>
  );
}
