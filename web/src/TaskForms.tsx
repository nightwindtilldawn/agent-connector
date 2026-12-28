// The owner's task forms as they are drawn: New, Edit, Cancel and Reopen. What they send, and when they may, is decided
// in taskForms.ts. They say what a change does to offers, claims and proposals before it is saved, and never choose for
// the owner between their draft and a record that changed meanwhile.
import { useState } from "react";
import type { BoardTask, TaskStatus, WorkstreamsSnapshot } from "../../src/api-types.ts";
import { ProposalReviews } from "./BoardReviews.tsx";
import { RunFound } from "./TaskCard.tsx";
import {
  applies,
  changedFields,
  effects,
  fieldText,
  FORM_LIMITS,
  held,
  inputFrom,
  isClosed,
  openAs,
  ownerRecord,
  placementChanged,
  settles,
  standing,
  STATUS_NAMES,
  TASK_FIELDS,
  type TaskDraft,
  type TaskField,
  type TaskForm,
  type TaskFormKind,
  type TaskForms,
  type TaskFormsState,
  wanted,
} from "./taskForms.ts";
import { Actions, Button } from "./ui/index.ts";
import { Action } from "./Workstreams.tsx";

export const FORM_TITLES: Record<TaskFormKind, string> = { new: "New task", edit: "Edit task", cancel: "Cancel task", reopen: "Reopen task" };
const SAVE: Record<TaskFormKind, string> = { new: "Add task", edit: "Save changes", cancel: "Cancel this task", reopen: "Reopen this task" };
const LEAVE: Record<TaskFormKind, string> = { new: "Discard", edit: "Discard", cancel: "Don't cancel it", reopen: "Don't reopen it" };
const OTHER = "other:";

interface Project {
  id: string;
  name: string;
}
interface Place extends Project {
  project: string;
}
const named = (fields: TaskField[]) => fields.map((f) => TASK_FIELDS[f]).join(", ");

/** The buttons that open the forms on a task. None for a task whose record can't be read whole here. */
export function TaskActions({ task, open }: { task: BoardTask | undefined; open: (kind: Exclude<TaskFormKind, "new">) => void }) {
  const record = ownerRecord(task);
  if (!record) return <small>This page can't read the whole record of this task, so it can't be edited here.</small>;
  const { status } = record.input;
  return (
    <div className="taskActions">
      <Actions peers>
        <Button wrap onClick={() => open("edit")}>
          Edit…
        </Button>
        {applies("cancel", status) && (
          <Button wrap onClick={() => open("cancel")}>
            Cancel task…
          </Button>
        )}
        {applies("reopen", status) && (
          <Button wrap onClick={() => open("reopen")}>
            Reopen…
          </Button>
        )}
      </Actions>
    </div>
  );
}

export function TaskFormBody({
  forms,
  state: { form, tasks },
  projects,
  places,
  grouping,
  refresh,
  close,
}: {
  forms: TaskForms;
  state: TaskFormsState;
  projects: Project[];
  /** The workstreams that take new tasks now, of every project. None when the shared grouping can't be changed. */
  places: Place[];
  /** The shared grouping as it was last read. */
  grouping: Pick<WorkstreamsSnapshot, "revision" | "tasks" | "workstreams"> | null;
  /** Reads the board again. */
  refresh: () => void;
  close: () => void;
}) {
  if (!form) return <p>This form is closed.</p>;
  const { kind, base, step } = form;
  const stands = standing(form, tasks);
  const now = base ? tasks.find((t) => t.id === base.input.id) : undefined;
  const latest = ownerRecord(now);
  const elsewhere = base && latest ? changedFields(base.input, latest.input) : [];
  const statusOf = (id: string) => tasks.find((t) => t.id === id)?.status;
  const next = wanted(form);
  // The engine may name a new task's project by another path than the one typed. Its record says which, once it is made.
  const made = form.basis?.task;
  const here = places.filter((p) => p.project === ((made ? made.project : next.project) ?? ""));
  const lostPlace = kind === "new" && !!form.stream && !here.some((p) => p.id === form.stream);
  const why = held(form, tasks) ?? (lostPlace ? "Choose a workstream again." : null);
  const settled = step === "unplaced" || step === "placing";
  const unreviewed = step === "unplaced" && placementChanged(form, tasks, grouping);
  const does =
    kind !== "new" && now && stands === "current"
      ? effects(now, next, statusOf)
      : kind === "new" && next.status === "open"
        ? [openAs(next.dependencies.filter((d) => statusOf(d) !== "done"))]
        : [];
  const waiting = kind === "new" ? null : settles(tasks, next);
  const send = (run: () => Promise<void>) => void run().finally(refresh);
  return (
    <div className="orgForm taskForm" data-form={kind} data-step={step}>
      {base && kind !== "new" ? (
        <>
          <small>
            {base.input.id} · Rev {base.revision} · {STATUS_NAMES[base.input.status]}
          </small>
          <h2>{base.input.title}</h2>
        </>
      ) : (
        <p>A task record describes work. It gives no agent any access.</p>
      )}
      {form.message && (
        <p className="notice" role="alert">
          {form.message}
        </p>
      )}
      {base && stands === "changed" && (
        <div className="notice" role="alert" data-stale>
          <b>This task changed since you opened it</b>
          <p>
            You opened revision {base.revision}, and it is at revision {latest?.revision} now.
          </p>
          {elsewhere.length > 0 && <p>Changed: {named(elsewhere)}.</p>}
          <p>{kind === "edit" ? "Nothing was saved over it, and what you typed is kept." : "Nothing was saved over it."}</p>
          <Action act={() => forms.reload()} off={step !== "open"}>
            Load the latest record
          </Action>
        </div>
      )}
      {base && stands === "gone" && (
        <p className="notice" role="alert">
          The Workbench no longer shows this task as you opened it, so nothing can be saved here. Copy what you need before you discard it.
        </p>
      )}
      {settled ? (
        <>
          {unreviewed ? (
            <div className="notice" role="alert" data-review>
              <b>Review where this task is first</b>
              <p>{form.basis ? "The task or the shared grouping changed since. Nothing is placed over that." : "Nothing is placed until you have seen it."}</p>
              <Action act={() => forms.review()}>Show where it is now</Action>
            </div>
          ) : (
            <Reviewed form={form} tasks={tasks} workstreams={grouping?.workstreams ?? []} />
          )}
          <Placement form={form} forms={forms} places={here} lost={lostPlace} />
        </>
      ) : (
        <>
          <Conflicts form={form} forms={forms} />
          {form.taken.length > 0 && <p className="contextNote">Taken from the latest record: {named(form.taken)}.</p>}
          {(kind === "new" || kind === "edit") && <Fields form={form} forms={forms} tasks={tasks} projects={projects} />}
          {kind === "new" && (here.length > 0 || lostPlace) && <Placement form={form} forms={forms} places={here} lost={lostPlace} />}
          {kind === "cancel" && <p>The task stays in the Workbench as Cancelled, with its history. You can reopen it later.</p>}
          {kind === "reopen" && <p>The task becomes Open again, with its history and evidence. No earlier claim, offer or approval comes back.</p>}
          {now && waiting && (
            <section data-settles>
              <h3>The proposal this settles</h3>
              <ProposalReviews task={now} proposal={waiting} />
              <RunFound proposal={waiting} />
            </section>
          )}
          {does.length > 0 && (
            <section data-effects>
              <h3>What this does</h3>
              <ul>
                {does.map((text) => (
                  <li key={text}>{text}</li>
                ))}
              </ul>
            </section>
          )}
        </>
      )}
      <div className="actions">
        {settled ? (
          <>
            <Action primary off={step === "placing" || unreviewed || lostPlace} subject={JSON.stringify(form.basis)} act={() => send(() => forms.place())}>
              Place the task
            </Action>
            <Action off={step === "placing"} act={() => forms.leave()}>
              Leave it where it is
            </Action>
          </>
        ) : (
          <>
            <Action primary off={why !== null} subject={JSON.stringify([base?.revision, waiting?.shown])} act={() => send(() => forms.save(waiting?.shown))}>
              {SAVE[kind]}
            </Action>
            <Action
              off={step === "sending"}
              act={() => {
                forms.discard();
                close();
              }}
            >
              {LEAVE[kind]}
            </Action>
            {why && <small role="status">{why}</small>}
          </>
        )}
      </div>
    </div>
  );
}

/** Each field changed both here and elsewhere, with both values. Nothing is saved until the owner chose for all. */
function Conflicts({ form, forms }: { form: TaskForm; forms: TaskForms }) {
  if (!form.base) return null;
  const latest = form.base.input;
  const mine = inputFrom(form.draft, latest);
  return form.conflicts.map((field) => (
    <fieldset key={field} className="conflict" data-conflict={field}>
      <legend>{TASK_FIELDS[field]} changed here and elsewhere</legend>
      <small>Yours</small>
      <p>{fieldText(field, mine)}</p>
      <small>Latest</small>
      <p>{fieldText(field, latest)}</p>
      <div className="taskActions">
        <Action act={() => forms.resolve(field, "mine")} label={`Keep mine · ${TASK_FIELDS[field]}`}>
          Keep mine
        </Action>
        <Action act={() => forms.resolve(field, "latest")} label={`Use the latest · ${TASK_FIELDS[field]}`}>
          Use the latest
        </Action>
      </div>
    </fieldset>
  ));
}

/** The task and the place that the owner reviewed, which is what placing it is held to. */
function Reviewed({ form: { basis }, tasks, workstreams }: { form: TaskForm; tasks: BoardTask[]; workstreams: WorkstreamsSnapshot["workstreams"] }) {
  if (!basis?.task || !basis.from) return null;
  const { id, expectedTaskRevision } = basis.task;
  const { workstream, milestone } = basis.from;
  const name = workstream ? `“${workstreams.find((w) => w.id === workstream)?.name ?? workstream}”` : "its project's default plan";
  return (
    <p className="contextNote" data-reviewed>
      {id} · Rev {expectedTaskRevision} · {tasks.find((t) => t.id === id)?.title}. It is shown in {name}
      {milestone && `, milestone “${milestone}”`}. Placing it moves it from there.
    </p>
  );
}

/** Where a new task is shown. It only changes navigation, and can fail or be repeated without touching the task. */
function Placement({ form, forms, places, lost }: { form: TaskForm; forms: TaskForms; places: Place[]; lost: boolean }) {
  return (
    <>
      <label>
        Workstream
        <select name="workstream" value={lost ? "lost" : form.stream} onChange={(e) => forms.choose({ stream: e.target.value })}>
          {lost && (
            <option value="lost" disabled>
              Not offered any more
            </option>
          )}
          <option value="">Task plan (default)</option>
          {places.map((p) => (
            <option key={p.id} value={p.id}>
              {p.name}
            </option>
          ))}
        </select>
      </label>
      {form.stream && !lost && (
        <label>
          Milestone (optional)
          <input name="milestone" maxLength={80} value={form.milestone} onChange={(e) => forms.choose({ milestone: e.target.value })} />
        </label>
      )}
    </>
  );
}

function Fields({ form: { base, draft, kind }, forms, tasks, projects }: { form: TaskForm; forms: TaskForms; tasks: BoardTask[]; projects: Project[] }) {
  const set = (fields: Partial<TaskDraft>) => forms.change(fields);
  const [typing, type] = useState(false);
  const known = projects.filter((p) => p.id);
  const other = typing || (!!draft.project && !known.some((p) => p.id === draft.project));
  const id = base?.input.id ?? draft.id.trim();
  const titleOf = (dep: string) => tasks.find((t) => t.id === dep)?.title ?? "task unavailable";
  const evidence = (at: number, change: { label?: string; ref?: string } | null) =>
    set({ evidence: draft.evidence.flatMap((e, i) => (i !== at ? [e] : change ? [{ ...e, ...change }] : [])) });
  return (
    <>
      {kind === "new" && (
        <label>
          ID
          <input name="id" spellCheck={false} maxLength={FORM_LIMITS.id} value={draft.id} onChange={(e) => set({ id: e.target.value })} />
          <small>Lower-case letters, digits, “.”, “_” or “-”. It can't be changed later.</small>
        </label>
      )}
      <label>
        Title
        <input name="title" maxLength={FORM_LIMITS.title} value={draft.title} onChange={(e) => set({ title: e.target.value })} />
      </label>
      <label>
        Objective
        <textarea name="objective" rows={4} maxLength={FORM_LIMITS.objective} value={draft.objective} onChange={(e) => set({ objective: e.target.value })} />
      </label>
      <label>
        Acceptance criteria, one per line
        <textarea name="acceptance" rows={4} value={draft.acceptance} onChange={(e) => set({ acceptance: e.target.value })} />
      </label>
      {base && isClosed(base.input.status) ? (
        <p>Status: {STATUS_NAMES[base.input.status]}. Reopen the task to change it.</p>
      ) : (
        <label>
          Status
          <select name="status" value={draft.status} onChange={(e) => set({ status: e.target.value as TaskStatus })}>
            {(["open", "in_progress", "blocked", "done"] as const).map((status) => (
              <option key={status} value={status}>
                {STATUS_NAMES[status]}
              </option>
            ))}
          </select>
          <small>Ready and Waiting aren't chosen. An open task is Ready once everything it depends on is done.</small>
        </label>
      )}
      {draft.status === "blocked" && (
        <label>
          Blocker
          <textarea name="blocker" rows={2} maxLength={FORM_LIMITS.blocker} value={draft.blocker} onChange={(e) => set({ blocker: e.target.value })} />
        </label>
      )}
      <fieldset data-dependencies>
        <legend>Dependencies</legend>
        {draft.dependencies.length > 0 && (
          <ul>
            {draft.dependencies.map((dep) => (
              <li key={dep}>
                <span>
                  {dep} · {titleOf(dep)}
                </span>
                <button
                  type="button"
                  className="wb-btn"
                  aria-label={`Remove dependency ${dep}`}
                  onClick={() => set({ dependencies: draft.dependencies.filter((d) => d !== dep) })}
                >
                  Remove
                </button>
              </li>
            ))}
          </ul>
        )}
        <select
          name="dependency"
          aria-label="Add a dependency"
          value=""
          onChange={(e) => e.target.value && set({ dependencies: [...draft.dependencies, e.target.value] })}
        >
          <option value="">Add a dependency…</option>
          {tasks
            .filter((t) => t.id !== id && !draft.dependencies.includes(t.id))
            .map((t) => (
              <option key={t.id} value={t.id}>
                {t.id} · {t.title}
              </option>
            ))}
        </select>
      </fieldset>
      <fieldset data-evidence>
        <legend>Completion evidence</legend>
        <small>A Done task needs some. It is kept as text: nothing is opened or checked.</small>
        {draft.evidence.map((e, i) => (
          // biome-ignore lint/suspicious/noArrayIndexKey: a row is the entry at its position, while its text is being typed
          <div className="evidenceRow" key={i}>
            <input
              aria-label={`Evidence ${i + 1} label`}
              placeholder="Label"
              maxLength={FORM_LIMITS.evidenceLabel}
              value={e.label}
              onChange={(event) => evidence(i, { label: event.target.value })}
            />
            <input
              aria-label={`Evidence ${i + 1} reference`}
              placeholder="Reference"
              maxLength={FORM_LIMITS.evidenceRef}
              value={e.ref}
              onChange={(event) => evidence(i, { ref: event.target.value })}
            />
            <button type="button" className="wb-btn" aria-label={`Remove evidence ${i + 1}`} onClick={() => evidence(i, null)}>
              Remove
            </button>
          </div>
        ))}
        <Action act={() => set({ evidence: [...draft.evidence, { label: "", ref: "" }] })}>Add evidence</Action>
      </fieldset>
      <label>
        Assigned to (optional)
        <input name="assignee" maxLength={FORM_LIMITS.assignee} value={draft.assignee} onChange={(e) => set({ assignee: e.target.value })} />
        <small>A description only. It gives no agent a claim.</small>
      </label>
      <label>
        Project
        <select
          name="project"
          value={other ? OTHER : draft.project}
          onChange={(e) => {
            type(e.target.value === OTHER);
            if (e.target.value !== OTHER) set({ project: e.target.value });
          }}
        >
          <option value="">No project</option>
          {known.map((p) => (
            <option key={p.id} value={p.id} title={p.id}>
              {p.name}
            </option>
          ))}
          <option value={OTHER}>Another folder…</option>
        </select>
      </label>
      {other && (
        <label>
          Project folder
          <input name="folder" spellCheck={false} maxLength={FORM_LIMITS.project} value={draft.project} onChange={(e) => set({ project: e.target.value })} />
        </label>
      )}
    </>
  );
}
