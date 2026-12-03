// Plan limits: how much of each agent's usage windows is spent and when they
// reset. A compact meter for the top bar, and the full panel.
import { useState } from "react";
import { AgentLogo } from "./AgentLogo.tsx";
import { AGENTS, api, timeAgo, type QuotaReading, type QuotaWindow } from "./api.ts";

/**
 * What a quota is called where it isn't one program's: Grok's credits cover
 * grok.com chat and Grok CLI alike, and Grok Bot has an allowance of its own.
 */
const QUOTA_NAMES: Record<string, { name: string; short: string }> = {
  grok: { name: "SuperGrok", short: "SuperGrok" },
  "grok-bot": { name: "SuperGrok · Bot", short: "Bot" },
  antigravity: { name: "Antigravity", short: "Antigravity" },
};
const quotaName = (agent: string) => QUOTA_NAMES[agent]?.name ?? AGENTS[agent]?.name ?? agent;
const quotaShort = (agent: string) => QUOTA_NAMES[agent]?.short ?? AGENTS[agent]?.short ?? agent;

/** "¥12.34", "$5.00". */
export const money = (amount: number, currency: string) => (currency === "CNY" ? "¥" : currency === "USD" ? "$" : `${currency} `) + amount.toFixed(2);

const level = (p: number) => (p >= 90 ? "high" : p >= 70 ? "mid" : "low");

/** "in 2h 5m", "in 3d 4h". */
export function resetsIn(at: number | null): string {
  if (!at) return "";
  const s = Math.max(0, Math.round((at - Date.now()) / 1000));
  if (s < 60) return "any moment";
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  return "in " + (d ? `${d}d ${h}h` : h ? `${h}h ${m}m` : `${m}m`);
}

function Bar({ w, inspector }: { w: QuotaWindow; inspector: boolean }) {
  const used = Math.round(w.usedPercent);
  const contribution = inspector && w.id.startsWith("product:");
  return (
    <div className="limit">
      <div className="limit-head">
        <span>{w.name}</span>
        <strong>
          {used}%{inspector && (contribution ? " of shared credits" : " used")}
        </strong>
      </div>
      <div className="meter" role="meter" aria-valuenow={w.usedPercent} aria-valuemin={0} aria-valuemax={100} aria-label={w.name}>
        <span className={contribution ? "low" : level(w.usedPercent)} style={{ width: `${w.usedPercent}%` }} />
      </div>
      {inspector && !contribution && <span className="limit-reset">{100 - used}% remaining</span>}
      {w.resetAt != null && (
        <div className="limit-reset" title={new Date(w.resetAt).toLocaleString()}>
          Resets {resetsIn(w.resetAt)}
        </div>
      )}
    </div>
  );
}

/** One chip per agent with its first two windows (5h and week). */
export function LimitChips({ quotas }: { quotas: QuotaReading[] }) {
  return (
    <>
      {quotas
        .filter((q) => q.windows.length || q.balances?.length)
        .map((q) => (
          <span
            key={q.agent}
            className="chip limit-chip"
            title={q.windows.map((w) => `${w.name}: ${Math.round(w.usedPercent)}%${w.resetAt ? ` · resets ${resetsIn(w.resetAt)}` : ""}`).join("\n")}
          >
            <span className="limit-agent">{quotaShort(q.agent)}</span>
            {/* The first funded balance (an empty wallet in another currency can come first). */}
            {[q.balances?.find((b) => b.amount > 0) ?? q.balances?.[0]]
              .filter((b) => b !== undefined)
              .map((b) => (
                <span key={b.id} className="limit-mini balance">
                  {money(b.amount, b.currency)}
                </span>
              ))}
            {/* A product's share of a total stays in the panel; the chip shows totals. */}
            {q.windows
              .filter((w) => !w.id.startsWith("product:"))
              .slice(0, 2)
              .map((w) => (
                <span key={w.id} className={`limit-mini ${level(w.usedPercent)}`}>
                  {w.short} {Math.round(w.usedPercent)}%
                </span>
              ))}
          </span>
        ))}
    </>
  );
}

export function LimitsPanel({
  quotas,
  onChange,
  inspector = false,
  loading = false,
  unavailable = false,
}: {
  quotas: QuotaReading[];
  onChange: (q: QuotaReading[]) => void;
  inspector?: boolean;
  loading?: boolean;
  unavailable?: boolean;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const refresh = async () => {
    setBusy(true);
    setError(null);
    try {
      onChange(await api.refreshQuotas());
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <section className="limits pad">
      <div className="limits-title">
        <h3 className="group">{inspector ? "Provider usage" : "Plan limits"}</h3>
        <button className="link" disabled={busy} onClick={refresh}>
          {busy ? "Reading…" : "Refresh"}
        </button>
      </div>
      {!quotas.length && (
        <p className="muted small">
          {!inspector || loading || busy ? "Reading limits…" : unavailable ? "Could not load plan limits." : "No plan limits available."}
        </p>
      )}
      {quotas.map((q) => (
        <div key={q.agent} className="limits-agent">
          <div className="limits-who">
            {inspector ? <AgentLogo agent={q.agent} size={18} /> : <span className="dot" style={{ background: AGENTS[q.agent]?.color }} />}
            <strong>{quotaName(q.agent)}</strong>
            {/* The plan, unless the heading already says it. */}
            {q.account?.plan && !quotaName(q.agent).startsWith(q.account.plan) && <span className="plan">{q.account.plan}</span>}
          </div>
          {q.windows.map((w) => (
            <Bar key={w.id} w={w} inspector={inspector} />
          ))}
          {inspector && !!q.balances?.length && <small className="muted">Balance</small>}
          {q.balances?.map((b) => (
            <div key={b.id} className="limit-head balance">
              <span>{b.label}</span>
              <strong>{money(b.amount, b.currency)}</strong>
            </div>
          ))}
          {q.notice && <p className="muted small">{q.notice}</p>}
          {q.error && (
            <p className="limits-error small">{q.windows.length || (inspector && q.balances?.length) ? `Showing older numbers. ${q.error}` : q.error}</p>
          )}
          {inspector && !q.windows.length && !q.balances?.length && !q.notice && !q.error && <p className="muted small">Usage unavailable</p>}
          {q.observedAt && (
            <p className="muted small" title={q.source}>
              Checked {timeAgo(q.observedAt)}
            </p>
          )}
        </div>
      ))}
      {error && <p className="limits-error small">{error}</p>}
    </section>
  );
}
