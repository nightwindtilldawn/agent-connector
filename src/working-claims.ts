// Shared Working State, increment 2 (docs/working-state-claiming.md): agents claim ready tasks in their own project,
// report progress and propose completion, under the owner's per-project setting: Off (the default), Ask or Allow.
//
// A claim lets its session write notes, its claim's progress and completion proposals for that one task. It grants
// nothing else. Every decision runs in one write transaction that first settles what is already due (lapse, expiry,
// revoked access), then rechecks the caller's authorization, and commits with its event, audit entry, idempotency
// record and rate charge, refusals included. A revocation ends its subject's claims inside the revocation's own
// transaction. Storage enforces what no code path may skip: at most one active claim per task, and an ended claim, a
// decided request or a decided proposal never changes again (migration 18). Only an acceptance policy sets a task
// done; this increment's one policy is the owner's confirmation.
//
// Increment 3 (docs/working-state-teams.md §2) adds designations: the owner's grant, to one session in one project,
// of a fixed set of working-state actions. They are decided here too, in the same transactions, and grant nothing
// that increment 2 checks: claiming, reporting and releasing are the same for a session with or without one.
import { createHash, randomUUID } from "node:crypto";
import type { Db } from "./db.ts";
import { AuditLog } from "./messaging/audit.ts";
import type { RevocationObserver } from "./messaging/access.ts";
import { type AgentSessionPrincipal, meetsTrust, type Principal, sessionKey, type TrustLevel } from "./messaging/principal.ts";
import {
  ACCEPTANCE_POLICIES,
  AGENT_WRITE_MODES,
  BOARD_COLUMNS,
  type AcceptancePolicy,
  type AgentWriteMode,
  type Board,
  type BoardColumn,
  type ClaimBasis,
  type ClaimLimits,
  type ClaimRequestView,
  type ClaimState,
  type ClaimView,
  type DesignationCandidate,
  type DesignationEndReason,
  type DesignationState,
  type DesignationView,
  type CompletionReport,
  type EndedClaimView,
  type NoteView,
  type ProgressReport,
  type ProjectWorkSettings,
  type ProposalView,
  type ReportedEvidence,
  type TaskEvidence,
  type TaskInput,
  type TaskRecord,
} from "./api-types.ts";
import { actionTrust, exclusivityConflict, ROLE_SCHEMA, roleTemplate, roleTemplates } from "./working-roles.ts";
import { agentText, completionReport, progressReport, ReportError, storedCompletionReport, storedProgressReport } from "./working-reports.ts";
import { TASK_LIMITS, type WorkingState } from "./working-state.ts";

/** Per-project defaults (docs/working-state-claiming.md, "Configurable defaults"). The owner can change each. */
export const DEFAULT_CLAIM_LIMITS: Readonly<ClaimLimits> = Object.freeze({
  claimsPerSession: 3,
  pendingRequestsPerSession: 3,
  requestExpiresAfterMs: 24 * 60 * 60_000,
  lapseAfterMs: 24 * 60 * 60_000,
  noteChars: 1000,
  notesPerClaim: 50,
  evidencePerProposal: TASK_LIMITS.evidence,
  writesPerMinute: 10,
});

/** The bounds a changed limit must stay within. */
const LIMIT_BOUNDS: Record<keyof ClaimLimits, [number, number]> = {
  claimsPerSession: [1, 50],
  pendingRequestsPerSession: [1, 50],
  requestExpiresAfterMs: [60_000, 30 * 24 * 60 * 60_000],
  lapseAfterMs: [60_000, 30 * 24 * 60 * 60_000],
  noteChars: [100, 10_000],
  notesPerClaim: [1, 1000],
  evidencePerProposal: [1, TASK_LIMITS.evidence],
  writesPerMinute: [1, 600],
};

/** How long refusals with no task, and policy decisions no retained event links to, are kept. */
export const UNLINKED_RETENTION_MS = 90 * 24 * 60 * 60_000;
const RATE_WINDOW_MS = 60_000;
const NOTES_SHOWN = 5;
const ENDED_SHOWN = 3;
/** A designated session's sighting is recorded once the last recorded one is this old: "last seen" is kept to the minute. */
const SEEN_RECORDED_AFTER_MS = 60_000;
const ENGINE_ACTOR: Actor = { kind: "engine", component: "working-claims" };

/** A refusal: nothing it names was changed. `code` is the reason recorded with its event. */
export class ClaimError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

export interface ClaimDeps {
  /** Whether the session may act now. With `observeRevocations`, due effects are applied before a revocation. */
  access: {
    check(principal: AgentSessionPrincipal, integration: string): { ok: true } | { ok: false; reason: string };
    observeRevocations?(observer: RevocationObserver): void;
  };
  /** The project a session's folder is placed in now, by id, or null. Read at every decision, never cached. */
  projectOf: (workspace: string | null) => string | null;
  /**
   * A session as its integration sees it now, for an owner's approval or designation: its folder; null when it isn't
   * eligible; or `unavailable` when that can't be told now, which is not a verdict on the session.
   */
  sessionNow?: (principal: AgentSessionPrincipal, integration: string) => Promise<SessionNow>;
  /**
   * The sessions the integrations list now, each with the folder its integration reports: what the owner's picker is
   * drawn from. Sessions that take no part in messaging (subordinate ones) aren't among them.
   */
  sessionsListed?: () => Promise<ListedSession[]>;
  /** Called after a committed change the board shows. */
  onChange?: () => void;
  clock?: () => number;
}

export type SessionNow = { workspace: string | null } | { unavailable: true } | null;

export interface ListedSession {
  agent: string;
  sessionId: string;
  workspace: string | null;
  title: string | null;
}

/**
 * An agent's call, as the engine verified it: the session (its workspace as its integration reported it at this
 * call), the relay's integration, the call's request id, and whether the call's grant and access still hold.
 */
export interface AgentCaller {
  principal: AgentSessionPrincipal;
  integration: string;
  request: string;
  current?: () => boolean;
}

/** What an agent write returns: its result, or a refusal. Either is recorded, and replayed for the same request id. */
export type AgentOutcome = { ok: true; [key: string]: unknown } | { ok: false; code: string; refused: string };

/** One task in an agent's view. Dependencies outside the view are never named. */
export interface AgentTask {
  id: string;
  title: string;
  objective: string;
  acceptance: string[];
  assignee: string | null;
  /** The owner's status, or a live claim's progress on an open task. */
  status: string;
  column: BoardColumn;
  /** The owner's revision: a completion proposal names the one it was made against. */
  revision: number;
  dependencies: string[];
  dependents: string[];
  /** A dependency outside the caller's view isn't done yet. No id, title or count is given. */
  waitingOnTaskOutsideView: boolean;
  /** The caller's own active claim on it, or whether another session holds it. */
  claim: { id: string; progress: string; lapsesAt: string } | { heldByAnotherSession: true } | null;
  /** The caller's own request waiting for the owner, if any. */
  request: { id: string; expiresAt: string } | null;
  /** Completion evidence on the record. An entry an agent reported, and the owner confirmed, names its reporter. */
  evidence: Array<TaskEvidence & { reportedBy?: string }>;
}

/** One of the caller's own live designations, as list_tasks shows it. A designated call names its id. */
export interface AgentDesignation {
  id: string;
  /** The role template it was made from, and its label. Labels only: what it grants is `actions`. */
  role: string;
  label: string;
  /** Each action granted, whether this call's identity could use it now, and if not, what it needs. */
  actions: Array<{ action: string; usable: boolean; needs?: string }>;
}

/** What a designated write may rely on, once checkDesignation has passed: the designation it names and records. */
export interface DesignationGrant {
  id: string;
  project: string;
  session: string;
  actions: string[];
}

interface DesignationRow {
  id: string;
  project: string;
  session: string;
  integration: string;
  role: string;
  label: string;
  schema: string;
  /** JSON: the actions granted, fixed when the designation was made. */
  actions: string;
  exclusive: number;
  state: DesignationState;
  reason: DesignationEndReason | null;
  decision: string | null;
  created_at: number;
  ended_at: number | null;
  seen_at: number | null;
  seen_trust: string | null;
}

interface ClaimRow {
  id: string;
  task: string;
  project: string;
  session: string;
  integration: string;
  principal: string;
  trust: string;
  basis: ClaimBasis;
  card: string | null;
  state: ClaimState;
  progress: "in_progress" | "blocked";
  blocker: string | null;
  reason: string | null;
  release_reason: string | null;
  notes: number;
  acquired_at: number;
  renewed_at: number;
  ended_at: number | null;
}

interface CardRow {
  id: string;
  task: string;
  project: string;
  revision: number;
  terms: string;
  session: string;
  integration: string;
  principal: string;
  trust: string;
  state: string;
  created_at: number;
  expires_at: number;
}

interface ProposalRow {
  id: string;
  claim: string;
  task: string;
  revision: number;
  evidence: string;
  /** Its completion report as stored (report/1), or null. */
  report: string | null;
  state: string;
  at: number;
  decided_at: number | null;
}

type Actor = { kind: "session"; session: string; integration: string; trust: string } | { kind: "owner" } | { kind: "engine"; component: string };

interface WorkEvent {
  action: string;
  outcome: string;
  reason?: string | null;
  request?: string | null;
  task?: string | null;
  revision?: number | null;
  claim?: string | null;
  card?: string | null;
  proposal?: string | null;
  decision?: string | null;
  designation?: string | null;
}

/** The owner fields a claim depends on: a request approved later must find them unchanged at every revision since. */
const termsOf = (t: Pick<TaskInput, "status" | "dependencies" | "project">) =>
  JSON.stringify({ status: t.status, dependencies: t.dependencies, project: t.project ?? null });

const refusal = (e: ClaimError): AgentOutcome => ({ ok: false, code: e.code, refused: e.message });
const iso = (ms: number) => new Date(ms).toISOString();
/** No task, or one outside the caller's view: the same answer, so a refusal never says which (rule 2). */
const notInView = () => new ClaimError("not-in-view", "No task with that id is in your view.");
/** No claim, or one whose task has left the caller's view: the same answer. */
const noClaim = () => new ClaimError("no-claim", "This session holds no claim with that id in your view.");
/** No designation, an ended one, another session's or another project's: the same answer, which says nothing of any. */
const noDesignation = () =>
  new ClaimError("no-designation", "This session holds no live designation with that id in this project. Call list_tasks to see your designations.");
const projectOff = () => new ClaimError("project-off", "Agents can't work on tasks in this project now.");
/** A session as the owner names it: "<agent>:<session id>". */
const SESSION_KEY = /^([\w-]{1,40}):([\w-]{1,128})$/;

/**
 * Why a call whose identity is at `trust` can't use `action` under a grant of `actions`, or null when it can. The one
 * predicate behind the write check, what list_tasks tells a session and what the board tells the owner. It reads the
 * stored actions and the action's required trust, never a role. A designation alone never satisfies the trust.
 */
function actionRefusal(actions: readonly string[], action: string, trust: TrustLevel): ClaimError | null {
  const need = actionTrust(action);
  if (!need || !actions.includes(action)) return new ClaimError("not-granted", "That designation doesn't grant this action.");
  if (!meetsTrust(trust, need)) return new ClaimError("identity", `This action needs ${need} identity; this session has ${trust}.`);
  return null;
}

/** A stored designation's actions as written, each as text, for showing one that can't be read as a grant. */
function writtenActions(d: DesignationRow): string[] {
  try {
    const actions: unknown = JSON.parse(d.actions);
    return Array.isArray(actions) ? actions.map((a) => (typeof a === "string" ? a : JSON.stringify(a))) : [];
  } catch {
    return [];
  }
}

/**
 * The actions a stored designation grants, or null when this engine can't read it as a grant: it was written under a
 * schema other than this engine's, or its actions aren't a list of non-empty strings. Such a designation is never
 * usable; nothing is guessed from it.
 */
function grantedActions(d: DesignationRow): string[] | null {
  if (d.schema !== ROLE_SCHEMA) return null;
  try {
    const actions: unknown = JSON.parse(d.actions);
    return Array.isArray(actions) && actions.every((a) => typeof a === "string" && a !== "") ? (actions as string[]) : null;
  } catch {
    return null;
  }
}
const UNREADABLE_GRANT = "This designation can't be used as it is recorded. Ask the owner to designate this session again.";

/** A report's check, with its refusal as this module's: recorded and charged like any other refused write. */
function checkedReport<T>(check: () => T): T {
  try {
    return check();
  } catch (error) {
    if (error instanceof ReportError) throw new ClaimError(error.code, error.message);
    throw error;
  }
}

/** A checked report as it is stored: the JSON its size was measured on, or null when the call carried none. */
const stored = (report: ProgressReport | CompletionReport | null) => (report === null ? null : JSON.stringify(report));

/** How much text the request digest gathers before handing it to the hash, in UTF-16 units. */
const DIGEST_FLUSH = 64 * 1024;

/**
 * Keys an ordinary object lists first, in numeric order, wherever they were added: "0", "9", "10", up to 4294967294.
 * Every other key is listed after them, in the order it was added.
 */
const isIndexKey = (key: string) => /^(?:0|[1-9]\d{0,9})$/.test(key) && Number(key) <= 4294967294;

/**
 * An object's own keys in the order the digest writes them. Increment 2 sorted them and built an ordinary object from
 * the sorted list, which JSON.stringify then wrote in that object's own order: index keys first, by number, and the
 * rest as sorted. So keys "10", "9" and "a" are written 9, 10, a, and stay so.
 */
function keysInOrder(value: object): string[] {
  const keys = Object.keys(value).sort();
  const indexes = keys.filter(isIndexKey);
  if (indexes.length === 0) return keys;
  return [...indexes.sort((a, b) => Number(a) - Number(b)), ...keys.filter((key) => !isIndexKey(key))];
}

/**
 * The digest a request id is bound to (rule 12): the SHA-256 of the operation and the arguments as they were sent,
 * with every object's keys in one order. It is the digest increment 2 computed as
 * `sha256(JSON.stringify(canonical([operation, args])))`, byte for byte, for every call that could compute; that
 * computation recursed over the arguments before any check had run, so arguments nested deeply enough overflowed the
 * stack and the call was never refused or recorded. This one keeps its own stack of the lists and objects it is
 * inside, so it has a digest for arguments of any depth, and a different one for different arguments.
 *
 * What it writes, as JSON.stringify did: a list's entries in order, and an object's own enumerable members in the
 * order of `keysInOrder`, whatever kind of object it is. A member that is undefined, a function or a symbol is left out
 * of an object and written as null in a list, as a hole in a list is. Every other value that isn't a list or an object
 * is written by JSON.stringify itself: a number that isn't finite as null, -0 as 0, text with its escapes, and a BigInt
 * throws, as it did. The text reaches the hash in whole pieces, so a pair of surrogates is never split between two
 * updates. The one difference: a function stored under `toJSON` is left out like any other function, not called. No
 * value of parsed JSON is a function.
 *
 * Arguments that contain themselves have no end. They overflowed the stack before, and throw the same kind of error.
 */
function digestOf(operation: string, args: Record<string, unknown>): string {
  const hash = createHash("sha256");
  let pending = "";
  const write = (piece: string) => {
    pending += piece;
    if (pending.length < DIGEST_FLUSH) return;
    hash.update(pending);
    pending = "";
  };
  /** A list or object being written: its keys when it is an object, how many entries it has, and how far it has got. */
  interface Frame {
    value: object;
    keys: string[] | null;
    length: number;
    at: number;
    /** Whether an entry was written, so the next one follows a comma. */
    written: boolean;
  }
  const stack: Frame[] = [];
  const inside = new Set<object>();
  /** Starts writing a list or an object. False for any other value, which the caller writes itself. */
  const open = (value: unknown): boolean => {
    if (!value || typeof value !== "object") return false;
    if (inside.has(value)) throw new RangeError("A call's arguments contain themselves.");
    inside.add(value);
    const keys = Array.isArray(value) ? null : keysInOrder(value);
    stack.push({ value, keys, length: keys ? keys.length : (value as unknown[]).length, at: 0, written: false });
    write(keys ? "{" : "[");
    return true;
  };
  open([operation, args]);
  for (let frame = stack.at(-1); frame; frame = stack.at(-1)) {
    if (frame.at === frame.length) {
      write(frame.keys ? "}" : "]");
      inside.delete(frame.value);
      stack.pop();
      continue;
    }
    const at = frame.at++;
    const key = frame.keys ? frame.keys[at] : at;
    const entry = (frame.value as Record<string | number, unknown>)[key];
    const nests = !!entry && typeof entry === "object";
    // Undefined for a value JSON has no text for: undefined itself, a function, a symbol.
    const text = nests ? undefined : (JSON.stringify(entry) as string | undefined);
    if (frame.keys && !nests && text === undefined) continue;
    write(`${frame.written ? "," : ""}${frame.keys ? `${JSON.stringify(key)}:` : ""}`);
    frame.written = true;
    if (!open(entry)) write(text ?? "null");
  }
  hash.update(pending);
  return hash.digest("hex");
}

export class WorkClaims {
  private readonly db: Db;
  private readonly state: WorkingState;
  private readonly deps: ClaimDeps;
  private readonly audit: AuditLog;
  private readonly clock: () => number;
  /** Set when a transaction records a change the board shows. */
  private changed = false;

  constructor(db: Db, state: WorkingState, deps: ClaimDeps) {
    this.db = db;
    this.state = state;
    this.deps = deps;
    this.audit = new AuditLog(db);
    this.clock = deps.clock ?? Date.now;
    state.observeOwnerEdits((before, after, at) => this.ownerEdited(before, after, at));
    // Before a revocation is recorded, what is already due is applied; storage then ends what the revocation ends.
    deps.access.observeRevocations?.((_subject, at) => this.settleDue(at));
    this.state.transaction(() => this.recordRoles());
  }

  /**
   * Records each role template in the ledger's catalogue (work_roles, migration 20), where storage holds every
   * designation to its role's row. A recorded role never changes: if a template no longer says what the ledger
   * recorded under its id, this engine doesn't start on that ledger, because a changed role needs a new id. A role
   * the ledger knows and the registry no longer has stays recorded: nothing new can be designated with it, but its
   * live designations still hold what they grant. So this engine doesn't start either if one of its templates
   * disagrees with any recorded role about whether an action they both grant is exclusive (storage refuses to record
   * such a role too).
   */
  private recordRoles() {
    const templates = roleTemplates();
    const recorded = this.rows<{ id: string; schema: string; label: string; actions: string; exclusive: number }>("SELECT * FROM work_roles ORDER BY id");
    const missing = templates.filter((t) => {
      const stored = recorded.find((r) => r.id === t.id);
      if (
        stored &&
        (stored.schema !== t.schema || stored.label !== t.label || stored.actions !== JSON.stringify(t.actions) || stored.exclusive !== (t.exclusive ? 1 : 0))
      )
        throw new Error(
          `The ledger records the role "${t.id}" differently from this Agent Connector's template of it. A recorded role never changes: a changed role needs a new id.`,
        );
      return !stored;
    });
    const conflict = exclusivityConflict([
      ...recorded.map((r) => ({ id: r.id, actions: JSON.parse(r.actions) as string[], exclusive: r.exclusive === 1 })),
      ...missing,
    ]);
    if (conflict) throw new Error(`${conflict} This Agent Connector's role templates don't fit the roles this ledger records.`);
    for (const t of missing)
      this.db
        .prepare("INSERT INTO work_roles(id, schema, label, actions, exclusive) VALUES (?, ?, ?, ?, ?)")
        .run(t.id, t.schema, t.label, JSON.stringify(t.actions), t.exclusive ? 1 : 0);
  }

  // ---- the owner's settings ----

  settings(project: string): ProjectWorkSettings {
    const row = this.db.prepare("SELECT mode, acceptance, limits FROM work_project_settings WHERE project = ?").get(project) as
      | { mode: AgentWriteMode; acceptance: AcceptancePolicy; limits: string }
      | undefined;
    if (!row) return { project, mode: "off", acceptance: "owner", limits: { ...DEFAULT_CLAIM_LIMITS } };
    return { project, mode: row.mode, acceptance: row.acceptance, limits: { ...DEFAULT_CLAIM_LIMITS, ...JSON.parse(row.limits) } };
  }

  /**
   * The owner sets a project's agent setting, acceptance policy or limits, for that exact project id. What is due
   * under the limits in force is settled first. In the same transaction, turning a project Off ends its active claims
   * and closes its pending requests, and leaving Allow ends the claims Allow authorized (rules 3 and 8). Each change
   * is the owner's decision event, and what it ends links to it. Turning a project Off also ends its live
   * designations, before the setting is written: storage ends any that are live when a setting becomes Off, however
   * it is written, and those ended here carry this decision.
   */
  setSettings(project: unknown, change: { mode?: unknown; acceptance?: unknown; limits?: unknown }): ProjectWorkSettings & { decision: string } {
    if (typeof project !== "string" || !project.trim() || project.length > TASK_LIMITS.project) throw new ClaimError("invalid", "A project is required.");
    const at = this.clock();
    return this.tx(() => {
      this.settleDue(at);
      const current = this.settings(project);
      const mode = change.mode ?? current.mode;
      if (!(AGENT_WRITE_MODES as readonly unknown[]).includes(mode)) throw new ClaimError("invalid", `mode must be one of ${AGENT_WRITE_MODES.join(", ")}.`);
      const acceptance = change.acceptance ?? current.acceptance;
      if (!(ACCEPTANCE_POLICIES as readonly unknown[]).includes(acceptance))
        throw new ClaimError("invalid", `acceptance must be one of ${ACCEPTANCE_POLICIES.join(", ")}.`);
      const limits = { ...current.limits };
      if (change.limits !== undefined) {
        if (!change.limits || typeof change.limits !== "object" || Array.isArray(change.limits)) throw new ClaimError("invalid", "limits must be an object.");
        for (const [key, value] of Object.entries(change.limits)) {
          const bounds = LIMIT_BOUNDS[key as keyof ClaimLimits];
          if (!bounds) throw new ClaimError("invalid", `Unknown limit: ${key}.`);
          if (!Number.isSafeInteger(value) || (value as number) < bounds[0] || (value as number) > bounds[1])
            throw new ClaimError("invalid", `${key} must be a whole number from ${bounds[0]} to ${bounds[1]}.`);
          limits[key as keyof ClaimLimits] = value as number;
        }
      }
      const changed = Object.fromEntries(Object.entries(limits).filter(([k, v]) => v !== DEFAULT_CLAIM_LIMITS[k as keyof ClaimLimits]));
      const decision = randomUUID();
      this.db
        .prepare("INSERT INTO work_policy_decisions(id, project, old_mode, new_mode, at) VALUES (?, ?, ?, ?, ?)")
        .run(decision, project, current.mode, mode as string, at);
      this.event({ kind: "owner" }, { action: "policy", outcome: `${current.mode}->${mode as string}`, decision }, at);
      if (mode === "off")
        for (const d of this.rows<DesignationRow>("SELECT * FROM work_designations WHERE project = ? AND state = 'live'", project))
          this.endDesignation(d, "project-off", { kind: "owner" }, at, decision);
      this.db
        .prepare(`INSERT INTO work_project_settings(project, mode, acceptance, limits, updated_at) VALUES (?, ?, ?, ?, ?)
          ON CONFLICT(project) DO UPDATE SET mode = excluded.mode, acceptance = excluded.acceptance, limits = excluded.limits, updated_at = excluded.updated_at`)
        .run(project, mode as string, acceptance as string, JSON.stringify(changed), at);
      if (mode === "off") {
        for (const c of this.rows<ClaimRow>("SELECT * FROM work_claims WHERE project = ? AND state = 'active'", project))
          this.endClaim(c, "policy-ended", "project-off", { kind: "owner" }, at, { decision });
        for (const card of this.rows<CardRow>("SELECT * FROM work_claim_requests WHERE project = ? AND state = 'pending'", project))
          this.closeCard(card, "stale", "project-off", { kind: "owner" }, at, decision);
      } else if (current.mode === "allow" && mode !== "allow") {
        for (const c of this.rows<ClaimRow>("SELECT * FROM work_claims WHERE project = ? AND state = 'active' AND basis = 'allow-corroborated'", project))
          this.endClaim(c, "policy-ended", "left-allow", { kind: "owner" }, at, { decision });
      }
      return { ...this.settings(project), decision };
    });
  }

  // ---- agent operations (src/working-claims-tools.ts) ----

  /** The caller's view of the board: its own project's tasks only, projected for it (rule 2), after settling what is due. */
  view(caller: AgentCaller): {
    project: string | null;
    mode: AgentWriteMode;
    tasks: AgentTask[];
    counts: Record<BoardColumn, number>;
    designations: AgentDesignation[];
  } {
    const counts = Object.fromEntries(BOARD_COLUMNS.map((c) => [c, 0])) as Record<BoardColumn, number>;
    const at = this.clock();
    return this.tx(() => {
      this.settleDue(at);
      const allowed = (!caller.current || caller.current()) && this.deps.access.check(caller.principal, caller.integration).ok;
      const project = allowed ? this.deps.projectOf(caller.principal.workspace) : null;
      if (!project) return { project: null, mode: "off" as AgentWriteMode, tasks: [], counts, designations: [] };
      const session = sessionKey(caller.principal);
      const all = this.state.tasks();
      const byId = new Map(all.map((t) => [t.id, t]));
      const visible = all.filter((t) => t.project === project);
      const inView = new Set(visible.map((t) => t.id));
      const active = new Map(this.rows<ClaimRow>("SELECT * FROM work_claims WHERE project = ? AND state = 'active'", project).map((c) => [c.task, c]));
      const mine = new Map(this.rows<CardRow>("SELECT * FROM work_claim_requests WHERE session = ? AND state = 'pending'", session).map((r) => [r.task, r]));
      const limits = this.settings(project).limits;
      const tasks = visible.map((t): AgentTask => {
        const claim = active.get(t.id);
        const unmet = t.dependencies.filter((d) => byId.get(d)?.status !== "done");
        const column: BoardColumn = t.status !== "open" ? t.status : claim ? claim.progress : unmet.length ? "waiting" : "ready";
        counts[column]++;
        const card = mine.get(t.id);
        const reported = this.reportedEvidence(t.id);
        return {
          id: t.id,
          title: t.title,
          objective: t.objective,
          acceptance: t.acceptance,
          assignee: t.assignee,
          status: t.status === "open" && claim ? claim.progress : t.status,
          column,
          revision: t.revision,
          dependencies: t.dependencies.filter((d) => inView.has(d)),
          dependents: visible.filter((o) => o.dependencies.includes(t.id)).map((o) => o.id),
          waitingOnTaskOutsideView: unmet.some((d) => !inView.has(d)),
          claim: !claim
            ? null
            : claim.session === session
              ? { id: claim.id, progress: claim.progress, lapsesAt: iso(claim.renewed_at + limits.lapseAfterMs) }
              : { heldByAnotherSession: true },
          request: card ? { id: card.id, expiresAt: iso(card.expires_at) } : null,
          evidence: t.evidence.map((e) => {
            const by = reported.find((r) => r.label === e.label && r.ref === e.ref);
            return by ? { ...e, reportedBy: by.reportedBy } : e;
          }),
        };
      });
      const mode = this.settings(project).mode;
      return { project, mode, tasks, counts, designations: this.ownDesignations(caller, project, mode, at) };
    });
  }

  /**
   * Requests a claim on one Ready task (rules 4 to 6). Under Allow, a corroborated session's claim takes effect at
   * once; otherwise the request waits for the owner as a single-use card that reserves nothing.
   */
  claim(caller: AgentCaller, taskId: unknown): AgentOutcome {
    return this.agentWrite(caller, "claim", { task: taskId }, (at, project) => {
      const session = sessionKey(caller.principal);
      const task = this.visibleTask(caller, project, taskId);
      const settings = this.acquiring(task);
      const actor = this.actorOf(caller);
      const held = this.row<ClaimRow>("SELECT * FROM work_claims WHERE task = ? AND session = ? AND state = 'active'", task.id, session);
      if (held) {
        this.event(actor, { action: "claim", outcome: "existing", request: caller.request, task: task.id, revision: task.revision, claim: held.id }, at);
        return { ok: true, state: "active", claim: held.id, existing: true };
      }
      const waiting = this.row<CardRow>("SELECT * FROM work_claim_requests WHERE task = ? AND session = ? AND state = 'pending'", task.id, session);
      if (waiting) {
        this.event(
          actor,
          { action: "claim-request", outcome: "existing", request: caller.request, task: task.id, revision: task.revision, card: waiting.id },
          at,
        );
        return { ok: true, state: "pending-approval", request: waiting.id, existing: true };
      }
      this.ready(task);
      this.sessionRoom(session, settings.limits);
      if (settings.mode === "allow" && meetsTrust(caller.principal.trust, "corroborated")) {
        const id = this.insertClaim(task, caller.principal, caller.integration, "allow-corroborated", null, at);
        this.event(actor, { action: "claim", outcome: "active", request: caller.request, task: task.id, revision: task.revision, claim: id }, at);
        return { ok: true, state: "active", claim: id, lapsesAt: iso(at + settings.limits.lapseAfterMs) };
      }
      const pending = this.count("SELECT count(*) AS n FROM work_claim_requests WHERE session = ? AND state = 'pending'", session);
      if (pending >= settings.limits.pendingRequestsPerSession)
        throw new ClaimError("request-cap", `This session already has ${pending} claim requests waiting for the owner, the most it may.`);
      const id = randomUUID();
      this.db
        .prepare(
          `INSERT INTO work_claim_requests(id, task, project, revision, terms, session, integration, principal, trust, state, created_at, expires_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)`,
        )
        .run(
          id,
          task.id,
          task.project as string,
          task.revision,
          termsOf(task),
          session,
          caller.integration,
          JSON.stringify(caller.principal),
          caller.principal.trust,
          at,
          at + settings.limits.requestExpiresAfterMs,
        );
      this.event(actor, { action: "claim-request", outcome: "pending", request: caller.request, task: task.id, revision: task.revision, card: id }, at);
      return { ok: true, state: "pending-approval", request: id, expiresAt: iso(at + settings.limits.requestExpiresAfterMs) };
    });
  }

  /**
   * A progress report on the caller's own active claim: a note, a progress change (in_progress, or blocked with a
   * blocker), a completion proposal bound to the revision the agent saw, or several at once (rules 9 and 11).
   *
   * The call may also carry a structured report (docs/working-state-teams.md §6): a progress report, stored with the
   * note this call records, and a completion report inside the proposal, stored with it. Increment 2's rules still
   * decide the write. A report is checked last, against the task as this transaction reads it, and before anything is
   * written, so a refused report leaves no note, proposal or progress change. Nothing reads a report to decide anything.
   */
  report(
    caller: AgentCaller,
    args: { claim?: unknown; note?: unknown; progress?: unknown; blocker?: unknown; proposal?: unknown; report?: unknown },
  ): AgentOutcome {
    return this.agentWrite(caller, "report", args, (at, project) => {
      const { claim, task, settings } = this.holding(caller, project, args.claim);
      const limits = settings.limits;
      const note = args.note === undefined || args.note === null ? null : args.note;
      if (note !== null && agentText(note, limits.noteChars, false) === null)
        throw new ClaimError("invalid", `A note is text of at most ${limits.noteChars} characters.`);
      const progress = args.progress ?? null;
      if (progress !== null && progress !== "in_progress" && progress !== "blocked") throw new ClaimError("invalid", "progress is in_progress or blocked.");
      const blocker = args.blocker ?? null;
      if (progress === "blocked" && (typeof blocker !== "string" || !blocker.trim() || blocker.length > TASK_LIMITS.blocker))
        throw new ClaimError("invalid", `Blocked progress needs a blocker of at most ${TASK_LIMITS.blocker} characters.`);
      if (progress !== "blocked" && blocker !== null) throw new ClaimError("invalid", "Only blocked progress has a blocker.");
      const proposal = args.proposal === undefined || args.proposal === null ? null : this.proposalInput(args.proposal, limits.evidencePerProposal);
      const reported = args.report === undefined || args.report === null ? null : args.report;
      if (note === null && progress === null && proposal === null && reported === null)
        throw new ClaimError("invalid", "Report a note, a progress change, a progress report or a completion proposal.");
      if (progress !== null && task.status !== "open")
        throw new ClaimError(
          "owner-status",
          `The owner set this task to ${task.status.replace("_", " ")}; your progress can't change it. Notes are still recorded.`,
        );
      if (proposal && proposal.revision !== task.revision)
        throw new ClaimError(
          "stale-revision",
          `The task changed since you read it: it's at revision ${task.revision}. Read it again before proposing completion.`,
        );
      if (claim.notes >= limits.notesPerClaim) throw new ClaimError("note-cap", `This claim already has ${claim.notes} notes, the most it may.`);
      // The proposal names the task's revision by now, so its report is checked against this revision's criteria.
      const progressOf = reported === null ? null : checkedReport(() => progressReport(reported, task));
      const completionOf =
        proposal === null || proposal.report === null ? null : checkedReport(() => completionReport(proposal.report, proposal, task.acceptance));
      const seq = claim.notes + 1;
      const blockerText = progress === "blocked" ? (blocker as string).trim() : null;
      this.db
        .prepare("INSERT INTO work_claim_notes(claim, seq, at, text, progress, blocker, report) VALUES (?, ?, ?, ?, ?, ?, ?)")
        .run(claim.id, seq, at, note === null ? null : (note as string).trim(), progress as string | null, blockerText, stored(progressOf));
      this.db
        .prepare(
          `UPDATE work_claims SET notes = ?, renewed_at = ?, progress = coalesce(?, progress),
             blocker = CASE WHEN ? IS NULL THEN blocker WHEN ? = 'blocked' THEN ? ELSE NULL END WHERE id = ?`,
        )
        .run(seq, at, progress as string | null, progress as string | null, progress as string | null, blockerText, claim.id);
      const actor = this.actorOf(caller);
      this.event(
        actor,
        { action: "report", outcome: (progress as string | null) ?? "note", request: caller.request, task: task.id, revision: task.revision, claim: claim.id },
        at,
      );
      let proposalId: string | null = null;
      if (proposal) {
        for (const p of this.rows<ProposalRow>("SELECT * FROM work_proposals WHERE claim = ? AND state = 'pending'", claim.id))
          this.closeProposal(p, "superseded", "newer-proposal", actor, at);
        proposalId = randomUUID();
        this.db
          .prepare("INSERT INTO work_proposals(id, claim, task, revision, evidence, report, state, at) VALUES (?, ?, ?, ?, ?, ?, 'pending', ?)")
          .run(proposalId, claim.id, task.id, proposal.revision, JSON.stringify(proposal.evidence), stored(completionOf), at);
        this.event(
          actor,
          { action: "propose", outcome: "pending", request: caller.request, task: task.id, revision: task.revision, claim: claim.id, proposal: proposalId },
          at,
        );
      }
      return {
        ok: true,
        claim: claim.id,
        note: seq,
        lapsesAt: iso(at + limits.lapseAfterMs),
        ...(proposalId && { proposal: proposalId, awaiting: "the owner's confirmation" }),
      };
    });
  }

  /** The caller gives its active claim back, with a reason (rule 10). */
  release(caller: AgentCaller, args: { claim?: unknown; reason?: unknown }): AgentOutcome {
    return this.agentWrite(caller, "release", args, (at, project) => {
      const { claim, task } = this.holding(caller, project, args.claim);
      if (typeof args.reason !== "string" || !args.reason.trim() || args.reason.length > TASK_LIMITS.blocker)
        throw new ClaimError("invalid", `A reason of at most ${TASK_LIMITS.blocker} characters is required.`);
      this.endClaim(claim, "released", "released", this.actorOf(caller), at, {
        releaseReason: args.reason.trim(),
        request: caller.request,
        revision: task.revision,
      });
      return { ok: true, claim: claim.id, state: "released" };
    });
  }

  /**
   * The dispatcher refused an identified caller before the tool ran, because its access or eligibility no longer
   * holds. Like any refusal it is recorded and charged, and its request id keeps the refusal, so a retry with it later
   * gets the same answer.
   */
  dispatchRefused(caller: Pick<AgentCaller, "principal" | "integration" | "request">, operation: string, args: Record<string, unknown>) {
    const at = this.clock();
    this.tx(() => {
      this.settleDue(at);
      // Its current access and placement can't be established, so it is linked to no task.
      const call = this.callRecord(caller, operation, args, null, at);
      call.refuse(new ClaimError("access-or-eligibility", "This session may not act now."));
    });
  }

  // ---- the owner's decisions ----

  /**
   * Approves or declines one pending request (rule 5). Approval rechecks everything in this transaction, against the
   * requester's session as its integration sees it now: access, placement, the project's setting, the task's terms at
   * every revision since the request, readiness and caps. If any check fails, the request is closed as stale with its
   * reason, and no claim is made. A request already closed, or expired by now, records only the owner's attempt.
   */
  async decideRequest(cardId: unknown, approve: boolean): Promise<{ state: string; reason?: string; claim?: string }> {
    const first = typeof cardId === "string" ? this.row<CardRow>("SELECT * FROM work_claim_requests WHERE id = ?", cardId) : undefined;
    if (!first) throw new ClaimError("unknown", "There's no such claim request.");
    const seen =
      approve && first.state === "pending" && this.deps.sessionNow ? await this.deps.sessionNow(JSON.parse(first.principal), first.integration) : undefined;
    // As before: a requester whose session can't be confirmed now isn't eligible for this approval.
    const now = seen && "unavailable" in seen ? null : seen;
    const at = this.clock();
    return this.tx(() => {
      this.settleDue(at);
      const card = this.row<CardRow>("SELECT * FROM work_claim_requests WHERE id = ?", first.id) as CardRow;
      if (card.state !== "pending") {
        this.event(
          { kind: "owner" },
          { action: approve ? "approve" : "decline", outcome: "not-applied", reason: `request-${card.state}`, task: card.task, card: card.id },
          at,
        );
        return { state: card.state, reason: `request-${card.state}` };
      }
      if (!approve) {
        this.closeCard(card, "declined", "owner-declined", { kind: "owner" }, at);
        return { state: "declined" };
      }
      const principal = JSON.parse(card.principal) as AgentSessionPrincipal;
      const workspace = now === undefined ? principal.workspace : now?.workspace;
      const task = this.state.task(card.task);
      const settings = this.settings(card.project);
      let reason: string | null = null;
      if (now === null) reason = "session-ineligible";
      else if (!this.deps.access.check(principal, card.integration).ok) reason = "access-revoked";
      else if (this.deps.projectOf(workspace ?? null) !== card.project) reason = "placement-changed";
      else if (settings.mode === "off") reason = "project-off";
      else if (!task || task.project !== card.project || this.termsChangedSince(card)) reason = "task-changed";
      else {
        try {
          this.ready(task);
          this.sessionRoom(card.session, settings.limits);
        } catch (error) {
          if (!(error instanceof ClaimError)) throw error;
          reason = error.code;
        }
      }
      if (reason || !task) {
        this.closeCard(card, "stale", reason ?? "task-changed", { kind: "owner" }, at);
        return { state: "stale", reason: reason ?? "task-changed" };
      }
      const claim = this.insertClaim(task, { ...principal, workspace: workspace ?? null }, card.integration, "owner-approved", card.id, at);
      this.closeCard(card, "approved", "owner-approved", { kind: "owner" }, at, null, claim);
      this.event({ kind: "owner" }, { action: "claim", outcome: "active", task: task.id, revision: task.revision, claim, card: card.id }, at);
      return { state: "approved", claim };
    });
  }

  /** Ends an active claim at the owner's word. */
  revokeClaim(claimId: unknown): { state: string } {
    const at = this.clock();
    return this.tx(() => {
      this.settleDue(at);
      const claim = typeof claimId === "string" ? this.row<ClaimRow>("SELECT * FROM work_claims WHERE id = ?", claimId) : undefined;
      if (!claim) throw new ClaimError("unknown", "There's no such claim.");
      if (claim.state !== "active") {
        this.event({ kind: "owner" }, { action: "revoke", outcome: "not-applied", reason: `claim-${claim.state}`, task: claim.task, claim: claim.id }, at);
        return { state: claim.state };
      }
      this.endClaim(claim, "revoked", "owner-revoked", { kind: "owner" }, at);
      return { state: "revoked" };
    });
  }

  /**
   * Confirms or declines a completion proposal under the project's acceptance policy (rule 11). Confirmation is one
   * transaction: after settling what is due, the proposal pending, its claim active, the task at the bound revision
   * and every dependency done. Then the evidence is recorded, the task becomes done, and the claim completes.
   * Otherwise only the attempt is recorded.
   */
  decideProposal(proposalId: unknown, confirm: boolean): { state: string; reason?: string; task?: TaskRecord } {
    const at = this.clock();
    return this.tx(() => {
      this.settleDue(at);
      const p = typeof proposalId === "string" ? this.row<ProposalRow>("SELECT * FROM work_proposals WHERE id = ?", proposalId) : undefined;
      if (!p) throw new ClaimError("unknown", "There's no such proposal.");
      const claim = this.row<ClaimRow>("SELECT * FROM work_claims WHERE id = ?", p.claim) as ClaimRow;
      const attempt = (reason: string) => {
        this.event(
          { kind: "owner" },
          { action: confirm ? "confirm" : "decline-proposal", outcome: "not-applied", reason, task: p.task, claim: p.claim, proposal: p.id },
          at,
        );
        return { state: p.state, reason };
      };
      if (p.state !== "pending") return attempt(`proposal-${p.state}`);
      if (claim.state !== "active") return attempt(`claim-${claim.state}`);
      if (this.settings(claim.project).acceptance !== "owner") return attempt("policy");
      if (!confirm) {
        this.closeProposal(p, "declined", "owner-declined", { kind: "owner" }, at);
        return { state: "declined" };
      }
      const task = this.state.task(p.task);
      if (!task || task.revision !== p.revision) return attempt("task-changed");
      if (task.dependencies.some((d) => this.state.task(d)?.status !== "done")) return attempt("dependency-not-done");
      const proposed = JSON.parse(p.evidence) as TaskEvidence[];
      const seen = new Set(task.evidence.map((e) => `${e.label}\n${e.ref}`));
      const evidence = [...task.evidence, ...proposed.filter((e) => !seen.has(`${e.label}\n${e.ref}`))];
      if (evidence.length > TASK_LIMITS.evidence) return attempt("evidence-full");
      // The proposal and claim close first, so the owner's edit below finds nothing left to end.
      this.closeProposal(p, "confirmed", "owner-confirmed", { kind: "owner" }, at, null, task.revision + 1);
      this.endClaim(claim, "completed", "owner-confirmed", { kind: "owner" }, at);
      const { schema: _s, revision, createdAt: _c, updatedAt: _u, ...input } = task;
      const done = this.state.updateWithin({ ...input, status: "done", blocker: null, evidence }, revision, at);
      return { state: "confirmed", task: done };
    });
  }

  // ---- designations: the owner's grants (docs/working-state-teams.md §2) ----

  /**
   * The owner designates one session, in one project, with a role template. The integration's listing of the session
   * (that it is listed, and its folder) is read once, before the transaction, as an approval reads its requester
   * (decideRequest): an integration can't be asked inside one. Everything else is decided inside the one
   * transaction, after settling what is due, as it stands then: the project not Off, the session's access not
   * revoked, the folder that was read placed in that project, the same session not already holding the role. So a
   * setting, a revocation or a project boundary that changes after the listing is read still refuses; a change in the
   * integration's own listing after it is read is not seen. An exclusive role's actions have one holder in a
   * project: designating one ends, in this transaction, every live designation there that grants any of its actions,
   * whatever role it was made from and whichever session holds it. The new row copies the role as the ledger's
   * catalogue records it (storage refuses any other copy, and a second live holder of an exclusive action). It
   * belongs to this session only: nothing copies or moves it to another.
   */
  async designate(project: unknown, session: unknown, role: unknown): Promise<{ state: DesignationState; designation: string; replaced: string[] }> {
    if (typeof project !== "string" || !project.trim() || project.length > TASK_LIMITS.project) throw new ClaimError("invalid", "A project is required.");
    const named = typeof session === "string" ? SESSION_KEY.exec(session) : null;
    if (!named) throw new ClaimError("invalid", 'Name the session as "<agent>:<session id>".');
    const template = roleTemplate(role);
    if (!template) throw new ClaimError("invalid", "There's no such role.");
    // Only names the session, for its integration's listing and the access record: no trust is claimed or used.
    const principal: AgentSessionPrincipal = { kind: "agent-session", agent: named[1], sessionId: named[2], workspace: null, evidence: [], trust: "routing" };
    const integration = principal.agent;
    const listed: SessionNow = this.deps.sessionNow ? await this.deps.sessionNow(principal, integration) : { unavailable: true };
    const at = this.clock();
    return this.tx(() => {
      this.settleDue(at);
      if (this.settings(project).mode === "off")
        throw new ClaimError("project-off", "Agents are Off in this project. Set it to Ask or Allow before you designate a session.");
      if (listed === null) throw new ClaimError("session-ineligible", "That session isn't listed by its agent now, so it can't be designated.");
      // Not a verdict on the session: nothing is designated, and the owner is told why.
      if ("unavailable" in listed) throw new ClaimError("session-unknown", "Agent Connector couldn't check that session now. Nothing changed. Try again.");
      if (!this.deps.access.check(principal, integration).ok)
        throw new ClaimError("access-revoked", "That session's access to Agent Connector is revoked. Restore it before you designate the session.");
      if (this.deps.projectOf(listed.workspace) !== project) throw new ClaimError("placement", "That session isn't in this project now.");
      const key = sessionKey(principal);
      if (this.row("SELECT 1 FROM work_designations WHERE project = ? AND session = ? AND role = ? AND state = 'live'", project, key, template.id))
        throw new ClaimError("designated", "That session already has this role in this project.");
      const replaced: string[] = [];
      if (template.exclusive)
        for (const d of this.rows<DesignationRow>(
          `SELECT d.* FROM work_designations d WHERE d.project = ? AND d.state = 'live'
             AND EXISTS (SELECT 1 FROM json_each(d.actions) held WHERE held.atom IN (SELECT atom FROM json_each(?)))
           ORDER BY d.created_at, d.id`,
          project,
          JSON.stringify(template.actions),
        )) {
          this.endDesignation(d, "replaced", { kind: "owner" }, at);
          replaced.push(d.id);
        }
      const id = randomUUID();
      this.db
        .prepare(
          `INSERT INTO work_designations(id, project, session, integration, role, label, schema, actions, exclusive, state, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'live', ?)`,
        )
        .run(id, project, key, integration, template.id, template.label, template.schema, JSON.stringify(template.actions), template.exclusive ? 1 : 0, at);
      this.event({ kind: "owner" }, { action: "designate", outcome: "live", designation: id }, at);
      return { state: "live", designation: id, replaced };
    });
  }

  /** The owner removes a designation. Ended is final: removing one that has ended records only the attempt. */
  removeDesignation(designationId: unknown): { state: DesignationState; reason?: string } {
    const at = this.clock();
    return this.tx(() => {
      this.settleDue(at);
      const d = typeof designationId === "string" ? this.row<DesignationRow>("SELECT * FROM work_designations WHERE id = ?", designationId) : undefined;
      if (!d) throw new ClaimError("unknown", "There's no such designation.");
      if (d.state !== "live") {
        this.event({ kind: "owner" }, { action: "designation-remove", outcome: "not-applied", reason: "designation-ended", designation: d.id }, at);
        return { state: d.state, reason: "designation-ended" };
      }
      this.endDesignation(d, "removed", { kind: "owner" }, at);
      return { state: "ended" };
    });
  }

  /**
   * The sessions the owner could designate in `project` now, for the picker: those the integrations list whose
   * folder the engine places in that project (the placement designate itself decides by, so a session in a linked
   * worktree of the project is among them and one in a nested project isn't), and whose access isn't revoked. Only a
   * list to choose from: designate checks the one chosen again.
   */
  async candidates(project: unknown): Promise<DesignationCandidate[]> {
    if (typeof project !== "string" || !project.trim() || project.length > TASK_LIMITS.project) throw new ClaimError("invalid", "A project is required.");
    const listed = this.deps.sessionsListed ? await this.deps.sessionsListed() : [];
    const seen = new Set<string>();
    const out: DesignationCandidate[] = [];
    for (const s of listed) {
      const principal: AgentSessionPrincipal = {
        kind: "agent-session",
        agent: s.agent,
        sessionId: s.sessionId,
        workspace: s.workspace,
        evidence: [],
        trust: "routing",
      };
      const session = sessionKey(principal);
      if (seen.has(session) || !SESSION_KEY.test(session)) continue;
      if (this.deps.projectOf(s.workspace) !== project || !this.deps.access.check(principal, s.agent).ok) continue;
      seen.add(session);
      out.push({ session, agent: s.agent, title: s.title });
    }
    return out;
  }

  /**
   * The check every designated write makes, inside its own transaction, with the caller's placement as that write
   * read it: the caller's access now; the project not Off; the designation the call *names* live, the caller's own,
   * of that project and readable as a grant; the action among those it stored; and this call's identity meeting the
   * trust the action needs. It does not check the call's grant: that is agentWrite's check, made once before the
   * write's operation runs, as for a claim, so a designated write goes through agentWrite. A designation is never
   * looked up for the caller: a call naming an ended one is refused even while the same session holds a newer one,
   * and reads list_tasks again. Returns what the write records.
   */
  checkDesignation(caller: AgentCaller, project: string | null, designationId: unknown, action: string): DesignationGrant {
    // A programming error, not a refusal: outside the write's transaction this answer could be stale when it is used.
    if (!this.db.isTransaction) throw new Error("checkDesignation is called inside the designated write's transaction.");
    const allowed = this.deps.access.check(caller.principal, caller.integration);
    if (!allowed.ok) throw new ClaimError("access-revoked", allowed.reason);
    if (project && this.settings(project).mode === "off") throw projectOff();
    const d =
      typeof designationId === "string"
        ? this.row<DesignationRow>("SELECT * FROM work_designations WHERE id = ? AND session = ?", designationId, sessionKey(caller.principal))
        : undefined;
    if (d?.state !== "live" || !project || d.project !== project) throw noDesignation();
    const actions = grantedActions(d);
    if (!actions) throw noDesignation();
    const refused = actionRefusal(actions, action, caller.principal.trust);
    if (refused) throw refused;
    return { id: d.id, project: d.project, session: d.session, actions };
  }

  // ---- the owner's board ----

  /** The planning board, with each task's active claim, its newest notes, waiting requests, proposal and claim history. */
  board(): Board {
    this.sweep();
    const at = this.clock();
    const board = this.state.board(at);
    const claims = new Map(this.rows<ClaimRow>("SELECT * FROM work_claims WHERE state = 'active'").map((c) => [c.task, c]));
    const cards = this.rows<CardRow>("SELECT * FROM work_claim_requests WHERE state = 'pending' ORDER BY created_at");
    const counts = Object.fromEntries(BOARD_COLUMNS.map((c) => [c, 0])) as Record<BoardColumn, number>;
    const tasks = board.tasks.map((t) => {
      const c = claims.get(t.id);
      const column: BoardColumn = c && t.status === "open" ? c.progress : t.column;
      counts[column]++;
      return {
        ...t,
        column,
        claim: c ? this.claimView(c) : null,
        requests: cards.filter((r) => r.task === t.id).map((r) => this.cardView(r)),
        notes: c ? this.notes(c.id) : [],
        proposal: c ? this.pendingProposal(c.id) : null,
        endedClaims: this.rows<ClaimRow>(
          "SELECT * FROM work_claims WHERE task = ? AND state <> 'active' ORDER BY ended_at DESC, rowid DESC LIMIT ?",
          t.id,
          ENDED_SHOWN,
        ).map(
          (e): EndedClaimView => ({
            ...this.claimView(e),
            reason: e.reason ?? "",
            releaseReason: e.release_reason,
            endedAt: e.ended_at ?? 0,
            notes: this.notes(e.id),
          }),
        ),
        reportedEvidence: this.reportedEvidence(t.id),
      };
    });
    const projects = this.rows<{ project: string }>("SELECT project FROM work_project_settings ORDER BY project").map((r) => this.settings(r.project));
    return { ...board, tasks, counts, projects, roles: roleTemplates(), designations: this.boardDesignations() };
  }

  /** A task's agent, owner and engine events, newest first: who did what, and when (rule 12). */
  events(task: string, limit = 200) {
    return this.rows<Record<string, unknown> & { actor: string }>("SELECT * FROM work_events WHERE task = ? ORDER BY seq DESC LIMIT ?", task, limit).map(
      (e) => ({ ...e, actor: JSON.parse(e.actor) }),
    );
  }

  /**
   * The engine's housekeeping, in a transaction of its own: what is due is settled, and the rate window and unlinked
   * records past retention are pruned. Every decision settles what is due itself, so nothing depends on this running.
   */
  sweep() {
    const at = this.clock();
    this.tx(() => {
      this.settleDue(at);
      this.db.prepare("DELETE FROM work_agent_writes WHERE at <= ?").run(at - RATE_WINDOW_MS);
      const cutoff = at - UNLINKED_RETENTION_MS;
      // A live designation is never removed. An ended one goes once it is past retention and no kept task's event
      // refers to it, and its own events go with it: until then they are kept, whatever their age.
      this.db
        .prepare(
          "DELETE FROM work_designations WHERE state = 'ended' AND ended_at <= ? AND id NOT IN (SELECT designation FROM work_events WHERE task IS NOT NULL AND designation IS NOT NULL)",
        )
        .run(cutoff);
      this.db.prepare("DELETE FROM work_events WHERE task IS NULL AND designation IS NOT NULL AND designation NOT IN (SELECT id FROM work_designations)").run();
      this.db.prepare("DELETE FROM work_events WHERE task IS NULL AND decision IS NULL AND designation IS NULL AND at <= ?").run(cutoff);
      this.db.prepare("DELETE FROM work_agent_requests WHERE task IS NULL AND at <= ?").run(cutoff);
      // A policy decision's events stay while a kept task's event, or a kept designation's, links to that decision.
      this.db
        .prepare(
          "DELETE FROM work_events WHERE task IS NULL AND decision IS NOT NULL AND designation IS NULL AND at <= ? AND decision NOT IN (SELECT decision FROM work_events WHERE decision IS NOT NULL AND (task IS NOT NULL OR designation IS NOT NULL))",
        )
        .run(cutoff);
      this.db
        .prepare("DELETE FROM work_policy_decisions WHERE at <= ? AND id NOT IN (SELECT decision FROM work_events WHERE decision IS NOT NULL)")
        .run(cutoff);
    });
  }

  // ---- inside a write transaction ----

  /** One write transaction; the board hears of it once it commits a change it shows. */
  private tx<T>(fn: () => T): T {
    this.changed = false;
    const result = this.state.transaction(fn);
    if (this.changed) this.deps.onChange?.();
    return result;
  }

  /**
   * What is due now, under the limits in force, applied by the engine before any decision: claims past their lapse
   * time lapse, requests past their expiry expire, and claims or requests whose access was revoked end.
   */
  private settleDue(at: number) {
    for (const c of this.rows<ClaimRow>("SELECT * FROM work_claims WHERE state = 'active'")) {
      if (!this.deps.access.check(JSON.parse(c.principal), c.integration).ok) this.endClaim(c, "revoked", "access-revoked", ENGINE_ACTOR, at);
      else if (at >= c.renewed_at + this.settings(c.project).limits.lapseAfterMs) this.endClaim(c, "lapsed", "no-progress", ENGINE_ACTOR, at);
    }
    for (const card of this.rows<CardRow>("SELECT * FROM work_claim_requests WHERE state = 'pending'")) {
      if (at >= card.expires_at) this.closeCard(card, "expired", "expired", ENGINE_ACTOR, at);
      else if (!this.deps.access.check(JSON.parse(card.principal), card.integration).ok) this.closeCard(card, "stale", "access-revoked", ENGINE_ACTOR, at);
    }
  }

  /** The caller's Allow claims end when it calls without the corroborated trust Allow required (rule 8). */
  private settleCallerTrust(caller: AgentCaller, at: number) {
    if (meetsTrust(caller.principal.trust, "corroborated")) return;
    for (const c of this.rows<ClaimRow>(
      "SELECT * FROM work_claims WHERE session = ? AND state = 'active' AND basis = 'allow-corroborated'",
      sessionKey(caller.principal),
    ))
      this.endClaim(c, "lapsed", "trust-dropped", ENGINE_ACTOR, at);
  }

  /**
   * One agent write (rules 7, 12, 13), in one transaction. What is due is settled first, so it holds even when the
   * call is refused or replayed. The caller's placement is read once, and that one decision is used throughout. A call
   * whose grant has ended is refused before any effect of its own. An identical retry replays its stored outcome without
   * a charge, if the caller still has access and may still see its task. Every other outcome is charged, and a refusal
   * is recorded with its event; a request id is recorded with its first outcome, refusals included, so a retry with it
   * gets that outcome again. The operation runs in a savepoint, and a refusal rolls it back.
   */
  private agentWrite(
    caller: AgentCaller,
    operation: string,
    args: Record<string, unknown>,
    run: (at: number, project: string | null) => AgentOutcome,
  ): AgentOutcome {
    const at = this.clock();
    return this.tx(() => {
      this.settleDue(at);
      const project = this.deps.projectOf(caller.principal.workspace);
      // The grant is checked once, and that one answer decides both linkage and refusal. A call is linked to the task
      // it concerned only when its grant and access hold now: otherwise its records couldn't tell a hidden task from
      // an unknown one.
      const grantLive = !caller.current || caller.current();
      const linkable = grantLive && this.deps.access.check(caller.principal, caller.integration).ok;
      const call = this.callRecord(caller, operation, args, linkable ? project : null, at);
      if (!grantLive) return call.refuse(new ClaimError("grant-ended", "This call's grant ended. Bind again and retry."));
      this.settleCallerTrust(caller, at);
      if (call.prior && call.prior.digest === call.digest) {
        const allowed = this.deps.access.check(caller.principal, caller.integration);
        if (!allowed.ok) return call.refuse(new ClaimError("access-revoked", allowed.reason));
        if (call.prior.task && !this.inView(project, call.prior.task)) return call.refuse(notInView());
        return JSON.parse(call.prior.outcome) as AgentOutcome;
      }
      if (call.prior)
        return call.refuse(new ClaimError("request-reused", "This request id was already used for a different request. Make the new request as a new call."));
      const limits = project ? this.settings(project).limits : DEFAULT_CLAIM_LIMITS;
      if (call.recent >= limits.writesPerMinute)
        return call.refuse(new ClaimError("rate", "Too many task writes from this session in the last minute. Try again shortly."));
      let outcome: AgentOutcome;
      this.db.exec("SAVEPOINT work_agent_write");
      try {
        outcome = run(at, project);
      } catch (error) {
        this.db.exec("ROLLBACK TO work_agent_write");
        this.db.exec("RELEASE work_agent_write");
        if (!(error instanceof ClaimError)) throw error;
        return call.refuse(error);
      }
      if (!outcome.ok) {
        this.db.exec("ROLLBACK TO work_agent_write");
        this.db.exec("RELEASE work_agent_write");
        return call.refuse(new ClaimError(outcome.code, outcome.refused));
      }
      this.db.exec("RELEASE work_agent_write");
      call.charge();
      call.remember(outcome);
      return outcome;
    });
  }

  /**
   * The records of one identified call, inside its transaction: its digest, any earlier outcome for its request id,
   * and how to charge it, refuse it and remember its outcome. What it concerned is attached only when in view of
   * `project`, which is null when the caller's current visibility couldn't be established.
   */
  private callRecord(
    caller: Pick<AgentCaller, "principal" | "integration" | "request">,
    operation: string,
    args: Record<string, unknown>,
    project: string | null,
    at: number,
  ) {
    const session = sessionKey(caller.principal);
    const digest = digestOf(operation, args);
    const prior = this.row<{ digest: string; task: string | null; outcome: string }>(
      "SELECT digest, task, outcome FROM work_agent_requests WHERE session = ? AND request = ?",
      session,
      caller.request,
    );
    const context = this.contextOfCall(session, project, operation, args);
    const recent = this.count("SELECT count(*) AS n FROM work_agent_writes WHERE session = ? AND at > ?", session, at - RATE_WINDOW_MS);
    const charge = () => this.db.prepare("INSERT INTO work_agent_writes(session, at) VALUES (?, ?)").run(session, at);
    const remember = (outcome: AgentOutcome) => {
      if (prior) return;
      this.db
        .prepare("INSERT INTO work_agent_requests(session, request, operation, digest, task, outcome, at) VALUES (?, ?, ?, ?, ?, ?, ?)")
        .run(session, caller.request, operation, digest, context.task, JSON.stringify(outcome), at);
    };
    const refuse = (e: ClaimError): AgentOutcome => {
      charge();
      this.event(
        { kind: "session", session, integration: caller.integration, trust: caller.principal.trust },
        { action: operation, outcome: "refused", reason: e.code, request: caller.request, ...context },
        at,
      );
      const outcome = refusal(e);
      remember(outcome);
      return outcome;
    };
    return { digest, prior, recent, charge, remember, refuse };
  }

  /**
   * What a call concerned, when it's in the caller's view: its task, and for a holder's call its claim and the task's
   * revision. Kept with the call's records; a hidden task's id is never attached.
   */
  private contextOfCall(
    session: string,
    project: string | null,
    operation: string,
    args: Record<string, unknown>,
  ): { task: string | null; claim?: string; revision?: number } {
    if (operation === "claim") {
      if (typeof args.task !== "string" || !this.inView(project, args.task)) return { task: null };
      return { task: args.task, revision: this.state.task(args.task)?.revision };
    }
    const c = typeof args.claim === "string" ? this.row<ClaimRow>("SELECT * FROM work_claims WHERE id = ? AND session = ?", args.claim, session) : undefined;
    if (!c || !this.inView(project, c.task)) return { task: null };
    return { task: c.task, claim: c.id, revision: this.state.task(c.task)?.revision };
  }

  /** Whether a task is in the view of a caller placed in `project`. */
  private inView(project: string | null, taskId: string): boolean {
    const task = this.state.task(taskId);
    return !!project && task?.project === project;
  }

  /** A task in the caller's view; any other id gets the same refusal as an unknown one. */
  private visibleTask(caller: AgentCaller, project: string | null, taskId: unknown): TaskRecord {
    if (typeof taskId !== "string" || taskId.length > TASK_LIMITS.id) throw notInView();
    const allowed = this.deps.access.check(caller.principal, caller.integration);
    if (!allowed.ok) throw new ClaimError("access-revoked", allowed.reason);
    if (!this.inView(project, taskId)) throw notInView();
    return this.state.task(taskId) as TaskRecord;
  }

  /** The acquiring predicate's setting check (rule 8): the project isn't Off. */
  private acquiring(task: TaskRecord): ProjectWorkSettings {
    const settings = this.settings(task.project as string);
    if (settings.mode === "off")
      throw new ClaimError("project-off", "Agents can't claim tasks in this project. The owner can change that on the planning board.");
    return settings;
  }

  /** Ready (rule 4): open, every dependency done, and no active claim. */
  private ready(task: TaskRecord) {
    if (task.status !== "open") throw new ClaimError("not-ready", "Only an open task can be claimed.");
    if (task.dependencies.some((d) => this.state.task(d)?.status !== "done")) throw new ClaimError("not-ready", "A dependency of this task isn't done yet.");
    if (this.row("SELECT 1 FROM work_claims WHERE task = ? AND state = 'active'", task.id))
      throw new ClaimError("claimed", "Another session already holds this task.");
  }

  private sessionRoom(session: string, limits: ClaimLimits) {
    const held = this.count("SELECT count(*) AS n FROM work_claims WHERE session = ? AND state = 'active'", session);
    if (held >= limits.claimsPerSession) throw new ClaimError("session-cap", `This session already holds ${held} claims, the most it may.`);
  }

  /** Whether any revision since the request changed a field the claim depends on: status, dependencies or project. */
  private termsChangedSince(card: CardRow): boolean {
    return this.state
      .history(card.task)
      .filter((h) => h.revision > card.revision)
      .some((h) => termsOf(h.body) !== card.terms);
  }

  /**
   * The holding predicate (rule 8): the caller's access now; the named claim the caller's and its task still in the
   * caller's view (otherwise the same answer as no claim, so nothing about a hidden task is disclosed); the claim
   * active; and its authorization basis still holding. No cap or card check.
   */
  private holding(caller: AgentCaller, project: string | null, claimId: unknown): { claim: ClaimRow; task: TaskRecord; settings: ProjectWorkSettings } {
    const allowed = this.deps.access.check(caller.principal, caller.integration);
    if (!allowed.ok) throw new ClaimError("access-revoked", allowed.reason);
    const claim =
      typeof claimId === "string"
        ? this.row<ClaimRow>("SELECT * FROM work_claims WHERE id = ? AND session = ?", claimId, sessionKey(caller.principal))
        : undefined;
    if (!claim || project !== claim.project) throw noClaim();
    const task = this.state.task(claim.task);
    if (!task || task.project !== claim.project) throw noClaim();
    if (claim.state !== "active")
      throw new ClaimError(
        "claim-ended",
        `That claim has ended (${claim.state.replace("-", " ")}). Claim the task again to continue: a new claim gets a new id.`,
      );
    const settings = this.settings(claim.project);
    if (settings.mode === "off") throw new ClaimError("project-off", "Agents can't work on tasks in this project now.");
    if (claim.basis === "allow-corroborated" && (settings.mode !== "allow" || !meetsTrust(caller.principal.trust, "corroborated")))
      throw new ClaimError("basis", "This claim's authorization no longer holds.");
    return { claim, task, settings };
  }

  /** A proposal as sent: its revision and evidence links, checked here, and its completion report, checked by `report`. */
  private proposalInput(raw: unknown, max: number): { revision: number; evidence: TaskEvidence[]; report: unknown } {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new ClaimError("invalid", "A proposal has the task revision you read and evidence links.");
    const { revision, evidence, report, ...rest } = raw as Record<string, unknown>;
    if (Object.keys(rest).length) throw new ClaimError("invalid", "A proposal has only a revision, evidence and a report.");
    if (!Number.isSafeInteger(revision) || (revision as number) < 1) throw new ClaimError("invalid", "A proposal names the task revision you read.");
    if (!Array.isArray(evidence) || evidence.length === 0 || evidence.length > max)
      throw new ClaimError("invalid", `Completion evidence is a list of 1 to ${max} links.`);
    const one = (v: unknown, field: string, maxChars: number) => {
      const text = agentText(v, maxChars, true);
      if (text === null) throw new ClaimError("invalid", `Each evidence ${field} is one line of at most ${maxChars} characters.`);
      return text;
    };
    return {
      revision: revision as number,
      evidence: evidence.map((e) => {
        if (!e || typeof e !== "object" || Array.isArray(e)) throw new ClaimError("invalid", "Each evidence link has a label and a ref.");
        const { label, ref, ...more } = e as Record<string, unknown>;
        if (Object.keys(more).length) throw new ClaimError("invalid", "Each evidence link has only a label and a ref.");
        return { label: one(label, "label", TASK_LIMITS.evidenceLabel), ref: one(ref, "ref", TASK_LIMITS.evidenceRef) };
      }),
      report: report ?? null,
    };
  }

  private insertClaim(task: TaskRecord, principal: AgentSessionPrincipal, integration: string, basis: ClaimBasis, card: string | null, at: number): string {
    const id = randomUUID();
    this.db
      .prepare(
        `INSERT INTO work_claims(id, task, project, session, integration, principal, trust, basis, card, state, progress, acquired_at, renewed_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', 'in_progress', ?, ?)`,
      )
      .run(id, task.id, task.project as string, sessionKey(principal), integration, JSON.stringify(principal), principal.trust, basis, card, at, at);
    return id;
  }

  /** Ends an active claim, and marks its pending proposal stale (rule 10). Storage refuses any later change to it. */
  private endClaim(
    claim: ClaimRow,
    state: Exclude<ClaimState, "active">,
    reason: string,
    actor: Actor,
    at: number,
    extra: { decision?: string | null; releaseReason?: string | null; request?: string | null; revision?: number | null } = {},
  ) {
    this.db
      .prepare("UPDATE work_claims SET state = ?, reason = ?, release_reason = ?, ended_at = ?, decision = ? WHERE id = ? AND state = 'active'")
      .run(state, reason, extra.releaseReason ?? null, at, extra.decision ?? null, claim.id);
    this.event(
      actor,
      {
        action: "claim-end",
        outcome: state,
        reason,
        request: extra.request,
        task: claim.task,
        revision: extra.revision ?? this.state.task(claim.task)?.revision ?? null,
        claim: claim.id,
        decision: extra.decision,
      },
      at,
    );
    for (const p of this.rows<ProposalRow>("SELECT * FROM work_proposals WHERE claim = ? AND state = 'pending'", claim.id))
      this.closeProposal(p, "stale", `claim-${state}`, actor, at, extra.decision ?? null);
  }

  private closeCard(card: CardRow, state: string, reason: string, actor: Actor, at: number, decision: string | null = null, claim: string | null = null) {
    this.db
      .prepare("UPDATE work_claim_requests SET state = ?, reason = ?, claim = ?, decided_at = ? WHERE id = ? AND state = 'pending'")
      .run(state, reason, claim, at, card.id);
    this.event(actor, { action: "claim-request-close", outcome: state, reason, task: card.task, revision: card.revision, card: card.id, claim, decision }, at);
  }

  private closeProposal(
    p: ProposalRow,
    state: string,
    reason: string,
    actor: Actor,
    at: number,
    decision: string | null = null,
    acceptedRevision: number | null = null,
  ) {
    this.db
      .prepare("UPDATE work_proposals SET state = ?, reason = ?, decided_at = ?, accepted_revision = ? WHERE id = ? AND state = 'pending'")
      .run(state, reason, at, acceptedRevision, p.id);
    this.event(actor, { action: "proposal-close", outcome: state, reason, task: p.task, revision: p.revision, claim: p.claim, proposal: p.id, decision }, at);
  }

  /** Ends a live designation. Storage refuses any later change to it: the owner designates again, which is a new id. */
  private endDesignation(d: DesignationRow, reason: DesignationEndReason, actor: Actor, at: number, decision: string | null = null) {
    this.db
      .prepare("UPDATE work_designations SET state = 'ended', reason = ?, ended_at = ?, decision = ? WHERE id = ? AND state = 'live'")
      .run(reason, at, decision, d.id);
    this.event(actor, { action: "designation-end", outcome: "ended", reason, designation: d.id, decision }, at);
  }

  /**
   * The caller's own live designations in the project it is placed in now, for list_tasks: nothing of any other
   * session's, and none while it is placed elsewhere. Each action says whether this call could use it, by the
   * predicate a designated write applies. The sighting is recorded for the owner, to the minute: the first one, any
   * at a trust other than the one recorded, and otherwise one a minute or more after the recorded one. The board is
   * told exactly when one is recorded, so the time it shows is never more than a minute behind however often the
   * session lists its tasks, and it isn't reloaded for every call.
   */
  private ownDesignations(caller: AgentCaller, project: string, mode: AgentWriteMode, at: number): AgentDesignation[] {
    const trust = caller.principal.trust;
    const mine = this.rows<DesignationRow>(
      "SELECT * FROM work_designations WHERE project = ? AND session = ? AND state = 'live' ORDER BY created_at, id",
      project,
      sessionKey(caller.principal),
    );
    for (const d of mine) {
      // The board says whether the session can act from the trust recorded here, so a changed trust is recorded at once.
      if (d.seen_at !== null && d.seen_trust === trust && at - d.seen_at < SEEN_RECORDED_AFTER_MS) continue;
      this.db.prepare("UPDATE work_designations SET seen_at = ?, seen_trust = ? WHERE id = ? AND state = 'live'").run(at, trust, d.id);
      this.changed = true;
    }
    return mine.map((d) => {
      const actions = grantedActions(d);
      return {
        id: d.id,
        role: d.role,
        label: d.label,
        actions: actions
          ? actions.map((action) => {
              const refused = mode === "off" ? projectOff() : actionRefusal(actions, action, trust);
              return refused ? { action, usable: false, needs: refused.message } : { action, usable: true };
            })
          : writtenActions(d).map((action) => ({ action, usable: false, needs: UNREADABLE_GRANT })),
      };
    });
  }

  /** Every live designation, and each project's most recently ended few, so the owner sees what happened. */
  private boardDesignations(): DesignationView[] {
    const live = this.rows<DesignationRow>("SELECT * FROM work_designations WHERE state = 'live' ORDER BY project, created_at, id");
    const ended = this.rows<DesignationRow>(
      `SELECT * FROM (
         SELECT *, row_number() OVER (PARTITION BY project ORDER BY ended_at DESC, created_at DESC, id) AS n FROM work_designations WHERE state = 'ended'
       ) WHERE n <= ? ORDER BY project, n`,
      ENDED_SHOWN,
    );
    return [...live, ...ended].map((d) => this.designationView(d));
  }

  private designationView(d: DesignationRow): DesignationView {
    const actions = grantedActions(d);
    // Whether the session could use each action at the trust last seen: unknown until it is seen, never once ended,
    // and never for a designation this engine can't read as a grant.
    const usable = (action: string) =>
      d.state !== "live" || !actions ? false : d.seen_trust === null ? null : actionRefusal(actions, action, d.seen_trust as TrustLevel) === null;
    return {
      id: d.id,
      project: d.project,
      session: d.session,
      role: d.role,
      label: d.label,
      actions: (actions ?? writtenActions(d)).map((action) => ({ action, requires: actions ? actionTrust(action) : null, usable: usable(action) })),
      state: d.state,
      reason: d.reason,
      createdAt: d.created_at,
      endedAt: d.ended_at,
      lastSeenAt: d.seen_at,
      lastTrust: d.seen_trust,
    };
  }

  /**
   * An owner edit, in its own transaction (rule 9): a direct done completes the active claim; otherwise cancellation,
   * a project move or a dependency added that isn't done supersedes it; any other change leaves the claim but makes
   * its pending proposal stale, because it was made against a different revision.
   */
  private ownerEdited(before: TaskRecord, after: TaskRecord, at: number) {
    // What was already due happened first, by this module's clock; the owner's edit then meets what is left.
    this.settleDue(this.clock());
    const claim = this.row<ClaimRow>("SELECT * FROM work_claims WHERE task = ? AND state = 'active'", after.id);
    if (!claim) return;
    const unmetAdded = after.dependencies.filter((d) => !before.dependencies.includes(d)).some((d) => this.state.task(d)?.status !== "done");
    const owner: Actor = { kind: "owner" };
    if (after.status === "done") this.endClaim(claim, "completed", "owner-done", owner, at, { revision: after.revision });
    else if (after.status === "cancelled") this.endClaim(claim, "superseded", "cancelled", owner, at, { revision: after.revision });
    else if (after.project !== before.project) this.endClaim(claim, "superseded", "project-moved", owner, at, { revision: after.revision });
    else if (unmetAdded) this.endClaim(claim, "superseded", "dependency-added", owner, at, { revision: after.revision });
    else
      for (const p of this.rows<ProposalRow>("SELECT * FROM work_proposals WHERE claim = ? AND state = 'pending'", claim.id))
        this.closeProposal(p, "stale", "task-edited", owner, at);
  }

  private actorOf(caller: AgentCaller): Actor {
    return { kind: "session", session: sessionKey(caller.principal), integration: caller.integration, trust: caller.principal.trust };
  }

  /** A decision's history event and audit entry, written in the caller's transaction. Agent text is never copied in. */
  private event(actor: Actor, e: WorkEvent, at: number) {
    this.db
      .prepare(
        `INSERT INTO work_events(at, action, outcome, reason, actor, request, task, revision, claim, card, proposal, decision, designation)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        at,
        e.action,
        e.outcome,
        e.reason ?? null,
        JSON.stringify(actor),
        e.request ?? null,
        e.task ?? null,
        e.revision ?? null,
        e.claim ?? null,
        e.card ?? null,
        e.proposal ?? null,
        e.decision ?? null,
        e.designation ?? null,
      );
    if (e.outcome !== "refused" && e.outcome !== "not-applied") this.changed = true;
    const colon = actor.kind === "session" ? actor.session.indexOf(":") : -1;
    const principal: Principal =
      actor.kind === "owner"
        ? { kind: "user" }
        : actor.kind === "engine"
          ? { kind: "system", component: actor.component }
          : {
              kind: "agent-session",
              agent: actor.session.slice(0, colon),
              sessionId: actor.session.slice(colon + 1),
              workspace: null,
              evidence: [],
              trust: actor.trust as AgentSessionPrincipal["trust"],
            };
    // The audit entry's subject is the task, or, for a decision about a designation alone, the designation.
    this.audit.record(principal, `work-${e.action}`, e.task ?? e.designation ?? null, e.outcome, e.reason ?? null, at);
  }

  private claimView(c: ClaimRow): ClaimView {
    return {
      id: c.id,
      task: c.task,
      holder: c.session,
      trust: c.trust,
      basis: c.basis,
      state: c.state,
      progress: c.progress,
      blocker: c.blocker,
      acquiredAt: c.acquired_at,
      lapsesAt: c.renewed_at + this.settings(c.project).limits.lapseAfterMs,
    };
  }

  private cardView(r: CardRow): ClaimRequestView {
    return { id: r.id, task: r.task, session: r.session, trust: r.trust, revision: r.revision, createdAt: r.created_at, expiresAt: r.expires_at };
  }

  /** A claim's newest notes, each with the progress report sent with it. */
  private notes(claim: string): NoteView[] {
    return this.rows<Omit<NoteView, "report"> & { report: string | null }>(
      "SELECT seq, at, text, progress, report FROM work_claim_notes WHERE claim = ? ORDER BY seq DESC LIMIT ?",
      claim,
      NOTES_SHOWN,
    ).map((n) => ({ ...n, report: storedProgressReport(n.report) }));
  }

  /** A claim's pending proposal, with the completion report sent with it. */
  private pendingProposal(claim: string): ProposalView | null {
    const p = this.row<ProposalRow>("SELECT * FROM work_proposals WHERE claim = ? AND state = 'pending'", claim);
    if (!p) return null;
    return { id: p.id, claim: p.claim, revision: p.revision, at: p.at, evidence: JSON.parse(p.evidence), report: storedCompletionReport(p.report) };
  }

  /** Evidence from proposals the owner confirmed on this task, with who reported it (rule 14). */
  /**
   * Who reported each entry of the task's current evidence, when an agent's confirmed proposal recorded it: the entry
   * must have been present continuously since the very revision that confirmation wrote. An entry the owner added, or
   * one removed and added again since, is not attributed. A revision missing from history leaves it unattributed.
   */
  private reportedEvidence(taskId: string): ReportedEvidence[] {
    const task = this.state.task(taskId);
    if (!task) return [];
    const confirmed = this.rows<ProposalRow & { session: string; accepted_revision: number }>(
      "SELECT p.*, c.session FROM work_proposals p JOIN work_claims c ON c.id = p.claim WHERE p.task = ? AND p.state = 'confirmed' AND p.accepted_revision IS NOT NULL",
      taskId,
    );
    if (!confirmed.length) return [];
    const key = (e: TaskEvidence) => `${e.label}\n${e.ref}`;
    const byRevision = new Map(this.state.history(taskId).map((h) => [h.revision, h.body.evidence.map(key)]));
    byRevision.set(task.revision, task.evidence.map(key));
    return task.evidence.flatMap((e) => {
      let added = task.revision;
      while (byRevision.get(added - 1)?.includes(key(e))) added--;
      const p = confirmed.find((c) => c.accepted_revision === added && (JSON.parse(c.evidence) as TaskEvidence[]).some((x) => key(x) === key(e)));
      return p ? [{ ...e, reportedBy: p.session, claim: p.claim, proposal: p.id, confirmedAt: p.decided_at ?? 0 }] : [];
    });
  }

  private row<T>(sql: string, ...args: Array<string | number | null>): T | undefined {
    return this.db.prepare(sql).get(...args) as T | undefined;
  }

  private rows<T>(sql: string, ...args: Array<string | number | null>): T[] {
    return this.db.prepare(sql).all(...args) as unknown as T[];
  }

  private count(sql: string, ...args: Array<string | number>): number {
    return Number((this.db.prepare(sql).get(...args) as { n: number }).n);
  }
}
