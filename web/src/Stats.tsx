// The Statistics page (Stage 6): token usage over a period, by agent, model,
// project and session. The arithmetic is in statsModel.ts; this draws it.
//
// One measure at a time (Output by default), chosen from the four figures at
// the top, which also show the selection's makeup. The chart stacks agents per
// day (or hour for Today); clicking a column narrows everything below to it.
// Sessions open in the workbench unless they can't be (a Codex review thread,
// a chat archived in Codex, a transcript that's gone), which is said instead.
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { AgentLogo } from "./AgentLogo.tsx";
import { AGENTS, api, ApiReadError, formatTokens } from "./api.ts";
import {
  breakdown,
  CHART_COLORS,
  change,
  LABELS,
  MEASURES,
  periodsFor,
  previousOf,
  projectLabel,
  RANGES,
  STACK,
  ticks,
  type Measure,
  type Range,
  type Stats,
} from "./statsModel.ts";
import { watchQuery } from "./watchQuery.ts";

const agentName = (a: string) => AGENTS[a]?.name ?? a;
const stackRank = (a: string) => (STACK.includes(a) ? STACK.indexOf(a) : STACK.length);
const full = (n: number) => n.toLocaleString();
const share = (part: number, whole: number) => (whole > 0 ? `${Math.round((part / whole) * 100)}%` : "");

function periodName(start: number, unit: "hour" | "day", long = false): string {
  const d = new Date(start);
  if (unit === "hour") return d.toLocaleTimeString(undefined, { hour: "numeric" });
  return d.toLocaleDateString(undefined, long ? { weekday: "long", month: "short", day: "numeric" } : { month: "short", day: "numeric" });
}

interface Loaded {
  stats: Stats;
  /** The period before, as one: for the change shown beside the chosen measure. */
  prior: Stats;
  comparedFrom: number;
  unit: "hour" | "day";
}

export function StatsPage({ changes, onOpen }: { changes: EventTarget; onOpen: (key: string) => void }) {
  const [range, setRange] = useState<Range>("7d");
  const [measure, setMeasure] = useState<Measure>("output");
  const [only, setOnly] = useState<number | null>(null);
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
        const { edges, unit } = periodsFor(range, now);
        const [from, to] = previousOf(range, now);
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
  }, [range, changes]);

  const view = useMemo(() => (loaded ? breakdown(loaded.stats, measure, only) : null), [loaded, measure, only]);
  const priorTotal = useMemo(() => (loaded ? breakdown(loaded.prior, measure).total : 0), [loaded, measure]);

  const name = MEASURES.find(([m]) => m === measure)![1];
  return (
    <div className="stats pad">
      <header className="stats-head">
        <h1 className="stats-title">Statistics</h1>
        <div className="segmented" role="radiogroup" aria-label="Period">
          {RANGES.map(([r, label]) => (
            <button key={r} role="radio" aria-checked={range === r} className={range === r ? "on" : ""} onClick={() => setRange(r)}>
              {label}
            </button>
          ))}
        </div>
      </header>

      {error && !loaded && <p className="muted">{error}</p>}
      {!loaded && !error && <p className="muted">Reading…</p>}
      {loaded && view && (
        <>
          <Figures
            view={view}
            measure={measure}
            setMeasure={setMeasure}
            delta={
              only === null
                ? change(
                    view.total,
                    priorTotal,
                    loaded.comparedFrom,
                    // Records must reach back for every agent shown, or the comparison isn't fair.
                    Math.max(...view.agents.map((a) => loaded.stats.firstAt[a.agent] ?? Number.POSITIVE_INFINITY), Number.NEGATIVE_INFINITY),
                  )
                : null
            }
            range={range}
          />
          <section className="stats-card" aria-labelledby="stats-chart-title">
            <div className="stats-card-head">
              <h2 id="stats-chart-title">
                {name} by {loaded.unit}
              </h2>
              {only !== null && (
                <span className="stats-filter">
                  {periodName(loaded.stats.edges[only], loaded.unit, true)}
                  <button className="link" onClick={() => setOnly(null)}>
                    Show all
                  </button>
                </span>
              )}
            </div>
            <Chart stats={loaded.stats} view={view} unit={loaded.unit} only={only} onPick={(b) => setOnly(only === b ? null : b)} />
          </section>
          <div className="stats-grid">
            <Agents view={view} />
            <Projects view={view} onOpen={onOpen} />
          </div>
          <Notes stats={loaded.stats} />
        </>
      )}
    </div>
  );
}

/** The four measures, each a figure; the chosen one is the page's measure and carries the change. */
function Figures({
  view,
  measure,
  setMeasure,
  delta,
  range,
}: {
  view: NonNullable<ReturnType<typeof breakdown>>;
  measure: Measure;
  setMeasure: (m: Measure) => void;
  delta: number | null;
  range: Range;
}) {
  const c = view.composition;
  const values: Record<Measure, number> = { output: c.output, input: c.input, cacheRead: c.cacheRead, cacheWrite: c.cacheWrite };
  const versus = range === "today" ? "vs. this time yesterday" : `vs. the ${RANGES.find(([r]) => r === range)![1]} before`;
  return (
    <div className="stats-figures" role="radiogroup" aria-label="Measure">
      {MEASURES.map(([m, label, help]) => (
        <button
          key={m}
          role="radio"
          aria-checked={measure === m}
          className={`stats-figure ${measure === m ? "on" : ""}`}
          onClick={() => setMeasure(m)}
          title={help}
        >
          <span className="stats-figure-label">{label}</span>
          <span className="stats-figure-value" title={full(values[m])}>
            {formatTokens(values[m])}
          </span>
          <span className="stats-figure-sub">{m === "output" && c.reasoning > 0 ? `of which ${formatTokens(c.reasoning)} reasoning` : " "}</span>
          <span className="stats-figure-sub">{measure === m && delta !== null ? `${delta > 0 ? "+" : ""}${delta}% ${versus}` : " "}</span>
        </button>
      ))}
    </div>
  );
}

// ---- The chart: columns per period, agents stacked ----

const CHART_H = 200;
const PAD = { top: 8, right: 8, bottom: 24, left: 44 };

function Chart({
  stats,
  view,
  unit,
  only,
  onPick,
}: {
  stats: Stats;
  view: NonNullable<ReturnType<typeof breakdown>>;
  unit: "hour" | "day";
  only: number | null;
  onPick: (b: number) => void;
}) {
  const box = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(640);
  const [hover, setHover] = useState<number | null>(null);
  useLayoutEffect(() => {
    const el = box.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setWidth(Math.max(280, el.clientWidth)));
    ro.observe(el);
    setWidth(Math.max(280, el.clientWidth));
    return () => ro.disconnect();
  }, []);

  const n = view.periods.length;
  const max = Math.max(0, ...view.periods.map((p) => p.total));
  const axis = ticks(max);
  const top = axis[axis.length - 1] || 1;
  const plotW = width - PAD.left - PAD.right;
  const plotH = CHART_H - PAD.top - PAD.bottom;
  const slot = plotW / n;
  const barW = Math.max(2, Math.min(24, slot - 2));
  const y = (v: number) => PAD.top + plotH - (v / top) * plotH;
  const present = [...new Set(view.periods.flatMap((p) => Object.keys(p.byAgent).filter((a) => p.byAgent[a] > 0)))].sort((a, b) => stackRank(a) - stackRank(b));
  // Labels along the bottom: every period when they fit, else a regular few.
  const every = Math.max(1, Math.ceil(n / Math.max(1, Math.floor(plotW / (unit === "hour" ? 34 : 52)))));

  const tip = hover !== null ? view.periods[hover] : null;
  return (
    <div className="stats-chart" ref={box}>
      {present.length > 1 && (
        <div className="stats-legend" aria-hidden="true">
          {present.map((a) => (
            <span key={a} className="stats-key">
              <span className="stats-swatch" style={{ background: CHART_COLORS[a] ?? "var(--muted)" }} />
              {agentName(a)}
            </span>
          ))}
        </div>
      )}
      <svg width={width} height={CHART_H} role="img" aria-label={`Columns by ${unit}; the table below has the same figures.`}>
        {axis.map((t) => (
          <g key={t}>
            <line x1={PAD.left} x2={width - PAD.right} y1={y(t)} y2={y(t)} className="stats-grid-line" />
            <text x={PAD.left - 6} y={y(t)} className="stats-tick" textAnchor="end" dominantBaseline="middle">
              {formatTokens(t)}
            </text>
          </g>
        ))}
        {view.periods.map((p, i) => {
          const cx = PAD.left + slot * i + slot / 2;
          const x = cx - barW / 2;
          let base = 0;
          const parts = present.filter((a) => (p.byAgent[a] ?? 0) > 0);
          const dim = only !== null && only !== i;
          return (
            <g key={p.b} className={dim ? "stats-dim" : undefined}>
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
                return h > 0 ? <path key={a} d={d} fill={CHART_COLORS[a] ?? "var(--muted)"} /> : null;
              })}
              {i % every === 0 && (
                <text x={cx} y={CHART_H - 6} className="stats-tick" textAnchor="middle">
                  {unit === "hour" ? new Date(stats.edges[i]).getHours() : periodName(stats.edges[i], "day")}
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
        <div className="stats-tip" style={{ left: Math.min(width - 190, Math.max(0, PAD.left + slot * hover + slot / 2 + 12)), top: 28 }} role="status">
          <strong>{periodName(stats.edges[hover], unit, true)}</strong>
          {present
            .filter((a) => (tip.byAgent[a] ?? 0) > 0)
            .map((a) => (
              <span key={a} className="stats-tip-row">
                <span className="stats-swatch" style={{ background: CHART_COLORS[a] }} />
                <span>{agentName(a)}</span>
                <span className="num">{full(tip.byAgent[a])}</span>
              </span>
            ))}
          <span className="stats-tip-row total">
            <span />
            <span>Total</span>
            <span className="num">{full(tip.total)}</span>
          </span>
          <span className="stats-tip-hint">Click to show only this {unit}</span>
        </div>
      )}
      <details className="stats-table">
        <summary>Show as a table</summary>
        <table>
          <thead>
            <tr>
              <th scope="col">{unit === "hour" ? "Hour" : "Day"}</th>
              {present.map((a) => (
                <th key={a} scope="col" className="num">
                  {agentName(a)}
                </th>
              ))}
              <th scope="col" className="num">
                Total
              </th>
            </tr>
          </thead>
          <tbody>
            {view.periods.map((p, i) => (
              <tr key={p.b}>
                <th scope="row">{periodName(stats.edges[i], unit, true)}</th>
                {present.map((a) => (
                  <td key={a} className="num">
                    {full(p.byAgent[a] ?? 0)}
                  </td>
                ))}
                <td className="num">{full(p.total)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </details>
    </div>
  );
}

// ---- Rankings ----

function Agents({ view }: { view: NonNullable<ReturnType<typeof breakdown>> }) {
  const [open, setOpen] = useState<string | null>(null);
  return (
    <section className="stats-card" aria-labelledby="stats-agents">
      <h2 id="stats-agents">By agent and model</h2>
      {!view.agents.length && <p className="muted small">Nothing recorded for this period.</p>}
      <ul className="stats-list">
        {view.agents.map((a) => (
          <li key={a.agent}>
            <button className="stats-row" aria-expanded={open === a.agent} onClick={() => setOpen(open === a.agent ? null : a.agent)}>
              <AgentLogo agent={a.agent} size={16} />
              <span className="stats-row-name">{agentName(a.agent)}</span>
              <span className="stats-row-share">{share(a.value, view.total)}</span>
              <span className="stats-row-value" title={full(a.value)}>
                {formatTokens(a.value)}
              </span>
            </button>
            {open === a.agent && (
              <ul className="stats-sublist">
                {a.models.map((m) => (
                  <li key={m.model} className="stats-subrow">
                    <span className="stats-row-name">{m.model}</span>
                    <span className="stats-row-share">{share(m.value, a.value)}</span>
                    <span className="stats-row-value" title={full(m.value)}>
                      {formatTokens(m.value)}
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </li>
        ))}
      </ul>
    </section>
  );
}

/** Sessions shown under a project at most. */
const TOP_SESSIONS = 8;

function Projects({ view, onOpen }: { view: NonNullable<ReturnType<typeof breakdown>>; onOpen: (key: string) => void }) {
  const [open, setOpen] = useState<string | null>(null);
  return (
    <section className="stats-card" aria-labelledby="stats-projects">
      <h2 id="stats-projects">By project and session</h2>
      {!view.projects.length && <p className="muted small">Nothing recorded for this period.</p>}
      <ul className="stats-list">
        {view.projects.map((p) => {
          const id = p.project ?? "";
          return (
            <li key={id}>
              <button className="stats-row" aria-expanded={open === id} onClick={() => setOpen(open === id ? null : id)} title={p.project ?? undefined}>
                <span className="stats-row-name">{projectLabel(p.project)}</span>
                <span className="stats-row-share">{share(p.value, view.total)}</span>
                <span className="stats-row-value" title={full(p.value)}>
                  {formatTokens(p.value)}
                </span>
              </button>
              {open === id && (
                <ul className="stats-sublist">
                  {p.sessions.slice(0, TOP_SESSIONS).map(({ key, value, session }) => {
                    const label = session?.label ? LABELS[session.label] : null;
                    const title = session?.title?.trim() || "Untitled session";
                    return (
                      <li key={key} className="stats-subrow">
                        <AgentLogo agent={session?.agent ?? key.split(":")[0]} size={14} />
                        {label ? (
                          <span className="stats-row-name" title={`${title} · ${label}`}>
                            {title} <span className="stats-label">{label}</span>
                          </span>
                        ) : (
                          <button className="stats-row-name link" onClick={() => onOpen(key)} title="Open in the workbench">
                            {title}
                          </button>
                        )}
                        <span className="stats-row-value" title={full(value)}>
                          {formatTokens(value)}
                        </span>
                      </li>
                    );
                  })}
                  {p.sessions.length > TOP_SESSIONS && <li className="stats-subrow muted small">and {p.sessions.length - TOP_SESSIONS} more</li>}
                </ul>
              )}
            </li>
          );
        })}
      </ul>
    </section>
  );
}

function Notes({ stats }: { stats: Stats }) {
  const first = Object.entries(stats.firstAt).sort((a, b) => stackRank(a[0]) - stackRank(b[0]));
  return (
    <footer className="stats-notes small muted">
      <p>
        First recorded activity:{" "}
        {first.map(([a, t], i) => (
          <span key={a}>
            {i > 0 && " · "}
            {agentName(a)} {new Date(t).toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" })}
          </span>
        ))}
        . Nothing earlier is in the ledger, so earlier days show as empty.
      </p>
      <p>
        Grok Bot doesn't report token usage, so it isn't counted here. A Claude Code session's figures include its subagents. Totals are as each agent reports
        them; tokenizers differ between models.
      </p>
    </footer>
  );
}
