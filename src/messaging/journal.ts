// The message journal (docs/stage-7-design.md §7.6, §7.9): every message is
// written here before it's dispatched, and its state follows the evidence; a
// denied or held request is written too. The table is made by migration 2 and
// extended by migration 4 (src/migrations.ts).
import { randomBytes } from "node:crypto";
import type { Db } from "../db.ts";
import type { Principal } from "./principal.ts";

import type { MessageState } from "./workbench-types.ts";
export type { MessageState } from "./workbench-types.ts";
/** States the follower still watches. */
export const IN_FLIGHT: MessageState[] = ["accepted", "queued"];

export interface JournalMessage {
  id: string;
  contactGrant?: string;
  contactInterval?: string;
  contactContext?: string;
  schema: "agent-message/1";
  exchangeId: string;
  idempotencyKey: string;
  grantSession: string;
  originIntegration?: string | null;
  from: Principal;
  to: { agent: string; sessionId: string };
  text: string | null;
  replyTo: string | null;
  resendOf: string | null;
  requireReply: boolean;
  /** How direct replies to this message come back: "pull" (docs/pull-replies-design.md), or null for native. */
  replyDelivery: "pull" | null;
  state: MessageState;
  reason: string | null;
  receipt: string | null;
  /** A held message's deadline for the user's decision. */
  expiresAt: number | null;
  /** When it passed its guards and limiters (null: it never did). */
  acceptedAt: number | null;
  createdAt: number;
  updatedAt: number;
}

/** "m-" and 12 hex digits. */
export const newMessageId = () => `m-${randomBytes(6).toString("hex")}`;

function fromRow(r: any): JournalMessage {
  return {
    id: r.id,
    ...(r.contact_grant ? { contactGrant: r.contact_grant } : {}),
    ...(r.contact_interval ? { contactInterval: r.contact_interval } : {}),
    ...(r.contact_context ? { contactContext: r.contact_context } : {}),
    schema: r.schema,
    exchangeId: r.exchange_id,
    idempotencyKey: r.idempotency_key,
    grantSession: r.grant_session,
    originIntegration: r.origin_integration ?? null,
    from: JSON.parse(r.from_principal),
    to: { agent: r.to_agent, sessionId: r.to_session },
    text: r.text ?? null,
    replyTo: r.reply_to ?? null,
    resendOf: r.resend_of ?? null,
    requireReply: Boolean(r.require_reply),
    replyDelivery: r.reply_delivery === "pull" ? "pull" : null,
    state: r.state,
    reason: r.reason ?? null,
    receipt: r.receipt ?? null,
    expiresAt: r.expires_at == null ? null : Number(r.expires_at),
    acceptedAt: r.accepted_at == null ? null : Number(r.accepted_at),
    createdAt: Number(r.created_at),
    updatedAt: Number(r.updated_at),
  };
}

export class Journal {
  private readonly db: Db;

  constructor(db: Db) {
    this.db = db;
  }

  get(id: string): JournalMessage | undefined {
    const r = this.db.prepare("SELECT * FROM agent_messages WHERE id = ?").get(id);
    return r ? fromRow(r) : undefined;
  }

  /** The message an earlier request with this key made, if any (idempotency). */
  byIdempotencyKey(grantSession: string, key: string): JournalMessage | undefined {
    const r = this.db.prepare("SELECT * FROM agent_messages WHERE grant_session = ? AND idempotency_key = ?").get(grantSession, key);
    return r ? fromRow(r) : undefined;
  }

  /** Writes a new message in the given state. Throws on a duplicate id or idempotency key: nothing is overwritten. */
  insert(
    m: Omit<JournalMessage, "schema" | "updatedAt" | "receipt" | "reason" | "expiresAt" | "acceptedAt" | "replyDelivery"> & {
      reason?: string | null;
      expiresAt?: number | null;
      replyDelivery?: "pull" | null;
    },
  ): JournalMessage {
    const from = m.from;
    this.db
      .prepare(
        `INSERT INTO agent_messages (id, schema, exchange_id, idempotency_key, grant_session, from_principal, from_agent, from_session,
           to_agent, to_session, text, reply_to, resend_of, require_reply, state, reason, expires_at, accepted_at, created_at, updated_at, origin_integration,
           reply_delivery,contact_grant,contact_interval,contact_context)
         VALUES (?, 'agent-message/1', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        m.id,
        m.exchangeId,
        m.idempotencyKey,
        m.grantSession,
        JSON.stringify(from),
        from.kind === "agent-session" ? from.agent : null,
        from.kind === "agent-session" ? from.sessionId : null,
        m.to.agent,
        m.to.sessionId,
        m.text,
        m.replyTo,
        m.resendOf,
        m.requireReply ? 1 : 0,
        m.state,
        m.reason ?? null,
        m.expiresAt ?? null,
        m.state === "accepted" || m.state === "retrievable" ? m.createdAt : null,
        m.createdAt,
        m.createdAt,
        m.originIntegration ?? null,
        m.replyDelivery === "pull" ? "pull" : null,
        m.contactGrant ?? null,
        m.contactInterval ?? null,
        m.contactContext ?? null,
      );
    return this.get(m.id)!;
  }

  /**
   * Moves a message on; `from` (when given) must be its current state, so a settled message isn't reopened. Moving
   * to `accepted` records when; `reason: null` keeps the old reason, `clearReason` drops it.
   */
  setState(
    id: string,
    state: MessageState,
    extra: { reason?: string | null; clearReason?: boolean; clearText?: boolean; receipt?: string | null; from?: MessageState[] } = {},
    now = Date.now(),
  ): boolean {
    const allowed = extra.from ?? null;
    const reason = extra.clearReason ? "reason = NULL" : "reason = COALESCE(?, reason)";
    const text = extra.clearText ? ", text = NULL" : "";
    const sql = `UPDATE agent_messages SET state = ?, ${reason}${text}, receipt = COALESCE(?, receipt), updated_at = ?,
                   accepted_at = CASE WHEN ? = 'accepted' AND ? THEN accepted_at WHEN ? = 'accepted' THEN ? WHEN ? = 'retrievable' THEN COALESCE(accepted_at, ?) ELSE accepted_at END
                 WHERE id = ?${allowed ? ` AND state IN (${allowed.map(() => "?").join(",")})` : ""}`;
    const args = [
      state,
      ...(extra.clearReason ? [] : [extra.reason ?? null]),
      extra.receipt ?? null,
      now,
      state,
      allowed?.includes("retrievable") ? 1 : 0,
      state,
      now,
      state,
      now,
      id,
      ...(allowed ?? []),
    ];
    const r = this.db.prepare(sql).run(...args);
    return Number(r.changes) === 1;
  }

  /** Uncertain messages younger than `since`: evidence of them may still turn up (only ever upgraded to observed). */
  uncertainSince(since: number): JournalMessage[] {
    return (this.db.prepare("SELECT * FROM agent_messages WHERE state = 'uncertain' AND created_at >= ? ORDER BY created_at").all(since) as any[]).map(fromRow);
  }

  /** Held messages whose time for the user's decision has passed. */
  heldExpired(now: number): JournalMessage[] {
    return (this.db.prepare("SELECT * FROM agent_messages WHERE state = 'held' AND expires_at <= ? ORDER BY created_at").all(now) as any[]).map(fromRow);
  }

  /** Whether a message from `from` to `to` is waiting for the user now. */
  heldBetween(from: { agent: string; sessionId: string }, to: { agent: string; sessionId: string }): boolean {
    return !!this.db
      .prepare("SELECT 1 FROM agent_messages WHERE state = 'held' AND from_agent = ? AND from_session = ? AND to_agent = ? AND to_session = ? LIMIT 1")
      .get(from.agent, from.sessionId, to.agent, to.sessionId);
  }

  // The directed duplicate check still runs separately. A reverse hold joins
  // the same interval, even after the triggering row has been decided.
  contactInterval(from: { agent: string; sessionId: string }, to: { agent: string; sessionId: string }): string | undefined {
    return this.db
      .prepare(
        "SELECT COALESCE(contact_interval,id) AS first FROM agent_messages WHERE state='held' AND from_agent=? AND from_session=? AND to_agent=? AND to_session=? LIMIT 1",
      )
      .get(from.agent, from.sessionId, to.agent, to.sessionId)?.first as string | undefined;
  }

  held(): JournalMessage[] {
    return (this.db.prepare("SELECT * FROM agent_messages WHERE state = 'held' ORDER BY created_at").all() as any[]).map(fromRow);
  }

  /** Pull replies waiting for the requester (docs/pull-replies-design.md). */
  retrievable(): JournalMessage[] {
    return (this.db.prepare("SELECT * FROM agent_messages WHERE state = 'retrievable' ORDER BY created_at").all() as any[]).map(fromRow);
  }

  /** Direct replies to `parent` from the session it went to, addressed to its sender: the only ones get_replies lists. */
  repliesTo(parent: JournalMessage, states: readonly MessageState[], limit = 20): JournalMessage[] {
    if (parent.from.kind !== "agent-session") return [];
    return (
      this.db
        .prepare(
          `SELECT * FROM agent_messages AS m WHERE reply_to = ? AND to_agent = ? AND to_session = ? AND from_agent = ? AND from_session = ?
             AND state IN (${states.map(() => "?").join(",")})
           ORDER BY state = 'retrievable' DESC, updated_at DESC,
             -- Two handovers can share a millisecond. Their first-retrieval audit rows were committed
             -- with each handover; later replays must never promote an older reply.
             CASE WHEN state = 'retrieved' THEN (
               SELECT MAX(a.id) FROM audit_log AS a WHERE a.at = m.updated_at AND a.action = 'retrieve' AND a.subject = m.id
             ) END DESC, m.id LIMIT ?`,
        )
        .all(parent.id, parent.from.agent, parent.from.sessionId, parent.to.agent, parent.to.sessionId, ...states, limit) as any[]
    ).map(fromRow);
  }

  inFlight(): JournalMessage[] {
    return (
      this.db.prepare(`SELECT * FROM agent_messages WHERE state IN (${IN_FLIGHT.map(() => "?").join(",")}) ORDER BY created_at`).all(...IN_FLIGHT) as any[]
    ).map(fromRow);
  }

  /** Keep outstanding approvals reachable even when they fall outside the latest 100 rows. */
  workbenchRows(): JournalMessage[] {
    return this.db
      .prepare(`SELECT * FROM agent_messages WHERE state = 'held'
      OR id IN (SELECT id FROM agent_messages ORDER BY created_at DESC, id DESC LIMIT 100)
      ORDER BY created_at DESC, id DESC`)
      .all()
      .map(fromRow);
  }

  recent(limit = 50): JournalMessage[] {
    return (this.db.prepare("SELECT * FROM agent_messages ORDER BY created_at DESC LIMIT ?").all(limit) as any[]).map(fromRow);
  }
}
