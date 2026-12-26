// The owner's task forms in the Workbench (docs/workbench-workstreams-and-board-transition.md, "Task forms and owner
// attention"): New, Edit, Cancel and Reopen. Each sends a whole record through the owner's existing route, and the
// engine decides. An update starts from the owner's own record as it was when the form was opened, at that revision:
// never from what the Workbench shows beside it, such as the blocker an agent reported.
//
// Nothing is sent twice by itself. After a refusal the draft stays, and nothing can be saved until the board was read
// again. A record that changed meanwhile has to be reconciled first. A lost answer says nothing about what was saved:
// the next read of the board shows whether an edit stands, and only that very edit, never one typed since.
//
// That a new task was made is known from the engine's answer only. A task of the same ID, even with the same record, may
// be another window's: the page says so, and places it only where the owner reviewed it. A placement is held to the
// shared grouping as it was when the task was sent, and to the task as it was made, or to both as the owner last
// reviewed them. Plain data and an injected API, no React, tested from Node.
import {
  type Board,
  type BoardTask,
  type ProposalView,
  TASK_SCHEMA,
  TASK_STATUSES,
  type TaskEvidence,
  type TaskInput,
  type TaskPlacementSubject,
  type TaskStatus,
  type WorkstreamsSnapshot,
} from "../../src/api-types.ts";
import { FOUND_ON_TEAM_PAGE } from "./confirmation.ts";
import { refused } from "./organization.ts";
import { counted } from "./words.ts";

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
export { counted }; // project-settings.ts still takes it from here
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

/**
 * What saving `next` does, as the board shows the task now (docs/working-state-claiming.md). The engine names a project
 * by its own folder, whichever folder inside it is given, and only the engine knows which one that is. So another path
 * may still be the task's present project, and what depends on that is said for both cases.
 */
export function effects(task: BoardTask, next: TaskInput, statusOf: (id: string) => TaskStatus | undefined): string[] {
  const moves = next.project !== task.project;
  if (!moves || !next.project || !task.project) return effectsOf(task, next, statusOf, moves);
  const more = changedFields(task, { ...next, project: task.project }).length > 0;
  const stays = more ? effectsOf(task, next, statusOf, false) : ["Nothing is saved, and nothing changes."];
  const leaves = effectsOf(task, next, statusOf, true);
  return [
    ...stays.filter((text) => leaves.includes(text)),
    ...stays.filter((text) => !leaves.includes(text)).map((text) => `If this folder is in the task's present project: ${text}`),
    ...leaves.filter((text) => !stays.includes(text)).map((text) => `If this folder is in another project: ${text}`),
  ];
}
/** The same, once it is settled whether the task leaves its project (`moved`). */
function effectsOf(task: BoardTask, next: TaskInput, statusOf: (id: string) => TaskStatus | undefined, moved: boolean): string[] {
  const said = [`Saves revision ${task.revision + 1}. Earlier revisions are kept.`];
  const { claim, proposal, offers, requests, dependents } = task;
  const unmet = next.dependencies.filter((d) => statusOf(d) !== "done");
  const added = unmet.filter((d) => !task.dependencies.includes(d));
  if (offers.length) said.push(`${counted(offers.length, "open offer")} will end. An offer is for one revision of a task, and isn't made again by itself.`);
  if (claim) {
    const proposed = proposal ? " Its waiting proposal closes without your confirmation." : "";
    if (next.status === "done") said.push(`The active claim ends as completed.${proposed}`, ...(proposal?.onTeamPage ? [FOUND_ON_TEAM_PAGE] : []));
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

/** Where a task is shown: a workstream's id, or null for its project's default plan. */
export interface TaskPlace {
  workstream: string | null;
  milestone: string;
}
/** What the placement of a new task is held to. Anything newer has to be reviewed before the task is placed. */
export interface PlacementBasis {
  /** The shared grouping's revision. */
  revision: number;
  /** The task. Null until the board showed the one that was just made: it is taken at its first revision only. */
  task: TaskPlacementSubject | null;
  /** Where the task was shown when the owner reviewed it. Null: nothing was reviewed, it was just made. */
  from: TaskPlace | null;
}
type Grouping = Pick<WorkstreamsSnapshot, "revision" | "tasks">;

export interface TaskForm {
  kind: TaskFormKind;
  /** The record the form stands on. Null for a new task. */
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
   * recorded. `unplaced`: the task is on the board, and only its placement is left.
   */
  step: "open" | "sending" | "reread" | "unknown" | "placing" | "unplaced";
  /** The last record sent whose answer was lost. It settles the form only while the form still says exactly that. */
  unsure: TaskInput | null;
  /** Whether the engine answered that it made the new task. */
  added: boolean;
  /** Null: the task isn't placed before the owner has reviewed where it is. */
  basis: PlacementBasis | null;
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
  /** `shown`: what the board showed of the proposal that waits (ProposalView.shown), when the task is set to Done over it. */
  update(task: TaskInput, expectedRevision: number, shown?: string): Promise<{ task: { id: string; revision: number } }>;
  board(): Promise<Pick<Board, "tasks">>;
  /** The shared grouping as the page shows it now, or null before it was read. */
  grouping(): Grouping | null;
  /** Places the task, only while the shared grouping is at `expectedRevision`. */
  place(task: TaskPlacementSubject, to: TaskPlace, expectedRevision: number): Promise<unknown>;
}

const NO_ANSWER = "The engine didn't answer, so this may or may not be recorded. Nothing is sent again by itself.";
const NOT_SEEN = "The engine didn't answer, and the Workbench doesn't show the change. You can save again: the engine never records it twice.";
const CHANGED = "The engine didn't answer, and the task changed since. Load the latest record to compare it with what you typed.";
const TAKEN =
  "The engine didn't answer, and the Workbench has a task with this ID now. Whether this form added it isn't known, so nothing was placed. Compare the two before you discard this form, or choose another ID.";
const found = (id: string) =>
  `The Workbench has ${id} exactly as you typed it. The engine's answer was lost, so whether this form or another window added it isn't known.`;
const KEPT = "This form was still open. Save it or discard it before you start another.";
const DONE = { edit: "Saved", cancel: "Cancelled", reopen: "Reopened" };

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
  if (form.step === "unknown" || form.step === "reread") return "Waiting for tasks to refresh.";
  if (form.step !== "open") return "Only the task's place is left.";
  const stands = standing(form, tasks);
  if (stands === "gone") return "This task can't be saved from here any more.";
  if (stands === "changed") return "Load the latest record first.";
  if (form.base && !applies(form.kind, form.base.input.status)) return `The task is ${STATUS_NAMES[form.base.input.status].toLowerCase()} already.`;
  if (form.conflicts.length) return "Choose what to keep in each field that changed elsewhere.";
  const next = wanted(form);
  if (form.base && !changedFields(form.base.input, next).length) return "Nothing is changed.";
  return problem(next);
}
/**
 * Whether the owner has to review where a new task is before it can be placed: nothing is known for certain, or the task
 * or the shared grouping isn't what the placement is held to any more. A task is made at revision 1 and never removed.
 */
export function placementChanged({ basis, draft }: TaskForm, tasks: BoardTask[], grouping: Grouping | null): boolean {
  if (!basis || grouping?.revision !== basis.revision) return true;
  const now = tasks.find((t) => t.id === draft.id.trim());
  if (!now) return false;
  return now.revision !== (basis.task?.expectedTaskRevision ?? 1) || (!!basis.task && now.createdAt !== basis.task.createdAt);
}
/** Whether closing the form would lose something. */
export function unfinished({ kind, base, draft, step, unsure }: TaskForm): boolean {
  if (step !== "open" || unsure) return true;
  if (kind === "new") return !same({ ...draft, project: "" }, emptyDraft(""));
  return kind === "edit" && !!base && changedFields(base.input, inputFrom(draft, base.input)).length > 0;
}

/** A run's proposal that waits for the owner and that saving `next` as Done would settle: the form shows what they'd confirm. */
export function settles(tasks: BoardTask[], next: TaskInput): ProposalView | null {
  const proposal = next.status === "done" ? tasks.find((t) => t.id === next.id)?.proposal : null;
  return proposal?.shown ? proposal : null;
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
    const fresh = { milestone: "", conflicts: [], taken: [], step: "open" as const, unsure: null, added: false, basis: null, message: null };
    this.set({ form: { ...fresh, ...form }, outcome: null });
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
    const next = wanted(form);
    const task = tasks.find((t) => t.id === next.id);
    const now = ownerRecord(task);
    // An earlier attempt that was recorded says nothing of what was typed after it: that stays, to be reconciled.
    if (now && unsure && same(next, unsure) && same(now.input, unsure)) {
      if (!base) return this.found(form, next.id);
      if (now.createdAt === base.createdAt && now.revision > base.revision) return this.saved(form, now.revision);
    }
    const lost = !base ? (task ? TAKEN : NOT_SEEN) : standing(form, tasks) === "current" ? NOT_SEEN : CHANGED;
    this.update({ step: "open", message: form.step === "unknown" ? lost : form.message });
  }
  /** The Workbench has the new task, and nothing says who made it: it isn't moved, and only the owner can have it placed. */
  private found(form: TaskForm, id: string) {
    if (!form.stream) return this.finish(id, found(id));
    this.update({ step: "unplaced", basis: null, unsure: null, message: `${found(id)} It wasn't placed.` });
  }
  /** Takes the record as it is now, with what the owner typed laid over it. Only the owner asks for this. */
  reload() {
    const { form, tasks } = this.state;
    if (form?.step !== "open" || !form.base || standing(form, tasks) !== "changed") return;
    const now = ownerRecord(tasks.find((t) => t.id === form.base?.input.id));
    if (!now) return;
    // An earlier attempt was made on an earlier revision: it is in this record, or it is refused if it still arrives.
    if (form.kind !== "edit") return this.update({ base: now, draft: draftOf(now.input), unsure: null, message: null });
    const next = rebase(form.base.input, form.draft, now.input);
    // A field left undecided by an earlier reload is still undecided, unless both sides now say the same.
    const differs = changedFields(inputFrom(next.draft, now.input), now.input);
    const conflicts = FIELDS.filter((f) => next.conflicts.includes(f) || (form.conflicts.includes(f) && differs.includes(f)));
    this.update({ base: now, draft: next.draft, conflicts, taken: next.taken, unsure: null, message: null });
  }
  /** The owner's decision on a field changed on both sides. */
  resolve(field: TaskField, keep: "mine" | "latest") {
    const { form } = this.state;
    if (form?.step !== "open" || !form.base || !form.conflicts.includes(field)) return;
    const draft = keep === "mine" ? form.draft : { ...form.draft, ...part(field, draftOf(form.base.input)) };
    this.update({ draft, conflicts: form.conflicts.filter((f) => f !== field) });
  }

  /**
   * Sends the form once, at the revision it stands on. `shown`: the name of the proposal that the form drew as the one
   * this settles (`settles`), as it was drawn: a board read since then isn't what the owner pressed on.
   */
  async save(shown?: string) {
    const { form, tasks } = this.state;
    if (!form || held(form, tasks)) return;
    const task = wanted(form);
    // What the owner sees of the shared grouping now is what a new task's placement is held to, whatever is read later.
    const grouping = form.base ? null : this.api.grouping();
    this.update({ step: "sending", message: null, basis: grouping && { revision: grouping.revision, task: null, from: null } });
    let revision = 1;
    try {
      if (form.base) {
        const answer = await this.api.update(task, form.base.revision, shown);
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
    if (form.base) return this.saved(form, revision);
    if (!form.stream) return this.finish(task.id, `Added ${task.id}.`);
    this.update({ step: "unplaced", added: true, unsure: null });
    await this.place();
  }
  private saved({ kind, base, draft }: TaskForm, revision: number) {
    const id = base?.input.id ?? draft.id.trim();
    if (kind !== "new") this.finish(id, `${DONE[kind]} ${id}${kind === "edit" ? `, now at revision ${revision}` : ""}.`);
  }
  private finish(task: string, message: string) {
    this.set({ form: null, outcome: { task, message } });
  }
  /**
   * Places the new task, and only that: the task itself is never sent again. It is sent only as `basis` has it. The
   * engine refuses it once the task or the shared grouping is at another revision, and then the owner reviews it.
   */
  async place() {
    const { form, tasks } = this.state;
    if (form?.step !== "unplaced") return;
    const { basis, added, stream } = form;
    const id = form.draft.id.trim();
    if (!basis || placementChanged(form, tasks, this.api.grouping()))
      return this.update({ message: added ? `${id} was added, and isn't placed yet.` : form.message });
    this.update({ step: "placing", message: null });
    try {
      let { task } = basis;
      if (!task) {
        const read = await this.api.board();
        this.set({ tasks: read.tasks });
        const made = ownerRecord(read.tasks.find((t) => t.id === id));
        if (!made) throw new Error("The Workbench doesn't show the new task yet.");
        if (made.revision !== 1) throw new Error("It was edited since.");
        task = { project: made.input.project, id, createdAt: made.createdAt, expectedTaskRevision: 1 };
        this.update({ basis: { ...basis, task } });
      }
      await this.api.place(task, { workstream: stream || null, milestone: stream && form.milestone.trim() }, basis.revision);
      this.finish(id, `${added ? "Added" : "Placed"} ${id}${stream ? "" : ", in the default plan"}.`);
    } catch (error) {
      const what = added ? `${id} was added, but its place` : `The place of ${id}`;
      this.update({ step: "unplaced", message: `${what} wasn't confirmed. ${error instanceof Error ? error.message : ""}`.trim() });
    }
  }
  /** Takes the task and the shared grouping as they are shown now, for the owner to decide on. Nothing is sent. */
  review() {
    const { form, tasks } = this.state;
    const grouping = this.api.grouping();
    const id = form?.draft.id.trim();
    const now = ownerRecord(tasks.find((t) => t.id === id));
    if (form?.step !== "unplaced" || !grouping || !now) return;
    const { createdAt, revision, input } = now;
    const at = grouping.tasks.find((t) => t.applies && t.task === input.id && t.createdAt === createdAt && t.project === (input.project ?? ""));
    const task = { project: input.project, id: input.id, createdAt, expectedTaskRevision: revision };
    const from = { workstream: at?.workstream ?? null, milestone: at?.milestone ?? "" };
    this.update({ basis: { revision: grouping.revision, task, from }, message: null });
  }
  /** Ends the form with the task where it is. */
  leave() {
    const { form } = this.state;
    if (form?.step !== "unplaced") return;
    const id = form.draft.id.trim();
    this.finish(id, form.added ? `Added ${id}. It stays where it is shown now.` : `${id} stays where it is shown now. Whether this form added it isn't known.`);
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
      : "The engine didn’t answer, so the tasks may or may not be added. Check the Workbench before you import the file again.";
  }
}
