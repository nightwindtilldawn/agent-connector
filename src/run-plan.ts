/** Read-only projection of the latest native run. The transcript remains the revision history. */
export type PlanStatus = "pending" | "in_progress" | "completed" | "blocked" | "waiting";
export interface PlanStep {
  id: string;
  text: string;
  description?: string;
  status: PlanStatus;
  source: string;
}
export interface PlanRevision {
  source: string;
  steps: PlanStep[];
}
export interface RunPlan {
  id: string;
  objective?: string;
  peerObjective?: boolean;
  revisions: PlanRevision[];
}
export type PlanInput = Pick<PlanStep, "text" | "status">;
export function planInputs(rows: unknown, field: string): PlanInput[] | undefined {
  if (!Array.isArray(rows)) return;
  const result: PlanInput[] = [];
  for (const row of rows) {
    const text = row?.[field];
    if (typeof text !== "string" || !text.trim() || !["pending", "in_progress", "completed", "blocked", "waiting"].includes(row.status)) return;
    result.push({ text, status: row.status });
  }
  return result;
}

export class PlanReader {
  run: RunPlan | null = null;
  active = false;
  private seen = new Set<string>();
  start(id: string, objective?: string) {
    if (this.run?.id === id) return;
    this.run = { id, objective, revisions: [] };
    this.active = true;
    this.seen.clear();
  }
  get steps(): PlanStep[] {
    return this.run?.revisions.at(-1)?.steps ?? [];
  }
  revise(source: string, steps: PlanStep[]) {
    if (!this.active || !this.run || this.seen.has(source)) return;
    this.seen.add(source);
    this.run.revisions.push({ source, steps });
  }
  snapshot(source: string, rows: PlanInput[]) {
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
    );
  }
}

/** One adapter per selected transcript read, so partial calls cannot cross sessions. */
export interface PlanAdapter {
  read(record: any, offset: number): void;
  plan: PlanReader;
}
