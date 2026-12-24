// The Statistics page (Stage 6): token usage over a period, by agent, model,
// project and session. The arithmetic is in statsModel.ts; this draws it.
//
// One measure at a time (Output by default), chosen from the four figures at
// the top. The chart stacks agents per hour, day or week; clicking a column
// narrows everything below it to that column. The agent filter and the period
// apply to every figure, the chart and both lists alike, because they all add
// up the same filtered rows.
//
// Honesty rules: a period before an agent's first record is "not recorded"
// (hatched), never a zero; a count an agent has never reported is "not
// reported", never a zero; a change is only given when both periods are fully
// on record. Agents come from the registry (api.ts AGENTS) and from the
// ledger, so one added later appears with a name, colour and coverage.
import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { AgentLogo } from "./AgentLogo.tsx";
import { AGENTS, api, ApiReadError, projectName } from "./api.ts";
import {
  agentOrder,
  breakdown,
  change,
  colorsFor,
  compactTokens,
  coverageOf,
  dayStart,
  formatShare,
  daysBetween,
  LABELS,
  MAX_CUSTOM_DAYS,
  MEASURES,
  onlyAgents,
  periodsBetween,
  periodsFor,
  previousBetween,
  previousOf,
  RANGES,
  reports,
  ticks,
  type Breakdown,
  type Measure,
  type Range,
  type Stats,
  type Unit,
} from "./statsModel.ts";
import { watchQuery } from "./watchQuery.ts";

/** An agent's name: the registry's, else its id with a capital. */
const agentName = (a: string) => AGENTS[a]?.name ?? a.charAt(0).toUpperCase() + a.slice(1);
const full = (n: number) => n.toLocaleString();
const shortDate = (t: number, year = false) =>
  new Date(t).toLocaleDateString(undefined, year ? { month: "short", day: "numeric", year: "numeric" } : { month: "short", day: "numeric" });
/** Agents by short name; past `max`, the rest as "and N more" (the Data coverage table lists them all). */
const listNames = (agents: string[], max = 4) => {
  const names = agents.map((a) => AGENTS[a]?.short ?? agentName(a));
  return names.length > max ? `${names.slice(0, max - 1).join(", ")} and ${names.length - max + 1} more` : names.join(", ");
};

function periodName(start: number, end: number, unit: Unit, long = false): string {
  const d = new Date(start);
  if (unit === "hour")
    return long
      ? `${d.toLocaleDateString(undefined, { weekday: "short", month: "short", day: "numeric" })}, ${d.toLocaleTimeString(undefined, { hour: "numeric" })}`
      : d.toLocaleTimeString(undefined, { hour: "numeric" });
  // Weeks come from long custom ranges, which can cross years: the long name says which.
  if (unit === "week") {
    const last = dayStart(end, -1);
    if (!long) return shortDate(start);
    return last === start ? shortDate(start, true) : `${shortDate(start)} – ${shortDate(last, true)}`;
  }
  return d.toLocaleDateString(undefined, long ? { weekday: "long", month: "short", day: "numeric" } : { month: "short", day: "numeric" });
}

/** "YYYY-MM-DD" for a date input, in local time; and back. */
const dateValue = (t: number) => {
  const d = new Date(t);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
};
const fromDateValue = (v: string): number | null => {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(v);
  return m ? new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3])).getTime() : null;
};

interface Loaded {
  stats: Stats;
  /** The period before, as one: for the change shown on the chosen measure. */
  prior: Stats;
  comparedFrom: number;
  unit: Unit;
}

export function StatsPage({ changes, onOpen }: { changes: EventTarget; onOpen: (key: string) => void }) {
  const [range, setRange] = useState<Range>("7d");
  const [custom, setCustom] = useState<{ first: number; last: number }>(() => ({ first: dayStart(Date.now(), -13), last: dayStart(Date.now()) }));
  const [measure, setMeasure] = useState<Measure>("output");
  const [only, setOnly] = useState<number | null>(null);
  /** Agents left out by the filter: a set of exclusions, so an agent seen for the first time is shown. */
  const [hidden, setHidden] = useState<ReadonlySet<string>>(new Set());
  const [loaded, setLoaded] = useState<Loaded | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    setOnly(null);
    setLoaded(null);
    setError(null);
    return watchQuery(
      changes,
      async (signal) => {
        const now = Date.now();
        const { edges, unit } = range === "custom" ? periodsBetween(custom.first, custom.last, now) : periodsFor(range, now);
        const [from, to] = range === "custom" ? previousBetween(custom.first, custom.last, now) : previousOf(range, now);
        const [stats, prior] = await Promise.all([api.stats(edges, signal), api.stats([from, Math.max(to, from + 1)], signal)]);
        return { stats, prior, comparedFrom: from, unit };
      },
      (result) => {
        setError(null);
        setLoaded(result);
      },
      (cause) => {
        if (cause instanceof ApiReadError) {
          setError(
            cause.status === 404
              ? "This engine does not support Statistics. Restart the engine with the current version of Agent Connector."
              : `The engine could not load statistics (HTTP ${cause.status}).`,
          );
        } else {
          setError("Couldn’t load statistics. Check the engine connection and try again.");
        }
      },
    );
  }, [range, custom, changes]);

  // Every agent with records, in a fixed order, each with a colour that stays its own whatever is filtered.
  const agents = useMemo(() => (loaded ? agentOrder(AGENTS, loaded.stats.firstAt).filter((a) => AGENTS[a]?.tokens !== false) : []), [loaded]);
  const colors = useMemo(() => colorsFor(agents, AGENTS), [agents]);
  const shown = useMemo(() => agents.filter((a) => !hidden.has(a)), [agents, hidden]);
  const filtered = useMemo(() => {
    if (!loaded) return null;
    const keep = (a: string) => !hidden.has(a);
    return { stats: onlyAgents(loaded.stats, keep), prior: onlyAgents(loaded.prior, keep) };
  }, [loaded, hidden]);
  const view = useMemo(() => (filtered ? breakdown(filtered.stats, measure, only) : null), [filtered, measure, only]);
  const priorTotal = useMemo(() => (filtered ? breakdown(filtered.prior, measure).total : 0), [filtered, measure]);

  const rangeLabel = (() => {
    if (range === "today") return "Today";
    if (range === "custom") {
      const a = Math.min(custom.first, custom.last);
      const b = Math.max(custom.first, custom.last);
      const crossesYear = new Date(a).getFullYear() !== new Date(b).getFullYear();
      return a === b ? shortDate(a, true) : `${shortDate(a, crossesYear)} – ${shortDate(b, true)}`;
    }
    return `Last ${RANGES.find(([r]) => r === range)![1]}`;
  })();
  const versus =
    range === "today"
      ? "vs. this time yesterday"
      : range === "custom"
        ? `vs. the ${daysBetween(custom.first, custom.last)} days before`
        : `vs. the ${RANGES.find(([r]) => r === range)![1]} before`;

  return (
    <div className="stats pad">
      <header className="stats-head">
        <div className="stats-heading">
          <h1 className="stats-title">Statistics</h1>
          <p className="stats-intro">Token usage across your AI agents.</p>
        </div>
        <div className="stats-controls">
          {agents.length > 1 && <AgentFilter agents={agents} colors={colors} hidden={hidden} setHidden={setHidden} />}
          <div className="segmented" role="radiogroup" aria-label="Period">
            {RANGES.map(([r, label]) => (
              <button type="button" key={r} role="radio" aria-checked={range === r} className={range === r ? "on" : ""} onClick={() => setRange(r)}>
                {label}
              </button>
            ))}
          </div>
        </div>
      </header>
      {range === "custom" && <CustomRange value={custom} onChange={setCustom} />}

      {error && !loaded && <p className="muted">{error}</p>}
      {!loaded && !error && <p className="muted">Reading…</p>}
      {loaded && filtered && view && (
        <>
          <Figures
            stats={filtered.stats}
            shown={shown}
            view={view}
            measure={measure}
            setMeasure={setMeasure}
            delta={
              only === null
                ? change(
                    view.total,
                    priorTotal,
                    loaded.comparedFrom,
                    // Records must reach back for every agent counted, or the comparison isn't fair.
                    Math.max(
                      ...shown.filter((a) => reports(filtered.stats, a, measure)).map((a) => loaded.stats.firstAt[a] ?? Number.POSITIVE_INFINITY),
                      Number.NEGATIVE_INFINITY,
                    ),
                  )
                : null
            }
            versus={versus}
          />
          <UsageCard
            stats={filtered.stats}
            view={view}
            unit={loaded.unit}
            measure={measure}
            shown={shown}
            colors={colors}
            only={only}
            setOnly={setOnly}
            rangeLabel={rangeLabel}
          />
          <div className="stats-grid">
            <Agents stats={filtered.stats} view={view} measure={measure} shown={shown} colors={colors} />
            <Projects view={view} colors={colors} onOpen={onOpen} />
          </div>
          <Coverage stats={loaded.stats} agents={agents} shown={shown} measure={measure} />
        </>
      )}
    </div>
  );
}

// ---- Filters ----

/** Which agents count: a menu of checkboxes. At least one stays on. */
function AgentFilter({
  agents,
  colors,
  hidden,
  setHidden,
}: {
  agents: string[];
  colors: Record<string, string>;
  hidden: ReadonlySet<string>;
  setHidden: (h: ReadonlySet<string>) => void;
}) {
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  const menuId = useId();
  useEffect(() => {
    if (!open) return;
    const away = (e: PointerEvent) => {
      if (!box.current?.contains(e.target as Node)) setOpen(false);
    };
    const key = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setOpen(false);
        box.current?.querySelector<HTMLButtonElement>(".stats-filter-button")?.focus();
      }
    };
    document.addEventListener("pointerdown", away);
    document.addEventListener("keydown", key);
    return () => {
      document.removeEventListener("pointerdown", away);
      document.removeEventListener("keydown", key);
    };
  }, [open]);
  const shown = agents.filter((a) => !hidden.has(a));
  const label = shown.length === agents.length ? "All agents" : shown.length === 1 ? agentName(shown[0]) : `${shown.length} of ${agents.length} agents`;
  const toggle = (a: string) => {
    const next = new Set(hidden);
    if (next.has(a)) next.delete(a);
    else next.add(a);
    setHidden(next);
  };
  return (
    <div className="stats-filter-box" ref={box}>
      <button type="button" className="stats-filter-button" aria-haspopup="true" aria-expanded={open} aria-controls={menuId} onClick={() => setOpen(!open)}>
        <span className="stats-filter-dots" aria-hidden="true">
          {shown.slice(0, 4).map((a) => (
            <span key={a} className="stats-swatch" style={{ background: colors[a] }} />
          ))}
        </span>
        {label}
        <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true">
          <path d="M2 3.5 5 6.5 8 3.5" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      </button>
      {open && (
        <div className="stats-menu" id={menuId} role="group" aria-label="Agents to count">
          {agents.map((a) => {
            const on = !hidden.has(a);
            return (
              <label key={a} className="stats-menu-row">
                <input type="checkbox" checked={on} disabled={on && shown.length === 1} onChange={() => toggle(a)} />
                <span className="stats-swatch" style={{ background: colors[a] }} />
                <AgentLogo agent={a} size={14} label={agentName(a)} color={colors[a]} />
                <span>{agentName(a)}</span>
              </label>
            );
          })}
          <div className="stats-menu-foot">
            <button type="button" className="link" disabled={!hidden.size} onClick={() => setHidden(new Set())}>
              Show all agents
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

/** First and last day of a custom range, at most MAX_CUSTOM_DAYS days, up to today. */
function CustomRange({ value, onChange }: { value: { first: number; last: number }; onChange: (v: { first: number; last: number }) => void }) {
  const today = dayStart(Date.now());
  const set = (which: "first" | "last", text: string) => {
    const t = fromDateValue(text);
    if (t === null) return;
    const picked = Math.min(t, today);
    let first = which === "first" ? picked : value.first;
    let last = which === "last" ? picked : value.last;
    if (first > last) [first, last] = which === "first" ? [first, first] : [last, last];
    // Too long: move the other end, so the day just picked stays.
    if (daysBetween(first, last) > MAX_CUSTOM_DAYS) {
      if (which === "first") last = dayStart(first, MAX_CUSTOM_DAYS - 1);
      else first = dayStart(last, -(MAX_CUSTOM_DAYS - 1));
    }
    onChange({ first, last });
  };
  const days = daysBetween(value.first, value.last);
  return (
    <div className="stats-custom">
      <label>
        From <input type="date" value={dateValue(value.first)} max={dateValue(today)} onChange={(e) => set("first", e.target.value)} />
      </label>
      <label>
        to <input type="date" value={dateValue(value.last)} max={dateValue(today)} onChange={(e) => set("last", e.target.value)} />
      </label>
      <span className="muted">
        {days} {days === 1 ? "day, by hour" : days > 92 ? "days, by week" : "days"} · up to {MAX_CUSTOM_DAYS} days
      </span>
    </div>
  );
}

// ---- Figures ----

/** The four measures, each a figure; the chosen one is the page's measure and carries the change. */
function Figures({
  stats,
  shown,
  view,
  measure,
  setMeasure,
  delta,
  versus,
}: {
  stats: Stats;
  shown: string[];
  view: Breakdown;
  measure: Measure;
  setMeasure: (m: Measure) => void;
  delta: number | null;
  versus: string;
}) {
  const c = view.composition;
  const values: Record<Measure, number> = { output: c.output, input: c.input, cacheRead: c.cacheRead, cacheWrite: c.cacheWrite };
  const reasoningReported = shown.some((a) => stats.reported?.[a]?.reasoning ?? true);
  return (
    <div className="stats-figures" role="radiogroup" aria-label="Measure">
      {MEASURES.map(([m, label, help]) => {
        const by = shown.filter((a) => reports(stats, a, m));
        const notBy = shown.filter((a) => !reports(stats, a, m));
        const note = !by.length
          ? "Not reported by the agents shown"
          : notBy.length
            ? `Not reported by ${listNames(notBy)}`
            : m === "output" && reasoningReported && c.reasoning > 0
              ? `incl. ${compactTokens(c.reasoning)} reasoning`
              : "";
        return (
          <button
            type="button"
            key={m}
            role="radio"
            aria-checked={measure === m}
            className={`stats-figure ${measure === m ? "on" : ""}`}
            onClick={() => setMeasure(m)}
            title={help}
          >
            <span className="stats-figure-top">
              <span className="stats-figure-label">{label}</span>
              {measure === m && delta !== null && (
                <span className="stats-delta" title={versus}>
                  {delta > 0 ? "+" : delta < 0 ? "−" : ""}
                  {Math.abs(delta)}%<span className="sr-only"> {versus}</span>
                </span>
              )}
            </span>
            {by.length ? (
              <span className="stats-figure-value" title={`${full(values[m])} tokens`}>
                {compactTokens(values[m])}
                <span className="stats-unit">tokens</span>
              </span>
            ) : (
              <span className="stats-figure-value none">Not reported</span>
            )}
            <span className="stats-figure-sub" title={note || undefined}>
              {by.length ? note || " " : " "}
            </span>
          </button>
        );
      })}
    </div>
  );
}

// ---- Usage over time ----

function UsageCard({
  stats,
  view,
  unit,
  measure,
  shown,
  colors,
  only,
  setOnly,
  rangeLabel,
}: {
  stats: Stats;
  view: Breakdown;
  unit: Unit;
  measure: Measure;
  shown: string[];
  colors: Record<string, string>;
  only: number | null;
  setOnly: (b: number | null) => void;
  rangeLabel: string;
}) {
  const [asTable, setAsTable] = useState(false);
  const name = MEASURES.find(([m]) => m === measure)![1];
  const reporting = shown.filter((a) => reports(stats, a, measure));
  const edges = stats.edges;
  return (
    <section className="stats-card" aria-labelledby="stats-chart-title">
      <div className="stats-card-head">
        <div>
          <h2 id="stats-chart-title">
            {name} tokens by {unit}
          </h2>
          <p className="stats-total">
            {reporting.length ? (
              <>
                <strong title={`${full(view.total)} tokens`}>{compactTokens(view.total)}</strong> tokens ·{" "}
              </>
            ) : null}
            {only !== null ? periodName(edges[only], edges[only + 1], unit, true) : rangeLabel}
            {only !== null && (
              <>
                {" "}
                <button type="button" className="link" onClick={() => setOnly(null)}>
                  Show the whole period
                </button>
              </>
            )}
          </p>
        </div>
        <div className="segmented small" role="radiogroup" aria-label="Show as">
          <button type="button" role="radio" aria-checked={!asTable} className={!asTable ? "on" : ""} onClick={() => setAsTable(false)}>
            Chart
          </button>
          <button type="button" role="radio" aria-checked={asTable} className={asTable ? "on" : ""} onClick={() => setAsTable(true)}>
            Table
          </button>
        </div>
      </div>
      {!reporting.length ? (
        <p className="muted small stats-empty">
          {shown.length === 1 ? agentName(shown[0]) : "The agents shown"} don’t report {name.toLowerCase()}.
        </p>
      ) : asTable ? (
        <UsageTable stats={stats} view={view} unit={unit} agents={reporting} />
      ) : (
        <Chart
          stats={stats}
          view={view}
          unit={unit}
          agents={reporting}
          notReported={shown.filter((a) => !reporting.includes(a))}
          colors={colors}
          only={only}
          onPick={(b) => setOnly(only === b ? null : b)}
        />
      )}
    </section>
  );
}

const CHART_H = 200;
const PAD = { top: 8, right: 8, bottom: 24, left: 44 };

function Chart({
  stats,
  view,
  unit,
  agents,
  notReported,
  colors,
  only,
  onPick,
}: {
  stats: Stats;
  view: Breakdown;
  unit: Unit;
  /** The agents shown that report this measure, in stacking order. */
  agents: string[];
  notReported: string[];
  colors: Record<string, string>;
  only: number | null;
  onPick: (b: number) => void;
}) {
  const box = useRef<HTMLDivElement>(null);
  const hatch = useId();
  const [width, setWidth] = useState(640);
  const [hover, setHover] = useState<number | null>(null);
  useLayoutEffect(() => {
    const el = box.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setWidth(Math.max(200, el.clientWidth)));
    ro.observe(el);
    setWidth(Math.max(200, el.clientWidth));
    return () => ro.disconnect();
  }, []);

  const edges = stats.edges;
  const n = view.periods.length;
  const coverage = useMemo(() => view.periods.map((_, i) => coverageOf(edges[i + 1], agents, stats.firstAt)), [view, edges, agents, stats.firstAt]);
  const max = Math.max(0, ...view.periods.map((p) => p.total));
  const axis = ticks(max);
  const top = axis[axis.length - 1] || 1;
  const plotW = width - PAD.left - PAD.right;
  const plotH = CHART_H - PAD.top - PAD.bottom;
  const slot = plotW / n;
  const barW = Math.max(2, Math.min(24, slot - 2));
  const y = (v: number) => PAD.top + plotH - (v / top) * plotH;
  const present = agents.filter((a) => view.periods.some((p) => (p.byAgent[a] ?? 0) > 0));
  const anyUnrecorded = coverage.some((c) => c.kind === "none");
  // Labels along the bottom: every period when they fit, else a regular few.
  const every = Math.max(1, Math.ceil(n / Math.max(1, Math.floor(plotW / (unit === "hour" ? 34 : 52)))));

  const tip = hover !== null ? view.periods[hover] : null;
  const tipLeft = hover !== null ? PAD.left + slot * hover + slot / 2 : 0;
  return (
    <div className="stats-chart" ref={box}>
      <div className="stats-legend">
        {present.map((a) => (
          <span key={a} className="stats-key">
            <span className="stats-swatch" style={{ background: colors[a] }} />
            {agentName(a)}
          </span>
        ))}
        {anyUnrecorded && (
          <span className="stats-key">
            <span className="stats-swatch hatched" />
            Not recorded
          </span>
        )}
        {notReported.length > 0 && <span className="stats-key muted">Not reported by {listNames(notReported)}</span>}
      </div>
      <svg width={width} height={CHART_H} role="img" aria-label={`Columns by ${unit}; the Table view has the same figures.`}>
        <defs>
          <pattern id={hatch} width="6" height="6" patternUnits="userSpaceOnUse" patternTransform="rotate(45)">
            <line x1="0" y1="0" x2="0" y2="6" className="stats-hatch-line" />
          </pattern>
        </defs>
        {axis.map((t) => (
          <g key={t}>
            <line x1={PAD.left} x2={width - PAD.right} y1={y(t)} y2={y(t)} className="stats-grid-line" />
            <text x={PAD.left - 6} y={y(t)} className="stats-tick" textAnchor="end" dominantBaseline="middle">
              {compactTokens(t)}
            </text>
          </g>
        ))}
        {view.periods.map((p, i) => {
          const cx = PAD.left + slot * i + slot / 2;
          const x = cx - barW / 2;
          let base = 0;
          const parts = agents.filter((a) => (p.byAgent[a] ?? 0) > 0);
          const dim = only !== null && only !== i;
          return (
            <g key={p.b} className={dim ? "stats-dim" : undefined}>
              {coverage[i].kind === "none" && (
                <rect x={PAD.left + slot * i} y={PAD.top} width={slot} height={plotH} fill={`url(#${hatch})`} className="stats-unrecorded" />
              )}
              {parts.map((a, k) => {
                const v = p.byAgent[a];
                const y0 = y(base);
                const y1 = y(base + v);
                base += v;
                // A 2px surface gap between stacked parts; the top part gets the rounded end.
                const h = Math.max(0, y0 - y1 - (k > 0 ? 2 : 0));
                const yTop = y0 - (k > 0 ? 2 : 0) - h;
                const last = k === parts.length - 1;
                const r = last ? Math.min(4, h, barW / 2) : 0;
                const d = `M${x},${yTop + h} V${yTop + r} Q${x},${yTop} ${x + r},${yTop} H${x + barW - r} Q${x + barW},${yTop} ${x + barW},${yTop + r} V${yTop + h} Z`;
                return h > 0 ? <path key={a} d={d} fill={colors[a]} /> : null;
              })}
              {i % every === 0 && (
                <text x={cx} y={CHART_H - 6} className="stats-tick" textAnchor="middle">
                  {unit === "hour" ? new Date(edges[i]).getHours() : periodName(edges[i], edges[i + 1], unit)}
                </text>
              )}
              <rect
                x={PAD.left + slot * i}
                y={PAD.top}
                width={slot}
                height={plotH}
                fill="transparent"
                className="stats-hit"
                onPointerEnter={() => setHover(i)}
                onPointerLeave={() => setHover((h) => (h === i ? null : h))}
                onClick={() => onPick(i)}
              />
            </g>
          );
        })}
        <line x1={PAD.left} x2={width - PAD.right} y1={y(0)} y2={y(0)} className="stats-axis" />
      </svg>
      {tip && hover !== null && (
        <div
          className="stats-tip"
          // Beside the column, on whichever side has room.
          style={tipLeft + 12 + 200 > width ? { right: Math.max(0, width - tipLeft + 12), top: 28 } : { left: tipLeft + 12, top: 28 }}
          role="status"
        >
          <strong>{periodName(edges[hover], edges[hover + 1], unit, true)}</strong>
          {coverage[hover].kind === "none" ? (
            <span className="stats-tip-note">Not recorded: the ledger has nothing this early for the agents shown.</span>
          ) : (
            <>
              <span className="stats-tip-total">
                {tip.total > 0 ? (
                  <>
                    <span className="num">{full(tip.total)}</span> tokens
                  </>
                ) : (
                  "No usage (recorded)"
                )}
              </span>
              {agents
                .filter((a) => !coverage[hover].missing.includes(a))
                .sort((x, y) => (tip.byAgent[y] ?? 0) - (tip.byAgent[x] ?? 0))
                .map((a) => {
                  const v = tip.byAgent[a] ?? 0;
                  return (
                    <span key={a} className={`stats-tip-row ${v ? "" : "zero"}`}>
                      <span className="stats-swatch" style={{ background: colors[a] }} />
                      <span className="stats-tip-name">{agentName(a)}</span>
                      <span className="num">{full(v)}</span>
                      <span className="num muted">{formatShare(v, tip.total)}</span>
                    </span>
                  );
                })}
              {coverage[hover].kind === "partial" && <span className="stats-tip-note">Not recorded yet: {listNames(coverage[hover].missing)}</span>}
            </>
          )}
          {notReported.length > 0 && <span className="stats-tip-note">Not reported by {listNames(notReported)}</span>}
          <span className="stats-tip-hint">{only === hover ? "Click to show the whole period" : `Click to show only this ${unit}`}</span>
        </div>
      )}
    </div>
  );
}

/** The chart's figures as a table: exact numbers, "—" where nothing was recorded yet (not 0). */
function UsageTable({ stats, view, unit, agents }: { stats: Stats; view: Breakdown; unit: Unit; agents: string[] }) {
  const edges = stats.edges;
  const recorded = (a: string, i: number) => stats.firstAt[a] < edges[i + 1];
  const totals = agents.map((a) => view.periods.reduce((t, p) => t + (p.byAgent[a] ?? 0), 0));
  return (
    <div className="stats-table-wrap" tabIndex={0} role="region" aria-label="Usage table">
      <table className="stats-table">
        <thead>
          <tr>
            <th scope="col">{unit === "hour" ? "Hour" : unit === "week" ? "Week" : "Day"}</th>
            {agents.map((a) => (
              <th key={a} scope="col" className="num">
                {AGENTS[a]?.short ?? agentName(a)}
              </th>
            ))}
            <th scope="col" className="num">
              Total
            </th>
          </tr>
        </thead>
        <tbody>
          {view.periods.map((p, i) => {
            const none = agents.every((a) => !recorded(a, i));
            return (
              <tr key={p.b}>
                <th scope="row">{periodName(edges[i], edges[i + 1], unit, true)}</th>
                {agents.map((a) => (
                  <td key={a} className="num">
                    {recorded(a, i) ? full(p.byAgent[a] ?? 0) : <span title="Not recorded yet">—</span>}
                  </td>
                ))}
                <td className="num">{none ? <span title="Not recorded">—</span> : full(p.total)}</td>
              </tr>
            );
          })}
        </tbody>
        <tfoot>
          <tr>
            <th scope="row">Total</th>
            {totals.map((t, k) => (
              <td key={agents[k]} className="num">
                {recorded(agents[k], view.periods.length - 1) ? full(t) : <span title="Not recorded yet">—</span>}
              </td>
            ))}
            <td className="num">{full(totals.reduce((a, b) => a + b, 0))}</td>
          </tr>
        </tfoot>
      </table>
      <p className="muted small stats-table-note">— not recorded yet: the ledger has nothing from that agent this early. 0: recorded, no usage.</p>
    </div>
  );
}

// ---- Breakdowns ----

/** The open/closed mark of a row that expands; `blank` keeps its room in a row that doesn't. */
function Caret({ blank = false }: { blank?: boolean }) {
  return (
    <span className={`stats-caret ${blank ? "blank" : ""}`} aria-hidden="true">
      <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true">
        <path d="M3.5 2 6.5 5 3.5 8" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
    </span>
  );
}

/** A share of the whole as a thin bar under its row, in the row's colour. */
function ShareBar({ value, whole, color }: { value: number; whole: number; color: string }) {
  return (
    <span className="stats-bar" aria-hidden="true">
      <span style={{ width: `${whole > 0 ? Math.max(value > 0 ? 1 : 0, (value / whole) * 100) : 0}%`, background: color }} />
    </span>
  );
}

/**
 * One line of a breakdown: a lead (caret, logo), the name with optional
 * secondary text, then the share and the amount; the share bar runs under the
 * name across the row. `status` stands in for share, amount and bar when
 * there's nothing to count, and says why.
 */
function RowBody({
  lead,
  name,
  title,
  meta,
  value,
  whole,
  color,
  status,
}: {
  lead: React.ReactNode;
  name: React.ReactNode;
  title?: string;
  meta?: string;
  value: number;
  whole: number;
  color: string;
  status?: string | null;
}) {
  return (
    <>
      <span className="stats-row-lead">{lead}</span>
      <span className="stats-row-label" title={[title, meta].filter(Boolean).join(" · ") || undefined}>
        <span className="stats-row-name">{name}</span>
        {meta && <span className="stats-row-meta">{meta}</span>}
      </span>
      {status ? (
        <span className="stats-row-status">{status}</span>
      ) : (
        <>
          <span className="stats-row-share">{formatShare(value, whole)}</span>
          <span className="stats-row-value" title={`${full(value)} tokens`}>
            {compactTokens(value)}
          </span>
          <ShareBar value={value} whole={whole} color={color} />
        </>
      )}
    </>
  );
}

/** Up to `limit` items, and a "Show all" that shows the rest. */
function useShowAll<T>(items: T[], limit: number): { visible: T[]; more: React.ReactNode } {
  const [all, setAll] = useState(false);
  const hidden = items.length - limit;
  return {
    visible: all || hidden <= 0 ? items : items.slice(0, limit),
    more:
      hidden > 0 ? (
        <li className="stats-more">
          <button type="button" className="link" onClick={() => setAll(!all)} aria-expanded={all}>
            {all ? "Show fewer" : `Show all ${items.length}`}
          </button>
        </li>
      ) : null,
  };
}

/** Model names worth listing: a single "Unknown" isn't a breakdown. */
const realModels = (models: Array<{ model: string }>) => models.some((m) => m.model && m.model !== "Unknown");

const STATUS_RANK = [null, "No usage", "Not recorded yet", "Not reported"];
/** Rows shown before "Show all": agents, models under one agent, projects, sessions under one project. */
const TOP_AGENTS = 8;
const TOP_MODELS = 5;
const TOP_PROJECTS = 8;
const TOP_SESSIONS = 8;

function Agents({ stats, view, measure, shown, colors }: { stats: Stats; view: Breakdown; measure: Measure; shown: string[]; colors: Record<string, string> }) {
  const [open, setOpen] = useState<string | null>(null);
  const end = stats.edges[stats.edges.length - 1];
  // Every agent shown: those with usage by size, then the ones without and why.
  const rows = shown
    .map((agent) => {
      const a = view.agents.find((x) => x.agent === agent);
      const status = !reports(stats, agent, measure) ? "Not reported" : !(stats.firstAt[agent] < end) ? "Not recorded yet" : a ? null : "No usage";
      return { agent, value: a?.value ?? 0, models: a?.models ?? [], status };
    })
    .sort((x, y) => y.value - x.value || STATUS_RANK.indexOf(x.status) - STATUS_RANK.indexOf(y.status));
  const { visible, more } = useShowAll(rows, TOP_AGENTS);
  return (
    <section className="stats-card" aria-labelledby="stats-agents">
      <h2 id="stats-agents">Usage by agent</h2>
      <ul className="stats-list">
        {visible.map((a) => {
          const expandable = a.value > 0 && realModels(a.models);
          const models = a.models.length;
          const body = (
            <RowBody
              lead={
                <>
                  <Caret blank={!expandable} />
                  <AgentLogo agent={a.agent} size={16} label={agentName(a.agent)} color={colors[a.agent]} />
                </>
              }
              name={agentName(a.agent)}
              title={agentName(a.agent)}
              meta={expandable ? `${models} ${models === 1 ? "model" : "models"}` : undefined}
              value={a.value}
              whole={view.total}
              color={colors[a.agent]}
              status={a.status}
            />
          );
          return (
            <li key={a.agent}>
              {expandable ? (
                <button type="button" className="stats-row" aria-expanded={open === a.agent} onClick={() => setOpen(open === a.agent ? null : a.agent)}>
                  {body}
                </button>
              ) : (
                <div className="stats-row static">{body}</div>
              )}
              {expandable && open === a.agent && <Models agent={a.agent} models={a.models} total={a.value} color={colors[a.agent]} />}
            </li>
          );
        })}
        {more}
      </ul>
    </section>
  );
}

function Models({ agent, models, total, color }: { agent: string; models: Array<{ model: string; value: number }>; total: number; color: string }) {
  const { visible, more } = useShowAll(models, TOP_MODELS);
  return (
    <ul className="stats-sublist" aria-label={`${agentName(agent)} by model`}>
      {visible.map((m) => (
        <li key={m.model} className="stats-row sub">
          <RowBody lead={null} name={m.model || "Unknown"} title={m.model} value={m.value} whole={total} color={color} />
        </li>
      ))}
      {more}
    </ul>
  );
}

function Projects({ view, colors, onOpen }: { view: Breakdown; colors: Record<string, string>; onOpen: (key: string) => void }) {
  const [open, setOpen] = useState<string | null>(null);
  const { visible, more } = useShowAll(view.projects, TOP_PROJECTS);
  return (
    <section className="stats-card" aria-labelledby="stats-projects">
      <h2 id="stats-projects">Usage by project</h2>
      {!view.projects.length && <p className="muted small">No usage in this period.</p>}
      <ul className="stats-list">
        {visible.map((p) => {
          const id = p.project ?? "";
          const n = p.sessions.length;
          return (
            <li key={id}>
              <button type="button" className="stats-row" aria-expanded={open === id} onClick={() => setOpen(open === id ? null : id)}>
                <RowBody
                  lead={<Caret />}
                  name={projectName(p.project)}
                  title={p.project ?? "Sessions with no recorded folder"}
                  meta={`${n} ${n === 1 ? "session" : "sessions"}`}
                  value={p.value}
                  whole={view.total}
                  color="var(--muted)"
                />
              </button>
              {open === id && <Sessions project={p} colors={colors} onOpen={onOpen} />}
            </li>
          );
        })}
        {more}
      </ul>
    </section>
  );
}

function Sessions({ project, colors, onOpen }: { project: Breakdown["projects"][number]; colors: Record<string, string>; onOpen: (key: string) => void }) {
  const { visible, more } = useShowAll(project.sessions, TOP_SESSIONS);
  return (
    <ul className="stats-sublist" aria-label={`${projectName(project.project)} by session`}>
      {visible.map(({ key, value, session }) => {
        const label = session?.label ? LABELS[session.label] : null;
        const title = session?.title?.trim() || "Untitled session";
        const agent = session?.agent ?? key.split(":")[0];
        return (
          <li key={key} className="stats-row sub">
            <RowBody
              lead={<AgentLogo agent={agent} size={14} label={agentName(agent)} color={colors[agent]} />}
              name={
                label ? (
                  title
                ) : (
                  <button type="button" className="link stats-session-link" onClick={() => onOpen(key)} title="Open in the workbench">
                    {title}
                  </button>
                )
              }
              title={label ? `${title} · ${label}` : title}
              meta={label ?? undefined}
              value={value}
              whole={project.value}
              color={colors[agent] ?? "var(--muted)"}
            />
          </li>
        );
      })}
      {more}
    </ul>
  );
}

// ---- Data coverage ----

/** What the ledger holds for each agent and what each reports, folded away until asked for. */
function Coverage({ stats, agents, shown, measure }: { stats: Stats; agents: string[]; shown: string[]; measure: Measure }) {
  const silent = Object.keys(AGENTS).filter((a) => AGENTS[a].tokens === false);
  const earliest = Math.min(...agents.map((a) => stats.firstAt[a]));
  const yes = (on: boolean) => (on ? <span>Reported</span> : <span className="muted">Not reported</span>);
  const notes = agents.filter((a) => AGENTS[a]?.statsNote);
  // What's worth knowing without opening it: for the agents and measure shown, in this period.
  const start = stats.edges[0];
  const later = shown.filter((a) => stats.firstAt[a] > start);
  const notReported = shown.filter((a) => !reports(stats, a, measure));
  const measureName = MEASURES.find(([m]) => m === measure)![1];
  const limits = [
    agents.length ? `Records from ${shortDate(earliest, true)}` : "No records yet",
    ...(later.length ? [`${listNames(later)}: records start within this period`] : []),
    ...(notReported.length ? [`${measureName} not reported by ${listNames(notReported)}`] : []),
    ...(silent.length ? [`${listNames(silent)} not counted (no token reports)`] : []),
  ];
  return (
    <details className="stats-card stats-coverage">
      <summary>
        <span className="stats-coverage-title">Data coverage</span>
        <span className="stats-coverage-limits">
          {limits.map((l) => (
            <span key={l}>{l}</span>
          ))}
        </span>
        <span className="stats-coverage-key">
          <span className="stats-swatch hatched" /> or — not recorded · 0 recorded, no usage
        </span>
      </summary>
      {agents.length > 0 && (
        <div className="stats-table-wrap">
          <table className="stats-table">
            <thead>
              <tr>
                <th scope="col">Agent</th>
                <th scope="col">First record</th>
                <th scope="col">Reasoning</th>
                <th scope="col">Cache reads</th>
                <th scope="col">Cache writes</th>
              </tr>
            </thead>
            <tbody>
              {agents.map((a) => {
                const r = stats.reported?.[a];
                return (
                  <tr key={a}>
                    <th scope="row">{agentName(a)}</th>
                    <td>{shortDate(stats.firstAt[a], true)}</td>
                    <td>{yes(r?.reasoning ?? true)}</td>
                    <td>{yes(r?.cacheRead ?? true)}</td>
                    <td>{yes(r?.cacheWrite ?? true)}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
      <ul className="stats-coverage-notes small muted">
        <li>
          Output and new input are reported by every agent. “Not reported” means the agent has never sent that count, so it shows as not reported, not as zero.
        </li>
        <li>Nothing before an agent’s first record is in the ledger: those periods show as not recorded (hatched), and no change is given against them.</li>
        {silent.map((a) => (
          <li key={a}>{agentName(a)} doesn’t report token usage, so it isn’t counted.</li>
        ))}
        {notes.map((a) => (
          <li key={a}>
            {agentName(a)}: {AGENTS[a].statsNote}
          </li>
        ))}
        <li>Totals are as each agent reports them; tokenizers differ between models, and no costs are shown.</li>
      </ul>
    </details>
  );
}
