// Shared Working State, increment 3, milestone 4 (docs/working-state-teams.md §4, docs/working-state-teams-specs.md
// M4): offers. An offer names one Ready task, one session and the task's revision. The owner makes one on the board,
// or the project's leader with assign_task. It carries no text and authorizes nothing: a claim on the task still
// needs everything a claim needs. While an offer is pending its task is reserved: a claim on it is created only for
// the offer's session. A held offer waits for the owner's approval of a first contact and reserves nothing.
//
// This module holds what an offer is and how one is made, let through and ended. It opens no transaction of its own:
// every method below "inside a transaction" runs in a write transaction WorkClaims holds (src/working-claims.ts),
// which settles what is due first, and an agent's call reaches it through that module's one agent write (identity,
// request ids, rate, refusal records). What can't be read inside a transaction, a session's listing by its
// integration, is read before it and handed in. Storage enforces what no code path may skip (migration 24).
//
// Making an offer sends no message, starts no turn, calls no model and reads no billing state.
import { randomUUID } from "node:crypto";
import type { OfferState, OfferView, ProjectWorkSettings, TaskRecord } from "./api-types.ts";
import type { Db } from "./db.ts";
import type { ContactQuestion, ContactVerdict, Listed } from "./messaging/contact.ts";
import type { AgentSessionPrincipal } from "./messaging/principal.ts";
import { SESSION_KEY, sessionKey } from "./messaging/principal.ts";
import type { Actor, AgentCaller, AgentOutcome, DesignationGrant, SessionNow, WorkEvent } from "./working-claims.ts";
import { ClaimError } from "./working-errors.ts";
import { actionTrust } from "./working-roles.ts";

export interface OfferRow {
  id: string;
  task: string;
  project: string;
  revision: number;
  /** The session it was made to, and the integration that lists it. */
  session: string;
  integration: string;
  /** Who made it: the owner, a leader, or the engine for an approved plan's task (Team, src/team-work.ts). */
  maker: "owner" | "designated" | "plan";
  maker_session: string | null;
  maker_integration: string | null;
  /** JSON: the leader's identity as its call was made with. */
  maker_principal: string | null;
  designation: string | null;
  state: OfferState;
  reason: string | null;
  claim: string | null;
  decision: string | null;
  created_at: number;
  held_until: number | null;
  pending_at: number | null;
  expires_at: number | null;
  ended_at: number | null;
}

/** How an offer can end. Each is final. */
export type OfferEnd = Exclude<OfferState, "held" | "pending">;

/**
 * What was read of a task's reservation before a transaction: the offer that was pending then, and its session as
 * its integration saw it. It applies inside the transaction only to that same offer.
 */
export interface ReservationReading {
  offer: string;
  now: SessionNow;
}

/** Messaging's contact rules, as the engine wires them (src/messaging/contact.ts). */
export interface OfferContact {
  check(question: ContactQuestion): ContactVerdict;
  hierarchy(...sessions: Array<{ agent: string; sessionId: string }>): "ok" | "subordinate" | "unknown";
}

/** What this module uses of WorkClaims, inside that module's transactions. */
export interface OfferHost {
  db: Db;
  event(actor: Actor, e: WorkEvent, at: number): void;
  settings(project: string): ProjectWorkSettings;
  task(id: string): TaskRecord | null;
  /** The project a folder is placed in now, read uncached. */
  projectOf(workspace: string | null): string | null;
  /** The same for an offer made for a plan (ClaimDeps.projectNow): undefined when that can't be told. */
  projectNow(workspace: string | null): string | null | undefined;
  /** Whether this designation can be used by a session in this folder now: one that is part of Team needs the folder's project told for certain. */
  usableFrom(designation: string, workspace: string | null): boolean;
  /** Whether a session's access to Agent Connector holds now. */
  access(principal: AgentSessionPrincipal, integration: string): boolean;
  /** Ready (rule 4 of increment 2): open, every dependency done, no active claim. Refuses otherwise. */
  ready(task: TaskRecord): void;
  /** Closes, as stale, the pending claim requests bound to an offer that is ending. */
  closeBound(offer: string, actor: Actor, at: number, decision: string | null): void;
  scopeProject?: (workspace: string | null) => string | null;
  checkScope(task: string, grant: string, integration: string): void;
  /** The designated-write check (M1), inside the write's transaction. */
  checkDesignation(caller: AgentCaller, project: string | null, designation: unknown, action: string): DesignationGrant;
  /** A task in the caller's view, after the caller's access is checked; any other id gets the same refusal. */
  visibleTask(caller: AgentCaller, project: string | null, task: unknown): TaskRecord;
  actorOf(caller: AgentCaller): Actor;
  /** A session as its integration lists it now. Asked before a transaction, never inside one. */
  sessionNow?: (principal: AgentSessionPrincipal, integration: string) => Promise<SessionNow>;
  contact?: OfferContact;
  /**
   * Team (src/team-work.ts): the session one of a run's tasks is reserved for while Team is on and the run hasn't
   * ended, or null. Such a task's only offer is the one the engine makes for its plan: no other is made or let
   * through, to that session or any other.
   */
  reservedByPlan?: (task: string) => string | null;
}

const ENGINE: Actor = { kind: "engine", component: "working-claims" };
const OWNER: Actor = { kind: "owner" };
const ENDED_SHOWN = 3;
const OFFER_ACTION = "offer";
const iso = (ms: number) => new Date(ms).toISOString();

/**
 * The one refusal for a session a leader can't offer to, whatever the reason: unknown, hidden, revoked, in another
 * project, subordinate, the leader itself, or messaging turned off. It says nothing of which.
 */
const noSuchSession = () => new ClaimError("no-such-session", "There's no session with that id that this session can offer a task to.");
/** No offer with that id, another session's, a held one, or one that has ended: the same answer. */
const noOffer = () => new ClaimError("no-offer", "There's no pending offer with that id made to this session.");
const noOwnOffer = () => new ClaimError("no-offer", "This session has no open offer with that id under that designation.");
/** Not a verdict on any session: nothing was created or changed. */
const notNow = () => new ClaimError("unavailable", "That session couldn't be checked now. Nothing changed. Try again shortly.");
export const reserved = () => new ClaimError("reserved", "This task is reserved for another session now.");

/** Names a session, for its integration's listing and the access record: no trust is claimed or used. */
export function named(session: unknown): { key: string; principal: AgentSessionPrincipal; integration: string } | null {
  const match = typeof session === "string" ? SESSION_KEY.exec(session) : null;
  if (!match) return null;
  const principal: AgentSessionPrincipal = { kind: "agent-session", agent: match[1], sessionId: match[2], workspace: null, evidence: [], trust: "routing" };
  return { key: sessionKey(principal), principal, integration: principal.agent };
}

/** A session's listing as messaging's guards take it. */
const listed = (principal: AgentSessionPrincipal, now: { workspace: string | null } | null): Listed =>
  now
    ? { ok: true, session: { agent: principal.agent, sessionId: principal.sessionId, title: null, workspace: now.workspace } }
    : { ok: false, reason: "That session isn't listed by its agent now." };

const unknownNow = (now: SessionNow | undefined): now is { unavailable: true } | undefined => now === undefined || (now !== null && "unavailable" in now);

export class WorkOffers {
  private readonly host: OfferHost;

  constructor(host: OfferHost) {
    this.host = host;
  }

  // ---- reads ----

  get(id: unknown): OfferRow | undefined {
    return typeof id === "string" && id.length <= 64 ? this.row("SELECT * FROM work_offers WHERE id = ?", id) : undefined;
  }

  /** A task's pending offer. Storage keeps it to one. */
  pending(task: string): OfferRow | undefined {
    return this.row("SELECT * FROM work_offers WHERE task = ? AND state = 'pending'", task);
  }

  /** The reservation's one predicate: the session of the task's pending offer, or null. A held or ended offer reserves nothing. */
  reservedFor(task: string): string | null {
    return this.pending(task)?.session ?? null;
  }

  /** A task's open offers: held ones in the order they were made, then the pending one. */
  open(task: string): OfferRow[] {
    return this.rows("SELECT * FROM work_offers WHERE task = ? AND state IN ('held', 'pending') ORDER BY state, created_at, id", task);
  }

  /** The offers `session` may see and act on: pending ones made to it, in `project`. A held offer is none of them. */
  pendingFor(session: string, project: string): OfferRow[] {
    return this.rows("SELECT * FROM work_offers WHERE session = ? AND project = ? AND state = 'pending'", session, project);
  }

  /** Every pending offer in a project, by task. */
  pendingIn(project: string): Map<string, OfferRow> {
    return new Map(this.rows("SELECT * FROM work_offers WHERE project = ? AND state = 'pending'", project).map((o) => [o.task, o]));
  }

  /** The open offers made under a designation, oldest first. */
  madeUnder(designation: string): OfferRow[] {
    return this.rows("SELECT * FROM work_offers WHERE designation = ? AND state IN ('held', 'pending') ORDER BY created_at, id", designation);
  }

  // ---- before a transaction ----

  /** A session as its integration lists it now: its folder, null when it isn't eligible, or that it can't be told now. */
  async eligibility(principal: AgentSessionPrincipal, integration: string): Promise<SessionNow> {
    if (!this.host.sessionNow) return { unavailable: true };
    try {
      return await this.host.sessionNow(principal, integration);
    } catch {
      return { unavailable: true };
    }
  }

  /** A named session as its integration lists it now, or undefined when the name isn't a session's. */
  async eligibilityOf(session: unknown): Promise<SessionNow | undefined> {
    const to = named(session);
    return to ? this.eligibility(to.principal, to.integration) : undefined;
  }

  /**
   * Notes a task's pending offer and reads its session's eligibility, when the reservation could refuse a decision
   * about to be made: one for a session other than `forSession`, or any decision when that is null.
   */
  async readReservation(task: unknown, forSession: string | null): Promise<ReservationReading | null> {
    const pending = typeof task === "string" ? this.pending(task) : undefined;
    if (!pending || pending.session === forSession) return null;
    return this.read(pending);
  }

  /** The same reading for every pending offer, for the engine's housekeeping. */
  async readAll(): Promise<ReservationReading[]> {
    const readings: ReservationReading[] = [];
    for (const o of this.rows("SELECT * FROM work_offers WHERE state = 'pending' ORDER BY pending_at, id")) readings.push(await this.read(o));
    return readings;
  }

  private async read(o: OfferRow): Promise<ReservationReading> {
    const to = named(o.session);
    return { offer: o.id, now: to ? await this.eligibility(to.principal, o.integration) : null };
  }

  // ---- inside a transaction: what is due ----

  private expired(o: OfferRow, at: number): boolean {
    return at >= (o.state === "pending" ? (o.expires_at as number) : (o.held_until as number));
  }

  /** Whether an offer that is still open has run out by now, so that the next write ends it. A plain read. */
  isDue(offer: string, at: number): boolean {
    const o = this.get(offer);
    return !!o && (o.state === "pending" || o.state === "held") && this.expired(o, at);
  }

  /** What is due now: an offer past its fixed expiry, a held offer the owner didn't answer, an offer whose session's access is revoked. */
  settleDue(at: number) {
    for (const o of this.rows("SELECT * FROM work_offers WHERE state IN ('held', 'pending') ORDER BY created_at, id")) {
      const to = named(o.session);
      if (this.expired(o, at)) this.end(o, "expired", "expired", ENGINE, at);
      else if (!to || !this.host.access(to.principal, o.integration)) this.end(o, "ended", "revoked", ENGINE, at);
    }
  }

  /**
   * Applies a reading made before this transaction. Only to the offer that was read, and only while it is still
   * pending: if another offer is pending now, the reservation was replaced meanwhile and stands. A session that
   * isn't eligible, or whose folder is now outside the task's project, loses the offer. One whose eligibility
   * couldn't be told keeps it: the offer still ends at its fixed expiry. So does one made for a plan while its
   * session's folder couldn't be placed: the engine makes that offer once, and ending it would ask the owner.
   */
  settle(reading: ReservationReading | null | undefined, at: number) {
    if (!reading) return;
    const o = this.get(reading.offer);
    if (o?.state !== "pending") return;
    const now = reading.now;
    if (unknownNow(now)) return;
    const project = now === null ? null : o.maker === "plan" ? this.host.projectNow(now.workspace) : this.host.projectOf(now.workspace);
    if (project !== undefined && project !== o.project) this.end(o, "ended", "ineligible", ENGINE, at);
  }

  // ---- inside a transaction: ending ----

  /**
   * Ends an open offer. Storage refuses any later change to it. A pending offer that ends without being accepted
   * first closes the pending requests bound to it, by the same actor: no request outlives the offer it named.
   */
  end(
    o: OfferRow,
    state: OfferEnd,
    reason: string,
    actor: Actor,
    at: number,
    extra: { decision?: string | null; claim?: string | null; request?: string | null } = {},
  ) {
    if (o.state === "pending" && state !== "accepted") this.host.closeBound(o.id, actor, at, extra.decision ?? null);
    this.host.db
      .prepare("UPDATE work_offers SET state = ?, reason = ?, claim = ?, ended_at = ?, decision = ? WHERE id = ? AND state IN ('held', 'pending')")
      .run(state, reason, extra.claim ?? null, at, extra.decision ?? null, o.id);
    this.host.event(
      actor,
      {
        action: "offer-end",
        outcome: state,
        reason,
        request: extra.request,
        task: o.task,
        revision: o.revision,
        offer: o.id,
        designation: o.designation,
        claim: extra.claim,
        decision: extra.decision,
      },
      at,
    );
  }

  /** Ends, as `ended`, every open offer a condition selects: a project turned Off, offers returned to the owner, a designation ended. */
  endWhere(where: string, args: Array<string | number>, reason: string, actor: Actor, at: number, decision: string | null = null) {
    for (const o of this.rows(`SELECT * FROM work_offers WHERE state IN ('held', 'pending') AND ${where} ORDER BY created_at, id`, ...args))
      this.end(o, "ended", reason, actor, at, { decision });
  }

  /**
   * A claim was just created on a task, in this transaction. The offer it named is accepted, and the claim is what
   * accepted it. Every other open offer on the task ends, held ones too: a claimed task has no open offer. A pending
   * offer the claim didn't name ends as `claimed`; it isn't recorded as accepted.
   */
  claimed(task: string, claim: string, accepted: string | null, actor: Actor, at: number, request: string | null = null) {
    for (const o of this.open(task)) {
      if (o.id === accepted) this.end(o, "accepted", "accepted", actor, at, { claim, request });
      else this.end(o, "ended", "claimed", actor, at, { request });
    }
  }

  // ---- inside a transaction: the offered session ----

  /**
   * The offer a session's call names: pending, made to that session, in the project the call was placed in, and for
   * `task` when the call names one. Anything else is the same refusal, a held offer included: until the owner lets
   * it through, the session it names can't see it or act on it.
   */
  named(session: string, project: string | null, offer: unknown, task?: string): OfferRow {
    const o = this.get(offer);
    if (o?.state !== "pending" || o.session !== session || !project || o.project !== project || (task !== undefined && o.task !== task)) throw noOffer();
    return o;
  }

  /** The offered session declines (release_task with an offer). */
  decline(caller: AgentCaller, project: string | null, offer: unknown, at: number): AgentOutcome {
    if (!this.host.access(caller.principal, caller.integration)) throw new ClaimError("access-revoked", "This session's access to Agent Connector is revoked.");
    const o = this.named(sessionKey(caller.principal), project, offer);
    this.end(o, "declined", "session-declined", this.host.actorOf(caller), at, { request: caller.request });
    return { ok: true, offer: o.id, state: "declined" };
  }

  // ---- inside a transaction: a leader (assign_task) ----

  /**
   * A leader offers a task to a session, in the specification's order. `toNow` is the named session as its
   * integration listed it just before this transaction; undefined when the name isn't a session's.
   */
  assign(
    caller: AgentCaller,
    project: string | null,
    args: { designation?: unknown; task?: unknown; revision?: unknown; to?: unknown },
    at: number,
    toNow: SessionNow | undefined,
  ): AgentOutcome {
    const h = this.host;
    const grant = h.checkDesignation(caller, project, args.designation, OFFER_ACTION);
    const settings = h.settings(grant.project);
    if (settings.offers !== "designated") throw new ClaimError("owner-only", "Only the owner offers tasks in this project now.");
    const task = h.visibleTask(caller, project, args.task);
    h.checkScope(task.id, grant.id, caller.integration);
    if (!Number.isSafeInteger(args.revision) || (args.revision as number) < 1) throw new ClaimError("invalid", "An offer names the task revision you read.");
    if (args.revision !== task.revision)
      throw new ClaimError("stale-revision", `The task changed since you read it: it's at revision ${task.revision}. Read it again before you offer it.`);
    const to = named(args.to);
    const actor = h.actorOf(caller);
    // The same offer again: an open offer always names the task's current revision, so this is the one the call means.
    const existing = to
      ? this.row("SELECT * FROM work_offers WHERE designation = ? AND task = ? AND session = ? AND state IN ('held', 'pending')", grant.id, task.id, to.key)
      : undefined;
    if (existing) {
      h.event(
        actor,
        { action: "offer", outcome: "existing", request: caller.request, task: task.id, revision: task.revision, offer: existing.id, designation: grant.id },
        at,
      );
      return { ok: true, offer: existing.id, state: existing.state, existing: true, ...this.timesOf(existing) };
    }
    h.ready(task);
    if (this.pending(task.id) || h.reservedByPlan?.(task.id)) throw reserved();
    // Contact: messaging's own rules, read from records now, then what an offer needs whatever messaging allows.
    if (!to || !h.contact || to.key === sessionKey(caller.principal)) throw noSuchSession();
    if (unknownNow(toNow)) throw notNow();
    const verdict = h.contact.check({
      from: caller.principal,
      to: to.principal,
      requiredTrust: actionTrust(OFFER_ACTION) ?? "verified",
      recipient: listed(to.principal, toNow),
    });
    if (verdict === "deny" || toNow === null) throw noSuchSession();
    // Placement is read uncached, as every working-state decision reads it. A direction the owner allowed for
    // messages between two projects never allows an offer across them.
    if (h.projectOf(toNow.workspace) !== task.project || !h.access(to.principal, to.integration)) throw noSuchSession();
    // The last word, as messaging has it: either session may have become subordinate while eligibility was read.
    const placed = h.contact.hierarchy(caller.principal, to.principal);
    if (placed === "subordinate") throw noSuchSession();
    if (placed === "unknown") throw notNow();
    const held = verdict === "hold";
    const limits = settings.limits;
    const room = held ? limits.heldOffersPerLeader : limits.pendingOffersPerLeader;
    const taken = this.count("SELECT count(*) AS n FROM work_offers WHERE designation = ? AND state = ?", grant.id, held ? "held" : "pending");
    if (taken >= room)
      throw new ClaimError(
        "offer-cap",
        held
          ? `This designation already has ${taken} offers waiting for the owner's approval, the most it may.`
          : `This designation already has ${taken} pending offers, the most it may.`,
      );
    const id = randomUUID();
    h.db
      .prepare(
        `INSERT INTO work_offers(id, task, project, revision, session, integration, maker, maker_session, maker_integration, maker_principal, designation,
           state, created_at, held_until, pending_at, expires_at)
         VALUES (?, ?, ?, ?, ?, ?, 'designated', ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        task.id,
        task.project as string,
        task.revision,
        to.key,
        to.integration,
        sessionKey(caller.principal),
        caller.integration,
        JSON.stringify(caller.principal),
        grant.id,
        held ? "held" : "pending",
        at,
        held ? at + limits.requestExpiresAfterMs : null,
        held ? null : at,
        held ? null : at + limits.offerExpiresAfterMs,
      );
    h.event(
      actor,
      {
        action: "offer",
        outcome: held ? "held" : "pending",
        request: caller.request,
        task: task.id,
        revision: task.revision,
        offer: id,
        designation: grant.id,
      },
      at,
    );
    return held
      ? { ok: true, offer: id, state: "held", awaiting: "the owner's approval of this first contact", heldUntil: iso(at + limits.requestExpiresAfterMs) }
      : { ok: true, offer: id, state: "pending", expiresAt: iso(at + limits.offerExpiresAfterMs) };
  }

  /** A leader withdraws its own open offer, made under the designation the call names. */
  withdraw(
    caller: AgentCaller,
    project: string | null,
    args: { designation?: unknown; task?: unknown; revision?: unknown; to?: unknown; withdraw?: unknown },
    at: number,
  ): AgentOutcome {
    const grant = this.host.checkDesignation(caller, project, args.designation, OFFER_ACTION);
    if (args.task !== undefined || args.revision !== undefined || args.to !== undefined)
      throw new ClaimError("invalid", "To withdraw an offer, name your designation and the offer alone.");
    const o = this.get(args.withdraw);
    if (!o || o.designation !== grant.id || (o.state !== "held" && o.state !== "pending")) throw noOwnOffer();
    this.host.checkScope(o.task, grant.id, caller.integration);
    this.end(o, "withdrawn", "maker-withdrew", this.host.actorOf(caller), at, { request: caller.request });
    return { ok: true, offer: o.id, state: "withdrawn" };
  }

  // ---- inside a transaction: the owner ----

  /**
   * The owner offers a Ready task to a session. Only the listing, revocation and placement checks: the owner needs
   * no one's leave to reach a session. `now` is the session as its integration listed it just before.
   */
  make(taskId: unknown, revision: unknown, session: unknown, at: number, now: SessionNow | undefined): { state: OfferState; offer: string } {
    const h = this.host;
    const task = typeof taskId === "string" ? h.task(taskId) : null;
    if (!task) throw new ClaimError("unknown", "There's no such task.");
    const to = named(session);
    if (!to) throw new ClaimError("invalid", 'Name the session as "<agent>:<session id>".');
    const settings = task.project ? h.settings(task.project) : null;
    if (!settings || settings.mode === "off")
      throw new ClaimError("project-off", "Agents are Off in this task's project. Set it to Ask or Allow before you offer the task.");
    if (revision !== task.revision) throw new ClaimError("stale-revision", "The task changed since the board showed it. Look again before you offer it.");
    try {
      h.ready(task);
    } catch (error) {
      if (!(error instanceof ClaimError)) throw error;
      throw new ClaimError(error.code, "Only a Ready task can be offered.");
    }
    if (this.pending(task.id)) throw new ClaimError("reserved", "This task already has a pending offer. Withdraw it before you make another.");
    if (h.reservedByPlan?.(task.id))
      throw new ClaimError(
        "reserved",
        "This task is reserved for the session its plan names, and is offered to it for the plan. Name another session for it, or release it, on the Team page.",
      );
    if (unknownNow(now)) throw new ClaimError("session-unknown", "Agent Connector couldn't check that session now. Nothing changed. Try again.");
    if (now === null) throw new ClaimError("session-ineligible", "That session isn't listed by its agent now, so it can't be offered a task.");
    if (!h.access(to.principal, to.integration))
      throw new ClaimError("access-revoked", "That session's access to Agent Connector is revoked. Restore it before you offer it a task.");
    if (h.projectOf(now.workspace) !== task.project) throw new ClaimError("placement", "That session isn't in this task's project now.");
    const id = randomUUID();
    h.db
      .prepare(
        `INSERT INTO work_offers(id, task, project, revision, session, integration, maker, state, created_at, pending_at, expires_at)
         VALUES (?, ?, ?, ?, ?, ?, 'owner', 'pending', ?, ?, ?)`,
      )
      .run(id, task.id, task.project as string, task.revision, to.key, to.integration, at, at, at + settings.limits.offerExpiresAfterMs);
    h.event(OWNER, { action: "offer", outcome: "pending", task: task.id, revision: task.revision, offer: id }, at);
    return { state: "pending", offer: id };
  }

  /** The sessions whose listing the owner's decision on a held offer needs, read before its transaction. */
  async readForRelease(offer: OfferRow): Promise<{ leader: SessionNow; to: SessionNow }> {
    const leader = named(offer.maker_session);
    const to = named(offer.session);
    return {
      leader: leader ? await this.eligibility(leader.principal, offer.maker_integration as string) : null,
      to: to ? await this.eligibility(to.principal, offer.integration) : null,
    };
  }

  /**
   * The owner approves or declines a held offer. Approval makes every check again, as they stand now, with nothing
   * carried over from when the offer was made: if all hold the offer becomes pending and its expiry runs from now;
   * if one fails it ends with that reason. When a session can't be checked now nothing changes, and the owner tries
   * again. Letting an offer through never approves the pair for messages.
   */
  decideHeld(id: string, approve: boolean, at: number, seen: { leader: SessionNow; to: SessionNow } | undefined): { state: OfferState; reason?: string } {
    const h = this.host;
    const o = this.get(id) as OfferRow;
    if (o.state !== "held") {
      h.event(
        OWNER,
        {
          action: approve ? "offer-approve" : "offer-decline",
          outcome: "not-applied",
          reason: `offer-${o.state}`,
          task: o.task,
          offer: o.id,
          designation: o.designation,
        },
        at,
      );
      return { state: o.state, reason: `offer-${o.state}` };
    }
    if (!approve) {
      this.end(o, "declined", "owner-declined", OWNER, at);
      return { state: "declined" };
    }
    const leader = named(o.maker_session);
    const to = named(o.session);
    const tryAgain = () => new ClaimError("session-unknown", "Agent Connector couldn't check both sessions now. Nothing changed. Try again.");
    if (!seen || unknownNow(seen.leader) || unknownNow(seen.to)) throw tryAgain();
    const placed = leader && to && h.contact ? h.contact.hierarchy(leader.principal, to.principal) : "subordinate";
    if (placed === "unknown") throw tryAgain();
    const reason = this.releaseRefusal(o, leader, to, seen.leader, seen.to, placed);
    if (reason) {
      this.end(o, "ended", reason, OWNER, at);
      return { state: "ended", reason };
    }
    const expires = at + h.settings(o.project).limits.offerExpiresAfterMs;
    h.db.prepare("UPDATE work_offers SET state = 'pending', pending_at = ?, expires_at = ? WHERE id = ? AND state = 'held'").run(at, expires, o.id);
    h.event(OWNER, { action: "offer-approve", outcome: "pending", task: o.task, revision: o.revision, offer: o.id, designation: o.designation }, at);
    return { state: "pending" };
  }

  /** Why a held offer can't become pending now, or null when every check holds. */
  private releaseRefusal(
    o: OfferRow,
    leader: ReturnType<typeof named>,
    to: ReturnType<typeof named>,
    leaderNow: { workspace: string | null } | null,
    toNow: { workspace: string | null } | null,
    placed: "ok" | "subordinate",
  ): string | null {
    const h = this.host;
    const settings = h.settings(o.project);
    if (settings.mode === "off") return "project-off";
    if (settings.offers !== "designated") return "owner-only";
    const designation = h.db.prepare("SELECT state, actions, scope FROM work_designations WHERE id = ?").get(o.designation) as
      | { state: string; actions: string; scope: string }
      | undefined;
    if (designation?.state !== "live") return "designation-ended";

    const task = h.task(o.task);
    if (!task || task.project !== o.project || task.revision !== o.revision) return "task-edited";
    try {
      h.checkScope(o.task, o.designation!, o.maker_integration!);
      h.ready(task);
    } catch (error) {
      if (!(error instanceof ClaimError)) throw error;
      return error.code;
    }
    if (this.pending(o.task) || h.reservedByPlan?.(o.task)) return "reserved";
    if (
      this.count("SELECT count(*) AS n FROM work_offers WHERE designation = ? AND state = 'pending'", o.designation as string) >=
      settings.limits.pendingOffersPerLeader
    )
      return "offer-cap";
    if (
      !leader ||
      !leaderNow ||
      !h.access(leader.principal, o.maker_integration as string) ||
      h.projectOf(leaderNow.workspace) !== o.project ||
      !h.usableFrom(o.designation as string, leaderNow.workspace) ||
      (designation.scope && h.scopeProject?.(leaderNow.workspace) !== o.project)
    )
      return "maker-ineligible";
    if (!to || !toNow || !h.access(to.principal, o.integration) || h.projectOf(toNow.workspace) !== o.project) return "ineligible";
    if (placed !== "ok" || !h.contact) return "no-contact";
    // The identity the offer was made with stands: the leader makes no new call. Its folder is the one read now.
    const from: AgentSessionPrincipal = { ...(JSON.parse(o.maker_principal as string) as AgentSessionPrincipal), workspace: leaderNow.workspace };
    const verdict = h.contact.check({
      from,
      to: to.principal,
      requiredTrust: actionTrust(OFFER_ACTION) ?? "verified",
      recipient: listed(to.principal, toNow),
      sender: listed(leader.principal, leaderNow),
      // The owner is deciding this one contact now; the pair's approval for messages is neither needed nor given.
      pairApproval: false,
    });
    return verdict === "allow" ? null : "no-contact";
  }

  /** The owner withdraws any open offer. One that has ended records only the attempt. */
  withdrawByOwner(id: unknown, at: number): { state: OfferState; reason?: string } {
    const o = this.get(id);
    if (!o) throw new ClaimError("unknown", "There's no such offer.");
    if (o.state !== "held" && o.state !== "pending") {
      this.host.event(
        OWNER,
        { action: "offer-withdraw", outcome: "not-applied", reason: `offer-${o.state}`, task: o.task, offer: o.id, designation: o.designation },
        at,
      );
      return { state: o.state, reason: `offer-${o.state}` };
    }
    this.end(o, "withdrawn", "owner-withdrew", OWNER, at);
    return { state: "withdrawn" };
  }

  // ---- views ----

  /** An offer as the owner's board shows it. */
  view(o: OfferRow): OfferView {
    return {
      id: o.id,
      task: o.task,
      revision: o.revision,
      to: o.session,
      from: o.maker === "designated" ? { session: o.maker_session as string, designation: o.designation as string } : o.maker,
      state: o.state,
      reason: o.reason,
      createdAt: o.created_at,
      heldUntil: o.held_until,
      pendingAt: o.pending_at,
      expiresAt: o.expires_at,
      endedAt: o.ended_at,
      claim: o.claim,
    };
  }

  /** Open offers in the same order as open(), and the newest few ended offers of each task. */
  forBoard() {
    const open = this.rows("SELECT * FROM work_offers WHERE state IN ('held', 'pending') ORDER BY task, state, created_at, id");
    const ended = this.rows(
      `WITH ranked AS (
         SELECT id, task, row_number() OVER (PARTITION BY task ORDER BY ended_at DESC, created_at DESC, id) AS n
         FROM work_offers WHERE state NOT IN ('held', 'pending')
       ) SELECT o.* FROM ranked r JOIN work_offers o ON o.id = r.id WHERE r.n <= ? ORDER BY r.task, r.n`,
      ENDED_SHOWN,
    );
    return { open: Map.groupBy(open, (o) => o.task), ended: Map.groupBy(ended, (o) => o.task) };
  }

  /** When an open offer ends unanswered, for the session that asks. */
  timesOf(o: OfferRow): { expiresAt: string } | { heldUntil: string } {
    return o.state === "held" ? { heldUntil: iso(o.held_until as number) } : { expiresAt: iso(o.expires_at as number) };
  }

  private row(sql: string, ...args: Array<string | number | null>): OfferRow | undefined {
    return this.host.db.prepare(sql).get(...args) as OfferRow | undefined;
  }

  private rows(sql: string, ...args: Array<string | number | null>): OfferRow[] {
    return this.host.db.prepare(sql).all(...args) as unknown as OfferRow[];
  }

  private count(sql: string, ...args: Array<string | number>): number {
    return Number((this.host.db.prepare(sql).get(...args) as { n: number }).n);
  }
}
