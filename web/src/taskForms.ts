// The owner's task forms in the Workbench (docs/workbench-workstreams-and-board-transition.md, "Task forms and owner
// attention"): New, Edit, Cancel and Reopen. Each sends a whole record through the owner's existing route, and the
// engine decides. An update starts from the owner's own record as it was when the form was opened, at that revision:
// never from what the Workbench shows beside it, such as the blocker an agent reported.
//
// Nothing is sent twice by itself. After a refusal the draft stays, and nothing can be saved until the board was read
// again. A record that changed meanwhile has to be reconciled first. A lost answer says nothing about what was saved:
// the next read of the board does. Plain data and an injected API, no React, tested from Node.
import {
  type Board,
  type BoardTask,
  TASK_SCHEMA,
  TASK_STATUSES,
  type TaskEvidence,
  type TaskInput,
  type TaskPlacementSubject,
  type TaskStatus,
} from "../../src/api-types.ts";
import { refused } from "./organization.ts";

/** The engine's own limits (src/working-state.ts), which the page can't import. A test holds them to be the same. */
export const TASK_FILE = "tasks/1";
export const FORM_LIMITS = { id: 64, title: 120, objective: 2000, assignee: 120, blocker: 500, evidenceLabel: 120, evidenceRef: 500, project: 500 };

export type TaskFormKind = "new" | "edit" | "cancel" | "reopen";
/** What an owner edits. A blocker belongs to the status: one is meaningless without the other. */
export const TASK_FIELDS = {
  title: "Title",
  objective: "Objective",
  acceptance: "Acceptance criteria",
  status: "Status",
  assignee: "Assigned to",
  dependencies: "Dependencies",
  evidence: "Completion evidence",
  project: "Project",
} as const;
export type TaskField = keyof typeof TASK_FIELDS;
const FIELDS = Object.keys(TASK_FIELDS) as TaskField[];
export const STATUS_NAMES: Record<TaskStatus, string> = { open: "Open", in_progress: "In progress", blocked: "Blocked", done: "Done", cancelled: "Cancelled" };

/** The owner's record of a task, without anything the board adds to it. */
export interface OwnerRecord {
  input: TaskInput;
  revision: number;
  createdAt: number;
}
/** A record as it is typed. Criteria are one per line, and "" is none. */
export interface TaskDraft {
  id: string;
  title: string;
  objective: string;
  acceptance: string;
  status: TaskStatus;
  blocker: string;
  assignee: string;
  dependencies: string[];
  evidence: TaskEvidence[];
  project: string;
}

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const counted = (n: number, what: string) => `${n} ${what}${n === 1 ? "" : "s"}`;
export const isClosed = (status: TaskStatus) => status === "done" || status === "cancelled";
/** Whether a form applies to a task at this status. Only an unfinished task is cancelled, and only a closed one reopened. */
export const applies = (kind: TaskFormKind, status: TaskStatus) => (kind === "cancel" ? !isClosed(status) : kind === "reopen" ? isClosed(status) : true);

/**
 * The owner's record in a board's task, or null when any part an update would write can't be read. An update replaces
 * the whole record, so a part that is unknown here would be lost.
 */
export function ownerRecord(task: BoardTask | undefined): OwnerRecord | null {
  if (!task) return null;
  const t = task as unknown as Record<string, unknown>;
  const text = (...values: unknown[]) => values.every((v) => typeof v === "string");
  const optional = (...values: unknown[]) => values.every((v) => v === null || typeof v === "string");
  const readable =
    t.schema === TASK_SCHEMA &&
    Number.isSafeInteger(t.revision) &&
    Number.isSafeInteger(t.createdAt) &&
    text(t.id, t.title, t.objective) &&
    optional(t.assignee, t.blocker, t.project) &&
    (TASK_STATUSES as readonly unknown[]).includes(t.status) &&
    [t.acceptance, t.dependencies].every((v) => Array.isArray(v) && text(...v)) &&
    Array.isArray(t.evidence) &&
    t.evidence.every((e) => !!e && typeof e === "object" && text(e.label, e.ref) && Object.keys(e).length === 2);
  if (!readable) return null;
  const { id, title, objective, acceptance, assignee, dependencies, status, blocker, project } = task;
  const evidence = task.evidence.map(({ label, ref }) => ({ label, ref }));
  const input: TaskInput = { id, title, objective, acceptance, assignee, dependencies, status, blocker, evidence, project };
  return { input, revision: task.revision, createdAt: task.createdAt };
}

export const emptyDraft = (project: string): TaskDraft => ({
  id: "",
  title: "",
  objective: "",
  acceptance: "",
  status: "open",
  blocker: "",
  assignee: "",
  dependencies: [],
  evidence: [],
  project,
});
export const draftOf = (t: TaskInput): TaskDraft => ({
  id: t.id,
  title: t.title,
  objective: t.objective,
  acceptance: t.acceptance.join("\n"),
  status: t.status,
  blocker: t.blocker ?? "",
  assignee: t.assignee ?? "",
  dependencies: t.dependencies,
  evidence: t.evidence,
  project: t.project ?? "",
});
/** The record a draft stands for. A part that wasn't touched is `base`'s own, exactly. */
export function inputFrom(draft: TaskDraft, base?: TaskInput): TaskInput {
  const written: TaskInput = {
    id: base?.id ?? draft.id.trim(),
    title: draft.title.trim(),
    objective: draft.objective.trim(),
    acceptance: draft.acceptance
      .split(/\r\n|\r|\n/)
      .map((line) => line.trim())
      .filter(Boolean),
    assignee: draft.assignee.trim() || null,
    dependencies: draft.dependencies,
    status: draft.status,
    blocker: draft.status === "blocked" ? draft.blocker.trim() || null : null,
    evidence: draft.evidence.map((e) => ({ label: e.label.trim(), ref: e.ref.trim() })).filter((e) => e.label || e.ref),
    project: draft.project.trim() || null,
  };
  if (!base) return written;
  const from = draftOf(base);
  for (const field of FIELDS) if (same(part(field, draft), part(field, from))) Object.assign(written, part(field, base));
  return written;
}
/** One field of a record or a draft. A status comes with its blocker. */
function part<T extends TaskInput | TaskDraft>(field: TaskField, from: T): Partial<T> {
  return (field === "status" ? { status: from.status, blocker: from.blocker } : { [field]: from[field] }) as unknown as Partial<T>;
}
export const changedFields = (a: TaskInput, b: TaskInput) => FIELDS.filter((field) => !same(part(field, a), part(field, b)));
/** A field's value in words, to compare two of them. */
export function fieldText(field: TaskField, t: TaskInput): string {
  if (field === "status") return STATUS_NAMES[t.status] + (t.blocker ? ": " + t.blocker : "");
  if (field === "acceptance") return t.acceptance.join("\n");
  if (field === "evidence") return t.evidence.map((e) => `${e.label}: ${e.ref}`).join("\n") || "None";
  if (field === "dependencies") return t.dependencies.join(", ") || "None";
  return t[field] ?? "None";
}

/**
 * A draft carried over from the record it was made on to the record as it is now. What only the other side changed is
 * taken (`taken`). What both changed differently stays as the owner typed it and is named in `conflicts`: the owner
 * decides each. A task that was closed meanwhile keeps that status: leaving it is a form of its own.
 */
export function rebase(base: TaskInput, draft: TaskDraft, now: TaskInput): { draft: TaskDraft; conflicts: TaskField[]; taken: TaskField[] } {
  const mine = inputFrom(draft, base);
  const yours = changedFields(base, mine).filter((field) => field !== "status" || !isClosed(now.status));
  const theirs = changedFields(base, now);
  const result = draftOf(now);
  for (const field of yours) Object.assign(result, part(field, draft));
  const differs = changedFields(mine, now);
  return { draft: result, conflicts: yours.filter((f) => theirs.includes(f) && differs.includes(f)), taken: theirs.filter((f) => !yours.includes(f)) };
}

/** What is missing in a record, in words, before the engine is asked. The engine checks everything again. */
export function problem(t: TaskInput): string | null {
  if (!t.id) return "Give the task an ID.";
  if (!t.title) return "Give the task a title.";
  if (!t.objective) return "Say what the task is for.";
  if (!t.acceptance.length) return "Add at least one acceptance criterion.";
  if (t.status === "blocked" && !t.blocker) return "Say what blocks the task.";
  if (t.evidence.some((e) => !e.label || !e.ref)) return "Give each evidence entry both a label and a reference.";
  if (t.status === "done" && !t.evidence.length) return "Add completion evidence, or choose another status.";
  return null;
}

/** What saving `next` does to everything beside the record (docs/working-state-claiming.md), as the board shows it now. */
export function effects(task: BoardTask, next: TaskInput, statusOf: (id: string) => TaskStatus | undefined): string[] {
  const said: string[] = [];
  const { claim, proposal, offers, requests, dependents } = task;
  const unmet = next.dependencies.filter((d) => statusOf(d) !== "done");
  const added = unmet.filter((d) => !task.dependencies.includes(d));
  const moved = next.project !== task.project;
  if (offers.length) said.push(`${counted(offers.length, "open offer")} will end. An offer is for one revision of a task, and isn't made again by itself.`);
  if (claim) {
    const proposed = proposal ? " Its waiting proposal closes without your confirmation." : "";
    if (next.status === "done") said.push(`The active claim ends as completed.${proposed}`);
    else if (next.status === "cancelled") said.push(`The active claim ends.${proposed} The agent's session isn't stopped.`);
    else if (moved) said.push(`The active claim ends, because the task leaves its project.${proposed}`);
    else if (added.length) said.push(`The active claim ends, because the task now waits for ${added.join(", ")}.${proposed}`);
    else said.push(`The active claim continues.${proposal ? " Its waiting proposal becomes stale, and has to be made again." : ""}`);
  }
  const bound = requests.filter((r) => r.offer).length;
  if (bound) said.push(`${counted(bound, "claim request")} made on an offer will end with it.`);
  const loose = requests.length - bound;
  if (loose)
    said.push(
      next.status !== task.status || moved || !same(next.dependencies, task.dependencies)
        ? `${counted(loose, "claim request")} made before this change can't be approved any more.`
        : `${counted(loose, "claim request")} still waiting for you.`,
    );
  if (task.context?.confirmed && next.status !== "done")
    said.push("The confirmed completion no longer stands. What it reported isn't shown as confirmed any more, and the task's evidence stays.");
  if (dependents.length) {
    const who = `${counted(dependents.length, "task")} (${dependents.join(", ")})`;
    if (task.status === "done" && next.status !== "done") said.push(`${who} will wait for this one again.`);
    else if (task.status !== "done" && next.status === "done") said.push(`${who} will no longer wait for this one.`);
    else if (task.status !== "cancelled" && next.status === "cancelled") said.push(`${who} will keep waiting: a cancelled dependency is never met.`);
  }
  // While a claim goes on, an open task shows what its holder reports instead.
  const free = !claim || moved || added.length > 0;
  if (free && next.status === "open" && (task.status !== "open" || !same(next.dependencies, task.dependencies))) said.push(openAs(unmet));
  return said;
}
/** Ready and Waiting are no statuses: they follow from the dependencies. */
export const openAs = (unmet: string[]) =>
  unmet.length
    ? `It will show as Waiting, until ${unmet.join(", ")} ${unmet.length === 1 ? "is" : "are"} done.`
    : "It will show as Ready: it waits for no other task.";

export interface TaskForm {
  kind: TaskFormKind;
  /** The record the form stands on. Null for a new task, until it is made. */
  base: OwnerRecord | null;
  draft: TaskDraft;
  /** Where a new task is shown: a workstream's id, or "" for the project's default plan. */
  stream: string;
  milestone: string;
  /** Fields changed both here and elsewhere: each waits for the owner. And fields taken over from elsewhere. */
  conflicts: TaskField[];
  taken: TaskField[];
  /**
   * `reread`: refused, until the board is read again. `unknown`: the answer was lost, until the board says what was
   * recorded. `unplaced`: the task was made, and only its placement is left.
   */
  step: "open" | "sending" | "reread" | "unknown" | "placing" | "unplaced";
  /** The last record sent whose answer was lost. */
  unsure: TaskInput | null;
  message: string | null;
}
export interface TaskFormsState {
  form: TaskForm | null;
  /** The board's tasks as last read. */
  tasks: BoardTask[];
  /** What was done last, until the page has shown it. */
  outcome: { task: string; message: string } | null;
}
export interface TaskFormsApi {
  add(file: unknown): Promise<{ added: string[] }>;
  update(task: TaskInput, expectedRevision: number): Promise<{ task: { id: string; revision: number } }>;
  board(): Promise<Pick<Board, "tasks">>;
  place(task: TaskPlacementSubject, to: { workstream: string; milestone: string }): Promise<unknown>;
}

const NO_ANSWER = "The engine didn't answer, so this may or may not be recorded. Nothing is sent again by itself.";
const NOT_SEEN = "The engine didn't answer, and the board doesn't show the change. You can save again: the engine never records it twice.";
const KEPT = "This form was still open. Save it or discard it before you start another.";
const DONE = { new: "Added", edit: "Saved", cancel: "Cancelled", reopen: "Reopened" };

/** What the form would send now. */
export function wanted({ kind, base, draft }: TaskForm): TaskInput {
  if (!base || kind === "new") return inputFrom(draft);
  if (kind === "edit") return inputFrom(draft, base.input);
  return { ...base.input, status: kind === "cancel" ? "cancelled" : "open", blocker: null };
}
/** How the form's record stands to the board's. `gone`: it isn't there, is another task of that ID, or can't be read whole. */
export function standing({ kind, base }: TaskForm, tasks: BoardTask[]): "current" | "changed" | "gone" {
  if (!base || kind === "new") return "current";
  const now = ownerRecord(tasks.find((t) => t.id === base.input.id));
  if (!now || now.createdAt !== base.createdAt) return "gone";
  return now.revision === base.revision ? "current" : "changed";
}
/** Why the form can't be sent now, or null. */
export function held(form: TaskForm, tasks: BoardTask[]): string | null {
  if (form.step === "sending") return "Sending…";
  if (form.step === "unknown" || form.step === "reread") return "Waiting for the board to be read again.";
  if (form.step !== "open") return "The task is added.";
  const stands = standing(form, tasks);
  if (stands === "gone") return "This task can't be saved from here any more.";
  if (stands === "changed") return "Load the latest record first.";
  if (form.base && !applies(form.kind, form.base.input.status)) return `The task is ${STATUS_NAMES[form.base.input.status].toLowerCase()} already.`;
  if (form.conflicts.length) return "Choose what to keep in each field that changed elsewhere.";
  const next = wanted(form);
  if (form.base && !changedFields(form.base.input, next).length) return "Nothing is changed.";
  return problem(next);
}
/** Whether closing the form would lose something. */
export function unfinished({ kind, base, draft, step, unsure }: TaskForm): boolean {
  if (step !== "open" || unsure) return true;
  if (kind === "new") return !same({ ...draft, project: "" }, emptyDraft(""));
  return kind === "edit" && !!base && changedFields(base.input, inputFrom(draft, base.input)).length > 0;
}

/** The one task form of the page. It outlasts its dialog, the board failing to load, and a visit to another view. */
export class TaskForms {
  private readonly api: TaskFormsApi;
  private readonly listeners = new Set<() => void>();
  private state: TaskFormsState = { form: null, tasks: [], outcome: null };

  constructor(api: TaskFormsApi) {
    this.api = api;
  }

  readonly get = () => this.state;
  readonly subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };
  private set(change: Partial<TaskFormsState>) {
    this.state = { ...this.state, ...change };
    for (const listener of this.listeners) listener();
  }
  private update(change: Partial<TaskForm>) {
    if (this.state.form) this.set({ form: { ...this.state.form, ...change } });
  }

  /** Opens a form, unless another holds something unfinished: that one stays. */
  private open(form: Pick<TaskForm, "kind" | "base" | "draft" | "stream">) {
    const kept = this.state.form;
    if (kept && unfinished(kept)) return this.update({ message: kept.message ?? KEPT });
    this.set({ form: { milestone: "", conflicts: [], taken: [], step: "open", unsure: null, message: null, ...form }, outcome: null });
  }
  openNew(project: string, stream = "") {
    this.open({ kind: "new", base: null, draft: emptyDraft(project), stream });
  }
  /** Opens a form on a task of the board. Nothing opens when its record can't be read whole, or the form doesn't apply. */
  openFor(kind: Exclude<TaskFormKind, "new">, task: BoardTask | undefined) {
    const base = ownerRecord(task);
    if (base && applies(kind, base.input.status)) this.open({ kind, base, draft: draftOf(base.input), stream: "" });
  }
  /** The dialog was closed. What is unfinished is kept. */
  close() {
    if (this.state.form && !unfinished(this.state.form)) this.set({ form: null });
  }
  discard() {
    const step = this.state.form?.step;
    if (step !== "sending" && step !== "placing") this.set({ form: null });
  }
  seen() {
    if (this.state.outcome) this.set({ outcome: null });
  }

  change(fields: Partial<TaskDraft>) {
    const { form } = this.state;
    if (form?.step !== "open") return;
    // A workstream belongs to one project.
    const elsewhere = fields.project !== undefined && fields.project !== form.draft.project;
    this.update({ draft: { ...form.draft, ...fields }, ...(elsewhere && { stream: "", milestone: "" }) });
  }
  /** Where the new task goes. It can still be changed when only the placement is left. */
  choose(to: { stream?: string; milestone?: string }) {
    const { form } = this.state;
    if (form?.kind === "new" && (form.step === "open" || form.step === "unplaced")) this.update(to);
  }

  /** The board was read. It settles a form that waited for it, and never sends anything. */
  observe(tasks: BoardTask[]) {
    this.set({ tasks });
    const { form } = this.state;
    if (!form || (form.step !== "unknown" && form.step !== "reread")) return;
    const { unsure, base } = form;
    const now = unsure && ownerRecord(tasks.find((t) => t.id === unsure.id));
    const later = !base || (now?.createdAt === base.createdAt && now.revision > base.revision);
    if (now && later && same(now.input, unsure)) void this.recorded(form, now.revision);
    else this.update({ step: "open", message: form.step === "unknown" ? NOT_SEEN : form.message });
  }
  /** Takes the record as it is now, with what the owner typed laid over it. Only the owner asks for this. */
  reload() {
    const { form, tasks } = this.state;
    if (form?.step !== "open" || !form.base || standing(form, tasks) !== "changed") return;
    const now = ownerRecord(tasks.find((t) => t.id === form.base?.input.id));
    if (!now) return;
    if (form.kind !== "edit") return this.update({ base: now, draft: draftOf(now.input), message: null });
    const next = rebase(form.base.input, form.draft, now.input);
    // A field left undecided by an earlier reload is still undecided, unless both sides now say the same.
    const differs = changedFields(inputFrom(next.draft, now.input), now.input);
    const conflicts = FIELDS.filter((f) => next.conflicts.includes(f) || (form.conflicts.includes(f) && differs.includes(f)));
    this.update({ base: now, draft: next.draft, conflicts, taken: next.taken, message: null });
  }
  /** The owner's decision on a field changed on both sides. */
  resolve(field: TaskField, keep: "mine" | "latest") {
    const { form } = this.state;
    if (form?.step !== "open" || !form.base || !form.conflicts.includes(field)) return;
    const draft = keep === "mine" ? form.draft : { ...form.draft, ...part(field, draftOf(form.base.input)) };
    this.update({ draft, conflicts: form.conflicts.filter((f) => f !== field) });
  }

  /** Sends the form once, at the revision it stands on. */
  async save() {
    const { form, tasks } = this.state;
    if (!form || held(form, tasks)) return;
    const task = wanted(form);
    this.update({ step: "sending", message: null });
    let revision = 1;
    try {
      if (form.base) {
        const answer = await this.api.update(task, form.base.revision);
        if (answer?.task?.id !== task.id) throw new Error("The engine's answer was cut short.");
        revision = answer.task.revision;
      } else {
        const answer = await this.api.add({ schema: TASK_FILE, tasks: [task] });
        if (!answer?.added?.includes(task.id)) throw new Error("The engine's answer was cut short.");
      }
    } catch (error) {
      // An attempt that was never answered stays in question: a refusal of the next one may mean that it was recorded.
      if (refused(error)) this.update({ step: "reread", message: `Not saved. ${error.message}` });
      else this.update({ step: "unknown", unsure: task, message: NO_ANSWER });
      return;
    }
    await this.recorded(form, revision);
  }
  private async recorded(form: TaskForm, revision: number) {
    if (form.kind === "new" && form.stream) {
      this.update({ step: "unplaced", unsure: null, message: null });
      return this.place();
    }
    const id = form.base?.input.id ?? form.draft.id.trim();
    this.finish(id, `${DONE[form.kind]} ${id}${form.kind === "edit" ? `, now at revision ${revision}` : ""}.`);
  }
  private finish(task: string, message: string) {
    this.set({ form: null, outcome: { task, message } });
  }
  /** Places the task that was just made, and only that: the task itself is never sent again. */
  async place() {
    const { form } = this.state;
    if (form?.step !== "unplaced") return;
    const id = form.draft.id.trim();
    if (!form.stream) return this.finish(id, `Added ${id}, in the default plan.`);
    this.update({ step: "placing", message: null });
    try {
      const { tasks } = await this.api.board();
      const made = ownerRecord(tasks.find((t) => t.id === id));
      if (!made) throw new Error("The board doesn't show the new task yet.");
      if (form.base && form.base.createdAt !== made.createdAt) throw new Error("Another task has this ID now.");
      this.update({ base: made });
      const subject = { project: made.input.project, id, createdAt: made.createdAt, expectedTaskRevision: made.revision };
      await this.api.place(subject, { workstream: form.stream, milestone: form.milestone.trim() });
      this.finish(id, `Added ${id}.`);
    } catch (error) {
      this.update({ step: "unplaced", message: `${id} was added, but its place wasn't confirmed. ${error instanceof Error ? error.message : ""}`.trim() });
    }
  }
}

/** Adds the tasks of a file the owner chose, all or none, and says what happened. */
export async function importTaskFile(file: { text(): Promise<string> }, add: (file: unknown) => Promise<{ added: string[] }>): Promise<string> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(await file.text());
  } catch (error) {
    return error instanceof SyntaxError ? "That file isn’t JSON." : "That file couldn’t be read. Nothing was added.";
  }
  try {
    return `Added ${counted((await add(parsed)).added.length, "task")}.`;
  } catch (error) {
    return refused(error)
      ? `Nothing was added. ${error.message}`
      : "The engine didn’t answer, so the tasks may or may not be added. Check the board before you import the file again.";
  }
}
