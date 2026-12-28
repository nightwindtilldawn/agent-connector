import { useEffect, useState } from "react";
import type { AgentUsage, NativeReleaseView } from "../../src/api-types.ts";
import { paidLabels } from "../../src/billing-types.ts";
import type { QuotaReading } from "./api.ts";
import { profileFor } from "./agent-profiles.ts";
import { chargeTotals } from "./agent-usage.ts";
import { ringOf, ringPercent } from "./ring.ts";
import { formatMoney } from "./money.ts";
import { Disclosure, Notice } from "./ui/index.ts";

type Charges = AgentUsage["charges"];
const usd = (cents: number) => formatMoney(cents / 100, "USD", "en-US");
export function costsFor(usage: AgentUsage | undefined, agent: string) {
  const aliases = profileFor(agent).billingIds;
  return usage?.charges.filter((c) => c.integration === agent || aliases?.includes(c.integration)) ?? [];
}
export function costText(charges: Charges, detail = false) {
  const { cents, pending } = chargeTotals(charges);
  const parts = [];
  if (cents !== null) parts.push(usd(cents) + (detail ? " USD confirmed" : ""));
  if (pending) parts.push(pending + " pending");
  if (charges.some((c) => c.cents === null && !c.pending)) parts.push("Unreported");
  return parts.join(" · ") || (detail ? "No confirmed charges" : "Unreported");
}
const time = (at: number) => new Date(at).toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
function Allowance({ quota: q, failed }: { quota: QuotaReading; failed?: boolean }) {
  const state = ringOf(q);
  const limit = state.kind === "limit" ? state.window : null;
  const stale = failed || !!q.error || q.windows.some((w) => w.resetAt != null && w.resetAt <= Date.now());
  const earlier = q.observedAt != null && new Date(q.observedAt).toDateString() !== new Date().toDateString();
  const balance = state.kind === "limit" ? undefined : state.balance;
  return (
    <div className="usage-reading">
      {state.kind !== "unmeasured" && (
        <svg viewBox="0 0 46 46" width="48" height="48" aria-hidden="true" fill="none" strokeWidth="4">
          <circle cx="23" cy="23" r="20" stroke="var(--color-border-control)" />
          <circle cx="23" cy="23" r="20" stroke="currentColor" pathLength="100" strokeDasharray={state.remaining + " 100"} transform="rotate(-90 23 23)" />
          <path d="M25 14l-8 11h6l-1 7 8-11h-6z" stroke="currentColor" strokeWidth="1.4" strokeLinejoin="round" />
        </svg>
      )}
      <div>
        <small>
          {limit ? limit.name + " allowance" : balance ? "Account balance" : "Account allowance"}
          {stale ? " · Stale" : earlier ? " · Earlier reading" : ""}
        </small>
        {limit ? (
          <>
            <strong>{ringPercent(state)} remaining</strong> · {limit.usedPercent}% used
            {stale ? " at last reading" : ""}
          </>
        ) : balance?.missing ? (
          <strong>{balance.currency} unreported</strong>
        ) : balance ? (
          <>
            <strong>
              {formatMoney(balance.amount, balance.currency)} {balance.currency}
            </strong>
            {state.kind === "balance" && <> · {ringPercent(state)} of reference</>}
            {balance.unreported > 0 ? " (partial)" : ""}
          </>
        ) : (
          <strong>Unavailable</strong>
        )}
        <small>{q.observedAt != null ? time(q.observedAt) : "Time unknown"} · Account-wide</small>
        <Disclosure summary={q.source || "Account details"}>
          <small>
            {q.account?.label} {q.account?.plan} {q.observedAt != null && new Date(q.observedAt).toLocaleString()}
          </small>
          {q.windows.map((w) => (
            <div key={w.id}>
              {w.name} · {w.usedPercent}% used{w.resetAt != null && " · Reset " + time(w.resetAt)}
            </div>
          ))}
          {q.balances?.map((b) => (
            <div key={b.id}>
              {b.label} · {b.amount} {b.currency}
            </div>
          ))}
          {q.pools
            ?.filter((p) => !p.reported && !p.retired)
            .map((p) => (
              <div key={p.key}>
                {p.label} · {p.currency} unreported
              </div>
            ))}
          <small>Independent of the model and usage period.</small>
        </Disclosure>
        {q.notice && <small>{q.notice}</small>}
        {q.error && (
          <Notice tone="warning" title="Account refresh failed">
            {q.error}
          </Notice>
        )}
        {q.balanceRecordError && <Notice tone="warning">{q.balanceRecordError}</Notice>}
      </div>
    </div>
  );
}

type Weekly = NativeReleaseView["weeklyAllowance"];
function BuildAllowance({ reading }: { reading: Weekly }) {
  const [, refresh] = useState(0);
  useEffect(() => {
    if (!reading) return;
    const timer = setTimeout(() => refresh((v) => v + 1), Math.max(0, reading.validUntil - Date.now() + 1));
    return () => clearTimeout(timer);
  }, [reading]);
  if (!reading || reading.validUntil <= Date.now() || reading.observedAt > Date.now())
    return (
      <>
        <small>Grok Build allowance</small>
        <strong>Unavailable</strong>
        <small>No current shared reading for this setup. Check Usage in the Grok dashboard.</small>
      </>
    );
  const { observedAt, usedPercent, resetAt } = reading;
  return (
    <Allowance
      quota={{
        agent: "grok-acp",
        observedAt,
        source: "Grok Bot cache",
        notice: "Shared across Grok apps for included models.",
        windows: [{ id: "weekly", name: "Shared weekly", short: "Week", usedPercent, resetAt, windowSeconds: 604800 }],
      }}
    />
  );
}

export function AccountSummary({
  quotas,
  failed,
  charges,
  missing,
  build,
  weeklyAllowance,
}: {
  quotas?: QuotaReading[];
  failed?: boolean;
  charges: Charges;
  missing?: string;
  build: boolean;
  weeklyAllowance?: Weekly;
}) {
  return (
    <div className="usage-account">
      <div>
        {!build && failed && <Notice tone="warning">Account refresh failed. Any readings shown are from the last successful update.</Notice>}
        {build ? (
          <BuildAllowance reading={weeklyAllowance} />
        ) : quotas?.length ? (
          quotas.map((q) => <Allowance key={q.agent} quota={q} failed={failed} />)
        ) : (
          <>
            <small>Account allowance</small>
            <strong>{quotas || failed ? "Unavailable" : "Reading…"}</strong>
          </>
        )}
      </div>
      <div>
        <small>Additional charges</small>
        <strong>{missing ?? costText(charges, true)}</strong>
        <small>All accounts and models · Other costs may appear on your bill.</small>
        {charges.length > 0 && (
          <Disclosure summary="By billing source">
            {charges.map((c) => (
              <div key={c.integration + ":" + c.source}>
                {paidLabels[c.source]} · {c.integration} · {costText([c], true)}
              </div>
            ))}
          </Disclosure>
        )}
      </div>
    </div>
  );
}
