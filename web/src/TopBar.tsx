// The top bar: the app's name with Messages, Statistics and Settings beside it, one
// usage indicator per agent (its mark inside a ring, then a percentage: what's
// remaining of its most limiting plan limit or prepaid balance, or "—" when
// nothing is measured; no amount in the bar; ring.ts decides what's shown), and
// on the right only what needs the user: requests waiting,
// approvals that stopped working, limits nearly spent. The bar is read-only:
// no text cursor or selection; only its real buttons act.
//
// In the app it is also the window's title bar (titlebar.ts): Windows' own
// controls sit at its right end, its empty space moves the window, and
// everything that acts or shows a card stays clickable. Rings that don't fit
// go under "+N"; the buttons and what needs the user always stay.
import { createContext, useContext, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { Button } from "./ui/index.ts";
import { AgentLogo } from "./AgentLogo.tsx";
import { limitLevel, quotaName, resetsIn } from "./activity.ts";
import { AGENTS, api, formatTokens, timeAgo, type FxRates, type Hooks, type QuotaReading, type QuotaWindow, type Summary } from "./api.ts";
import { convertDays, convertOn, currenciesOf, dayOf, formatMoney, rateDay, spendingByCurrency, toolbarBalance } from "./money.ts";
import { setMoneyPrefs, useMoneyPrefs } from "./moneyPrefs.ts";
import { arcOf, percentText, remainingOf, RING, RING_RADIUS, ringOf, ringPercent, ringReadings, ringSummary, worstLevel } from "./ring.ts";
import { fitCount, useTitleBar } from "./titlebar.ts";
import type { WaitingRow } from "./waiting.ts";

/** How long the pointer rests before the card opens, and how long it may wander off before it closes. */
const OPEN_MS = 250;
const CLOSE_MS = 120;
const OpenUsage = createContext<((source: string) => void) | undefined>(undefined);

// ---- The details popover (click) ----

/** One plan limit in the details: what's remaining (as the ring shows it), with what's used and the reset beneath. */
function Meter({ w, inRing }: { w: QuotaWindow; inRing: boolean }) {
  const used = Math.min(100, Math.max(0, w.usedPercent));
  const left = remainingOf(w);
  const part = w.id.startsWith("product:");
  return (
    <div className={`hc-limit ${part ? "part" : ""}`}>
      <div className="hc-limit-head">
        <span>
          {part ? `of which ${w.name.replace(/^of which /i, "")}` : w.name}
          {inRing && <span className="bp-tag">In ring</span>}
        </span>
        {/* A product's share of the total is a share of use, not a limit of its own. */}
        <strong className={part ? undefined : limitLevel(used)}>{part ? `${percentText(used)} of shared credits` : `${percentText(left)} remaining`}</strong>
      </div>
      {!part && (
        <div className="meter" aria-hidden="true">
          <span className={limitLevel(used)} style={{ width: `${left}%` }} />
        </div>
      )}
      {!part && (
        <div className="hc-muted" title={w.resetAt ? new Date(w.resetAt).toLocaleString() : undefined}>
          {percentText(used)} used{w.resetAt ? ` · resets ${resetsIn(w.resetAt)}` : " · reset time unknown"}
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
  used,
  align,
  up,
  onClose,
}: {
  id: string;
  q: QuotaReading;
  name: string;
  plan?: string;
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
  const openUsage = useContext(OpenUsage);
  const rows = poolRows(q);
  const toolbar = toolbarBalance(q);
  const currencies = currenciesOf(q);
  const shownCurrencies = [...new Set(rows.map((r) => r.currency))];
  const choices = toolbar?.missing && !currencies.includes(toolbar.currency) ? [toolbar.currency, ...currencies] : currencies;
  const spending = spendingByCurrency(q.decreases ?? []);
  const today = dayOf(Date.now());
  const target = prefs.to ?? toolbar?.currency ?? currencies[0];
  const ring = ringOf(q);
  const legend =
    ring.kind === "unmeasured" && ring.why === "none" && q.lastUsedPercent == null
      ? (q.notice ?? "Usage unavailable. No limit or balance was reported.")
      : ringSummary(q).legend;

  // Rates only when the user asked for conversion; a failure leaves every native amount as it is.
  useEffect(() => {
    if (!prefs.convert || !rows.length) return;
    let live = true;
    api
      .fx(dayOf(Date.now(), 31))
      .then((r) => {
        if (!live) return;
        setFx(r);
        setFxError(r.error ?? null);
      })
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
        <AgentLogo agent={q.agent} size={20} label={name} />
        <strong id={headId}>{name}</strong>
        {plan && <span className="plan">{plan}</span>}
        <button type="button" className="bp-close" aria-label="Close" onClick={onClose}>
          <svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true">
            <path d="M2 2l8 8M10 2l-8 8" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
          </svg>
        </button>
      </div>

      <p className="bp-note ring-legend">{legend}</p>
      {q.agent === "grok-acp" && openUsage && (
        <Button
          size="sm"
          onClick={() => {
            onClose();
            openUsage(q.agent);
          }}
        >
          View Cursor usage
        </Button>
      )}

      {q.windows.length > 0 && (
        <section className="hc-section" aria-label="Plan limits">
          <div className="bp-currency-head">
            <span className="bp-title">Plan limits</span>
          </div>
          {q.windows.map((w) => (
            <Meter key={w.id} w={w} inRing={ring.kind === "limit" && ring.window.id === w.id} />
          ))}
        </section>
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
            {q.freshUntil !== undefined ? q.source + " · " : "Checked "}
            {timeAgo(q.observedAt)}
          </span>
        ) : (
          <span className="hc-muted">Not checked yet</span>
        )}
      </div>
    </div>
  );
}

// ---- One ring ----

function Ring({ q, today }: { q: QuotaReading; today: Summary | null }) {
  const name = quotaName(q.agent);
  // Today's tokens, for an agent that reports any.
  const reportsTokens = AGENTS[q.agent] && AGENTS[q.agent].tokens !== false;
  const used = reportsTokens ? today?.byAgent.find((a) => a.agent === q.agent)?.total : undefined;
  const plan = q.account?.plan && !name.startsWith(q.account.plan) ? q.account.plan : undefined;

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

  // Every provider's ring is drawn the same way (ring.ts RING): only what fills it differs.
  const state = ringOf(q);
  const { lines } = ringSummary(q);
  const mid = RING.size / 2;
  const circumference = 2 * Math.PI * RING_RADIUS;
  const arc = arcOf(state);
  const measured = state.kind !== "unmeasured";
  const tone = state.kind === "limit" ? state.level : state.kind === "balance" ? "balance" : "none";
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
        aria-label={`${name}${plan ? ` (${plan})` : ""} usage`}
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
        <span className="ring-art" style={{ width: RING.size, height: RING.size }}>
          <svg width={RING.size} height={RING.size} viewBox={`0 0 ${RING.size} ${RING.size}`} aria-hidden="true">
            <circle cx={mid} cy={mid} r={RING_RADIUS} strokeWidth={RING.stroke} className={`ring-track${measured ? "" : " unknown"}`} />
            {arc > 0 && (
              <circle
                cx={mid}
                cy={mid}
                r={RING_RADIUS}
                strokeWidth={RING.stroke}
                className={`ring-fill ${tone}`}
                strokeDasharray={`${arc} ${circumference}`}
                // From 12 o'clock, clockwise.
                transform={`rotate(-90 ${mid} ${mid})`}
              />
            )}
          </svg>
          <AgentLogo agent={q.agent} size={RING.mark} label={name} />
        </span>
        {/* What's remaining, or "—": every indicator has one, as wide at "—" as at "100%". Amounts stay in the tooltip and details. */}
        <span className={`ring-value ${tone}`} aria-hidden="true">
          <span className="ring-value-room">100%</span>
          <span>{ringPercent(state)}</span>
        </span>
      </button>
      <span id={tipId} role="tooltip" className={`ring-tip align-${align}${up ? " up" : ""}`} hidden={!tip || open}>
        <strong className="ring-tip-head">
          {name}
          {plan && <span className="ring-tip-plan"> · {plan}</span>}
        </strong>
        {lines.map((l, i) => (
          // The last line is how fresh the numbers are.
          <span key={l} className={`ring-tip-line${i === lines.length - 1 ? " fresh" : ""}`}>
            {l}
          </span>
        ))}
      </span>
      {open && (
        <BalancePopover
          id={popId}
          q={q}
          name={name}
          plan={plan}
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
  const button = useRef<HTMLButtonElement>(null);
  const menuId = useId();
  useEffect(() => {
    if (!open) return;
    const away = (e: PointerEvent) => wrap.current && !wrap.current.contains(e.target as Node) && setOpen(false);
    // Escape closes one layer at a time: inside a ring's open details it's that ring's
    // (it closes them and focuses its ring); otherwise the list closes and "+N" gets focus.
    // An Escape meant for something outside (focus elsewhere in the bar) is left alone.
    const esc = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || (e.target instanceof Element && e.target.closest(".ring-popover"))) return;
      if (e.target !== document.body && !wrap.current?.contains(e.target as Node)) return;
      setOpen(false);
      button.current?.focus({ preventScroll: true });
    };
    document.addEventListener("pointerdown", away);
    document.addEventListener("keydown", esc);
    return () => {
      document.removeEventListener("pointerdown", away);
      document.removeEventListener("keydown", esc);
    };
  }, [open]);
  // A ring near its limit stays visible when it's hidden here: "+N" takes its colour and names it.
  const worst = worstLevel(rest);
  const near = rest
    .map((q) => ({ q, s: ringOf(q) }))
    .filter(({ s }) => s.kind === "limit" && s.level !== "low")
    .map(({ q, s }) => `${quotaName(q.agent)} ${ringPercent(s)} remaining`);
  const label = `${rest.length} more plan limits: ${rest.map((q) => quotaName(q.agent)).join(", ")}${near.length ? `. Near the limit: ${near.join(", ")}` : ""}`;
  return (
    <span
      className="rings-more"
      ref={wrap}
      // Like the waiting list and a ring's details, the list closes when the keyboard leaves it.
      onBlur={(e) => e.relatedTarget && !wrap.current?.contains(e.relatedTarget as Node) && setOpen(false)}
    >
      <button
        ref={button}
        type="button"
        className={`rings-more-button ${worst}`}
        aria-expanded={open}
        aria-controls={open ? menuId : undefined}
        aria-label={label}
        title={label}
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

// ---- What needs the user ----

/** Attention in the bar: something to do (warning) or something broken (danger). */
type Severity = "warning" | "danger";

/** A bell for something to do, a triangle for something broken: the colour is never the only cue. */
function AttentionIcon({ severity }: { severity: Severity }) {
  return (
    <svg
      width="14"
      height="14"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      {severity === "danger" ? (
        <>
          <path d="M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0z" />
          <path d="M12 9v4M12 17h.01" />
        </>
      ) : (
        <>
          <path d="M6 8a6 6 0 0 1 12 0c0 7 3 9 3 9H3s3-2 3-9" />
          <path d="M10.3 21a1.94 1.94 0 0 0 3.4 0" />
        </>
      )}
    </svg>
  );
}

/**
 * "2 waiting": a compact button that opens the list of what waits, most
 * urgent first (the strip's rows: the session's title and what it waits on,
 * never a tool's input). Choosing one opens it in the workbench. Escape or a
 * click elsewhere closes the list; Escape gives focus back to the button.
 */
function WaitingButton({ rows, onOpen }: { rows: WaitingRow[]; onOpen: (key: string) => void }) {
  const [open, setOpen] = useState(false);
  const wrap = useRef<HTMLSpanElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const listId = useId();
  const headId = useId();
  useEffect(() => {
    if (!open) return;
    const away = (e: PointerEvent) => wrap.current && !wrap.current.contains(e.target as Node) && setOpen(false);
    const esc = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      setOpen(false);
      button.current?.focus({ preventScroll: true });
    };
    document.addEventListener("pointerdown", away);
    document.addEventListener("keydown", esc);
    // The keyboard lands on the most urgent one.
    wrap.current?.querySelector<HTMLElement>(".waiting-row")?.focus({ preventScroll: true });
    return () => {
      document.removeEventListener("pointerdown", away);
      document.removeEventListener("keydown", esc);
    };
  }, [open]);
  const n = rows.length;
  return (
    <span
      className="waiting"
      ref={wrap}
      // Like a ring's details, the list closes when the keyboard leaves it.
      onBlur={(e) => !wrap.current?.contains(e.relatedTarget as Node) && setOpen(false)}
    >
      <button
        ref={button}
        type="button"
        className="attention warning"
        aria-expanded={open}
        aria-controls={open ? listId : undefined}
        aria-label={`${n} waiting for you`}
        onClick={() => setOpen(!open)}
      >
        <AttentionIcon severity="warning" />
        {n} waiting
      </button>
      {open && (
        <div id={listId} role="dialog" aria-labelledby={headId} className="hovercard waiting-popover align-end">
          <strong id={headId} className="waiting-head">
            Waiting for you
          </strong>
          <ul className="waiting-list">
            {rows.map((r) => (
              <li key={r.key}>
                <button
                  type="button"
                  className="waiting-row"
                  onClick={() => {
                    setOpen(false);
                    onOpen(r.key);
                  }}
                >
                  <AgentLogo agent={r.agent} size={16} label={AGENTS[r.agent]?.name ?? r.agent} />
                  <span className="waiting-text">
                    <span className="waiting-title">{r.title}</span>
                    <span className="waiting-what">{r.what}</span>
                  </span>
                </button>
              </li>
            ))}
          </ul>
        </div>
      )}
    </span>
  );
}

// ---- The bar ----

export function TopBar({
  quotas,
  onOpenUsage,
  today,
  waiting,
  onOpenWaiting,
  hooks,
  onOpenSettings,
  onOpenStats,
  statsOpen = false,
  onOpenWorkspace,
  workspaceOpen = false,
  onOpenMessages,
  messagesOpen = false,
  onOpenTeam,
  teamOpen = false,
}: {
  quotas: QuotaReading[];
  onOpenUsage?: (source: string) => void;
  today: Summary | null;
  /** What waits for the user, most urgent first (waiting.ts waitingRows). */
  waiting: WaitingRow[];
  /** Opens a waiting session in the workbench. */
  onOpenWaiting: (key: string) => void;
  hooks: Hooks | null;
  /** Opens Settings, on a given category when one is named. */
  onOpenSettings: (section?: "general" | "agents") => void;
  /** Opens the Statistics page in place of the conversation. */
  onOpenStats?: () => void;
  statsOpen?: boolean;
  onOpenWorkspace?: () => void;
  workspaceOpen?: boolean;
  onOpenMessages?: () => void;
  messagesOpen?: boolean;
  /** Given while a project has Team on: the Team room is then a destination of its own. */
  onOpenTeam?: () => void;
  teamOpen?: boolean;
}) {
  // In the app this bar is the window's title bar (titlebar.ts): Windows' controls sit at its right end.
  const titleBar = useTitleBar();
  // A fixed order, whatever order the readings arrive in, so a ring never trades places or slots under "+N".
  const shown = ringReadings(quotas);
  // Limits nearly spent (10% or less remaining): their rings show it; screen readers hear it here.
  const nearly = shown.map((q) => ({ q, s: ringOf(q) })).filter(({ s }) => s.kind === "limit" && s.level === "high");
  // Settings that can't be read are an error (danger); an update or trust to give is something to do (warning).
  const hookTrouble: { text: string; severity: Severity } | null =
    (["claude", "codex"] as const)
      .map((a): { text: string; severity: Severity } | null => {
        const h = hooks?.[a];
        return h?.error
          ? { text: `${AGENTS[a].name} approvals: settings can't be read`, severity: "danger" }
          : h?.installed && h.outdated
            ? { text: `${AGENTS[a].name} approvals need an update`, severity: "warning" }
            : null;
      })
      .find(Boolean) ??
    (hooks?.codex?.installed && (hooks.codex.trust === "untrusted" || hooks.codex.trust === "modified")
      ? { text: "Codex isn't running the approval hook: trust it in Codex", severity: "warning" }
      : null);
  return (
    <header className={`topbar${titleBar ? " titlebar" : ""}`}>
      <div className="topbar-left">
        <span className="brand">Agent Connector</span>
        {onOpenMessages && (
          <button
            type="button"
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
        {onOpenWorkspace && (
          <button
            type="button"
            aria-label="Task workspace"
            title="Task workspace"
            aria-pressed={workspaceOpen}
            className={"icon-button" + (workspaceOpen ? " on" : "")}
            onClick={onOpenWorkspace}
          >
            <svg width="18" height="18" viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.8">
              <path d="M3 4h18v16H3zM9 4v16m3-11h6m-6 5h5" />
            </svg>
          </button>
        )}
        {onOpenTeam && (
          <button type="button" className={`icon-button${teamOpen ? " on" : ""}`} aria-label="Team" title="Team" aria-pressed={teamOpen} onClick={onOpenTeam}>
            <svg
              width="17"
              height="17"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.8"
              strokeLinecap="round"
              strokeLinejoin="round"
              aria-hidden="true"
            >
              <circle cx="9" cy="8" r="3.2" />
              <path d="M3 20c0-3.3 2.7-6 6-6s6 2.7 6 6" />
              <path d="M16 5.2a3.2 3.2 0 0 1 0 5.6M18 14.4c1.8.9 3 2.8 3 5" />
            </svg>
          </button>
        )}
        {onOpenStats && (
          <button
            type="button"
            className={`icon-button${statsOpen ? " on" : ""}`}
            onClick={onOpenStats}
            aria-label="Statistics"
            aria-pressed={statsOpen}
            title="Statistics"
          >
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true">
              <path d="M5 20V12M12 20V5M19 20v-9" />
            </svg>
          </button>
        )}
        <button type="button" className="icon-button" onClick={() => onOpenSettings()} aria-label="Settings" title="Settings">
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
        <OpenUsage.Provider value={onOpenUsage}>
          <RingRow shown={shown} today={today} keep={titleBar ? DRAG_ROOM : 0} />
        </OpenUsage.Provider>
      </div>
      {/* Only what needs the user. A limit near its end shows on its own ring (or on "+N"), not again here;
          screen readers still hear it. */}
      <div className="topbar-attention">
        <span className="sr-only" aria-live="polite">
          {nearly.map(({ q, s }) => `${quotaName(q.agent)}: ${ringPercent(s)} remaining.`).join(" ")}
        </span>
        {hookTrouble && (
          <button type="button" className={`attention ${hookTrouble.severity}`} onClick={() => onOpenSettings("agents")}>
            <AttentionIcon severity={hookTrouble.severity} />
            {hookTrouble.text}
          </button>
        )}
        {waiting.length > 0 && <WaitingButton rows={waiting} onOpen={onOpenWaiting} />}
      </div>
    </header>
  );
}
