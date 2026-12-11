// Shared Working State, increment 2 (docs/working-state-claiming.md): agents claim ready tasks in their own project,
// report progress and propose completion, under the owner's per-project setting: Off (the default), Ask or Allow.
//
// A claim lets its session write notes, its claim's progress and completion proposals for that one task. It grants
// nothing else. Every decision runs in one write transaction that rechecks the caller's authorization, and commits
// with its event, audit entry, idempotency record and rate charge, refusals included. Storage enforces what no code
// path may skip: at most one active claim per task, and an ended claim, a decided request or a decided proposal never
// changes again (migration 18). Only an acceptance policy sets a task done; this increment's one policy is the
// owner's confirmation.
import { createHash, randomUUID } from "node:crypto";
import type { Db } from "./db.ts";
import { AuditLog } from "./messaging/audit.ts";
import { type AccessSubject } from "./messaging/access.ts";
import { type AgentSessionPrincipal, meetsTrust, type Principal, sessionKey } from "./messaging/principal.ts";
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
  type NoteView,
  type ProjectWorkSettings,
  type ProposalView,
  type TaskEvidence,
  type TaskRecord,
} from "./api-types.ts";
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
const ENGINE: Principal = { kind: "system", component: "working-claims" };

/** A refusal: nothing it names was changed. `code` is the reason recorded with its event. */
export class ClaimError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

export interface ClaimDeps {
  /** Whether the session may act now: neither it nor its integration is revoked. */
  access: { check(principal: AgentSessionPrincipal, integration: string): { ok: true } | { ok: false; reason: string } };
  /** The project a session's folder is placed in now, by id, or null. Read at every call, never cached. */
  projectOf: (workspace: string | null) => string | null;
  clock?: () => number;
}

/** An agent's call, as the engine verified it: the session, the relay's integration, and the call's request id. */
export interface AgentCaller {
  principal: AgentSessionPrincipal;
  integration: string;
  request: string;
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
  evidence: TaskEvidence[];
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
  notes: number;
  acquired_at: number;
  renewed_at: number;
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
  state: string;
  at: number;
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
}

/** The owner fields a claim depends on: a request approved later must still find them as they were. */
const termsOf = (t: TaskRecord) => JSON.stringify({ status: t.status, dependencies: t.dependencies, project: t.project });

const refusal = (e: ClaimError): AgentOutcome => ({ ok: false, code: e.code, refused: e.message });
const iso = (ms: number) => new Date(ms).toISOString();
/** No task, or one outside the caller's view: the same answer, so a refusal never says which (rule 2). */
const notInView = () => new ClaimError("not-in-view", "No task with that id is in your view.");

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === "object")
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .map((k) => [k, canonical((value as Record<string, unknown>)[k])]),
    );
  return value;
}

export class WorkClaims {
  private readonly db: Db;
  private readonly state: WorkingState;
  private readonly deps: ClaimDeps;
  private readonly audit: AuditLog;
  private readonly clock: () => number;

  constructor(db: Db, state: WorkingState, deps: ClaimDeps) {
    this.db = db;
    this.state = state;
    this.deps = deps;
    this.audit = new AuditLog(db);
    this.clock = deps.clock ?? Date.now;
    state.observeOwnerEdits((before, after, at) => this.ownerEdited(before, after, at));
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
   * The owner sets a project's agent setting, acceptance policy or limits. In the same transaction, turning a project
   * Off ends its active claims and closes its pending requests, and leaving Allow ends the claims Allow authorized
   * (rule 3, rule 8). Each change is the owner's decision event, and what it ends links to it.
   */
  setSettings(project: unknown, change: { mode?: unknown; acceptance?: unknown; limits?: unknown }): ProjectWorkSettings & { decision: string } {
    if (typeof project !== "string" || !project.trim() || project.length > TASK_LIMITS.project) throw new ClaimError("invalid", "A project is required.");
    const at = this.clock();
    return this.state.transaction(() => {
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
      this.db
        .prepare(`INSERT INTO work_project_settings(project, mode, acceptance, limits, updated_at) VALUES (?, ?, ?, ?, ?)
          ON CONFLICT(project) DO UPDATE SET mode = excluded.mode, acceptance = excluded.acceptance, limits = excluded.limits, updated_at = excluded.updated_at`)
        .run(project, mode as string, acceptance as string, JSON.stringify(changed), at);
      const decision = randomUUID();
      this.db
        .prepare("INSERT INTO work_policy_decisions(id, project, old_mode, new_mode, at) VALUES (?, ?, ?, ?, ?)")
        .run(decision, project, current.mode, mode as string, at);
      this.event({ kind: "owner" }, { action: "policy", outcome: `${current.mode}->${mode as string}`, decision }, at);
      if (mode === "off") {
        for (const c of this.rows<ClaimRow>("SELECT * FROM work_claims WHERE project = ? AND state = 'active'", project))
          this.endClaim(c, "policy-ended", "project-off", { kind: "owner" }, at, decision);
        for (const card of this.rows<CardRow>("SELECT * FROM work_claim_requests WHERE project = ? AND state = 'pending'", project))
          this.closeCard(card, "stale", "project-off", { kind: "owner" }, at, decision);
      } else if (current.mode === "allow" && mode !== "allow") {
        for (const c of this.rows<ClaimRow>("SELECT * FROM work_claims WHERE project = ? AND state = 'active' AND basis = 'allow-corroborated'", project))
          this.endClaim(c, "policy-ended", "left-allow", { kind: "owner" }, at, decision);
      }
      return { ...this.settings(project), decision };
    });
  }

  // ---- agent operations (src/working-claims-tools.ts) ----

  /** The caller's view of the board: its own project's tasks only, projected for it (rule 2). Changes nothing. */
  view(caller: AgentCaller): { project: string | null; mode: AgentWriteMode; tasks: AgentTask[]; counts: Record<BoardColumn, number> } {
    const counts = Object.fromEntries(BOARD_COLUMNS.map((c) => [c, 0])) as Record<BoardColumn, number>;
    const allowed = this.deps.access.check(caller.principal, caller.integration);
    const project = allowed.ok ? this.deps.projectOf(caller.principal.workspace) : null;
    if (!project) return { project: null, mode: "off", tasks: [], counts };
    const at = this.clock();
    const session = sessionKey(caller.principal);
    const all = this.state.tasks();
    const byId = new Map(all.map((t) => [t.id, t]));
    const visible = all.filter((t) => t.project === project);
    const inView = new Set(visible.map((t) => t.id));
    const active = new Map(this.rows<ClaimRow>("SELECT * FROM work_claims WHERE project = ? AND state = 'active'", project).map((c) => [c.task, c]));
    const mine = new Map(
      this.rows<CardRow>("SELECT * FROM work_claim_requests WHERE session = ? AND state = 'pending' AND expires_at > ?", session, at).map((r) => [r.task, r]),
    );
    const limits = this.settings(project).limits;
    const tasks = visible.map((t): AgentTask => {
      const claim = active.get(t.id);
      const unmet = t.dependencies.filter((d) => byId.get(d)?.status !== "done");
      const column: BoardColumn = t.status !== "open" ? t.status : claim ? claim.progress : unmet.length ? "waiting" : "ready";
      counts[column]++;
      const card = mine.get(t.id);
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
        evidence: t.evidence,
      };
    });
    return { project, mode: this.settings(project).mode, tasks, counts };
  }

  /**
   * Requests a claim on one Ready task (rules 4 to 6). Under Allow, a corroborated session's claim takes effect at
   * once; otherwise the request waits for the owner as a single-use card that reserves nothing.
   */
  claim(caller: AgentCaller, taskId: unknown): AgentOutcome {
    return this.agentWrite(caller, "claim", { task: taskId }, (at) => {
      const session = sessionKey(caller.principal);
      const task = this.visibleTask(caller, taskId);
      const settings = this.acquiring(task);
      const held = this.row<ClaimRow>("SELECT * FROM work_claims WHERE task = ? AND session = ? AND state = 'active'", task.id, session);
      if (held) return { ok: true, state: "active", claim: held.id, existing: true };
      const waiting = this.row<CardRow>("SELECT * FROM work_claim_requests WHERE task = ? AND session = ? AND state = 'pending'", task.id, session);
      if (waiting) return { ok: true, state: "pending-approval", request: waiting.id, existing: true };
      this.ready(task);
      this.sessionRoom(session, settings.limits);
      if (settings.mode === "allow" && meetsTrust(caller.principal.trust, "corroborated")) {
        const id = this.insertClaim(task, caller.principal, caller.integration, "allow-corroborated", null, at);
        this.event(
          this.actorOf(caller),
          { action: "claim", outcome: "active", request: caller.request, task: task.id, revision: task.revision, claim: id },
          at,
        );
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
      this.event(
        this.actorOf(caller),
        { action: "claim-request", outcome: "pending", request: caller.request, task: task.id, revision: task.revision, card: id },
        at,
      );
      return { ok: true, state: "pending-approval", request: id, expiresAt: iso(at + settings.limits.requestExpiresAfterMs) };
    });
  }

  /**
   * A progress report on the caller's own active claim: a note, a progress change (in_progress, or blocked with a
   * blocker), a completion proposal bound to the revision the agent saw, or several at once (rules 9 and 11).
   */
  report(caller: AgentCaller, args: { claim?: unknown; note?: unknown; progress?: unknown; blocker?: unknown; proposal?: unknown }): AgentOutcome {
    return this.agentWrite(caller, "report", args, (at) => {
      const { claim, task, settings } = this.holding(caller, args.claim);
      const limits = settings.limits;
      const note = args.note === undefined || args.note === null ? null : args.note;
      if (note !== null && (typeof note !== "string" || !note.trim() || note.length > limits.noteChars))
        throw new ClaimError("invalid", `A note is text of at most ${limits.noteChars} characters.`);
      const progress = args.progress ?? null;
      if (progress !== null && progress !== "in_progress" && progress !== "blocked") throw new ClaimError("invalid", "progress is in_progress or blocked.");
      const blocker = args.blocker ?? null;
      if (progress === "blocked" && (typeof blocker !== "string" || !blocker.trim() || blocker.length > TASK_LIMITS.blocker))
        throw new ClaimError("invalid", `Blocked progress needs a blocker of at most ${TASK_LIMITS.blocker} characters.`);
      if (progress !== "blocked" && blocker !== null) throw new ClaimError("invalid", "Only blocked progress has a blocker.");
      const proposal = args.proposal === undefined || args.proposal === null ? null : this.proposalInput(args.proposal, limits.evidencePerProposal);
      if (note === null && progress === null && proposal === null)
        throw new ClaimError("invalid", "Report a note, a progress change or a completion proposal.");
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
      const seq = claim.notes + 1;
      this.db
        .prepare("INSERT INTO work_claim_notes(claim, seq, at, text, progress, blocker) VALUES (?, ?, ?, ?, ?, ?)")
        .run(
          claim.id,
          seq,
          at,
          note === null ? null : (note as string).trim(),
          progress as string | null,
          progress === "blocked" ? (blocker as string).trim() : null,
        );
      this.db
        .prepare(
          `UPDATE work_claims SET notes = ?, renewed_at = ?, progress = coalesce(?, progress),
             blocker = CASE WHEN ? IS NULL THEN blocker WHEN ? = 'blocked' THEN ? ELSE NULL END WHERE id = ?`,
        )
        .run(
          seq,
          at,
          progress as string | null,
          progress as string | null,
          progress as string | null,
          progress === "blocked" ? (blocker as string).trim() : null,
          claim.id,
        );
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
          .prepare("INSERT INTO work_proposals(id, claim, task, revision, evidence, state, at) VALUES (?, ?, ?, ?, ?, 'pending', ?)")
          .run(proposalId, claim.id, task.id, proposal.revision, JSON.stringify(proposal.evidence), at);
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
    return this.agentWrite(caller, "release", args, (at) => {
      const { claim, task } = this.holding(caller, args.claim);
      if (typeof args.reason !== "string" || !args.reason.trim() || args.reason.length > TASK_LIMITS.blocker)
        throw new ClaimError("invalid", `A reason of at most ${TASK_LIMITS.blocker} characters is required.`);
      this.endClaim(claim, "released", "released", this.actorOf(caller), at, null, args.reason.trim(), caller.request, task.revision);
      return { ok: true, claim: claim.id, state: "released" };
    });
  }

  // ---- the owner's decisions ----

  /**
   * Approves or declines one pending request (rule 5). Approval rechecks everything in this transaction; if any check
   * fails, the request is closed as stale with its reason, and no claim is made.
   */
  decideRequest(cardId: unknown, approve: boolean): { state: string; reason?: string; claim?: string } {
    const at = this.clock();
    return this.state.transaction(() => {
      const card = typeof cardId === "string" ? this.row<CardRow>("SELECT * FROM work_claim_requests WHERE id = ?", cardId) : undefined;
      if (!card) throw new ClaimError("unknown", "There's no such claim request.");
      if (card.state !== "pending") {
        this.event(
          { kind: "owner" },
          { action: approve ? "approve" : "decline", outcome: "already-closed", reason: card.state, task: card.task, card: card.id },
          at,
        );
        return { state: card.state, reason: "This request was already closed." };
      }
      if (!approve) {
        this.closeCard(card, "declined", "owner-declined", { kind: "owner" }, at);
        return { state: "declined" };
      }
      if (at >= card.expires_at) {
        this.closeCard(card, "expired", "expired", { kind: "owner" }, at);
        return { state: "expired" };
      }
      const principal = JSON.parse(card.principal) as AgentSessionPrincipal;
      let reason: string | null = null;
      const task = this.state.task(card.task);
      const settings = this.settings(card.project);
      if (!this.deps.access.check(principal, card.integration).ok) reason = "access-revoked";
      else if (this.deps.projectOf(principal.workspace) !== card.project) reason = "placement-changed";
      else if (settings.mode === "off") reason = "project-off";
      else if (!task || task.project !== card.project || termsOf(task) !== card.terms) reason = "task-changed";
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
      const claim = this.insertClaim(task, principal, card.integration, "owner-approved", card.id, at);
      this.closeCard(card, "approved", "owner-approved", { kind: "owner" }, at, null, claim);
      this.event({ kind: "owner" }, { action: "claim", outcome: "active", task: task.id, revision: task.revision, claim, card: card.id }, at);
      return { state: "approved", claim };
    });
  }

  /** Ends an active claim at the owner's word. */
  revokeClaim(claimId: unknown): { state: string } {
    const at = this.clock();
    return this.state.transaction(() => {
      const claim = typeof claimId === "string" ? this.row<ClaimRow>("SELECT * FROM work_claims WHERE id = ?", claimId) : undefined;
      if (!claim) throw new ClaimError("unknown", "There's no such claim.");
      if (claim.state !== "active") return { state: claim.state };
      this.endClaim(claim, "revoked", "owner-revoked", { kind: "owner" }, at);
      return { state: "revoked" };
    });
  }

  /**
   * Confirms or declines a completion proposal under the project's acceptance policy (rule 11). Confirmation is one
   * transaction: the proposal pending, its claim active, the task at the bound revision and every dependency done.
   * Then the evidence is recorded, the task becomes done, and the claim completes. Otherwise only the attempt is
   * recorded.
   */
  decideProposal(proposalId: unknown, confirm: boolean): { state: string; reason?: string; task?: TaskRecord } {
    const at = this.clock();
    return this.state.transaction(() => {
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
      this.closeProposal(p, "confirmed", "owner-confirmed", { kind: "owner" }, at);
      this.endClaim(claim, "completed", "owner-confirmed", { kind: "owner" }, at);
      const { schema: _s, revision, createdAt: _c, updatedAt: _u, ...input } = task;
      const done = this.state.updateWithin({ ...input, status: "done", blocker: null, evidence }, revision, at);
      return { state: "confirmed", task: done };
    });
  }

  /** The user revoked a session's or an integration's access: its claims end now, and its requests close (rule 8). */
  revokeSubject(subject: AccessSubject) {
    const at = this.clock();
    this.state.transaction(() => {
      const claims =
        subject.kind === "session"
          ? this.rows<ClaimRow>("SELECT * FROM work_claims WHERE session = ? AND state = 'active'", `${subject.agent}:${subject.sessionId}`)
          : this.rows<ClaimRow>("SELECT * FROM work_claims WHERE state = 'active'").filter(
              (c) => c.integration === subject.integration || c.session.startsWith(`${subject.integration}:`),
            );
      for (const c of claims) this.endClaim(c, "revoked", "access-revoked", { kind: "owner" }, at);
      const cards =
        subject.kind === "session"
          ? this.rows<CardRow>("SELECT * FROM work_claim_requests WHERE session = ? AND state = 'pending'", `${subject.agent}:${subject.sessionId}`)
          : this.rows<CardRow>("SELECT * FROM work_claim_requests WHERE state = 'pending'").filter(
              (c) => c.integration === subject.integration || c.session.startsWith(`${subject.integration}:`),
            );
      for (const card of cards) this.closeCard(card, "stale", "access-revoked", { kind: "owner" }, at);
    });
  }

  // ---- the owner's board ----

  /** The planning board, with each task's active claim, its newest notes, waiting requests and proposal. */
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
      };
    });
    const projects = this.rows<{ project: string }>("SELECT project FROM work_project_settings ORDER BY project").map((r) => this.settings(r.project));
    return { ...board, tasks, counts, projects };
  }

  /** A task's agent and engine events, newest first: who did what, and when (rule 12). */
  events(task: string, limit = 200) {
    return this.rows<Record<string, unknown> & { actor: string }>("SELECT * FROM work_events WHERE task = ? ORDER BY seq DESC LIMIT ?", task, limit).map(
      (e) => ({ ...e, actor: JSON.parse(e.actor) }),
    );
  }

  /**
   * The engine's housekeeping, in a transaction of its own: claims past their lapse time lapse, requests past their
   * expiry expire, and the rate window and unlinked records past retention are pruned. Writes check lapse and expiry
   * themselves too, so nothing depends on this having run.
   */
  sweep() {
    const at = this.clock();
    this.state.transaction(() => {
      for (const c of this.rows<ClaimRow>("SELECT * FROM work_claims WHERE state = 'active'"))
        if (at >= c.renewed_at + this.settings(c.project).limits.lapseAfterMs)
          this.endClaim(c, "lapsed", "no-progress", { kind: "engine", component: "working-claims" }, at);
      for (const card of this.rows<CardRow>("SELECT * FROM work_claim_requests WHERE state = 'pending' AND expires_at <= ?", at))
        this.closeCard(card, "expired", "expired", { kind: "engine", component: "working-claims" }, at);
      this.db.prepare("DELETE FROM work_agent_writes WHERE at <= ?").run(at - RATE_WINDOW_MS);
      const cutoff = at - UNLINKED_RETENTION_MS;
      this.db.prepare("DELETE FROM work_events WHERE task IS NULL AND decision IS NULL AND at <= ?").run(cutoff);
      this.db.prepare("DELETE FROM work_agent_requests WHERE task IS NULL AND at <= ?").run(cutoff);
      this.db
        .prepare(
          "DELETE FROM work_events WHERE task IS NULL AND decision IS NOT NULL AND at <= ? AND decision NOT IN (SELECT decision FROM work_events WHERE task IS NOT NULL AND decision IS NOT NULL)",
        )
        .run(cutoff);
      this.db
        .prepare("DELETE FROM work_policy_decisions WHERE at <= ? AND id NOT IN (SELECT decision FROM work_events WHERE decision IS NOT NULL)")
        .run(cutoff);
    });
  }

  // ---- inside a write transaction ----

  /**
   * One agent write (rules 7, 12, 13): replays an identical retry, refuses a reused request id with a different
   * payload, charges the session's rate, and runs the operation in a savepoint. A refusal rolls the operation back,
   * and is recorded with its idempotency record and charge in the same transaction. Engine effects due before the
   * call (lapse, expiry, lost trust) are applied first, so they hold even when the call is refused.
   */
  private agentWrite(caller: AgentCaller, operation: string, args: Record<string, unknown>, run: (at: number) => AgentOutcome): AgentOutcome {
    const at = this.clock();
    const session = sessionKey(caller.principal);
    const digest = createHash("sha256")
      .update(JSON.stringify(canonical([operation, args])))
      .digest("hex");
    return this.state.transaction(() => {
      const prior = this.row<{ digest: string; task: string | null; outcome: string }>(
        "SELECT digest, task, outcome FROM work_agent_requests WHERE session = ? AND operation = ? AND request = ?",
        session,
        operation,
        caller.request,
      );
      if (prior) {
        if (prior.digest !== digest) {
          const e = new ClaimError("request-reused", "This request id was already used for a different request. Make the new request as a new call.");
          this.event(this.actorOf(caller), { action: operation, outcome: "refused", reason: e.code, request: caller.request }, at);
          return refusal(e);
        }
        // An identical retry: the stored outcome, if the caller may still see the task it concerned.
        if (prior.task && !this.inView(caller, prior.task)) return refusal(notInView());
        return JSON.parse(prior.outcome) as AgentOutcome;
      }
      this.settleCaller(caller, at);
      const project = this.deps.projectOf(caller.principal.workspace);
      const limits = project ? this.settings(project).limits : DEFAULT_CLAIM_LIMITS;
      const recent = this.count("SELECT count(*) AS n FROM work_agent_writes WHERE session = ? AND at > ?", session, at - RATE_WINDOW_MS);
      this.db.prepare("INSERT INTO work_agent_writes(session, at) VALUES (?, ?)").run(session, at);
      let outcome: AgentOutcome;
      if (recent >= limits.writesPerMinute)
        outcome = refusal(new ClaimError("rate", "Too many task writes from this session in the last minute. Try again shortly."));
      else {
        this.db.exec("SAVEPOINT work_agent_write");
        try {
          outcome = run(at);
        } catch (error) {
          if (!(error instanceof ClaimError)) {
            this.db.exec("ROLLBACK TO work_agent_write");
            this.db.exec("RELEASE work_agent_write");
            throw error;
          }
          outcome = refusal(error);
        }
        if (!outcome.ok) this.db.exec("ROLLBACK TO work_agent_write");
        this.db.exec("RELEASE work_agent_write");
      }
      const task = this.taskOfCall(caller, operation, args);
      if (!outcome.ok) this.event(this.actorOf(caller), { action: operation, outcome: "refused", reason: outcome.code, request: caller.request, task }, at);
      this.db
        .prepare("INSERT INTO work_agent_requests(session, operation, request, digest, task, outcome, at) VALUES (?, ?, ?, ?, ?, ?, ?)")
        .run(session, operation, caller.request, digest, task, JSON.stringify(outcome), at);
      return outcome;
    });
  }

  /** The task a call concerned, when it's in the caller's view: kept with the call's records, never a hidden id. */
  private taskOfCall(caller: AgentCaller, operation: string, args: Record<string, unknown>): string | null {
    if (operation === "claim") return typeof args.task === "string" && this.inView(caller, args.task) ? args.task : null;
    const c =
      typeof args.claim === "string"
        ? this.row<ClaimRow>("SELECT task FROM work_claims WHERE id = ? AND session = ?", args.claim, sessionKey(caller.principal))
        : undefined;
    return c?.task ?? null;
  }

  /** Engine effects already due for the caller: its claims past lapse time, or authorized by trust it no longer has. */
  private settleCaller(caller: AgentCaller, at: number) {
    const engine: Actor = { kind: "engine", component: "working-claims" };
    for (const c of this.rows<ClaimRow>("SELECT * FROM work_claims WHERE session = ? AND state = 'active'", sessionKey(caller.principal))) {
      if (at >= c.renewed_at + this.settings(c.project).limits.lapseAfterMs) this.endClaim(c, "lapsed", "no-progress", engine, at);
      else if (c.basis === "allow-corroborated" && !meetsTrust(caller.principal.trust, "corroborated")) this.endClaim(c, "lapsed", "trust-dropped", engine, at);
    }
    for (const card of this.rows<CardRow>(
      "SELECT * FROM work_claim_requests WHERE session = ? AND state = 'pending' AND expires_at <= ?",
      sessionKey(caller.principal),
      at,
    ))
      this.closeCard(card, "expired", "expired", engine, at);
  }

  private inView(caller: AgentCaller, taskId: string): boolean {
    const task = this.state.task(taskId);
    return !!task?.project && task.project === this.deps.projectOf(caller.principal.workspace);
  }

  /** A task in the caller's view, checked now; any other id gets the same refusal as an unknown one. */
  private visibleTask(caller: AgentCaller, taskId: unknown): TaskRecord {
    if (typeof taskId !== "string" || taskId.length > TASK_LIMITS.id) throw notInView();
    const allowed = this.deps.access.check(caller.principal, caller.integration);
    if (!allowed.ok) throw new ClaimError("access-revoked", allowed.reason);
    if (!this.inView(caller, taskId)) throw notInView();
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

  /**
   * The holding predicate (rule 8): the caller's access and placement now, the named claim active and the caller's,
   * not past its lapse time, and its authorization basis still holding. No cap or card check.
   */
  private holding(caller: AgentCaller, claimId: unknown): { claim: ClaimRow; task: TaskRecord; settings: ProjectWorkSettings } {
    const allowed = this.deps.access.check(caller.principal, caller.integration);
    if (!allowed.ok) throw new ClaimError("access-revoked", allowed.reason);
    const claim =
      typeof claimId === "string"
        ? this.row<ClaimRow>("SELECT * FROM work_claims WHERE id = ? AND session = ?", claimId, sessionKey(caller.principal))
        : undefined;
    if (!claim) throw new ClaimError("no-claim", "This session holds no claim with that id.");
    if (claim.state !== "active")
      throw new ClaimError(
        "claim-ended",
        `That claim has ended (${claim.state.replace("-", " ")}). Claim the task again to continue: a new claim gets a new id.`,
      );
    if (this.deps.projectOf(caller.principal.workspace) !== claim.project) throw new ClaimError("placement", "This session isn't in the task's project now.");
    const settings = this.settings(claim.project);
    if (settings.mode === "off") throw new ClaimError("project-off", "Agents can't work on tasks in this project now.");
    if (claim.basis === "allow-corroborated" && (settings.mode !== "allow" || !meetsTrust(caller.principal.trust, "corroborated")))
      throw new ClaimError("basis", "This claim's authorization no longer holds.");
    const task = this.state.task(claim.task);
    if (!task || task.project !== claim.project) throw notInView();
    return { claim, task, settings };
  }

  private proposalInput(raw: unknown, max: number): { revision: number; evidence: TaskEvidence[] } {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new ClaimError("invalid", "A proposal has the task revision you read and evidence links.");
    const { revision, evidence, ...rest } = raw as Record<string, unknown>;
    if (Object.keys(rest).length) throw new ClaimError("invalid", "A proposal has only a revision and evidence.");
    if (!Number.isSafeInteger(revision) || (revision as number) < 1) throw new ClaimError("invalid", "A proposal names the task revision you read.");
    if (!Array.isArray(evidence) || evidence.length === 0 || evidence.length > max)
      throw new ClaimError("invalid", `Completion evidence is a list of 1 to ${max} links.`);
    const one = (v: unknown, field: string, maxChars: number) => {
      if (typeof v !== "string" || !v.trim() || v.length > maxChars || /[\r\n]/.test(v))
        throw new ClaimError("invalid", `Each evidence ${field} is one line of at most ${maxChars} characters.`);
      return v.trim();
    };
    return {
      revision: revision as number,
      evidence: evidence.map((e) => {
        if (!e || typeof e !== "object" || Array.isArray(e)) throw new ClaimError("invalid", "Each evidence link has a label and a ref.");
        const { label, ref, ...more } = e as Record<string, unknown>;
        if (Object.keys(more).length) throw new ClaimError("invalid", "Each evidence link has only a label and a ref.");
        return { label: one(label, "label", TASK_LIMITS.evidenceLabel), ref: one(ref, "ref", TASK_LIMITS.evidenceRef) };
      }),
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
    decision: string | null = null,
    agentReason: string | null = null,
    request: string | null = null,
    revision: number | null = null,
  ) {
    this.db
      .prepare("UPDATE work_claims SET state = ?, reason = ?, ended_at = ?, decision = ? WHERE id = ? AND state = 'active'")
      .run(state, agentReason ?? reason, at, decision, claim.id);
    this.event(actor, { action: "claim-end", outcome: state, reason, request, task: claim.task, revision, claim: claim.id, decision }, at);
    for (const p of this.rows<ProposalRow>("SELECT * FROM work_proposals WHERE claim = ? AND state = 'pending'", claim.id))
      this.closeProposal(p, "stale", `claim-${state}`, actor, at, decision);
  }

  private closeCard(card: CardRow, state: string, reason: string, actor: Actor, at: number, decision: string | null = null, claim: string | null = null) {
    this.db
      .prepare("UPDATE work_claim_requests SET state = ?, reason = ?, claim = ?, decided_at = ? WHERE id = ? AND state = 'pending'")
      .run(state, reason, claim, at, card.id);
    this.event(actor, { action: "claim-request-close", outcome: state, reason, task: card.task, revision: card.revision, card: card.id, claim, decision }, at);
  }

  private closeProposal(p: ProposalRow, state: string, reason: string, actor: Actor, at: number, decision: string | null = null) {
    this.db.prepare("UPDATE work_proposals SET state = ?, reason = ?, decided_at = ? WHERE id = ? AND state = 'pending'").run(state, reason, at, p.id);
    this.event(actor, { action: "proposal-close", outcome: state, reason, task: p.task, revision: p.revision, claim: p.claim, proposal: p.id, decision }, at);
  }

  /**
   * An owner edit, in its own transaction (rule 9): cancellation, a project move, or a dependency added that isn't
   * done supersedes the active claim; a direct done completes it; any other change leaves the claim but makes its
   * pending proposal stale, because it was made against a different revision.
   */
  private ownerEdited(before: TaskRecord, after: TaskRecord, at: number) {
    const claim = this.row<ClaimRow>("SELECT * FROM work_claims WHERE task = ? AND state = 'active'", after.id);
    if (!claim) return;
    const added = after.dependencies.filter((d) => !before.dependencies.includes(d));
    const unmetAdded = added.some((d) => this.state.task(d)?.status !== "done");
    if (after.status === "cancelled" || after.project !== before.project || unmetAdded)
      this.endClaim(
        claim,
        "superseded",
        after.status === "cancelled" ? "cancelled" : after.project !== before.project ? "project-moved" : "dependency-added",
        { kind: "owner" },
        at,
        null,
        null,
        null,
        after.revision,
      );
    else if (after.status === "done") this.endClaim(claim, "completed", "owner-done", { kind: "owner" }, at, null, null, null, after.revision);
    else
      for (const p of this.rows<ProposalRow>("SELECT * FROM work_proposals WHERE claim = ? AND state = 'pending'", claim.id))
        this.closeProposal(p, "stale", "task-edited", { kind: "owner" }, at);
  }

  private actorOf(caller: AgentCaller): Actor {
    return { kind: "session", session: sessionKey(caller.principal), integration: caller.integration, trust: caller.principal.trust };
  }

  /** A decision's history event and audit entry, written in the caller's transaction. Agent text is never copied in. */
  private event(actor: Actor, e: WorkEvent, at: number) {
    this.db
      .prepare(
        `INSERT INTO work_events(at, action, outcome, reason, actor, request, task, revision, claim, card, proposal, decision)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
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
      );
    const principal: Principal =
      actor.kind === "owner"
        ? { kind: "user" }
        : actor.kind === "engine"
          ? ENGINE
          : {
              kind: "agent-session",
              agent: actor.session.slice(0, actor.session.indexOf(":")),
              sessionId: actor.session.slice(actor.session.indexOf(":") + 1),
              workspace: null,
              evidence: [],
              trust: actor.trust as AgentSessionPrincipal["trust"],
            };
    this.audit.record(principal, `work-${e.action}`, e.task ?? null, e.outcome, e.reason ?? null, at);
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

  private notes(claim: string): NoteView[] {
    return this.rows<NoteView>("SELECT seq, at, text, progress FROM work_claim_notes WHERE claim = ? ORDER BY seq DESC LIMIT ?", claim, NOTES_SHOWN);
  }

  private pendingProposal(claim: string): ProposalView | null {
    const p = this.row<ProposalRow>("SELECT * FROM work_proposals WHERE claim = ? AND state = 'pending'", claim);
    return p ? { id: p.id, claim: p.claim, revision: p.revision, at: p.at, evidence: JSON.parse(p.evidence) } : null;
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
