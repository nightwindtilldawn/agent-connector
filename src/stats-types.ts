// What the Statistics page gets from the engine (stats.ts). Types only, so the page can import them.

/** Usage in one period, for one session and model. */
export interface StatsRow {
  /** The period: edges[b] ≤ at < edges[b + 1]. */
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
  /** Its git repository's folder, else its own; null when it has none. */
  project: string | null;
  /** Why it can't be opened in the workbench; null when it can. */
  label: SessionLabel | null;
}

export interface Stats {
  edges: number[];
  rows: StatsRow[];
  sessions: Record<string, StatsSession>;
  /** Each agent's earliest recorded usage, over the whole ledger. */
  firstAt: Record<string, number>;
  /**
   * Which optional counts each agent has ever reported, over the whole ledger:
   * an agent that has never reported a cache read or write, or reasoning, most
   * likely doesn't report it at all, so the page says "not reported" rather
   * than showing a zero.
   */
  reported: Record<string, Reported>;
  /** Missing measurements stay distinct from a recorded zero. */
  availability?: Record<string, "unavailable" | "partial">;
}

export interface Reported {
  reasoning: boolean;
  cacheRead: boolean;
  cacheWrite: boolean;
}
