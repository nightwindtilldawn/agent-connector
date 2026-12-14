// Workbench workstreams, increment W1 (docs/workbench-workstreams-and-board-transition.md): the owner's organization
// of the Workbench, kept in the engine's ledger so the desktop app and every paired browser see the same one. A
// workstream is a named group inside one project ('' is work with no project). It may be empty. The owner places
// tasks and top-level sessions in workstreams, or a session in a project's General group or in Unassigned.
//
// It is for display only. Nothing here authorizes anything, and no authorization, billing, messaging, role, offer or
// claim decision reads a workstream or a placement: no deciding module imports this one. It writes no task record and
// no session record. A task keeps its own project, and a placement never changes what a session may do or see.
//
// Identity. A workstream's id is a UUID made here; a rename, reorder, archive or restore keeps it. A task is named by
// its exact placement key (its own project, id and creation time), and placed only in a workstream of that project.
// A placement records the task's revision when it was made: once a later revision of the task is in another project,
// the placement is history for good, so a task edited from A to B and back to A is not shown where it once was. A
// session is named by its key, whatever its provider. Only a session the engine knows as top-level now takes a
// choice: a subordinate session follows its owner, and one that is unknown or not classified yet is refused. An id
// or a key is taken exactly as given: never trimmed, folded or repaired, so text that storage would have to rewrite
// (a lone surrogate) is refused instead of naming something else.
//
// Bounds. A project (and work with no project) holds a bounded number of active workstreams. Archived ones, and
// other projects', don't count: none is ever deleted, so archiving is how the owner makes room.
//
// Concurrency. Every committed change takes the next organization revision. A write names the revision the owner was
// looking at, and is checked with every record it touches inside one write transaction: against any other revision
// it is refused whole. Open pages are told after the commit, never before. Asking for what already holds writes
// nothing and tells no one. Editing a task takes no organization revision, so a write that places or clears a task
// also names the task's revision on the board the owner was looking at, and is refused whole when the task is at any
// other now: a write prepared before a task went to another project and back never lands. That revision is a
// condition of the write only. It is no part of the task's key, and it is not stored apart from the placement's own.
//
// Not in this increment: worktree bindings, automatic matches, checkout observation, browser import, and the pages.
import { randomUUID } from "node:crypto";
import {
  TASK_SCHEMA,
  TASK_SCHEMAS_READ,
  WORKSTREAMS_SCHEMA,
  type SessionChoiceView,
  type SessionTarget,
  type TaskPlacementView,
  type WorkstreamsChange,
  type WorkstreamsSnapshot,
  type WorkstreamView,
} from "./api-types.ts";
import type { Db } from "./db.ts";
import { AuditLog } from "./messaging/audit.ts";
import type { Integrations } from "./messaging/integration.ts";
import type { Projects } from "./messaging/projects.ts";
import type { OwnerLookup } from "./session-hierarchy.ts";
// One constant only: how long a project id and a task id may be. No decision is imported.
import { TASK_LIMITS } from "./working-state.ts";

export { WORKSTREAMS_SCHEMA };

export const WORKSTREAM_LIMITS = {
  /**
   * Active workstreams in one project, or among work with no project. Archived ones and other projects' don't
   * count, so no project is ever closed to new workstreams for good. It is also the longest order a reorder names.
   */
  workstreams: 500,
  /** Characters in a workstream's name, and in a milestone's. */
  name: 80,
  milestone: 80,
  /** Tasks, or sessions, in one move. */
  batch: 200,
  /** Characters in a workstream id, and in a session key. */
  id: 64,
  session: 300,
};

/**
 * A refusal: nothing was written. `code` says why. `invalid` is a request that could never be applied; `stale` is a
 * write against another revision; every other code is a conflict with the ledger as it is now.
 */
export class WorkstreamError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

const invalid = (message: string) => new WorkstreamError("invalid", message);

/** Where the engine has a session now: at the top, under another session, or not known (which is never taken for top). */
export type SessionStanding = "top" | "subordinate" | "unknown";

export interface WorkstreamDeps {
  /**
   * Strict project resolution (src/messaging/projects.ts): a project id the owner names is accepted only when it
   * resolves to itself, now. A folder inside a project, a folder that is gone and a display fallback are not ids.
   */
  projects: Pick<Projects, "contactProject">;
  /** A session's standing now, by its key. Read inside the write that depends on it. */
  sessions: (key: string) => SessionStanding;
  /** Called once after a committed change, never before the commit and never for a refused or unchanged write. */
  onChange?: () => void;
  clock?: () => number;
}

/**
 * A session's standing as the engine records it, the same for every provider. A session in the ledger is top-level
 * when the session hierarchy says it has no owner; one whose agent hasn't said yet is unknown. Nothing is read from
 * a title, a folder or the page's own preferences, so a session the owner archived on one device stays eligible.
 *
 * The hierarchy is asked first, for every key, and what it says is final: a session it reports subordinate, or can't
 * place, is never made top by any listing. That holds for a record the ledger keeps without listing it (no
 * `updated_at`: usage or a hierarchy report came before the session itself).
 *
 * A session the ledger doesn't list is known only when its own integration lists it, once, as exactly this session:
 * the same integration, the same full key and the same non-empty session id. A row that claims the key or the id but
 * differs in any of the three is no evidence, and makes the answer unknown, as do two rows for one session.
 */
export function sessionStanding(db: Db, ownerOf: OwnerLookup, integrations?: Pick<Integrations, "get">): (key: string) => SessionStanding {
  const recorded = db.prepare("SELECT agent, session_id, updated_at FROM sessions WHERE key = ?");
  return (key) => {
    // The key as given, compared whole: one that storage would rewrite names no session.
    if (typeof key !== "string" || !key.isWellFormed()) return "unknown";
    const at = key.indexOf(":");
    if (at <= 0 || at === key.length - 1) return "unknown";
    const [agent, id] = [key.slice(0, at), key.slice(at + 1)];
    try {
      const row = recorded.get(key) as { agent: string; session_id: string; updated_at: number | null } | undefined;
      if (row && (row.agent !== agent || row.session_id !== id)) return "unknown";
      const owner = ownerOf(agent, id);
      if (typeof owner === "string") return "subordinate";
      if (owner !== undefined) return "unknown";
      // The ledger lists it itself.
      if (row && row.updated_at != null) return "top";
      const claims = (integrations?.get(agent)?.workbench?.list?.(2, id) ?? []).filter((s) => s.key === key || (s.agent === agent && s.sessionId === id));
      if (claims.length !== 1) return "unknown";
      const [only] = claims;
      if (only.agent !== agent || only.key !== key || only.sessionId !== id) return "unknown";
      return only.parentKey === undefined ? "top" : "subordinate";
    } catch {
      return "unknown";
    }
  };
}

// ---- storage ----

/** A stored task body's project, as SQL: '' for none, NULL for a schema this Agent Connector doesn't read. */
const projectSql = (row: string) => {
  const of = (schema: string) => (schema === TASK_SCHEMA ? `coalesce(json_extract(${row}.body, '$.project'), '')` : "''");
  return `CASE ${row}.schema ${TASK_SCHEMAS_READ.map((s) => `WHEN '${s}' THEN ${of(s)}`).join(" ")} END`;
};

/**
 * Whether placement `p` applies to its task `t` as it is now (`t` may be missing): the same task, of a schema that
 * can be read, in the placement's project, with no revision since the placement in any other project. A revision
 * whose project can't be read counts as another project.
 */
const APPLIES = `(
    t.created_at IS p.task_created_at AND t.revision >= p.task_revision AND ${projectSql("t")} IS p.project
    AND NOT EXISTS (
      SELECT 1 FROM work_task_history h WHERE h.task = p.task AND h.revision > p.task_revision AND ${projectSql("h")} IS NOT p.project
    )
  )`;

const STREAM = "id, project, name, position, state, revision, created_at AS createdAt, updated_at AS updatedAt, archived_at AS archivedAt";

const SQL = {
  streams: `SELECT ${STREAM} FROM workstreams ORDER BY project, state, position, id`,
  stream: `SELECT ${STREAM} FROM workstreams WHERE id = ?`,
  active: "SELECT id, position FROM workstreams WHERE project = ? AND state = 'active' ORDER BY position",
  activeCount: "SELECT count(*) AS n FROM workstreams WHERE project = ? AND state = 'active'",
  named: "SELECT 1 FROM workstreams WHERE project = ? AND name = ? AND state = 'active'",
  create: `
    INSERT INTO workstreams(id, project, name, position, state, revision, created_at, updated_at)
    VALUES (?, ?, ?, ?, 'active', ?, ?, ?)`,
  rename: "UPDATE workstreams SET name = ?, revision = ?, updated_at = ? WHERE id = ?",
  // Two steps, so no two active workstreams of a project hold one position on the way.
  lift: "UPDATE workstreams SET position = -position WHERE project = ? AND state = 'active'",
  move: "UPDATE workstreams SET position = ?, revision = coalesce(?, revision), updated_at = coalesce(?, updated_at) WHERE id = ?",
  archive: "UPDATE workstreams SET state = 'archived', archived_at = ?, revision = ?, updated_at = ? WHERE id = ?",
  restore: `
    UPDATE workstreams SET state = 'active', archived_at = NULL, name = ?, position = ?, revision = ?, updated_at = ?
    WHERE id = ?`,
  // The owner's newest row for each placement key that isn't a clearing.
  placements: `
    SELECT p.project, p.task, p.task_created_at AS createdAt, p.workstream, p.milestone, p.at, ${APPLIES} AS applies
    FROM workstream_task_placements p LEFT JOIN work_tasks t ON t.id = p.task
    WHERE p.workstream IS NOT NULL
      AND p.seq IN (SELECT max(seq) FROM workstream_task_placements GROUP BY project, task, task_created_at)
    ORDER BY p.project, p.task, p.task_created_at`,
  placement: `
    SELECT p.workstream, p.milestone, ${APPLIES} AS applies
    FROM workstream_task_placements p LEFT JOIN work_tasks t ON t.id = p.task
    WHERE p.project = ? AND p.task = ? AND p.task_created_at = ? ORDER BY p.seq DESC LIMIT 1`,
  place: `
    INSERT INTO workstream_task_placements(project, task, task_created_at, task_revision, workstream, milestone, revision, at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  task: `SELECT t.revision, t.created_at AS createdAt, ${projectSql("t")} AS project FROM work_tasks t WHERE t.id = ?`,
  // The owner's newest row for each session that isn't a clearing.
  choices: `
    SELECT session, target, workstream, project, at FROM workstream_session_choices
    WHERE target <> 'automatic' AND seq IN (SELECT max(seq) FROM workstream_session_choices GROUP BY session)
    ORDER BY session`,
  choice: "SELECT session, target, workstream, project, at FROM workstream_session_choices WHERE session = ? ORDER BY seq DESC LIMIT 1",
  choose: "INSERT INTO workstream_session_choices(session, target, workstream, project, revision, at) VALUES (?, ?, ?, ?, ?, ?)",
};

interface PlacementRow extends Omit<TaskPlacementView, "applies"> {
  applies: number;
}

interface ChoiceRow {
  session: string;
  target: SessionTarget["kind"] | "automatic";
  workstream: string | null;
  project: string | null;
  at: number;
}

interface TaskRow {
  revision: number;
  createdAt: number;
  /** Null when the stored record is of a schema that can't be read. */
  project: string | null;
}

// ---- what a request asks for, checked on its own ----

/** The fields each action takes, besides `action` and `expectedRevision`. Any other field is refused. */
const ACTIONS: Record<string, readonly string[]> = {
  create: ["project", "name"],
  rename: ["workstream", "name"],
  reorder: ["project", "order"],
  archive: ["workstream"],
  restore: ["workstream", "name"],
  "place-tasks": ["tasks", "workstream", "milestone"],
  "place-sessions": ["sessions", "target"],
};

const NOT_A_PROJECT = "That isn't a project Agent Connector places folders in now. Name the project's own folder, exactly as the board shows it.";
const TOO_MANY = `A project holds at most ${WORKSTREAM_LIMITS.workstreams} active workstreams. Archive one to make room.`;
const ORDER_MISMATCH = "The order must name each of the project's active workstreams once. Reload them and try again.";
const TASK_KEY = "A task is named by its project, id and createdAt, with the expectedTaskRevision the board showed for it.";
const TASK_REVISION = "expectedTaskRevision is required for each task: its revision on the board you were looking at.";
const TARGET = "target must be a workstream, a project's general group, unassigned or automatic.";

// biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what's refused
const CONTROL = /[\u0000-\u001f\u007f]/;

const isObject = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);

/** One line of the owner's text: trimmed, not empty, bounded, and storable exactly as written. */
function label(value: unknown, field: string, max: number): string {
  if (typeof value !== "string") throw invalid(`${field} must be text.`);
  const text = value.trim();
  if (!text) throw invalid(`${field} is required.`);
  if (text.length > max) throw invalid(`${field} is longer than ${max} characters.`);
  if (CONTROL.test(text) || !text.isWellFormed()) throw invalid(`${field} must be one line of plain text.`);
  return text;
}

/**
 * An id exactly as given: never trimmed, folded or repaired, so it can only name the record it is. Text that isn't
 * well-formed Unicode is refused: storage would rewrite it, and two different ids would then name one record.
 */
function ident(value: unknown, field: string, max = WORKSTREAM_LIMITS.id): string {
  const ok = typeof value === "string" && !!value && value.length <= max && !CONTROL.test(value) && value.isWellFormed();
  if (!ok) throw invalid(`${field} is required.`);
  return value as string;
}

/** A project scope exactly as given, never resolved to another: null (or '') is work with no project. */
function scope(value: unknown): string {
  if (value === null || value === "") return "";
  const ok = typeof value === "string" && !!value.trim() && value.length <= TASK_LIMITS.project && !CONTROL.test(value) && value.isWellFormed();
  if (!ok) throw invalid("project must be a project id, or null for work with no project.");
  return value as string;
}

/** A batch of distinct subjects: one named twice makes the whole request ambiguous, and is refused. */
function batch<T>(value: unknown, field: string, max: number, each: (item: unknown) => T, key: (item: T) => string): T[] {
  if (!Array.isArray(value) || value.length === 0) throw invalid(`${field} must list at least one.`);
  if (value.length > max) throw invalid(`${field} holds at most ${max}.`);
  const items = value.map(each);
  if (new Set(items.map(key)).size !== items.length) throw invalid(`${field} names one twice.`);
  return items;
}

type TaskKey = { project: string; id: string; createdAt: number };

const TASK_FIELDS = ["project", "id", "createdAt", "expectedTaskRevision"];

/**
 * A task as a `place-tasks` write names it: its key, and the task revision the write was prepared against. A task's
 * revisions start at 1. One that is absent or malformed is refused, never read as whatever the task is at now.
 */
function taskSubject(value: unknown): TaskKey & { expectedTaskRevision: number } {
  const key = isObject(value) ? value : {};
  const named = Object.keys(key).every((k) => TASK_FIELDS.includes(k)) && Number.isSafeInteger(key.createdAt);
  if (!named) throw invalid(TASK_KEY);
  const expectedTaskRevision = key.expectedTaskRevision;
  if (!Number.isSafeInteger(expectedTaskRevision) || (expectedTaskRevision as number) < 1) throw invalid(TASK_REVISION);
  return {
    project: scope(key.project),
    id: ident(key.id, "tasks.id", TASK_LIMITS.id),
    createdAt: key.createdAt as number,
    expectedTaskRevision: expectedTaskRevision as number,
  };
}

const sessionKey = (value: unknown) => ident(value, "sessions", WORKSTREAM_LIMITS.session);

type Target = SessionTarget | { kind: "automatic" };

function target(value: unknown): Target {
  const t = isObject(value) ? value : {};
  const only = (...fields: string[]) => Object.keys(t).every((k) => k === "kind" || fields.includes(k));
  if (t.kind === "workstream" && only("workstream")) return { kind: "workstream", workstream: ident(t.workstream, "target.workstream") };
  if (t.kind === "general" && only("project")) {
    const project = scope(t.project);
    if (!project) throw invalid("A project's General group needs its project. A session with no project goes to Unassigned.");
    return { kind: "general", project };
  }
  if (t.kind === "unassigned" && only()) return { kind: "unassigned" };
  if (t.kind === "automatic" && only()) return { kind: "automatic" };
  throw invalid(TARGET);
}

function chosen(r: ChoiceRow): SessionTarget {
  if (r.target === "workstream") return { kind: "workstream", workstream: r.workstream as string };
  if (r.target === "general") return { kind: "general", project: r.project as string };
  return { kind: "unassigned" };
}

const choiceView = (r: ChoiceRow, applies: boolean): SessionChoiceView => ({ session: r.session, target: chosen(r), at: r.at, applies });

/** `saved` when no active workstream holds it, else the nearest position none holds: the one after before the one before. */
function nearestFree(saved: number, taken: number[]): number {
  const held = new Set(taken);
  for (let d = 0; ; d++) {
    if (!held.has(saved + d)) return saved + d;
    if (saved - d >= 1 && !held.has(saved - d)) return saved - d;
  }
}

const counted = (n: number, noun: string) => `${n} ${noun}${n === 1 ? "" : "s"}`;

/** What a committed change is recorded as: its subject, a count for a batch, and the workstream a create made. */
type Done = { subject: string | null; note?: string; workstream?: string } | null;
/** A change, made inside the write transaction at the revision it takes. Null: what was asked already holds. */
type Change = (revision: number, at: number) => Done;

type Param = string | number | null;

/** The owner's workstreams, task placements and session choices. Only the owner's routes write them. */
export class Workstreams {
  private readonly db: Db;
  private readonly deps: WorkstreamDeps;
  private readonly audit: AuditLog;
  private readonly clock: () => number;

  constructor(db: Db, deps: WorkstreamDeps) {
    this.db = db;
    this.deps = deps;
    this.audit = new AuditLog(db);
    this.clock = deps.clock ?? Date.now;
  }

  /** The organization as the ledger holds it now, read as one consistent view. */
  snapshot(): WorkstreamsSnapshot {
    this.db.exec("BEGIN");
    try {
      const view = this.view();
      this.db.exec("COMMIT");
      return view;
    } catch (error) {
      if (this.db.isTransaction) this.db.exec("ROLLBACK");
      throw error;
    }
  }

  /**
   * Applies one owner action, whole or not at all. The request is checked on its own first. Then, in one write
   * transaction, the revision it names is compared with the ledger's, and every workstream, task and session it
   * touches is read again as it is now. A refusal writes nothing. A committed change takes the next revision, is
   * recorded as the owner's act without any of the owner's text, and is announced once the transaction has committed.
   */
  apply(raw: unknown): WorkstreamsChange {
    if (!isObject(raw)) throw invalid("An action must be an object.");
    const { action, expectedRevision, ...fields } = raw;
    if (typeof action !== "string" || !Object.hasOwn(ACTIONS, action)) throw invalid("Unsupported workstream action.");
    for (const field of Object.keys(fields)) if (!ACTIONS[action].includes(field)) throw invalid(`Unknown field for ${action}: ${field}.`);
    if (!Number.isSafeInteger(expectedRevision) || (expectedRevision as number) < 0)
      throw invalid("expectedRevision is required: the revision of the snapshot you were looking at.");
    const change = this.plan(action, fields);
    const at = this.clock();
    let result: WorkstreamsChange;
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const revision = this.one<{ revision: number }>("SELECT revision FROM workstream_revision")!.revision;
      if (revision !== expectedRevision)
        throw new WorkstreamError("stale", `The organization changed since you loaded it (it is at revision ${revision}). Reload it and try again.`);
      const done = change(revision + 1, at);
      if (done) {
        this.run("UPDATE workstream_revision SET revision = ?", revision + 1);
        this.audit.record({ kind: "user" }, `workstream-${action}`, done.subject, `revision ${revision + 1}`, done.note ?? null, at);
      }
      result = { changed: !!done, ...(done?.workstream && { workstream: done.workstream }), snapshot: this.view() };
      this.db.exec("COMMIT");
    } catch (error) {
      if (this.db.isTransaction) this.db.exec("ROLLBACK");
      throw error;
    }
    if (result.changed) this.deps.onChange?.();
    return result;
  }

  /** Checks what an action asks for on its own, and returns the change to make inside the write transaction. */
  private plan(action: string, a: Record<string, unknown>): Change {
    switch (action) {
      case "create": {
        const project = scope(a.project);
        const name = label(a.name, "name", WORKSTREAM_LIMITS.name);
        return (revision, at) => {
          if (project && !this.real(project)) throw new WorkstreamError("unknown-project", NOT_A_PROJECT);
          this.roomFor(project);
          this.nameFree(project, name);
          const id = randomUUID();
          // After the project's last active workstream. An archived one's saved position is not held for it.
          this.run(SQL.create, id, project, name, Math.max(0, ...this.positions(project)) + 1, revision, at, at);
          return { subject: id, workstream: id };
        };
      }
      case "rename": {
        const id = ident(a.workstream, "workstream");
        const name = label(a.name, "name", WORKSTREAM_LIMITS.name);
        return (revision, at) => {
          const stream = this.active(id);
          if (stream.name === name) return null;
          this.nameFree(stream.project, name);
          this.run(SQL.rename, name, revision, at, id);
          return { subject: id };
        };
      }
      case "reorder": {
        const project = scope(a.project);
        const order = batch(
          a.order,
          "order",
          WORKSTREAM_LIMITS.workstreams,
          (v) => ident(v, "order"),
          (v) => v,
        );
        return (revision, at) => {
          const active = this.all<{ id: string; position: number }>(SQL.active, project);
          // `order` names no id twice, so the same length and every active one named is each of them once.
          const named = new Set(order);
          const complete = active.length === order.length && active.every((s) => named.has(s.id));
          if (!complete) throw new WorkstreamError("order-mismatch", ORDER_MISMATCH);
          if (active.every((s, i) => s.id === order[i])) return null;
          const before = new Map(active.map((s) => [s.id, s.position]));
          this.run(SQL.lift, project);
          for (const [i, id] of order.entries()) {
            const moved = before.get(id) !== i + 1;
            this.run(SQL.move, i + 1, moved ? revision : null, moved ? at : null, id);
          }
          return { subject: project || null, note: counted(order.length, "workstream") };
        };
      }
      case "archive": {
        const id = ident(a.workstream, "workstream");
        return (revision, at) => {
          this.active(id);
          // Its position, its tasks and its sessions stay as they are, to be read under Archived and restored.
          this.run(SQL.archive, at, revision, at, id);
          return { subject: id };
        };
      }
      case "restore": {
        const id = ident(a.workstream, "workstream");
        const renamed = a.name === undefined ? null : label(a.name, "name", WORKSTREAM_LIMITS.name);
        return (revision, at) => {
          const stream = this.stream(id);
          if (stream.state !== "archived") throw new WorkstreamError("not-archived", `"${stream.name}" isn't archived.`);
          const name = renamed ?? stream.name;
          // It becomes active again, so it needs room among its project's active workstreams, as a new one does.
          this.roomFor(stream.project);
          // A taken name is never resolved here: the owner restores under another.
          this.nameFree(stream.project, name);
          this.run(SQL.restore, name, nearestFree(stream.position, this.positions(stream.project)), revision, at, id);
          return { subject: id };
        };
      }
      case "place-tasks": {
        // One task is one key, whatever revision it is named with: the same key at two revisions is named twice.
        const keys = batch(a.tasks, "tasks", WORKSTREAM_LIMITS.batch, taskSubject, (k) => JSON.stringify([k.project, k.id, k.createdAt]));
        const to = a.workstream === null ? null : ident(a.workstream, "workstream");
        const milestone = a.milestone === undefined || a.milestone === "" ? "" : label(a.milestone, "milestone", WORKSTREAM_LIMITS.milestone);
        if (to === null && milestone) throw invalid("A milestone needs a workstream.");
        return (revision, at) => {
          const stream = to === null ? null : this.active(to);
          let moved = 0;
          for (const key of keys) {
            const task = this.one<TaskRow>(SQL.task, key.id);
            if (!task || task.project === null) throw new WorkstreamError("unknown-task", `Task ${key.id} doesn't exist.`);
            // The task the owner was looking at: the same record, in the same project, at the same revision. This is
            // checked to place and to clear alike, before anything is compared with the placement the ledger holds.
            if (task.createdAt !== key.createdAt || task.project !== key.project || task.revision !== key.expectedTaskRevision)
              throw new WorkstreamError("task-changed", `Task ${key.id} was edited or replaced since you loaded it. Reload it and try again.`);
            if (stream && stream.project !== task.project)
              throw new WorkstreamError("other-project", `Task ${key.id} isn't in the project of "${stream.name}". A task stays in its own project.`);
            const now = this.placement(key);
            if (now ? now.workstream === to && now.milestone === milestone : to === null) continue;
            this.run(SQL.place, key.project, key.id, key.createdAt, task.revision, to, milestone, revision, at);
            moved++;
          }
          return moved ? { subject: to, note: counted(moved, "task") } : null;
        };
      }
      case "place-sessions": {
        const sessions = batch(a.sessions, "sessions", WORKSTREAM_LIMITS.batch, sessionKey, (v) => v);
        const to = target(a.target);
        return (revision, at) => {
          if (to.kind === "workstream") this.active(to.workstream);
          if (to.kind === "general" && !this.real(to.project)) throw new WorkstreamError("unknown-project", NOT_A_PROJECT);
          const workstream = to.kind === "workstream" ? to.workstream : null;
          const project = to.kind === "general" ? to.project : null;
          let moved = 0;
          for (const session of sessions) {
            const now = this.one<ChoiceRow>(SQL.choice, session);
            // A new choice is a top session's only. Clearing a choice the ledger holds only takes away, so it is
            // allowed for a session that has since been found to be subordinate, or is no longer known.
            if (to.kind !== "automatic" || !now || now.target === "automatic") this.top(session);
            const same = now ? now.target === to.kind && now.workstream === workstream && now.project === project : to.kind === "automatic";
            if (same) continue;
            this.run(SQL.choose, session, to.kind, workstream, project, revision, at);
            moved++;
          }
          return moved ? { subject: workstream ?? project, note: `${to.kind}: ${counted(moved, "session")}` } : null;
        };
      }
      default:
        throw invalid("Unsupported workstream action.");
    }
  }

  private view(): WorkstreamsSnapshot {
    return {
      schema: WORKSTREAMS_SCHEMA,
      revision: this.one<{ revision: number }>("SELECT revision FROM workstream_revision")!.revision,
      workstreams: this.all<WorkstreamView>(SQL.streams).map((r) => ({ ...r })),
      tasks: this.all<PlacementRow>(SQL.placements).map((r) => ({ ...r, applies: !!r.applies })),
      sessions: this.all<ChoiceRow>(SQL.choices).map((r) => choiceView(r, this.deps.sessions(r.session) === "top")),
    };
  }

  private stream(id: string): WorkstreamView {
    const stream = this.one<WorkstreamView>(SQL.stream, id);
    if (!stream) throw new WorkstreamError("unknown-workstream", "That workstream doesn't exist.");
    return stream;
  }

  /** A workstream that can be changed and placed in: an archived one is only read, moved out of, or restored. */
  private active(id: string): WorkstreamView {
    const stream = this.stream(id);
    if (stream.state !== "active") throw new WorkstreamError("archived", `"${stream.name}" is archived. Restore it first.`);
    return stream;
  }

  /** The positions the project's active workstreams hold. */
  private positions(project: string): number[] {
    return this.all<{ position: number }>(SQL.active, project).map((s) => s.position);
  }

  /**
   * Refuses one more active workstream in a full project. Only that project's active ones are counted, inside the
   * write that adds one: archived ones and other projects' never close a project to a create or a restore.
   */
  private roomFor(project: string) {
    const active = this.one<{ n: number }>(SQL.activeCount, project)!.n;
    if (active >= WORKSTREAM_LIMITS.workstreams) throw new WorkstreamError("limit", TOO_MANY);
  }

  /** Names are compared exactly as written, among a project's active workstreams. */
  private nameFree(project: string, name: string) {
    if (this.one(SQL.named, project, name))
      throw new WorkstreamError("name-taken", `An active workstream in this project is already named "${name}". Choose another name.`);
  }

  /** Whether `project` is exactly a project the engine places folders in now: it resolves, strictly, to itself. */
  private real(project: string): boolean {
    return this.deps.projects.contactProject(project)?.id === project;
  }

  /** The owner's placement of a key as it applies now, or null: none, cleared, or made before the task left the project. */
  private placement(key: TaskKey): { workstream: string; milestone: string } | null {
    const row = this.one<{ workstream: string | null; milestone: string; applies: number }>(SQL.placement, key.project, key.id, key.createdAt);
    return row?.applies && row.workstream !== null ? { workstream: row.workstream, milestone: row.milestone } : null;
  }

  /** Refuses a session the engine doesn't know as top-level now. Never guessed: unknown is refused like subordinate. */
  private top(session: string) {
    const standing = this.deps.sessions(session);
    if (standing === "subordinate")
      throw new WorkstreamError("subordinate-session", `${session} works for another session and is shown with it. Only a top session can be moved.`);
    if (standing !== "top") throw new WorkstreamError("unknown-session", `${session} isn't a session the engine knows as a top session now.`);
  }

  private one<T = unknown>(sql: string, ...params: Param[]): T | undefined {
    return this.db.prepare(sql).get(...params) as unknown as T | undefined;
  }

  private all<T>(sql: string, ...params: Param[]): T[] {
    return this.db.prepare(sql).all(...params) as unknown as T[];
  }

  private run(sql: string, ...params: Param[]) {
    this.db.prepare(sql).run(...params);
  }
}
