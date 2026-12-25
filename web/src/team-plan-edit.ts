// The owner's edit of a plan that waits (docs/team.md, "The Team page"): the draft the form holds, and the proposal
// it becomes. The engine checks what it is sent and refuses it in its own words; what is checked here is only what
// the form itself must not lose or send by accident. Pure functions, tested in test/team-plan-edit.test.ts.
import { PLAN_SCHEMA, type PlanProposal, TEAM_LIMITS } from "../../src/api-types.ts";
import { LOST } from "./team-pick.ts";

/** One task in the form. `id` is the form's own, so renaming a key keeps what comes after it. */
export interface TaskDraft {
  id: string;
  key: string;
  title: string;
  objective: string;
  /** One criterion a line. */
  criteria: string;
  /** The form ids of the tasks that must be done first. */
  after: string[];
  /** A session's key, "" for nobody, or LOST for a choice that is gone and has to be made again. */
  agent: string;
  reviewer: string;
  ownerOnly: boolean;
}

export interface PlanDraft {
  /** An existing workstream's id, "" for a new one, or LOST. */
  workstream: string;
  name: string;
  purpose: string;
  tasks: TaskDraft[];
  /** The number the next added task's form id takes. */
  next: number;
}

/** What can be chosen in the form now. `sessions` is null where they couldn't be read: none of them is gone then. */
export interface Offered {
  sessions: readonly string[] | null;
  workstreams: readonly string[];
}

/** The draft with each choice that can't be made any more marked LOST, so it is neither shown as made nor saved. The same draft when there is none. */
export function withoutGone(draft: PlanDraft, offered: Offered): PlanDraft {
  const now = (value: string, options: readonly string[] | null) => (value === "" || value === LOST || !options || options.includes(value) ? value : LOST);
  const next = {
    ...draft,
    workstream: now(draft.workstream, offered.workstreams),
    tasks: draft.tasks.map((t) => ({ ...t, agent: now(t.agent, offered.sessions), reviewer: now(t.reviewer, offered.sessions) })),
  };
  return next.workstream === draft.workstream && next.tasks.every((t, i) => t.agent === draft.tasks[i].agent && t.reviewer === draft.tasks[i].reviewer)
    ? draft
    : next;
}

export function draftOf(proposal: PlanProposal): PlanDraft {
  const idOf = new Map(proposal.tasks.map((t, i) => [t.key, `t${i}`]));
  const existing = "existing" in proposal.workstream;
  return {
    workstream: "existing" in proposal.workstream ? proposal.workstream.existing : "",
    name: existing ? "" : (proposal.workstream as { create: { name: string } }).create.name,
    purpose: existing ? "" : (proposal.workstream as { create: { purpose: string } }).create.purpose,
    tasks: proposal.tasks.map((t, i) => ({
      id: `t${i}`,
      key: t.key,
      title: t.title,
      objective: t.objective,
      criteria: t.acceptance.join("\n"),
      after: t.dependencies.map((d) => idOf.get(d)).filter((d): d is string => !!d),
      agent: t.agent ?? "",
      reviewer: t.reviewer ?? "",
      ownerOnly: t.ownerOnly === true,
    })),
    next: proposal.tasks.length,
  };
}

const lines = (text: string) =>
  text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);

export function proposalOf(draft: PlanDraft): PlanProposal {
  const keyOf = new Map(draft.tasks.map((t) => [t.id, t.key.trim()]));
  return {
    schema: PLAN_SCHEMA,
    workstream: draft.workstream ? { existing: draft.workstream } : { create: { name: draft.name.trim(), purpose: draft.purpose.trim() } },
    tasks: draft.tasks.map((t) => ({
      key: t.key.trim(),
      title: t.title.trim(),
      objective: t.objective.trim(),
      acceptance: lines(t.criteria),
      dependencies: t.after.map((id) => keyOf.get(id)).filter((k): k is string => !!k),
      agent: t.agent || null,
      reviewer: t.reviewer || null,
      ...(t.ownerOnly && { ownerOnly: true as const }),
    })),
  };
}

/** What the form still needs before it can be saved, one line each. Anything else the engine refuses, it explains. */
export function draftGaps(draft: PlanDraft): string[] {
  const out: string[] = [];
  if (draft.workstream === LOST) out.push("Choose the workstream again.");
  if (!draft.workstream && !draft.name.trim()) out.push("Name the new workstream.");
  if (!draft.tasks.length) out.push("A plan needs at least one task.");
  const seen = new Set<string>();
  draft.tasks.forEach((t, i) => {
    const name = t.title.trim() ? `“${t.title.trim()}”` : `Task ${i + 1}`;
    if (!t.title.trim()) out.push(`${name} needs a title.`);
    if (!t.objective.trim()) out.push(`${name} needs an objective.`);
    if (!lines(t.criteria).length) out.push(`${name} needs at least one criterion.`);
    if (t.agent === LOST) out.push(`${name} needs its worker chosen again.`);
    if (t.reviewer === LOST) out.push(`${name} needs its reviewer chosen again.`);
    const key = t.key.trim();
    if (!key) out.push(`${name} needs a short name.`);
    else if (seen.has(key)) out.push(`Two tasks have the short name ${key}.`);
    seen.add(key);
  });
  return out;
}

/** Whether saving would change anything: the same plan again is no new revision. */
export const draftChanged = (draft: PlanDraft, from: PlanProposal): boolean => JSON.stringify(proposalOf(draft)) !== JSON.stringify(proposalOf(draftOf(from)));

export const canAddTask = (draft: PlanDraft): boolean => draft.tasks.length < TEAM_LIMITS.planTasks;

export const changeTask = (draft: PlanDraft, id: string, change: Partial<Omit<TaskDraft, "id">>): PlanDraft => ({
  ...draft,
  tasks: draft.tasks.map((t) => (t.id === id ? { ...t, ...change } : t)),
});

export function addTask(draft: PlanDraft): PlanDraft {
  const keys = new Set(draft.tasks.map((t) => t.key));
  let n = draft.tasks.length + 1;
  while (keys.has(`task-${n}`)) n++;
  const task: TaskDraft = {
    id: `t${draft.next}`,
    key: `task-${n}`,
    title: "",
    objective: "",
    criteria: "",
    after: [],
    agent: "",
    reviewer: "",
    ownerOnly: false,
  };
  return { ...draft, next: draft.next + 1, tasks: [...draft.tasks, task] };
}

/** Takes a task out, and out of what the others come after. */
export const removeTask = (draft: PlanDraft, id: string): PlanDraft => ({
  ...draft,
  tasks: draft.tasks.filter((t) => t.id !== id).map((t) => ({ ...t, after: t.after.filter((d) => d !== id) })),
});
