// The message journal (docs/stage-7-design.md §7.6, §7.9): every message is
// written here before it's dispatched, and its state follows the evidence. The
// table is made by migration 2 (src/migrations.ts).
import { randomBytes } from "node:crypto";
import type { Db } from "../db.ts";
import type { Principal } from "./principal.ts";

export type MessageState = "held" | "accepted" | "queued" | "observed" | "failed" | "uncertain" | "denied" | "expired";
/** States the follower still watches. */
export const IN_FLIGHT: MessageState[] = ["accepted", "queued"];

export interface JournalMessage {
  id: string;
  schema: "agent-message/1";
  exchangeId: string;
  idempotencyKey: string;
  grantSession: string;
  from: Principal;
  to: { agent: string; sessionId: string };
  text: string | null;
  replyTo: string | null;
  resendOf: string | null;
  requireReply: boolean;
  state: MessageState;
  reason: string | null;
  receipt: string | null;
  createdAt: number;
  updatedAt: number;
}

/** "m-" and 12 hex digits. */
export const newMessageId = () => `m-${randomBytes(6).toString("hex")}`;

function fromRow(r: any): JournalMessage {
  return {
    id: r.id,
    schema: r.schema,
    exchangeId: r.exchange_id,
    idempotencyKey: r.idempotency_key,
    grantSession: r.grant_session,
    from: JSON.parse(r.from_principal),
    to: { agent: r.to_agent, sessionId: r.to_session },
    text: r.text ?? null,
    replyTo: r.reply_to ?? null,
    resendOf: r.resend_of ?? null,
    requireReply: Boolean(r.require_reply),
    state: r.state,
    reason: r.reason ?? null,
    receipt: r.receipt ?? null,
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
  insert(m: Omit<JournalMessage, "schema" | "updatedAt" | "receipt" | "reason"> & { reason?: string | null }): JournalMessage {
    const from = m.from;
    this.db
      .prepare(
        `INSERT INTO agent_messages (id, schema, exchange_id, idempotency_key, grant_session, from_principal, from_agent, from_session,
           to_agent, to_session, text, reply_to, resend_of, require_reply, state, reason, created_at, updated_at)
         VALUES (?, 'agent-message/1', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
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
        m.createdAt,
        m.createdAt,
      );
    return this.get(m.id)!;
  }

  /** Moves a message on; `from` (when given) must be its current state, so a settled message isn't reopened. */
  setState(id: string, state: MessageState, extra: { reason?: string | null; receipt?: string | null; from?: MessageState[] } = {}, now = Date.now()): boolean {
    const allowed = extra.from ?? null;
    const sql = `UPDATE agent_messages SET state = ?, reason = COALESCE(?, reason), receipt = COALESCE(?, receipt), updated_at = ?
                 WHERE id = ?${allowed ? ` AND state IN (${allowed.map(() => "?").join(",")})` : ""}`;
    const r = this.db.prepare(sql).run(state, extra.reason ?? null, extra.receipt ?? null, now, id, ...(allowed ?? []));
    return Number(r.changes) === 1;
  }

  /** Uncertain messages younger than `since`: evidence of them may still turn up (only ever upgraded to observed). */
  uncertainSince(since: number): JournalMessage[] {
    return (this.db.prepare("SELECT * FROM agent_messages WHERE state = 'uncertain' AND created_at >= ? ORDER BY created_at").all(since) as any[]).map(fromRow);
  }

  inFlight(): JournalMessage[] {
    return (
      this.db.prepare(`SELECT * FROM agent_messages WHERE state IN (${IN_FLIGHT.map(() => "?").join(",")}) ORDER BY created_at`).all(...IN_FLIGHT) as any[]
    ).map(fromRow);
  }

  recent(limit = 50): JournalMessage[] {
    return (this.db.prepare("SELECT * FROM agent_messages ORDER BY created_at DESC LIMIT ?").all(limit) as any[]).map(fromRow);
  }
}
