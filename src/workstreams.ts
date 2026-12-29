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
// Checkouts, increment W2. The owner binds a verified Git checkout (src/workstream-checkouts.ts) to an active
// workstream of the checkout's own canonical project. Several checkouts may be bound to one workstream; a checkout
// has one active binding. A binding keeps its id. Each bind or rebind is a generation whose facts never change, and
// an unbind or a rebind retires it. Archiving a workstream suspends its bindings, and restoring it verifies each
// again: one whose checkout is gone, was replaced, or was bound elsewhere meanwhile stays inactive, with the reason.
// Bound elsewhere is any later binding of that root, under any id, whatever became of it since.
//
// A path used again. A checkout moved to a path keeps the creation time it had elsewhere, so that time alone never
// says a session recorded at the path was in it. The ledger's bindings of the root, under every id and in every
// state, are the path's history. A bind or a rebind takes up the newest one's lower bound only when that is the same
// checkout and no other was seen there since. Otherwise the new generation matches only sessions that began once the
// owner confirmed it, and a checkout that comes back is no exception. The engine's looks record another checkout
// seen at the root of the newest binding, be it active, suspended or retired, and only a new bind or rebind ends
// that. The owner can always place an earlier session with place-sessions.
//
// A path never bound. The looks keep one sighting of it: the first checkout verified there, and whether another was
// since. Its first binding goes back to the checkout's own creation only when that is the one checkout ever seen
// there. Otherwise it takes only what begins once the owner confirmed it, as above. Only what was verified counts: a
// path no look has verified has no history, and its first preview names the sessions it would place. A sighting is
// shown to no one, so keeping one takes no revision and tells no one.
//
// Seen aside. A preview writes nothing, nor does a refused write, but a checkout one of them verified was seen all
// the same. It is remembered here, counts at once, and is saved by the engine's next look. A stop before that look
// loses it.
//
// Confirming. A bind or a rebind is written only as the confirmation of its preview. The preview answers a
// fingerprint: a digest of the action, the revision, the workstream, the checkout's identity as verified, whether it
// is the only one seen at its path, and the binding as the ledger holds it. The write reads those facts again,
// itself, and is refused unless it names the same digest: a checkout replaced since the preview is never bound
// unseen, even when the first one is back. Nothing is stored for it, and it is no secret.
//
// Matches. A top session with no choice of the owner's and no match yet is matched to a binding's workstream when
// its recorded folder is verified, now, to be in exactly that checkout, with the identities the owner bound, and
// the session began no earlier than the binding generation's lower bound. Otherwise nothing is matched: not by the
// project alone, a title, a remote, a path used again, or the folder above one that is gone. A match is kept for
// good. A removed checkout, a restart, an archive, an unbind or a rebind never changes or removes one, and none is
// ever written over the owner's choice, which is always shown first. A record read later can show that a matched
// session began before its generation's lower bound: the match is kept as history and no longer applies, which every
// read decides again from the ledger. Only the owner moves a matched session, with place-sessions. A bound checkout
// found replaced is suspended until the owner rebinds it. A verified checkout with no active binding is only
// suggested.
//
// Looking. The engine looks as it reads the agents' logs, never because a page asked: at every session once after a
// start, then at exactly the sessions it has just stored records for, named by their keys. Which sessions are new is
// what was read, never the times the records carry: a record that arrives late is looked at when it arrives. The
// file system is read outside the write; the write then checks each binding generation and each session again, and
// commits only what still holds. Open pages are told after the commit. Looking again at what hasn't changed writes
// nothing and tells no one.
//
// Importing, increment W3. The owner brings over the grouping a browser kept for itself (src/browser-grouping.ts): its
// labels become workstreams, and its tasks and top sessions are placed in them. Only an explicit request does it. The
// browser sends the text as it stored it, which is read again here by the same function, and is never stored. As for a
// bind, a preview answers what would happen and its fingerprint, and the write is refused unless it finds the same
// source, decisions, revision and outcome, with every task at the revision shown. It is applied whole or not at all.
//
// The engine comes first. A label is never taken for a workstream because their names agree: it goes where an earlier
// import recorded, by id, whatever that workstream is named now, or where the owner says. An archived workstream is
// never revived nor doubled under its name. An entry is never placed over the owner's choice here, one they cleared
// here, or a verified match, unless the owner says so for that entry. Nor is a task that was elsewhere since it was
// first in its project: the browser's key doesn't say which of its two stays there the placement is from. What an
// absent entry would mean is nothing: an import clears no choice.
//
// A receipt is stored with each import, in its transaction: what every group and entry came to, and where each label
// went. The same request again, from any window, is looked up before its revision is compared, answers that receipt
// and writes nothing, so a lost answer is repeated safely and no old placement comes back over a newer one. An import
// that only changes where a label goes is a change like any other: it takes a revision, so that a preview from before it
// is stale. One that makes nothing, moves nothing and leaves every mapping as it was is recorded too, takes no
// organization revision and tells no one.
//
// Not in this increment: the pages.
import { initiativeKey, reserveName } from "./workstream-reservations.ts";
import { clusterEvidence } from "./grouping-source.ts";
import { draftFor, groupFacts } from "./grouping-evidence.ts";
import { createHash, randomUUID } from "node:crypto";
import {
  TASK_SCHEMA,
  TASK_SCHEMAS_READ,
  WORKSTREAMS_SCHEMA,
  WORKSTREAM_NAME_LIMIT,
  type WorkstreamActivity,
  type CheckoutSuggestion,
  type SessionChoiceView,
  type SessionMatchView,
  type SessionTarget,
  type TaskPlacementView,
  type WorkstreamBindingView,
  type WorkstreamImportEntry,
  type WorkstreamImportGroup,
  type WorkstreamImportOutcome,
  type WorkstreamImportReason,
  type WorkstreamImportSession,
  type WorkstreamImportTask,
  type WorkstreamImportView,
  type WorkstreamsChange,
  type EarlierDecisions,
  type WorkstreamsSnapshot,
  type GroupReceipt,
  type GroupEffects,
  type GroupDraft,
  type WorkstreamView,
} from "./api-types.ts";
import {
  BROWSER_GROUPING,
  type BrowserGrouping,
  type GroupedSession,
  type GroupedTask,
  type GroupName,
  groupKey,
  readBrowserGrouping,
} from "./browser-grouping.ts";
import type { Db } from "./db.ts";
import { AuditLog } from "./messaging/audit.ts";
import type { Integrations } from "./messaging/integration.ts";
import type { Projects } from "./messaging/projects.ts";
import type { OwnerLookup } from "./session-hierarchy.ts";
// One constant only: how long a project id and a task id may be. No decision is imported.
import { TASK_LIMITS } from "./working-state.ts";
import type { Checkout, Checkouts } from "./workstream-checkouts.ts";

export { WORKSTREAMS_SCHEMA };

export const WORKSTREAM_LIMITS = {
  /**
   * Active workstreams in one project, or among work with no project. Archived ones and other projects' don't
   * count, so no project is ever closed to new workstreams for good. It is also the longest order a reorder names.
   */
  workstreams: 500,
  /** Checkouts bound to one workstream, suspended bindings included. Retired ones don't count. */
  bindings: 100,
  /** Characters in a workstream's name, and in a milestone's. */
  name: WORKSTREAM_NAME_LIMIT,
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
  /**
   * Checkout verification, with the engine's own strict placement and folder identities (src/workstream-checkouts.ts).
   * Without it nothing is bound, matched or suggested.
   */
  checkouts?: Checkouts;
  /** Called once after a committed change, never before the commit and never for a refused or unchanged write. */
  onChange?: () => void;
  clock?: () => number;
}

/** How the engine looks at the checkouts sessions work in. */
const LOOK = {
  /** A checkout is suggested, and one outside every bound checkout looked at, only for a session this recent. */
  recent: 14 * 24 * 60 * 60_000,
  /** Suggestions kept at once. */
  suggestions: 50,
};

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
const BINDING = "id, generation, workstream, project, root, state, reason, bound_at AS boundAt, ended_at AS endedAt";
/** The owner's newest choice for a session, as SQL: 'automatic' when there is none, or it was cleared. */
const CHOICE = (session: string) =>
  `coalesce((SELECT c.target FROM workstream_session_choices c WHERE c.session = ${session} ORDER BY c.seq DESC LIMIT 1), 'automatic')`;

/** Sessions a look may match, as SQL: a recorded folder, no owner, no match yet and no choice of the owner's. */
const UNPLACED = (which: string) => `
    SELECT s.key AS session, s.cwd, s.started_at AS startedAt, s.updated_at AS updatedAt FROM sessions s
    WHERE ${which} AND s.cwd IS NOT NULL AND s.parent IS NULL
      AND NOT EXISTS (SELECT 1 FROM workstream_session_matches m WHERE m.session = s.key)
      AND ${CHOICE("s.key")} = 'automatic'`;

/**
 * Matches `m`, as SQL, each with the generation `b` it was made through and its session `s` as recorded now. And
 * whether one still stands: the owner has chosen nothing else, and no record read since shows that the session began
 * before that generation's lower bound.
 */
const MATCHED = `
    FROM workstream_session_matches m
    JOIN workstream_bindings b ON b.id = m.binding AND b.generation = m.generation
    LEFT JOIN sessions s ON s.key = m.session`;
const STANDS = `(${CHOICE("m.session")} = 'automatic' AND coalesce(s.started_at >= b.since, 1))`;

const SQL = {
  bindings: `SELECT ${BINDING} FROM workstream_bindings ORDER BY root, id, generation`,
  // A binding as it is now: its newest generation.
  binding: `SELECT ${BINDING}, identity, since FROM workstream_bindings WHERE id = ? ORDER BY generation DESC LIMIT 1`,
  // The generations that match now: active, in an active workstream.
  live: `
    SELECT b.id, b.generation, b.workstream, b.project, b.root, b.identity, b.since
    FROM workstream_bindings b JOIN workstreams w ON w.id = b.workstream
    WHERE b.state = 'active' AND w.state = 'active'`,
  holder: `SELECT ${BINDING}, identity, since FROM workstream_bindings WHERE root = ? AND state = 'active'`,
  // The newest binding of a root, under any id and in any state.
  last: `SELECT ${BINDING}, identity, since FROM workstream_bindings WHERE root = ? ORDER BY bound_revision DESC LIMIT 1`,
  // The roots ever bound where no other checkout was seen yet since the newest binding.
  unbroken: `
    SELECT b.root FROM workstream_bindings AS b
    WHERE b.reason IS NOT 'changed'
      AND b.bound_revision = (SELECT max(n.bound_revision) FROM workstream_bindings n WHERE n.root = b.root)`,
  // Which binding of a root is its newest, by the revision that bound it. 0: it was never bound.
  turn: "SELECT coalesce(max(bound_revision), 0) AS turn FROM workstream_bindings WHERE root = ?",
  sighting: "SELECT root, identity, changed FROM workstream_sightings WHERE root = ?",
  sight: `
    INSERT INTO workstream_sightings(root, identity, changed) VALUES (?, ?, ?)
    ON CONFLICT(root) DO UPDATE SET changed = excluded.changed`,
  suspended: `SELECT ${BINDING}, identity, since FROM workstream_bindings WHERE workstream = ? AND state = 'inactive' ORDER BY id`,
  boundCount: "SELECT count(*) AS n FROM workstream_bindings WHERE workstream = ? AND state <> 'retired'",
  bind: `
    INSERT INTO workstream_bindings(id, generation, workstream, project, root, identity, since, state, revision, bound_revision, bound_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?)`,
  // That another checkout was seen at its root is kept past its end. Any other reason ends with it.
  retire: `
    UPDATE workstream_bindings
    SET state = 'retired', reason = CASE reason WHEN 'changed' THEN reason END, revision = ?, ended_at = ?
    WHERE id = ? AND generation = ?`,
  hold: "UPDATE workstream_bindings SET state = ?, reason = ?, revision = ? WHERE id = ? AND generation = ?",
  matches: `
    SELECT m.session, m.binding, m.generation, m.workstream, m.project, m.at, ${STANDS} AS stands
    ${MATCHED} ORDER BY m.session`,
  // The sessions a binding's matches show.
  shown: `SELECT m.session ${MATCHED} WHERE m.binding = ? AND ${STANDS} ORDER BY m.session`,
  match: "INSERT INTO workstream_session_matches(session, binding, generation, workstream, project, revision, at) VALUES (?, ?, ?, ?, ?, ?, ?)",
  // Every session a look may match that was updated after a time, newest first. And one such session, read by its
  // key alone, whatever times its records carry: one the ledger lists (it has an update time).
  unplaced: `${UNPLACED("s.updated_at > ?")} ORDER BY s.updated_at DESC, s.key`,
  unplacedOne: UNPLACED("s.key = ? AND s.updated_at IS NOT NULL"),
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
  // Whether a task was in a project, then in another one (or in a record whose project can't be read), at some revision.
  left: `
    SELECT 1 FROM work_task_history h WHERE h.task = ? AND ${projectSql("h")} IS NOT ?
      AND EXISTS (SELECT 1 FROM work_task_history e WHERE e.task = h.task AND e.revision < h.revision AND ${projectSql("e")} IS ?)`,
  // The workstream a session's match shows it in, when the match still stands.
  matched: `SELECT m.workstream ${MATCHED} WHERE m.session = ? AND ${STANDS}`,
  // A project's workstream of this exact name, the active one before any archived.
  holding: `SELECT ${STREAM} FROM workstreams WHERE project = ? AND name = ? ORDER BY state, archived_at DESC, id LIMIT 1`,
  // Where the owner's newest import that took a label sent it.
  mapping: `
    SELECT workstream FROM workstream_import_groups WHERE project = ? AND name = ? AND workstream IS NOT NULL
    ORDER BY seq DESC LIMIT 1`,
  receipt: "SELECT source, decisions, expected_revision AS expected, revision, at FROM workstream_imports WHERE id = ?",
  receiptGroups: "SELECT project, name, outcome, reason, workstream FROM workstream_import_groups WHERE receipt = ?",
  receiptEntries: "SELECT kind, subject, outcome, reason, workstream FROM workstream_import_entries WHERE receipt = ?",
  record: "INSERT INTO workstream_imports(id, format, source, decisions, expected_revision, revision, at) VALUES (?, ?, ?, ?, ?, ?, ?)",
  recordGroup: "INSERT INTO workstream_import_groups(receipt, project, name, outcome, reason, workstream) VALUES (?, ?, ?, ?, ?, ?)",
  recordEntry: "INSERT INTO workstream_import_entries(receipt, kind, subject, outcome, reason, workstream) VALUES (?, ?, ?, ?, ?, ?)",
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

interface MatchRow extends Omit<SessionMatchView, "applies"> {
  /** Whether the owner has chosen nothing else for the session, and no later record contradicts the match. */
  stands: number;
}

interface BindingRow extends WorkstreamBindingView {
  identity: string;
  since: number;
}

/** A root never bound: the first checkout verified there, and whether (1) another was since. */
interface Sighting {
  root: string;
  identity: string;
  changed: number;
}

/** The checkouts verified at a root, first one first, and the root's newest binding then (`SQL.turn`). */
interface Glimpse {
  turn: number;
  identities: Set<string>;
}

/** A binding generation that matches: what a look compares a checkout with, and a match records. */
type Live = Pick<BindingRow, "id" | "generation" | "workstream" | "project" | "root" | "identity" | "since">;

/** A session a look may match, as the ledger records it. */
interface Seen {
  session: string;
  cwd: string;
  startedAt: number | null;
  updatedAt: number;
}

type Found = Seen & { binding: Live };

/** The sessions a look found for one binding. */
const placedBy = (found: Found[], binding: Live) => found.flatMap((f) => (f.binding.id === binding.id ? [f.session] : [])).sort();

/** What a look takes: every session, or these sessions, by their keys. */
type Scope = "all" | readonly string[];

/** Verified checkouts with no active binding that a recent top session works in, by root, and when each was last seen. */
type Open = Map<string, { project: string; at: number }>;

const SYSTEM = { kind: "system", component: "workstreams" } as const;

// ---- what a request asks for, checked on its own ----

/** The fields each action takes, besides `action` and `expectedRevision`. Any other field is refused. */
const ACTIONS: Record<string, readonly string[]> = {
  "resolve-earlier": ["receipt", "decision"],
  suggest: ["project", "visible"],
  organize: ["project", "visible", "draft", "creates", "pins"],
  "undo-grouping": ["project", "visible", "receipt", "unpin", "archive"],
  create: ["project", "name"],
  "create-and-join": ["project", "name", "session", "replaceChoice"],
  rename: ["workstream", "name"],
  reorder: ["project", "order"],
  archive: ["workstream"],
  restore: ["workstream", "name"],
  "place-tasks": ["tasks", "workstream", "milestone"],
  "place-sessions": ["sessions", "target"],
  bind: ["workstream", "path"],
  unbind: ["binding"],
  rebind: ["binding", "workstream"],
  import: ["source", "decisions"],
};
/** The actions that take `preview: true`: checked as the write would be, and nothing written. */
const PREVIEWED = ["resolve-earlier", "organize", "undo-grouping", "suggest", "bind", "unbind", "rebind", "import"];
/** The actions written only as the confirmation of a preview: the write names the fingerprint the preview answered. */
const CONFIRMED = ["resolve-earlier", "organize", "undo-grouping", "bind", "rebind", "import"];
const FINGERPRINT = /^[0-9a-f]{64}$/;

const FINGERPRINT_FIELD = "Supply the fingerprint from the preview only when confirming that change.";
const PREVIEW_CHANGED = "What this would change isn't what the preview showed. Preview it again.";
const DECISIONS = "decisions holds groups, tasks and sessions, each a list of what the import holds, with the use the owner chose for it.";
const UNSUPPORTED = "This engine can't verify checkouts.";
const UNVERIFIED = "That folder isn't a checkout Agent Connector can verify now. Name the checkout's own root folder, exactly as it is suggested.";
const NOT_ITS_PROJECT = "That checkout isn't in the workstream's project. A checkout is bound within its own project.";
const BOUND = "That checkout is bound to a workstream already. Rebind it, or unbind it first.";
const UNBOUND = "That binding was removed. Bind the checkout again.";
const TOO_MANY_BOUND = `A workstream holds at most ${WORKSTREAM_LIMITS.bindings} bound checkouts. Unbind one to make room.`;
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

function visibleKeys(value: unknown) {
  if (!Array.isArray(value) || value.length > 5000) throw invalid("Expected a bounded session selection.");
  return [...new Set(value.map(sessionKey))].sort();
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

// ---- an import: what is asked for, checked on its own ----

const digest = (text: string) => createHash("sha256").update(text).digest("hex");

type GroupDecision = { use: "skip" } | { use: "workstream"; workstream: string } | { use: "create"; as: string };
type EntryDecision = "keep" | "replace";

interface ImportRequest {
  grouping: BrowserGrouping;
  groups: Map<string, GroupDecision>;
  tasks: Map<string, EntryDecision>;
  sessions: Map<string, EntryDecision>;
  /** Digests of what the source says and of the decisions, each in one order: how the same request is known again. */
  source: string;
  decided: string;
}

/**
 * An import as it was asked for: the source, read here as the browser reads it, and the owner's decisions. A decision
 * on something the source doesn't hold, or two on one thing, make the request ambiguous, and it is refused.
 */
function importRequest(a: Record<string, unknown>): ImportRequest {
  const read = readBrowserGrouping(a.source);
  if (!read.ok) throw invalid(read.message);
  const { grouping } = read;
  const given = a.decisions === undefined ? {} : a.decisions;
  if (!isObject(given) || Object.keys(given).some((k) => k !== "groups" && k !== "tasks" && k !== "sessions")) throw invalid(DECISIONS);
  function decisions<T>(field: string, held: string[], each: (item: Record<string, unknown>) => [string, T]): Map<string, T> {
    const list = (given as Record<string, unknown>)[field];
    if (list === undefined) return new Map();
    const known = new Set(held);
    if (!Array.isArray(list) || list.length > known.size) throw invalid(DECISIONS);
    const out = new Map<string, T>();
    for (const item of list) {
      if (!isObject(item)) throw invalid(DECISIONS);
      const [key, use] = each(item);
      if (!known.has(key) || out.has(key)) throw invalid(`decisions.${field} names something the import doesn't hold, or names one twice.`);
      out.set(key, use);
    }
    return out;
  }
  const exactly = (item: Record<string, unknown>, ...fields: string[]) => {
    if (Object.keys(item).length !== fields.length || !fields.every((f) => Object.hasOwn(item, f))) throw invalid(DECISIONS);
  };
  const entry = (use: unknown): EntryDecision => {
    if (use !== "keep" && use !== "replace") throw invalid(DECISIONS);
    return use;
  };
  const groups = decisions("groups", grouping.groups.map(groupKey), (item): [string, GroupDecision] => {
    if (typeof item.name !== "string") throw invalid(DECISIONS);
    const key = groupKey({ project: scope(item.project), name: item.name });
    if (item.use === "workstream") {
      exactly(item, "project", "name", "use", "workstream");
      return [key, { use: "workstream", workstream: ident(item.workstream, "decisions.groups.workstream") }];
    }
    if (item.use === "create") {
      exactly(item, "project", "name", "use", "as");
      return [key, { use: "create", as: label(item.as, "decisions.groups.as", WORKSTREAM_LIMITS.name) }];
    }
    exactly(item, "project", "name", "use");
    if (item.use !== "skip") throw invalid(DECISIONS);
    return [key, { use: "skip" }];
  });
  const tasks = decisions(
    "tasks",
    grouping.tasks.map((t) => t.key),
    (item): [string, EntryDecision] => {
      exactly(item, "project", "id", "createdAt", "use");
      return [JSON.stringify([scope(item.project) || null, item.id, item.createdAt]), entry(item.use)];
    },
  );
  const sessions = decisions(
    "sessions",
    grouping.sessions.map((s) => s.session),
    (item): [string, EntryDecision] => {
      exactly(item, "session", "use");
      return [sessionKey(item.session), entry(item.use)];
    },
  );
  const ordered = [groups, tasks, sessions].map((m) => [...m].sort(([x], [y]) => (x < y ? -1 : 1)));
  return { grouping, groups, tasks, sessions, source: digest(grouping.canonical), decided: digest(JSON.stringify(ordered)) };
}

/** The page shows a task with no milestone under this one, and writes it when the owner names none. */
const milestoneShown = (milestone: string) => milestone || "Tasks";

/**
 * What becomes of an entry that could be placed, with the workstream its group goes to. `same`: the engine shows it
 * there already. `conflict`: what the engine holds instead, which only the owner's explicit `replace` is placed over.
 */
function settled(
  group: WorkstreamImportGroup | null,
  same: boolean,
  conflict: WorkstreamImportReason | null,
  decision: EntryDecision | undefined,
): WorkstreamImportOutcome {
  const workstream = group?.workstream ?? null;
  if (same) return { outcome: "same", reason: null, workstream };
  if (group?.outcome === "skipped") return { outcome: "skipped", reason: "group", workstream: null };
  if (conflict) return decision === "replace" ? { outcome: "placed", reason: conflict, workstream } : { outcome: "kept", reason: conflict, workstream: null };
  return decision === "keep" ? { outcome: "skipped", reason: "owner", workstream: null } : { outcome: "placed", reason: null, workstream };
}

const unavailable = (reason: WorkstreamImportReason): WorkstreamImportOutcome => ({ outcome: "unavailable", reason, workstream: null });

/** An entry's subject, as its receipt names it. */
const subjectOf = (e: WorkstreamImportEntry) => (e.kind === "task" ? JSON.stringify([e.project || null, e.id, e.createdAt]) : e.session);

/** `saved` when no active workstream holds it, else the nearest position none holds: the one after before the one before. */
function nearestFree(saved: number, taken: number[]): number {
  const held = new Set(taken);
  for (let d = 0; ; d++) {
    if (!held.has(saved + d)) return saved + d;
    if (saved - d >= 1 && !held.has(saved - d)) return saved - d;
  }
}

const counted = (n: number, noun: string) => `${n} ${noun}${n === 1 ? "" : "s"}`;

/**
 * What a committed change is recorded as: its subject, a count for a batch, and the workstream a create made. For a
 * binding: its id, the sessions its earlier matches show, the generation a bind or a rebind made, and what to look
 * at once the change is committed. For an import: what it was shown to do, and whether the organization stays as it
 * was (`still`), so that the act is recorded but takes no revision and tells no one.
 */
type Done = {
  subject: string | null;
  note?: string;
  workstream?: string;
  binding?: string;
  affected?: string[];
  bound?: Live;
  look?: Scope;
  groupReceipt?: GroupReceipt;
  effects?: GroupEffects;
  shown?: WorkstreamImportView;
  still?: boolean;
} | null;
/**
 * What a bind, a rebind or an import calls inside the write, once nothing else refuses it, with the facts it has just
 * read: for a checkout, the workstream, its identity as verified now, and the binding as the ledger holds it. They are
 * digested with the action and the revision. A preview answers the digest. A write that doesn't name the same one is
 * refused. It returns the digest, which an import's receipt is stored under.
 */
type Confirm = (...facts: unknown[]) => string;
/** A change, made inside the write transaction at the revision it takes. Null: what was asked already holds. */
type Change = (revision: number, at: number, confirm: Confirm) => Done;

type Param = string | number | null;

/**
 * The owner's workstreams, task placements, session choices and checkout bindings: only the owner's routes write
 * them. The engine's own looks write matches and sightings, and mark a binding whose checkout was replaced,
 * suspending an active one. Nothing else.
 */
export class Workstreams {
  private readonly db: Db;
  private readonly deps: WorkstreamDeps;
  private readonly audit: AuditLog;
  private readonly clock: () => number;
  /** Whether the engine's next look takes every session: the first after a start, and the one after a look that failed. */
  private whole = true;
  /** What the looks suggest now. Not kept in the ledger: the first look after a start finds them again. */
  private open: Open = new Map();
  /** Every checkout verified since the last look was saved, by root: by that look, a preview or a refused write alike. */
  private glimpsed = new Map<string, Glimpse>();
  private lastActivity?: { key: string; page: WorkstreamActivity };
  private readonly earlierTables: boolean;

  constructor(db: Db, deps: WorkstreamDeps) {
    this.db = db;
    this.deps = deps;
    this.audit = new AuditLog(db);
    this.clock = deps.clock ?? Date.now;
    // A ledger opened partway through the original Workstreams upgrades predates migration 32.
    this.earlierTables = !!this.one("SELECT 1 FROM sqlite_schema WHERE name='initiative_associations'");
  }

  /** Read by the owner on demand, even for a project that has since been removed or registered again.
   * Follow the receipt and its original incarnation, never today's project or agent roster. */
  earlier(): EarlierDecisions {
    this.db.exec("BEGIN");
    try {
      const revision = this.revision();
      if (!this.earlierTables) return { revision, items: [], policies: [], publications: [], suppressions: [] };
      return {
        revision,
        items: this.all(`SELECT i.receipt,coalesce(r.root,i.incarnation) project,r.generation,
          coalesce(p.session,a.session) session,coalesce(p.provider,a.provider) provider,p.label,w.name,
          coalesce(a.stream,p.stream) stream,p.state proposal,p.expires,a.origin,
          CASE WHEN a.receipt IS NOT NULL THEN coalesce(a.ended,'associated') END association,
          i.outcome,i.at,s.suppressed
          FROM initiative_intake i LEFT JOIN initiative_incarnations r USING(incarnation)
          LEFT JOIN initiative_proposals p USING(receipt) LEFT JOIN initiative_associations a USING(receipt)
          LEFT JOIN workstreams w ON w.id=coalesce(a.stream,p.stream)
          LEFT JOIN initiative_suppression s ON s.incarnation=i.incarnation AND s.session=coalesce(p.session,a.session)
          ORDER BY (p.state IS 'pending') DESC,(a.receipt IS NOT NULL AND a.ended IS NULL) DESC,i.rowid DESC`),
        policies: this.all("SELECT root project,generation,mode,policy FROM initiative_roots WHERE policy>0"),
        publications: this.all(`SELECT coalesce(r.root,p.incarnation) project,r.generation,p.revision,p.spelling,p.stream,p.audience,p.ended
          FROM initiative_publications p LEFT JOIN initiative_incarnations r USING(incarnation) ORDER BY p.revision DESC`),
        suppressions: this.all(`SELECT coalesce(r.root,s.incarnation) project,r.generation,s.session,s.suppressed,s.revision
          FROM initiative_suppression s LEFT JOIN initiative_incarnations r USING(incarnation) ORDER BY s.revision DESC`),
      };
    } finally {
      this.db.exec("ROLLBACK");
    }
  }

  /** A single owner read. Never infer history from a session's current folder or a task's current placement.
   * Placements observe a saved task revision, so its edit precedes the placement even within a millisecond.
   * An independent event tied with a move has no comparable sequence. Leave it unattributed. */
  activity(project: string, stream: string | null, kind: string, cursor: string | null): WorkstreamActivity | null {
    // Freeze the two append-only sources at their original upper bounds. New events,
    // even backdated events, must not shift pages. The task set (at most 500) detects
    // deletions and replacement. Organization changes invalidate the placement read.
    const parsed = cursor?.match(/^(\d{1,16})-(\d{1,16})-(\d{1,16})-([a-f0-9]{64}):(\d{1,16}):(\d{1,16}):([a-z]\d{20})$/);
    if (!["All", "Tasks", "Reviews", "Coordination"].includes(kind) || (cursor !== null && !parsed)) return null;
    this.db.exec("BEGIN");
    try {
      if (stream !== null && !this.one("SELECT 1 FROM workstreams WHERE id=? AND project=?", stream, project)) return null;
      const limits = this.one<{ org: number; tasks: number; events: number }>(`SELECT revision org,
        coalesce((SELECT max(rowid) FROM work_task_history),0) tasks,
        coalesce((SELECT max(seq) FROM work_events),0) events FROM workstream_revision`)!;
      const tasks = parsed ? Number(parsed[2]) : limits.tasks;
      const events = parsed ? Number(parsed[3]) : limits.events;
      const generations = this.db
        .prepare(`SELECT t.id,t.created_at,h.rowid FROM work_tasks t
          JOIN work_task_history h ON h.task=t.id AND h.revision=1 WHERE h.rowid<=? ORDER BY t.id`)
        .all(tasks);
      const scope = digest(JSON.stringify([project, stream, kind, generations]));
      const stamp = [limits.org, tasks, events, scope].join("-");
      if (parsed && (cursor?.split(":")[0] !== stamp || tasks > limits.tasks || events > limits.events)) return { stale: true, rows: [], next: null };
      // Engine changes include unrelated live session updates. Reuse just the last page
      // while its inputs are unchanged, never a history assembled from multiple reads.
      const key = JSON.stringify([stamp, cursor]);
      if (this.lastActivity?.key === key) return this.lastActivity.page;
      const rows = this.db
        .prepare(`
      WITH history AS (
        SELECT h.rowid n,h.task,h.revision,h.at,${projectSql("h")} project, t.created_at createdAt,
          json_extract(h.body,'$.title') title,json_extract(h.body,'$.status') status,
          prev.revision priorRevision,json_extract(prev.body,'$.status') old,${projectSql("prev")} priorProject
        FROM work_task_history h JOIN work_tasks t ON t.id=h.task
        LEFT JOIN work_task_history prev ON prev.task=h.task AND prev.revision=h.revision-1
        WHERE ($stream IS NULL OR h.task IN
          (SELECT task FROM workstream_task_placements WHERE project=$project AND workstream=$stream))
          AND h.rowid<=$tasks AND ${projectSql("h")}=$project AND h.at>=t.created_at
      ), moves AS MATERIALIZED (
        SELECT p.*,h.title,h.status FROM workstream_task_placements p
        JOIN history h ON p.task=h.task AND p.task_created_at=h.createdAt AND p.task_revision=h.revision
        WHERE p.project=$project AND h.at<=p.at
        -- A placement observing a missing or later revision is inconsistent with
        -- this generation. Even a reused ID and creation time cannot justify it.
        AND NOT EXISTS(SELECT 1 FROM workstream_task_placements old
          LEFT JOIN work_task_history original ON original.task=old.task AND original.revision=old.task_revision
          WHERE old.project=p.project AND old.task=p.task AND old.task_created_at=p.task_created_at
            AND (original.revision IS NULL OR original.at>old.at))
        AND (SELECT count(*) FROM work_task_history x WHERE x.task=p.task AND x.rowid<=$tasks)=
            (SELECT max(revision) FROM work_task_history x WHERE x.task=p.task AND x.rowid<=$tasks)
      ), changes AS (
        SELECT printf('d%020d',h.n) id,h.at,'Tasks' kind,CASE WHEN ruled.seq IS NOT NULL THEN 'engine' ELSE 'owner' END actor,
          CASE WHEN ruled.seq IS NOT NULL THEN 'Completed by the project''s rule' WHEN p.id IS NOT NULL THEN 'Confirmed completion'
            WHEN h.revision=1 THEN 'Created task · '||replace(h.status,'_',' ')
            WHEN h.priorRevision IS NULL OR h.priorProject IS NULL THEN 'Recorded task · '||replace(h.status,'_',' ')
            WHEN h.priorProject IS NOT h.project THEN 'Entered project · '||replace(h.status,'_',' ')
            WHEN h.old=h.status THEN 'Edited task'
            WHEN h.status='done' THEN 'Marked done' WHEN h.status='blocked' THEN 'Blocked task'
            WHEN h.status='cancelled' THEN 'Cancelled task' WHEN h.old IN ('done','cancelled') THEN 'Reopened task'
            WHEN h.old='blocked' THEN 'Unblocked task' ELSE 'Changed status · '||replace(h.status,'_',' ') END text,
          h.task,h.createdAt,h.title,h.revision,p.id proposal,NULL review,NULL session,0 isEvent
        FROM history h LEFT JOIN work_proposals p ON p.task=h.task AND p.accepted_revision=h.revision AND p.state='confirmed'
        -- Confirmed by the project's Team rule: its own event says so. Never told as the owner's act.
        LEFT JOIN work_events ruled ON ruled.task=p.task AND ruled.proposal=p.id AND ruled.action='proposal-close'
          AND ruled.outcome='confirmed' AND json_extract(ruled.actor,'$.kind')='engine'
        UNION ALL
        SELECT printf('e%020d',e.seq),e.at,
          CASE WHEN e.action LIKE 'review-%' THEN 'Reviews' WHEN e.action LIKE 'offer%' THEN 'Coordination' ELSE 'Tasks' END,
          CASE json_extract(e.actor,'$.kind') WHEN 'owner' THEN 'owner' WHEN 'session' THEN json_extract(e.actor,'$.session') ELSE 'engine' END,
          CASE WHEN e.action='claim' AND e.outcome='active' AND json_extract(e.actor,'$.kind')='owner' THEN 'Approved claim'
            WHEN e.action='claim' AND e.outcome='active' THEN 'Claimed task'
            WHEN e.action='claim-end' AND e.outcome IN ('released','lapsed','revoked','policy-ended','superseded') THEN 'Claim '||replace(e.outcome,'-',' ')
            WHEN e.action='report' AND e.outcome='blocked' THEN 'Reported a blocker'
            WHEN e.action='propose' AND e.outcome='pending' THEN 'Proposed completion'
            WHEN e.action='proposal-close' AND e.outcome='declined' THEN 'Declined completion'
            WHEN e.action='review-take' AND e.outcome='active' THEN 'Started review'
            WHEN e.action='review-end' AND e.outcome IN ('lapsed','ended','stale') THEN 'Review '||e.outcome
            WHEN e.action='review-verdict' AND e.outcome IN ('approved','changes-requested') THEN 'Review · '||replace(e.outcome,'-',' ')
            WHEN e.action='offer-approve' AND e.outcome='pending' THEN 'Approved offer'
            WHEN e.action IN ('offer','offer-end') AND e.outcome IN ('held','pending','accepted','declined','withdrawn','expired','ended') THEN 'Offer · '||e.outcome END,
          h.task,h.createdAt,h.title,h.revision,e.proposal,e.review,coalesce(o.session, CASE WHEN e.action='claim' AND json_extract(e.actor,'$.kind')='owner' THEN claim.session END),1
        FROM work_events e JOIN history h ON h.task=e.task AND h.revision=e.revision
        LEFT JOIN work_offers o ON o.id=e.offer AND o.task=e.task
        LEFT JOIN work_claims claim ON claim.id=e.claim AND claim.task=e.task
        WHERE e.seq<=$events AND e.at>=h.at
      ), placed AS (
        SELECT c.*, (SELECT m.workstream FROM moves m WHERE m.task=c.task
          AND (m.task_revision<c.revision OR (c.isEvent AND m.task_revision=c.revision AND m.at<c.at))
          AND NOT EXISTS(SELECT 1 FROM work_task_history x WHERE x.task=c.task AND x.revision>m.task_revision
            AND x.revision<=c.revision AND ${projectSql("x")} IS NOT $project)
          ORDER BY m.seq DESC LIMIT 1) destination
        FROM changes c WHERE c.text IS NOT NULL AND NOT(c.isEvent AND EXISTS(
          SELECT 1 FROM moves m WHERE m.task=c.task AND ((m.task_revision=c.revision AND m.at=c.at) OR (m.task_revision>c.revision AND m.at<=c.at))))
      ), movements AS (
        SELECT m.*,(SELECT p.workstream FROM moves p WHERE p.task=m.task AND p.seq<m.seq
          AND NOT EXISTS(SELECT 1 FROM work_task_history x WHERE x.task=m.task AND x.revision>p.task_revision
            AND x.revision<=m.task_revision AND ${projectSql("x")} IS NOT $project)
          ORDER BY p.seq DESC LIMIT 1) previous FROM moves m
      ), choices AS (
        SELECT c.*,coalesce(lag(c.workstream) OVER w,
          CASE WHEN coalesce(lag(c.target) OVER w,'automatic')='automatic' AND m.revision<c.revision THEN m.workstream END) previous
          FROM workstream_session_choices c LEFT JOIN workstream_session_matches m ON m.session=c.session
          WINDOW w AS (PARTITION BY c.session ORDER BY c.seq)
      ), feed AS (
        SELECT id,at,kind,actor,text,task,createdAt,title,revision,proposal,review,session FROM placed WHERE destination IS $stream
        UNION ALL
        SELECT printf('m%020d',seq),at,'Coordination','owner',
          CASE WHEN workstream IS $stream THEN 'Added as '||replace(status,'_',' ') ELSE 'Moved task out' END,
          task,task_created_at,title,task_revision,NULL,NULL,NULL
        FROM movements WHERE previous IS NOT workstream AND (previous IS $stream OR workstream IS $stream)
        UNION ALL
        SELECT printf('s%020d',seq),at,'Coordination','owner',
          CASE WHEN workstream=$stream THEN 'Placed session' WHEN target='automatic' THEN 'Cleared session override' ELSE 'Moved session out' END,
          NULL,NULL,NULL,NULL,NULL,NULL,session FROM choices WHERE previous IS NOT workstream AND (workstream=$stream OR previous=$stream)
        UNION ALL
        SELECT printf('v%020d',row_number() OVER (ORDER BY revision,session)),at,'Coordination','engine','Verified checkout match',NULL,NULL,NULL,NULL,NULL,NULL,session
          FROM workstream_session_matches WHERE workstream=$stream AND project=$project
      )
      SELECT * FROM feed WHERE ($kind='All' OR kind=$kind) AND ($before IS NULL OR (at,coalesce(revision,0),id)<($before,$revision,$id))
      -- A saved revision (d) precedes events (e) and moves (m) observing it.
      ORDER BY at DESC,coalesce(revision,0) DESC,id DESC LIMIT 76`)
        .all({
          $project: project,
          $stream: stream,
          $kind: kind,
          $tasks: tasks,
          $events: events,
          $before: parsed ? Number(parsed[5]) : null,
          $revision: parsed ? Number(parsed[6]) : null,
          $id: parsed?.[7] ?? null,
        }) as unknown as WorkstreamActivity["rows"];
      const last = rows[74];
      const page = { rows: rows.slice(0, 75), next: rows.length > 75 ? [stamp, last.at, last.revision ?? 0, last.id].join(":") : null, stale: false };
      this.lastActivity = { key, page };
      return page;
    } finally {
      this.db.exec("ROLLBACK");
    }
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
   *
   * A preview is checked the same way, inside the same kind of transaction, and then undone. A change to what
   * matches (a bind, a rebind, a restore, a choice cleared) is followed by a look at the sessions it concerns.
   *
   * A bind or a rebind is written only with the fingerprint its preview answered, compared inside the write with the
   * digest of the facts as the write reads them. One that is missing or malformed is `invalid`. One that no longer
   * matches is refused as `preview-changed`: the owner previews again, and confirms what stands there now.
   *
   * An import is written the same way. One already made is found by its fingerprint first, before its revision is
   * compared, and answers its receipt: nothing is written, recorded or announced.
   */
  apply(raw: unknown): WorkstreamsChange {
    if (!isObject(raw)) throw invalid("An action must be an object.");
    const { action, expectedRevision, preview, fingerprint: given, ...fields } = raw;
    if (typeof action !== "string" || !Object.hasOwn(ACTIONS, action)) throw invalid("Unsupported workstream action.");
    for (const field of Object.keys(fields)) if (!ACTIONS[action].includes(field)) throw invalid(`Unknown field for ${action}: ${field}.`);
    if (preview !== undefined && (preview !== true || !PREVIEWED.includes(action)))
      throw invalid("Use preview: true only for an action that supports a preview.");
    const confirms = CONFIRMED.includes(action) && !preview;
    if (confirms ? typeof given !== "string" || !FINGERPRINT.test(given) : given !== undefined) throw invalid(FINGERPRINT_FIELD);
    if (!Number.isSafeInteger(expectedRevision) || (expectedRevision as number) < 0)
      throw invalid("expectedRevision is required: the revision of the snapshot you were looking at.");
    if (action === "suggest") {
      const project = scope(fields.project);
      if (!preview || !project || !this.real(project)) throw invalid("Select a verifiable project for the preview.");
      this.db.exec("BEGIN");
      try {
        const snapshot = this.view();
        if (snapshot.revision !== expectedRevision) throw new WorkstreamError("stale", "Refresh the project before suggesting.");
        const draft = draftFor(this.db, this.deps, snapshot, project, visibleKeys(fields.visible));
        draft.recent = this.recentGroups(project);
        draft.checkouts = this.suggestCheckouts(snapshot, draft);
        return { changed: false, preview: true, draft, snapshot };
      } finally {
        this.db.exec("ROLLBACK");
      }
    }
    const asked = action === "import" ? importRequest(fields) : null;
    const grouping = action === "organize" || action === "undo-grouping";
    const requestHash = grouping
      ? digest(
          JSON.stringify([action, expectedRevision, fields], (_, v) =>
            isObject(v)
              ? Object.fromEntries(
                  Object.keys(v)
                    .sort()
                    .map((k) => [k, v[k]]),
                )
              : v,
          ),
        )
      : "";
    const change = grouping ? this.grouping(action, fields, requestHash) : asked ? this.importing(asked) : this.plan(action, fields);
    const at = this.clock();
    let done: Done = null;
    let snapshot: WorkstreamsSnapshot | null = null;
    let imported: WorkstreamImportView | null = null;
    const printed: { fingerprint?: string } = {};
    const confirm: Confirm = (...facts) => {
      const print = digest(JSON.stringify([action, expectedRevision, ...facts]));
      printed.fingerprint = print;
      if (confirms && print !== given) throw new WorkstreamError("preview-changed", PREVIEW_CHANGED);
      return print;
    };
    this.db.exec("BEGIN IMMEDIATE");
    try {
      if (grouping && confirms) {
        const past = this.one<{ request_hash: string; outcome: string }>(
          "SELECT request_hash,outcome FROM workstream_batches WHERE fingerprint=?",
          given as string,
        );
        if (past) {
          if (past.request_hash !== requestHash) throw new WorkstreamError("preview-changed", "This receipt belongs to another selection.");
          const now = this.view();
          const groupReceipt = JSON.parse(past.outcome);
          this.db.exec("COMMIT");
          return { changed: false, groupReceipt, snapshot: now };
        }
      }
      // An import already made answers its receipt, whatever the revision is by now, and nothing is written.
      imported = asked && confirms ? this.receipt(given as string, expectedRevision as number, asked) : null;
      if (imported) {
        const now = this.view();
        this.db.exec("COMMIT");
        return { changed: false, import: imported, snapshot: now };
      }
      const revision = this.one<{ revision: number }>("SELECT revision FROM workstream_revision")!.revision;
      if (revision !== expectedRevision)
        throw new WorkstreamError("stale", `The organization changed since you loaded it (it is at revision ${revision}). Reload it and try again.`);
      done = change(revision + 1, at, confirm);
      if (preview) this.db.exec("ROLLBACK");
      else {
        if (done) {
          const next = done.still ? revision : revision + 1;
          if (next !== revision) this.run("UPDATE workstream_revision SET revision = ?", next);
          this.audit.record({ kind: "user" }, `workstream-${action}`, done.subject, `revision ${next}`, done.note ?? null, at);
        }
        if (asked) imported = this.receipt(given as string, revision, asked);
        snapshot = this.view();
        this.db.exec("COMMIT");
      }
    } catch (error) {
      if (this.db.isTransaction) this.db.exec("ROLLBACK");
      throw error;
    }
    if (!snapshot) {
      // A preview: nothing is stored, recorded or announced. It answers the two lists apart. `affected`: the sessions
      // the binding's earlier matches show, which an unbind or a rebind leaves where they are. `placed`: the sessions
      // with no match and no choice that a bind's or a rebind's new generation would place, looked for outside the
      // write, with that generation in the place of the one bound at its root now.
      if (done?.groupReceipt) return { changed: false, preview: true, effects: done.effects, ...printed, snapshot: this.snapshot() };
      if (done?.shown) return { changed: false, preview: true, ...printed, import: done.shown, snapshot: this.snapshot() };
      const bound = done?.bound;
      const placed = bound ? placedBy(this.look("all", [...this.all<Live>(SQL.live), bound], at).found, bound) : [];
      return {
        changed: false,
        preview: true,
        ...printed,
        ...(action !== "bind" && { affected: done?.affected ?? [] }),
        ...(action !== "unbind" && { placed }),
        snapshot: this.snapshot(),
      };
    }
    const result: WorkstreamsChange = {
      changed: !!done && !done.still,
      ...(imported && { import: imported }),
      ...(done?.groupReceipt ? { groupReceipt: done.groupReceipt } : {}),
      ...(done?.workstream && { workstream: done.workstream }),
      ...(done?.binding && { binding: done.binding }),
      ...(done?.affected && { affected: done.affected }),
      snapshot,
    };
    let more = false;
    if (done?.look) {
      // The write stands whatever the look finds. A look that fails is made again, of every session, at the next pass.
      try {
        const seen = this.watch(done.look);
        more = seen.changed;
        if (done.bound) result.placed = placedBy(seen.matched, done.bound);
        if (more) result.snapshot = this.snapshot();
      } catch {}
    }
    if (result.changed || more) this.deps.onChange?.();
    return result;
  }

  /**
   * The owner's create path and task placement for a write another module holds (a plan's approval,
   * src/team-plans.ts): the same checks and records as the `create` and `place-tasks` actions, inside the caller's
   * write transaction, so the workstream, the tasks' places and everything else that approval writes commit together
   * or not at all. Every step takes the organization's next revision, read inside that transaction: the caller's
   * own conditions are what the owner was looking at. `finish` records the revision if anything changed. It tells
   * nobody: the caller announces the one change that all of it is, once its transaction has committed.
   */
  ownerWithin(
    at: number,
    /** Who the audit log names when the write isn't the owner's own: the engine, acting under an authority the owner wrote. */
    by: Parameters<AuditLog["record"]>[0] = { kind: "user" },
  ): {
    create(project: string, name: string): string;
    place(workstream: string, tasks: Array<{ project: string; id: string; createdAt: number; expectedTaskRevision: number }>): void;
    finish(): void;
  } {
    if (!this.db.isTransaction) throw new Error("ownerWithin is called inside the caller's write transaction.");
    const revision = this.one<{ revision: number }>("SELECT revision FROM workstream_revision")!.revision;
    const next = revision + 1;
    let changed = false;
    const unconfirmed: Confirm = () => "";
    const act = (action: "create" | "place-tasks", fields: Record<string, unknown>) => {
      const done = this.plan(action, fields)(next, at, unconfirmed);
      if (!done) return null;
      changed = true;
      this.audit.record(by, `workstream-${action}`, done.subject, `revision ${next}`, done.note ?? null, at);
      return done;
    };
    return {
      create: (project, name) => act("create", { project, name })!.workstream as string,
      place: (workstream, tasks) => {
        act("place-tasks", { workstream, tasks });
      },
      finish: () => {
        if (changed) this.run("UPDATE workstream_revision SET revision = ?", next);
      },
    };
  }

  /** The snapshot, inside a caller's transaction or in one of its own. */
  now(): WorkstreamsSnapshot {
    return this.db.isTransaction ? this.view() : this.snapshot();
  }

  /**
   * The same for session organization (src/organize.ts): a workstream made for a session, cleared away once it is empty,
   * or brought back, by the paths and checks of the owner's own actions and never recorded as the owner's: `actor` is
   * the session or the engine that did it. Whether a workstream may be cleared is the caller's to have checked.
   */
  organizeWithin(
    at: number,
    actor: Parameters<AuditLog["record"]>[0],
    /** What the audit log says it was for. The project coordinator's create says so (src/team-coordination.ts). */
    note = "Session organization",
  ): { create(project: string, name: string): string; archive(workstream: string): void; restore(workstream: string): void } {
    if (!this.db.isTransaction) throw new Error("organizeWithin is called inside the caller's write transaction.");
    const act = (action: "create" | "archive" | "restore", fields: Record<string, unknown>) => {
      const next = this.one<{ revision: number }>("SELECT revision FROM workstream_revision")!.revision + 1;
      const done = this.plan(action, fields)(next, at, () => "");
      this.audit.record(actor, `workstream-${action}`, done?.subject ?? null, `revision ${next}`, note, at);
      this.run("UPDATE workstream_revision SET revision = ?", next);
      return done;
    };
    return {
      create: (project, name) => act("create", { project, name })!.workstream as string,
      archive: (workstream) => void act("archive", { workstream }),
      restore: (workstream) => void act("restore", { workstream }),
    };
  }

  /**
   * Where the record places a session, with what put it there: the owner's newest choice, by its place in that
   * history, or the checkout binding it was matched through, by its generation. Null where neither does. A value to
   * compare and nothing else (src/team-recipient.ts): which workstream a session is shown under gives it nothing.
   */
  placementMark(session: string): unknown[] | null {
    const choice = this.one<{ seq: number; target: string; workstream: string | null; project: string | null }>(
      "SELECT seq, target, workstream, project FROM workstream_session_choices WHERE session = ? ORDER BY seq DESC LIMIT 1",
      session,
    );
    if (choice && choice.target !== "automatic") return ["choice", Number(choice.seq), choice.target, choice.workstream, choice.project];
    const match = this.one<{ binding: string; generation: number; workstream: string; project: string }>(
      "SELECT binding, generation, workstream, project FROM workstream_session_matches WHERE session = ?",
      session,
    );
    return match ? ["match", match.binding, Number(match.generation), match.workstream, match.project] : null;
  }

  /** Goes up with every change of the organization: a cheap way to know that nothing changed. */
  revision(): number {
    return this.one<{ revision: number }>("SELECT revision FROM workstream_revision")!.revision;
  }

  /** Whether the owner ever placed a task or a session in a workstream, or bound a checkout to it. */
  ownerUsed(workstream: string): boolean {
    return !!this.one(
      `SELECT 1 FROM workstream_task_placements WHERE workstream = ?1 UNION ALL SELECT 1 FROM workstream_session_choices WHERE workstream = ?1
        UNION ALL SELECT 1 FROM workstream_bindings WHERE workstream = ?1 LIMIT 1`,
      workstream,
    );
  }

  /** Whether any workstream of a project, other than `except`, has this name's key, or had it: hidden, archived and renamed ones too. */
  nameUsed(project: string, key: string, except = ""): boolean {
    return !!this.one(
      `SELECT 1 FROM workstream_initiative_members m JOIN workstreams w ON w.id = m.stream WHERE w.project = ? AND m.normalized = ? AND w.id <> ? LIMIT 1`,
      project,
      key,
      except,
    );
  }

  /**
   * Why the owner's create would refuse this name in this project now, or null: the create's own checks, read
   * without writing anything. For the card of a plan that proposes a new workstream (src/team-plans.ts).
   */
  createRefusal(project: string, name: string): { code: string; message: string } | null {
    try {
      const written = label(name, "name", WORKSTREAM_LIMITS.name);
      if (!this.real(project)) throw new WorkstreamError("unknown-project", NOT_A_PROJECT);
      this.admit(project, written);
      return null;
    } catch (error) {
      if (error instanceof WorkstreamError) return { code: error.code, message: error.message };
      throw error;
    }
  }

  /**
   * The engine's look at the sessions it has just stored records for, named by their keys (`read`): each one's
   * recorded folder against the bound checkouts as they are verified now. The first look after a start, and the one
   * after a look that failed, takes every session instead. Which sessions are new is what the engine read, never the
   * times their records carry. With none named and nothing owed (a whole look, or a checkout a preview saw that isn't
   * saved yet), nothing is read. It is called as the engine reads
   * the agents' logs, never by a page's read. What it finds is committed, and open pages are told, only when
   * something changed: a look at what was already seen writes nothing and tells no one.
   */
  observe(read: Scope = []): boolean {
    const { changed } = this.watch(this.whole ? "all" : read);
    if (changed) this.deps.onChange?.();
    return changed;
  }

  /** One look, and what it found saved. It tells no one: the caller does, once. */
  private watch(scope: Scope): { changed: boolean; matched: Found[] } {
    const none = scope !== "all" && scope.length === 0 && this.glimpsed.size === 0;
    if (!this.deps.checkouts || this.db.isTransaction || none) return { changed: false, matched: [] };
    const at = this.clock();
    try {
      const before = JSON.stringify(this.suggested());
      const live = this.all<Live>(SQL.live);
      const { found, open } = this.look(scope, live, at);
      const { replaced, sighted } = this.news();
      const saved = found.length || replaced.length || sighted.length ? this.save(found, at) : { matched: [], marked: 0 };
      // What was seen is in the ledger now, or was there already.
      this.glimpsed.clear();
      // Suggestions: a look at every session finds them all again, and any other look adds to them. One is dropped
      // once its checkout is bound, or no recent look has seen it.
      if (scope === "all") this.open = open;
      else for (const [root, suggestion] of open) this.open.set(root, suggestion);
      const bound = new Set(this.all<Live>(SQL.live).map((b) => b.root));
      for (const [root, suggestion] of this.open) if (bound.has(root) || suggestion.at <= at - LOOK.recent) this.open.delete(root);
      while (this.open.size > LOOK.suggestions) this.open.delete(this.open.keys().next().value as string);
      if (scope === "all") this.whole = false;
      return { changed: saved.matched.length > 0 || saved.marked > 0 || JSON.stringify(this.suggested()) !== before, matched: saved.matched };
    } catch (error) {
      this.whole = true;
      throw error;
    }
  }

  /** The checkout a folder is in, verified now. Every verification is made here, so that what was seen is remembered. */
  private see(folder: string): Checkout | null {
    const checkout = this.deps.checkouts?.verify(folder) ?? null;
    if (checkout) {
      const turn = this.turn(checkout.root);
      const glimpse = this.glimpsed.get(checkout.root);
      // One from before the root's newest binding says nothing of what was seen since.
      if (glimpse?.turn === turn) glimpse.identities.add(checkout.identity);
      else this.glimpsed.set(checkout.root, { turn, identities: new Set([checkout.identity]) });
    }
    return checkout;
  }

  private turn(root: string): number {
    return this.one<{ turn: number }>(SQL.turn, root)!.turn;
  }

  /** Whether a checkout other than this one was seen at a root since its newest binding, and isn't saved yet. */
  private glimpsedOther(root: string, identity: string): boolean {
    const glimpse = this.glimpsed.get(root);
    return !!glimpse && glimpse.turn === this.turn(root) && [...glimpse.identities].some((seen) => seen !== identity);
  }

  /**
   * Whether a checkout is the only one known at its root: the one of the root's newest binding, or of its sighting
   * when it was never bound, with no other seen there since. A root with neither has nothing against it.
   */
  private unbroken({ root, identity }: Checkout): boolean {
    if (this.glimpsedOther(root, identity)) return false;
    const last = this.one<BindingRow>(SQL.last, root);
    if (last) return last.identity === identity && last.reason !== "changed";
    const sighting = this.one<Sighting>(SQL.sighting, root);
    return !sighting || (sighting.identity === identity && !sighting.changed);
  }

  /**
   * What the checkouts seen add to the ledger as it is now. A root's newest binding is `replaced` when another
   * checkout was seen there since, whether it is active or has ended. A root never bound is `sighted` when it is seen
   * for the first time, and once more when another checkout is.
   */
  private news(): { replaced: BindingRow[]; sighted: Sighting[] } {
    const replaced: BindingRow[] = [];
    const sighted: Sighting[] = [];
    for (const [root, { identities }] of this.glimpsed) {
      const last = this.one<BindingRow>(SQL.last, root);
      if (last) {
        if (last.reason !== "changed" && this.glimpsedOther(root, last.identity)) replaced.push(last);
        continue;
      }
      const kept = this.one<Sighting>(SQL.sighting, root);
      const identity = kept?.identity ?? [...identities][0];
      const changed = kept?.changed || this.glimpsedOther(root, identity) ? 1 : 0;
      if (changed !== kept?.changed) sighted.push({ root, identity, changed });
    }
    return { replaced, sighted };
  }

  /**
   * What the sessions' recorded folders say now, read from the file system outside any write. Nothing is stored.
   * A session is found for a binding only when its folder is verified to be in exactly the bound checkout, with the
   * identities the owner bound, and the session began no earlier than that generation's lower bound (`bind`): a
   * session recorded at a path where another checkout stood before is never attached to the one standing there now.
   */
  private look(scope: Scope, live: Live[], at: number): { found: Found[]; open: Open } {
    const checkouts = this.deps.checkouts as Checkouts;
    const bound = new Map(live.map((b) => [b.root, b]));
    const roots = [...new Set([...bound.keys(), ...this.all<{ root: string }>(SQL.unbroken).map((b) => b.root)])];
    // Every session: with nothing ever bound, only recent ones are read, since all a look can find for them is a
    // suggestion. Named sessions: each is read once, by its key alone, and they are taken newest first as well.
    const rows =
      scope === "all"
        ? this.all<Seen>(SQL.unplaced, roots.length ? -1 : at - LOOK.recent)
        : [...new Set(scope)].flatMap((key) => this.all<Seen>(SQL.unplacedOne, key)).sort((a, b) => b.updatedAt - a.updatedAt);
    const verified = new Map<string, Checkout | null>();
    const found: Found[] = [];
    const open: Open = new Map();
    for (const row of rows) {
      const recent = row.updatedAt > at - LOOK.recent;
      // Each folder is verified once in a look. The rows come newest first, so a folder's most recent session decides
      // whether one outside every bound checkout is looked at.
      let checkout = verified.get(row.cwd);
      if (checkout === undefined) {
        checkout = recent || checkouts.inside(row.cwd, roots) ? this.see(row.cwd) : null;
        verified.set(row.cwd, checkout);
      }
      if (!checkout) continue;
      // Another checkout may stand where one was bound: nothing is matched then, and the ledger keeps that it was seen.
      const binding = bound.get(checkout.root);
      const same = binding?.identity === checkout.identity;
      if (this.deps.sessions(row.session) !== "top") continue;
      if (binding && same) {
        if (row.startedAt !== null && row.startedAt >= binding.since) found.push({ ...row, binding });
      } else if (recent) open.set(checkout.root, { project: checkout.project, at });
    }
    return { found, open };
  }

  /**
   * Saves what a look found and what was seen, in one write, each part checked again as the ledger is now. A binding
   * is marked replaced only while it is still its root's newest, and once: an active one is suspended, and a
   * suspended or retired one stays so and keeps the reason. A session is matched only while that generation is still
   * active in an active workstream, and the session is still a top session with the same recorded folder, no match and
   * no choice of the owner's. Whatever no longer holds is left out. A sighting is no part of the organization anyone
   * is shown: a write that saves nothing else takes no revision.
   */
  private save(found: Found[], at: number): { matched: Found[]; marked: number } {
    const matched: Found[] = [];
    let marked = 0;
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const revision = this.one<{ revision: number }>("SELECT revision FROM workstream_revision")!.revision + 1;
      const current = (b: Live) => {
        const now = this.one<BindingRow>(SQL.binding, b.id);
        return now?.state === "active" && now.generation === b.generation;
      };
      const { replaced, sighted } = this.news();
      for (const s of sighted) this.run(SQL.sight, s.root, s.identity, s.changed);
      for (const b of replaced) {
        const active = b.state === "active";
        this.run(SQL.hold, active ? "inactive" : b.state, "changed", revision, b.id, b.generation);
        this.audit.record(SYSTEM, active ? "workstream-suspend" : "workstream-replaced", b.id, `revision ${revision}`, "changed", at);
        marked++;
      }
      for (const f of found) {
        const b = f.binding;
        if (!current(b) || this.stream(b.workstream).state !== "active") continue;
        const now = this.one<Seen>(SQL.unplacedOne, f.session);
        if (!now || now.cwd !== f.cwd || now.startedAt !== f.startedAt || this.deps.sessions(f.session) !== "top") continue;
        this.run(SQL.match, f.session, b.id, b.generation, b.workstream, b.project, revision, at);
        matched.push(f);
      }
      if (matched.length) this.audit.record(SYSTEM, "workstream-match", null, `revision ${revision}`, counted(matched.length, "session"), at);
      if (matched.length || marked) this.run("UPDATE workstream_revision SET revision = ?", revision);
      this.db.exec("COMMIT");
    } catch (error) {
      if (this.db.isTransaction) this.db.exec("ROLLBACK");
      throw error;
    }
    return { matched, marked };
  }

  /** Checks what an action asks for on its own, and returns the change to make inside the write transaction. */
  private plan(action: string, a: Record<string, unknown>): Change {
    switch (action) {
      case "resolve-earlier": {
        const { receipt, decision } = a;
        if (!this.earlierTables || typeof receipt !== "string" || !receipt || (decision !== "close" && decision !== "detach" && decision !== "reset"))
          throw invalid("Choose a decision from Earlier decisions.");
        return (revision, _at, confirm) => {
          // No old caller grant survives restart. Close as expired, never approve or infer a decline.
          // The original trigger records suppression on detach. Only an ended link or declined proposal
          // permits a reset, for that session in that incarnation, as before.
          const sql =
            decision === "close"
              ? "UPDATE initiative_proposals SET state='expired',revision=? WHERE receipt=? AND state='pending'"
              : decision === "detach"
                ? "UPDATE initiative_associations SET ended='detached',ended_at=? WHERE receipt=? AND ended IS NULL"
                : `UPDATE initiative_suppression SET suppressed=0,revision=? WHERE suppressed=1 AND (incarnation,session) IN (
                  SELECT incarnation,session FROM initiative_associations WHERE receipt=? AND ended IS NOT NULL
                  UNION SELECT incarnation,session FROM initiative_proposals WHERE receipt=? AND state='declined')`;
          const rows = this.all(sql + " RETURNING incarnation,session", revision, receipt, ...(decision === "reset" ? [receipt] : []));
          if (rows.length !== 1) throw new WorkstreamError("stale", "This earlier decision is no longer available. Refresh the history.");
          confirm(decision, receipt, rows[0]);
          return { subject: receipt, note: decision };
        };
      }
      case "create-and-join": {
        const project = scope(a.project);
        const name = label(a.name, "name", WORKSTREAM_LIMITS.name);
        const key = initiativeKey(name);
        if (!key) throw invalid("Use a plain Workstream name without formatting controls.");
        const session = sessionKey(a.session);
        if (typeof a.replaceChoice !== "boolean") throw invalid("Confirm whether to replace an existing placement.");
        return (revision, at, confirm) => {
          if (project && !this.real(project)) throw new WorkstreamError("unknown-project", NOT_A_PROJECT);
          const prior = this.one<ChoiceRow>(SQL.choice, session);
          if (!!(prior && prior.target !== "automatic") !== a.replaceChoice)
            throw new WorkstreamError("stale", "Review the current placement before replacing it.");
          // Only the shortcut rejects normalized duplicates, including archived and former names.
          // A missing reply must never turn a second attempt into a second stream.
          if (
            this.nameUsed(project, key) ||
            this.all<{ name: string }>("SELECT name FROM workstreams WHERE project=?", project).some((row) => initiativeKey(row.name) === key)
          )
            throw new WorkstreamError("name-taken", "This project already uses or previously used that name. Check existing and archived workstreams.");
          const id = this.add(project, name, revision, at);
          // Reuse the full owner placement path, including the current hierarchy check.
          // Both changes share the same BEGIN IMMEDIATE, revision, audit and notification.
          this.plan("place-sessions", { sessions: [session], target: { kind: "workstream", workstream: id } })(revision, at, confirm);
          return { subject: id, workstream: id, note: "Created and placed one session" };
        };
      }
      case "create": {
        const project = scope(a.project);
        const name = label(a.name, "name", WORKSTREAM_LIMITS.name);
        return (revision, at) => {
          if (project && !this.real(project)) throw new WorkstreamError("unknown-project", NOT_A_PROJECT);
          const id = this.add(project, name, revision, at);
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
          reserveName(this.db, stream.project, id, name);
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
          // Its position, its tasks, its sessions and their matches stay as they are, to be read under Archived and
          // restored. Storage suspends its bindings with it (migration 29): an archived workstream matches nothing new.
          if (
            this.earlierTables &&
            this.one(
              "SELECT 1 FROM initiative_associations WHERE stream=? AND ended IS NULL UNION ALL SELECT 1 FROM initiative_proposals WHERE stream=? AND state='pending'",
              id,
              id,
            )
          )
            throw new WorkstreamError("initiative", "Open Earlier decisions to close pending proposals and detach active associations before archiving.");
          this.archiveChecked(id, revision, at);
          return { subject: id };
        };
      }
      case "restore": {
        const id = ident(a.workstream, "workstream");
        const renamed = a.name === undefined ? null : label(a.name, "name", WORKSTREAM_LIMITS.name);
        // A volume's identity is qualified here, before the write. What each checkout is now is read again inside it.
        for (const b of this.all<BindingRow>(SQL.suspended, id)) this.see(b.root);
        return (revision, at) => {
          const stream = this.stream(id);
          if (stream.state !== "archived") throw new WorkstreamError("not-archived", `"${stream.name}" isn't archived.`);
          const name = renamed ?? stream.name;
          // It becomes active again, so it needs room among its project's active workstreams, as a new one does.
          this.roomFor(stream.project);
          // A taken name is never resolved here: the owner restores under another.
          this.nameFree(stream.project, name);
          this.run(SQL.restore, name, nearestFree(stream.position, this.positions(stream.project)), revision, at, id);
          reserveName(this.db, stream.project, id, name);
          // Each of its suspended bindings is verified again. One whose checkout was bound elsewhere meanwhile, is
          // gone or was replaced stays inactive, with the reason: nothing is taken back, and the owner decides. Any
          // later binding of its root reassigned it, even one archived or unbound since. One another checkout was
          // seen in the place of stays so too, though its own stands there again: only a rebind takes that up.
          let matching = false;
          for (const b of this.all<BindingRow>(SQL.suspended, id)) {
            const now = this.see(b.root);
            const reassigned = this.one<BindingRow>(SQL.last, b.root)?.id !== b.id;
            const changed = b.reason === "changed" || this.glimpsedOther(b.root, b.identity);
            const reason = reassigned ? "reassigned" : changed ? "changed" : now ? null : "missing";
            if (reason !== b.reason) this.run(SQL.hold, reason ? "inactive" : "active", reason, revision, b.id, b.generation);
            if (!reason) matching = true;
          }
          return matching ? { subject: id, look: "all" } : { subject: id };
        };
      }
      case "bind": {
        const to = ident(a.workstream, "workstream");
        const root = ident(a.path, "path", TASK_LIMITS.project);
        // Verified here, where a volume's identity may still have to be qualified, and again inside the write.
        const seen = this.verified(root);
        return (revision, at, confirm) => {
          const now = this.bindable(root, seen, this.active(to));
          const holder = this.one<BindingRow>(SQL.holder, root);
          const held = holder?.workstream === to && holder.identity === now.identity;
          // Its one active binding is another workstream's, or an earlier checkout's at this path: the owner rebinds it.
          if (holder && !held) throw new WorkstreamError("bound", BOUND);
          if (!held) this.roomToBind(to);
          // What the owner confirms: this checkout, as it is verified inside this write, for this workstream.
          confirm(to, now.identity, this.unbroken(now), holder ? [holder.id, holder.generation] : null);
          if (held) return null;
          const bound = this.bind(randomUUID(), 1, to, now, revision, at);
          return { subject: bound.id, binding: bound.id, bound, look: "all" };
        };
      }
      case "unbind": {
        const id = ident(a.binding, "binding");
        return (revision, at) => {
          const b = this.binding(id);
          if (b.state === "retired") return null;
          // New matches stop. Those it made are kept, and stay where they are until the owner moves them.
          const affected = this.shown(id);
          this.run(SQL.retire, revision, at, id, b.generation);
          return { subject: id, binding: id, affected };
        };
      }
      case "rebind": {
        const id = ident(a.binding, "binding");
        const to = ident(a.workstream, "workstream");
        const before = this.one<BindingRow>(SQL.binding, id);
        const seen = before ? this.verified(before.root) : null;
        return (revision, at, confirm) => {
          const b = this.binding(id);
          if (b.state === "retired") throw new WorkstreamError("unbound", UNBOUND);
          // The checkout as it is now, confirmed by the owner: one made again at the same path is bound afresh here.
          const now = this.bindable(b.root, seen, this.active(to));
          const holder = this.one<BindingRow>(SQL.holder, b.root);
          if (holder && holder.id !== id) throw new WorkstreamError("bound", BOUND);
          if (b.workstream !== to) this.roomToBind(to);
          // What the owner confirms: this checkout, as it is verified inside this write, and the generation it replaces.
          const unbroken = this.unbroken(now);
          confirm(to, now.identity, unbroken, [id, b.generation, b.workstream, b.state, b.reason]);
          if (b.state === "active" && b.workstream === to && unbroken) return null;
          // The generation is retired with its matches kept, and the next one decides only what is matched from now:
          // sessions with no match and no choice of the owner's. No session already placed is moved.
          const affected = this.shown(id);
          this.run(SQL.retire, revision, at, id, b.generation);
          const bound = this.bind(id, b.generation + 1, to, now, revision, at);
          return { subject: id, binding: id, affected, bound, look: "all" };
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
          if (!moved) return null;
          const done = { subject: workstream ?? project, note: `${to.kind}: ${counted(moved, "session")}` };
          // A session the owner returns to Automatic shows where its match put it. One with no match is looked at now.
          return to.kind === "automatic" ? { ...done, look: sessions } : done;
        };
      }
      default:
        throw invalid("Unsupported workstream action.");
    }
  }

  // History contains only confirmed results. Every eligible input pin was Automatic, never a prior explicit choice.
  // W2 is the only authority for checkout identity. The candidate is advice, never a binding or a match.
  private suggestCheckouts(snapshot: WorkstreamsSnapshot, draft: GroupDraft) {
    if (!this.deps.checkouts) return [];
    const open = new Set(snapshot.suggestions.filter((s) => s.project === draft.project).map((s) => s.root));
    if (!open.size) return [];
    const support = new Map<string, GroupDraft["rows"]>();
    const verified = new Map<string, Checkout | null>();
    for (const row of draft.rows) {
      const seen = this.one<{ cwd: string; started: number | null }>("SELECT cwd,started_at started FROM sessions WHERE key=?", row.session);
      if (!seen?.cwd || seen.started === null) continue;
      if (!verified.has(seen.cwd)) verified.set(seen.cwd, this.see(seen.cwd));
      const c = verified.get(seen.cwd);
      if (
        !c ||
        !open.has(c.root) ||
        c.project !== draft.project ||
        seen.started < c.since ||
        !this.unbroken(c) ||
        snapshot.bindings.some((b) => b.root === c.root)
      )
        continue;
      const members = support.get(c.root) ?? [];
      members.push(row);
      support.set(c.root, members);
    }
    return [...support].map(([root, rows]) => {
      const targets = new Set(rows.map((r) => r.target));
      return { root, target: targets.size === 1 ? rows[0].target : null, sessions: rows.map((r) => r.session) };
    });
  }
  // A partial inverse consumes only its own rows. The immutable original remains the retry receipt.
  private remainingGroup(outcome: string): GroupReceipt {
    const batch = JSON.parse(outcome) as GroupReceipt;
    const unpinned = new Set<string>();
    const archived = new Set<string>();
    for (const row of this.all<{ outcome: string }>("SELECT outcome FROM workstream_batches WHERE undo_of=?", batch.id)) {
      const inverse = JSON.parse(row.outcome) as GroupReceipt;
      for (const p of inverse.pins) unpinned.add(p.session);
      for (const w of inverse.streams) archived.add(w);
    }
    return { ...batch, pins: batch.pins.filter((p) => !unpinned.has(p.session)), streams: batch.streams.filter((w) => !archived.has(w)) };
  }
  private recentGroups(project: string): GroupReceipt[] {
    return this.all<{ outcome: string }>(
      "SELECT outcome FROM workstream_batches b WHERE project=? AND undo_of IS NULL ORDER BY revision DESC LIMIT 20",
      project,
    )
      .map((r) => this.remainingGroup(r.outcome))
      .filter((r) => r.pins.length || r.streams.length);
  }
  private grouping(action: string, a: Record<string, unknown>, requestHash: string): Change {
    const project = scope(a.project);
    const visible = visibleKeys(a.visible);
    if (!project) throw invalid("Select a project.");
    const undo = action === "undo-grouping";
    const readList = <T>(v: unknown, max: number, read: (item: unknown) => T, key: (item: T) => string) =>
      Array.isArray(v) && !v.length ? [] : batch(v, "selection", max, read, key);
    const creates = undo
      ? []
      : readList(
          a.creates,
          20,
          (v) => {
            if (!isObject(v) || Object.keys(v).sort().join() !== "name,ref" || typeof v.ref !== "string" || !/^g[0-9]{1,2}$/.test(v.ref))
              throw invalid("Invalid group.");
            const name = label(v.name, "name", WORKSTREAM_LIMITS.name);
            if (name !== v.name || /[\p{Cf}\p{Zl}\p{Zp}]/u.test(name)) throw invalid("Choose a plain workstream name.");
            return { ref: v.ref, name };
          },
          (c) => c.ref,
        );
    const pins = undo
      ? []
      : readList(
          a.pins,
          WORKSTREAM_LIMITS.batch,
          (v) => {
            if (!isObject(v) || Object.keys(v).sort().join() !== "session,target") throw invalid("Invalid pin.");
            return { session: sessionKey(v.session), target: ident(v.target, "target") };
          },
          (p) => p.session,
        );
    const unpin = undo ? readList(a.unpin, WORKSTREAM_LIMITS.batch, sessionKey, (x) => x) : [];
    const archive = undo
      ? readList(
          a.archive,
          20,
          (x) => ident(x, "workstream"),
          (x) => x,
        )
      : [];
    if (!(pins.length + creates.length + unpin.length + archive.length)) throw invalid("Select a change.");
    return (revision, at, confirm) => {
      if (!this.real(project)) throw invalid("Project unavailable.");
      const view = this.view();
      const streams: string[] = [];
      const placed: GroupReceipt["pins"] = [];
      const effects: GroupEffects = { creates: creates.map((c) => c.name), archive: [], placements: [] };
      let id: string;
      let undoOf: string | null = null;
      if (!undo) {
        const facts = groupFacts(this.db, this.deps, view, project, visible);
        if (facts.draft !== a.draft) throw new WorkstreamError("stale", "The supporting evidence changed. Refresh suggestions.");
        id = confirm(requestHash, facts.draft);
        const mapped = new Map<string, string>();
        const allowed = clusterEvidence(facts.input).groups;
        for (const c of creates) {
          if (!allowed.some((g) => g.ref === c.ref)) throw invalid("Unknown proposed group.");
          if (this.one(SQL.holding, project, c.name))
            throw new WorkstreamError("name-taken", "Choose another name. An active or archived workstream has this name.");
          const target = this.add(project, c.name, revision, at);
          mapped.set(c.ref, target);
          streams.push(target);
        }
        for (const p of pins) {
          const row = facts.selected.find((s) => s.session === p.session);
          if (!row?.evidence.some((e) => e.kind === "claim")) throw invalid("This session is not eligible to pin.");
          const target = mapped.get(p.target) ?? p.target;
          if (this.active(target).project !== project) throw invalid("Choose an active workstream of this project.");
          effects.placements.push({ session: p.session, children: row.children, before: "Automatic", after: this.active(target).name });
          this.run(SQL.choose, p.session, "workstream", target, null, revision, at);
          placed.push({ session: p.session, target });
        }
      } else {
        if (typeof a.receipt !== "string" || !FINGERPRINT.test(a.receipt)) throw invalid("Expected a grouping receipt.");
        const saved = this.one<{ outcome: string }>(
          "SELECT outcome FROM workstream_batches b WHERE project=? AND fingerprint=? AND undo_of IS NULL",
          project,
          a.receipt,
        );
        if (!saved) throw invalid("This batch is missing or already undone.");
        const original = this.remainingGroup(saved.outcome);
        undoOf = original.id;
        const changes = [];
        const reverting = groupFacts(this.db, this.deps, { ...view, sessions: view.sessions.filter((s) => !unpin.includes(s.session)) }, project, visible);
        for (const key of unpin) {
          const pin = original.pins.find((p) => p.session === key);
          const current = this.one<{ target: string; revision: number; workstream: string }>(
            "SELECT target,revision,workstream FROM workstream_session_choices WHERE session=? ORDER BY seq DESC LIMIT 1",
            key,
          );
          const s = this.one<{ cwd: string }>("SELECT cwd FROM sessions WHERE key=? AND updated_at IS NOT NULL", key);
          if (
            !pin ||
            !visible.includes(key) ||
            current?.revision !== original.revision ||
            current.target !== "workstream" ||
            current.workstream !== pin.target ||
            !s?.cwd ||
            this.deps.projects.contactProject(s.cwd)?.id !== project
          )
            throw invalid("The session or its choice changed. Deselect it and review again.");
          this.top(key);
          const branch = this.all<{ key: string; parent: string }>(
            "WITH RECURSIVE branch(key,parent) AS (SELECT key,parent FROM sessions WHERE key=? UNION SELECT s.key,s.parent FROM sessions s JOIN branch b ON s.parent=b.key) SELECT * FROM branch ORDER BY key",
            key,
          );
          if (branch.some((c) => !visible.includes(c.key))) throw invalid("The branch includes a hidden session. Review archived sessions first.");
          if (
            this.one(
              "SELECT 1 FROM work_claims WHERE session=? AND state='active' UNION ALL SELECT 1 FROM work_reviews WHERE session=? AND state='active'",
              key,
              key,
            )
          )
            throw invalid("This session has active work. Deselect it and review again.");
          const row = reverting.selected.find((s) => s.session === key);
          if (!row) throw invalid("This branch has conflicting or unverifiable work. Deselect it and review again.");
          const bindings = view.bindings.filter((b) => b.state === "active" && b.project === project);
          if (bindings.length) {
            const verified = this.see(s.cwd);
            if (!verified || verified.project !== project || bindings.some((b) => b.root === verified.root))
              throw invalid("Automatic may match a checkout. Review this session separately using Display under.");
          }
          effects.placements.push({ session: key, children: row.children, before: this.stream(pin.target).name, after: "Automatic · General" });
          changes.push([key, s.cwd, branch]);
          this.run(SQL.choose, key, "automatic", null, null, revision, at);
          placed.push(pin);
        }
        for (const target of archive) {
          if (
            !original.streams.includes(target) ||
            this.one(
              "SELECT 1 FROM initiative_associations WHERE stream=? AND (ended IS NULL OR revision>?) UNION ALL SELECT 1 FROM initiative_proposals WHERE stream=? AND (state='pending' OR revision>?)",
              target,
              original.revision,
              target,
              original.revision,
            ) ||
            this.active(target).revision !== original.revision ||
            view.matches.some((x) => x.workstream === target) ||
            view.bindings.some((x) => x.workstream === target) ||
            this.one("SELECT 1 FROM workstream_task_placements WHERE workstream=?", target) ||
            this.one("SELECT 1 FROM workstream_session_choices WHERE workstream=? AND revision<>?", target, original.revision) ||
            this.view().sessions.some((x) => x.target.kind === "workstream" && x.target.workstream === target)
          )
            throw invalid("A created stream changed or still has associations. Leave it in place.");
          effects.archive.push(this.active(target).name);
          this.archiveChecked(target, revision, at);
          streams.push(target);
        }
        id = confirm(requestHash, changes, reverting.draft, effects);
      }
      const result: GroupReceipt = { id, revision, at, streams, pins: placed, undoOf };
      this.run(
        "INSERT INTO workstream_batches(fingerprint,request_hash,project,revision,at,outcome,undo_of) VALUES(?,?,?,?,?,?,?)",
        id,
        requestHash,
        project,
        revision,
        at,
        JSON.stringify(result),
        undoOf,
      );
      return { subject: id, groupReceipt: result, effects, note: counted(placed.length, "session"), ...(unpin.length ? { look: unpin } : {}) };
    };
  }
  // ---- importing a browser's grouping ----

  /** The change an import makes: what `converted` finds it comes to, confirmed, then written with its receipt. */
  private importing(request: ImportRequest): Change {
    return (revision, at, confirm) => {
      const { grouping, source, decided } = request;
      const { groups, entries } = this.converted(request);
      const shown: WorkstreamImportView = { format: BROWSER_GROUPING, source, at: null, revision: null, groups, entries, problems: grouping.problems };
      const id = confirm(source, decided, groups, entries);
      // A preview of an import already made at this revision. Its write would answer the receipt.
      if (this.one(SQL.receipt, id)) return { subject: id, shown, still: true };
      const made = new Map<string, string>();
      for (const g of groups) if (g.outcome === "created") made.set(groupKey(g), this.add(g.project, g.preview?.as ?? g.name, revision, at));
      const where = (e: WorkstreamImportEntry) => e.workstream ?? (e.outcome === "placed" && e.group ? (made.get(groupKey(e.group)) ?? null) : null);
      const moved = { task: 0, session: 0 };
      for (const e of entries) {
        if (e.outcome !== "placed") continue;
        const to = where(e);
        if (e.kind === "task") this.run(SQL.place, e.project, e.id, e.createdAt, e.preview?.taskRevision ?? null, to, e.milestone, revision, at);
        else this.run(SQL.choose, e.session, to ? "workstream" : "unassigned", to, null, revision, at);
        moved[e.kind]++;
      }
      // A label sent to another workstream than before, or to one for the first time, decides what later imports do. It
      // takes a revision though nothing moves: no earlier preview or receipt is of the mapping as it is now.
      const remapped = groups.filter(
        (g) => g.outcome === "used" && this.one<{ workstream: string }>(SQL.mapping, g.project, g.name)?.workstream !== g.workstream,
      ).length;
      const still = made.size + moved.task + moved.session + remapped === 0;
      this.run(SQL.record, id, BROWSER_GROUPING, source, decided, revision - 1, still ? revision - 1 : revision, at);
      for (const g of groups) this.run(SQL.recordGroup, id, g.project, g.name, g.outcome, g.reason, g.workstream ?? made.get(groupKey(g)) ?? null);
      for (const e of entries) this.run(SQL.recordEntry, id, e.kind, subjectOf(e), e.outcome, e.reason, where(e));
      const note = [counted(made.size, "workstream"), counted(moved.task, "task"), counted(moved.session, "session")];
      if (remapped) note.push(counted(remapped, "mapping"));
      return { subject: id, note: note.join(", "), shown, still };
    };
  }

  /**
   * What an import comes to with the ledger, the tasks and the sessions as they are now. Nothing is written. A
   * workstream is made only for an entry that will be placed in it, or when the owner asked for it: labels whose tasks
   * and sessions are gone leave no empty ones behind.
   */
  private converted({ grouping, ...decisions }: ImportRequest): { groups: WorkstreamImportGroup[]; entries: WorkstreamImportEntry[] } {
    const groups = new Map(grouping.groups.map((g) => [groupKey(g), this.importGroup(g, decisions.groups.get(groupKey(g)))]));
    const groupOf = (g: GroupName) => groups.get(groupKey(g)) as WorkstreamImportGroup;
    const entries: WorkstreamImportEntry[] = [
      ...grouping.tasks.map((t) => this.importTask(t, groupOf(t.group), decisions.tasks.get(t.key))),
      ...grouping.sessions.map((s) => this.importSession(s, s.group && groupOf(s.group), decisions.sessions.get(s.session))),
    ];
    const placing = new Map<string, WorkstreamImportEntry[]>();
    for (const e of entries) {
      if (e.outcome !== "placed" || !e.group) continue;
      const key = groupKey(e.group);
      const others = placing.get(key);
      if (others) others.push(e);
      else placing.set(key, [e]);
    }
    const room = new Map<string, number>();
    for (const [key, g] of groups) {
      if (g.outcome !== "created") continue;
      const placed = placing.get(key) ?? [];
      const chosen = decisions.groups.has(key);
      const left = room.get(g.project) ?? WORKSTREAM_LIMITS.workstreams - this.one<{ n: number }>(SQL.activeCount, g.project)!.n;
      if (left <= 0 && chosen) throw new WorkstreamError("limit", TOO_MANY);
      if (left > 0 && (chosen || placed.length)) {
        room.set(g.project, left - 1);
        continue;
      }
      Object.assign(g, { outcome: "skipped", reason: placed.length ? "limit" : "nothing-to-place" });
      for (const e of placed) Object.assign(e, { outcome: "skipped", reason: "group" });
    }
    return { groups: [...groups.values()], entries };
  }

  /**
   * Where a label goes. By default: to the workstream an earlier import recorded for it, by id, while that is active;
   * to a new one when no workstream of the project has or had the label as its name; nowhere otherwise.
   */
  private importGroup({ project, name }: GroupName, decision?: GroupDecision): WorkstreamImportGroup {
    const recorded = this.one<{ workstream: string }>(SQL.mapping, project, name);
    const mapped = recorded && this.stream(recorded.workstream);
    const named = this.one<WorkstreamView>(SQL.holding, project, name);
    const existing = mapped ?? named;
    const status = existing
      ? existing.state === "archived"
        ? ("archived" as const)
        : mapped
          ? ("mapped" as const)
          : ("same-name" as const)
      : !project || this.real(project)
        ? ("new" as const)
        : ("unavailable" as const);
    const sameName = named?.state === "active" && named.id !== existing?.id ? named.id : null;
    const group = (
      outcome: WorkstreamImportGroup["outcome"],
      more: { reason?: WorkstreamImportReason; workstream?: string; as?: string },
    ): WorkstreamImportGroup => ({
      project,
      name,
      outcome,
      reason: more.reason ?? null,
      workstream: more.workstream ?? null,
      preview: { status, existing: existing?.id ?? null, sameName, as: more.as ?? null },
    });
    if (!decision) {
      if (status === "new") return group("created", { as: name });
      if (status === "mapped") return group("used", { workstream: existing?.id });
      return group("skipped", { reason: status === "unavailable" ? "unknown-project" : status });
    }
    if (decision.use === "skip") return group("skipped", { reason: "owner" });
    if (decision.use === "workstream") {
      const to = this.active(decision.workstream);
      if (to.project !== project) throw new WorkstreamError("other-project", `"${to.name}" isn't in the project of "${name}".`);
      return group("used", { workstream: to.id });
    }
    if (project && !this.real(project)) throw new WorkstreamError("unknown-project", NOT_A_PROJECT);
    // Distinct from every workstream the project has or had: none is doubled under a name, and none kept from a restore.
    if (this.one(SQL.holding, project, decision.as))
      throw new WorkstreamError("name-taken", `A workstream in this project, active or archived, is already named "${decision.as}". Choose another name.`);
    return group("created", { as: decision.as });
  }

  /** A task's entry, by its exact key and as the task is now. */
  private importTask({ key: _key, ...t }: GroupedTask, group: WorkstreamImportGroup, decision?: EntryDecision): WorkstreamImportTask {
    const task = this.one<TaskRow>(SQL.task, t.id);
    const entry = (came: WorkstreamImportOutcome, engine: { workstream: string | null; milestone: string } | null): WorkstreamImportTask => ({
      kind: "task",
      ...t,
      ...came,
      preview: { engine, taskRevision: task?.revision ?? null },
    });
    if (!task || task.project === null) return entry(unavailable("unknown-task"), null);
    if (task.createdAt !== t.createdAt) return entry(unavailable("replaced-task"), null);
    if (task.project !== t.project) return entry(unavailable("project-changed"), null);
    // The owner's newest act on this key, a clearing included, while it applies to the task as it is now.
    const row = this.one<{ workstream: string | null; milestone: string; applies: number }>(SQL.placement, t.project, t.id, t.createdAt);
    const engine = row?.applies ? { workstream: row.workstream, milestone: row.milestone } : null;
    const same = !!engine?.workstream && engine.workstream === group.workstream && milestoneShown(engine.milestone) === milestoneShown(t.milestone);
    const left = !engine && !!this.one(SQL.left, t.id, t.project, t.project);
    const conflict = engine ? (engine.workstream ? "engine-choice" : "engine-cleared") : left ? "left-project" : null;
    return entry(settled(group, same, conflict, decision), engine);
  }

  /** A session's entry: a top session only, with the owner's choice here first, then a match that still stands. */
  private importSession(s: GroupedSession, group: WorkstreamImportGroup | null, decision?: EntryDecision): WorkstreamImportSession {
    const entry = (came: WorkstreamImportOutcome, engine: SessionTarget | null): WorkstreamImportSession => ({
      kind: "session",
      ...s,
      ...came,
      preview: { engine },
    });
    const standing = this.deps.sessions(s.session);
    if (standing !== "top") return entry(unavailable(standing === "subordinate" ? "subordinate-session" : "unknown-session"), null);
    const choice = this.one<ChoiceRow>(SQL.choice, s.session);
    const chose = choice && choice.target !== "automatic" ? chosen(choice) : null;
    const match = chose ? undefined : this.one<{ workstream: string }>(SQL.matched, s.session);
    const engine = chose ?? (match ? ({ kind: "workstream", workstream: match.workstream } as const) : null);
    // Owner choices displace live facts even across roots. Historical
    // suppression is specific to the destination project.
    if (
      this.one(
        "SELECT 1 FROM initiative_associations WHERE session=? AND ended IS NULL UNION ALL SELECT 1 FROM initiative_proposals WHERE session=? AND state='pending' UNION ALL SELECT 1 FROM initiative_protected WHERE session=? AND root=?",
        s.session,
        s.session,
        s.session,
        group?.project ?? null,
      )
    )
      return entry(settled(group, false, "engine-choice", decision), engine);
    const same = group ? engine?.kind === "workstream" && engine.workstream === group.workstream : engine?.kind === "unassigned";
    const conflict = chose ? "engine-choice" : choice ? "engine-cleared" : match ? "engine-match" : null;
    return entry(settled(group, same, conflict, decision), engine);
  }

  /**
   * What is recorded of an import made with this fingerprint, or null. It must be this very request: the same source,
   * decisions and revision. What couldn't be read is never stored, and is answered from the source given.
   */
  private receipt(id: string, expected: number, { grouping, source, decided }: ImportRequest): WorkstreamImportView | null {
    const made = this.one<{ source: string; decisions: string; expected: number; revision: number; at: number }>(SQL.receipt, id);
    if (!made || made.source !== source || made.decisions !== decided || made.expected !== expected) return null;
    const groups = new Map(this.all<WorkstreamImportGroup>(SQL.receiptGroups, id).map((g) => [groupKey(g), g]));
    const rows = this.all<WorkstreamImportOutcome & { kind: string; subject: string }>(SQL.receiptEntries, id);
    const entries = new Map(rows.map((e) => [JSON.stringify([e.kind, e.subject]), e]));
    // The same source has the same groups and entries, so each has its row.
    const groupNow = ({ project, name }: GroupName): WorkstreamImportGroup => {
      const { outcome, reason, workstream } = groups.get(groupKey({ project, name })) as WorkstreamImportGroup;
      return { project, name, outcome, reason, workstream };
    };
    const came = (kind: WorkstreamImportEntry["kind"], subject: string): WorkstreamImportOutcome => {
      const { outcome, reason, workstream } = entries.get(JSON.stringify([kind, subject])) as WorkstreamImportOutcome;
      return { outcome, reason, workstream };
    };
    return {
      format: BROWSER_GROUPING,
      source,
      at: made.at,
      revision: made.revision,
      groups: grouping.groups.map(groupNow),
      entries: [
        ...grouping.tasks.map(({ key, ...t }): WorkstreamImportTask => ({ kind: "task", ...t, ...came("task", key) })),
        ...grouping.sessions.map((s): WorkstreamImportSession => ({ kind: "session", ...s, ...came("session", s.session) })),
      ],
      problems: grouping.problems,
    };
  }

  private view(): WorkstreamsSnapshot {
    // Only probe for history. Ordinary project registration creates an empty root, as it did in schema 32.
    const { revision, earlier } = this.one<{ revision: number; earlier: number }>(
      this.earlierTables
        ? `SELECT revision, EXISTS(SELECT 1 FROM initiative_incarnations UNION ALL SELECT 1 FROM initiative_intake
           UNION ALL SELECT 1 FROM initiative_suppression UNION ALL SELECT 1 FROM initiative_publications) earlier FROM workstream_revision`
        : "SELECT revision, 0 earlier FROM workstream_revision",
    )!;
    return {
      schema: WORKSTREAMS_SCHEMA,
      revision,
      ...(earlier && { hasEarlierDecisions: true as const }),
      workstreams: this.all<WorkstreamView>(SQL.streams).map((r) => ({ ...r })),
      tasks: this.all<PlacementRow>(SQL.placements).map((r) => ({ ...r, applies: !!r.applies })),
      sessions: this.all<ChoiceRow>(SQL.choices).map((r) => choiceView(r, this.deps.sessions(r.session) === "top")),
      bindings: this.all<WorkstreamBindingView>(SQL.bindings).map((r) => ({ ...r })),
      matches: this.all<MatchRow>(SQL.matches).map(({ stands, ...r }) => ({ ...r, applies: !!stands && this.deps.sessions(r.session) === "top" })),
      suggestions: this.suggested(),
    };
  }

  private suggested(): CheckoutSuggestion[] {
    const open = [...this.open].sort(([a], [b]) => (a < b ? -1 : 1));
    return open.map(([root, { project }]) => ({ root, project }));
  }

  /** Checkout verification, or a refusal where this engine has none. */
  private verified(folder: string): Checkout | null {
    if (!this.deps.checkouts) throw new WorkstreamError("unsupported", UNSUPPORTED);
    return this.see(folder);
  }

  /**
   * The checkout at `root` as a write may bind it: verified before the write and again inside it, the same both
   * times, with exactly this canonical root, in the workstream's own project. Never a folder inside a checkout,
   * another spelling of its root, or the project of work that has none.
   */
  private bindable(root: string, seen: Checkout | null, stream: WorkstreamView): Checkout {
    const now = this.verified(root);
    if (!seen || !now || now.identity !== seen.identity || now.root !== root) throw new WorkstreamError("unverified-checkout", UNVERIFIED);
    if (now.project !== stream.project) throw new WorkstreamError("other-project", NOT_ITS_PROJECT);
    return now;
  }

  /**
   * Stores the next generation of a binding, active, with the checkout's facts as they were verified. Its lower bound
   * (`since`) comes from the root's newest binding, under any id and in any state. The same checkout, with no other
   * seen there since, keeps that bound. Where another stood, only what begins from now on can be shown to be in this
   * one, whatever its creation time says. A bound is never lowered, so a checkout that returns later keeps no
   * earlier one. A root never bound before has the checkout's own creation time, unless another was seen there.
   */
  private bind(id: string, generation: number, workstream: string, checkout: Checkout, revision: number, at: number): Live {
    const { project, root, identity } = checkout;
    const last = this.one<BindingRow>(SQL.last, root);
    const since = this.unbroken(checkout) ? (last ?? checkout).since : Math.max(at, checkout.since, last?.since ?? 0);
    this.run(SQL.bind, id, generation, workstream, project, root, identity, since, revision, revision, at);
    return { id, generation, workstream, project, root, identity, since };
  }

  /** A binding as it is now: its newest generation. */
  private binding(id: string): BindingRow {
    const binding = this.one<BindingRow>(SQL.binding, id);
    if (!binding) throw new WorkstreamError("unknown-binding", "That binding doesn't exist.");
    return binding;
  }

  private roomToBind(workstream: string) {
    const bound = this.one<{ n: number }>(SQL.boundCount, workstream)!.n;
    if (bound >= WORKSTREAM_LIMITS.bindings) throw new WorkstreamError("limit", TOO_MANY_BOUND);
  }

  /** The top sessions shown where a binding's matches put them. One the owner placed elsewhere is not among them. */
  private shown(binding: string): string[] {
    const matched = this.all<{ session: string }>(SQL.shown, binding);
    return matched.flatMap(({ session }) => (this.deps.sessions(session) === "top" ? [session] : []));
  }

  private stream(id: string): WorkstreamView {
    const stream = this.one<WorkstreamView>(SQL.stream, id);
    if (!stream) throw new WorkstreamError("unknown-workstream", "That workstream doesn't exist.");
    return stream;
  }

  private archiveChecked(id: string, revision: number, at: number) {
    try {
      this.run(SQL.archive, at, revision, at, id);
    } catch (error) {
      if (error instanceof Error && error.message === "Stop this workstream run before archiving it.") throw invalid(error.message);
      if (error instanceof Error && error.message.includes("Suspend workstream responsibilities first."))
        throw invalid("Suspend the workstream's roles and delegations before archiving.");
      throw error;
    }
  }
  /** A workstream that can be changed and placed in: an archived one is only read, moved out of, or restored. */
  private active(id: string): WorkstreamView {
    const stream = this.stream(id);
    if (stream.state !== "active") throw new WorkstreamError("archived", `"${stream.name}" is archived. Restore it first.`);
    return stream;
  }

  /** Makes a workstream after the project's last active one. An archived one's saved position is not held for it. */
  private add(project: string, name: string, revision: number, at: number): string {
    this.admit(project, name);
    const id = randomUUID();
    this.run(SQL.create, id, project, name, Math.max(0, ...this.positions(project)) + 1, revision, at, at);
    reserveName(this.db, project, id, name);
    return id;
  }

  /** What a new active workstream needs of its project: room, and a name no active one has. */
  private admit(project: string, name: string) {
    this.roomFor(project);
    this.nameFree(project, name);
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
