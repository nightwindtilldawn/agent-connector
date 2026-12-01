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

export type Range = "today" | "7d" | "30d" | "90d";
export type Measure = "output" | "input" | "cacheRead" | "cacheWrite";

export const RANGES: Array<[Range, string]> = [
  ["today", "Today"],
  ["7d", "7 days"],
  ["30d", "30 days"],
  ["90d", "90 days"],
];
export const MEASURES: Array<[Measure, string, string]> = [
  ["output", "Output", "What the models wrote, reasoning included"],
  ["input", "New input", "Input read for the first time: uncached input plus cache writes"],
  ["cacheRead", "Cache reads", "Context read again from the cache"],
  ["cacheWrite", "Cache writes", "Context stored in the cache (Claude Code reports these)"],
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
export interface Stats {
  edges: number[];
  rows: StatsRow[];
  sessions: Record<string, StatsSession>;
  firstAt: Record<string, number>;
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
  /** "hour" for Today, else "day". */
  unit: "hour" | "day";
}

/**
 * The periods of a range, ending now: Today in hours from local midnight up to
 * the end of the current hour; otherwise whole local days, today included.
 */
export function periodsFor(range: Range, now = Date.now()): Periods {
  if (range === "today") {
    const start = midnight(now);
    const edges = [start];
    for (let h = 1; ; h++) {
      const d = new Date(start);
      d.setHours(h);
      edges.push(d.getTime());
      if (d.getTime() > now) break;
    }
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
export function previousOf(range: Range, now = Date.now()): [number, number] {
  if (range === "today") {
    const start = dayStart(now, -1);
    return [start, start + (now - midnight(now))];
  }
  const days = range === "7d" ? 7 : range === "30d" ? 30 : 90;
  const start = dayStart(now, -(2 * days - 1));
  return [start, start + (now - dayStart(now, -(days - 1)))];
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

/** Stacking order: the order that keeps neighbours apart for colour-blind readers (validated). */
export const STACK = ["claude", "deepseek", "codex", "grok"];
/** Chart colours: each agent's brand colour, except Grok's grey (reads as no colour), which charts draw in magenta. */
export const CHART_COLORS: Record<string, string> = { claude: "#d97757", deepseek: "#4d6bfe", codex: "#10a37f", grok: "#b5479b" };
