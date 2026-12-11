// Shared Working State, first increment (docs/working-state.md): task records the owner curates, and a read-only
// planning board projected from them. This is its own source of truth, apart from Shared Knowledge and from
// governance (docs/architecture.md §3). A task record describes work. It never authorizes anything: an assignee is
// a description, and a status or evidence link grants no access and verifies nothing. Only the owner writes
// records in this increment; no agent reads or changes them yet.
import type { Db } from "./db.ts";
import { AuditLog } from "./messaging/audit.ts";
import {
  BOARD_COLUMNS,
  TASK_SCHEMA,
  TASK_STATUSES,
  type Board,
  type BoardColumn,
  type BoardTask,
  type TaskInput,
  type TaskRecord,
  type TaskStatus,
} from "./api-types.ts";

export { BOARD_COLUMNS, TASK_SCHEMA, TASK_STATUSES, type Board, type BoardColumn, type BoardTask, type TaskInput, type TaskRecord, type TaskStatus };

export const TASK_FILE_SCHEMA = "tasks/1";

export const TASK_LIMITS = {
  /** Tasks kept in all. */
  tasks: 500,
  /** Characters: id, title, objective, one criterion, assignee, blocker, one evidence label and reference. */
  id: 64,
  title: 120,
  objective: 2000,
  criterion: 300,
  criteria: 20,
  assignee: 120,
  blocker: 500,
  dependencies: 20,
  evidence: 20,
  evidenceLabel: 120,
  evidenceRef: 500,
  /** Tasks in one import. */
  importTasks: 200,
};

export class TaskError extends Error {}

const ID = /^[a-z0-9][a-z0-9._-]*$/;
const oneLine = (s: string) => !/[\r\n]/.test(s);

function text(value: unknown, field: string, max: number, { line = true, optional = false } = {}): string | null {
  if (value === null || value === undefined || value === "") {
    if (optional) return null;
    throw new TaskError(`${field} is required.`);
  }
  if (typeof value !== "string") throw new TaskError(`${field} must be text.`);
  const trimmed = value.trim();
  if (!trimmed) {
    if (optional) return null;
    throw new TaskError(`${field} is required.`);
  }
  if (trimmed.length > max) throw new TaskError(`${field} is longer than ${max} characters.`);
  if (line && !oneLine(trimmed)) throw new TaskError(`${field} must be one line.`);
  return trimmed;
}

function taskId(value: unknown, field = "id"): string {
  const id = text(value, field, TASK_LIMITS.id) as string;
  if (!ID.test(id)) throw new TaskError(`${field} must use lower-case letters, digits, '.', '_' or '-', starting with a letter or digit.`);
  return id;
}

function list<T>(value: unknown, field: string, max: number, each: (item: unknown, i: number) => T, min = 0): T[] {
  if (value === undefined || value === null) value = [];
  if (!Array.isArray(value)) throw new TaskError(`${field} must be a list.`);
  if (value.length < min) throw new TaskError(`${field} needs at least ${min}.`);
  if (value.length > max) throw new TaskError(`${field} holds at most ${max}.`);
  return value.map(each);
}

/** A task as the owner wrote it, checked on its own. Dependencies are checked against the store separately. */
export function taskInput(raw: unknown): TaskInput {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new TaskError("A task must be an object.");
  const r = raw as Record<string, unknown>;
  const known = new Set(["id", "title", "objective", "acceptance", "assignee", "dependencies", "status", "blocker", "evidence"]);
  for (const key of Object.keys(r)) if (!known.has(key)) throw new TaskError(`Unknown task field: ${key}.`);
  const id = taskId(r.id);
  const status = r.status ?? "open";
  if (!TASK_STATUSES.includes(status as TaskStatus)) throw new TaskError(`status must be one of ${TASK_STATUSES.join(", ")}.`);
  const dependencies = list(r.dependencies, "dependencies", TASK_LIMITS.dependencies, (d) => taskId(d, "Each dependency"));
  if (new Set(dependencies).size !== dependencies.length) throw new TaskError("A dependency is listed twice.");
  if (dependencies.includes(id)) throw new TaskError("A task can't depend on itself.");
  const evidence = list(r.evidence, "evidence", TASK_LIMITS.evidence, (e) => {
    if (!e || typeof e !== "object" || Array.isArray(e)) throw new TaskError("Each evidence entry needs a label and a ref.");
    const { label, ref, ...rest } = e as Record<string, unknown>;
    if (Object.keys(rest).length) throw new TaskError("Each evidence entry has only a label and a ref.");
    return { label: text(label, "Evidence label", TASK_LIMITS.evidenceLabel) as string, ref: text(ref, "Evidence ref", TASK_LIMITS.evidenceRef) as string };
  });
  const blocker = text(r.blocker, "blocker", TASK_LIMITS.blocker, { line: false, optional: true });
  if (status === "blocked" && !blocker) throw new TaskError("A blocked task needs a blocker.");
  if (status !== "blocked" && blocker) throw new TaskError("Only a blocked task has a blocker.");
  if (status === "done" && evidence.length === 0) throw new TaskError("A done task needs completion evidence.");
  return {
    id,
    title: text(r.title, "title", TASK_LIMITS.title) as string,
    objective: text(r.objective, "objective", TASK_LIMITS.objective, { line: false }) as string,
    acceptance: list(r.acceptance, "acceptance", TASK_LIMITS.criteria, (c) => text(c, "Each acceptance criterion", TASK_LIMITS.criterion) as string, 1),
    assignee: text(r.assignee, "assignee", TASK_LIMITS.assignee, { optional: true }),
    dependencies,
    status: status as TaskStatus,
    blocker,
    evidence,
  };
}

interface Row {
  id: string;
  schema: string;
  body: string;
  revision: number;
  created_at: number;
  updated_at: number;
}

function fromRow(row: Row): TaskRecord | null {
  if (row.schema !== TASK_SCHEMA) return null;
  const body = JSON.parse(row.body) as Omit<TaskInput, "id">;
  return { schema: TASK_SCHEMA, id: row.id, ...body, revision: row.revision, createdAt: row.created_at, updatedAt: row.updated_at };
}

function bodyOf(input: TaskInput): string {
  const { id: _id, ...body } = input;
  return JSON.stringify(body);
}

/** The task records and their board. Writes come only from the owner's workbench in this increment. */
export class WorkingState {
  private readonly db: Db;
  private readonly audit: AuditLog;

  constructor(db: Db) {
    this.db = db;
    this.audit = new AuditLog(db);
  }

  /** Every task of a known schema, ordered by id. */
  tasks(): TaskRecord[] {
    const rows = this.db.prepare("SELECT id, schema, body, revision, created_at, updated_at FROM work_tasks ORDER BY id").all() as unknown as Row[];
    return rows.map(fromRow).filter((t): t is TaskRecord => t !== null);
  }

  task(id: string): TaskRecord | null {
    const row = this.db.prepare("SELECT id, schema, body, revision, created_at, updated_at FROM work_tasks WHERE id = ?").get(id) as Row | undefined;
    return row ? fromRow(row) : null;
  }

  /** A task's revisions, newest first, as they were written. A revision of an unknown schema is left out, never guessed at. */
  history(id: string): Array<{ revision: number; at: number; status: TaskStatus; body: Omit<TaskInput, "id"> }> {
    const rows = this.db.prepare("SELECT revision, at, schema, body FROM work_task_history WHERE task = ? ORDER BY revision DESC").all(id) as Array<{
      revision: number;
      at: number;
      schema: string;
      body: string;
    }>;
    return rows
      .filter((r) => r.schema === TASK_SCHEMA)
      .map((r) => {
        const body = JSON.parse(r.body) as Omit<TaskInput, "id">;
        return { revision: r.revision, at: r.at, status: body.status, body };
      });
  }

  /** Adds new tasks, all or none. Dependencies may name tasks in the same call or already stored. */
  create(raw: unknown[], at = Date.now()): TaskRecord[] {
    if (!Array.isArray(raw) || raw.length === 0) throw new TaskError("Nothing to add.");
    if (raw.length > TASK_LIMITS.importTasks) throw new TaskError(`Add at most ${TASK_LIMITS.importTasks} tasks at once.`);
    const inputs = raw.map((r, i) => {
      try {
        return taskInput(r);
      } catch (error) {
        if (error instanceof TaskError) throw new TaskError(`Task ${i + 1}: ${error.message}`);
        throw error;
      }
    });
    const ids = new Set<string>();
    for (const t of inputs) {
      if (ids.has(t.id)) throw new TaskError(`Task ${t.id} is listed twice.`);
      ids.add(t.id);
    }
    return this.write(() => {
      const stored = new Set((this.db.prepare("SELECT id FROM work_tasks").all() as Array<{ id: string }>).map((r) => r.id));
      for (const t of inputs) if (stored.has(t.id)) throw new TaskError(`Task ${t.id} already exists.`);
      if (stored.size + inputs.length > TASK_LIMITS.tasks) throw new TaskError(`The board holds at most ${TASK_LIMITS.tasks} tasks.`);
      const graph = new Map<string, string[]>(this.tasks().map((t) => [t.id, t.dependencies]));
      for (const t of inputs) graph.set(t.id, t.dependencies);
      checkGraph(
        graph,
        inputs.map((t) => t.id),
      );
      const insert = this.db.prepare("INSERT INTO work_tasks(id, schema, body, revision, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)");
      for (const t of inputs) {
        insert.run(t.id, TASK_SCHEMA, bodyOf(t), at, at);
        this.keepHistory(t, 1, at);
        this.audit.record({ kind: "user" }, "task-create", t.id, "recorded", null, at);
      }
      return inputs.map((t) => this.task(t.id) as TaskRecord);
    });
  }

  /** Replaces one task's record. `expectedRevision` must be its current revision, so a stale edit is refused. */
  update(raw: unknown, expectedRevision: unknown, at = Date.now()): TaskRecord {
    const input = taskInput(raw);
    if (!Number.isSafeInteger(expectedRevision)) throw new TaskError("expectedRevision is required.");
    return this.write(() => {
      const current = this.task(input.id);
      if (!current) throw new TaskError(`Task ${input.id} doesn't exist.`);
      if (current.revision !== expectedRevision)
        throw new TaskError(`Task ${input.id} changed since you opened it (revision ${current.revision}). Reload it and try again.`);
      const graph = new Map(this.tasks().map((t) => [t.id, t.dependencies]));
      graph.set(input.id, input.dependencies);
      checkGraph(graph, [input.id]);
      const { schema: _s, revision: _r, createdAt: _c, updatedAt: _u, ...stored } = current;
      if (bodyOf(input) === bodyOf(stored)) return current;
      const revision = current.revision + 1;
      this.db.prepare("UPDATE work_tasks SET body = ?, revision = ?, updated_at = ? WHERE id = ?").run(bodyOf(input), revision, at, input.id);
      this.keepHistory(input, revision, at);
      this.audit.record({ kind: "user" }, "task-update", input.id, `revision ${revision}`, null, at);
      return this.task(input.id) as TaskRecord;
    });
  }

  /** The read-only planning board: every task, placed in a column, with what it waits on and what waits on it. */
  board(at = Date.now()): Board {
    const tasks = this.tasks();
    const byId = new Map(tasks.map((t) => [t.id, t]));
    const dependents = new Map<string, string[]>();
    for (const t of tasks) for (const d of t.dependencies) dependents.set(d, [...(dependents.get(d) ?? []), t.id]);
    const counts = Object.fromEntries(BOARD_COLUMNS.map((c) => [c, 0])) as Record<BoardColumn, number>;
    const out = tasks.map((t): BoardTask => {
      const waitingOn = t.dependencies.filter((d) => byId.get(d)?.status !== "done");
      const column: BoardColumn = t.status === "open" ? (waitingOn.length ? "waiting" : "ready") : t.status;
      counts[column]++;
      return { ...t, column, waitingOn, dependents: dependents.get(t.id) ?? [] };
    });
    return { schema: "board/1", at, tasks: out, counts };
  }

  /** Tasks from an owner-curated file (`tasks/1`): adds them all or none. */
  importFile(file: unknown, at = Date.now()): TaskRecord[] {
    if (!file || typeof file !== "object" || (file as { schema?: unknown }).schema !== TASK_FILE_SCHEMA)
      throw new TaskError(`A task file has schema "${TASK_FILE_SCHEMA}".`);
    return this.create((file as { tasks?: unknown[] }).tasks as unknown[], at);
  }

  private keepHistory(input: TaskInput, revision: number, at: number) {
    this.db
      .prepare("INSERT INTO work_task_history(task, revision, at, schema, body) VALUES (?, ?, ?, ?, ?)")
      .run(input.id, revision, at, TASK_SCHEMA, bodyOf(input));
  }

  private write<T>(fn: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = fn();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }
}

/** Every dependency of the changed tasks exists, and following dependencies from them never comes back. */
function checkGraph(graph: Map<string, string[]>, changed: string[]) {
  for (const id of changed) for (const d of graph.get(id) ?? []) if (!graph.has(d)) throw new TaskError(`Task ${id} depends on ${d}, which doesn't exist.`);
  const done = new Set<string>();
  const visit = (id: string, path: string[]) => {
    if (path.includes(id)) throw new TaskError(`Dependencies form a cycle: ${[...path.slice(path.indexOf(id)), id].join(" → ")}.`);
    if (done.has(id)) return;
    for (const d of graph.get(id) ?? []) visit(d, [...path, id]);
    done.add(id);
  };
  for (const id of changed) visit(id, []);
}
