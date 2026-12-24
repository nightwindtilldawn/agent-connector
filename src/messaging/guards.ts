// Guards (docs/stage-7-design.md §7.5): authorization and invariants, each
// answering allow, deny(reason) or hold(reason). They run inside the dispatch
// transaction against current state, on every send and again when a held
// message is released, so an approval never carries a revoked access, a
// removed direction, a disabled switch, a stopped exchange or a vanished
// recipient into a dispatch. Any deny wins over any hold. Guards are added,
// never edited in place; none knows any agent by name.
//
// What can't be read synchronously (a recipient's eligibility from its
// SessionSource) is gathered just before the transaction and handed in as
// facts; everything kept in the ledger is read here, inside it.
import type { AgentAccess } from "./access.ts";
import type { Exchanges } from "./exchanges.ts";
import type { Delivery, Eligibility, Refusal, SessionInfo } from "./integration.ts";
import type { Journal, JournalMessage } from "./journal.ts";
import type { MessagingPolicy } from "./policy.ts";
import { type AgentSessionPrincipal, meetsTrust, type Principal, sessionKey, type TrustLevel } from "./principal.ts";
import type { Placement, Projects } from "./projects.ts";

/**
 * A deny's `reason` is what the sender is told (and the journal keeps); `detail`, when given, is the precise cause,
 * kept only in the user's audit log. Guards about the recipient use it so a sender can't tell a session that doesn't
 * exist from one that's hidden, revoked, closed or in a project it can't reach (project isolation).
 */
export type Verdict = { kind: "allow" } | { kind: "deny"; reason: string; detail?: string } | { kind: "hold"; reason: string };

/** What a guard decides on: the request, the policy and the facts gathered for it. */
export interface DispatchFacts {
  /** Only Messenger supplies this internal purpose. A delayed message may rely
   * on its original revision, never on a newly created selection. */
  contact?: { purpose: "message"; workspace?: string | null; prior?: string | null; grant?: string; basis?: string };
  from: Principal;
  to: { agent: string; sessionId: string };
  text: unknown;
  /** The message's own id, where it was accepted before and is about to be handed over: its delivery may have taken the session for it. */
  messageId?: string;
  replyTo: string | null;
  requireReply: boolean;
  /** The trust the calling tool requires. */
  requiredTrust: TrustLevel;
  policy: MessagingPolicy;
  now: number;
  /** The recipient's agent's delivery, if it has one. */
  delivery: Delivery | undefined;
  /** The recipient's eligibility, checked just now (never Unavailable here: that ends the request before). */
  recipient: Exclude<Eligibility, { unavailable: true }> | null;
  /** The sender's eligibility, re-checked when a held message is released (a fresh send was checked by its call). */
  sender?: Exclude<Eligibility, { unavailable: true }>;
  /** The sender's agent's delivery: the way back for a requested reply. */
  senderDelivery: Delivery | undefined;
  /** How the message's direct replies should come back (docs/pull-replies-design.md); absent or null: native. */
  replyDelivery?: unknown;
  /** Whether the sender's agent may take pull replies: it declares get_replies and its delivery reports turns. */
  senderCanPull?: boolean;
  /**
   * Where the recipient's folder is, read once per decision: the first guard that asks reads it and keeps it here,
   * every later guard decides by that same reading, and Messenger gives the limiters the same one. Null when there
   * is no eligible recipient, no folder, or the folder didn't resolve. Absent until a guard has asked.
   */
  toPlacement?: Placement | null;
}

export interface GuardDeps {
  projects: Projects;
  access: AgentAccess;
  exchanges: Exchanges;
  journal: Journal;
}

export interface Guard {
  id: string;
  /** enforced: always on; configurable: the user's policy may turn it off. */
  kind: "enforced" | "configurable";
  check(f: DispatchFacts, deps: GuardDeps): Verdict;
}

const allow: Verdict = { kind: "allow" };
const deny = (reason: string, detail?: string): Verdict => ({ kind: "deny", reason, ...(detail ? { detail } : {}) });
/** For anything about a session the sender may not be able to reach. */
const unreachable = (detail: string) => deny("That session isn't one this session can reach.", detail);
const hold = (reason: string): Verdict => ({ kind: "hold", reason });
const agentSender = (p: Principal): p is AgentSessionPrincipal => p.kind === "agent-session";
const same = (a: { agent: string; sessionId: string }, b: { agent: string; sessionId: string }) => sessionKey(a) === sessionKey(b);
const eligibleSession = (e: DispatchFacts["recipient"]): SessionInfo | null => (e?.ok ? e.session : null);

/** Where the recipient is, for this decision: the reading its facts carry, or one made now and kept for the rest of it. */
const recipientPlacement = (f: DispatchFacts, deps: GuardDeps): Placement | null => {
  if (f.toPlacement === undefined) f.toPlacement = deps.projects.place(eligibleSession(f.recipient)?.workspace);
  return f.toPlacement;
};

/** The parent a reply names, if it exists. */
const parentOf = (f: DispatchFacts, deps: GuardDeps): JournalMessage | undefined => (f.replyTo ? deps.journal.get(f.replyTo) : undefined);

/** Only "the user" (the workbench) and agent sessions send; an agent session needs the tool's trust. */
export const identifiedSender: Guard = {
  id: "identified-sender",
  kind: "enforced",
  check(f, deps) {
    if (f.from.kind === "user") return allow;
    if (!agentSender(f.from)) return deny("The sender isn't identified.");
    if (!meetsTrust(f.from.trust, f.requiredTrust)) return deny("The sender's identity isn't established well enough to send messages.");
    const access = deps.access.check(f.from, f.from.agent);
    if (!access.ok) return deny(access.reason);
    if (f.sender && !f.sender.ok) return deny(`The sending session can't send now: ${(f.sender as Refusal).reason}`);
    return allow;
  },
};

export const enabled: Guard = {
  id: "enabled",
  kind: "configurable",
  check: (f) => (agentSender(f.from) && !f.policy.enabled ? deny("Agent messaging is turned off in Settings.") : allow),
};

export const notSelf: Guard = {
  id: "not-self",
  kind: "enforced",
  check: (f) => (agentSender(f.from) && same(f.from, f.to) ? deny("A session can't message itself.") : allow),
};

/** The recipient is a session messaging may see: listed by its agent's SessionSource and not revoked. */
export const recipientVisible: Guard = {
  id: "recipient-visible",
  kind: "enforced",
  check(f, deps) {
    if (!f.recipient) return unreachable(`${f.to.agent} sessions can't receive messages.`);
    if (!f.recipient.ok) return unreachable(f.recipient.reason);
    const principal = {
      kind: "agent-session" as const,
      agent: f.to.agent,
      sessionId: f.to.sessionId,
      workspace: null,
      evidence: [],
      trust: "routing" as const,
    };
    const access = deps.access.check(principal, f.to.agent);
    return access.ok ? allow : unreachable("The recipient's access to Agent Connector is revoked.");
  },
};

/** The recipient's agent can deliver, the session is available, and it needn't be woken (agents never wake one). */
export const recipientAvailable: Guard = {
  id: "recipient-available",
  kind: "enforced",
  check(f) {
    if (!f.delivery) return deny(`${f.to.agent} sessions can't receive messages.`);
    const available = f.delivery.availability(f.to.sessionId, { from: f.from, text: f.text, ...(f.messageId && { message: f.messageId }) });
    if (!available.ok) return f.replyTo && f.delivery.deferReply?.(f.to.sessionId) ? allow : deny(available.reason);
    if (available.needsWake) return deny("The session isn't open, and agent messages don't wake sessions.");
    return allow;
  },
};

/**
 * Same project, or a direction the user allowed (§7.3). A reply may also travel back along the direction its
 * exchange started on, when that direction allows replies. Projects are placed again now, from the workspaces.
 */
export const projectAuthorization: Guard = {
  id: "project-authorization",
  kind: "enforced",
  check(f, deps) {
    if (!agentSender(f.from)) return allow;
    const from = deps.projects.place(f.from.workspace)?.project ?? null;
    const to = recipientPlacement(f, deps)?.project ?? null;
    if (!from) return deny("The sending session isn't in a project, so it has no one to message.");
    if (!to) return unreachable("The recipient isn't in a project.");
    if (deps.projects.reaches(from, to)) return allow;
    if (f.replyTo && deps.projects.repliesReach(from, to)) return allow;
    // A reply answers a message this session received, so naming the rule reveals nothing new.
    return f.replyTo ? deny("Replies between these projects aren't allowed.") : unreachable("This project isn't allowed to message the recipient's project.");
  },
};

/**
 * A reply is genuine: its parent exists, was sent to the caller's own session by the session it answers, and
 * reached it (observed, by runtime evidence). The exchange is still open and the caller takes part in it.
 */
export const exchangeOpen: Guard = {
  id: "exchange-open",
  kind: "enforced",
  check(f, deps) {
    if (!f.replyTo) return allow;
    const parent = parentOf(f, deps);
    if (!parent) return deny("There's no message with that id that this session can answer.", "The message being answered doesn't exist.");
    const caller = agentSender(f.from) ? f.from : null;
    if (!caller || !same(parent.to, caller))
      return deny("There's no message with that id that this session can answer.", "Only the session a message was sent to can reply to it.");
    if (parent.from.kind !== "agent-session" || !same(parent.from, f.to)) return deny("A reply goes to the session that sent the message.");
    // Reached the caller: by its runtime's evidence, or handed over by get_replies (docs/pull-replies-design.md).
    if (parent.state !== "observed" && parent.state !== "retrieved")
      return deny("The message being answered hasn't been confirmed as delivered, so it can't be answered yet.");
    const exchange = deps.exchanges.get(parent.exchangeId);
    if (!exchange) return deny("The exchange no longer exists.");
    if (exchange.state === "stopped") return deny("The user stopped this exchange.");
    if (!deps.exchanges.isParticipant(exchange.id, caller)) return deny("This session isn't part of that exchange.");
    return allow;
  },
};

/** Text, not empty, no NUL, within the configured length and the recipient's own limit. */
export function contentProblem(text: unknown, maxChars: number): string | null {
  if (typeof text !== "string") return "The message must be text.";
  if (!text.trim()) return "Nothing to send.";
  if (text.includes("\0")) return "The message contains a NUL character.";
  if (text.length > maxChars) return `The message is ${text.length} characters, over the limit of ${maxChars}.`;
  return null;
}

export const content: Guard = {
  id: "content",
  kind: "enforced",
  check(f) {
    const limit = Math.min(f.policy.maxChars, f.delivery?.maxChars ?? Number.POSITIVE_INFINITY);
    const problem = contentProblem(f.text, limit);
    return problem ? deny(problem) : allow;
  },
};

/**
 * With `require_reply`, the answer must be able to come back: the sender's agent delivers, its session can take a
 * message now without waking, and the recipient's project may answer the sender's. Checked before any limiter, so
 * a refusal reserves nothing (design revision 6, adopted in milestone 3; docs/grok-cli-integration.md §5.5).
 */
export const returnChannel: Guard = {
  id: "return-channel",
  kind: "enforced",
  check(f, deps) {
    if (!f.requireReply || !agentSender(f.from)) return allow;
    const why = "A reply was requested, but it couldn't be delivered back";
    if (!f.senderDelivery) return deny(`${why}: ${f.from.agent} sessions can't receive messages.`);
    const back = f.senderDelivery.availability(f.from.sessionId);
    if (back.ok ? back.needsWake : !f.senderDelivery.deferReply?.(f.from.sessionId)) return deny(`${why}: the sending session can't receive messages now.`);
    const from = deps.projects.place(f.from.workspace)?.project ?? null;
    const to = recipientPlacement(f, deps)?.project ?? null;
    if (!deps.projects.repliesReach(to, from)) return deny(`${why}: replies between these projects aren't allowed.`);
    return allow;
  },
};

/** An unordered pair's first message waits for the user, unless the user approved the pair before. */
export const pairApproval: Guard = {
  id: "pair-approval",
  kind: "configurable",
  check(f, deps) {
    if (!agentSender(f.from) || !f.policy.firstContactApproval) return allow;
    const a = sessionKey(f.from),
      b = sessionKey(f.to);
    const manual = () => hold("This pair needs approval. The user is asked first.");
    if (deps.projects.manualRevision(a, b)) return manual();
    if (deps.projects.pairApproved(a, b)) {
      if (f.contact) f.contact.basis = "explicit pair";
      return allow;
    }
    const c = f.contact;
    if (c?.purpose === "message" && f.policy.enabled !== true) return deny("Agent messaging is turned off in Settings.");
    if (c?.purpose !== "message" || !c.workspace || !f.recipient?.ok || c.prior === null) return manual();
    if (deps.journal.heldBetween(f.from, f.to) || deps.journal.heldBetween(f.to, f.from)) return manual();
    if (f.recipient.session.agent !== f.to.agent || f.recipient.session.sessionId !== f.to.sessionId) return manual();
    const grant = deps.projects.consents.match(c.workspace, f.recipient.session.workspace);
    if (!grant || (c.prior !== undefined && grant !== c.prior)) return manual();
    c.grant = grant;
    c.basis = "project " + grant;
    return allow;
  },
};

/**
 * Pull replies (docs/pull-replies-design.md) are asked for only by an agent that can take them: it declares the
 * get_replies tool and its delivery reports whether a session is mid-turn. Read from declarations, never by name.
 */
export const replyDelivery: Guard = {
  id: "reply-delivery",
  kind: "enforced",
  check(f) {
    const mode = f.replyDelivery ?? null;
    if (mode === null || mode === "native") return allow;
    if (mode !== "pull") return deny('reply_delivery must be "native" or "pull".');
    if (!agentSender(f.from) || !f.senderCanPull) return deny("This session can't take pull replies: its agent doesn't offer get_replies.");
    return allow;
  },
};

// A pull handover only reads the journal. Its parent, endpoints, project, access
// and exchange are checked by the same guards as any other reply.
export const nativeBilling: Guard = {
  id: "native-billing",
  kind: "enforced",
  check(f, deps) {
    if (f.delivery?.nativeBlocked && parentOf(f, deps)?.replyDelivery !== "pull") return deny(f.delivery.nativeBlocked);
    if (agentSender(f.from) && f.requireReply && f.replyDelivery !== "pull" && f.senderDelivery?.nativeBlocked)
      return deny("Native replies are blocked by billing. Request pull delivery to collect an answer without starting a turn.");
    return allow;
  },
};

/** Stage 7's guards, in the order their reasons are reported. */
export const STAGE7_GUARDS: readonly Guard[] = [
  identifiedSender,
  enabled,
  notSelf,
  recipientVisible,
  projectAuthorization, // before availability: nothing about an unreachable session is revealed
  recipientAvailable,
  exchangeOpen,
  content,
  returnChannel,
  replyDelivery,
  nativeBilling,
  pairApproval,
];

/** Runs every guard: the first deny wins over everything, then the first hold, else allow. */
export function runGuards(guards: readonly Guard[], f: DispatchFacts, deps: GuardDeps): Verdict & { guard?: string; failed?: true } {
  let held: (Verdict & { guard: string }) | null = null;
  for (const g of guards) {
    let v: Verdict;
    try {
      v = g.check(f, deps);
    } catch (error) {
      // A broken guard never lets a message through; `failed` tells a caller that may try again later (a pull reply).
      return { ...deny(`A check failed: ${(error as Error).message}`), guard: g.id, failed: true };
    }
    if (v.kind === "deny") return { ...v, guard: g.id };
    if (v.kind === "hold" && !held) held = { ...v, guard: g.id };
  }
  return held ?? allow;
}
