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
import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { AgentLogo } from "./AgentLogo.tsx";
import { AGENTS, api, ApiReadError, defaultAgents, importedGrok, projectName } from "./api.ts";
import {
  agentOrder,
  breakdown,
  change,
  colorsFor,
  compactTokens,
  ComparisonError,
  coverageOf,
  dateSpan,
  dayStart,
  formatShare,
  daysBetween,
  LABELS,
  MAX_CUSTOM_DAYS,
  MEASURES,
  missingMeasure,
  onlyAgents,
  periodName,
  readStatistics,
  selectedBucket,
  seriesPatterns,
  shortDate,
  RANGES,
  reports,
  ticks,
  type Breakdown,
  type Measure,
  type Range,
  type Stats,
  type StatsSnapshot,
  type Unit,
} from "./statsModel.ts";
import { Actions, Button, Checkbox, ChoiceList, Notice, Segmented, Select, Spinner, TextField } from "./ui/index.ts";
import { type UsageRead, useUsage } from "./usageRead.ts";
import "./stats.css";

/** An agent's name: the registry's, else its id with a capital. */
const agentName = (a: string) => AGENTS[a]?.name ?? a.charAt(0).toUpperCase() + a.slice(1);
const full = (n: number) => n.toLocaleString();
/** Agents by short name; past `max`, the rest as "and N more" (the Data coverage table lists them all). */
const listNames = (agents: string[], max = 4) => {
  const names = agents.map((a) => AGENTS[a]?.short ?? agentName(a));
  return names.length > max ? `${names.slice(0, max - 1).join(", ")} and ${names.length - max + 1} more` : names.join(", ");
};

/** "YYYY-MM-DD" for a date input, in local time; and back. */
const dateValue = (t: number) => {
  const d = new Date(t);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
};
const fromDateValue = (v: string): number | null => {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(v);
  return m ? new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3])).getTime() : null;
};

interface StatsQuery {
  range: Range;
  first: number;
  last: number;
}

function readProblem(cause: unknown): string {
  if (cause instanceof ComparisonError) return "The comparison period could not be loaded. Try again to update both periods.";
  if (cause instanceof ApiReadError) {
    return cause.status === 404
      ? "This engine does not support Statistics. Restart the engine with the current version of Agent Connector."
      : `The engine could not load statistics (HTTP ${cause.status}).`;
  }
  return "Couldn’t load statistics. Check the engine connection and try again.";
}

export function StatsPage({ changes, onOpen, onUsage }: { onUsage?: () => void; changes: EventTarget; onOpen: (key: string) => void }) {
  const [query, setQuery] = useState<StatsQuery>(() => ({ range: "7d", first: dayStart(Date.now(), -13), last: dayStart(Date.now()) }));
  const [selected, setSelected] = useState<number | null>(null);
  const read = useCallback((signal: AbortSignal) => readStatistics(query.range, query, api.stats, signal), [query]);
  const usage = useUsage(changes, read);
  return (
    <StatsReport
      onUsage={onUsage}
      query={query}
      onQuery={(next) => {
        setSelected(null);
        setQuery(next);
      }}
      usage={usage}
      onOpen={onOpen}
      selected={selected}
      setSelected={setSelected}
    />
  );
}

/** Render one request's snapshot and status together, including any failed
 * attempt to replace it. Local measure and agent filters never issue reads. */
export function StatsReport({
  onUsage,
  query,
  onQuery,
  usage,
  onOpen,
  selected,
  setSelected,
}: {
  query: StatsQuery;
  onQuery: (next: StatsQuery) => void;
  onUsage?: () => void;
  usage: UsageRead<StatsSnapshot> & { request?: () => void };
  onOpen: (key: string) => void;
  selected: number | null;
  setSelected: (start: number | null) => void;
}) {
  const { range } = query;
  const { value: loaded, updatedAt, loading, failure, activity, request } = usage;
  const error = failure && readProblem(failure.cause);
  const only = loaded ? selectedBucket(loaded.stats.edges, selected) : null;
  const setOnly = (b: number | null) => setSelected(b === null || !loaded ? null : loaded.stats.edges[b]);
  const [measure, setMeasure] = useState<Measure>("output");
  // A set of exclusions so an agent seen for the first time is shown.
  const [hidden, setHidden] = useState<ReadonlySet<string>>(new Set());
  const usageButton = useRef<HTMLButtonElement>(null);
  const returning = useRef(false);
  const page = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (returning.current) {
      returning.current = false;
      usageButton.current?.focus();
    }
    const el = page.current;
    if (!el) return;
    // Reflow can move the focused control below the fold, without a focus
    // change for the browser to scroll into view.
    const observer = new ResizeObserver(() => {
      el.querySelector<HTMLElement>(":focus-visible")?.scrollIntoView({ block: "nearest", inline: "nearest" });
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  // Every agent with records, in a fixed order, each with a colour that stays its own whatever is filtered.
  const agents = useMemo(() => (loaded ? agentOrder(AGENTS, loaded.stats.firstAt).filter((a) => AGENTS[a]?.tokens !== false) : []), [loaded]);
  const colors = useMemo(() => colorsFor(agents, AGENTS), [agents]);
  const excluded = useMemo(() => (agents.every((a) => hidden.has(a)) ? new Set<string>() : hidden), [agents, hidden]);
  const shown = useMemo(() => agents.filter((a) => !excluded.has(a)), [agents, excluded]);
  const filtered = useMemo(() => {
    if (!loaded) return null;
    const keep = (a: string) => shown.includes(a);
    return { stats: onlyAgents(loaded.stats, keep), prior: onlyAgents(loaded.prior, keep) };
  }, [loaded, shown]);
  const view = useMemo(() => (filtered ? breakdown(filtered.stats, measure, only) : null), [filtered, measure, only]);
  const priorTotal = useMemo(() => (filtered ? breakdown(filtered.prior, measure).total : 0), [filtered, measure]);

  const end = loaded ? loaded.stats.edges[only === null ? loaded.stats.edges.length - 1 : only + 1] : 0;
  const rangeLabel = loaded ? dateSpan(loaded.stats.edges[0], loaded.stats.edges.at(-1)!) : "";
  const lastRead = updatedAt != null ? new Date(updatedAt).toLocaleString() : "";
  const problem = loaded ? `Statistics are stale. Last read ${lastRead}.` : "Statistics unavailable.";
  const action = error ? "Retry" : "Refresh";
  const versus =
    range === "today"
      ? "vs. this time yesterday"
      : range === "custom"
        ? `vs. the ${daysBetween(query.first, query.last)} days before`
        : `vs. the ${RANGES.find(([r]) => r === range)![1]} before`;

  return (
    <div className="stats pad" ref={page}>
      <header className="stats-head">
        <div className="stats-heading">
          <h1 className="stats-title">Statistics</h1>
          <p className="stats-intro">Token usage across your AI agents.</p>
          {loaded && (
            <p className="stats-intro">
              {rangeLabel}
              {!error && (
                <>
                  {" "}
                  · <span className="stats-read-time">Last read {lastRead}</span>
                </>
              )}
            </p>
          )}
        </div>
        <div className="stats-controls">
          <Actions>
            {onUsage && (
              <Button
                size="sm"
                ref={usageButton}
                onClick={() => {
                  returning.current = true;
                  onUsage();
                }}
              >
                Usage
              </Button>
            )}
            {agents.length > 1 && <AgentFilter agents={agents} colors={colors} hidden={excluded} setHidden={setHidden} />}
            <Select aria-label="Period" value={range} onChange={(e) => onQuery({ ...query, range: e.target.value as Range })}>
              {RANGES.map(([r, label]) => (
                <option key={r} value={r}>
                  {label}
                </option>
              ))}
            </Select>
            <Button size="sm" subject={JSON.stringify(query)} busy={loading} onClick={() => request?.()} aria-label={`${action} statistics`}>
              {action}
            </Button>
          </Actions>
        </div>
      </header>
      {range === "custom" && <CustomRange value={query} onChange={(value) => onQuery({ ...query, ...value })} />}
      <span className="sr-only" role="status">
        {activity === "reading" ? "Reading statistics…" : error ? `${problem} ${error}` : activity === "updated" ? "Statistics updated." : ""}
      </span>
      {error && (
        <Notice tone="danger" title={problem} live={false}>
          {error}
        </Notice>
      )}
      {!loaded && !error && loading && <Spinner label="Reading statistics…" />}
      {loaded?.stats.availability?.["grok-acp"] && (
        <Notice live={false}>
          {loaded.stats.availability["grok-acp"] === "unavailable"
            ? "Token measurements unavailable for current Cursor sessions. Historical records are not complete current coverage."
            : "Some current Cursor sessions have no readable token measurement. Historical records are not complete current coverage."}
        </Notice>
      )}
      {loaded && !agents.length && !loaded.stats.availability?.["grok-acp"] && <Notice live={false}>No token usage has been recorded yet.</Notice>}
      {loaded && filtered && view && agents.length > 0 && (
        <>
          <Figures
            stats={filtered.stats}
            end={end}
            shown={shown}
            view={view}
            measure={measure}
            setMeasure={setMeasure}
            delta={
              only === null && !error
                ? change(
                    view.total,
                    priorTotal,
                    loaded.prior.edges[0],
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
            <Agents stats={filtered.stats} prior={filtered.prior} end={end} view={view} measure={measure} shown={shown} colors={colors} />
            <Projects view={view} colors={colors} onOpen={onOpen} missing={missingMeasure(filtered.stats, shown, measure, end)} />
          </div>
        </>
      )}
      {loaded && <Coverage stats={loaded.stats} agents={agents} shown={shown} measure={measure} />}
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
    const away = (e: Event) => {
      if (!box.current?.contains(e.target as Node)) setOpen(false);
    };
    const key = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setOpen(false);
        box.current?.querySelector<HTMLButtonElement>(".stats-filter-button")?.focus();
      }
    };
    document.addEventListener("pointerdown", away);
    document.addEventListener("focusin", away);
    document.addEventListener("keydown", key);
    return () => {
      document.removeEventListener("pointerdown", away);
      document.removeEventListener("focusin", away);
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
      <Button size="sm" className="stats-filter-button" aria-expanded={open} aria-controls={open ? menuId : undefined} onClick={() => setOpen(!open)}>
        <span className="stats-filter-dots" aria-hidden="true">
          {shown.slice(0, 4).map((a) => (
            <span key={a} className="stats-swatch" style={{ background: colors[a] }} />
          ))}
        </span>
        {label}
        <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true">
          <path d="M2 3.5 5 6.5 8 3.5" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      </Button>
      {open && (
        <fieldset className="stats-menu" id={menuId} aria-label="Agents to count">
          {agents.map((a) => {
            const on = !hidden.has(a);
            return (
              <Checkbox
                key={a}
                checked={on}
                disabled={on && shown.length === 1}
                onChange={() => toggle(a)}
                label={
                  <span className="stats-menu-row">
                    <span className="stats-swatch" style={{ background: colors[a] }} />
                    <AgentLogo agent={a} size={14} color={colors[a]} />
                    {agentName(a)}
                  </span>
                }
              />
            );
          })}
          <div className="stats-menu-foot">
            <Button size="sm" variant="quiet" disabled={!hidden.size} onClick={() => setHidden(new Set())}>
              Show all agents
            </Button>
          </div>
        </fieldset>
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
      <Actions>
        <TextField type="date" label="From" value={dateValue(value.first)} max={dateValue(today)} onChange={(e) => set("first", e.target.value)} />
        <TextField type="date" label="To" value={dateValue(value.last)} max={dateValue(today)} onChange={(e) => set("last", e.target.value)} />
      </Actions>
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
  end,
  shown,
  view,
  measure,
  setMeasure,
  delta,
  versus,
}: {
  stats: Stats;
  end: number;
  shown: string[];
  view: Breakdown;
  measure: Measure;
  setMeasure: (m: Measure) => void;
  delta: number | null;
  versus: string;
}) {
  const labelId = useId();
  const c = view.composition;
  const reasoningReported = shown.some((a) => stats.reported?.[a]?.reasoning ?? true);
  return (
    <div className="stats-figures">
      <span className="sr-only" id={labelId}>
        Measure
      </span>
      <ChoiceList
        value={measure}
        labelledBy={labelId}
        onChange={setMeasure}
        options={MEASURES.map(([m, label, help]) => {
          const missing = missingMeasure(stats, shown, m, end);
          const notBy = shown.filter((a) => !reports(stats, a, m));
          const note =
            missing === "Not reported"
              ? ""
              : notBy.length
                ? `Not reported by ${listNames(notBy)}`
                : m === "output" && reasoningReported && c.reasoning > 0
                  ? `incl. ${compactTokens(c.reasoning)} reasoning`
                  : "";
          return [
            m,
            <span key={m} className="stats-figure-top" title={help}>
              <span>{label}</span>
              {measure === m && !missing && delta !== null && (
                <span className="stats-delta" title={versus}>
                  {delta > 0 ? "+" : delta < 0 ? "−" : ""}
                  {Math.abs(delta)}%<span className="sr-only"> {versus}</span>
                </span>
              )}
            </span>,
            <>
              {missing ? (
                <span className="stats-figure-value none">{missing}</span>
              ) : (
                <span className="stats-figure-value" title={`${full(c[m])} tokens`}>
                  {compactTokens(c[m])}
                  <span className="stats-unit"> tokens</span>
                </span>
              )}
              {note && <span className="stats-figure-sub">{note}</span>}
            </>,
          ] as const;
        })}
      />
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
  const [display, setDisplay] = useState<"chart" | "table">("chart");
  const bucket = useRef<HTMLDivElement>(null);
  const name = MEASURES.find(([m]) => m === measure)![1];
  const reporting = shown.filter((a) => reports(stats, a, measure));
  const edges = stats.edges;
  const labels = useMemo(() => edges.slice(0, -1).map((start, i) => periodName(start, edges[i + 1], unit, true)), [edges, unit]);
  const scope = only === null ? rangeLabel : labels[only];
  const missing = missingMeasure(stats, shown, measure, edges[only === null ? edges.length - 1 : only + 1]);
  const onPick = (b: number) => setOnly(only === b ? null : b);
  return (
    <section className="stats-card" aria-labelledby="stats-chart-title">
      <div className="stats-card-head">
        <div>
          <h2 id="stats-chart-title">
            {name} tokens by {unit}
          </h2>
          <p className="stats-total">
            {missing ?? (
              <>
                <strong title={`${full(view.total)} tokens`}>{compactTokens(view.total)}</strong> tokens
              </>
            )}
            {" · "}
            <span role="status">{scope}</span>
          </p>
        </div>
        <Segmented
          size="sm"
          label="Show as"
          value={display}
          onChange={setDisplay}
          options={[
            ["chart", "Chart"],
            ["table", "Table"],
          ]}
        />
      </div>
      <div className="stats-bucket" ref={bucket}>
        <Actions>
          <Select
            label="Focus period"
            value={only === null ? "" : edges[only]}
            onChange={(e) => {
              const value = e.target.value;
              setOnly(value === "" ? null : selectedBucket(edges, Number(value)));
            }}
          >
            <option value="">Whole period</option>
            {labels.map((label, i) => (
              <option key={edges[i]} value={edges[i]}>
                {label}
              </option>
            ))}
          </Select>
          {only !== null && (
            <Button
              size="sm"
              variant="quiet"
              subject={String(edges[only])}
              onClick={() => {
                setOnly(null);
                bucket.current?.querySelector("select")?.focus();
              }}
            >
              Show the whole period
            </Button>
          )}
        </Actions>
      </div>
      {!reporting.length ? (
        <p className="muted small stats-empty">
          {shown.length === 1 ? `${agentName(shown[0])} doesn’t` : "The agents shown don’t"} report {name.toLowerCase()}.
        </p>
      ) : display === "table" ? (
        <UsageTable stats={stats} view={view} unit={unit} agents={reporting} labels={labels} only={only} onPick={onPick} />
      ) : (
        <Chart
          stats={stats}
          view={view}
          unit={unit}
          agents={reporting}
          notReported={shown.filter((a) => !reporting.includes(a))}
          colors={colors}
          only={only}
          onPick={onPick}
        />
      )}
    </section>
  );
}

const CHART_H = 200;
const PAD = { top: 8, right: 8, bottom: 24, left: 44 };

/** Legend and bars reference the very same SVG paint. A contrasting backing
 * lets the strokes show up on both light and dark provider colours. */
function SeriesPattern({ id, color, mark }: { id: string; color: string; mark: { number: number; path: string | null } }) {
  const size = mark.path ? 8 : 16;
  return (
    <pattern id={id} width={size} height={size} patternUnits="userSpaceOnUse">
      <rect width={size} height={size} fill={color} className="stats-series-base" />
      {mark.path ? (
        <>
          <path d={mark.path} className="stats-series-under" />
          <path d={mark.path} className="stats-series-ink" />
        </>
      ) : (
        <text x={size / 2} y={size / 2} textAnchor="middle" dominantBaseline="middle" className="stats-series-number">
          {mark.number}
        </text>
      )}
    </pattern>
  );
}

function MissingPattern({ id }: { id: string }) {
  return (
    <pattern id={id} width="6" height="6" patternUnits="userSpaceOnUse" patternTransform="rotate(45)">
      <line x1="2" y1="0" x2="2" y2="6" className="stats-hatch-line" strokeDasharray="3 3" />
    </pattern>
  );
}

function Swatch({ id, missing }: { id: string; missing?: boolean }) {
  return (
    <svg width="16" height="16" aria-hidden="true" className="stats-pattern-key">
      {missing && (
        <defs>
          <MissingPattern id={id} />
        </defs>
      )}
      <rect width="16" height="16" rx="2" fill={`url(#${id})`} />
    </svg>
  );
}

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
  const marks = useMemo(() => seriesPatterns(Object.keys(colors)), [colors]);
  const idFor = (a: string) => `${hatch}-series-${marks[a].number}`;
  const [width, setWidth] = useState(640);
  const [hoverStart, setHoverStart] = useState<number | null>(null);
  useLayoutEffect(() => {
    const el = box.current;
    if (!el) return;
    const resize = () => setWidth(Math.max(120, el.clientWidth));
    const ro = new ResizeObserver(resize);
    ro.observe(el);
    resize();
    return () => ro.disconnect();
  }, []);

  const edges = stats.edges;
  const hover = selectedBucket(edges, hoverStart);
  const n = view.periods.length;
  const coverage = useMemo(() => view.periods.map((_, i) => coverageOf(edges[i + 1], agents, stats.firstAt)), [view, edges, agents, stats.firstAt]);
  const max = Math.max(0, ...view.periods.map((p) => p.total));
  const axis = ticks(max);
  const top = axis[axis.length - 1] || 1;
  const plotW = width - PAD.left - PAD.right;
  const plotH = CHART_H - PAD.top - PAD.bottom;
  const slot = plotW / n;
  const barW = Math.min(24, Math.max(slot * 0.75, slot - 2));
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
            <Swatch id={idFor(a)} />
            {agentName(a)}
          </span>
        ))}
        {anyUnrecorded && (
          <span className="stats-key">
            <Swatch id={hatch} />
            Not recorded
          </span>
        )}
        {notReported.length > 0 && <span className="stats-key muted">Not reported by {listNames(notReported)}</span>}
      </div>
      <svg width={width} height={CHART_H} role="img" aria-label={`Columns by ${unit}. Choose a focus period to filter the totals. Table has the same figures.`}>
        <defs>
          {present.map((a) => (
            <SeriesPattern key={a} id={idFor(a)} color={colors[a]} mark={marks[a]} />
          ))}
          <MissingPattern id={hatch} />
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
          return (
            <g key={edges[i]}>
              {only === i && <rect className="stats-selected" x={PAD.left + slot * i} y={PAD.top} width={slot} height={plotH} />}
              {coverage[i].kind === "none" && (
                <rect x={PAD.left + slot * i} y={PAD.top} width={slot} height={plotH} fill={`url(#${hatch})`} className="stats-unrecorded" />
              )}
              {parts.map((a, k) => {
                const v = p.byAgent[a];
                const y0 = y(base);
                const y1 = y(base + v);
                base += v;
                // Leave a small gap without erasing the smallest segments.
                const h = y0 - y1 - (k > 0 ? Math.min(2, (y0 - y1) / 3) : 0);
                const yTop = y1;
                const last = k === parts.length - 1;
                const r = last ? Math.min(4, h, barW / 2) : 0;
                const d = `M${x},${yTop + h} V${yTop + r} Q${x},${yTop} ${x + r},${yTop} H${x + barW - r} Q${x + barW},${yTop} ${x + barW},${yTop + r} V${yTop + h} Z`;
                return h > 0 ? <path key={a} d={d} className="stats-series" fill={`url(#${idFor(a)})`} /> : null;
              })}
              {i % every === 0 && (
                <text x={cx} y={CHART_H - 6} className="stats-tick" textAnchor="middle">
                  {unit === "hour" ? new Date(edges[i]).getHours() : periodName(edges[i], edges[i + 1], unit)}
                </text>
              )}
              {/* biome-ignore lint/a11y/noStaticElementInteractions: pointer hit area within the image, equivalent Focus period selector and date buttons above. */}
              <rect
                x={PAD.left + slot * i}
                y={PAD.top}
                width={slot}
                height={plotH}
                fill="transparent"
                className="stats-hit"
                onPointerEnter={() => setHoverStart(edges[i])}
                onPointerLeave={() => setHoverStart((h) => (h === edges[i] ? null : h))}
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
                      {v ? <Swatch id={idFor(a)} /> : <span />}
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
export function UsageTable({
  stats,
  view,
  unit,
  agents,
  labels,
  only,
  onPick,
}: {
  stats: Stats;
  view: Breakdown;
  unit: Unit;
  agents: string[];
  labels: string[];
  only: number | null;
  onPick: (b: number) => void;
}) {
  const edges = stats.edges;
  const recorded = (a: string, i: number) => stats.firstAt[a] < edges[i + 1];
  const totals = agents.map((a) => view.periods.reduce((t, p) => t + (p.byAgent[a] ?? 0), 0));
  return (
    // biome-ignore lint/a11y/noNoninteractiveTabindex: the table itself scrolls horizontally with the arrow keys.
    <section className="stats-table-wrap" tabIndex={0} aria-label="Usage table">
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
              <tr key={edges[i]}>
                <th scope="row">
                  <Button size="sm" variant="quiet" subject={String(edges[i])} aria-pressed={only === i} onClick={() => onPick(i)}>
                    {labels[i]}
                  </Button>
                </th>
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
            <th scope="row">Whole period</th>
            {totals.map((t, k) => (
              <td key={agents[k]} className="num">
                {recorded(agents[k], view.periods.length - 1) ? full(t) : <span title="Not recorded yet">—</span>}
              </td>
            ))}
            <td className="num">
              {agents.some((a) => recorded(a, view.periods.length - 1)) ? full(totals.reduce((a, b) => a + b, 0)) : <span title="Not recorded">—</span>}
            </td>
          </tr>
        </tfoot>
      </table>
      <p className="muted small stats-table-note">— not recorded yet: the ledger has nothing from that agent this early. 0: recorded, no usage.</p>
    </section>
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
          <Button variant="quiet" size="sm" onClick={() => setAll(!all)} aria-expanded={all}>
            {all ? "Show fewer" : `Show all ${items.length}`}
          </Button>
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

function Agents({
  stats,
  prior,
  end,
  view,
  measure,
  shown,
  colors,
}: {
  stats: Stats;
  prior: Stats;
  end: number;
  view: Breakdown;
  measure: Measure;
  shown: string[];
  colors: Record<string, string>;
}) {
  const [open, setOpen] = useState<string | null>(null);
  // Only suppress an empty import row. Keep explicit selections, comparisons,
  // coverage and the ability to choose a different range intact.
  const rows = shown
    .filter((agent) => !importedGrok(agent) || shown.length === 1 || [stats, prior].some((period) => period.rows.some((r) => r.agent === agent)))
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
                <Button
                  variant="quiet"
                  className="stats-row"
                  subject={a.agent}
                  aria-expanded={open === a.agent}
                  onClick={() => setOpen(open === a.agent ? null : a.agent)}
                >
                  {body}
                </Button>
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

function Projects({
  view,
  colors,
  onOpen,
  missing,
}: {
  view: Breakdown;
  colors: Record<string, string>;
  onOpen: (key: string) => void;
  missing: string | null;
}) {
  const [open, setOpen] = useState<string | null>(null);
  const { visible, more } = useShowAll(view.projects, TOP_PROJECTS);
  return (
    <section className="stats-card" aria-labelledby="stats-projects">
      <h2 id="stats-projects">Usage by project</h2>
      {!view.projects.length && <p className="muted small">{missing ?? "No usage in this period."}</p>}
      <ul className="stats-list">
        {visible.map((p) => {
          const id = p.project ?? "";
          const n = p.sessions.length;
          return (
            <li key={id}>
              <Button variant="quiet" className="stats-row" subject={id} aria-expanded={open === id} onClick={() => setOpen(open === id ? null : id)}>
                <RowBody
                  lead={<Caret />}
                  name={projectName(p.project)}
                  title={p.project ?? "Sessions with no recorded folder"}
                  meta={`${n} ${n === 1 ? "session" : "sessions"}`}
                  value={p.value}
                  whole={view.total}
                  color="var(--muted)"
                />
              </Button>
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
                  <Button size="sm" variant="quiet" className="stats-session-link" subject={key} onClick={() => onOpen(key)} title="Open in the workbench">
                    {title}
                  </Button>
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
  const hatch = useId();
  const silent = defaultAgents.filter((a) => AGENTS[a].tokens === false);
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
          <Swatch id={hatch} missing /> or — not recorded · 0 recorded, no usage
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
        {stats.availability?.["grok-acp"] && (
          <li>
            Cursor (Grok Build):{" "}
            {stats.availability["grok-acp"] === "unavailable"
              ? "current sessions have no readable token measurement, so recorded totals are incomplete."
              : "some current sessions have no readable token measurement, so recorded totals are incomplete."}
          </li>
        )}
        <li>Totals are as each agent reports them; tokenizers differ between models, and no costs are shown.</li>
      </ul>
    </details>
  );
}
