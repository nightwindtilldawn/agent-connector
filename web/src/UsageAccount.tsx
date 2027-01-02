import { useCurrentQuotas } from "./currentQuotas.ts";
import type { AgentUsage, NativeReleaseView } from "../../src/api-types.ts";
import { cursorQuota } from "../../src/grok-usage.ts";
import { paidLabels } from "../../src/billing-types.ts";
import type { QuotaReading } from "./api.ts";
import { profileFor } from "./agent-profiles.ts";
import { chargeTotals, periodName, type cursorMeters } from "./agent-usage.ts";
import { LimitRows } from "./Limits.tsx";
import { lastReading, ringOf, ringPercent } from "./ring.ts";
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
  return parts.join(" · ") || "Unreported";
}
const time = (at: number) => new Date(at).toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
function Allowance({ quota: q, failed }: { quota: QuotaReading; failed?: boolean }) {
  const last = lastReading(q);
  if (last)
    return (
      <div className="usage-reading">
        <div>
          <small>Shared weekly · Last reading</small>
          <strong>{last.label}</strong>
          <small>
            {last.date} · {q.source}
          </small>
          <small>{q.notice}</small>
        </div>
      </div>
    );
  const state = ringOf({ ...q, windows: [] });
  const stale = failed || !!q.error;
  const earlier = q.observedAt != null && new Date(q.observedAt).toDateString() !== new Date().toDateString();
  const balance = state.kind === "limit" ? undefined : state.balance;
  return (
    <div className="usage-reading">
      {!stale && state.kind === "balance" && (
        <svg viewBox="0 0 46 46" width="48" height="48" aria-hidden="true" fill="none" strokeWidth="4">
          <circle cx="23" cy="23" r="20" stroke="var(--color-border-control)" />
          <circle cx="23" cy="23" r="20" stroke="currentColor" pathLength="100" strokeDasharray={state.remaining + " 100"} transform="rotate(-90 23 23)" />
          <path d="M25 14l-8 11h6l-1 7 8-11h-6z" stroke="currentColor" strokeWidth="1.4" strokeLinejoin="round" />
        </svg>
      )}
      <div>
        <small>
          {balance ? "Account balance" : "Account allowance"}
          {q.freshUntil !== undefined ? (q.windows.length ? " · Cached" : " · Out of date") : stale ? " · Stale" : earlier ? " · Earlier reading" : ""}
        </small>
        <LimitRows windows={q.windows} stale={stale} />
        {balance?.missing ? (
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
          !q.windows.length && <strong>Unavailable</strong>
        )}
        <small>
          {q.observedAt != null ? time(q.observedAt) : "Time unknown"} · {q.freshUntil !== undefined ? q.source : "Account-wide"}
        </small>
        {q.freshUntil === undefined && (
          <Disclosure summary={q.source || "Account details"}>
            <small>
              {q.account?.label} {q.account?.plan} {q.observedAt != null && new Date(q.observedAt).toLocaleString()}
            </small>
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
        )}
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
export function BuildAllowance({ reading }: { reading: Weekly }) {
  const current = useCurrentQuotas(reading ? [cursorQuota(reading)] : null)?.[0];
  if (!current)
    return (
      <>
        <small>Cursor (Grok Build) allowance</small>
        <strong>Unavailable</strong>
        <small>No current shared reading. Check Plan &amp; Usage in Cursor.</small>
      </>
    );
  return <Allowance quota={current} />;
}

export function AccountSummary({
  quotas,
  failed,
  charges,
  missing,
  build,
  weeklyAllowance,
  meters,
  days,
}: {
  quotas?: QuotaReading[];
  failed?: boolean;
  charges: Charges;
  missing?: string;
  build: boolean;
  weeklyAllowance?: Weekly;
  /** Cursor's: what its Grok and its third-party models used in this many days. */
  meters?: ReturnType<typeof cursorMeters>;
  days?: number;
}) {
  const shared = build && !failed && quotas?.find((q) => q.validUntil !== undefined);
  const meter = (source: "grok" | "external", name: string) =>
    meters && (
      <>
        <small>
          {name} · {periodName(days ?? 1)}
        </small>
        <strong>{meters[source] ? meters[source] + " tokens" : meters.none}</strong>
      </>
    );
  return (
    <div className="usage-account">
      <div>
        {!build && failed && <Notice tone="warning">Account refresh failed. Any readings shown are from the last successful update.</Notice>}
        {meter("grok", "Grok models")}
        {build ? (
          <div className="usage-extra">
            {shared ? <Allowance quota={shared} /> : <BuildAllowance reading={failed || quotas ? undefined : weeklyAllowance} />}
          </div>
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
        {meter("external", "Third-party models")}
        {build && <small>Credits left: see Plan &amp; Usage → Credit grants in Cursor</small>}
        <small className={build ? "usage-extra" : undefined}>Additional charges</small>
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
      {meters?.other && <small className="usage-other">Other or unnamed models · {meters.other} tokens</small>}
    </div>
  );
}
