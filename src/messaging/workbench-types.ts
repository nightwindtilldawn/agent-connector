export interface ContactScope {
  root: string;
  kind: "folder" | "git";
  registeredAt: number | null;
}
export interface ProjectConsent extends ContactScope {
  revision: string;
  createdAt: number;
}
export interface ContactPreview extends ContactScope {
  confirmation: string;
}
export interface HeldContact {
  contactInterval?: string;
  pairApproved?: boolean;
  decisionKey?: string;
}
export interface MessagingPolicy {
  schema: "messaging-policy/1";
  /** Agent messaging on or off (the `enabled` guard). */
  enabled: boolean;
  /** Hold an unordered session pair's first message for the user (the `pair-approval` guard). */
  firstContactApproval: boolean;
  /** Agent sends per exchange (the exchange-budget limiter). */
  exchangeBudget: number;
  /** Sends per session per minute (the session-rate limiter). */
  sendsPerMinute: number;
  /** How long a held message waits for the user before it expires. */
  heldExpiryMs: number;
  /** Message text is cleared after this long. */
  contentRetentionDays: number;
  /** Message rows and audit entries are removed after this long (at least the content retention). */
  metadataRetentionDays: number;
  /** The longest message, in characters (never above the recipient's own limit either). */
  maxChars: number;
}

export type MessageState =
  | "held"
  | "accepted"
  /** A reply waiting for native delivery after a turn, or for pickup when the parent requested pull delivery. */
  | "retrievable"
  /** Handed to the requester's relay by get_replies: not proof the model read it. */
  | "retrieved"
  | "queued"
  | "observed"
  | "failed"
  | "uncertain"
  | "denied"
  | "expired";
export interface WorkbenchMessage extends HeldContact {
  resendOriginKnown: boolean;
  id: string;
  /** `component` names which of the engine's own senders it was (ENGINE_SENDERS). */
  from: { agent: string; sessionId: string } | { kind: string; component?: string };
  to: { agent: string; sessionId: string };
  text: string | null;
  state: MessageState;
  receipt: string | null;
  reason: string | null;
  exchangeId: string;
  createdAt: number;
  expiresAt: number | null;
  requireReply: boolean;
  exchange: { participants: Array<{ agent: string; sessionId: string }>; state: "open" | "capped" | "stopped"; budget: number; used: number } | null;
  replyTo: string | null;
  resendOf: string | null;
  updatedAt: number;
}
