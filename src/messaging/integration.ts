// What an agent integration can do, as capabilities (docs/stage-7-design.md
// §7.2–§7.3, §7.6). Each agent is one module registering the capabilities it
// actually has; everything else asks the registry instead of naming agents.
// Stage 8 adds capabilities (context injection, capture) here, without
// changing the ones below.
import type { AgentSessionPrincipal } from "./principal.ts";

/** What the relay and the connection tell the engine about a call. Everything here is asserted, not proven. */
export interface CallContext {
  /** The integration the relay was installed for ("claude", "codex", …). */
  integration: string;
  /** An id the client put in the relay's environment (e.g. Claude Code's CLAUDE_CODE_SESSION_ID). */
  envSessionId?: string;
  /** The MCP call's `_meta`, as the client sent it. */
  meta?: Record<string, unknown>;
  /** The relay's TCP connection to the engine: its own port and the engine's. */
  connection?: { clientPort: number; serverPort: number };
}

export type Resolution =
  | { ok: true; principal: AgentSessionPrincipal /** what `stillMatches` needs later, e.g. the client's process id */; anchor?: Record<string, unknown> }
  | { ok: false; reason: string };

export interface IdentityResolver {
  /** Establishes who is calling, gathering runtime evidence where the client allows it. */
  resolve(context: CallContext): Promise<Resolution>;
  /** Whether a call's context still belongs to the session a grant was issued for (cheap; run on every call). */
  stillMatches(principal: AgentSessionPrincipal, anchor: Record<string, unknown> | undefined, context: CallContext): boolean;
  /** The key under which a relay keeps one grant per session (multi-session clients key by the call's own session). */
  grantContextKey(context: CallContext): string;
}

export type DispatchResult = { state: "queued"; receipt?: string } | { state: "refused"; reason: string } | { state: "uncertain"; reason: string };
export type Observation = "observed" | "pending" | { failed: string } | "unknown";

export interface Delivery {
  /** The longest message this client takes; checked before anything is journaled. */
  maxChars?: number;
  /** Whether the session can take a message now, and whether that would need waking it. */
  availability(sessionId: string): { ok: true; needsWake: boolean } | { ok: false; reason: string };
  /** Hands over one message under its journal id. The engine never retries it on its own. */
  dispatch(sessionId: string, message: { id: string; text: string }, opts: { mayWake: false }): Promise<DispatchResult>;
  /** Evidence from the recipient's runtime that the message reached its conversation (never text matching). */
  observe(sessionId: string, message: { id: string; receipt?: string; sentAt: number }): Observation;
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

export interface StopStatus {
  state: "waiting" | "stopped" | "refused";
  reason?: string;
  /** Set when the agent now refuses messages from Agent Connector until the user acts in it; `note` says how. */
  holdsInput?: boolean;
  note?: string;
}

export interface AgentIntegration {
  id: string;
  identity?: IdentityResolver;
  delivery?: Delivery;
  interrupt?: Interrupt;
}

/** The integrations the engine knows, registered at start (src/main.ts). */
export class Integrations {
  private readonly byId = new Map<string, AgentIntegration>();

  register(integration: AgentIntegration): this {
    if (this.byId.has(integration.id)) throw new Error(`Integration ${integration.id} is registered twice.`);
    this.byId.set(integration.id, integration);
    return this;
  }

  get(id: string): AgentIntegration | undefined {
    return this.byId.get(id);
  }

  all(): AgentIntegration[] {
    return [...this.byId.values()];
  }
}
