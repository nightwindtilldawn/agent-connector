import { useId, useLayoutEffect, useRef, useState } from "react";
import type { ModelUsage } from "../../src/api-types.ts";
import { type aggregate, amount, periodLabels, series } from "./agent-usage.ts";
import { Button, Disclosure } from "./ui/index.ts";

const metrics = [
  ["tokens", "Total tokens"],
  ["input", "Input incl. cache"],
  ["output", "Output"],
] as const;
export type Metric = (typeof metrics)[number][0];
type Counts = NonNullable<ReturnType<typeof aggregate>>;

function axis(max: number) {
  const rough = Math.max(1, max / 3);
  const magnitude = 10 ** Math.floor(Math.log10(rough));
  return Math.ceil(rough / magnitude) * magnitude;
}

export function UsageChart({
  rows,
  total,
  edges,
  hourly,
  exact,
  metric,
  pick,
}: {
  metric: Metric;
  pick: (value: Metric) => void;
  rows: ModelUsage[];
  total: Counts;
  edges: number[];
  hourly: boolean;
  exact: boolean;
}) {
  const points = series(rows, edges);
  const labels = periodLabels(edges, hourly);
  const start = new Date(edges[0]),
    end = new Date(edges.at(-1)! - 1);
  const range = hourly ? start.toLocaleDateString() : start.toLocaleDateString() + " – " + end.toLocaleDateString();
  const value = (n?: number | null) => (n == null ? "Unavailable" : amount(n, exact));
  const title = metrics.find((m) => m[0] === metric)![1];
  return (
    <section className="usage-chart" aria-label="Token trend">
      <div className="usage-metrics">
        {metrics.map(([key, name]) => (
          <Button key={key} variant="quiet" aria-pressed={key === metric} onClick={() => pick(key)}>
            <small>{name}</small>
            <strong>{value(total[key])}</strong>
          </Button>
        ))}
        <div>
          <small>Requests</small>
          <strong>{value(total.requests)}</strong>
        </div>
      </div>
      <Plot edges={edges} key={edges[0] + ":" + metric} labels={labels} values={points.map((p) => p?.[metric])} title={title} />
      <div className="usage-data">
        <small>
          {hourly ? "Hourly" : "Daily"} tokens · {range} · Local time
        </small>
        <Disclosure summary="View data" chevron="end">
          <table>
            <caption>{range} · Recorded counts</caption>
            <thead>
              <tr>
                <th scope="col">{hourly ? "Hour" : "Date"}</th>
                {metrics.map(([id, label]) => (
                  <th key={id} scope="col">
                    {label}
                  </th>
                ))}
                <th scope="col">Requests</th>
              </tr>
            </thead>
            <tbody>
              {points.map((p, i) => (
                <tr key={edges[i]}>
                  <th scope="row">{labels[i]}</th>
                  {p ? (
                    <>
                      <td>{p.tokens.toLocaleString()}</td>
                      <td>{p.input.toLocaleString()}</td>
                      <td>{p.output.toLocaleString()}</td>
                      <td>{amount(p.requests, true)}</td>
                    </>
                  ) : (
                    <td colSpan={4}>{edges[i] > Date.now() ? "Upcoming" : "No measurement"}</td>
                  )}
                </tr>
              ))}
            </tbody>
            <tfoot>
              <tr>
                <th scope="row">Total</th>
                {metrics.map(([id]) => (
                  <td key={id}>{amount(total[id], true)}</td>
                ))}
                <td>{amount(total.requests, true)}</td>
              </tr>
            </tfoot>
          </table>
        </Disclosure>
      </div>
    </section>
  );
}

function Plot({ edges, labels, values, title }: { edges: number[]; labels: string[]; values: (number | undefined)[]; title: string }) {
  const [active, set] = useState<number>();
  const id = useId();
  const box = useRef<HTMLDivElement>(null);
  const [width, resize] = useState(600);
  useLayoutEffect(() => {
    const observer = new ResizeObserver(([entry]) => resize(Math.max(140, entry.contentRect.width)));
    observer.observe(box.current!);
    return () => observer.disconnect();
  }, []);
  // Hover can show a reading while focus is on a different control.
  const showing = active !== undefined;
  useLayoutEffect(() => {
    if (!showing) return;
    const dismiss = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || !box.current?.getClientRects().length || document.querySelector("dialog[open]")) return;
      event.preventDefault();
      set(undefined);
    };
    document.addEventListener("keydown", dismiss, true);
    return () => document.removeEventListener("keydown", dismiss, true);
  }, [showing]);
  const step = axis(Math.max(0, ...values.map((n) => n ?? 0)));
  const left = width < 320 ? 45 : 56,
    right = width < 320 ? 26 : 38;
  const last = values.length - 1;
  const stride = Math.max(1, Math.ceil(last / Math.max(1, Math.floor((width - left - right) / 80))));
  const x = (i: number) => left + ((width - left - right) * i) / last;
  const y = (v: number) => 121 - (104 * v) / (3 * step);
  const reading = (i: number) => (values[i] == null ? (edges[i] > Date.now() ? "Upcoming" : "No measurement") : values[i].toLocaleString() + " tokens");
  const point = active != null && active <= last ? active : null;
  return (
    <div className="usage-plot" ref={box}>
      <div
        tabIndex={0}
        role="slider"
        aria-label={title + " by period, in tokens"}
        aria-valuemin={0}
        aria-valuemax={last}
        aria-valuenow={point ?? 0}
        aria-valuetext={labels[point ?? 0] + ", " + reading(point ?? 0)}
        onFocus={() => set(0)}
        onBlur={() => set(undefined)}
        onPointerLeave={() => set(undefined)}
        onKeyDown={(e) => {
          const index = point ?? 0;
          switch (e.key) {
            case "Home":
              set(0);
              break;
            case "End":
              set(last);
              break;
            case "ArrowUp":
            case "ArrowRight":
              set(Math.min(last, index + 1));
              break;
            case "ArrowDown":
            case "ArrowLeft":
              set(Math.max(0, index - 1));
              break;
            default:
              return;
          }
          e.preventDefault();
        }}
      >
        <svg width="100%" height="150" viewBox={"0 0 " + width + " 150"} aria-hidden="true">
          <defs>
            <linearGradient id={id} gradientUnits="userSpaceOnUse" x2="0" y1="15" y2="121">
              <stop stopColor="currentColor" stopOpacity=".24" />
              <stop offset="100%" stopColor="currentColor" stopOpacity=".02" />
            </linearGradient>
          </defs>
          {[0, 1, 2, 3].map((i) => (
            <g key={i}>
              <path stroke="var(--color-border-subtle)" strokeDasharray={i ? "3 4" : undefined} d={"M" + left + " " + y(i * step) + "H" + (width - right)} />
              <text textAnchor="end" x={left - 6} y={y(i * step) + 4}>
                {amount(step * i)}
              </text>
            </g>
          ))}
          {values.map((n, i) => {
            const prev = values[i - 1];
            if (n == null || prev == null) return null;
            const d = "M" + x(i - 1) + " " + y(prev) + "L" + x(i) + " " + y(n);
            return (
              <g key={labels[i]}>
                <path d={d + "V121H" + x(i - 1) + "Z"} fill={"url(#" + id + ")"} />
                <path d={d} strokeWidth="2.5" stroke="currentColor" />
              </g>
            );
          })}
          {values.map((n, i) => {
            const gap = (x(1) - x(0)) / 2;
            const label = labels[i];
            return (
              <g
                key={label}
                onPointerEnter={() => set(i)}
                onPointerDown={() => {
                  box.current?.querySelector<HTMLElement>("[role=slider]")?.focus({ preventScroll: true });
                  set(i);
                }}
              >
                {n != null && (
                  <circle
                    cx={x(i)}
                    cy={y(n)}
                    r={point === i ? 5 : Math.min(4, gap * 0.85)}
                    fill="currentColor"
                    stroke="var(--color-bg-inset)"
                    strokeWidth="1.4"
                  />
                )}
                {(i === last || (i % stride === 0 && last - i >= stride * 0.75)) && (
                  <text x={x(i)} y={143} textAnchor="middle">
                    {label.split(" GMT")[0]}
                  </text>
                )}
                <rect fill="transparent" x={i === 0 ? left - 10 : x(i) - gap} y="4" width={i === 0 || i === last ? gap + 10 : gap * 2} height="124" />
              </g>
            );
          })}
        </svg>
      </div>
      {point !== null && (
        <div className="usage-tip" aria-hidden="true" style={{ "--point": x(point) + "px", top: y(values[point] ?? 0) < 60 ? 72 : 8 } as React.CSSProperties}>
          {labels[point]}
          <strong>{reading(point)}</strong>
        </div>
      )}
    </div>
  );
}
