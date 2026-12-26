// A chart from an agent's numbers (chart-spec.ts), drawn in the page's own type and colours. One scale; a colour is a
// series' place in the block and never changes with what is pointed at; every value is also in the table behind "Show data".
import { type ReactNode, useLayoutEffect, useRef, useState } from "react";
import { Button } from "../ui/index.ts";
import { axisNumbers, type ChartSpec, chartNumber, extent, share, ticks } from "./chart-spec.ts";
import { Figure } from "./Figure.tsx";
import { cut, named, wide } from "./measure.ts";

const colour = (i: number) => `var(--rich-series-${i + 1})`;
const HEIGHT = 240;
const PAD = { top: 10, right: 12, bottom: 26 };
/** Narrower than this a chart is drawn as if it were this wide, and made smaller. */
const NARROWEST = 220;
/** The line a name takes when it stands above its bar. */
const NAME = 17;

/** A bar with its far end rounded and its foot square on the baseline. */
function barPath(x: number, y: number, w: number, h: number, end: "up" | "down" | "right" | "left"): string {
  const r = Math.min(4, w / 2, h / 2);
  if (end === "up") return `M${x},${y + h}V${y + r}Q${x},${y} ${x + r},${y}H${x + w - r}Q${x + w},${y} ${x + w},${y + r}V${y + h}Z`;
  if (end === "down") return `M${x},${y}V${y + h - r}Q${x},${y + h} ${x + r},${y + h}H${x + w - r}Q${x + w},${y + h} ${x + w},${y + h - r}V${y}Z`;
  if (end === "right") return `M${x},${y}H${x + w - r}Q${x + w},${y} ${x + w},${y + r}V${y + h - r}Q${x + w},${y + h} ${x + w - r},${y + h}H${x}Z`;
  return `M${x + w},${y}H${x + r}Q${x},${y} ${x},${y + r}V${y + h - r}Q${x},${y + h} ${x + r},${y + h}H${x + w}Z`;
}

interface Drawing {
  spec: ChartSpec;
  width: number;
  at: number | null;
}

/** Bars, lines and areas: labels along one side, values along the other. */
function Plot({ spec, width: room, at }: Drawing) {
  const width = Math.max(room, NARROWEST);
  const [low, high] = extent(spec);
  const scale = ticks(low, high, spec.kind !== "line");
  const [from, to] = [scale[0], scale[scale.length - 1]];
  const said = axisNumbers(scale, spec.unit);
  const n = spec.labels.length;
  const sideways = spec.horizontal;
  const longest = Math.max(...spec.labels.map(wide));
  const numbers = said.map(wide);
  // Names stand beside sideways bars while they leave the bars most of the width, and otherwise above them, whole.
  const above = sideways && longest + 10 > width * 0.4;
  const middling = !sideways && spec.kind !== "bar";
  const ends = middling ? Math.min(48, longest / 2) : 0;
  const left = sideways ? Math.max(above ? 0 : longest + 10, numbers[0] / 2 + 2) : Math.max(Math.max(...numbers) + 10, ends);
  const right = Math.max(PAD.right, sideways ? numbers[numbers.length - 1] / 2 + 2 : ends);
  const across = Math.max(40, width - left - right);
  const thick = sideways ? Math.max(26, (spec.stacked ? 1 : spec.series.length) * 14 + 12) : 0;
  const down = sideways ? n * (thick + (above ? NAME : 0)) : HEIGHT - PAD.top - PAD.bottom;
  const height = down + PAD.top + PAD.bottom;
  const band = (sideways ? down : across) / n;
  const value = (v: number) => ((v - from) / (to - from)) * (sideways ? across : down);
  const y = (v: number) => PAD.top + down - value(v);
  const x = (v: number) => left + value(v);
  const middle = (i: number) => (spec.kind === "bar" ? left + band * (i + 0.5) : left + (n === 1 ? across / 2 : (across * i) / (n - 1)));
  // Labels that would touch are left out evenly; the table has them all.
  const each = spec.kind === "bar" ? band : across / Math.max(1, n - 1);
  const every = sideways ? 1 : Math.max(1, Math.ceil((Math.min(96, longest) + 10) / each));
  const numbered = sideways ? named(scale.map(x), numbers) : scale.map(() => true);

  const grid = scale.map((t, i) =>
    sideways ? (
      <g key={t}>
        <line className="rich-grid" data-base={t === 0 || undefined} x1={x(t)} x2={x(t)} y1={PAD.top} y2={PAD.top + down} />
        {numbered[i] && (
          <text x={x(t)} y={height - 8} textAnchor="middle">
            {said[i]}
          </text>
        )}
      </g>
    ) : (
      <g key={t}>
        <line className="rich-grid" data-base={t === 0 || undefined} x1={left} x2={left + across} y1={y(t)} y2={y(t)} />
        <text x={left - 8} y={y(t) + 4} textAnchor="end">
          {said[i]}
        </text>
      </g>
    ),
  );

  const marks: ReactNode[] = [];
  if (spec.kind === "bar") {
    const groups = spec.stacked ? 1 : spec.series.length;
    const size = Math.max(1, Math.min(24, ((sideways ? thick : band) * 0.72) / groups - (groups > 1 ? 2 : 0)));
    const step = size + (groups > 1 ? 2 : 0);
    for (let i = 0; i < n; i++) {
      let sum = 0;
      const centre = above ? PAD.top + band * i + NAME + thick / 2 : (sideways ? PAD.top : left) + band * (i + 0.5);
      const start = centre - (step * groups - (groups > 1 ? 2 : 0)) / 2;
      // The stack's last part that shows is the one with the rounded end.
      const top = spec.series.reduce((found, s, k) => ((s.values[i] ?? 0) > 0 ? k : found), -1);
      for (const [k, s] of spec.series.entries()) {
        const v = s.values[i];
        if (!v) continue;
        const [a, b] = spec.stacked ? [sum, sum + v] : [Math.min(0, v), Math.max(0, v)];
        if (spec.stacked) sum += v;
        const along = start + (spec.stacked ? 0 : step * k);
        const long = Math.max(1, value(b) - value(a) - (spec.stacked && k !== top ? 2 : 0));
        const flat = spec.stacked && k !== top;
        const d = sideways
          ? flat
            ? `M${x(a)},${along}h${long}v${size}h${-long}Z`
            : barPath(x(a), along, long, size, v < 0 ? "left" : "right")
          : flat
            ? `M${along},${y(a) - long}h${size}v${long}h${-size}Z`
            : barPath(along, y(a) - long, size, long, v < 0 ? "down" : "up");
        marks.push(<path key={`${i}:${k}`} d={d} fill={colour(k)} data-off={(at !== null && at !== i) || undefined} />);
      }
    }
  } else {
    const below = spec.labels.map(() => 0);
    for (const [k, s] of spec.series.entries()) {
      const points = s.values.map((v, i) => {
        if (v === null) return null;
        const base = spec.stacked ? below[i] : Math.max(from, Math.min(to, 0));
        if (spec.stacked) below[i] += v;
        return { i, x: middle(i), y: y(spec.stacked ? base + v : v), base: y(base) };
      });
      // A missing value breaks the line. It isn't drawn through as if it were known.
      const runs: Array<Array<NonNullable<(typeof points)[number]>>> = [];
      points.forEach((p, i) => {
        if (!p) return;
        if (i === 0 || !points[i - 1]) runs.push([]);
        runs[runs.length - 1].push(p);
      });
      runs.forEach((run, r) => {
        const line = run.map((p, i) => `${i ? "L" : "M"}${p.x},${p.y}`).join("");
        if (spec.kind === "area")
          marks.push(
            <path
              // biome-ignore lint/suspicious/noArrayIndexKey: a line's part is its place in it
              key={`area:${k}:${r}`}
              className="rich-area"
              d={`${line}${run
                .toReversed()
                .map((p) => `L${p.x},${p.base}`)
                .join("")}Z`}
              fill={colour(k)}
            />,
          );
        // biome-ignore lint/suspicious/noArrayIndexKey: as above
        marks.push(<path key={`line:${k}:${r}`} className="rich-line" d={line} stroke={colour(k)} />);
        // biome-ignore lint/suspicious/noArrayIndexKey: as above
        if (run.length === 1) marks.push(<circle key={`dot:${k}:${r}`} className="rich-dot" cx={run[0].x} cy={run[0].y} r={4} fill={colour(k)} />);
      });
      const here = at === null ? null : points[at];
      if (here) marks.push(<circle key={`at:${k}`} className="rich-dot" cx={here.x} cy={here.y} r={4.5} fill={colour(k)} />);
    }
  }
  return (
    <svg width={width} height={height} viewBox={`0 0 ${width} ${height}`} role="img" aria-label={described(spec)}>
      {grid}
      {at !== null && spec.kind !== "bar" && <line className="rich-cross" x1={middle(at)} x2={middle(at)} y1={PAD.top} y2={PAD.top + down} />}
      {marks}
      {spec.labels.map((label, i) =>
        sideways ? (
          <text
            // biome-ignore lint/suspicious/noArrayIndexKey: a label is its place on the axis, and two may read the same
            key={i}
            className="rich-name"
            x={above ? 2 : left - 8}
            y={PAD.top + band * i + (above ? NAME - 5 : band / 2 + 4)}
            textAnchor={above ? "start" : "end"}
          >
            {cut(label, above ? width - 4 : left - 8)}
          </text>
        ) : (
          i % every === 0 && (
            <text
              // biome-ignore lint/suspicious/noArrayIndexKey: as above
              key={i}
              x={middle(i)}
              y={height - 8}
              textAnchor="middle"
            >
              {cut(label, Math.max(16, Math.min(each * every - 8, 2 * middle(i), 2 * (width - middle(i)))))}
            </text>
          )
        ),
      )}
    </svg>
  );
}

/** Shares of a whole, as a ring: its names, amounts and shares are in the legend beside it. */
function Ring({ spec, at }: Omit<Drawing, "width">) {
  const values = spec.series[0].values.map((v) => v ?? 0);
  const all = values.reduce((a, b) => a + b, 0);
  const [size, thick] = [168, 30];
  const r = (size - thick) / 2;
  const round = 2 * Math.PI * r;
  const gap = values.filter((v) => v > 0).length > 1 ? 2 : 0;
  let before = 0;
  return (
    <svg width={size} height={size} role="img" aria-label={described(spec)}>
      <g transform={`rotate(-90 ${size / 2} ${size / 2})`}>
        {values.map((v, i) => {
          const part = (v / all) * round;
          const start = before;
          before += part;
          return v > 0 ? (
            <circle
              // biome-ignore lint/suspicious/noArrayIndexKey: a part is its place in the ring
              key={i}
              cx={size / 2}
              cy={size / 2}
              r={r}
              fill="none"
              stroke={colour(i)}
              strokeWidth={thick}
              strokeDasharray={`${Math.max(0.5, part - gap)} ${round}`}
              strokeDashoffset={-start}
              data-off={(at !== null && at !== i) || undefined}
            />
          ) : null;
        })}
      </g>
    </svg>
  );
}

const KIND = { bar: "Bar chart", line: "Line chart", area: "Area chart", pie: "Pie chart" };
const described = (spec: ChartSpec) =>
  `${KIND[spec.kind]}${spec.title ? `: ${spec.title}` : ""}. Show data has its ${spec.series.length * spec.labels.length} values.`;

function Data({ spec }: { spec: ChartSpec }) {
  return (
    <div className="md-table">
      <table>
        <thead>
          <tr>
            <th scope="col">{spec.title ?? "Label"}</th>
            {spec.series.map((s, i) => (
              // biome-ignore lint/suspicious/noArrayIndexKey: a series is its place in the block, and two may have one name
              <th key={i} scope="col" align="right">
                {s.name}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {spec.labels.map((label, i) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: as above
            <tr key={i}>
              <th scope="row">{label}</th>
              {spec.series.map((s, k) => (
                // biome-ignore lint/suspicious/noArrayIndexKey: as above
                <td key={k} align="right">
                  {s.values[i] === null ? "–" : chartNumber(s.values[i], spec.unit)}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export function Chart({ spec, about, source, code }: { spec: ChartSpec; about?: string | null; source: string; code: ReactNode }) {
  const box = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(640);
  const [view, setView] = useState<"chart" | "data" | "code">("chart");
  const [at, setAt] = useState<number | null>(null);
  useLayoutEffect(() => {
    const el = box.current;
    if (!el) return;
    const measure = () => {
      const { paddingLeft, paddingRight } = getComputedStyle(el);
      const room = el.clientWidth - Number.parseFloat(paddingLeft) - Number.parseFloat(paddingRight);
      if (room > 0) setWidth(Math.floor(room));
    };
    measure();
    const watch = new ResizeObserver(measure);
    watch.observe(el);
    return () => watch.disconnect();
  }, []);
  const pie = spec.kind === "pie";
  const all = pie ? spec.series[0].values.reduce<number>((a, b) => a + (b ?? 0), 0) : 0;
  const n = spec.labels.length;
  /** The label nearest to the pointer: a reader aims at a day, not at a line two pixels wide. */
  const point = (e: React.PointerEvent<HTMLDivElement>) => {
    const plot = box.current?.querySelector(".rich-plot > svg")?.getBoundingClientRect();
    const marks = box.current?.querySelector<SVGLineElement>(".rich-grid")?.getBoundingClientRect();
    if (!plot || !marks) return;
    if (spec.horizontal) return setAt(clamp(Math.floor(((e.clientY - marks.top) / marks.height) * n), n));
    const along = (e.clientX - marks.left) / marks.width;
    setAt(clamp(spec.kind === "bar" ? Math.floor(along * n) : Math.round(along * (n - 1)), n));
  };
  return (
    <Figure
      name={spec.title ?? KIND[spec.kind]}
      about={about}
      copy={source}
      actions={(["data", "code"] as const).map((one) => (
        <Button key={one} size="sm" variant="quiet" aria-pressed={view === one} onClick={() => setView(view === one ? "chart" : one)}>
          {view === one ? "Show chart" : `Show ${one}`}
        </Button>
      ))}
    >
      {view === "code" && code}
      <div ref={box} className="rich-chart" data-kind={spec.kind} hidden={view === "code"}>
        {view === "data" ? (
          <Data spec={spec} />
        ) : (
          <>
            {!pie && spec.series.length > 1 && (
              <ul className="rich-legend">
                {spec.series.map((s, i) => (
                  // biome-ignore lint/suspicious/noArrayIndexKey: a series is its place in the block
                  <li key={i}>
                    <span className="rich-key" style={{ background: colour(i) }} />
                    {s.name}
                  </li>
                ))}
              </ul>
            )}
            {/* Pointing only repeats what "Show data" gives everyone. */}
            <div className="rich-plot" onPointerMove={pie ? undefined : point} onPointerLeave={() => setAt(null)}>
              {pie ? <Ring spec={spec} at={at} /> : <Plot spec={spec} width={width} at={at} />}
              {!pie && at !== null && (
                <div
                  className="rich-tip"
                  style={{ left: `${clampShare((at + 0.5) / n)}%` }}
                  data-side={spec.horizontal ? "end" : (at + 0.5) / n > 0.6 ? "left" : "right"}
                >
                  <span>{spec.labels[at]}</span>
                  {spec.series.map((s, i) => (
                    // biome-ignore lint/suspicious/noArrayIndexKey: as above
                    <span key={i}>
                      <span className="rich-key rich-key--line" style={{ background: colour(i) }} />
                      <b>{s.values[at] === null ? "–" : chartNumber(s.values[at], spec.unit)}</b> {spec.series.length > 1 && s.name}
                    </span>
                  ))}
                </div>
              )}
            </div>
            {pie && (
              <ul className="rich-legend rich-legend--pie">
                {spec.labels.map((label, i) => {
                  const v = spec.series[0].values[i] ?? 0;
                  return (
                    // biome-ignore lint/suspicious/noArrayIndexKey: a part is its place in the ring
                    <li key={i} onPointerEnter={() => setAt(i)} onPointerLeave={() => setAt(null)}>
                      <span className="rich-key" style={{ background: colour(i) }} />
                      <span>{label}</span>
                      <b>{chartNumber(v, spec.unit)}</b>
                      <span className="rich-share">{share(v, all)}</span>
                    </li>
                  );
                })}
              </ul>
            )}
          </>
        )}
      </div>
    </Figure>
  );
}
const clamp = (i: number, n: number) => Math.max(0, Math.min(n - 1, i));
const clampShare = (share: number) => Math.round(share * 1000) / 10;
