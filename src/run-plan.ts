/**
 * Read-only projection of a session's run plans (docs/run-plan.md). The transcript, and for plans an agent
 * publishes through Agent Connector the plan_reports table, remain the revision history. Nothing here is inferred
 * from conversation text: every step, status and heading is one the agent reported through a planning tool.
 */
export const PLAN_STATUSES = ["pending", "in_progress", "completed", "blocked", "waiting"] as const;
export type PlanStatus = (typeof PLAN_STATUSES)[number];
export interface PlanStep {
  id: string;
  text: string;
  description?: string;
  status: PlanStatus;
  source: string;
}
export interface PlanRevision {
  source: string;
  /** The tool that reported it, as the panel names it ("TodoWrite", "update_plan", "publish_plan"). */
  via: string;
  /** When it was reported (ms since the epoch), when the record says. */
  at?: number;
  steps: PlanStep[];
}
/** An objective the agent named for a stretch of its work (Codex's running summary), worded for while it runs and after. */
export interface PlanHeading {
  id: string;
  active: string;
  done: string;
  via: string;
  at?: number;
  source: string;
}
export interface RunPlan {
  id: string;
  /**
   * "run": one turn of the agent's work, as its harness marks it. "session": the agent's harness marks no runs that
   * Agent Connector reads, so published plans belong to the session as a whole.
   */
  scope: "run" | "session";
  objective?: string;
  peerObjective?: boolean;
  startedAt?: number;
  /** How the harness last reported the run: still going, finished, or interrupted (scope "run" only). */
  state?: "running" | "ended" | "interrupted";
  revisions: PlanRevision[];
  headings: PlanHeading[];
}
/** The latest run without its plan: what the panel says when that run reported none. */
export type RunSummary = Omit<RunPlan, "revisions" | "headings">;
export interface PlanView {
  /** The latest run's plan, when it reported one. */
  plan: RunPlan | null;
  /** Otherwise the most recent earlier run that reported one, exactly as last reported. Never the latest run. */
  previous: RunPlan | null;
  /** The latest run (scope "run" only), for its objective and state. */
  run: RunSummary | null;
}
/** A checklist an agent published with Agent Connector's publish_plan (src/plan-reports.ts). */
export interface PublishedPlan {
  id: string;
  at: number;
  steps: PlanInput[];
}
/** Sources of published revisions: they have no transcript event to show. */
export const PUBLISHED_SOURCE = "published:";
export const hasTranscriptSource = (source: string) => !source.startsWith(PUBLISHED_SOURCE);

export type PlanInput = Pick<PlanStep, "text" | "status">;
export function planInputs(rows: unknown, field: string): PlanInput[] | undefined {
  if (!Array.isArray(rows)) return;
  const result: PlanInput[] = [];
  for (const row of rows) {
    const text = row?.[field];
    if (typeof text !== "string" || !text.trim() || !(PLAN_STATUSES as readonly unknown[]).includes(row.status)) return;
    result.push({ text, status: row.status });
  }
  return result;
}

const hasContent = (run: RunPlan | null): run is RunPlan => !!run && (run.revisions.length > 0 || run.headings.length > 0);

interface Report {
  via: string;
  at?: number;
  /** Accept it whatever the run's state: a published plan is the session's own report, placed by its time. */
  anyState?: boolean;
}

export class PlanReader {
  run: RunPlan | null = null;
  /** The most recent run before `run` that reported a plan. */
  last: RunPlan | null = null;
  active = false;
  private seen = new Set<string>();
  private published: PublishedPlan[] = [];

  /** Starts a run. Its id comes from the harness; a run already started continues. */
  start(id: string, objective?: string, at?: number) {
    if (this.run?.id === id) return;
    if (hasContent(this.run)) this.last = this.run;
    this.run = { id, scope: "run", objective, startedAt: at, state: "running", revisions: [], headings: [] };
    this.active = true;
    this.seen.clear();
  }
  /** The harness marked the run over. Late reports for it are ignored. */
  end(state: "ended" | "interrupted") {
    if (!this.run || !this.active) return;
    this.active = false;
    this.run.state = state;
  }
  /** The harness continued the same run (a background task's result came back to the agent). */
  resume() {
    if (this.run?.scope !== "run") return;
    this.active = true;
    this.run.state = "running";
  }
  get steps(): PlanStep[] {
    return this.run?.revisions.at(-1)?.steps ?? [];
  }
  revise(source: string, steps: PlanStep[], report: Report) {
    if (!this.run || (!this.active && !report.anyState) || this.seen.has(source)) return;
    this.seen.add(source);
    this.run.revisions.push({ source, via: report.via, ...(report.at !== undefined && { at: report.at }), steps });
  }
  snapshot(source: string, rows: PlanInput[], report: Report) {
    if (
      this.run?.revisions.length &&
      rows.length === this.steps.length &&
      rows.every((row, i) => row.text === this.steps[i].text && row.status === this.steps[i].status)
    )
      return;
    const old = new Map<string, PlanStep[]>();
    for (const step of this.steps) {
      const group = old.get(step.text) ?? [];
      group.push(step);
      old.set(step.text, group);
    }
    this.revise(
      source,
      rows.map((row, i) => {
        const prior = old.get(row.text)?.shift();
        return { ...row, id: prior?.id ?? source + ":" + i, source: prior?.status === row.status ? prior.source : source };
      }),
      report,
    );
  }
  /** An objective heading for the current run. Repeating the latest heading changes nothing. */
  heading(source: string, words: { active: string; done: string }, report: Report) {
    if (!this.run || !this.active || this.seen.has(source)) return;
    this.seen.add(source);
    const last = this.run.headings.at(-1);
    if (last?.active === words.active && last.done === words.done) return;
    this.run.headings.push({ id: source, source, ...words, via: report.via, ...(report.at !== undefined && { at: report.at }) });
  }

  /** Plans the session published through Agent Connector, each placed in the run that was going when it arrived. */
  publish(plans: PublishedPlan[]) {
    this.published = [...plans].sort((a, b) => a.at - b.at);
  }
  /**
   * Applies the published plans reported before a transcript record's time. Adapters call it before they read each
   * record, so a plan published before a run began stays with the run before it.
   */
  advance(at: number | undefined) {
    while (at !== undefined && this.published.length && this.published[0].at < at) this.apply(this.published.shift()!);
  }
  private apply(plan: PublishedPlan) {
    // A harness whose runs aren't read here: the session's published plans are one list.
    this.run ??= { id: "session", scope: "session", revisions: [], headings: [] };
    this.snapshot(PUBLISHED_SOURCE + plan.id, plan.steps, { via: "publish_plan", at: plan.at, anyState: true });
  }

  /** The panel's view once the whole transcript is read. */
  view(): PlanView {
    while (this.published.length) this.apply(this.published.shift()!);
    const current = hasContent(this.run) ? this.run : null;
    const run = this.run?.scope === "run" ? (({ revisions, headings, ...rest }) => rest)(this.run) : null;
    return { plan: current, previous: current ? null : this.last, run };
  }
}

/** One adapter per selected transcript read, so partial calls cannot cross sessions. */
export interface PlanAdapter {
  read(record: any, offset: number): void;
  plan: PlanReader;
}
