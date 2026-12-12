// Guidelines (docs/working-state-teams.md §8): the owner's advice to the agents working in one project, in the owner's
// own words. They are kept apart from policy on purpose. Policy is what the engine enforces at every write: a
// project's Off, Ask or Allow setting, its acceptance policy and its limits. Guidelines are text an agent may read.
// They authorize nothing, and nothing that authorizes or decides reads them: the claiming and task-record modules
// never import this one, and a test fails if that changes (test/working-guidelines.test.ts).
//
// One text per project, in versions. A save makes the next version; a number is never reused, and a version's text
// never changes (storage enforces both: migration 21). Only the owner saves, from the workbench, naming the version
// they were looking at. An agent is given its own project's current version by get_guidelines
// (src/working-guidelines-tools.ts), under the checks of any read: the call's grant still current, the session's
// access not revoked, and its placement read now. Each version records when it was first and last served to an
// agent: served, never read, and nothing per session.
//
// A stored row is checked when it is read, not trusted: one of another schema, or whose text is over the limit or not
// of its recorded length, is served to no agent, and the owner is shown that version as unreadable.
import type { Db } from "./db.ts";
import {
  GUIDELINES_MAX_CHARS,
  GUIDELINES_SCHEMA,
  type GuidelinesProjectSummary,
  type GuidelinesVersionSummary,
  type GuidelinesVersionView,
  type GuidelinesView,
} from "./api-types.ts";
import { AuditLog } from "./messaging/audit.ts";
import type { AgentSessionPrincipal } from "./messaging/principal.ts";
// Two constants only: how long unlinked records are kept, and how long a project id may be. No decision is imported.
import { UNLINKED_RETENTION_MS } from "./working-claims.ts";
import { TASK_LIMITS } from "./working-state.ts";

export { GUIDELINES_MAX_CHARS, GUIDELINES_SCHEMA };

/** How many of a project's versions the owner's view lists. */
const VERSIONS_LISTED = 50;

/**
 * How exactly "last served" is kept: to the minute. A version's first serving is always written, at its own time.
 * After that the time is written again only once the recorded one is this old, so an agent that reads often causes no
 * write for each read. The recorded last time is therefore a real serving, and the latest one happened at most this
 * long after it. The owner's page says so where it shows the time (web/src/guidelines-view.ts).
 */
export const SERVED_RESOLUTION_MS = 60_000;

/** A refusal: nothing was saved. `code` says why, for callers that tell refusals apart. */
export class GuidelinesError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

export interface GuidelinesDeps {
  /** Whether the session may act now: neither it nor its integration is revoked. */
  access: { check(principal: AgentSessionPrincipal, integration: string): { ok: true } | { ok: false; reason: string } };
  /** The project a session's folder is placed in now, by id, or null: the function the claims are given. Never cached. */
  projectOf: (workspace: string | null) => string | null;
  /** Called after a committed change the board should show at once: a save, a version's first serving, or versions removed. */
  onChange?: () => void;
  clock?: () => number;
}

/**
 * An agent's read, as the engine verified it: the session (its workspace as its integration reported it at this
 * call), the relay's integration, and whether the call's grant and access still hold.
 */
export interface GuidelinesReader {
  principal: AgentSessionPrincipal;
  integration: string;
  current?: () => boolean;
}

/** What an agent is given. `text` is the owner's words as data. Every field is null for a caller with no project. */
export interface ServedGuidelines {
  schema: typeof GUIDELINES_SCHEMA;
  /** The caller's own project, by id. */
  project: string | null;
  /** Null when the owner has saved no guidelines for the project. */
  version: number | null;
  /** Exactly as the owner saved it. Empty means the owner gives no guidance now. */
  text: string | null;
  writtenAt: string | null;
}

interface Row {
  project: string;
  version: number;
  schema: string;
  text: string;
  chars: number;
  created_at: number;
  first_served_at: number | null;
  last_served_at: number | null;
}

const COLUMNS = "project, version, schema, text, chars, created_at, first_served_at, last_served_at";

/**
 * Whether a stored row is a version this Agent Connector wrote: its schema, and a text within the limit and of the
 * length recorded with it. Storage keeps a row from changing, but a row written some other way was never checked.
 */
const readable = (r: Row) => r.schema === GUIDELINES_SCHEMA && typeof r.text === "string" && r.chars <= GUIDELINES_MAX_CHARS && r.text.length === r.chars;

const viewOf = (r: Row): GuidelinesVersionView => ({
  version: r.version,
  text: readable(r) ? r.text : "",
  createdAt: r.created_at,
  firstServedAt: r.first_served_at,
  lastServedAt: r.last_served_at,
  ...(!readable(r) && { unreadable: true as const }),
});

const summaryOf = (r: Row): GuidelinesVersionSummary => ({
  version: r.version,
  createdAt: r.created_at,
  length: r.chars,
  ...(!readable(r) && { unreadable: true as const }),
});

/** A project's current version as the list reads it: no text, only two measures of it that SQLite takes in place. */
interface ListedRow extends Omit<Row, "text"> {
  /** The text's size in bytes. */
  bytes: number;
  /** Its characters as SQLite counts them (up to a NUL, and one for a character pair); null when it is too big to count. */
  points: number | null;
}

/**
 * The list's check of a stored row, made without loading its text: its schema, a recorded length within the limit,
 * and a text whose size is one a text of that length can have (at least a byte and at most three for each character
 * the limit counts, and no more characters than recorded). Every version this Agent Connector wrote passes. It is not
 * the exact comparison: that needs the text, and is made wherever the text is read (`readable`, in view and serve).
 */
const plausible = (r: ListedRow) =>
  r.schema === GUIDELINES_SCHEMA && r.chars <= GUIDELINES_MAX_CHARS && r.bytes >= r.chars && r.bytes <= 3 * r.chars && r.points !== null && r.points <= r.chars;

/** A project's id exactly as the board gave it: checked, never trimmed and never resolved again. */
function projectId(project: unknown): string {
  if (typeof project !== "string" || !project.trim() || project.length > TASK_LIMITS.project) throw new GuidelinesError("invalid", "A project is required.");
  return project;
}

export class WorkGuidelines {
  private readonly db: Db;
  private readonly deps: GuidelinesDeps;
  private readonly audit: AuditLog;
  private readonly clock: () => number;
  /** Set when a transaction commits a change the board shows. */
  private changed = false;

  constructor(db: Db, deps: GuidelinesDeps) {
    this.db = db;
    this.deps = deps;
    this.audit = new AuditLog(db);
    this.clock = deps.clock ?? Date.now;
  }

  // ---- the owner ----

  /** A project's guidelines for the owner: the current version, and the newest versions kept, without their text. */
  view(project: unknown): GuidelinesView {
    const id = projectId(project);
    const versions = this.db
      .prepare(`SELECT ${COLUMNS} FROM work_guidelines WHERE project = ? ORDER BY version DESC LIMIT ?`)
      .all(id, VERSIONS_LISTED) as unknown as Row[];
    return { schema: GUIDELINES_SCHEMA, project: id, current: versions.length ? viewOf(versions[0]) : null, versions: versions.map(summaryOf) };
  }

  /**
   * Every project that has guidelines saved, with its current version and no text: what the board lists, so a
   * project's guidelines stay reachable when it has no task left. In project order. The board reads this at every
   * change, so no text is loaded: each project's newest version is found by its key, and its text is only measured.
   */
  projects(): GuidelinesProjectSummary[] {
    const rows = this.db
      .prepare(
        `SELECT g.project, g.version, g.schema, g.chars, g.created_at, g.first_served_at, g.last_served_at,
                octet_length(g.text) AS bytes, CASE WHEN octet_length(g.text) <= ? THEN length(g.text) END AS points
         FROM (SELECT project, max(version) AS version FROM work_guidelines GROUP BY project) AS newest
         JOIN work_guidelines AS g ON g.project = newest.project AND g.version = newest.version
         ORDER BY g.project`,
      )
      .all(3 * GUIDELINES_MAX_CHARS) as unknown as ListedRow[];
    return rows.map((r) => ({
      project: r.project,
      version: r.version,
      createdAt: r.created_at,
      length: r.chars,
      firstServedAt: r.first_served_at,
      lastServedAt: r.last_served_at,
      ...(!plausible(r) && { unreadable: true as const }),
    }));
  }

  /**
   * The owner saves a project's guidelines as its next version. `expectedVersion` is the version the owner was
   * looking at, or 0 when there was none: a save against any other is refused, so one edit never silently replaces
   * another. The text is stored exactly as given. An empty text is a version too: it says there is no guidance now,
   * and the history shows when that began. The save is recorded as the owner's act; its text is never copied there.
   */
  save(project: unknown, text: unknown, expectedVersion: unknown): GuidelinesVersionView {
    const id = projectId(project);
    if (typeof text !== "string") throw new GuidelinesError("invalid", "Guidelines are text.");
    if (text.length > GUIDELINES_MAX_CHARS)
      throw new GuidelinesError("too-long", `Guidelines are at most ${GUIDELINES_MAX_CHARS} characters. This text has ${text.length}.`);
    // A lone half of a character pair can't be stored as it is, and a version must read back exactly as saved.
    if (!text.isWellFormed()) throw new GuidelinesError("invalid", "The text has a broken character that can't be saved as written. Remove it and try again.");
    if (!Number.isSafeInteger(expectedVersion) || (expectedVersion as number) < 0)
      throw new GuidelinesError("invalid", "expectedVersion is required: the version you were looking at, or 0 when there was none.");
    const at = this.clock();
    return this.tx(() => {
      const current = this.currentRow(id)?.version ?? 0;
      if (current !== expectedVersion)
        throw new GuidelinesError(
          "stale",
          `These guidelines changed since you opened them (${current ? `they are at version ${current}` : "none are saved"}). Reload them and try again.`,
        );
      const version = current + 1;
      this.db
        .prepare("INSERT INTO work_guidelines(project, version, schema, text, chars, created_at) VALUES (?, ?, ?, ?, ?, ?)")
        .run(id, version, GUIDELINES_SCHEMA, text, text.length, at);
      this.audit.record({ kind: "user" }, "work-guidelines-save", id, `version ${version}`, null, at);
      this.changed = true;
      return viewOf(this.currentRow(id) as Row);
    });
  }

  // ---- agents ----

  /**
   * The number of the version get_guidelines would serve for a project, or null when there is none: nothing saved, or
   * a current version that can't be read. A plain read: it serves nothing.
   */
  currentVersion(project: string): number | null {
    const row = this.currentRow(project);
    return row && readable(row) ? row.version : null;
  }

  /**
   * The caller's own project's current guidelines, and nothing about any other project. The project is decided as
   * the claims decide it for list_tasks: the call's grant still current, the session's access not revoked, and its
   * placement read once, now. A caller for whom any of these fails gets the empty answer, as does one placed in no
   * project. A project with nothing saved, or whose current version can't be read, is answered with no version.
   *
   * The checks and the version are read in one read transaction: one consistent view, and no write lock. Serving a
   * version records when, in a write of its own, and only when there is something to record: its first serving, or a
   * latest one at least SERVED_RESOLUTION_MS after the one on record. This is a read: it is charged to no rate
   * budget, and writes no task event.
   *
   * The project's Off, Ask or Allow setting is not read here, on purpose. Off stops agents' writes: a session in a
   * project that is Off still lists its tasks (docs/working-state-claiming.md), and reads its guidelines the same
   * way, under the checks of any read: access and placement (docs/working-state-teams.md §8). Reading the setting
   * would also make this module depend on policy, for a decision policy doesn't make.
   */
  serve(reader: GuidelinesReader): ServedGuidelines {
    const at = this.clock();
    const { project, row } = this.read(() => {
      const allowed = (!reader.current || reader.current()) && this.deps.access.check(reader.principal, reader.integration).ok;
      const project = allowed ? this.deps.projectOf(reader.principal.workspace) : null;
      return { project, row: project ? this.currentRow(project) : undefined };
    });
    if (!project) return { schema: GUIDELINES_SCHEMA, project: null, version: null, text: null, writtenAt: null };
    if (!row || !readable(row)) return { schema: GUIDELINES_SCHEMA, project, version: null, text: null, writtenAt: null };
    if (row.last_served_at === null || at - row.last_served_at >= SERVED_RESOLUTION_MS) this.recordServed(project, row.version, at);
    return { schema: GUIDELINES_SCHEMA, project, version: row.version, text: row.text, writtenAt: new Date(row.created_at).toISOString() };
  }

  /** Writes that a version was served at `at`. A failure here fails the read: nothing is served unrecorded. */
  private recordServed(project: string, version: number, at: number) {
    this.tx(() => {
      const before = this.db.prepare("SELECT first_served_at FROM work_guidelines WHERE project = ? AND version = ?").get(project, version) as
        | { first_served_at: number | null }
        | undefined;
      if (!before) return; // removed since it was read: there is no record left to keep
      // The engine's clock may be set back: the first time stays, and the latest never moves earlier.
      this.db
        .prepare(
          `UPDATE work_guidelines SET first_served_at = coalesce(first_served_at, ?), last_served_at = max(coalesce(last_served_at, ?), ?)
           WHERE project = ? AND version = ?`,
        )
        .run(at, at, at, project, version);
      // The board hears of a version's first serving. A later one only moves a time the board reads when it next looks.
      if (before.first_served_at === null) this.changed = true;
    });
  }

  // ---- housekeeping ----

  /**
   * Removes earlier versions once they have been replaced for the retention time: a later version of the same
   * project was written that long ago. A project's current version has no later one, so it is never removed, however
   * old it is. Returns how many versions were removed.
   */
  sweep(): number {
    const cutoff = this.clock() - UNLINKED_RETENTION_MS;
    return this.tx(() => {
      const removed = Number(
        this.db
          .prepare(
            `DELETE FROM work_guidelines WHERE (project, version) IN (
               SELECT g.project, g.version FROM work_guidelines g
               WHERE EXISTS (SELECT 1 FROM work_guidelines n WHERE n.project = g.project AND n.version > g.version AND n.created_at <= ?))`,
          )
          .run(cutoff).changes,
      );
      if (removed) this.changed = true;
      return removed;
    });
  }

  /** A project's newest version as stored, readable or not. */
  private currentRow(project: string): Row | undefined {
    return this.db.prepare(`SELECT ${COLUMNS} FROM work_guidelines WHERE project = ? ORDER BY version DESC LIMIT 1`).get(project) as Row | undefined;
  }

  /** One read transaction: everything read inside is one consistent view of the ledger, and no write lock is taken. */
  private read<T>(fn: () => T): T {
    this.db.exec("BEGIN");
    try {
      const result = fn();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      if (this.db.isTransaction) this.db.exec("ROLLBACK");
      throw error;
    }
  }

  /** One write transaction; the board hears of it once it commits a change it shows. */
  private tx<T>(fn: () => T): T {
    this.changed = false;
    this.db.exec("BEGIN IMMEDIATE");
    let result: T;
    try {
      result = fn();
      this.db.exec("COMMIT");
    } catch (error) {
      if (this.db.isTransaction) this.db.exec("ROLLBACK");
      throw error;
    }
    if (this.changed) this.deps.onChange?.();
    return result;
  }
}
