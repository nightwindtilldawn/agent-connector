// The top bar: the app's name with Settings beside it, one usage ring per
// agent (its mark inside a ring that fills with its most-used limit, or with
// its balance against that currency's reference: no amount in the bar), and on the right only what needs the user: requests waiting,
// approvals that stopped working, limits nearly spent. The bar is read-only:
// no text cursor or selection; only its real buttons act.
//
// In the app it is also the window's title bar (titlebar.ts): Windows' own
// controls sit at its right end, its empty space moves the window, and
// everything that acts or shows a card stays clickable. Rings that don't fit
// go under "+N"; the buttons and what needs the user always stay.
import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { AgentLogo } from "./AgentLogo.tsx";
import { AGENTS, api, formatTokens, timeAgo, type FxRates, type Hooks, type QuotaReading, type QuotaWindow, type Summary } from "./api.ts";
import { resetsIn } from "./Limits.tsx";
import { convertDays, convertOn, currenciesOf, dayOf, formatMoney, rateDay, spendingByCurrency, toolbarBalance } from "./money.ts";
import { setMoneyPrefs, useMoneyPrefs } from "./moneyPrefs.ts";
import { fitCount, useTitleBar } from "./titlebar.ts";

/** What a reading is called, and whose mark it wears. */
const READING: Record<string, { name: string; mark: string; tokensOf?: string }> = {
  claude: { name: "Claude Code", mark: "claude", tokensOf: "claude" },
  codex: { name: "Codex", mark: "codex", tokensOf: "codex" },
  grok: { name: "SuperGrok", mark: "grok", tokensOf: "grok" },
  "grok-bot": { name: "SuperGrok · Bot", mark: "grok-bot" },
  deepseek: { name: "DeepSeek Harness", mark: "deepseek", tokensOf: "deepseek" },
  antigravity: { name: "Antigravity", mark: "antigravity", tokensOf: "antigravity" },
};
const ORDER = ["claude", "codex", "grok", "grok-bot", "deepseek", "antigravity"];

const level = (p: number) => (p >= 90 ? "high" : p >= 70 ? "mid" : "low");
/** The window that matters most: the fullest one (a product's share of a total doesn't count). */
const fullest = (q: QuotaReading): QuotaWindow | undefined =>
  q.windows.filter((w) => !w.id.startsWith("product:")).sort((a, b) => b.usedPercent - a.usedPercent)[0];

/** How long the pointer rests before the card opens, and how long it may wander off before it closes. */
const OPEN_MS = 250;
const CLOSE_MS = 120;

// ---- The details popover (click) ----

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

const shortDay = (day: string) => new Date(`${day}T12:00:00`).toLocaleDateString(undefined, { month: "short", day: "numeric" });
const REFERENCE_HOW = { first: "first amount seen", highest: "highest amount seen", user: "reset by you" } as const;

/** "≈ $16.40": converted at one day's ECB rate, or for a period at each day's own rate. */
function Approx({ value, to, title }: { value: number; to: string; title: string }) {
  return (
    <span className="bp-approx" title={title}>
      ≈ {formatMoney(value, to)}
    </span>
  );
}

const oneRate = (day: string) => `Approximate, at the ECB euro reference rate of ${shortDay(day)}`;
/** A period's conversion: each day at its own rate, so the title names the range, not one rate. */
function periodRates(c: { earliest: string | null; latest: string | null; rateDays: number }): string {
  if (!c.earliest || !c.latest || c.rateDays <= 1) return oneRate(c.latest ?? c.earliest ?? "");
  return `Approximate: each day converted at its own ECB euro reference rate (${c.rateDays} rates, ${shortDay(c.earliest)} to ${shortDay(c.latest)}), then added`;
}

/** One pool's line in the popover: listed now (from the reading) or kept from earlier (not reported). */
interface PoolRow {
  key?: string;
  label: string;
  currency: string;
  amount: number;
  reported: boolean;
  retired: boolean;
  seenAt?: number;
  reference?: { amount: number; setAt: number; how: "first" | "highest" | "user" };
}

function poolRows(q: QuotaReading): PoolRow[] {
  const listed: PoolRow[] = (q.balances ?? []).map((b) => ({
    key: b.key,
    label: b.label,
    currency: b.currency,
    amount: b.amount,
    reported: true,
    retired: false,
    reference: b.reference,
  }));
  const gone: PoolRow[] = (q.pools ?? []).filter((p) => !p.reported).map((p) => ({ ...p, label: p.label }));
  return [...listed, ...gone];
}

function BalancePopover({
  id,
  q,
  name,
  plan,
  mark,
  used,
  align,
  up,
  onClose,
}: {
  id: string;
  q: QuotaReading;
  name: string;
  plan?: string;
  mark: string;
  used?: number;
  align: "start" | "end";
  up: boolean;
  onClose: () => void;
}) {
  const headId = useId();
  const prefs = useMoneyPrefs();
  const [fx, setFx] = useState<FxRates | null>(null);
  const [fxError, setFxError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const balances = q.balances ?? [];
  const rows = poolRows(q);
  const toolbar = toolbarBalance(q);
  const currencies = currenciesOf(q);
  const shownCurrencies = [...new Set(rows.map((r) => r.currency))];
  const choices = toolbar?.missing && !currencies.includes(toolbar.currency) ? [toolbar.currency, ...currencies] : currencies;
  const spending = spendingByCurrency(q.decreases ?? []);
  const today = dayOf(Date.now());
  const target = prefs.to ?? toolbar?.currency ?? currencies[0];

  // Rates only when the user asked for conversion; a failure leaves every native amount as it is.
  useEffect(() => {
    if (!prefs.convert || !rows.length) return;
    let live = true;
    api
      .fx(dayOf(Date.now(), 31))
      .then((r) => live && (setFx(r), setFxError(r.error ?? null)))
      .catch((e) => live && setFxError(`Exchange rates couldn't be loaded (${(e as Error).message}).`));
    return () => {
      live = false;
    };
  }, [prefs.convert, rows.length]);

  const act = async (run: () => Promise<unknown>) => {
    setSaving(true);
    setActionError(null);
    try {
      await run();
    } catch (e) {
      setActionError((e as Error).message);
    } finally {
      setSaving(false);
    }
  };
  const rates = prefs.convert ? fx?.rates : undefined;
  const convertTargets = [...new Set([...currencies, ...Object.keys(fx?.rates[rateDay(fx.rates, today) ?? ""] ?? {})])].sort();
  const latestRateDay = fx ? rateDay(fx.rates, today) : null;

  return (
    <div id={id} role="dialog" aria-labelledby={headId} tabIndex={-1} className={`hovercard ring-popover align-${align}${up ? " up" : ""}`}>
      <div className="hc-head">
        <AgentLogo agent={mark} size={20} label={name} />
        <strong id={headId}>{name}</strong>
        {plan && <span className="plan">{plan}</span>}
        <button type="button" className="bp-close" aria-label="Close" onClick={onClose}>
          <svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true">
            <path d="M2 2l8 8M10 2l-8 8" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
          </svg>
        </button>
      </div>

      {q.windows.length > 0 && (
        <div className="hc-section">
          {q.windows.map((w) => (
            <Meter key={w.id} w={w} />
          ))}
        </div>
      )}

      {rows.length > 0 && (
        <section className="hc-section" aria-label="Balances">
          {shownCurrencies.map((c) => (
            <div key={c} className="bp-currency">
              <div className="bp-currency-head">
                <span className="bp-code">{c}</span>
                {toolbar?.currency === c && <span className="bp-tag">In toolbar</span>}
              </div>
              {rows
                .filter((b) => b.currency === c)
                .map((b, i) => {
                  const approx = rates && c !== target && b.reported ? convertOn(rates, b.amount, c, target, today) : null;
                  return (
                    <div key={b.key ?? `${b.label}-${i}`} className={`bp-pool${b.reported ? "" : " gone"}`}>
                      <div className="hc-row">
                        <span>{b.label}</span>
                        {b.reported ? <strong>{formatMoney(b.amount, c)}</strong> : <span className="bp-muted">Not reported</span>}
                      </div>
                      {!b.reported && (
                        <div className="bp-sub">
                          <span>
                            Last {formatMoney(b.amount, c)}
                            {b.seenAt ? `, ${shortDay(dayOf(b.seenAt))}` : ""}. {b.retired ? "Left out of the ring." : "Still counted in the ring's reference."}
                          </span>
                          {b.key && !b.retired && (
                            <button
                              type="button"
                              className="bp-link"
                              disabled={saving}
                              aria-label={`Stop counting ${b.label} ${c} in the ring`}
                              onClick={() => act(() => api.stopCounting(b.key!))}
                            >
                              Stop counting
                            </button>
                          )}
                        </div>
                      )}
                      {approx && (
                        <div className="bp-sub">
                          <Approx value={approx.value} to={target} title={oneRate(approx.rateDay)} />
                        </div>
                      )}
                      {b.reference && b.reported && (
                        <div className="bp-sub">
                          <span>
                            Reference {formatMoney(b.reference.amount, c)} · {REFERENCE_HOW[b.reference.how]}, {shortDay(dayOf(b.reference.setAt))}
                          </span>
                          {b.key && b.reference.amount !== b.amount && (
                            <button
                              type="button"
                              className="bp-link"
                              disabled={saving}
                              aria-label={`Reset the ${b.label} ${c} reference to ${formatMoney(b.amount, c)}`}
                              onClick={() => act(() => api.resetReference(b.key!))}
                            >
                              Reset
                            </button>
                          )}
                        </div>
                      )}
                    </div>
                  );
                })}
            </div>
          ))}
          {toolbar && !toolbar.missing && toolbar.unreported > 0 && (
            <p className="bp-note">
              The ring counts {toolbar.unreported === 1 ? "a balance" : `${toolbar.unreported} balances`} not reported now at nothing, against its reference, so
              it may show less than you have.
            </p>
          )}
          {toolbar?.missing && (
            <p className="bp-note">
              No {toolbar.currency} balance is reported now. The toolbar keeps showing {toolbar.currency} until you choose another currency.
            </p>
          )}
          {choices.length > 1 && (
            <fieldset className="bp-choice" disabled={saving}>
              <legend>Toolbar ring currency</legend>
              {choices.map((c, i) => (
                <label key={`${c}-${i}`}>
                  <input
                    type="radio"
                    name={`${id}-currency`}
                    checked={toolbar?.currency === c}
                    onChange={() => act(() => api.setToolbarCurrency(q.agent, q.account?.id ?? "", c))}
                  />
                  {c}
                  {!currencies.includes(c) && <span className="bp-muted"> (not reported now)</span>}
                </label>
              ))}
            </fieldset>
          )}
          {actionError && <p className="hc-error">{actionError}</p>}
        </section>
      )}

      {rows.length > 0 && (
        <section className="hc-section" aria-label="Observed balance decreases">
          <div className="bp-currency-head">
            <span className="bp-title">Balance decreases seen</span>
          </div>
          {spending.length === 0 && <p className="bp-note">No decrease seen yet.</p>}
          {spending.map((s) => (
            <div key={s.currency} className="bp-spend" role="group" aria-label={`Balance decreases in ${s.currency}`}>
              <span className="bp-code">{s.currency}</span>
              {(
                [
                  ["Today", s.today, today],
                  ["Last 7 days", s.week, dayOf(Date.now(), 6)],
                  ["Last 30 days", s.month, dayOf(Date.now(), 29)],
                ] as const
              ).map(([label, amount, since]) => {
                const approx = rates && s.currency !== target ? convertDays(rates, s.days, s.currency, target, since) : null;
                return (
                  <div key={label} className="hc-row">
                    <span>{label}</span>
                    <span className="bp-figures">
                      <strong>{formatMoney(amount, s.currency)}</strong>
                      {rates &&
                        s.currency !== target &&
                        amount > 0 &&
                        (approx ? <Approx value={approx.value} to={target} title={periodRates(approx)} /> : <span className="bp-muted">≈ no rate</span>)}
                    </span>
                  </div>
                );
              })}
            </div>
          ))}
          <p className="bp-note">
            How much the balances went down between checks on this computer, not a bill. Expired credits, refunds and adjustments count too, and a top-up
            between two checks hides what was spent in between.
          </p>
        </section>
      )}

      {rows.length > 0 && (
        <section className="hc-section" aria-label="Approximate conversion">
          <label className="bp-toggle">
            <input type="checkbox" checked={prefs.convert} onChange={(e) => setMoneyPrefs({ convert: e.target.checked })} />
            Show approximate amounts in
            <select
              value={target}
              disabled={!prefs.convert}
              aria-label="Currency for approximate amounts"
              onChange={(e) => setMoneyPrefs({ to: e.target.value })}
            >
              {(convertTargets.includes(target) ? convertTargets : [target, ...convertTargets]).map((c) => (
                <option key={c} value={c}>
                  {c}
                </option>
              ))}
            </select>
          </label>
          {prefs.convert && (
            <p className="bp-note">
              {fxError
                ? `${fxError} Amounts stay in their own currencies.`
                : fx
                  ? `≈ figures are estimates from the ${fx.source}. A balance uses the latest rate${latestRateDay ? ` (${shortDay(latestRateDay)})` : ""}; a period's decreases are converted day by day, each at its own day's rate, then added. Amounts in different currencies are never added together.`
                  : "Loading exchange rates…"}
            </p>
          )}
        </section>
      )}

      {q.balanceRecordError && <p className="hc-error">{q.balanceRecordError}</p>}
      {!!q.otherSignIns && (
        <p className="bp-note">
          References and decreases are kept per sign-in. History from {q.otherSignIns === 1 ? "an earlier sign-in" : `${q.otherSignIns} earlier sign-ins`} isn't
          included: a new sign-in can't be confirmed to be the same account.
        </p>
      )}
      {q.error && <p className="hc-error">{q.windows.length || balances.length ? `Showing older numbers. ${q.error}` : q.error}</p>}
      <div className="hc-foot">
        {used !== undefined && (
          <span>
            Today <strong>{formatTokens(used)}</strong> tokens
          </span>
        )}
        {q.observedAt ? (
          <span className="hc-muted" title={`${new Date(q.observedAt).toLocaleString()}${q.source ? ` · ${q.source}` : ""}`}>
            Checked {timeAgo(q.observedAt)}
          </span>
        ) : (
          <span className="hc-muted">Not checked yet</span>
        )}
      </div>
    </div>
  );
}

// ---- One ring ----

/** The one-line summary the tooltip shows, and screen readers hear as the ring's description. */
function summaryOf(q: QuotaReading, top: QuotaWindow | undefined): string[] {
  const lines: string[] = [];
  if (top) lines.push(`${top.name}: ${Math.round(top.usedPercent)}% used${top.resetAt ? `, resets ${resetsIn(top.resetAt)}` : ""}`);
  const t = toolbarBalance(q);
  if (t) {
    lines.push(
      t.missing
        ? `${t.currency}: no balance reported now`
        : `${t.currency}: ${formatMoney(t.amount, t.currency)} left${t.ratio === null ? "" : ` · ${Math.round(t.ratio * 100)}% of reference`}`,
    );
    const others = currenciesOf(q).filter((c) => c !== t.currency).length;
    if (others) lines.push(`${others} more ${others === 1 ? "currency" : "currencies"}`);
  }
  if (q.error) lines.push("Showing older numbers");
  return lines;
}

function Ring({ q, today }: { q: QuotaReading; today: Summary | null }) {
  const info = READING[q.agent] ?? { name: AGENTS[q.agent]?.name ?? q.agent, mark: q.agent };
  const top = fullest(q);
  const money = top ? null : toolbarBalance(q);
  const used = info.tokensOf ? today?.byAgent.find((a) => a.agent === info.tokensOf)?.total : undefined;
  const plan = q.account?.plan && !info.name.startsWith(q.account.plan) ? q.account.plan : undefined;

  // The tooltip opens after a short rest (hover or keyboard focus) and closes
  // on leave, blur or Escape. A click opens the details instead.
  const [tip, setTip] = useState(false);
  const [open, setOpen] = useState(false);
  const [align, setAlign] = useState<"start" | "end">("start");
  const [up, setUp] = useState(false);
  const timer = useRef<number | undefined>(undefined);
  const wrap = useRef<HTMLSpanElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const tipId = useId();
  const popId = useId();
  const later = (to: boolean, ms: number) => {
    clearTimeout(timer.current);
    timer.current = window.setTimeout(() => setTip(to), ms);
  };
  useEffect(() => () => clearTimeout(timer.current), []);
  useEffect(() => {
    if (!tip && !open) return;
    const esc = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      setTip(false);
      if (open) {
        setOpen(false);
        button.current?.focus({ preventScroll: true });
      }
    };
    const away = (e: PointerEvent) => open && wrap.current && !wrap.current.contains(e.target as Node) && setOpen(false);
    document.addEventListener("keydown", esc);
    document.addEventListener("pointerdown", away);
    return () => {
      document.removeEventListener("keydown", esc);
      document.removeEventListener("pointerdown", away);
    };
  }, [tip, open]);
  // Focus moves into the details when they open, so the keyboard can reach them.
  useEffect(() => {
    if (open) wrap.current?.querySelector<HTMLElement>(".ring-popover")?.focus({ preventScroll: true });
  }, [open]);
  // Keep the card on screen: toward the left when it would spill off the right,
  // upward when it would run off the bottom but fits above (a ring low in the "+N" list).
  useLayoutEffect(() => {
    if ((!tip && !open) || !wrap.current) return;
    const card = wrap.current.querySelector<HTMLElement>(open ? ".ring-popover" : ".ring-tip");
    if (!card) return;
    const r = wrap.current.getBoundingClientRect();
    setAlign(r.left + card.offsetWidth + 12 > window.innerWidth ? "end" : "start");
    setUp(r.bottom + card.offsetHeight + 12 > window.innerHeight && r.top - card.offsetHeight - 12 > 0);
  }, [tip, open]);

  const size = 30;
  const radius = 13;
  const c = 2 * Math.PI * radius;
  const pct = top ? Math.min(100, Math.max(0, top.usedPercent)) : money?.ratio != null ? money.ratio * 100 : 0;
  const drawn = !!top || !!money;
  const lines = summaryOf(q, top);
  return (
    <span
      ref={wrap}
      className="ring"
      onMouseEnter={() => !open && later(true, OPEN_MS)}
      onMouseLeave={() => later(false, CLOSE_MS)}
      onBlur={(e) => {
        if (wrap.current?.contains(e.relatedTarget as Node)) return;
        later(false, 0);
        setOpen(false);
      }}
    >
      <button
        ref={button}
        type="button"
        className="ring-hit"
        aria-label={`${info.name}${plan ? ` (${plan})` : ""} usage`}
        aria-describedby={tipId}
        aria-expanded={open}
        aria-controls={open ? popId : undefined}
        onFocus={() => !open && later(true, 0)}
        // A click opens the details; it doesn't leave a focus ring behind.
        onMouseDown={(e) => e.preventDefault()}
        onClick={() => {
          clearTimeout(timer.current);
          setTip(false);
          setOpen(!open);
        }}
      >
        <span className="ring-art" style={{ width: size, height: size }}>
          {drawn && (
            <svg width={size} height={size} viewBox={`0 0 ${size} ${size}`} aria-hidden="true">
              <circle cx={size / 2} cy={size / 2} r={radius} className={`ring-track${money && (money.missing || money.ratio === null) ? " unknown" : ""}`} />
              {(top || (money && money.ratio !== null)) && (
                <circle
                  cx={size / 2}
                  cy={size / 2}
                  r={radius}
                  className={`ring-fill ${top ? level(pct) : "balance"}`}
                  strokeDasharray={`${(pct / 100) * c} ${c}`}
                  transform={`rotate(-90 ${size / 2} ${size / 2})`}
                />
              )}
            </svg>
          )}
          <AgentLogo agent={info.mark} size={drawn ? 16 : 20} label={info.name} />
        </span>
        {/* Usage windows keep their percentage; a balance stays in the tooltip and details. */}
        {top && (
          <span className={`ring-value ${level(pct)}`} aria-hidden="true">
            {Math.round(pct)}%
          </span>
        )}
      </button>
      <span id={tipId} role="tooltip" className={`ring-tip align-${align}${up ? " up" : ""}`} hidden={!tip || open}>
        <strong>{info.name}</strong>
        {lines.map((l) => (
          <span key={l}>{l}</span>
        ))}
        <span className="ring-tip-hint">Click or press Enter for details</span>
      </span>
      {open && (
        <BalancePopover
          id={popId}
          q={q}
          name={info.name}
          plan={plan}
          mark={info.mark}
          used={used}
          align={align}
          up={up}
          onClose={() => {
            setOpen(false);
            button.current?.focus({ preventScroll: true });
          }}
        />
      )}
    </span>
  );
}

// ---- The rings, and those that don't fit ----

/** Empty title bar kept beside the rings, so the window can always be dragged by it (the app only). */
const DRAG_ROOM = 48;

/**
 * One ring per reading, in order, as many as fit; the rest under a "+N"
 * button that lists them with their hover cards. Measured, not clipped: a
 * ring's card opens below the bar and must not be cut off. Nothing here knows
 * how many providers there are or how wide they draw: every ring, the gap
 * between them (styles.css) and the "+N" button are measured as drawn; a ring
 * not drawn yet counts as wide as the average one that was.
 */
function RingRow({ shown, today, keep = 0 }: { shown: QuotaReading[]; today: Summary | null; keep?: number }) {
  const box = useRef<HTMLDivElement>(null);
  const widths = useRef(new Map<string, number>());
  const moreWidth = useRef(0);
  const [count, setCount] = useState(shown.length);
  const [space, setSpace] = useState({ room: 0, gap: 0 });
  useLayoutEffect(() => {
    const el = box.current;
    if (!el) return;
    const measure = () => {
      const style = getComputedStyle(el);
      setSpace({ room: el.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight), gap: parseFloat(style.columnGap) || 0 });
    };
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    measure();
    return () => ro.disconnect();
  }, []);
  useLayoutEffect(() => {
    const el = box.current;
    if (!el || space.room <= 0) return;
    for (const ring of el.querySelectorAll<HTMLElement>(":scope > [data-agent]")) widths.current.set(ring.dataset.agent!, ring.offsetWidth);
    const more = el.querySelector<HTMLElement>(":scope > .rings-more");
    if (more) moreWidth.current = more.offsetWidth;
    const known = [...widths.current.values()];
    const typical = known.length ? known.reduce((s, w) => s + w, 0) / known.length : 0;
    const fit = fitCount(
      shown.map((q) => widths.current.get(q.agent) ?? typical),
      space.room - keep,
      space.gap,
      // Before "+N" was ever drawn, room for about half a ring.
      moreWidth.current || typical / 2,
    );
    if (fit !== count) setCount(fit);
  });
  const rest = shown.slice(count);
  return (
    <div className="rings" role="group" aria-label="Plan limits" ref={box}>
      {shown.slice(0, count).map((q) => (
        <span key={q.agent} data-agent={q.agent} className="ring-slot">
          <Ring q={q} today={today} />
        </span>
      ))}
      {rest.length > 0 && <MoreRings rest={rest} today={today} />}
    </div>
  );
}

function MoreRings({ rest, today }: { rest: QuotaReading[]; today: Summary | null }) {
  const [open, setOpen] = useState(false);
  const wrap = useRef<HTMLSpanElement>(null);
  const menuId = useId();
  useEffect(() => {
    if (!open) return;
    const away = (e: PointerEvent) => wrap.current && !wrap.current.contains(e.target as Node) && setOpen(false);
    const esc = (e: KeyboardEvent) => e.key === "Escape" && setOpen(false);
    document.addEventListener("pointerdown", away);
    document.addEventListener("keydown", esc);
    return () => {
      document.removeEventListener("pointerdown", away);
      document.removeEventListener("keydown", esc);
    };
  }, [open]);
  const names = rest.map((q) => READING[q.agent]?.name ?? AGENTS[q.agent]?.name ?? q.agent).join(", ");
  return (
    <span className="rings-more" ref={wrap}>
      <button
        className="rings-more-button"
        aria-expanded={open}
        aria-controls={open ? menuId : undefined}
        aria-label={`${rest.length} more plan limits: ${names}`}
        title={names}
        onClick={() => setOpen(!open)}
      >
        +{rest.length}
      </button>
      {open && (
        <div
          className="rings-more-menu"
          id={menuId}
          role="group"
          aria-label="More plan limits"
          // As many rows as the window has room for, then another column: never cut off, never a scroll box that would clip the cards.
          style={{ gridTemplateRows: `repeat(${Math.max(1, Math.min(rest.length, Math.floor((window.innerHeight - 64) / 40)))}, auto)` }}
        >
          {rest.map((q) => (
            <Ring key={q.agent} q={q} today={today} />
          ))}
        </div>
      )}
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
  onOpenMessages,
  messagesOpen = false,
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
  onOpenMessages?: () => void;
  messagesOpen?: boolean;
}) {
  // In the app this bar is the window's title bar (titlebar.ts): Windows' controls sit at its right end.
  const titleBar = useTitleBar();
  const shown = quotas
    .filter((q) => q.windows.length || q.balances?.length || q.pools?.length)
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
    <header className={`topbar${titleBar ? " titlebar" : ""}`}>
      <div className="topbar-left">
        <span className="brand">Agent Connector</span>
        {onOpenMessages && (
          <button
            className={`icon-button${messagesOpen ? " on" : ""}`}
            aria-label="Messages"
            title="Messages"
            aria-pressed={messagesOpen}
            onClick={onOpenMessages}
          >
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinejoin="round" aria-hidden="true">
              <path d="M3 4h18v13H9l-6 4z" />
              <path d="M7 9h10M7 12h7" />
            </svg>
          </button>
        )}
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
        <RingRow shown={shown} today={today} keep={titleBar ? DRAG_ROOM : 0} />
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
