// What an agent integration can do, as capabilities (docs/stage-7-design.md
// §7.2–§7.3, §7.6). Each agent is one module registering the capabilities it
// actually has; everything else asks the registry instead of naming agents.
// Stage 8 adds capabilities (context injection, capture) here, without
// changing the ones below.
import { randomUUID } from "node:crypto";
import type { Billing, BillingCapability } from "../billing.ts";
import type { AgentSessionPrincipal, Principal } from "./principal.ts";
import type { LiveState, ReplyFooter, SessionView, StopStatus } from "../api-types.ts";
import type { ReplyStatus } from "../claude-channel.ts";
import type { ClaudeProcess } from "../live.ts";
import type { TurnEvidence } from "../turn-records.ts";
import { validIntegrationId } from "../agents/types.ts";
import { guardSessions, type OwnerLookup, participation } from "../session-hierarchy.ts";

/** What the relay and the connection tell the engine about a call. Everything here is asserted, not proven. */
export interface CallContext {
  /** The integration the relay was installed for ("claude", "codex", …). */
  integration: string;
  /** An id the client put in the relay's environment (e.g. Claude Code's CLAUDE_CODE_SESSION_ID). */
  envSessionId?: string;
  /** The MCP call's `_meta`, as the client sent it. */
  meta?: Record<string, unknown>;
  /** The relay's TCP connection to the engine: its own port and the engine's. */
  connection?: { clientPort: number; serverPort: number; readonly destroyed?: boolean };
}

/**
 * A check that couldn't be made now (a lookup timed out or failed, too many checks queued): not a verdict on the
 * session. The current operation is refused (HTTP 503 with Retry-After); nothing is revoked, and it's never
 * reported as an identity mismatch, so the relay doesn't bind again because of it (docs/stage-7-design.md §7.2).
 */
export interface Unavailable {
  ok: false;
  unavailable: true;
  reason: string;
  retryAfterMs?: number;
}

export const isUnavailable = (r: unknown): r is Unavailable => typeof r === "object" && r !== null && (r as Unavailable).unavailable === true;

/** A verdict: the session doesn't qualify (refused at bind; on a call the grant is revoked). */
export interface Refusal {
  ok: false;
  unavailable?: false;
  reason: string;
}

export type Resolution =
  | { ok: true; principal: AgentSessionPrincipal /** what `stillMatches` needs later, e.g. the client's process id */; anchor?: Record<string, unknown> }
  | Refusal
  | Unavailable;

/** Whether a call still belongs to its grant's session: yes, no (an identity mismatch), or couldn't tell now. */
export type MatchResult = boolean | Unavailable;

export interface IdentityResolver {
  /**
   * Establishes who is calling, gathering runtime evidence where the client allows it.
   *
   * The anchor it returns holds only what `stillMatches` needs. It is kept in memory for as long as a grant, and by
   * readiness between a relay's reports (src/messaging/readiness.ts). If the context's `envSessionId` is private
   * for this agent (a launch nonce), the anchor may hold it only as a whole string value, which readiness takes
   * out before keeping the anchor and puts back for a recheck: never as part of a longer string, and never in a
   * form it could be recovered from.
   */
  resolve(context: CallContext): Promise<Resolution>;
  /**
   * Whether a call's context still belongs to the session a grant was issued for (run on every call). `false` is a
   * mismatch (the grant is revoked); Unavailable means it couldn't be told now (nothing is revoked).
   */
  stillMatches(principal: AgentSessionPrincipal, anchor: Record<string, unknown> | undefined, context: CallContext): MatchResult | Promise<MatchResult>;
  /**
   * The key under which a relay keeps one grant per session (multi-session clients key by the call's own session).
   * It is given back to the relay and kept with the grant, so it names a session or a constant, never a private
   * value. For a context with no call `_meta` (a relay's own report) it is the key of the one session that relay
   * could serve, or a key no call has.
   */
  grantContextKey(context: CallContext): string;
  /** Opt in to pairing a specific live grant with the owner. Additional identity check after stillMatches. */
  acceptsSessionBinding?(principal: AgentSessionPrincipal, context: CallContext, anchor?: Record<string, unknown>): boolean | Promise<boolean>;
}

/** One session as messaging sees it. */
export interface SessionInfo {
  agent: string;
  sessionId: string;
  title: string | null;
  /** The session's own folder, as the agent recorded it (canonicalized where it's compared: §7.3). */
  workspace: string | null;
}

export type Eligibility = { ok: true; session: SessionInfo } | Refusal | Unavailable;

/**
 * Which of an agent's sessions messaging may see and use (docs/stage-7-design.md §7.2, §7.3). The agent's own
 * visibility rules live here (Codex: no reviewer threads, archived chats or untouched imported copies), so
 * nothing else decides them. An integration without one has no session that may bind or call.
 */
export interface SessionSource {
  /**
   * Whether the session exists, is visible and is live now: checked when a relay binds and again on every call.
   * A Refusal revokes the grant; Unavailable (the evidence couldn't be had now) refuses only this operation.
   * Presence (the session list) doesn't depend on it. Evidence may be cached by the source, decisions never.
   * For a bound caller, compare any process identity in the anchor with this same eligibility observation.
   */
  eligibility(sessionId: string, anchor?: Readonly<Record<string, unknown>>): Eligibility | Promise<Eligibility>;
  /**
   * The folder the session works in now, read without waiting: null when it has none, undefined when that can't be
   * told now. For the last look before a handoff, which can't wait for `eligibility`. It decides nothing about
   * access. A source whose sessions never change folder leaves it out: the folder `eligibility` gave still holds.
   */
  folderNow?(sessionId: string): string | null | undefined;
  /**
   * Whether the session is one this source would find eligible now, read without waiting: its folder where it is
   * (null: it has none), false where it is closed, gone or not a session the source admits, undefined where that
   * can't be told from what is known now. The same evidence `eligibility` goes by, never weaker. For a decision made
   * inside a write, which can wait for nothing (a standby given a run: WorkClaims.designate). A source that can't
   * say without waiting leaves it out, and such a decision is then not made for its sessions.
   */
  openNow?(sessionId: string): { workspace: string | null } | false | undefined;
  /**
   * Looks up afresh, and waits for it, whatever `openNow` reads for the session, so that its next answer is of now
   * and not of an earlier check. Asked as one of the last things before the write that decides on `openNow`. A
   * source whose `openNow` reads nothing kept from earlier leaves it out.
   */
  lookAgain?(sessionId: string): Promise<void>;
  /** The sessions eligible now (visible and live), for the session view; an agent without it lists none. */
  list?(): SessionInfo[] | Promise<SessionInfo[]>;
}

export type DispatchResult = { state: "queued"; receipt?: string } | { state: "refused"; reason: string } | { state: "uncertain"; reason: string };
/** `failed` is a definite refusal: the client says it did not run the message. Anything less certain is `unknown`. */
export type Observation = "observed" | "pending" | { failed: string } | "unknown";

export interface Delivery {
  /** Current refusal for new native turns only. Collection of existing replies remains independent. */
  nativeBlocked?: string;
  /** The longest message this client takes; checked before anything is journaled. */
  maxChars?: number;
  /**
   * Whether the session can take a message now, and whether that would need waking it. `message`: the one asked about,
   * by its journal id, once it has one. A delivery that has already taken the session for that message (it is checking
   * usage for it, say) doesn't count that against it.
   */
  availability(
    sessionId: string,
    request?: { from: Principal; text?: unknown; message?: string },
  ): { ok: true; needsWake: boolean } | { ok: false; reason: string };
  /** True when an active session can take a direct reply through the journal after this turn. */
  deferReply?(sessionId: string): boolean;
  /**
   * Hands over one message under its journal id. The engine never retries it on its own.
   *
   * `lastLook` is the engine's final check (a pause or a run's limit, as they stand now): it answers a reason to
   * refuse now, or nothing. The engine asks it before calling. Every delivery that waits for anything before the
   * message leaves for the client (a client's own start-up or usage check, or a wrapper's billing check) asks again
   * after its last wait and before it reserves or spends anything of its own, with nothing awaited from there to the
   * handoff, and refuses with the reason given. One that hands over without waiting has nothing to ask again.
   * `looked`: said by the billing check when it also waited for a look at the session's folder (beforeHandoff). From
   * then on the last look asks again whether the message may be sent too, by the folders both sessions are in now.
   *
   * `beforeLook`, where it is given, reads what that check goes by and can only be waited for (whether the session is
   * in a turn, by its client's own word). So it is the last of the waits: awaited right before each `lastLook`.
   */
  dispatch(
    sessionId: string,
    message: { id: string; text: string },
    opts: {
      mayWake: false;
      billingId?: string;
      beforeLook?: () => Promise<void>;
      lastLook?: (looked?: boolean) => string | undefined;
      /** If a prompt waits in the engine's queue, check again at actual submission. A reason cancels it. */
      beforePrompt?: () => string | undefined;
    },
  ): Promise<DispatchResult>;
  /** Evidence from the recipient's runtime that the message reached its conversation (never text matching). */
  observe(sessionId: string, message: { id: string; receipt?: string; sentAt: number }): Observation;
  /** How long a pending observation alone can keep a handoff in flight. Defaults to one hour, capped at one day. */
  pendingTimeoutMs?: number;
  /** Fresh evidence that an overdue handoff is still waiting on a live operation. A queue receipt alone is insufficient. */
  pendingActive?(sessionId: string, id: string, now: number): boolean;
  /** How this client names Agent Connector's send_message tool, for the reply line (§7.10); default "send_message". */
  replyTool?: string;
  /** For a delivery that keeps prompt files: removes its copies of these messages' text (the user's purge, §7.9). */
  purge?(sessionId: string, messageId: string): void;
  /**
   * Whether the session is in the middle of a turn now, from its runtime's own state; "unknown" when that can't be
   * told. A delivery that implements it lets its agent ask for pull replies (docs/pull-replies-design.md): a reply
   * then waits for get_replies while the turn runs, and goes natively once the turn is over. `message`: as for
   * `availability`, a message this delivery is itself handing over now, which is no turn yet.
   */
  turnActive?(sessionId: string, message?: string): boolean | "unknown" | Promise<boolean | "unknown">;
}

/**
 * Stopping the turn a session is running, for the user (the workbench's Stop button). Agents that can't be
 * stopped from outside simply don't offer it. Never used on an agent's behalf.
 */
export interface Interrupt {
  /** Whether a stop can be asked for this session now. */
  availability(sessionId: string): { ok: true } | { ok: false; reason: string };
  request(sessionId: string): Promise<{ id: string } | { error: string }>;
  status(sessionId: string, id: string): StopStatus | undefined;
}

export type { StopStatus } from "../api-types.ts";

/** What the ledger holds of a session's log: the time of its last line. */
export type SessionLog = (sessionId: string) => { at: number | null } | undefined;

export interface AgentIntegration {
  billing?: BillingCapability;
  id: string;
  /** The agent as the user knows it ("Codex"), shown to recipients; defaults to the id. */
  name?: string;
  identity?: IdentityResolver;
  /** Optional, independently reviewed recipient for ordinary project trust.
   * Change the stable profile whenever the recipient boundary changes. The
   * verifier runs on each call, after acceptsSessionBinding, before admission. */
  projectTrust?: {
    profile: string;
    recipient: string;
    verify(principal: AgentSessionPrincipal, context: CallContext, anchor?: Record<string, unknown>): boolean | Promise<boolean>;
  };
  sessions?: SessionSource;
  delivery?: Delivery;
  replies?: WorkbenchReplies;
  workbench?: WorkbenchSessionSource;
  interrupt?: Interrupt;
  /**
   * What the session's runtime shows now, for a turn whose log never marked its end (src/turn-records.ts). "gone"
   * only when its process or thread is known to be no longer there: a turn is marked interrupted on that alone.
   * `turnAt`: when that turn began. What a client left behind of a process counts only for a turn that began in it.
   * `readAt`: when this engine run read that turn's start, by performance.now(), if it did. The computer's clock can be
   * set in between, and this one can't.
   * An integration without it has no turn closed on evidence. Every agent whose log the engine reads has it
   * (test/turn-records.test.ts holds that). The others need none: no turn marks of theirs are read, so they have no
   * turn records to close.
   */
  turnEvidence?(sessionId: string, turnAt: number, readAt?: number): TurnEvidence | Promise<TurnEvidence>;
  /**
   * Its sessions may be shown to the session that leads a project's Team (team_overview, src/organize.ts): which there
   * are, what they say they are for, and what they reported. Desktop-only metadata requires a separate, explicit Team opt-in.
   */
  teamOverview?: true | ((sessionId: string) => boolean);
  /** The tools this integration may use, by name. Default-deny: omitted or empty enables none. */
  tools?: readonly string[];
  /** Optional owner decision on the actual relay request. The synchronous final check still applies. */
  requestCall?(sessionId: string, call: { tool: string; args: Record<string, unknown>; idempotencyKey: string }, signal: AbortSignal): Promise<boolean>;
  /**
   * A last check of one admitted call, just before its tool runs: why it is refused, or undefined to go on. For a
   * client whose calls the owner approves one by one. It can only refuse. A retry carries the same idempotency key.
   */
  refuseCall?(sessionId: string, call: { tool: string; args: Record<string, unknown>; idempotencyKey: string }): string | undefined;
}

export type ReplyReceipt = (id?: string, uncertain?: boolean) => void;
export type ReplyCheck = (() => string | undefined) & { record?: () => ReplyReceipt | undefined };

/** The authenticated user's raw replies. A check-in also counts as live presence; a wakeable queue doesn't. */
export interface WorkbenchReplies {
  /** Exact, explicit statement required on the same desktop-only request. */
  ownerStatement?: string;
  /** The optional owner check expires with this desktop-only request. */
  send(
    sessionId: string,
    text: string,
    billingId?: string,
    ownerCurrent?: ((sessionId: string) => boolean) & { readonly attestation?: string },
    /** An owner message conditional on the same leader. Recheck after waits and in any local queue. */
    beforePrompt?: ReplyCheck,
  ): { id: string } | { error: string; uncertain?: boolean } | Promise<{ id: string } | { error: string; uncertain?: boolean }>;
  status(sessionId: string, id: string): ReplyStatus | undefined;
  /** As `status`, but throws when what is there can't be read now: so nothing at all means that the channel doesn't know the reply. */
  read?(sessionId: string, id: string): ReplyStatus | undefined;
  checkedIn?(): Set<string>;
  canQueue?(): boolean;
  tidy?(): void;
}

/** Workbench discovery and presentation are independent of the live sessions admitted by messaging. */
export interface WorkbenchSessionSource {
  /** Only the desktop app may view or operate sessions from this source. */
  desktopOnly?: boolean;
  /** Interactive desktop owner only. Never a tool or a message destination. */
  nativeStart?: import("../native-start.ts").NativeStart;
  /** Snapshot any external visibility evidence once per query. */
  visibility?(): (id: string, file: string | null, used: boolean) => boolean;
  /** Integrations observing a busy process directly can date it independently of transcript writes. */
  runningObservedAt?(id: string, live: Map<string, ClaudeProcess>): number | undefined;
  state?(id: string, file: string | null, updatedAt: number, live: Map<string, ClaudeProcess>, client?: string | null): LiveState | undefined;
  list?(limit: number, id?: string): SessionView[];
  conversation?(sessionId: string, limit: number): import("../agents/types.ts").ConversationItem[] | null;
  /** A history reader without native or published Run Plan records. */
  supportsPlan?: false;
  ledgerUsage?: boolean;
  footer?(session: SessionView): ReplyFooter | undefined;
}

/** Whether an integration declared a tool. The only place declarations are read; a missing declaration allows nothing. */
export function toolAllowed(integration: AgentIntegration | undefined, name: string): boolean {
  return integration?.tools?.includes(name) ?? false;
}

/**
 * The integrations the engine knows, registered at start (src/main.ts). Given the ledger's session owners, every
 * session source is guarded so no subordinate agent session takes part in messaging (src/session-hierarchy.ts),
 * whatever the integration's own source says.
 */
export class Integrations {
  private readonly byId = new Map<string, AgentIntegration>();
  private readonly ownerOf?: OwnerLookup;
  /** Each integration as handed out: the integration itself, except that its session source is always guarded. */
  private readonly views = new WeakMap<AgentIntegration, AgentIntegration>();
  private readonly guarded = new WeakMap<SessionSource, SessionSource>();
  /** How often each id was enrolled as one that can leave again, and a name for this registry's own life. */
  private readonly enrolments = new Map<string, number>();
  private readonly started = randomUUID();

  /**
   * What everything handed over to a session waits for first: an agent's message, a wake-up, the owner's reply. It is
   * asked after every other wait of the billing guard and right before the last look, and answers undefined, at once,
   * where there is nothing to wait for. Set by the engine's wiring (src/compose.ts) for Team; it never refuses.
   */
  beforeHandoff?: (agent: string, sessionId: string) => Promise<unknown> | undefined;

  /**
   * Told of a reply the owner wrote in the app before it is handed over to a session: it has no record in the journal,
   * and an engine that stops right after the handoff would have none of it. What this returns is told what became of
   * it: its channel's id, or nothing where it wasn't taken. Set by the engine's wiring for Team.
   */
  replying?: (agent: string, sessionId: string) => ReplyReceipt | undefined;
  /**
   * Told of every integration as it registers, one that can leave again included, before it is registered. Where
   * this throws, the registration does too and nothing is registered. Set by the engine's wiring.
   */
  registered?: (integration: AgentIntegration) => void;

  private readonly billing?: Billing;
  constructor(options: { ownerOf?: OwnerLookup; billing?: Billing } = {}) {
    this.billing = options.billing;
    this.ownerOf = options.ownerOf;
  }

  register(integration: AgentIntegration): this {
    if (!validIntegrationId(integration.id)) throw new Error("Invalid integration id.");
    if (this.byId.has(integration.id)) throw new Error(`Integration ${integration.id} is registered twice.`);
    // Before it is handed out to anyone: where this throws, nothing is registered, and the caller has nothing to release.
    this.registered?.(integration);
    this.byId.set(
      integration.id,
      this.billing?.guard(
        integration,
        (session) => this.beforeHandoff?.(integration.id, session),
        (session) => this.replying?.(integration.id, session),
      ) ?? integration,
    );
    return this;
  }

  get checksBilling(): boolean {
    return this.billing !== undefined;
  }

  /**
   * Registers an integration that can leave again (a launched session: a failed handshake, a closed session), and
   * returns what removes this exact registration. It compares what the registry stored, not the object passed in,
   * so it still holds when registration wraps the integration; a later registration under the same id is left alone.
   */
  enroll(integration: AgentIntegration): () => void {
    this.register(integration);
    this.enrolments.set(integration.id, (this.enrolments.get(integration.id) ?? 0) + 1);
    const stored = this.byId.get(integration.id);
    return () => {
      if (this.byId.get(integration.id) === stored) this.byId.delete(integration.id);
    };
  }

  /**
   * Which registration serves an integration's sessions now, or null where none does. An integration registered for
   * the engine's whole life answers "". One that can leave again answers a name that is new at each enrolment and in
   * each engine: the same id enrolled again is another channel, and what was held for the earlier one isn't for it
   * (src/team-recipient.ts).
   */
  registration(id: string): string | null {
    if (!this.byId.has(id)) return null;
    const enrolled = this.enrolments.get(id);
    return enrolled === undefined ? "" : `${this.started}:${enrolled}`;
  }

  /** Whether this registry checks session owners: the engine refuses to start messaging without it (src/compose.ts). */
  get checksOwnership(): boolean {
    return this.ownerOf !== undefined;
  }

  /**
   * Whether the session may take part in agent messaging as far as the hierarchy goes, read now: a subordinate
   * session is refused; one not yet classified (or a failed lookup) is Unavailable. Without an owner lookup (test
   * fixtures), every session may.
   */
  participation(agent: string, sessionId: string): { ok: true } | Refusal | Unavailable {
    return this.ownerOf ? participation(this.ownerOf, agent, sessionId) : { ok: true };
  }

  private guard(agent: string, source: SessionSource, ownerOf: OwnerLookup): SessionSource {
    let g = this.guarded.get(source);
    if (!g) this.guarded.set(source, (g = guardSessions(agent, source, ownerOf)));
    return g;
  }

  /** Read through to the integration on every access, so a source swapped in later is guarded too. */
  private view(integration: AgentIntegration): AgentIntegration {
    const ownerOf = this.ownerOf;
    if (!ownerOf) return integration;
    let view = this.views.get(integration);
    if (!view) {
      view = new Proxy(integration, {
        get: (target, key) => (key === "sessions" && target.sessions ? this.guard(target.id, target.sessions, ownerOf) : Reflect.get(target, key)),
      });
      this.views.set(integration, view);
    }
    return view;
  }

  get(id: string): AgentIntegration | undefined {
    const integration = this.byId.get(id);
    return integration && this.view(integration);
  }

  all(): AgentIntegration[] {
    return [...this.byId.values()].map((i) => this.view(i));
  }
}
