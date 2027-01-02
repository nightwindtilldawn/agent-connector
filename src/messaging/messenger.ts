// The messaging core (docs/stage-7-design.md §7.4–§7.6, §7.9): composes the
// guards, the limiters and the journal into the dispatch transaction, then
// dispatches through the recipient's Delivery and follows the message with
// runtime evidence until it settles. Never resends on its own.
//
// Every send, and every release of a held message after the user allows it:
//   0. idempotency first: a known key returns its first result, whatever has
//      changed since (availability, a direction, the policy);
//   1. facts that need waiting (the recipient's eligibility; when releasing,
//      the sender's) are gathered; if they can't be had now, the request is
//      refused for now (`unavailable`), nothing is written and the key stays
//      unused, so a retry is evaluated afresh;
//   2. BEGIN IMMEDIATE; the key again; every guard against current state;
//   3. a deny → journaled `denied`; a hold → journaled `held` with an expiry;
//   4. all allow → the limiters reserve inside a savepoint; any refusal rolls
//      every reservation back and journals `denied`;
//   5. otherwise `accepted`, participants and the audit entry; COMMIT;
//   6. outside the transaction: dispatch; `queued`, `failed` or `uncertain`.
//      A pull reply or a native reply waiting for its recipient's turn to end is
//      journaled as `retrievable`. Only pull requests permit tool pickup.
//      Remaining replies use guarded native delivery (docs/pull-replies-design.md).
//
// Routing, authorization (guards.ts) and limits (limiters.ts) stay separate;
// this module only composes them. It knows no agent by name.
import { EventEmitter } from "node:events";
import { logOnce, recovered } from "../log-once.ts";
import type { Db } from "../db.ts";
import { askedOnce } from "../transaction.ts";
import type { AgentAccess } from "./access.ts";
import { AuditLog } from "./audit.ts";
import { type Exchange, Exchanges } from "./exchanges.ts";
import { frame, frameNotice } from "./framing.ts";
import { type DispatchFacts, type Guard, type GuardDeps, identifiedSender, runGuards, STAGE7_GUARDS } from "./guards.ts";
import {
  type DispatchResult,
  type Eligibility,
  type Integrations,
  isUnavailable,
  type Observation,
  type Refusal,
  toolAllowed,
  type Unavailable,
} from "./integration.ts";
import { Journal, type JournalMessage, type MessageState, newMessageId } from "./journal.ts";
import {
  type DeliveryIntent,
  type DeliveryRequest,
  exchangeBudget,
  type LastLookRequest,
  type Limiter,
  type LimitRefusal,
  type LimitRequest,
  type RecipientPlace,
  sessionRate,
} from "./limiters.ts";
import { DEFAULT_POLICY, type MessagingPolicy, POLICY_BOUNDS } from "./policy.ts";
import { type Principal, sessionKey, type TrustLevel } from "./principal.ts";
import type { Projects, Whereabouts } from "./projects.ts";

export { contentProblem } from "./guards.ts";

/** Hard ceiling on a message's length (characters); the policy may set a lower one (§4). */
export const MAX_CHARS_CEILING = 32_000;
/** A pull reply whose requester's turn can't be told goes natively this long after acceptance (never while known mid-turn). */
export const PULL_UNKNOWN_FALLBACK_MS = 10 * 60_000;
/** The reason on a reply that still waits: a limiter refused its native handoff once, so its text's deadline holds from then on. */
const HELD_BACK = "A pause or a team run held this reply back. It still waits.";
const TEXT_EXPIRED = "The reply reached the content retention limit.";
/** get_replies: after this many answers in a row with nothing new, the answer says to stop checking. */
export const PULL_STOP_AFTER = 3;
/** get_replies: at most this many calls per message within PULL_WINDOW_MS; past it, refused for a while. */
export const PULL_MAX_CALLS = 20;
export const PULL_WINDOW_MS = 10 * 60_000;
/** The answer for a message the caller didn't send, whatever the reason: nothing else is revealed. */
export const NOT_YOUR_MESSAGE = "No message with that id was sent by this session.";
/** States get_replies lists; text only for the first two. Denied, failed and expired replies are never listed. */
const LISTED: readonly MessageState[] = ["retrievable", "retrieved", "held", "accepted", "queued", "observed", "uncertain"];
/** Guards that don't bear on the delivery path (docs/pull-replies-design.md §2.7); the others all run again. */
/** What gather() looks up for a pull reply before a transaction decides it. */
type Gathered = { recipient: Eligibility | null; title: string | null; workspace: string | null | undefined };

/** What get_replies says of a reply delivered natively, by what is known of it (no more). */
const STATE_NOTES: Partial<Record<MessageState, string>> = {
  held: "Waiting for the user's approval. Nothing to retrieve yet.",
  accepted: "Going to your runtime natively: it arrives as a message after your turn ends.",
  queued: "Queued in your runtime natively: it arrives as a message after your turn ends.",
  observed: "Delivered natively: it is already in your conversation.",
  uncertain: "Sent to your runtime natively, but its arrival couldn't be confirmed.",
};

const SKIPPED_FOR_PULL = new Set(["recipient-available", "return-channel", "reply-delivery", "native-billing"]);
const SKIPPED_FOR_NATIVE = new Set(["return-channel", "reply-delivery"]);
/**
 * For a notice the engine sends itself: who sends is settled by how the sender was obtained (engineSender), not by a
 * request, so only the check of a requesting sender is left out. Every other guard runs, and every limiter.
 */
const SKIPPED_FOR_ENGINE = new Set(["identified-sender"]);
/** What a message is on its way as, and the guards that don't bear on that. One that is sent is asked every guard. */
const SKIPPED = { sent: new Set<string>(), pull: SKIPPED_FOR_PULL, native: SKIPPED_FOR_NATIVE, engine: SKIPPED_FOR_ENGINE };
type Way = keyof typeof SKIPPED;
/** Said of a recipient that can't be checked now, the same way for every session, reachable or not (project isolation). */
const RECIPIENT_UNCHECKED = "That session couldn't be checked now. Try again shortly.";
const MESSAGING_OFF = "Agent messaging is turned off in Settings.";
/** Thrown inside the limiters' savepoint when a notice's own sender takes it back: the savepoint undoes the rest. */
const WITHDRAWN = new Error("The notice was taken back by its sender.");

/** The engine's own modules that may send a notice as Agent Connector itself. */
export const ENGINE_SENDERS = ["team-wakes", "development"] as const;
export type EngineSenderName = (typeof ENGINE_SENDERS)[number];

/** The folder a recipient is in as its source gives it at one look: null for none, undefined when that can't be told now. Read once. */
type FolderNow = () => string | null | undefined;

export interface EngineNotice {
  /** The module's own key for this notice: the same key never makes a second message. */
  key: string;
  to: Endpoint;
  /** The project it is news of, where no run sends it: whoever takes part in a run there is told of it at that run's cost. */
  project?: string;
  /** Fixed text of the module's own. Never an agent's words. */
  text: string;
  /**
   * Inside the deciding transaction, before any guard: the module's own last look. A string holds the notice back
   * (nothing is journaled); what it wrote itself is kept.
   */
  before?: () => string | null;
  /**
   * Inside the deciding transaction, once every guard and limiter allowed it and the journal holds the message. A
   * string takes it back: the journal entry and what the limiters reserved are undone, and the notice is held back.
   */
  accepted?: (messageId: string) => string | undefined;
  /**
   * Right before the handoff, after everything the delivery waited for (the billing check): the module's own look at
   * whether the notice may still go. A string stops it, and it is recorded as definitely not delivered. It must
   * answer at once, from what stands now. It is asked after each wait, so more than once for some notices, and the
   * message leaves for the client after the last time. `folderNow`: the folder the recipient is in at this look, the
   * same reading the limiters then go by.
   */
  lastLook?: (at: { folderNow: FolderNow }) => string | undefined;
  /**
   * What that look goes by and can only be waited for, read again: awaited right before each `lastLook`. If it fails,
   * the look isn't asked and the notice is stopped, as definitely not delivered.
   */
  beforeLook?: () => Promise<void>;
}

/** A notice that was journaled, with its state after the handoff; or one held back, with nothing journaled. */
export type EngineSendResult = { id: string; state: MessageState; reason?: string } | { heldBack: string; reason: string };
export type EngineSender = (notice: EngineNotice, now?: number) => Promise<EngineSendResult>;

/** How long the follower keeps looking for evidence of an uncertain message. */
export const UNCERTAIN_WATCH_MS = 24 * 60 * 60_000;
const DAY = 24 * 60 * 60_000;
const PENDING_TIMEOUT_MS = 60 * 60_000;

type Endpoint = { agent: string; sessionId: string };

export interface SendRequest {
  from: Principal;
  /** Who presented the request: the grant's session key, or "user". Idempotency keys are per presenter. */
  presenter: string;
  originIntegration?: string;
  idempotencyKey: string;
  /** The recipient; a reply may leave it out (it goes to the sender of the message it answers). */
  to?: Endpoint | null;
  text: string;
  replyTo?: string | null;
  requireReply?: boolean;
  /** The trust the calling tool requires of the sender (default: routing). */
  requiredTrust?: TrustLevel;
  /** The sender's session title, for the header. */
  fromTitle?: string | null;
  /** The sender's agent as shown to the recipient ("Codex"). */
  fromAgentName?: string;
  /** How direct replies come back: "native" (default) or "pull" (docs/pull-replies-design.md). */
  replyDelivery?: unknown;
}

/** One reply as get_replies reports it: text only when it is handed over (now, or again after a lost answer). */
export interface PulledReply {
  id: string;
  state: MessageState;
  note: string;
  text?: string;
  /** Handed over before: shown again (a lost answer, a repeated call). */
  again?: true;
}

export interface RepliesResult {
  /** The request's own state (queued: the recipient hasn't started on it yet). */
  request?: { id: string; state: MessageState };
  replies: PulledReply[];
  note: string;
  /** Nothing new several times in a row: stop checking, continue other work or end the turn. */
  stop?: true;
  /** Refused, with the reason (nothing was read). */
  denied?: string;
  unavailable?: true;
  retryAfterMs?: number;
}

export interface SendResult {
  id: string | null;
  state: MessageState;
  reason?: string;
  /** The request couldn't be decided now (evidence unavailable); nothing was recorded, and it may be sent again. */
  unavailable?: true;
  retryAfterMs?: number;
}

/** message-event/1 (§7.8): actual sender and recipient, the state, never the text. */
export interface MessageEvent {
  schema: "message-event/1";
  /** Only the first committed hold in an unresolved pair signals the owner. */
  firstContact?: true;
  type: MessageState;
  messageId: string;
  exchangeId: string;
  from: Endpoint | { kind: string };
  to: Endpoint;
  at: number;
  reason?: string;
}

/** exchange-event/1 (§7.8). */
export interface ExchangeEvent {
  schema: "exchange-event/1";
  type: "capped" | "stopped" | "extended";
  exchangeId: string;
  budget: number;
  used: number;
  at: number;
}

export interface MessagingDeps {
  projects: Projects;
  access: AgentAccess;
  /** The policy as it stands now (read at every decision). */
  policy?: () => MessagingPolicy;
  /** Defaults to Stage 7's guards and limiters; a test or a later stage may add its own. */
  guards?: readonly Guard[];
  limiters?: (db: Db, exchanges: Exchanges) => Limiter[];
  /**
   * Called right before the transaction that writes a message to a session, after every check that reads nothing of
   * the ledger: whoever records something with the message as it is written can bring what that goes by up to date
   * first. It decides nothing here, and what it throws is dropped.
   */
  writing?: (to: { agent: string; sessionId: string }) => void;
}

const endpoint = (p: Principal) => (p.kind === "agent-session" ? { agent: p.agent, sessionId: p.sessionId } : { kind: p.kind });
const resultOf = (m: JournalMessage): SendResult => ({ id: m.id, state: m.state, ...(m.reason ? { reason: m.reason } : {}) });
const unavailableResult = (u: Unavailable): SendResult => ({
  id: null,
  state: "denied",
  reason: u.reason,
  unavailable: true,
  ...(u.retryAfterMs ? { retryAfterMs: u.retryAfterMs } : {}),
});
/** Longest idempotency key kept. */
const MAX_KEY_LENGTH = 200;
const AGENT_ID = /^[\w-]{1,40}$/;
const SESSION_ID = /^[\w.:-]{1,128}$/;
const isEndpoint = (v: unknown): v is Endpoint =>
  !!v &&
  typeof (v as Endpoint).agent === "string" &&
  typeof (v as Endpoint).sessionId === "string" &&
  AGENT_ID.test((v as Endpoint).agent) &&
  SESSION_ID.test((v as Endpoint).sessionId);

/** The recipient's folder as its source listed it; undefined when it wasn't listed. */
const folderOf = (f: { recipient: Eligibility | null }): string | null | undefined => (f.recipient?.ok ? f.recipient.session.workspace : undefined);

/**
 * What the transaction decided. `changed`: this call wrote the message's current state (only then is an event
 * emitted, and an accepted message dispatched, so an earlier request's message is never dispatched again).
 * `forNow`: refused without writing anything. `allowed`: for an accepting decision, what the last look compares with.
 */
type Decision = { message: JournalMessage; changed: boolean; capped?: Exchange; allowed?: Allowed } | { forNow: SendResult };

/**
 * What a decision allowed its message between: each session's folder as it was given for the decision (undefined: its
 * source didn't list it), and the project the guards placed it in. No sender when it isn't an agent's session: the
 * guards don't place that one. `granted`: the sender's folder as its source listed it, where a contact grant allowed
 * the message by that one.
 */
interface Allowed {
  to: { folder: string | null | undefined; project: string | null };
  from?: { folder: string | null; project: string | null };
  granted?: string | null;
}

/**
 * Requests (any outcome) one agent session may have journaled per minute. Denials and holds are journaled before
 * any limiter runs, so this bounds what a looping agent can write: past it, the request is refused for now and
 * nothing is recorded. Always above the configured send rate, so it never limits sends that would be accepted.
 */
export const attemptsPerMinute = (policy: MessagingPolicy) => Math.max(12, 2 * policy.sendsPerMinute);

export class Messenger extends EventEmitter {
  readonly journal: Journal;
  readonly exchanges: Exchanges;
  readonly audit: AuditLog;
  private readonly db: Db;
  private readonly integrations: Integrations;
  private readonly deps: GuardDeps;
  private readonly writing: MessagingDeps["writing"];
  private readonly policy: () => MessagingPolicy;
  private readonly guards: readonly Guard[];
  private readonly limiters: Limiter[];
  /** Messages whose dispatch is running in this process: the follower leaves them alone. */
  private readonly dispatching = new Set<string>();
  /** get_replies calls per (session, message): times within the window, answers with nothing new, the last listing. */
  private readonly polls = new Map<string, { calls: number[]; empty: number; listing: string }>();
  /** Whether a pull-fallback pass is running (one at a time). */
  private pulling = false;
  /** The engine's senders already handed out: each is taken once. */
  private readonly engineSenders = new Set<string>();

  constructor(db: Db, integrations: Integrations, deps: MessagingDeps) {
    super();
    this.db = db;
    this.journal = new Journal(db);
    this.exchanges = new Exchanges(db);
    this.audit = new AuditLog(db);
    this.integrations = integrations;
    this.policy = deps.policy ?? (() => DEFAULT_POLICY);
    this.guards = deps.guards ?? STAGE7_GUARDS;
    this.limiters = (deps.limiters ?? ((d, x) => [exchangeBudget(x), sessionRate(d)]))(db, this.exchanges);
    this.deps = { projects: deps.projects, access: deps.access, exchanges: this.exchanges, journal: this.journal };
    this.writing = deps.writing;
  }

  private currentPolicy(): MessagingPolicy {
    const p = this.policy();
    return { ...p, maxChars: Math.min(p.maxChars, MAX_CHARS_CEILING) };
  }

  private emitState(m: JournalMessage, firstContact = false) {
    const event: MessageEvent = {
      schema: "message-event/1",
      type: m.state,
      messageId: m.id,
      exchangeId: m.exchangeId,
      from: endpoint(m.from),
      to: m.to,
      at: Date.now(),
      ...(firstContact ? { firstContact: true as const } : {}),
      ...(m.reason ? { reason: m.reason } : {}),
    };
    this.emit("message", event);
  }

  private emitExchange(type: ExchangeEvent["type"], x: Exchange, at = Date.now()) {
    const event: ExchangeEvent = { schema: "exchange-event/1", type, exchangeId: x.id, budget: x.budget, used: x.used, at };
    this.emit("exchange", event);
  }

  private settle(id: string, state: MessageState, extra: Parameters<Journal["setState"]>[2] = {}, now = Date.now()) {
    if (this.journal.setState(id, state, extra, now)) {
      const m = this.journal.get(id);
      if (m) this.emitState(m);
    }
  }

  /**
   * Records how an allowed handoff went and tells the limiters, in one transaction: so what a limiter reserved for
   * the handoff is given back exactly when the journal says it definitely didn't happen.
   */
  private settleHandoff(id: string, state: MessageState, outcome: "queued" | "refused" | "uncertain", extra: Parameters<Journal["setState"]>[2]) {
    const written = this.transaction(() => {
      if (!this.journal.setState(id, state, extra)) return false;
      for (const limiter of this.limiters) limiter.settled?.(id, outcome, Date.now());
      return true;
    });
    const m = written ? this.journal.get(id) : undefined;
    if (m) this.emitState(m);
  }

  /**
   * Whether a message may be sent, by what stands now: every guard that bears on its way, on these facts. `placed`: what
   * `placeNow` refused, which takes that participant's place in them. Every decision asks here, the one that accepts a
   * message and the last look after a look at its recipient's folder alike, so the last can't go by other rules than the
   * first.
   */
  private maySend(facts: DispatchFacts, placed: { who: "sender" | "recipient"; verdict: Refusal | Unavailable } | undefined, way: Way) {
    const judged = placed ? { ...facts, [placed.who]: placed.verdict } : facts;
    const guards = this.guards.filter((g) => !SKIPPED[way].has(g.id));
    return { facts: judged, verdict: runGuards(guards, judged, this.deps) };
  }

  /**
   * Both participants' place in the session hierarchy, read now (synchronously, so inside the transaction that
   * writes the decision): undefined when both may take part, else which one doesn't and why. A participant already
   * refused by its own source is left to that refusal (the guards deny it), so it's never turned into a "try again".
   */
  private placeNow(
    from: Principal,
    to: Endpoint,
    refused: { sender?: boolean; recipient?: boolean } = {},
  ): { who: "sender" | "recipient"; verdict: Refusal | Unavailable } | undefined {
    if (from.kind === "agent-session" && !refused.sender) {
      const sender = this.integrations.participation(from.agent, from.sessionId);
      if (!sender.ok) return { who: "sender", verdict: sender };
    }
    if (refused.recipient) return undefined;
    const recipient = this.integrations.participation(to.agent, to.sessionId);
    return recipient.ok ? undefined : { who: "recipient", verdict: recipient };
  }

  /** A session's eligibility from its agent's SessionSource; a lookup that throws is Unavailable. */
  private async eligibility(s: Endpoint): Promise<Eligibility | null> {
    const source = this.integrations.get(s.agent)?.sessions;
    if (!source) return null;
    try {
      return await source.eligibility(s.sessionId);
    } catch (error) {
      return { ok: false, unavailable: true, reason: `The session couldn't be checked now: ${(error as Error).message}` };
    }
  }

  /** Whether an agent may take pull replies: it declares get_replies and its delivery reports turns. Declarations only. */
  private canPull(agent: string): boolean {
    const integration = this.integrations.get(agent);
    return toolAllowed(integration, "get_replies") && typeof integration?.delivery?.turnActive === "function";
  }

  private facts(
    m: { from: Principal; to: Endpoint; text: unknown; replyTo: string | null; requireReply: boolean; replyDelivery?: unknown },
    recipient: DispatchFacts["recipient"],
    extra: { sender?: DispatchFacts["sender"]; requiredTrust?: TrustLevel; now: number; policy: MessagingPolicy },
  ): DispatchFacts {
    return {
      ...m,
      requiredTrust: extra.requiredTrust ?? "routing",
      policy: extra.policy,
      now: extra.now,
      delivery: this.integrations.get(m.to.agent)?.delivery,
      recipient,
      ...(extra.sender ? { sender: extra.sender } : {}),
      senderDelivery: m.from.kind === "agent-session" ? this.integrations.get(m.from.agent)?.delivery : undefined,
      replyDelivery: m.replyDelivery ?? null,
      senderCanPull: m.from.kind === "agent-session" && this.canPull(m.from.agent),
    };
  }

  /**
   * Where the recipient is, for the limiters of the decision these facts are for: by the folder the guards judged, and
   * not known when there is no eligible recipient. Read inside that decision's transaction, only when a limiter asks,
   * and once.
   */
  private placeIn(f: DispatchFacts): RecipientPlace {
    let read: Whereabouts | undefined;
    let sender: Whereabouts | undefined;
    const folder = folderOf(f);
    return {
      where: () => (read ??= this.deps.projects.whereNow(folder)),
      whereFrom: () => (sender ??= this.deps.projects.whereNow(f.from.kind === "agent-session" ? f.from.workspace : undefined)),
    };
  }

  /** What these facts are allowed between, in the transaction that allows it: by the places the guards just used. */
  private allowedBetween(f: DispatchFacts): Allowed {
    const at = <F extends string | null | undefined>(folder: F) => ({ folder, project: this.deps.projects.place(folder)?.project?.id ?? null });
    // The guards don't place the recipient of anyone else's message, so nothing is read for it here either.
    if (f.from.kind !== "agent-session") return { to: { folder: folderOf(f), project: null } };
    return { to: at(folderOf(f)), from: at(f.from.workspace) };
  }

  /** The folder a session works in now, by its source; `given` for a source whose sessions never change folder. */
  private folderNow<F extends string | null | undefined>(s: Endpoint, given: F): F | string | null | undefined {
    try {
      const source = this.integrations.get(s.agent)?.sessions;
      return source?.folderNow ? source.folderNow(s.sessionId) : given;
    } catch {
      return undefined;
    }
  }

  /** The folder a sending session works in now, or the one its message was allowed from where that can't be told. */
  private senderNow(from: Principal, allowed: Allowed): string | null | undefined {
    if (from.kind !== "agent-session" || !allowed.from) return undefined;
    const was = allowed.granted ?? allowed.from.folder;
    const now = this.folderNow(from, was);
    return now === undefined ? was : now;
  }

  /**
   * Where both sessions are, for the last look before a handoff. Nothing the decision read is reused where it can be
   * read again without waiting: the folders are the ones their sources give now, and their projects are read now, each
   * once and only when asked. When its source can't give a folder now:
   *   - The recipient isn't known to be where it was: the projects of the folder as it was listed only claim it.
   *   - The sender keeps its place, as one that has ended does for a waiting reply.
   */
  private placeAgain(from: Principal, to: Endpoint, allowed: Allowed): Pick<LastLookRequest, "where" | "whereFrom" | "moved"> & { folderNow: FolderNow } {
    let at: { folder: string | null | undefined } | undefined;
    const folderNow = () => (at ??= { folder: this.folderNow(to, allowed.to.folder) }).folder;
    let read: Whereabouts | undefined;
    const where = () => (read ??= look());
    const look = (): Whereabouts => {
      const folder = folderNow();
      if (folder !== undefined) return this.deps.projects.whereNow(folder);
      const was = this.deps.projects.whereNow(allowed.to.folder);
      return {
        folder: was.folder,
        project: undefined,
        projects: [],
        claimedBy: (project, counted) => was.projects.includes(project) || was.claimedBy(project, counted),
        apart: was.apart,
      };
    };
    const moved: LastLookRequest["moved"] = () => {
      if (from.kind !== "agent-session" || !allowed.from) return undefined;
      const away = (at: Whereabouts, project: string | null) =>
        project !== null && at.projects.includes(project) ? undefined : at.project === undefined ? "unread" : "moved";
      const recipient = away(where(), allowed.to.project);
      if (recipient) return { who: "recipient", how: recipient };
      const folder = this.folderNow(from, allowed.from.folder);
      const sender = away(this.deps.projects.whereNow(folder === undefined ? allowed.from.folder : folder), allowed.from.project);
      return sender && { who: "sender", how: sender };
    };
    const whereFrom = () => this.deps.projects.whereNow(from.kind === "agent-session" ? this.folderNow(from, allowed.from?.folder) : undefined);
    return { folderNow, where, whereFrom, moved };
  }

  /** Runs `body` as one immediate transaction. */
  private transaction<T>(body: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const out = body();
      this.db.exec("COMMIT");
      return out;
    } catch (error) {
      // After some failures, such as a full disk, SQLite has rolled back already.
      if (this.db.isTransaction) this.db.exec("ROLLBACK");
      throw error;
    }
  }

  /** Keep the original endpoints across waits, including the first contact decision. */
  private capture(intent: DeliveryIntent) {
    const checks = new Map(this.limiters.map((limiter) => [limiter, limiter.capture?.(intent)]));
    return (limiter: Limiter, id: string, place: RecipientPlace) => checks.get(limiter)?.(id, place) ?? null;
  }

  private invalid(request: DeliveryRequest): LimitRefusal | null {
    for (const limiter of this.limiters) {
      const refused = limiter.validate?.(request);
      if (refused) return refused;
    }
    return null;
  }

  /**
   * Inside the transaction, once the guards allowed: every limiter reserves in a savepoint, or all are rolled back.
   * Returns the refusal, or null when every reservation held (the caller then accepts inside the savepoint's scope).
   */
  private reserveAll(
    request: LimitRequest,
    accept: () => void,
    capture?: (limiter: Limiter, id: string, place: RecipientPlace) => LimitRefusal | null,
  ): LimitRefusal | null {
    return this.limited((limiter) => capture?.(limiter, request.messageId, request) ?? limiter.reserve(request), accept);
  }

  /** The same, for a waiting reply claimed for a native handoff: only what a handoff costs is asked for. */
  private claimAll(request: DeliveryRequest, accept: () => void): LimitRefusal | null {
    return this.limited((limiter) => limiter.claim?.(request) ?? { ok: true }, accept);
  }

  private limited(ask: (limiter: Limiter) => { ok: true } | LimitRefusal, accept: () => void): LimitRefusal | null {
    this.db.exec("SAVEPOINT limits");
    try {
      for (const limiter of this.limiters) {
        const r = ask(limiter);
        if (!r.ok) {
          this.db.exec("ROLLBACK TO limits");
          this.db.exec("RELEASE limits");
          return r;
        }
      }
      accept();
      this.db.exec("RELEASE limits");
      return null;
    } catch (error) {
      this.db.exec("ROLLBACK TO limits");
      this.db.exec("RELEASE limits");
      throw error;
    }
  }

  private cappedAfter(exchangeId: string, before: Exchange | undefined): Exchange | undefined {
    const after = this.exchanges.get(exchangeId);
    return after && after.state === "capped" && before?.state !== "capped" ? after : undefined;
  }

  send(req: SendRequest, now = Date.now()): Promise<SendResult> {
    return this.sendRequest(req, now, req.presenter);
  }

  private resendAuthorization(m: JournalMessage): string | null {
    if (m.from.kind !== "agent-session") return null;
    if (!m.originIntegration) return "The admitting integration was not recorded for this older message.";
    if (!toolAllowed(this.integrations.get(m.originIntegration), "send_message") || !toolAllowed(this.integrations.get(m.from.agent), "send_message"))
      return "The original sender cannot use send_message.";
    const allowed = this.deps.access.check(m.from, m.originIntegration);
    return allowed.ok ? null : allowed.reason;
  }

  /** Only the workbench can request a separate attempt. Its key space is disjoint from every agent presenter. */
  async sendAgain(id: string, key: string, now = Date.now()): Promise<SendResult> {
    const scope = "workbench/resend/" + id;
    const refuse = (reason: string): SendResult => {
      this.audit.record({ kind: "user" }, "send-again", id, "denied", reason, now);
      return { id: null, state: "denied", reason };
    };
    if (typeof key !== "string" || !key || key.length > MAX_KEY_LENGTH) return refuse("A request key is required.");
    const previous = this.journal.byIdempotencyKey(scope, key);
    if (previous) return resultOf(previous);
    const original = this.journal.get(id);
    if (!original?.text || !["failed", "uncertain"].includes(original.state))
      return refuse("Only failed or uncertain messages with retained content can be sent again.");
    const from = original.from;
    const req = {
      from,
      presenter: from.kind === "agent-session" ? from.agent + ":" + from.sessionId : "user",
      idempotencyKey: key,
      to: original.to,
      text: original.text,
      replyTo: original.replyTo,
      requireReply: original.requireReply,
      replyDelivery: original.replyDelivery ?? undefined,
    };
    return this.sendRequest(req, now, scope, original);
  }

  private async sendRequest(req: SendRequest, now: number, scope: string, original?: JournalMessage): Promise<SendResult> {
    // Malformed or unidentified requests are refused before anything is read or written: only an identified sender
    // (an agent session with the tool's trust and unrevoked access, or the user) can make the journal keep anything.
    const refuse = (reason: string): SendResult => {
      if (original) this.audit.record({ kind: "user" }, "send-again", original.id, "denied", reason, now);
      return { id: null, state: "denied", reason };
    };
    if (typeof req.idempotencyKey !== "string" || !req.idempotencyKey || req.idempotencyKey.length > MAX_KEY_LENGTH)
      return refuse("The request has no valid idempotency key.");
    if (req.from?.kind === "agent-session") {
      // Idempotency keys are the sender's own: a session can't present (or read back) another's requests.
      if (req.presenter !== `${req.from.agent}:${req.from.sessionId}`) return refuse("The request doesn't come from the session it names.");
      // A subordinate agent session never sends, whatever grant or evidence it holds (src/session-hierarchy.ts);
      // one not classified yet can't send now. Asked again where the message is written.
      const place = this.integrations.participation(req.from.agent, req.from.sessionId);
      if (isUnavailable(place)) return unavailableResult(place);
      if (!place.ok) return refuse(place.reason);
    } else if (req.from?.kind === "user") {
      if (req.presenter !== "user") return refuse("The request doesn't come from the session it names.");
    } else return refuse("The sender isn't identified.");
    const identity = identifiedSender.check(
      this.facts({ from: req.from, to: { agent: "", sessionId: "" }, text: "", replyTo: null, requireReply: false }, null, {
        requiredTrust: req.requiredTrust,
        now,
        policy: this.currentPolicy(),
      }),
      this.deps,
    );
    if (identity.kind === "deny") return refuse(identity.reason);

    // 0. Idempotency before anything else.
    const known = this.journal.byIdempotencyKey(scope, req.idempotencyKey);
    if (known) return resultOf(known);

    const replyTo = typeof req.replyTo === "string" && req.replyTo ? req.replyTo : null;
    const parent = replyTo ? this.journal.get(replyTo) : undefined;
    let to = req.to ?? null;
    // A reply may leave out its recipient: it's the sender of the message answered, but only of one this session
    // received (anything else answers as if there were no such message).
    if (
      !to &&
      parent &&
      parent.from.kind === "agent-session" &&
      req.from.kind === "agent-session" &&
      parent.to.agent === req.from.agent &&
      parent.to.sessionId === req.from.sessionId
    )
      to = { agent: parent.from.agent, sessionId: parent.from.sessionId };
    if (!isEndpoint(to)) return refuse("Name the recipient as an agent and a session id.");
    to = { agent: to.agent, sessionId: to.sessionId };
    const capture = this.capture({ from: req.from, to, replyTo, resendOf: original?.id });

    // A reply to a parent that's only queued: look for the recipient's runtime evidence first (§7.4).
    if (
      parent &&
      parent.state === "queued" &&
      req.from.kind === "agent-session" &&
      parent.to.agent === req.from.agent &&
      parent.to.sessionId === req.from.sessionId
    )
      this.followOne(parent, now);

    // 1. Facts that need waiting.
    if (original && req.from.kind === "agent-session") {
      const denied = this.resendAuthorization(original);
      if (denied) return refuse(denied);
      if (original.originIntegration !== req.from.agent) {
        const admitted = await this.eligibility({ agent: original.originIntegration!, sessionId: req.from.sessionId });
        if (admitted && isUnavailable(admitted)) return unavailableResult(admitted);
        if (!admitted?.ok) return refuse("The admitting integration no longer lists this session.");
      }
      const sender = await this.eligibility(req.from);
      if (sender && isUnavailable(sender)) return unavailableResult(sender);
      if (!sender?.ok) return refuse("The original sender is no longer eligible.");
      req = { ...req, from: { ...req.from, workspace: sender.session.workspace }, fromTitle: sender.session.title };
    }
    const recipient = await this.eligibility(to);
    if (recipient && isUnavailable(recipient)) {
      // Said the same way for every session, reachable or not (project isolation). The cause goes to the engine log,
      // once per agent and reason (keyed by the registered agent, so a caller can't grow it with made-up ids).
      logOnce(`messages:recipient-check:${to.agent}`, `[messages] couldn't check ${to.agent} sessions now`, recipient.reason);
      return unavailableResult({ ...recipient, reason: RECIPIENT_UNCHECKED });
    }

    if (recipient) recovered(`messages:recipient-check:${to.agent}`, `[messages] ${to.agent} sessions can be checked again`);

    // Optional evidence for this exception only. Keep the admitted principal
    // unchanged for access, direction, billing, rate and delivery checks.
    let listedWorkspace: string | null = null;
    const preflightPolicy = this.currentPolicy();
    if (
      req.from.kind === "agent-session" &&
      recipient?.ok &&
      preflightPolicy.enabled &&
      preflightPolicy.firstContactApproval &&
      !this.deps.projects.pairApproved(sessionKey(req.from), sessionKey(to)) &&
      this.deps.projects.consents.prepare(recipient.session.workspace, preflightPolicy)
    ) {
      const fresh = await this.eligibility(req.from);
      if (fresh?.ok && fresh.session.agent === req.from.agent && fresh.session.sessionId === req.from.sessionId) listedWorkspace = fresh.session.workspace;
    }

    try {
      this.writing?.({ agent: to.agent, sessionId: to.sessionId });
    } catch {
      // Not the message's concern.
    }

    // 2–5. The transaction.
    const policy = this.currentPolicy();
    const message = { from: req.from, to, text: req.text, replyTo, requireReply: Boolean(req.requireReply), replyDelivery: req.replyDelivery ?? null };
    const facts = this.facts(message, recipient as DispatchFacts["recipient"], { requiredTrust: req.requiredTrust, now, policy });
    facts.contact = {
      purpose: "message",
      workspace: listedWorkspace,
      prior: original ? (original.contactGrant ?? null) : undefined,
    };
    const decided = this.transaction((): Decision => {
      const earlier = this.journal.byIdempotencyKey(scope, req.idempotencyKey);
      if (earlier) return { message: earlier, changed: false };
      // The final word on both participants' place, after every check that waited: nothing is written for a sender
      // that's subordinate or not classified now, nor for a recipient that isn't classified now.
      const placed = this.placeNow(req.from, to, { recipient: !recipient?.ok });
      if (placed?.who === "sender") return { forNow: isUnavailable(placed.verdict) ? unavailableResult(placed.verdict) : refuse(placed.verdict.reason) };
      // Said the same way for every session, as the recipient check above says it (project isolation).
      if (placed && isUnavailable(placed.verdict)) return { forNow: unavailableResult({ ...placed.verdict, reason: RECIPIENT_UNCHECKED }) };
      if (original) {
        const current = this.journal.get(original.id);
        if (!current?.text || current.text !== req.text || !["failed", "uncertain"].includes(current.state))
          return { forNow: refuse("The original content or delivery state changed.") };
        const denied = this.resendAuthorization(original);
        if (denied) return { forNow: refuse(denied) };
        const exchange = this.exchanges.get(original.exchangeId);
        if (!exchange || exchange.state !== "open") return { forNow: refuse("The exchange is stopped or its budget is used.") };
      }
      if (req.from.kind === "agent-session") {
        const { n } = this.db
          .prepare("SELECT COUNT(*) AS n FROM agent_messages WHERE from_agent = ? AND from_session = ? AND created_at > ?")
          .get(req.from.agent, req.from.sessionId, now - 60_000) as { n: number };
        if (Number(n) >= attemptsPerMinute(policy))
          return {
            forNow: unavailableResult({
              ok: false,
              unavailable: true,
              reason: "This session is sending too many requests. Wait a moment.",
              retryAfterMs: 60_000,
            }),
          };
      }
      const id = newMessageId();
      const exchangeId = original?.exchangeId || (replyTo && this.journal.get(replyTo)?.exchangeId) || id;
      const base = {
        id,
        exchangeId,
        idempotencyKey: req.idempotencyKey,
        grantSession: scope,
        originIntegration: original?.originIntegration ?? req.originIntegration ?? (req.from.kind === "agent-session" ? req.from.agent : null),
        from: req.from,
        to,
        replyTo,
        resendOf: original?.id ?? null,
        requireReply: message.requireReply,
        replyDelivery: message.replyDelivery === "pull" ? ("pull" as const) : null,
        createdAt: now,
      };
      // A recipient refused now is refused as any ineligible recipient is (the same words for every session).
      const { facts: judged, verdict } = this.maySend(facts, placed, "sent");
      // A denial keeps its reason and metadata, never the text: only a held message needs it (to be released).
      const denied = (reason: string, why: string): Decision => {
        const m = this.journal.insert({ ...base, text: null, state: "denied", reason });
        this.audit.record(original ? { kind: "user" } : req.from, original ? "send-again" : "send", id, "denied", why, now);
        return { message: m, changed: true };
      };
      if (verdict.kind === "deny") {
        // The sender's identity or access stopped holding since the check above: nothing is written.
        if (verdict.guard === "identified-sender") return { forNow: { id: null, state: "denied", reason: verdict.reason } };
        return denied(verdict.reason, `${verdict.guard}: ${verdict.detail ?? verdict.reason}`);
      }
      if (verdict.kind === "hold") {
        // At most one message per sender and recipient waits for the user: no pile of approval cards.
        if (req.from.kind === "agent-session" && this.journal.heldBetween(req.from, to)) {
          const reason = "A message from this session to that one is already waiting for the user's approval.";
          return denied(reason, `${verdict.guard}: ${reason}`);
        }
        const place = this.placeIn(judged);
        const refusal = this.limited(
          (limiter) => capture(limiter, id, place) ?? { ok: true },
          () => {},
        );
        if (refusal) return denied(refusal.reason, refusal.reason);
        const m = this.journal.insert({
          ...base,
          text: req.text,
          state: "held",
          contactInterval: req.from.kind === "agent-session" ? (this.journal.contactInterval(to, req.from) ?? id) : id,
          contactContext: listedWorkspace && recipient?.ok ? this.heldPlacement(listedWorkspace, recipient.session.workspace) : undefined,
          reason: verdict.reason,
          expiresAt: now + policy.heldExpiryMs,
        });
        this.audit.record(original ? { kind: "user" } : req.from, original ? "send-again" : "send", id, "held", `${verdict.guard}: ${verdict.reason}`, now);
        return { message: m, changed: true };
      }
      const before = this.exchanges.get(exchangeId);
      let accepted: JournalMessage | undefined;
      const waits = this.waitForReplyDelivery(replyTo, to);
      const refused = this.reserveAll(
        { messageId: id, from: req.from, to, ...this.placeIn(judged), exchangeId, policy, now, delivers: !waits },
        () => {
          // Journal waiting replies before any handoff so a restart cannot duplicate delivery.
          accepted = this.journal.insert({
            ...base,
            text: req.text,
            contactGrant: facts.contact?.grant,
            state: waits ? "retrievable" : "accepted",
          });
          this.recordParticipants(exchangeId, req.from, to);
          this.audit.record(original ? { kind: "user" } : req.from, original ? "send-again" : "send", id, "accepted", facts.contact?.basis ?? null, now);
        },
        capture,
      );
      if (refused) return denied(refused.reason, refused.reason);
      const allowed = { ...this.allowedBetween(judged), ...(facts.contact?.grant && { granted: listedWorkspace }) };
      return { message: accepted!, changed: true, capped: this.cappedAfter(exchangeId, before), allowed };
    });

    return this.afterDecision(decided, { fromTitle: req.fromTitle ?? null, fromAgentName: req.fromAgentName });
  }

  /**
   * The sender for one of the engine's own modules, handed out once, when the engine is composed (src/main.ts). No
   * request can ask for one: send() refuses any sender but the user and an agent session, and nothing that serves
   * a tool call or a relay holds what this returns. A second ask for the same module throws.
   */
  engineSender(component: EngineSenderName): EngineSender {
    if (!(ENGINE_SENDERS as readonly string[]).includes(component)) throw new Error("Not one of the engine's own senders.");
    if (this.engineSenders.has(component)) throw new Error(`The sender for ${component} was already taken.`);
    this.engineSenders.add(component);
    return (notice, now = Date.now()) => this.sendNotice(component, notice, now);
  }

  /**
   * A notice from Agent Connector itself to one session. It is journaled, guarded, limited and handed over as any
   * message is: the recipient's eligibility and place, every guard but the requesting sender's, every limiter (so a
   * team run's turn is reserved and a pause refuses it), the last look before the handoff, and the integration's
   * own delivery, which the billing gate wraps. Nothing is asked of the user and nothing is journaled for a notice
   * that isn't allowed now: the module is told what held it back and decides when to try again. Never retried here.
   */
  private async sendNotice(component: EngineSenderName, notice: EngineNotice, now: number): Promise<EngineSendResult> {
    const from = { kind: "system", component } as const;
    const scope = `engine/${component}`;
    const journaled = (m: JournalMessage): EngineSendResult => ({ id: m.id, state: m.state, ...(m.reason ? { reason: m.reason } : {}) });
    if (typeof notice.key !== "string" || !notice.key || notice.key.length > MAX_KEY_LENGTH) throw new Error("A notice needs a key.");
    const known = this.journal.byIdempotencyKey(scope, notice.key);
    if (known) return journaled(known);
    if (!isEndpoint(notice.to)) return { heldBack: "recipient-visible", reason: "The recipient isn't named as an agent and a session id." };
    const to = { agent: notice.to.agent, sessionId: notice.to.sessionId };
    const capture = this.capture({ from, to, noticeKey: notice.key, ...(notice.project && { noticeProject: notice.project }), now });
    const recipient = await this.eligibility(to);
    if (recipient && isUnavailable(recipient)) return { heldBack: "unavailable", reason: recipient.reason };
    const policy = this.currentPolicy();
    const message = { from, to, text: notice.text, replyTo: null, requireReply: false, replyDelivery: null };
    /** Its id once it was accepted. */
    let messageId: string | undefined;
    const judge = (policy: MessagingPolicy, now: number) => {
      const facts = { ...this.facts(message, recipient as DispatchFacts["recipient"], { now, policy }), ...(messageId && { messageId }) };
      return this.maySend(facts, undefined, "engine");
    };
    // Asked again right before the handoff: a notice starts a turn nobody at the keyboard asked for, so what allowed it
    // must still hold then. The owner's switch, the recipient's place among the sessions that may take part, every
    // guard (the recipient's access among them) and the module's own look, each from what stands now.
    // A look that fails stops it: nothing was handed over yet, and that is certain.
    let unread: Error | undefined;
    const beforeLook = async () => {
      unread = undefined;
      try {
        await notice.beforeLook?.();
      } catch (error) {
        unread = error as Error;
      }
    };
    const lastLook = (folderNow: FolderNow): string | undefined => {
      try {
        if (unread) throw unread;
        const policy = this.currentPolicy();
        if (!policy.enabled) return MESSAGING_OFF;
        const placed = this.placeNow(from, to);
        if (placed) return placed.verdict.reason;
        const { verdict } = judge(policy, Date.now());
        return verdict.kind === "allow" ? notice.lastLook?.({ folderNow }) : verdict.reason;
      } catch (error) {
        return `Whether it may still be sent couldn't be checked: ${(error as Error).message}`;
      }
    };
    const decided = this.transaction((): { message: JournalMessage; changed: boolean; allowed?: Allowed } | { heldBack: string; reason: string } => {
      const earlier = this.journal.byIdempotencyKey(scope, notice.key);
      if (earlier) return { message: earlier, changed: false };
      // The owner's switch for agent messaging stops these too: a notice is a delivery nobody at the keyboard started.
      // The guard of that name asks only about agent senders, so it is asked here.
      if (!policy.enabled) return { heldBack: "enabled", reason: MESSAGING_OFF };
      const held = notice.before?.();
      if (held) return { heldBack: held, reason: "The sender held it back." };
      const placed = this.placeNow(from, to, { recipient: !recipient?.ok });
      if (placed) return { heldBack: isUnavailable(placed.verdict) ? "unavailable" : "recipient-visible", reason: placed.verdict.reason };
      const { facts, verdict } = judge(policy, now);
      if (verdict.kind !== "allow") return { heldBack: verdict.guard ?? "guard", reason: verdict.reason };
      const id = newMessageId();
      let accepted: JournalMessage | undefined;
      let withdrawn: string | undefined;
      let refused: LimitRefusal | null;
      try {
        refused = this.reserveAll(
          { messageId: id, from, to, ...this.placeIn(facts), exchangeId: id, policy, now, delivers: true },
          () => {
            accepted = this.journal.insert({
              id,
              exchangeId: id,
              idempotencyKey: notice.key,
              grantSession: scope,
              originIntegration: null,
              from,
              to,
              text: notice.text,
              replyTo: null,
              resendOf: null,
              requireReply: false,
              replyDelivery: null,
              state: "accepted",
              createdAt: now,
            });
            this.recordParticipants(id, from, to);
            this.audit.record(from, "send", id, "accepted", null, now);
            withdrawn = notice.accepted?.(id);
            if (withdrawn) throw WITHDRAWN;
          },
          capture,
        );
      } catch (error) {
        if (error !== WITHDRAWN || !withdrawn) throw error;
        return { heldBack: withdrawn, reason: "The sender held it back." };
      }
      if (refused) return { heldBack: "limit", reason: refused.reason };
      return { message: accepted!, changed: true, allowed: this.allowedBetween(facts) };
    });
    if ("heldBack" in decided) return decided;
    if (decided.changed) {
      this.emitState(decided.message);
      messageId = decided.message.id;
      await this.dispatch(decided.message, { fromTitle: null }, decided.allowed!, { own: { lastLook, ...(notice.beforeLook && { beforeLook }) } });
    }
    return journaled(this.journal.get(decided.message.id)!);
  }

  private recordParticipants(exchangeId: string, from: Principal, to: Endpoint) {
    this.exchanges.addParticipants(exchangeId, from.kind === "agent-session" ? [{ agent: from.agent, sessionId: from.sessionId }, to] : [to]);
  }

  /** Emits what the transaction decided and, for an accepted message, dispatches it. */
  private async afterDecision(d: Decision, framing: { fromTitle: string | null; fromAgentName?: string }): Promise<SendResult> {
    if ("forNow" in d) return d.forNow;
    if (!d.changed) return resultOf(d.message);
    this.emitState(d.message, d.message.state === "held" && d.message.contactInterval === d.message.id);
    if (d.capped) this.emitExchange("capped", d.capped);
    if (this.dispatching.has(d.message.id)) return resultOf(d.message);
    if (d.message.state === "retrievable") {
      await this.nativeIfIdle(d.message);
      return resultOf(this.journal.get(d.message.id)!);
    }
    if (d.message.state !== "accepted") return resultOf(d.message);
    const current = this.journal.get(d.message.id)!;
    if (current.text === null) {
      this.settleHandoff(current.id, "failed", "refused", { reason: "Content was cleared before dispatch.", from: ["accepted"] });
    } else await this.dispatch(current, framing, d.allowed!);
    return resultOf(this.journal.get(d.message.id)!);
  }

  // ---- pull replies (docs/pull-replies-design.md) ----

  /** The requester's turn, from its delivery; no capability means native; a failing check is "unknown". */
  private async turnOf(s: Endpoint): Promise<boolean | "unknown"> {
    const delivery = this.integrations.get(s.agent)?.delivery;
    if (!delivery?.turnActive) return false;
    try {
      const v = await delivery.turnActive(s.sessionId);
      return v === true || v === false ? v : "unknown";
    } catch {
      return "unknown";
    }
  }

  /**
   * The branch point, read inside every accepting transaction (a send, the user's release, Send again): a direct
   * reply to the request's sender waits in the journal for pull pickup or for an available native turn.
   */
  private waitForReplyDelivery(replyTo: string | null, to: Endpoint): boolean {
    const parent = replyTo ? this.journal.get(replyTo) : undefined;
    if (!parent || parent.from.kind !== "agent-session" || sessionKey(parent.from) !== sessionKey(to)) return false;
    return parent.replyDelivery === "pull" || this.integrations.get(to.agent)?.delivery?.deferReply?.(to.sessionId) === true;
  }

  /**
   * Right after acceptance: when the requester is known not to be mid-turn, the reply goes natively through the
   * same guarded claim as the fallback (current permissions and content re-checked after the wait). Otherwise it waits.
   */
  private async nativeIfIdle(m: JournalMessage) {
    if (this.integrations.get(m.to.agent)?.delivery?.nativeBlocked || (await this.turnOf(m.to)) !== false) return;
    await this.fallBack(m.id, Date.now(), "the requester isn't mid-turn");
  }

  /**
   * Facts that need waiting, for a pull reply: the requester's eligibility, and the replier's current session (its
   * title for the header, its workspace for project authorization, as a release reads them).
   */
  private async gather(m: JournalMessage): Promise<Gathered | Unavailable> {
    const recipient = await this.eligibility(m.to);
    if (recipient && isUnavailable(recipient)) return recipient;
    let title: string | null = null;
    let workspace: string | null | undefined;
    if (m.from.kind === "agent-session") {
      const sender = await this.eligibility({ agent: m.from.agent, sessionId: m.from.sessionId });
      // Can't tell where the replier is now: decide later, never on its old place. One that has ended keeps it.
      if (sender && isUnavailable(sender)) return sender;
      if (sender?.ok && sender.session.agent === m.from.agent && sender.session.sessionId === m.from.sessionId) ({ title, workspace } = sender.session);
    }
    if (m.contactGrant && recipient?.ok) this.deps.projects.consents.prepare(recipient.session.workspace, this.currentPolicy());
    return { recipient, title, workspace };
  }

  /**
   * Current permissions and content, read now (inside the caller's transaction when it writes): both places in the
   * hierarchy, then every guard that bears on the message's way (`maySend`). A hold is a refusal: nothing can be
   * asked of the user at this point.
   */
  private verdictNow(
    row: JournalMessage,
    gathered: Pick<Gathered, "recipient" | "workspace">,
    way: Way,
    now: number,
  ): { ok: true; facts: DispatchFacts } | { ok: false; reason: string; detail: string } | { unavailable: Unavailable; recipient?: true } {
    const recipient = gathered.recipient;
    const m = row.from.kind === "agent-session" && gathered.workspace !== undefined ? { ...row, from: { ...row.from, workspace: gathered.workspace } } : row;
    const placed = this.placeNow(m.from, m.to, { recipient: !recipient?.ok });
    if (placed && isUnavailable(placed.verdict)) return { unavailable: placed.verdict, ...(placed.who === "recipient" && { recipient: true }) };
    if (placed?.who === "sender") return { ok: false, reason: placed.verdict.reason, detail: `hierarchy: ${placed.verdict.reason}` };
    const asked = this.facts(m, recipient as DispatchFacts["recipient"], { now, policy: this.currentPolicy() });
    asked.contact = { purpose: "message", workspace: gathered.workspace, prior: row.contactGrant ?? null };
    asked.messageId = row.id;
    const { facts, verdict: v } = this.maySend(asked, placed, way);
    if (v.kind === "allow") return { ok: true, facts };
    // A check that threw decides nothing about a waiting reply: it stays waiting and is checked again.
    if (v.failed) return { unavailable: { ok: false, unavailable: true, reason: v.reason, retryAfterMs: 3000 } };
    const detail = v.kind === "deny" ? (v.detail ?? v.reason) : v.reason;
    return {
      ok: false,
      reason:
        v.kind === "deny" ? v.reason : row.contactGrant ? "Project consent could not be verified for this reply." : "This pair needs approval before delivery.",
      detail: `${v.guard}: ${detail}`,
    };
  }

  /** The text as the recipient's runtime would have it natively: the same framing, so it reads the same. */
  private framed(message: JournalMessage, framing: { fromTitle: string | null; fromAgentName?: string }): string {
    const delivery = this.integrations.get(message.to.agent)?.delivery;
    // The engine's own notice names no sender and offers no reply.
    if (message.from.kind === "system") return frameNotice({ id: message.id, text: message.text ?? "" });
    const sender = message.from.kind === "agent-session" ? this.integrations.get(message.from.agent) : undefined;
    return frame({
      id: message.id,
      fromAgent: framing.fromAgentName ?? (message.from.kind === "agent-session" ? (sender?.name ?? message.from.agent) : "the user"),
      fromTitle: framing.fromTitle,
      replyTo: message.replyTo,
      text: message.text ?? "",
      // Only an agent can be answered by message; the user, writing from the workbench, isn't.
      replyTool: message.from.kind === "agent-session" ? (delivery?.replyTool ?? "send_message") : undefined,
      requireReply: message.requireReply,
      // An agent with no delivery can't be answered; the user (through the workbench) isn't answered by message.
      senderCanReceive: message.from.kind === "agent-session" ? Boolean(sender?.delivery) : undefined,
    });
  }

  /**
   * One pass of the native fallback (called with the follower): a retrievable reply goes natively once its
   * requester's turn is over, or after PULL_UNKNOWN_FALLBACK_MS when that can't be told. Never while known mid-turn.
   */
  async followPulls(now = Date.now()): Promise<number> {
    if (this.pulling) return 0;
    this.pulling = true;
    let settled = 0;
    try {
      for (const m of this.journal.retrievable()) {
        // One reply that can't be handled now never holds up the others.
        try {
          // An explicitly requested pull can still be collected in the same
          // session. Never claim it for a native dispatch known to be blocked.
          const blocked = this.integrations.get(m.to.agent)?.delivery?.nativeBlocked;
          if ((blocked || m.reason === HELD_BACK) && this.expirePull(m, now)) {
            this.emitState(this.journal.get(m.id)!);
            settled++;
            continue;
          }
          if (blocked) continue;
          const turn = await this.turnOf(m.to);
          if (turn === true) continue;
          if (turn === "unknown" && now - (m.acceptedAt ?? m.createdAt) < PULL_UNKNOWN_FALLBACK_MS) continue;
          if (await this.fallBack(m.id, now, turn === false ? "the requester's turn is over" : "the requester's turn couldn't be told for 10 minutes"))
            settled++;
        } catch (error) {
          logOnce(`messages:pull-fallback:${m.id}`, `[messages] pull fallback for ${m.id} failed`, error);
        }
      }
    } finally {
      this.pulling = false;
    }
    return settled;
  }

  private expirePull(m: JournalMessage, now: number) {
    if (this.textUntil(m) > now) return false;
    return this.journal.setState(m.id, "expired", { reason: TEXT_EXPIRED, clearText: true, from: ["retrievable"] }, now);
  }

  /** When a waiting reply's text is due to be deleted. */
  private textUntil(m: JournalMessage) {
    return m.createdAt + this.currentPolicy().contentRetentionDays * DAY;
  }

  /** Claims a retrievable reply for native delivery (retrievable → accepted, durable), then dispatches it as any. */
  private async fallBack(id: string, now: number, why: string): Promise<boolean> {
    const m = this.journal.get(id);
    if (m?.state !== "retrievable") return false;
    const gathered = await this.gather(m);
    if (isUnavailable(gathered)) return false; // checked again next pass
    const system = { kind: "system", component: "messenger" } as const;
    let claimed: { message: JournalMessage; allowed: Allowed } | undefined;
    let heldBack = false;
    const changed = this.transaction(() => {
      const current = this.journal.get(id);
      if (current?.state !== "retrievable") return false;
      if (current.text === null) {
        this.journal.setState(id, "failed", { reason: "Its content was cleared before it could be delivered.", from: ["retrievable"] }, now);
        return true;
      }
      // A new turn may have started while we gathered current permissions.
      if (this.integrations.get(current.to.agent)?.delivery?.deferReply?.(current.to.sessionId)) return false;
      const v = this.verdictNow(current, gathered, "native", now);
      if ("unavailable" in v) return false;
      if (!v.ok) {
        this.journal.setState(id, "denied", { reason: v.reason, clearText: true, from: ["retrievable"] }, now);
        this.audit.record(system, "deliver", id, "denied", v.detail, now);
        return true;
      }
      // What a native handoff costs beyond the reply's acceptance (a team run's turn, a pause): refused, it keeps
      // waiting for get_replies or a later pass, until its content's retention ends. From then on a reply that was
      // held back, or that a run counts, is never sent: gathering may have crossed that time as well.
      const at = Math.max(now, Date.now());
      if (current.reason === HELD_BACK && this.expirePull(current, at)) return true;
      const request = { messageId: id, from: current.from, to: current.to, ...this.placeIn(v.facts), textUntil: this.textUntil(current), now: at };
      const refused = this.claimAll(request, () => {
        this.journal.setState(id, "accepted", { clearReason: true, from: ["retrievable"] }, now);
        this.audit.record(system, "deliver", id, "accepted", `native fallback: ${why}`, now);
      });
      if (refused) {
        if (this.expirePull(current, at)) return true;
        // Kept with the reply, so that it still counts after a restart, and once whatever held it is lifted.
        if (current.reason !== HELD_BACK) this.journal.setState(id, "retrievable", { reason: HELD_BACK, from: ["retrievable"] }, now);
        return false;
      }
      heldBack = current.reason === HELD_BACK;
      claimed = { message: this.journal.get(id)!, allowed: this.allowedBetween(v.facts) };
      return true;
    });
    if (!changed) return false;
    this.emitState(this.journal.get(id)!);
    if (claimed) await this.dispatch(claimed.message, { fromTitle: gathered.title }, claimed.allowed, { waited: { heldBack } });
    return true;
  }

  /**
   * One listed reply, read and decided now, inside get_replies' transaction: a retrievable one is handed over
   * (retrievable → retrieved, durable) or refused after the re-check; a retrieved one is shown again on the same
   * check; the others by state only. `gathered` is what was looked up for it before the transaction.
   */
  private handOver(
    id: string,
    gathered: Gathered | Unavailable | undefined,
    caller: Principal,
    canPickUp: boolean,
    now: number,
    changed: string[],
  ): { reply?: PulledReply; fresh?: true } {
    const m = this.journal.get(id);
    if (!m) return {};
    const later = { reply: { id, state: m.state, note: "This reply couldn't be checked now. Try again shortly." } };
    if (m.state === "retrievable") {
      if ((this.integrations.get(m.to.agent)?.delivery?.nativeBlocked || m.reason === HELD_BACK) && this.expirePull(m, now)) {
        changed.push(m.id);
        return {};
      }
      if (!canPickUp) return { reply: { id, state: m.state, note: "Waiting for native delivery after your turn ends." } };
      if (!gathered || isUnavailable(gathered)) return later;
      const v = this.verdictNow(m, gathered, "pull", now);
      if ("unavailable" in v) return later;
      if (v.ok && this.invalid({ messageId: id, from: m.from, to: m.to, ...this.placeIn(v.facts), now })) return later;
      changed.push(id);
      if (!v.ok) {
        this.journal.setState(id, "denied", { reason: v.reason, clearText: true, from: ["retrievable"] }, now);
        this.audit.record(caller, "retrieve", id, "denied", v.detail, now);
        return {};
      }
      if (m.text === null) {
        this.journal.setState(id, "failed", { reason: "Its content was cleared before it could be delivered.", from: ["retrievable"] }, now);
        return {};
      }
      this.journal.setState(id, "retrieved", { clearReason: true, from: ["retrievable"] }, now);
      this.audit.record(caller, "retrieve", id, "retrieved", null, now);
      return {
        reply: {
          id,
          state: "retrieved",
          text: this.framed(m, { fromTitle: gathered.title }),
          note: "Handed over to you now. It won't also arrive as a message.",
        },
        fresh: true,
      };
    }
    if (m.state === "retrieved") {
      // Recovery after a lost answer: the same session only, never a native delivery, only while allowed and kept.
      const v = gathered && !isUnavailable(gathered) ? this.verdictNow(m, gathered, "pull", now) : null;
      if (m.text !== null && m.createdAt + this.currentPolicy().contentRetentionDays * DAY <= now) {
        // Preserve evidence of the earlier handover without reviving expired
        // content if the owner later lengthens retention.
        this.db.prepare("UPDATE agent_messages SET text=NULL WHERE id=? AND state='retrieved'").run(id);
        changed.push(id);
        return { reply: { id, state: m.state, note: "The reply reached the content retention limit." } };
      }
      if (
        v &&
        "ok" in v &&
        v.ok &&
        m.text !== null &&
        gathered &&
        !isUnavailable(gathered) &&
        !this.invalid({ messageId: id, from: m.from, to: m.to, ...this.placeIn(v.facts), now })
      ) {
        this.audit.record(caller, "retrieve-again", id, "retrieved", null, now);
        return {
          reply: { id, state: "retrieved", again: true, text: this.framed(m, { fromTitle: gathered.title }), note: "Handed over to you before; shown again." },
        };
      }
      return { reply: { id, state: m.state, note: "Handed over to you before. It can't be shown again now." } };
    }
    const note = STATE_NOTES[m.state];
    return note ? { reply: { id, state: m.state, note } } : {};
  }

  /**
   * get_replies: the replies to a message the caller's session sent. Non-blocking: reads, hands over what is
   * retrievable, and answers at once. Bounded per (session, message): after PULL_STOP_AFTER answers with nothing new
   * it says to stop; past PULL_MAX_CALLS within PULL_WINDOW_MS it refuses for a while, reading nothing.
   */
  async getReplies(req: { caller: Principal; messageId: unknown }, now = Date.now()): Promise<RepliesResult> {
    const refuse = (reason: string): RepliesResult => ({ replies: [], denied: reason, note: reason });
    const caller = req.caller;
    if (caller?.kind !== "agent-session") return refuse("The caller isn't identified.");
    const place = this.integrations.participation(caller.agent, caller.sessionId);
    if (isUnavailable(place)) return { replies: [], unavailable: true, retryAfterMs: place.retryAfterMs ?? 2000, note: place.reason };
    if (!place.ok) return refuse(place.reason);
    const access = this.deps.access.check(caller, caller.agent);
    if (!access.ok) return refuse(access.reason);
    if (typeof req.messageId !== "string") return refuse(NOT_YOUR_MESSAGE);
    const parent = this.journal.get(req.messageId);
    if (!parent || parent.from.kind !== "agent-session" || sessionKey(parent.from) !== sessionKey(caller)) return refuse(NOT_YOUR_MESSAGE);

    const later = this.integrations.get(caller.agent)?.delivery?.nativeBlocked
      ? "Billing blocks native delivery. Later pull replies wait for collection in this session until content retention expires."
      : "A later reply can arrive as your next message if the session is eligible.";
    const key = `${sessionKey(caller)} ${parent.id}`;
    const poll = this.polls.get(key) ?? { calls: [], empty: 0, listing: "[]" };
    poll.calls = poll.calls.filter((at) => at > now - PULL_WINDOW_MS);
    if (poll.calls.length >= PULL_MAX_CALLS) {
      const retryAfterMs = Math.max(1000, poll.calls[0] + PULL_WINDOW_MS - now);
      return {
        replies: [],
        retryAfterMs,
        stop: true,
        note: "Too many checks for this message. Continue independent work, or end your turn. " + later,
      };
    }
    poll.calls.push(now);
    this.polls.delete(key);
    this.polls.set(key, poll);
    if (this.polls.size > 500) for (const [k, p] of this.polls) if (p.calls.every((at) => at <= now - PULL_WINDOW_MS)) this.polls.delete(k);
    for (const k of this.polls.keys()) {
      if (this.polls.size <= 1000) break;
      this.polls.delete(k); // the least recently used: a hard bound on memory
    }

    // The waiting facts first; then every row is re-read, decided and its text taken in one transaction, so nothing
    // a purge or revocation removes meanwhile is handed over from an older copy.
    const rows = this.journal.repliesTo(parent, LISTED);
    const facts = new Map<string, Gathered | Unavailable>();
    const canPickUp = parent.replyDelivery === "pull";
    if (canPickUp) {
      for (const row of rows) if (row.state === "retrievable" || row.state === "retrieved") facts.set(row.id, await this.gather(row));
    }
    const changed: string[] = [];
    let fresh = 0;
    const replies = this.transaction(() => {
      const out: PulledReply[] = [];
      for (const row of rows) {
        // Gathering eligibility can cross the retention deadline. Recheck under
        // the write lock for each handover, including lost-response recovery.
        const r = this.handOver(row.id, facts.get(row.id), caller, canPickUp, Math.max(now, Date.now()), changed);
        if (r.fresh) fresh++;
        if (r.reply) out.push(r.reply);
      }
      return out;
    });
    for (const id of changed) this.emitState(this.journal.get(id)!);
    const listing = JSON.stringify(replies.map((r) => [r.id, r.state]));
    // Nothing new, and nothing still waiting to be handed over (one that couldn't be checked now isn't "nothing").
    const waiting = canPickUp && replies.some((r) => r.state === "retrievable");
    poll.empty = fresh > 0 || waiting || listing !== poll.listing ? 0 : poll.empty + 1;
    poll.listing = listing;
    const request = { id: parent.id, state: this.journal.get(parent.id)!.state };
    if (poll.empty >= PULL_STOP_AFTER)
      return {
        request,
        replies,
        stop: true,
        note: "Nothing new. Continue independent work, or end your turn. " + later,
      };
    const note =
      fresh > 0
        ? "New replies are handed over above. They won't also arrive as messages."
        : replies.length
          ? "Nothing new since the last check."
          : "No reply yet. Check again at a later point in your work, not in a sleep loop. When you're genuinely blocked, end your turn. " + later;
    return { request, replies, note };
  }

  /**
   * Step 6, outside the transaction. Whatever happens is journaled; nothing is retried. `allowed` is what the decision
   * that accepted the message allowed it between.
   * `more.own`: a sender's own part of the last look (an engine notice), given the folder the recipient is in at that
   * look and asked before the limiters, which may reserve; and what has to be waited for right before it.
   * `more.waited`: it is a reply that waited for get_replies, and whether a limiter held it back meanwhile.
   */
  private async dispatch(
    message: JournalMessage,
    framing: { fromTitle: string | null; fromAgentName?: string },
    allowed: Allowed,
    {
      own,
      waited,
    }: { own?: { beforeLook?: () => Promise<void>; lastLook: (folderNow: FolderNow) => string | undefined }; waited?: { heldBack: boolean } } = {},
  ) {
    const delivery = this.integrations.get(message.to.agent)?.delivery;
    this.dispatching.add(message.id);
    try {
      if (!delivery) {
        this.settleHandoff(message.id, "failed", "refused", { reason: `${message.to.agent} sessions can't receive messages.`, from: ["accepted"] });
        return;
      }
      const framed = this.framed(message, framing);
      // The last look: the limiters decide again by what stands now (a pause, both sessions' projects, a run started
      // or replaced there, its limit), so what the owner changed since the transaction allowed this message is not
      // bypassed. It is asked here, and given to the delivery, because a delivery may wait before its handoff (the
      // billing check, a client's own start-up): one that does asks again after its last wait, so nothing is awaited
      // between the final look and the handoff. Once the handoff has begun, it is finished and counted.
      // `looked`: a look at the recipient's folder came before it (Team), a wait there was none of before. Whether the
      // message may be sent is then asked again too, here and at every later look, by the folders both sessions are in now.
      let late = false;
      const bound = this.limiters.some((limiter) => limiter.bound?.(message.id));
      let beenLooked = bound;
      // One decision of several transactions, the notice's own and each limiter's: what it goes by is asked once, at its
      // start (src/transaction.ts). Asked in between, a limiter could learn what the notice's look was decided without.
      const lastLook = (looked = false) => askedOnce(this.db, () => look(looked));
      const look = (looked: boolean) => {
        beenLooked ||= looked;
        const now = Date.now();
        const textUntil = waited && this.textUntil(message);
        const past = textUntil !== undefined && textUntil <= now;
        if (past && waited?.heldBack) {
          late = true;
          return TEXT_EXPIRED;
        }
        const { folderNow, ...place } = this.placeAgain(message.from, message.to, allowed);
        // Here runs the line between a message that waited for such a look and one that didn't, such as any message with
        // Team off in its recipient's project. Of the latter nothing is asked that wasn't before Team, on purpose: one
        // whose recipient moved or lost its access during the delivery's other waits still goes, unless a run has a say.
        if (beenLooked) {
          const refused = this.refusedNow(message, allowed, folderNow, waited ? "native" : "sent", now);
          if (refused) {
            late = past;
            return refused;
          }
          // Allowed where both sessions are now, as a new message there is: that they moved stops it no more.
          place.moved = () => undefined;
        }
        const reason = own?.lastLook(folderNow);
        if (reason) return reason;
        for (const limiter of this.limiters) {
          const still = limiter.recheck?.({ messageId: message.id, from: message.from, to: message.to, ...place, textUntil, now });
          if (!still || still.ok) continue;
          late = past;
          return still.reason;
        }
        return undefined;
      };
      const stop = (reason: string) =>
        late
          ? this.settleHandoff(message.id, "expired", "refused", { reason: TEXT_EXPIRED, clearText: true, from: ["accepted"] })
          : this.settleHandoff(message.id, "failed", "refused", { reason, from: ["accepted"] });
      const beforeLook = own?.beforeLook;
      if (beforeLook) await beforeLook();
      const stopped = lastLook();
      if (stopped) return stop(stopped);
      // A local queue can still withdraw a prompt. Recheck the original decision without charging a replacement run.
      const beforePrompt = () => {
        if (bound) return lastLook();
        const now = Date.now();
        const place = this.placeAgain(message.from, message.to, allowed);
        return this.invalid({ messageId: message.id, from: message.from, to: message.to, ...place, now })?.reason;
      };
      let result: DispatchResult;
      try {
        result = await delivery.dispatch(
          message.to.sessionId,
          { id: message.id, text: framed },
          { mayWake: false, ...(beforeLook && { beforeLook }), lastLook, beforePrompt },
        );
      } catch (error) {
        result = { state: "uncertain" as const, reason: `Delivery failed partway: ${(error as Error).message}` };
      }
      if (result.state === "queued") this.settleHandoff(message.id, "queued", "queued", { receipt: result.receipt ?? null, from: ["accepted"] });
      else if (result.state === "refused") stop(result.reason);
      else this.settleHandoff(message.id, "uncertain", "uncertain", { reason: result.reason, from: ["accepted"] });
    } finally {
      this.dispatching.delete(message.id);
    }
  }

  /**
   * Why an accepted message may no longer go, or undefined: what the decision that accepted it asked is asked again
   * (`verdictNow`), by what stands now and by the folders both sessions are in now, read without waiting. So it is
   * refused where a new message would be, and in the same words. Three things differ from a new one:
   *   - One that would wait for the owner's approval is refused: it can't be held any more.
   *   - One a project's consent let through goes only on that same consent, not on one the owner gave since.
   *   - A sender whose folder can't be told now keeps its place, as one that has ended does for a waiting reply. A
   *     recipient whose folder can't be told isn't known to be anywhere an agent may write to.
   */
  private refusedNow(message: JournalMessage, allowed: Allowed, folderNow: FolderNow, way: Way, now: number): string | undefined {
    const no = (reason: string, detail: string) => {
      this.audit.record({ kind: "system", component: "messenger" }, "deliver", message.id, "denied", detail, now);
      return reason;
    };
    // The engine's own word to a session comes with a last look of its own.
    if (message.from.kind === "system") return undefined;
    try {
      if (message.from.kind === "agent-session") {
        const access = this.deps.access.check(message.from, message.originIntegration ?? message.from.agent);
        if (!access.ok) return no(access.reason, `identified-sender: ${access.reason}`);
      }
      if (this.exchanges.get(message.exchangeId)?.state === "stopped") return no("The user stopped this exchange.", "exchange-open");
      const recipient = { ok: true as const, session: { ...message.to, title: null, workspace: folderNow() ?? null } };
      const v = this.verdictNow(message, { recipient, workspace: this.senderNow(message.from, allowed) }, way, now);
      if ("unavailable" in v) return no(v.recipient ? RECIPIENT_UNCHECKED : v.unavailable.reason, v.unavailable.reason);
      return v.ok ? undefined : no(v.reason, v.detail);
    } catch (error) {
      return no("Whether it may still be sent couldn't be checked.", (error as Error).message);
    }
  }

  private placementKey(path: string | null) {
    const placement = path && this.deps.projects.contactPlacement(path);
    if (!placement) return null;
    const ref = placement.project;
    const registration = ref?.kind === "folder" ? this.deps.projects.registered().find((r) => r.root === ref.id)?.createdAt : null;
    return JSON.stringify([placement.workspace, ref, registration]);
  }

  private heldPlacement(sender: string, recipient: string | null) {
    const a = this.placementKey(sender),
      b = this.placementKey(recipient);
    return a && b ? JSON.stringify([a, b]) : undefined;
  }

  heldInfo(m: Pick<JournalMessage, "from" | "to" | "id" | "contactInterval">) {
    const a = m.from.kind === "agent-session" ? m.from.agent + ":" + m.from.sessionId : "";
    const b = m.to.agent + ":" + m.to.sessionId;
    const pairApproved = this.deps.projects.pairApproved(a, b);
    const manual = this.deps.projects.manualRevision(a, b);
    return { contactInterval: m.contactInterval ?? m.id, pairApproved, decisionKey: JSON.stringify([m.id, manual, pairApproved]) };
  }

  /**
   * The user allows a held message: the pair is approved (first contact), then the whole pipeline runs again
   * against current state, so a revocation, a removed direction or a stopped exchange since the hold still denies
   * it. Past its expiry it's `expired` and nothing is dispatched.
   */
  async approve(id: string, now = Date.now(), key?: string): Promise<SendResult> {
    const held = this.journal.get(id);
    if (!held) return { id: null, state: "denied", reason: "No such message." };
    if (held.state !== "held") return resultOf(held);
    if (held.expiresAt != null && held.expiresAt <= now) {
      this.expire(held, now);
      return resultOf(this.journal.get(id)!);
    }
    const user = { kind: "user" } as const;
    const expected = key ?? this.heldInfo(held).decisionKey;
    const started = Date.now();

    const recipient = await this.eligibility(held.to);
    // Consent is decided once per pair. A temporary delivery failure keeps the
    // individual hold, and Send this message can retry after recovery.
    let unavailableCheck = recipient && isUnavailable(recipient) ? recipient : null;
    let sender: Eligibility | null = null;
    if (held.from.kind === "agent-session") {
      sender = await this.eligibility({ agent: held.from.agent, sessionId: held.from.sessionId });
      if (sender && isUnavailable(sender)) unavailableCheck ??= sender;
      if (!sender) sender = { ok: false, reason: `${held.from.agent} sessions can't be checked.` };
    }

    if (held.resendOf && held.from.kind === "agent-session" && held.originIntegration && held.originIntegration !== held.from.agent) {
      const admitted = await this.eligibility({ agent: held.originIntegration, sessionId: held.from.sessionId });
      if (admitted && isUnavailable(admitted)) unavailableCheck ??= admitted;
      if (!admitted?.ok) sender = { ok: false, reason: "The admitting integration no longer lists this session." };
    }
    const policy = this.currentPolicy();
    const decided = this.transaction((): Decision => {
      const m = this.journal.get(id)!;
      if (m.state !== "held") return { message: m, changed: false };
      const info = this.heldInfo(m);
      if (info.decisionKey !== expected || (m.expiresAt != null && m.expiresAt <= now + Date.now() - started))
        return { forNow: { id, state: "held", reason: "This decision has changed or expired. Refresh before deciding." } };
      if (m.from.kind === "agent-session") {
        const invalid = this.invalid({
          messageId: id,
          from: m.from,
          to: m.to,
          now,
          where: () => this.deps.projects.whereNow(recipient?.ok ? recipient.session.workspace : undefined),
          whereFrom: () => this.deps.projects.whereNow(sender?.ok ? sender.session.workspace : undefined),
        });
        if (invalid?.forNow) return { forNow: { id, state: "held", reason: invalid.reason } };
        if (invalid) {
          this.journal.setState(id, "denied", { reason: invalid.reason, clearText: true, from: ["held"] }, now);
          this.audit.record(user, "release", id, "denied", invalid.reason, now);
          return { message: this.journal.get(id)!, changed: true };
        }
        const initial: string[] | null = m.contactContext ? JSON.parse(m.contactContext) : null;
        const a = initial && sender?.ok ? this.placementKey(sender.session.workspace) : null;
        const b = initial && recipient?.ok ? this.placementKey(recipient.session.workspace) : null;
        if (initial && ((sender?.ok && !a) || (recipient?.ok && !b))) {
          return {
            forNow: unavailableResult({
              ok: false,
              unavailable: true,
              reason: "Session placement cannot be verified yet. This message is still waiting.",
              retryAfterMs: 3000,
            }),
          };
        }
        if (
          (sender?.ok && (sender.session.agent !== m.from.agent || sender.session.sessionId !== m.from.sessionId || (initial && initial[0] !== a))) ||
          (recipient?.ok && (recipient.session.agent !== m.to.agent || recipient.session.sessionId !== m.to.sessionId || (initial && initial[1] !== b)))
        ) {
          const reason = "Placement changed. No approval recorded. Ask the sender to try again.";
          this.journal.setState(id, "denied", { reason, clearText: true, from: ["held"] }, now);
          this.audit.record(user, "release", id, "denied", reason, now);
          return { message: this.journal.get(id)!, changed: true };
        }
        if (!info.pairApproved) this.deps.projects.approvePair(m.from.agent + ":" + m.from.sessionId, m.to.agent + ":" + m.to.sessionId, now);
      }
      if (unavailableCheck) return { forNow: unavailableResult(unavailableCheck) };
      // Both participants' place, read now: a held message never reaches or comes from a subordinate session; one
      // not classified now stays held (503), unchanged.
      const placed = this.placeNow(m.from, m.to, { sender: sender !== null && !sender.ok, recipient: !recipient?.ok });
      if (placed && isUnavailable(placed.verdict))
        return {
          forNow: unavailableResult(placed.who === "recipient" ? { ...placed.verdict, reason: RECIPIENT_UNCHECKED } : placed.verdict),
        };
      const currentFrom = sender?.ok && m.from.kind === "agent-session" ? { ...m.from, workspace: sender.session.workspace } : m.from;
      const facts = this.facts({ ...m, from: currentFrom }, recipient as DispatchFacts["recipient"], {
        sender: (sender ?? undefined) as DispatchFacts["sender"],
        now,
        policy,
      });
      facts.contact = { purpose: "message", prior: null };
      const unavailable = m.resendOf && (this.exchanges.get(m.exchangeId)?.state !== "open" || this.resendAuthorization(m));
      // A participant refused now is refused as any ineligible sender or recipient is.
      const { facts: judged, verdict: asked } = this.maySend(facts, placed, "sent");
      const verdict =
        unavailable && !placed
          ? { kind: "deny" as const, guard: "resend", reason: "The exchange or sender no longer permits this resend.", detail: null }
          : asked;
      if (verdict.kind === "deny") {
        this.journal.setState(id, "denied", { reason: verdict.reason, clearText: true, from: ["held"] }, now);
        this.audit.record(user, "release", id, "denied", `${verdict.guard}: ${verdict.detail ?? verdict.reason}`, now);
        return { message: this.journal.get(id)!, changed: true };
      }
      if (verdict.kind === "hold") return { message: m, changed: false }; // still waiting on something only the user can give
      const before = this.exchanges.get(m.exchangeId);
      const waits = this.waitForReplyDelivery(m.replyTo, m.to);
      const refused = this.reserveAll(
        { messageId: id, from: m.from, to: m.to, ...this.placeIn(judged), exchangeId: m.exchangeId, policy, now, delivers: !waits },
        () => {
          this.journal.setState(id, waits ? "retrievable" : "accepted", { clearReason: true, from: ["held"] }, now);
          this.recordParticipants(m.exchangeId, m.from, m.to);
          this.audit.record(user, "release", id, "accepted", "explicit pair", now);
        },
      );
      // What the owner can lift (a pause, a run's limit) keeps the message held: the owner's approval isn't spent on
      // a denial, and the same card releases it once the cause is lifted.
      if (refused?.forNow) return { forNow: { id, state: "held", reason: refused.reason } };
      if (refused) {
        this.journal.setState(id, "denied", { reason: refused.reason, clearText: true, from: ["held"] }, now);
        this.audit.record(user, "release", id, "denied", refused.reason, now);
      }
      return {
        message: this.journal.get(id)!,
        changed: true,
        capped: refused ? undefined : this.cappedAfter(m.exchangeId, before),
        allowed: this.allowedBetween(judged),
      };
    });
    if ("forNow" in decided && decided.forNow.unavailable) this.emitState(this.journal.get(id)!);
    const title = sender?.ok ? sender.session.title : null;
    return this.afterDecision(decided, { fromTitle: title });
  }

  /** The user declines a held message. */
  decline(id: string, now = Date.now()): SendResult {
    const reason = "The user declined this message.";
    if (this.journal.setState(id, "denied", { reason, clearText: true, from: ["held"] }, now)) {
      this.audit.record({ kind: "user" }, "release", id, "denied", reason, now);
      this.emitState(this.journal.get(id)!);
    }
    const m = this.journal.get(id);
    return m ? resultOf(m) : { id: null, state: "denied", reason: "No such message." };
  }

  private expire(m: JournalMessage, now: number) {
    const reason = "The user didn't decide before this message expired. It wasn't sent.";
    if (this.journal.setState(m.id, "expired", { reason, clearText: true, from: ["held"] }, now)) {
      this.audit.record({ kind: "system", component: "messenger" }, "expire", m.id, "expired", null, now);
      this.emitState(this.journal.get(m.id)!);
    }
  }

  // ---- exchanges: the user's Stop and Extend ----

  stopExchange(id: string, now = Date.now()): boolean {
    if (!this.exchanges.stop(id, now)) return false;
    this.audit.record({ kind: "user" }, "stop-exchange", id, "stopped", null, now);
    this.emitExchange("stopped", this.exchanges.get(id)!);
    return true;
  }

  extendExchange(id: string, more: number, now = Date.now()): boolean {
    const bound = POLICY_BOUNDS.exchangeBudget.max; // never more than the policy's own upper bound at once
    if (!Number.isInteger(more) || more < 1 || more > bound || !this.exchanges.extend(id, more, now)) return false;
    this.audit.record({ kind: "user" }, "extend-exchange", id, "extended", `+${more}`, now);
    this.emitExchange("extended", this.exchanges.get(id)!);
    return true;
  }

  // ---- the follower ----

  /** Asks a message's delivery for evidence and settles what it can; returns whether it settled. */
  private followOne(m: JournalMessage, now: number): boolean {
    if (this.dispatching.has(m.id)) return false;
    const delivery = this.integrations.get(m.to.agent)?.delivery;
    let seen: Observation;
    try {
      seen = delivery ? delivery.observe(m.to.sessionId, { id: m.id, receipt: m.receipt ?? undefined, sentAt: m.acceptedAt ?? m.createdAt }) : "unknown";
    } catch {
      seen = "unknown";
    }
    const from = [m.state];
    if (seen === "observed") this.settle(m.id, "observed", { from }, now);
    // A definite refusal, also of a message its client had taken: what the limiters reserved for it is given back.
    else if (typeof seen === "object") this.settleHandoff(m.id, "failed", "refused", { reason: seen.failed, from });
    else if (seen === "pending") {
      const limit = delivery?.pendingTimeoutMs;
      const timeout = limit !== undefined && Number.isFinite(limit) && limit > 0 ? Math.min(limit, DAY) : PENDING_TIMEOUT_MS;
      // A held or pull reply may have been created long before this native handoff.
      let waiting = now - m.updatedAt < timeout;
      if (!waiting) {
        try {
          waiting = delivery?.pendingActive?.(m.to.sessionId, m.id, now) === true;
        } catch {} // No positive evidence of an active operation.
      }
      if (waiting) {
        if (m.state !== "accepted") return false;
        this.settle(m.id, "queued", { from }, now);
      } else {
        this.settle(m.id, "uncertain", { reason: "The recipient hasn't confirmed this message in time. It may still arrive.", from }, now);
      }
    } else {
      this.settle(
        m.id,
        "uncertain",
        {
          reason:
            m.state === "accepted"
              ? "Agent Connector stopped while handing this message over, and the recipient shows no sign of it. It may or may not have arrived."
              : "The recipient's evidence of this message is gone. It may or may not have arrived.",
          from,
        },
        now,
      );
    }
    return true;
  }

  /**
   * One pass of the follower: settles in-flight messages by evidence and expires held messages past their time.
   * After a restart, a message still `accepted` (its dispatch never recorded) is looked for, never redispatched.
   * `to`: only what is on its way to this session is asked about, and nothing is expired: for a caller whose next step
   * depends on what its own client has started on, between two passes. `only`: of these messages alone.
   */
  follow(now = Date.now(), to?: { agent: string; sessionId: string }, only?: string[]): number {
    let settled = 0;
    const its = (m: { id: string; to: { agent: string; sessionId: string } }) =>
      !to || (m.to.agent === to.agent && m.to.sessionId === to.sessionId && (!only || only.includes(m.id)));
    if (!to)
      for (const m of this.journal.heldExpired(now)) {
        this.expire(m, now);
        settled++;
      }
    // Only recheck messages already uncertain before this pass. A new uncertainty just had its observation.
    const late = this.journal.uncertainSince(now - UNCERTAIN_WATCH_MS);
    for (const m of this.journal.inFlight()) if (its(m) && this.followOne(m, now)) settled++;
    // Evidence of an uncertain message can still appear (a Codex thread that ran later): upgrade it, never resend.
    // So can its client's definite refusal: then it never arrived, and whatever counted on it learns that. The limiters
    // aren't told: for them a refusal never comes after `uncertain`, and what they hold for it stays held.
    for (const m of late) {
      if (!its(m)) continue;
      const delivery = this.integrations.get(m.to.agent)?.delivery;
      try {
        const seen = delivery?.observe(m.to.sessionId, { id: m.id, receipt: m.receipt ?? undefined, sentAt: m.acceptedAt ?? m.createdAt });
        if (seen === "observed") this.settle(m.id, "observed", { clearReason: true, from: ["uncertain"] }, now);
        else if (typeof seen === "object") this.settle(m.id, "failed", { reason: seen.failed, from: ["uncertain"] }, now);
        else continue;
        settled++;
      } catch {} // try again next pass
    }
    return settled;
  }

  // ---- retention and purge (§7.9) ----

  /** Clears text past the content retention and removes rows past the metadata retention. Run from tidyLedger's schedule. */
  retain(now = Date.now()): { cleared: number; removed: number } {
    const p = this.currentPolicy();
    const textBefore = now - p.contentRetentionDays * DAY;
    const rowsBefore = now - p.metadataRetentionDays * DAY;
    const settledOnly = "state NOT IN ('held', 'accepted', 'retrievable', 'queued')";
    return this.transaction(() => {
      // A request whose reply still waits for get_replies, or can still be shown again, stays: it's checked against it.
      const removed = Number(
        this.db
          .prepare(
            `DELETE FROM agent_messages WHERE created_at < ? AND ${settledOnly}
               AND id NOT IN (SELECT reply_to FROM agent_messages WHERE reply_to IS NOT NULL
                                AND (state = 'retrievable' OR (state = 'retrieved' AND text IS NOT NULL)))`,
          )
          .run(rowsBefore).changes,
      );
      const cleared = Number(
        this.db.prepare(`UPDATE agent_messages SET text = NULL WHERE text IS NOT NULL AND created_at < ? AND ${settledOnly}`).run(textBefore).changes,
      );
      this.db.prepare("DELETE FROM audit_log WHERE at < ?").run(rowsBefore);
      this.db.prepare("DELETE FROM agent_exchanges WHERE updated_at < ? AND id NOT IN (SELECT exchange_id FROM agent_messages)").run(rowsBefore);
      this.db.exec("DELETE FROM agent_exchange_participants WHERE exchange_id NOT IN (SELECT id FROM agent_exchanges)");
      return { cleared, removed };
    });
  }

  /** Purge journal content and retry outstanding channel work, including work from a previous run. */
  purge(now = Date.now()): { cleared: number; pending: number } {
    const held = this.journal.held();
    const waiting = this.journal.retrievable();
    const cleared = this.transaction(() => {
      // Older ledgers can have a retained receipt or prompt after retention cleared the journal text.
      // A target contains no message content and survives even if metadata retention removes the row.
      // Rows written before schema 4 have no accepted_at, even after a handoff.
      this.db.exec(`INSERT OR IGNORE INTO message_purge_cleanup(message_id, agent, session_id)
        SELECT id, to_agent, to_session FROM agent_messages
        WHERE accepted_at IS NOT NULL OR state IN ('accepted', 'queued', 'observed', 'uncertain', 'failed')`);
      for (const m of held) this.journal.setState(m.id, "denied", { reason: "Purged before the user decided.", from: ["held"] }, now);
      for (const m of waiting) this.journal.setState(m.id, "failed", { reason: "Purged before it was retrieved.", from: ["retrievable"] }, now);
      return Number(this.db.prepare("UPDATE agent_messages SET text = NULL WHERE text IS NOT NULL").run().changes);
    });
    for (const m of [...held, ...waiting]) this.emitState(this.journal.get(m.id)!);
    const pending = this.retryCleanup();
    this.audit.record(
      { kind: "user" },
      "purge",
      null,
      pending ? "partial" : "purged",
      `${cleared} journal copies cleared, ${pending} channel cleanups pending`,
      now,
    );
    return { cleared, pending };
  }

  cleanupPending(): number {
    return Number(this.db.prepare("SELECT COUNT(*) AS n FROM message_purge_cleanup").get()!.n);
  }

  retryCleanup(): number {
    const targets = this.db.prepare("SELECT message_id, agent, session_id FROM message_purge_cleanup").all() as Array<{
      message_id: string;
      agent: string;
      session_id: string;
    }>;
    const done = this.db.prepare("DELETE FROM message_purge_cleanup WHERE message_id = ?");
    let pending = 0;
    for (const target of targets) {
      const delivery = this.integrations.get(target.agent)?.delivery;
      // A missing adapter or an outstanding dispatch could still have a local copy.
      if (!delivery || this.dispatching.has(target.message_id)) {
        pending++;
        continue;
      }
      try {
        delivery.purge?.(target.session_id, target.message_id);
      } catch {
        pending++;
        continue;
      }
      done.run(target.message_id);
    }
    return pending;
  }
}
