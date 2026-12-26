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

/** A number with the text it was written as. JSON.parse alone makes 9007199254740993 another number, and 1e-400 none. */
class Written {
  readonly source: string;
  readonly value: number;
  constructor(source: string, value: number) {
    this.source = source;
    this.value = value;
  }
  /** Whether the page's number is the one that was written. */
  get kept() {
    return decimal(this.source) === decimal(String(this.value));
  }
}
/** A decimal's digits and power of ten, the same for every way to write it: 1.50, 1.5 and 15e-1. */
function decimal(source: string): string | null {
  const [, whole, part = "", power = "0"] = /^-?(\d+)(?:\.(\d+))?(?:e([+-]?\d+))?$/i.exec(source) ?? [];
  if (whole === undefined) return null;
  const digits = whole + part;
  let [from, to] = [0, digits.length];
  while (from < to && digits[from] === "0") from++;
  while (to > from && digits[to - 1] === "0") to--;
  return from === to ? "0" : `${digits.slice(from, to)}e${Number(power) - part.length + digits.length - to}`;
}
const parse = (source: string): unknown =>
  JSON.parse(source, (_key, value, context?: { source?: string }) =>
    typeof value === "number" ? new Written(context?.source ?? String(value), value) : value,
  );
const said = (x: unknown) => (x instanceof Written ? x.source : x);

type Json = Record<string, unknown>;
const object = (x: unknown): Json => (x !== null && typeof x === "object" && !Array.isArray(x) && !(x instanceof Written) ? (x as Json) : {});
const text = (x: unknown): string | null => (typeof x === "string" && x.trim() ? x.trim().slice(0, CHART_LIMITS.name) : null);
const label = (x: unknown): string =>
  (Array.isArray(x) ? x.map(said).join(" ") : typeof said(x) === "string" ? String(said(x)) : "").slice(0, CHART_LIMITS.name);

const KINDS = new Map<unknown, ChartKind>(Object.entries({ bar: "bar", column: "bar", line: "line", area: "area", pie: "pie", doughnut: "pie", donut: "pie" }));
const kindOf = (x: unknown) => (typeof x === "string" ? KINDS.get(x.toLowerCase()) : undefined);

export function chartSpec(source: string): { spec: ChartSpec } | { why: string } {
  if (source.length > CHART_LIMITS.source) return { why: "It is too long." };
  let read: unknown;
  try {
    read = parse(source);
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
  // A series without a name for its scale is on the one Chart.js calls "x" or "y".
  const scalesUsed = { x: new Set<unknown>(), y: new Set<unknown>() };
  const stacks = new Set<unknown>();
  const series: ChartSeries[] = [];
  for (const [i, one] of sets.entries()) {
    const set = object(one);
    if (set.type !== undefined && kindOf(set.type) !== kind) return { why: "It mixes kinds of chart." };
    scalesUsed.x.add(said(set.xAxisID) ?? "x");
    scalesUsed.y.add(said(set.yAxisID) ?? "y");
    stacks.add(said(set.stack));
    const written = Array.isArray(set.data) ? set.data : Array.isArray(set.values) ? set.values : null;
    if (written?.length !== labels.length) return { why: "A series doesn't have one value for each label." };
    if (!written.every((v) => v === null || v instanceof Written)) return { why: "A value isn't a number." };
    // Said as another number, two that differ could read the same.
    if (written.some((v) => v?.kept === false)) return { why: "A value has more digits than can be kept exactly, or is too large or too small." };
    const values = written.map((v) => v?.value ?? null);
    if (values.some((v) => v && (Math.abs(v) > 1e100 || Math.abs(v) < 1e-100))) return { why: "A value is too large or too small to draw." };
    series.push({ name: text(set.label) ?? text(set.name) ?? `Series ${i + 1}`, values });
  }
  // Two scales on one picture suggest a relation the numbers don't have.
  if (scalesUsed.x.size > 1 || scalesUsed.y.size > 1) return { why: "It uses two scales." };
  if (!series.some((s) => s.values.some((v) => v !== null))) return { why: "It has no values." };
  if (kind === "pie") {
    if (series.length > 1) return { why: "A pie shows one series." };
    if (series[0].values.includes(null)) return { why: "A pie needs a value for each part." };
    if (series[0].values.some((v) => (v ?? 0) < 0)) return { why: "A pie can't show a value below zero." };
    if (!series[0].values.some((v) => (v ?? 0) > 0)) return { why: "Its values are all zero." };
  }
  const stacked = top.stacked === true || object(scales.y).stacked === true || object(scales.x).stacked === true;
  if (stacked && series.some((s) => s.values.some((v) => (v ?? 0) < 0))) return { why: "Values below zero can't be stacked." };
  if (stacked && stacks.size > 1) return { why: "It uses more than one stack." };
  return {
    spec: {
      // Stacked lines are read by the bands between them, so they are drawn as areas, from zero.
      kind: kind === "line" && stacked && series.length > 1 ? "area" : kind,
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
const digits = new Intl.NumberFormat("en-US", { maximumFractionDigits: 30 });
/** All of a number's digits. One that would need a row of zeros is written with its power of ten. */
const exact = (value: number) => (value !== 0 && (value < 1e-6 || value >= 1e15) ? String(value) : digits.format(value));
const withUnit = (value: number, said: string, unit: string) =>
  `${value < 0 ? "−" : ""}${BEFORE.has(unit.trim()) ? `${unit.trim()}${said}` : `${said}${unit}`}`;

/** A value with its unit, exactly as the block gives it: what is rounded away can be the difference it is there to show. */
export const chartNumber = (value: number, unit: string) => withUnit(value, exact(Math.abs(value)), unit);

const near = (value: number) => Number(value.toPrecision(12));
const SHORT = [
  [1e12, "T"],
  [1e9, "B"],
  [1e6, "M"],
  [1e3, "K"],
] as const;
/** The value axis's own numbers: 12K for 12,000, where that says each of them exactly. */
export function axisNumbers(scale: number[], unit: string): string[] {
  const most = Math.max(...scale.map(Math.abs));
  const short = most >= 10_000 && most < 1e15 ? SHORT.find(([by]) => most >= by) : undefined;
  const [by, mark] = short && scale.every((t) => Number.isInteger(near((t / short[0]) * 100))) ? short : [1, ""];
  return scale.map((t) => withUnit(t, exact(near(Math.abs(t) / by)) + (t ? mark : ""), unit));
}

/** A part of a whole. One that is there is never said to be nothing. */
export function share(part: number, whole: number): string {
  const percent = Math.round((part / whole) * 1000) / 10;
  if (part > 0 && percent === 0) return "<0.1%";
  if (part < whole && percent === 100) return ">99.9%";
  return `${percent}%`;
}

/** Round numbers for the value axis, from zero for bars and areas, that hold every value. */
export function ticks(min: number, max: number, zero: boolean, wanted = 5): number[] {
  let from = zero ? Math.min(0, min) : min;
  let to = zero ? Math.max(0, max) : max;
  // Values that are one, as far as a picture can tell, are drawn against zero.
  if (to - from <= Math.max(Math.abs(from), Math.abs(to)) * 1e-9) {
    from = Math.min(0, from);
    to = Math.max(0, to) || (from ? 0 : 1);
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
