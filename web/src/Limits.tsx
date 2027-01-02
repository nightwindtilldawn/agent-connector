// Plan limits: how much of each agent's usage windows is spent and when they reset.
import { useEffect, useState } from "react";
import { dashboardReadings, limitLevel, otherGrokStatus, quotaName, resetsIn } from "./activity.ts";
import { AgentLogo } from "./AgentLogo.tsx";
import { api, ApiReadError, ApiWriteError, type QuotaReading, type QuotaWindow, type Session } from "./api.ts";
import { useCurrentQuotas } from "./currentQuotas.ts";
import { formatMoney, shownBalances } from "./money.ts";
import { lastReading, percentText, remainingOf } from "./ring.ts";
import { Disclosure, RefreshButton, Notice, ProgressBar, Spinner } from "./ui/index.ts";
import { useUsage, type UsageRead } from "./usageRead.ts";

const readLimits = (signal: AbortSignal, refresh: boolean) => (refresh ? api.refreshQuotas() : api.quotas(signal));

/** The panels share a single read with the top bar. A failed request leaves the
 * last snapshot in the dated panel, but no out-of-date percentages in the bar. */
export function usePlanLimits(changes: EventTarget, sessions: Session[]) {
  const { value, updatedAt, failure, loading, activity, request } = useUsage(changes, readLimits);
  const quotas = useCurrentQuotas(value, !!failure) ?? [];
  const { main, other } = dashboardReadings(quotas, sessions);
  const cause = failure?.cause;
  const reason =
    cause instanceof ApiReadError || cause instanceof ApiWriteError
      ? `The engine returned HTTP ${cause.status}.`
      : "Check the engine connection and try again.";
  const rings: QuotaReading[] = failure
    ? main.map(({ agent }) => ({ agent, windows: [], observedAt: null, source: "", error: `Could not load plan limits. ${reason}` }))
    : main;
  // Retry a failed GET with a GET. Only an explicit provider refresh can POST.
  const refresh = !failure || failure.refresh;
  return {
    rings,
    quotas,
    main,
    other,
    reread: () => request?.(),
    updatedAt,
    loading,
    activity,
    unavailable: !!failure,
    reason,
    refresh,
    onRead: () => request?.(refresh),
  };
}

// A reset invalidates this window only. Never extrapolate a fresh allowance
// or trigger a provider read as time passes.
export function LimitRows({ windows, compact = false, stale = false }: { windows: QuotaWindow[]; compact?: boolean; stale?: boolean }) {
  const [, update] = useState(0);
  const now = Date.now();
  const next = Math.min(...windows.map((w) => (w.resetAt != null && w.resetAt > now ? w.resetAt : Infinity)));
  useEffect(() => {
    if (!Number.isFinite(next)) return;
    const timer = setTimeout(() => update((n) => n + 1), Math.min(60_000, Math.max(0, next - Date.now() + 1)));
    return () => clearTimeout(timer);
  });
  return windows.map((w) => <Bar key={w.id} w={w} compact={compact} stale={stale} />);
}

function Bar({ w, compact, stale }: { w: QuotaWindow; compact: boolean; stale: boolean }) {
  const reset = w.resetAt != null && Number.isFinite(new Date(w.resetAt).getTime()) ? new Date(w.resetAt) : null;
  const used = Math.min(100, Math.max(0, w.usedPercent));
  const expired = reset && reset.getTime() <= Date.now();
  const contribution = w.id.startsWith("product:");
  const remaining = !contribution && !expired && !stale;
  const showLeft = compact && remaining;
  const label = showLeft
    ? percentText(remainingOf(w)) + " remaining"
    : `${percentText(used)} ${contribution ? "of shared credits" : "used"}${expired || stale ? " at last reading" : ""}`;
  const level = contribution ? "low" : limitLevel(used);
  return (
    <div className="limit">
      <div className="limit-head">
        <span>{w.name}</span>
        <strong>{label}</strong>
      </div>
      <ProgressBar
        label={`${w.name}, ${contribution ? "share of credits" : showLeft ? "remaining" : "used"}`}
        value={showLeft ? remainingOf(w) : used}
        max={100}
        tone={level === "high" ? "danger" : level === "mid" ? "warning" : "info"}
      />
      {remaining && !compact && <span className="limit-reset">{percentText(remainingOf(w))} remaining</span>}
      {reset ? (
        <time className="limit-reset" dateTime={reset.toISOString()} title={reset.toLocaleString()} aria-label={"Reset " + reset.toLocaleString()}>
          {expired ? "Stale · Reset " + reset.toLocaleString() : "Resets " + resetsIn(reset.getTime())}
        </time>
      ) : (
        !contribution && <span className="limit-reset">Reset time unknown</span>
      )}
    </div>
  );
}

export function LimitsPanel({
  quotas,
  main = quotas,
  other = [],
  onRead,
  inspector = false,
  loading,
  unavailable,
  updatedAt,
  activity,
  refresh,
  reason,
}: {
  quotas: QuotaReading[];
  main?: QuotaReading[];
  other?: QuotaReading[];
  onRead: () => void;
  inspector?: boolean;
  loading: boolean;
  unavailable: boolean;
  updatedAt: number | null;
  activity: UsageRead<QuotaReading[]>["activity"];
  refresh: boolean;
  reason: string;
}) {
  const first = updatedAt == null;
  const time = first ? "" : new Date(updatedAt).toLocaleString();
  const problem = first ? "Could not load plan limits." : `Plan limits are stale. Last read from the engine ${time}.`;
  const label = unavailable ? "Retry" : "Refresh";
  return (
    <section className="limits pad">
      <div className="limits-title">
        <h3 className="group">{inspector ? "Provider usage" : "Plan limits"}</h3>
        <RefreshButton subject={refresh ? "refresh providers" : "read limits"} label={`${label} plan limits`} busy={loading} onClick={onRead} />
      </div>
      <span className="sr-only" role="status">
        {activity === "reading" ? "Reading plan limits…" : unavailable ? `${problem} ${reason}` : activity === "updated" ? "Plan limits read." : ""}
      </span>
      {unavailable ? (
        <Notice tone="danger" live={false} title={problem}>
          {reason}
        </Notice>
      ) : first && loading ? (
        <Spinner label="Reading limits…" />
      ) : (
        <>
          {!first && <p className="muted small">Read from engine {time}</p>}
          {!main.length && <p className="muted small">No plan limits available.</p>}
        </>
      )}
      {main.map((q) => (
        <PlanReading key={q.agent} q={q} unavailable={unavailable} />
      ))}
      {!!other.length && (
        <Disclosure summary="Other Grok accounts" meta={otherGrokStatus(other)}>
          {other.map((q) => (
            <PlanReading key={q.agent} q={q} unavailable={unavailable} />
          ))}
        </Disclosure>
      )}
    </section>
  );
}

function PlanReading({ q, unavailable }: { q: QuotaReading; unavailable: boolean }) {
  return (
    <div className="limits-agent">
      <div className="limits-who">
        <AgentLogo agent={q.agent} size={18} />
        <strong>{quotaName(q.agent)}</strong>
        {q.account?.plan && !quotaName(q.agent).startsWith(q.account.plan) && <span className="plan">{q.account.plan}</span>}
      </div>
      {q.lastUsedPercent != null && <strong>{lastReading(q)?.label}</strong>}
      <LimitRows windows={q.windows} stale={unavailable || !!q.error} />
      {!!q.balances?.length && <small className="muted">Balance</small>}
      {shownBalances(q).map((b) => (
        <div key={b.id} className="limit-head balance">
          <span>{b.label}</span>
          <strong>{formatMoney(b.amount, b.currency)}</strong>
        </div>
      ))}
      {q.notice && <p className="muted small">{q.notice}</p>}
      {q.error && (
        <Notice tone={q.renewalPending ? "warning" : "danger"}>{q.windows.length || q.balances?.length ? `Showing older numbers. ${q.error}` : q.error}</Notice>
      )}
      {!q.windows.length && !q.balances?.length && !q.notice && !q.error && <p className="muted small">Usage unavailable</p>}
      {q.observedAt != null && (
        <p className="muted small" title={q.source}>
          {q.freshUntil !== undefined ? q.source + " · " : "Checked "}
          {new Date(q.observedAt).toLocaleString()}
        </p>
      )}
    </div>
  );
}
