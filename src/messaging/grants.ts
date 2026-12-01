// Grants: what a bound relay presents on every call (docs/stage-7-design.md
// §7.2). A grant is an opaque random token, bound to one integration, one
// session and one relay instance, scoped to the agent tools, with an idle and
// an absolute expiry. Grants live in memory only: an engine restart revokes
// them all, and relays bind again.
import { randomBytes } from "node:crypto";
import type { AgentSessionPrincipal } from "./principal.ts";
import { sessionKey } from "./principal.ts";

export const GRANT_IDLE_MS = 10 * 60_000;
export const GRANT_LIFETIME_MS = 8 * 60 * 60_000;

export interface Grant {
  token: string;
  integration: string;
  relayId: string;
  /** Which calls it covers, as the identity resolver keys them (one per session for multi-session clients). */
  contextKey: string;
  principal: AgentSessionPrincipal;
  /** What the identity resolver needs to check later calls (e.g. the client's process id). */
  anchor?: Record<string, unknown>;
  issuedAt: number;
  usedAt: number;
}

export class Grants {
  private readonly byToken = new Map<string, Grant>();
  private readonly idleMs: number;
  private readonly lifetimeMs: number;

  constructor(idleMs = GRANT_IDLE_MS, lifetimeMs = GRANT_LIFETIME_MS) {
    this.idleMs = idleMs;
    this.lifetimeMs = lifetimeMs;
  }

  issue(integration: string, relayId: string, contextKey: string, principal: AgentSessionPrincipal, anchor?: Record<string, unknown>, now = Date.now()): Grant {
    const grant: Grant = { token: randomBytes(24).toString("hex"), integration, relayId, contextKey, principal, anchor, issuedAt: now, usedAt: now };
    this.byToken.set(grant.token, grant);
    return grant;
  }

  /** The live grant for this token, its use recorded; undefined when unknown or expired (an expired one is removed). */
  use(token: string | undefined, now = Date.now()): Grant | undefined {
    if (!token) return undefined;
    const grant = this.byToken.get(token);
    if (!grant) return undefined;
    if (now - grant.usedAt > this.idleMs || now - grant.issuedAt > this.lifetimeMs) {
      this.byToken.delete(token);
      return undefined;
    }
    grant.usedAt = now;
    return grant;
  }

  /**
   * Among the grants a relay presented, the live one for this relay and call context, its use recorded.
   * Grants of other relays or contexts are ignored (not used, not revoked).
   */
  pick(tokens: string[], relayId: string, contextKey: string, now = Date.now()): Grant | undefined {
    for (const token of tokens) {
      const grant = this.byToken.get(token);
      if (grant && grant.relayId === relayId && grant.contextKey === contextKey) return this.use(token, now);
    }
    return undefined;
  }

  revoke(token: string): void {
    this.byToken.delete(token);
  }

  /** Revokes every grant of one session ("<agent>:<id>"); returns how many. */
  revokeSession(key: string): number {
    let n = 0;
    for (const [token, grant] of this.byToken) {
      if (sessionKey(grant.principal) === key) {
        this.byToken.delete(token);
        n++;
      }
    }
    return n;
  }

  revokeAll(): void {
    this.byToken.clear();
  }

  get size(): number {
    return this.byToken.size;
  }
}
