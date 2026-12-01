// The top bar: the app's name with Settings beside it, one usage ring per
// agent (its mark inside a ring that fills with its most-used limit, or its
// balance), and on the right only what needs the user: requests waiting,
// approvals that stopped working, limits nearly spent. The bar is read-only:
// no text cursor or selection; only its real buttons act.
import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { AgentLogo } from "./AgentLogo.tsx";
import { AGENTS, formatTokens, timeAgo, type Hooks, type QuotaReading, type QuotaWindow, type Summary } from "./api.ts";
import { money, resetsIn } from "./Limits.tsx";

/** What a reading is called, and whose mark it wears. */
const READING: Record<string, { name: string; mark: string; tokensOf?: string }> = {
  claude: { name: "Claude Code", mark: "claude", tokensOf: "claude" },
  codex: { name: "Codex", mark: "codex", tokensOf: "codex" },
  grok: { name: "SuperGrok", mark: "grok", tokensOf: "grok" },
  "grok-bot": { name: "SuperGrok · Bot", mark: "grok-bot" },
  deepseek: { name: "DeepSeek Harness", mark: "deepseek", tokensOf: "deepseek" },
};
const ORDER = ["claude", "codex", "grok", "grok-bot", "deepseek"];

const level = (p: number) => (p >= 90 ? "high" : p >= 70 ? "mid" : "low");
/** The window that matters most: the fullest one (a product's share of a total doesn't count). */
const fullest = (q: QuotaReading): QuotaWindow | undefined =>
  q.windows.filter((w) => !w.id.startsWith("product:")).sort((a, b) => b.usedPercent - a.usedPercent)[0];

/** How long the pointer rests before the card opens, and how long it may wander off before it closes. */
const OPEN_MS = 250;
const CLOSE_MS = 120;

// ---- The hover card ----

function Meter({ w }: { w: QuotaWindow }) {
  const pct = Math.min(100, Math.max(0, w.usedPercent));
  const part = w.id.startsWith("product:");
  return (
    <div className={`hc-limit ${part ? "part" : ""}`}>
      <div className="hc-limit-head">
        <span>{part ? `of which ${w.name.replace(/^of which /i, "")}` : w.name}</span>
        <strong className={level(pct)}>{Math.round(pct)}%</strong>
      </div>
      {!part && (
        <div className="meter" aria-hidden="true">
          <span className={level(pct)} style={{ width: `${pct}%` }} />
        </div>
      )}
      {w.resetAt && !part && (
        <div className="hc-muted" title={new Date(w.resetAt).toLocaleString()}>
          Resets {resetsIn(w.resetAt)}
        </div>
      )}
    </div>
  );
}

function HoverCard({
  id,
  q,
  name,
  plan,
  mark,
  used,
  align,
}: {
  id: string;
  q: QuotaReading;
  name: string;
  plan?: string;
  mark: string;
  used?: number;
  align: "start" | "end";
}) {
  return (
    <div id={id} role="tooltip" className={`hovercard align-${align}`}>
      <div className="hc-head">
        <AgentLogo agent={mark} size={20} label={name} />
        <strong>{name}</strong>
        {plan && <span className="plan">{plan}</span>}
      </div>
      {q.windows.length > 0 && (
        <div className="hc-section">
          {q.windows.map((w) => (
            <Meter key={w.id} w={w} />
          ))}
        </div>
      )}
      {!!q.balances?.length && (
        <div className="hc-section">
          {q.balances.map((b) => (
            <div key={b.id} className="hc-row">
              <span>{b.label}</span>
              <strong>{money(b.amount, b.currency)}</strong>
            </div>
          ))}
        </div>
      )}
      {q.error && <p className="hc-error">{q.windows.length || q.balances?.length ? `Showing older numbers. ${q.error}` : q.error}</p>}
      <div className="hc-foot">
        {used !== undefined && (
          <span>
            Today <strong>{formatTokens(used)}</strong> tokens
          </span>
        )}
        {q.observedAt && <span className="hc-muted">Checked {timeAgo(q.observedAt)}</span>}
      </div>
    </div>
  );
}

// ---- One ring ----

function Ring({ q, today }: { q: QuotaReading; today: Summary | null }) {
  const info = READING[q.agent] ?? { name: AGENTS[q.agent]?.name ?? q.agent, mark: q.agent };
  const top = fullest(q);
  const balance = q.balances?.find((b) => b.amount > 0) ?? q.balances?.[0];
  const used = info.tokensOf ? today?.byAgent.find((a) => a.agent === info.tokensOf)?.total : undefined;
  const plan = q.account?.plan && !info.name.startsWith(q.account.plan) ? q.account.plan : undefined;
  const value = top ? `${Math.round(top.usedPercent)}%` : balance ? money(balance.amount, balance.currency) : "–";

  // Opens after a short rest (hover or keyboard focus), stays while the pointer
  // moves onto the card, closes on leave, blur or Escape.
  const [open, setOpen] = useState(false);
  const [align, setAlign] = useState<"start" | "end">("start");
  const timer = useRef<number | undefined>(undefined);
  const wrap = useRef<HTMLSpanElement>(null);
  const tipId = useId();
  const later = (to: boolean, ms: number) => {
    clearTimeout(timer.current);
    timer.current = window.setTimeout(() => setOpen(to), ms);
  };
  useEffect(() => () => clearTimeout(timer.current), []);
  useEffect(() => {
    if (!open) return;
    const esc = (e: KeyboardEvent) => e.key === "Escape" && setOpen(false);
    document.addEventListener("keydown", esc);
    return () => document.removeEventListener("keydown", esc);
  }, [open]);
  // Keep the card on screen: open toward the left when it would spill off the right.
  useLayoutEffect(() => {
    if (!open || !wrap.current) return;
    const card = wrap.current.querySelector<HTMLElement>(".hovercard");
    if (!card) return;
    const r = wrap.current.getBoundingClientRect();
    setAlign(r.left + card.offsetWidth + 12 > window.innerWidth ? "end" : "start");
  }, [open]);

  const size = 30;
  const radius = 13;
  const c = 2 * Math.PI * radius;
  const pct = top ? Math.min(100, Math.max(0, top.usedPercent)) : 0;
  return (
    <span
      ref={wrap}
      className="ring"
      tabIndex={0}
      aria-label={`${info.name}${plan ? ` (${plan})` : ""}: ${top ? `${value} of ${top.name} used` : value}`}
      aria-describedby={open ? tipId : undefined}
      onMouseEnter={() => later(true, OPEN_MS)}
      onMouseLeave={() => later(false, CLOSE_MS)}
      onFocus={() => later(true, 0)}
      // A click is not an action here: no focus, no selection.
      onMouseDown={(e) => e.preventDefault()}
      onBlur={() => later(false, 0)}
    >
      <span className="ring-art" style={{ width: size, height: size }}>
        {top && (
          <svg width={size} height={size} viewBox={`0 0 ${size} ${size}`} aria-hidden="true">
            <circle cx={size / 2} cy={size / 2} r={radius} className="ring-track" />
            <circle
              cx={size / 2}
              cy={size / 2}
              r={radius}
              className={`ring-fill ${level(pct)}`}
              strokeDasharray={`${(pct / 100) * c} ${c}`}
              transform={`rotate(-90 ${size / 2} ${size / 2})`}
            />
          </svg>
        )}
        <AgentLogo agent={info.mark} size={top ? 16 : 20} label={info.name} />
      </span>
      <span className={`ring-value ${top ? level(pct) : ""}`} aria-hidden="true">
        {value}
      </span>
      {open && <HoverCard id={tipId} q={q} name={info.name} plan={plan} mark={info.mark} used={used} align={align} />}
    </span>
  );
}

// ---- The bar ----

export function TopBar({
  quotas,
  today,
  waiting,
  onJumpToWaiting,
  hooks,
  onOpenSettings,
  onOpenStats,
  statsOpen = false,
}: {
  quotas: QuotaReading[];
  today: Summary | null;
  waiting: number;
  onJumpToWaiting: () => void;
  hooks: Hooks | null;
  /** Opens Settings, on a given category when one is named. */
  onOpenSettings: (section?: "general" | "conversations" | "agents") => void;
  /** Opens the Statistics page in place of the conversation. */
  onOpenStats?: () => void;
  statsOpen?: boolean;
}) {
  const shown = quotas
    .filter((q) => q.windows.length || q.balances?.length)
    .sort((a, b) => (ORDER.indexOf(a.agent) + 1 || 99) - (ORDER.indexOf(b.agent) + 1 || 99));
  // Limits nearly spent: worth a look before work stops.
  const nearly = shown.filter((q) => (fullest(q)?.usedPercent ?? 0) >= 90);
  const HOOK_NAMES = { claude: "Claude Code", codex: "Codex" } as const;
  const hookTrouble =
    (Object.keys(HOOK_NAMES) as Array<keyof typeof HOOK_NAMES>)
      .map((a) => {
        const h = hooks?.[a];
        return h?.error
          ? `${HOOK_NAMES[a]} approvals: settings can't be read`
          : h?.installed && h.outdated
            ? `${HOOK_NAMES[a]} approvals need an update`
            : null;
      })
      .find(Boolean) ??
    (hooks?.codex?.installed && (hooks.codex.trust === "untrusted" || hooks.codex.trust === "modified")
      ? "Codex isn't running the approval hook: trust it in Codex"
      : null);
  return (
    <header className="topbar">
      <div className="topbar-left">
        <span className="brand">Agent Connector</span>
        {onOpenStats && (
          <button className={`icon-button${statsOpen ? " on" : ""}`} onClick={onOpenStats} aria-label="Statistics" aria-pressed={statsOpen} title="Statistics">
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true">
              <path d="M5 20V12M12 20V5M19 20v-9" />
            </svg>
          </button>
        )}
        <button className="icon-button" onClick={() => onOpenSettings()} aria-label="Settings" title="Settings">
          <svg
            width="16"
            height="16"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true"
          >
            <circle cx="12" cy="12" r="3" />
            <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06A1.65 1.65 0 0 0 4.68 15a1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06A1.65 1.65 0 0 0 9 4.68a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06A1.65 1.65 0 0 0 19.4 9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z" />
          </svg>
        </button>
        <div className="rings" role="group" aria-label="Plan limits">
          {shown.map((q) => (
            <Ring key={q.agent} q={q} today={today} />
          ))}
        </div>
      </div>
      {/* Only what needs the user. */}
      <div className="topbar-attention" aria-live="polite">
        {nearly.map((q) => (
          <span key={q.agent} className="attention-chip warn">
            {READING[q.agent]?.name ?? q.agent}: {Math.round(fullest(q)!.usedPercent)}% used
          </span>
        ))}
        {hookTrouble && (
          <button className="attention-chip warn" onClick={() => onOpenSettings("agents")}>
            {hookTrouble}
          </button>
        )}
        {waiting > 0 && (
          <button className="attention-chip urgent" onClick={onJumpToWaiting}>
            <span className="pulse" aria-hidden="true" /> {waiting} waiting for you
          </button>
        )}
      </div>
    </header>
  );
}
