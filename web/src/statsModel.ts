// The Statistics page's arithmetic (Stage 6), as plain functions tested with
// plain Node. The engine returns usage per period, session and model
// (src/stats.ts); everything here adds up those same rows, so a day's bar, its
// agents, their models, the projects and the sessions always agree.
//
// Measures: Output (the default: it includes reasoning), New input (input plus
// cache writes: what the model read for the first time; every adapter keeps
// cached reads out of input), Cache reads, Cache writes. Totals of all four
// together aren't offered as a headline: cache reads are most of every Claude
// session and would hide everything else.
//
// Periods are local: days start at local midnight (a day can be 23 or 25
// hours long), and Today is cut into hours from midnight up to the next hour.
// A custom range of one day is cut into hours too; one longer than
// WEEKS_AFTER days, into weeks from its first day.
//
// Agents aren't listed here: the page takes them from the registry (api.ts
// AGENTS) and from what the ledger holds, so an agent added later shows up
// with a name, a colour and its own coverage without changes here.

export type Range = "today" | "7d" | "30d" | "90d" | "custom";
export type Measure = "output" | "input" | "cacheRead" | "cacheWrite";
export type Unit = "hour" | "day" | "week";

export const RANGES: Array<[Range, string]> = [
  ["today", "Today"],
  ["7d", "7 days"],
  ["30d", "30 days"],
  ["90d", "90 days"],
  ["custom", "Custom"],
];
export const MEASURES: Array<[Measure, string, string]> = [
  ["output", "Output", "What the models wrote, reasoning included"],
  ["input", "New input", "Input read for the first time: uncached input plus cache writes"],
  ["cacheRead", "Cache reads", "Context read again from the cache"],
  ["cacheWrite", "Cache writes", "Context stored in the cache"],
];

export interface StatsRow {
  b: number;
  session: string;
  agent: string;
  model: string;
  input: number;
  output: number;
  reasoning: number;
  cacheRead: number;
  cacheWrite: number;
}
export type SessionLabel = "review" | "archived" | "unavailable";
export interface StatsSession {
  key: string;
  agent: string;
  title: string | null;
  cwd: string | null;
  project: string | null;
  label: SessionLabel | null;
}
export interface Reported {
  reasoning: boolean;
  cacheRead: boolean;
  cacheWrite: boolean;
}
export interface Stats {
  edges: number[];
  rows: StatsRow[];
  sessions: Record<string, StatsSession>;
  firstAt: Record<string, number>;
  /** Missing from older engines: then every count counts as reported. */
  reported?: Record<string, Reported>;
}

export const LABELS: Record<SessionLabel, string> = {
  review: "Codex review",
  archived: "Archived in Codex",
  unavailable: "Transcript unavailable",
};

/** A row's amount of a measure. */
export function amountOf(r: Pick<StatsRow, "input" | "output" | "cacheRead" | "cacheWrite">, m: Measure): number {
  return m === "input" ? r.input + r.cacheWrite : r[m];
}

const HOUR = 3_600_000;
const midnight = (t: number) => {
  const d = new Date(t);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
};

/** Local midnight `days` days from the one starting `t`'s day (DST-safe: by calendar, not by 24 hours). */
export function dayStart(t: number, days = 0): number {
  const d = new Date(midnight(t));
  d.setDate(d.getDate() + days);
  return d.getTime();
}

export interface Periods {
  edges: number[];
  /** "hour" for Today or a single day, "week" for a long custom range, else "day". */
  unit: Unit;
}

/**
 * The periods of a range, ending now: Today in hours from local midnight up to
 * the end of the current hour; otherwise whole local days, today included.
 */
export function periodsFor(range: Exclude<Range, "custom">, now = Date.now()): Periods {
  if (range === "today") {
    // Real hours, so the hour the clocks go back over is counted twice, as it happened.
    const start = midnight(now);
    const edges = [start];
    while (edges[edges.length - 1] <= now) edges.push(edges[edges.length - 1] + HOUR);
    return { edges, unit: "hour" };
  }
  const days = range === "7d" ? 7 : range === "30d" ? 30 : 90;
  const edges: number[] = [];
  for (let i = days - 1; i >= -1; i--) edges.push(dayStart(now, -i));
  return { edges, unit: "day" };
}

/**
 * The period to compare with: the same length just before, cut at the same
 * time of day. For Today, midnight yesterday up to this time yesterday.
 */
export function previousOf(range: Exclude<Range, "custom">, now = Date.now()): [number, number] {
  if (range === "today") {
    const start = dayStart(now, -1);
    return [start, start + (now - midnight(now))];
  }
  const days = range === "7d" ? 7 : range === "30d" ? 30 : 90;
  const start = dayStart(now, -(2 * days - 1));
  return [start, start + (now - dayStart(now, -(days - 1)))];
}

/** Custom ranges: at most a year and a day; longer than WEEKS_AFTER days, in weeks. */
export const MAX_CUSTOM_DAYS = 366;
export const WEEKS_AFTER = 92;

/** Whole local days from one instant's day through the other's, 1 at least. */
export function daysBetween(first: number, last: number): number {
  const a = dayStart(Math.min(first, last));
  const b = dayStart(Math.max(first, last));
  let n = 1;
  while (dayStart(a, n) <= b) n++;
  return n;
}

/**
 * The periods of a custom range, `first`'s day through `last`'s: hours for a
 * single day (today: up to the end of this hour), days up to WEEKS_AFTER
 * days, else weeks from the first day (the last one may be shorter).
 */
export function periodsBetween(first: number, last: number, now = Date.now()): Periods {
  const start = dayStart(Math.min(first, last));
  const days = Math.min(daysBetween(first, last), MAX_CUSTOM_DAYS);
  const end = dayStart(start, days);
  if (days === 1) {
    if (start === midnight(now)) return periodsFor("today", now);
    const edges = [start];
    while (edges[edges.length - 1] < end) edges.push(Math.min(edges[edges.length - 1] + HOUR, end));
    return { edges, unit: "hour" };
  }
  const step = days > WEEKS_AFTER ? 7 : 1;
  const edges: number[] = [];
  for (let i = 0; i < days; i += step) edges.push(dayStart(start, i));
  edges.push(end);
  return { edges, unit: step === 7 ? "week" : "day" };
}

/**
 * The period to compare a custom range with: as many days just before it;
 * when the range runs into today, cut at the same point (so part of today
 * isn't set against a whole day).
 */
export function previousBetween(first: number, last: number, now = Date.now()): [number, number] {
  const start = dayStart(Math.min(first, last));
  const days = Math.min(daysBetween(first, last), MAX_CUSTOM_DAYS);
  const end = dayStart(start, days);
  const from = dayStart(start, -days);
  return [from, now < end ? from + (now - start) : start];
}

/** Only the rows of the agents `keep` says yes to: every figure, chart and list then counts only those. */
export function onlyAgents(stats: Stats, keep: (agent: string) => boolean): Stats {
  return { ...stats, rows: stats.rows.filter((r) => keep(r.agent)) };
}

/**
 * Whether an agent reports a measure. Output and new input come from every
 * agent; cache reads and writes only from agents that have ever reported one,
 * so an agent that never has shows "Not reported" rather than a zero.
 */
export function reports(stats: Pick<Stats, "reported">, agent: string, measure: Measure): boolean {
  if (measure === "output" || measure === "input") return true;
  return stats.reported?.[agent]?.[measure] ?? true;
}

export interface Coverage {
  /** "none": no agent had a record yet by the period's end (empty means not recorded, not no usage); "partial": some hadn't. */
  kind: "none" | "partial" | "full";
  missing: string[];
}

/** What the ledger can say about a period ending at `end`, for these agents. */
export function coverageOf(end: number, agents: string[], firstAt: Record<string, number>): Coverage {
  const missing = agents.filter((a) => !(firstAt[a] < end));
  return { kind: missing.length === agents.length ? "none" : missing.length ? "partial" : "full", missing };
}

export interface Breakdown {
  total: number;
  /** Per period, per agent. */
  periods: Array<{ b: number; total: number; byAgent: Record<string, number> }>;
  agents: Array<{ agent: string; value: number; models: Array<{ model: string; value: number }> }>;
  projects: Array<{ project: string | null; value: number; sessions: Array<{ key: string; value: number; session: StatsSession | undefined }> }>;
  /** Every measure for the same selection, and reasoning (part of output). */
  composition: { output: number; reasoning: number; input: number; cacheRead: number; cacheWrite: number };
}

const byValue = <T extends { value: number }>(a: T, b: T) => b.value - a.value;

/** Everything the page shows for one measure, over all periods or only period `only`. Rows worth 0 are left out of the rankings. */
export function breakdown(stats: Stats, measure: Measure, only: number | null = null): Breakdown {
  const periods = stats.edges.slice(0, -1).map((_, b) => ({ b, total: 0, byAgent: {} as Record<string, number> }));
  const agents = new Map<string, { value: number; models: Map<string, number> }>();
  const projects = new Map<string | null, { value: number; sessions: Map<string, number> }>();
  const composition = { output: 0, reasoning: 0, input: 0, cacheRead: 0, cacheWrite: 0 };
  let total = 0;
  for (const r of stats.rows) {
    const v = amountOf(r, measure);
    const p = periods[r.b];
    if (p) {
      p.total += v;
      p.byAgent[r.agent] = (p.byAgent[r.agent] ?? 0) + v;
    }
    if (only !== null && r.b !== only) continue;
    total += v;
    composition.output += r.output;
    composition.reasoning += r.reasoning;
    composition.input += r.input + r.cacheWrite;
    composition.cacheRead += r.cacheRead;
    composition.cacheWrite += r.cacheWrite;
    if (!v) continue;
    const a = agents.get(r.agent) ?? { value: 0, models: new Map() };
    a.value += v;
    a.models.set(r.model, (a.models.get(r.model) ?? 0) + v);
    agents.set(r.agent, a);
    const project = stats.sessions[r.session]?.project ?? null;
    const pr = projects.get(project) ?? { value: 0, sessions: new Map() };
    pr.value += v;
    pr.sessions.set(r.session, (pr.sessions.get(r.session) ?? 0) + v);
    projects.set(project, pr);
  }
  return {
    total,
    periods,
    agents: [...agents]
      .map(([agent, a]) => ({ agent, value: a.value, models: [...a.models].map(([model, value]) => ({ model, value })).sort(byValue) }))
      .sort(byValue),
    projects: [...projects]
      .map(([project, p]) => ({
        project,
        value: p.value,
        sessions: [...p.sessions].map(([key, value]) => ({ key, value, session: stats.sessions[key] })).sort(byValue),
      }))
      .sort(byValue),
    composition,
  };
}

/** A change in percent, or null when there's nothing honest to compare with (no earlier records, or nothing before). */
export function change(now: number, before: number, comparedFrom: number, firstRecorded: number | undefined): number | null {
  if (firstRecorded === undefined || comparedFrom < firstRecorded || before <= 0) return null;
  return Math.round(((now - before) / before) * 100);
}

/** A project's name: its folder's last part; "No folder" when unknown. */
export function projectLabel(project: string | null): string {
  if (!project) return "No folder";
  const parts = project.split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] ?? project;
}

/** Up to 4 round axis ticks from 0 that reach at least `max`. */
export function ticks(max: number): number[] {
  if (max <= 0) return [0];
  const raw = max / 3;
  const pow = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 2.5, 5, 10].map((m) => m * pow).find((s) => s >= raw) ?? 10 * pow;
  const out = [0];
  while (out[out.length - 1] < max) out.push(out.length * step);
  return out;
}

/**
 * Colours for agents the registry gives none (an agent added later), in this
 * fixed order by when each was first recorded, so a colour stays with its
 * agent whatever is filtered. With the registry's four (#d97757, #4d6bfe,
 * #10a37f, #b5479b) every pair passes the dataviz palette validator, light and
 * dark, colour-blind readers included. Past these, agents share OTHER_COLOR;
 * the legend, tooltip and table still name each one.
 */
export const SPARE_COLORS = ["#6549a3", "#80610d", "#1da8e5"];
export const OTHER_COLOR = "#8a8a83";

/**
 * The agents with records, in the order the page stacks and lists them: the
 * registry's order, then agents only the ledger knows, by when each was first
 * recorded.
 */
export function agentOrder(registry: Record<string, unknown>, firstAt: Record<string, number>): string[] {
  const known = Object.keys(registry).filter((a) => a in firstAt);
  const extra = Object.keys(firstAt)
    .filter((a) => !(a in registry))
    .sort((a, b) => firstAt[a] - firstAt[b] || a.localeCompare(b));
  return [...known, ...extra];
}

/** Each agent's chart colour: the registry's, else the next spare one in `agents`' order, else OTHER_COLOR. */
export function colorsFor(agents: string[], registry: Record<string, { chart?: string }>): Record<string, string> {
  const out: Record<string, string> = {};
  let spare = 0;
  for (const a of agents) out[a] = registry[a]?.chart ?? SPARE_COLORS[spare++] ?? OTHER_COLOR;
  return out;
}

/**
 * Tokens as the dashboard writes them everywhere: one decimal at most, none
 * when it's .0 ("500K", "1.2M", "15.3K"), whole numbers below a thousand, and
 * never "1000K" (that's "1M"). Exact figures go in tooltips and the table.
 */
export function compactTokens(n: number): string {
  const units: Array<[number, string]> = [
    [1e3, "K"],
    [1e6, "M"],
    [1e9, "B"],
    [1e12, "T"],
  ];
  if (Math.abs(n) < 1e3) return Math.round(n).toLocaleString("en-US");
  for (let i = 0; i < units.length; i++) {
    const [size, suffix] = units[i];
    const value = Math.round((n / size) * 10) / 10;
    if (Math.abs(value) < 1000 || i === units.length - 1) return `${Number.isInteger(value) ? value : value.toFixed(1)}${suffix}`;
  }
  return String(n);
}

/**
 * A share in percent, honest at both ends: "0%" only for nothing, "<0.1%" for
 * a sliver, one decimal below 10%, whole numbers above, and ">99.9%" rather
 * than "100%" when something else is left.
 */
export function formatShare(part: number, whole: number): string {
  if (!(whole > 0) || part <= 0) return "0%";
  if (part >= whole) return "100%";
  const p = (part / whole) * 100;
  if (p < 0.1) return "<0.1%";
  if (p < 10) return `${Math.round(p * 10) / 10}%`;
  const r = Math.round(p);
  return r >= 100 ? ">99.9%" : `${r}%`;
}
