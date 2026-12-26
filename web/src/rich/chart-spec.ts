// A chart an agent writes as a fenced block named `chart`: JSON in the shape Chart.js uses, which agents already know, or
// the same without its nesting (docs/ui-components.md, "An agent's words"). Only data is read. What it can't show
// honestly it refuses with the reason, and the page then shows the block as code.

export type ChartKind = "bar" | "line" | "area" | "pie";
export interface ChartSeries {
  name: string;
  /** One for each label; null where there is no value. */
  values: Array<number | null>;
}
export interface ChartSpec {
  kind: ChartKind;
  title: string | null;
  /** Written after each value, as "%" or " ms"; or before it, as "$". */
  unit: string;
  labels: string[];
  series: ChartSeries[];
  stacked: boolean;
  /** Bars that run sideways, for long names. */
  horizontal: boolean;
}

export const CHART_LIMITS = { source: 50_000, series: 8, points: 400, bars: 60, slices: 8, name: 120 } as const;

type Json = Record<string, unknown>;
const object = (x: unknown): Json => (x !== null && typeof x === "object" && !Array.isArray(x) ? (x as Json) : {});
const text = (x: unknown): string | null => (typeof x === "string" && x.trim() ? x.trim().slice(0, CHART_LIMITS.name) : null);
const label = (x: unknown): string =>
  (Array.isArray(x) ? x.join(" ") : typeof x === "string" || typeof x === "number" ? String(x) : "").slice(0, CHART_LIMITS.name);

const KINDS = new Map<unknown, ChartKind>(Object.entries({ bar: "bar", column: "bar", line: "line", area: "area", pie: "pie", doughnut: "pie", donut: "pie" }));
const kindOf = (x: unknown) => (typeof x === "string" ? KINDS.get(x.toLowerCase()) : undefined);

export function chartSpec(source: string): { spec: ChartSpec } | { why: string } {
  if (source.length > CHART_LIMITS.source) return { why: "It is too long." };
  let read: unknown;
  try {
    read = JSON.parse(source);
  } catch {
    return { why: "It isn't valid JSON." };
  }
  const top = object(read);
  const data = object(top.data);
  const options = object(top.options);
  const scales = object(options.scales);
  const kind = kindOf(top.type);
  if (!kind) return { why: "Its type isn't bar, line, area or pie." };
  const labels = (Array.isArray(data.labels) ? data.labels : Array.isArray(top.labels) ? top.labels : []).map(label);
  const sets = [data.datasets, top.datasets, top.series].find(Array.isArray) as unknown[] | undefined;
  if (!labels.length || !sets?.length) return { why: "It has no labels or no data." };
  if (sets.length > CHART_LIMITS.series) return { why: `It has more than ${CHART_LIMITS.series} series.` };
  const most = kind === "bar" ? CHART_LIMITS.bars : kind === "pie" ? CHART_LIMITS.slices : CHART_LIMITS.points;
  if (labels.length > most) return { why: `It has more than ${most} labels.` };
  const axes = new Set<string>();
  const series: ChartSeries[] = [];
  for (const [i, one] of sets.entries()) {
    const set = object(one);
    if (set.type !== undefined && kindOf(set.type) !== kind) return { why: "It mixes kinds of chart." };
    axes.add(String(set.yAxisID ?? ""));
    const values = Array.isArray(set.data) ? set.data : Array.isArray(set.values) ? set.values : null;
    if (values?.length !== labels.length) return { why: "A series doesn't have one value for each label." };
    if (!values.every((v) => v === null || (typeof v === "number" && Number.isFinite(v)))) return { why: "A value isn't a number." };
    series.push({ name: text(set.label) ?? text(set.name) ?? `Series ${i + 1}`, values: values as Array<number | null> });
  }
  // Two scales on one picture suggest a relation the numbers don't have.
  if (axes.size > 1) return { why: "It uses two scales." };
  if (!series.some((s) => s.values.some((v) => v !== null))) return { why: "It has no values." };
  if (kind === "pie") {
    if (series.length > 1) return { why: "A pie shows one series." };
    if (series[0].values.some((v) => (v ?? 0) < 0)) return { why: "A pie can't show a value below zero." };
    if (!series[0].values.some((v) => (v ?? 0) > 0)) return { why: "Its values are all zero." };
  }
  const stacked = top.stacked === true || object(scales.y).stacked === true || object(scales.x).stacked === true;
  if (stacked && series.some((s) => s.values.some((v) => (v ?? 0) < 0))) return { why: "Values below zero can't be stacked." };
  return {
    spec: {
      kind,
      title: text(top.title) ?? text(object(object(options.plugins).title).text),
      unit: typeof top.unit === "string" ? top.unit.slice(0, 12) : "",
      labels,
      series,
      stacked: stacked && kind !== "pie" && series.length > 1,
      horizontal: kind === "bar" && (top.horizontal === true || options.indexAxis === "y"),
    },
  };
}

const BEFORE = new Set(["$", "€", "£", "¥"]);
/** A value as the page writes it, with its unit. `short` is for an axis: 12K for 12,000. */
export function chartNumber(value: number, unit: string, short = false): string {
  const digits = new Intl.NumberFormat(
    "en-US",
    short && Math.abs(value) >= 10_000 ? { notation: "compact", maximumFractionDigits: 1 } : { maximumFractionDigits: 2 },
  );
  const said = digits.format(Math.abs(value));
  const sign = value < 0 ? "−" : "";
  return BEFORE.has(unit.trim()) ? `${sign}${unit.trim()}${said}` : `${sign}${said}${unit}`;
}

/** Round numbers for the value axis, from zero for bars and areas, that hold every value. */
export function ticks(min: number, max: number, zero: boolean, wanted = 5): number[] {
  let from = zero ? Math.min(0, min) : min;
  let to = zero ? Math.max(0, max) : max;
  if (from === to) {
    from = Math.min(0, from);
    to = to === from ? from + 1 : to;
  }
  const rough = (to - from) / (wanted - 1);
  const power = 10 ** Math.floor(Math.log10(rough));
  const step = ([1, 2, 2.5, 5, 10].find((m) => m * power >= rough * 0.999) ?? 10) * power;
  const first = Math.floor(from / step + 1e-9);
  const last = Math.ceil(to / step - 1e-9);
  return Array.from({ length: last - first + 1 }, (_, i) => Number(((first + i) * step).toPrecision(12)));
}

/** The lowest and highest value drawn: of each value, or of each stack. */
export function extent(spec: ChartSpec): [number, number] {
  const values = spec.stacked
    ? spec.labels.map((_, i) => spec.series.reduce((sum, s) => sum + (s.values[i] ?? 0), 0))
    : spec.series.flatMap((s) => s.values.filter((v) => v !== null));
  return [Math.min(...values), Math.max(...values)];
}
