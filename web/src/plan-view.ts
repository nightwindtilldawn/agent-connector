// What the Plan panel says about a run plan (web/src/RunPlan.tsx renders it): kept apart from the component so the
// wording rules are testable. Nothing here adds progress: every step, status and heading is the agent's own report.
import type { PlanRevision, PlanView, RunPlan } from "../../src/run-plan.ts";

/**
 * A plan as any engine version sends it. An engine from before running summaries sends no headings, no scope or
 * run state, and no reporting tool: those stay unknown rather than guessed.
 */
export function planFromEngine(plan: unknown): RunPlan | null {
  if (!plan || typeof plan !== "object") return null;
  const p = plan as Partial<RunPlan>;
  const revisions: PlanRevision[] = Array.isArray(p.revisions)
    ? p.revisions.map((r) => ({ ...r, via: typeof r?.via === "string" ? r.via : "", steps: Array.isArray(r?.steps) ? r.steps : [] }))
    : [];
  return { ...p, id: String(p.id ?? ""), scope: p.scope === "session" ? "session" : "run", revisions, headings: Array.isArray(p.headings) ? p.headings : [] };
}

/** The conversation route's plan fields, from any engine version. A pre-Plan engine returns a bare array. */
export function planViewFromEngine(result: Partial<PlanView> | unknown[]): PlanView {
  if (Array.isArray(result)) return { plan: null, previous: null, run: null };
  return { plan: planFromEngine(result.plan), previous: planFromEngine(result.previous), run: result.run ?? null };
}

/** How the panel names the tool that reported a plan, if the engine said. */
export const reportedBy = (via: string) => "Reported by the agent" + (via ? ` with ${via === "publish_plan" ? "Agent Connector's publish_plan" : via}` : "");

/** When the plan was last reported, if its records say. */
export function updatedAt(plan: RunPlan): number | undefined {
  const times = [...plan.revisions.map((r) => r.at), ...plan.headings.map((h) => h.at)].filter((t): t is number => t !== undefined);
  return times.length ? Math.max(...times) : undefined;
}

/** The harness marked the run as over. An unknown state (an older engine) is not taken as either. */
export const runOver = (plan: RunPlan) => plan.scope === "run" && (plan.state === "ended" || plan.state === "interrupted");

/**
 * One running-summary heading as the panel shows it. Only the latest objective of the latest run, while that run
 * goes on, reads as current. A carried-over plan from an earlier run is never current, even when its harness
 * wrote no end marker before the next run began. An objective the agent moved on from is worded as done.
 */
export function headingLine(plan: RunPlan, index: number, carried: boolean): { text: string; current: boolean; note?: string } {
  const heading = plan.headings[index];
  const last = index === plan.headings.length - 1;
  if (last && !carried && plan.state === "running") return { text: heading.active, current: true, note: "Current objective" };
  if (last && plan.state === "interrupted") return { text: heading.active, current: false, note: "Interrupted" };
  return { text: heading.done, current: false };
}
