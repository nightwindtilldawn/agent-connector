import { useContext, createContext, useId, useState } from "react";
import { paidLabels } from "../../src/billing-types.ts";
import type { AgentUsage as Usage, ModelUsage } from "../../src/api-types.ts";
import type { QuotaReading } from "./api.ts";
import { profileFor } from "./agent-profiles.ts";
import { modelName } from "../../src/grok-model-info.ts";
import { aggregate, amount } from "./agent-usage.ts";
import { Button, ChevronRightIcon, Dialog, Segmented, CardHelp, Notice, Menu } from "./ui/index.ts";

export const UsageContext = createContext<{
  days: number;
  setDays: (n: number) => void;
  edges: number[];
  usage?: Usage;
  quotas?: QuotaReading[];
  failed?: boolean;
}>({ days: 7, setDays: () => {}, edges: [] });
const money = (n?: number | null) => (n == null ? "—" : (n / 100).toLocaleString("en-US", { style: "currency", currency: "USD" }));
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
function Trend({ rows, decorative = false }: { rows: ModelUsage[]; decorative?: boolean }) {
  const { edges } = useContext(UsageContext),
    id = useId();
  if (!rows.length) return null;
  const points = edges.slice(1).map((_, i) => aggregate(rows.filter((r) => r.period === i))?.tokens);
  const max = Math.max(1, ...points.map((n) => n ?? 0));
  const x = (i: number) => 4 + (92 * i) / Math.max(1, points.length - 1);
  const y = (n: number) => 31 - (27 * n) / max;
  return (
    <svg
      className="agent-trend"
      role={decorative ? undefined : "img"}
      aria-hidden={decorative || undefined}
      aria-label={
        decorative
          ? undefined
          : "Recorded tokens, " + (edges.length > 8 && edges.length < 30 ? "hourly" : "daily") + ". " + points.map((p) => p ?? "unknown").join(", ")
      }
      viewBox="0 0 100 36"
    >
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

export function UsageCard({ agent, title, filter }: { agent: string; title: string; filter?: string }) {
  const { usage, quotas, failed } = useContext(UsageContext);
  const [opened, open] = useState(false),
    [group, setGroup] = useState("model");
  const rows = usage?.models.filter((m) => m.agent === agent) ?? [];
  const profile = profileFor(agent);
  const displayed = filter ? rows.filter((r) => r.model === filter) : rows;
  const summary = aggregate(displayed);
  const total = aggregate(rows);
  const quota = quotas?.find((q) => q.agent === agent);
  const charges = usage?.charges.filter((c) => c.integration === agent || profile.billingIds?.includes(c.integration)) ?? [];
  const confirmed = charges.filter((c) => c.cents !== null);
  const pending = charges.some((c) => c.pending > 0);
  const sum = confirmed.length ? confirmed.reduce((n, c) => n + Number(c.cents), 0) : null;
  const models = [...new Set(rows.map((r) => r.model))];
  return (
    <>
      <Button className="agent-usage" onClick={() => open(true)} aria-haspopup="dialog">
        <span>
          <strong>API usage</strong>
          <small>{filter ? modelName(filter) : "All models"}</small>
        </span>
        <Trend rows={displayed} decorative />
        <span>
          <small>Requests</small>
          <strong>{amount(summary?.requests)}</strong>
        </span>
        <span>
          <small>Tokens</small>
          <strong>{amount(summary?.tokens)}</strong>
        </span>
        <span>
          <small>Extra cost</small>
          <strong>{filter ? "—" : pending ? "Pending" : money(sum)}</strong>
        </span>
        <ChevronRightIcon />
      </Button>
      {(filter || summary?.requests == null || sum === null) && (
        <small className="agent-missing">
          {failed ? "Usage unavailable. Refresh to retry." : !usage ? "Reading usage…" : !total ? "No recorded tokens in this period. " : ""}
          {usage && (filter ? "Charges are only available across models. " : "")}
          {usage && "— means unreported."}
        </small>
      )}
      <Dialog open={opened} title={title + " · All models"} onClose={() => open(false)}>
        <div className="agent-report">
          <Period />
          <Trend rows={rows} />
          <p>
            {total ? total.input.toLocaleString() + " input (including cache) · " + total.output.toLocaleString() + " output" : "No token counts available."}
          </p>
          <Segmented
            label="Breakdown"
            value={group}
            options={[
              ["model", "By model"],
              ["type", "By session type"],
            ]}
            onChange={setGroup}
          />
          {group === "type" && <CardHelp>Session types aren’t recorded with these tokens. Current settings can’t identify past sessions.</CardHelp>}
          {(group === "model" ? models : total ? ["Unclassified"] : []).map((m) => {
            const t = aggregate(group === "model" ? rows.filter((r) => r.model === m) : rows);
            return (
              <div className="agent-usage-line" key={m}>
                <strong>{modelName(m)}</strong>
                {group === "model" && profile.source && <span>{profile.source(m)}</span>}
                <span>
                  {t?.input.toLocaleString()} in · {t?.output.toLocaleString()} out · {amount(t?.requests)} requests
                </span>
              </div>
            );
          })}
          <CardHelp>
            Requests count recorded responses with stable IDs. A dash means there’s no reliable count. Gaps in the graph have no measurements.
          </CardHelp>
          <strong>Additional charges</strong>
          {charges.length ? (
            charges.map((c) => (
              <div key={c.integration + c.source}>
                {paidLabels[c.source]} · {c.cents === null ? "No settlement" : money(c.cents) + " confirmed"}
                {c.pending ? " · " + c.pending + " pending" : ""}
              </div>
            ))
          ) : (
            <CardHelp>No confirmed charges available here. Provider-managed charges may appear only on your bill.</CardHelp>
          )}
          <CardHelp>
            Recorded costs for tasks opened in this period, across accounts. Estimates and reservations are excluded. Costs aren’t linked to individual models
            or session types.
          </CardHelp>
          <strong>Account allowance</strong>
          {quota?.error && (
            <Notice tone="warning" title="Account refresh failed">
              Any allowance or balance below is from an earlier reading. {quota.error}
            </Notice>
          )}
          {quota?.windows.length ? (
            quota.windows.map((w) => (
              <div key={w.id}>
                {w.name} · {w.usedPercent}% used{quota.error ? " at last reading" : ""}
              </div>
            ))
          ) : (
            <CardHelp>Allowance unavailable.</CardHelp>
          )}
          {quota?.balances?.map((b) => (
            <div key={b.id}>
              {b.label} · {b.amount} {b.currency} {quota.error ? "at last reading" : "remaining"}
            </div>
          ))}
          {quota && (
            <CardHelp>
              {quota.source} · {quota.observedAt ? new Date(quota.observedAt).toLocaleString() : "Time unknown"}. Independent of the usage period.{" "}
              {quota.notice}
            </CardHelp>
          )}
        </div>
      </Dialog>
    </>
  );
}
