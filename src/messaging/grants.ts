// Grants: what a bound relay presents on every call (docs/stage-7-design.md
// §7.2). A grant is an opaque random token, bound to one integration, one
// session and one relay instance, scoped to the agent tools, with an idle and
// an absolute expiry. Grants live in memory only: an engine restart revokes
// them all, and relays bind again.
//
// This file is the one home for the grant lifecycle's numbers: expiry, the
// caps on live grants, the binding rate and how many tokens a call presents.
// Storage is bounded and swept on a timer, so an abandoned grant doesn't stay
// until the engine restarts. A relay holds one grant per call context.
import { randomBytes } from "node:crypto";
import type { AgentSessionPrincipal, TrustLevel } from "./principal.ts";
import { sessionKey } from "./principal.ts";

export const GRANT_IDLE_MS = 10 * 60_000;
export const GRANT_LIFETIME_MS = 8 * 60 * 60_000;
/** How often expired grants are swept (src/main.ts runs the timer). */
export const GRANT_SWEEP_MS = 60_000;

/** Live grants at most per scope (approved 2026-12-02; initial defaults, not fixed by the architecture). */
export interface GrantLimits {
  global: number;
  perIntegration: number;
  perRelay: number;
  perSession: number;
}
export const GRANT_LIMITS: GrantLimits = { global: 512, perIntegration: 128, perRelay: 64, perSession: 2 };

/**
 * A grant unused this long may be evicted to make room under a cap; one used more recently never is (nor one with
 * a call in flight). Without a candidate the bind is refused with a time to retry, rather than ending a grant in
 * use and starting a cycle of rebinding.
 */
export const GRANT_EVICTABLE_AFTER_MS = 60_000;

/** The most grant tokens a relay presents and the engine reads: the relay's cap, so every grant it holds is seen. */
export const MAX_PRESENTED_GRANTS = GRANT_LIMITS.perRelay;

/** A token bucket: `perMinute` sustained, up to `burst` at once. */
export interface Rate {
  perMinute: number;
  burst: number;
}
/** Binds per scope, checked before any identity lookup (approved 2026-12-02). No per-session level: the session isn't known yet. */
export interface BindRates {
  global: Rate;
  perIntegration: Rate;
  perRelay: Rate;
}
export const BIND_RATES: BindRates = {
  global: { perMinute: 240, burst: 128 },
  perIntegration: { perMinute: 120, burst: 64 },
  // A relay's burst equals its grant cap: one serving 64 sessions rebinds them all after an engine restart.
  perRelay: { perMinute: 60, burst: 64 },
};

let identityChecks = 0;
/**
 * A number for one identity check that succeeded, larger for each later one. Readiness orders a session's evidence
 * by it (src/messaging/readiness.ts): by which check succeeded last, whatever the clock says and whenever a grant was
 * last presented.
 */
export const nextIdentityCheck = (): number => ++identityChecks;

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
  /** Tool calls running under it now: such a grant is never evicted or swept. */
  inFlight: number;
  /** Replaced by a newer grant for the same relay and context; removed when its last call ends. */
  retired: boolean;
  /**
   * The last tool call that ran to its end and was answered under this grant. Evidence that the session's tools worked
   * (src/messaging/readiness.ts): it ends with the grant, and nothing reads it to decide what a call may do.
   */
  worked?: { at: number; tool: string };
  /**
   * The last identity check that succeeded for this grant: its issue, or a call's own recheck. Presenting a grant
   * is not one. For readiness only.
   */
  verified?: { seq: number; at: number };
  /**
   * The check (in nextIdentityCheck order) by which this grant's relay was tied to another session. Until the grant
   * is verified again after it, the grant is evidence of nothing in readiness. It changes nothing about what the
   * grant allows: a call under it is decided as ever.
   */
  supersededBy?: number;
}

/**
 * A grant as readiness reads it: no token, nothing that can be used to call, and no context key or anchor, which a
 * resolver may have built from a private value.
 */
export type GrantEvidence = Pick<Grant, "integration" | "relayId" | "principal" | "issuedAt" | "worked"> & { verifiedAt: number };

export interface GrantsOptions {
  idleMs?: number;
  lifetimeMs?: number;
  limits?: GrantLimits;
  evictableAfterMs?: number;
}

/** A refusal is "capacity" (every cap's grants in use: retry later) or "reset" (agent access was reset meanwhile). */
export type IssueResult = { ok: true; grant: Grant } | { ok: false; kind: "capacity" | "reset"; reason: string; retryAfterMs: number };

export class Grants {
  private readonly byToken = new Map<string, Grant>();
  private readonly idleMs: number;
  private readonly lifetimeMs: number;
  private readonly limits: GrantLimits;
  private readonly evictableAfterMs: number;
  /** Bumped by revokeAll: a bind that started before it may not issue after it. */
  private generation = 0;

  constructor({
    idleMs = GRANT_IDLE_MS,
    lifetimeMs = GRANT_LIFETIME_MS,
    limits = GRANT_LIMITS,
    evictableAfterMs = GRANT_EVICTABLE_AFTER_MS,
  }: GrantsOptions = {}) {
    this.idleMs = idleMs;
    this.lifetimeMs = lifetimeMs;
    this.limits = limits;
    this.evictableAfterMs = evictableAfterMs;
  }

  /** When a grant ends unless it's used again: the earlier of its idle and its absolute expiry. */
  expiresAt(grant: Grant): number {
    return Math.min(grant.usedAt + this.idleMs, grant.issuedAt + this.lifetimeMs);
  }

  /** Taken when a bind starts; `issue` refuses if every grant was revoked since (an agent-access reset). */
  get epoch(): number {
    return this.generation;
  }

  /**
   * A grant for this relay and context: the one it holds when nothing changed, otherwise a new one replacing it (so
   * binding again never piles grants up). Each cap
   * (session, relay, integration, global) makes room first from expired grants, then from grants idle past the
   * eviction threshold with no call in flight, least recently used first. If a cap still has no room, nothing is
   * evicted and the bind is refused with the time until a grant becomes evictable.
   */
  issue(
    integration: string,
    relayId: string,
    contextKey: string,
    principal: AgentSessionPrincipal,
    anchor?: Record<string, unknown>,
    now = Date.now(),
    epoch = this.generation,
  ): IssueResult {
    if (epoch !== this.generation) return { ok: false, kind: "reset", reason: "Agent access was reset during the binding: bind again.", retryAfterMs: 1000 };
    this.sweep(now);
    const session = sessionKey(principal);
    const current = [...this.byToken.values()].filter((g) => !g.retired && g.relayId === relayId && g.contextKey === contextKey);
    // Binding is idempotent: the same relay and context, resolved to the same session and anchor, get the grant
    // they hold. (Concurrent calls of a new context each bind; replacing would end the grant another just got.)
    const same = current.find(
      (g) => now < this.expiresAt(g) && JSON.stringify([g.principal, g.anchor ?? null]) === JSON.stringify([principal, anchor ?? null]),
    );
    if (same) {
      same.usedAt = now;
      same.verified = { seq: nextIdentityCheck(), at: now };
      return { ok: true, grant: same };
    }
    const leaving = new Set<Grant>(current);
    const scopes: Array<[(g: Grant) => boolean, number]> = [
      [(g) => sessionKey(g.principal) === session, this.limits.perSession],
      [(g) => g.relayId === relayId, this.limits.perRelay],
      [(g) => g.integration === integration, this.limits.perIntegration],
      [() => true, this.limits.global],
    ];
    let wait = 0;
    for (const [inScope, cap] of scopes) {
      const live = [...this.byToken.values()].filter((g) => !g.retired && !leaving.has(g) && inScope(g));
      let excess = live.length + 1 - cap;
      if (excess <= 0) continue;
      const candidates = live.filter((g) => g.inFlight === 0 && now - g.usedAt >= this.evictableAfterMs).sort((a, b) => a.usedAt - b.usedAt);
      for (const g of candidates) {
        if (excess <= 0) break;
        leaving.add(g);
        excess--;
      }
      if (excess > 0) {
        const idle = live.filter((g) => g.inFlight === 0).map((g) => g.usedAt + this.evictableAfterMs - now);
        wait = Math.max(wait, 1000, Math.min(this.evictableAfterMs, ...idle));
      }
    }
    // Nothing is evicted unless every cap has room.
    if (wait > 0) return { ok: false, kind: "capacity", reason: "Too many live grants: try again shortly.", retryAfterMs: wait };
    for (const g of leaving) this.end(g);
    const grant: Grant = {
      token: randomBytes(24).toString("hex"),
      integration,
      relayId,
      contextKey,
      principal,
      anchor,
      issuedAt: now,
      usedAt: now,
      inFlight: 0,
      retired: false,
      verified: { seq: nextIdentityCheck(), at: now },
    };
    this.byToken.set(grant.token, grant);
    return { ok: true, grant };
  }

  /** Ends a grant now, or, with calls in flight, retires it until they finish. */
  private end(g: Grant) {
    if (g.inFlight > 0) g.retired = true;
    else this.byToken.delete(g.token);
  }

  /** Runs `work` as a call in flight under `grant`: it isn't evicted or swept meanwhile. */
  async track<T>(grant: Grant, work: () => Promise<T>): Promise<T> {
    grant.inFlight++;
    try {
      return await work();
    } finally {
      grant.inFlight--;
      if (grant.retired && grant.inFlight === 0) this.byToken.delete(grant.token);
    }
  }

  /** Removes every expired grant with no call in flight; returns how many. Run on a timer (GRANT_SWEEP_MS). */
  sweep(now = Date.now()): number {
    return this.revokeWhere((g) => g.inFlight === 0 && now >= this.expiresAt(g));
  }

  /** The live grant for this token, its use recorded; undefined when unknown, retired or expired. */
  use(token: string | undefined, now = Date.now()): Grant | undefined {
    if (!token) return undefined;
    const grant = this.byToken.get(token);
    if (!grant || grant.retired) return undefined;
    if (now >= this.expiresAt(grant)) {
      if (grant.inFlight === 0) this.byToken.delete(token);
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
      if (grant && !grant.retired && grant.relayId === relayId && grant.contextKey === contextKey) return this.use(token, now);
    }
    return undefined;
  }

  /** Revokes a grant now (a mismatch, the user's revocation): a call already running finishes; nothing new starts. */
  revoke(token: string): void {
    this.byToken.delete(token);
  }

  /** Recheck an in-flight operation without renewing its credential or recording another use. */
  active(grant: Grant, now = Date.now()): boolean {
    return this.byToken.get(grant.token) === grant && !grant.retired && now < this.expiresAt(grant);
  }

  /** Records a completed tool call on a grant that is still live. An observation: it renews nothing. */
  observeWorked(grant: Grant, tool: string, now = Date.now()): void {
    if (this.active(grant, now)) grant.worked = { at: now, tool };
  }

  /**
   * Records that a call's own identity recheck succeeded for a live grant, and returns its place in the order of
   * checks (undefined when the grant is no longer live). An observation: it renews nothing.
   */
  observeVerified(grant: Grant, now = Date.now()): number | undefined {
    if (!this.active(grant, now)) return undefined;
    grant.verified = { seq: nextIdentityCheck(), at: now };
    return grant.verified.seq;
  }

  /**
   * A check, `seq`, tied this relay to `session`: the relay's live grants for other sessions that were last verified
   * before it stop counting as evidence, for as long as they live or until they are verified again. For readiness
   * only: no grant is ended, and nothing a grant allows changes.
   */
  supersede(integration: string, relayId: string, session: string, seq: number): void {
    for (const g of this.byToken.values())
      if (g.integration === integration && g.relayId === relayId && sessionKey(g.principal) !== session && (g.verified?.seq ?? 0) < seq)
        g.supersededBy = Math.max(g.supersededBy ?? 0, seq);
  }

  /**
   * The live grants that count as evidence, for readiness: verified, and not superseded since. No use is recorded,
   * nothing is renewed, and no token leaves. A grant with a call in flight counts as live, as it does for that call.
   */
  live(now = Date.now()): GrantEvidence[] {
    return [...this.byToken.values()]
      .filter((g) => this.active(g, now) && g.verified !== undefined && g.verified.seq > (g.supersededBy ?? 0))
      .map(({ integration, relayId, principal, issuedAt, worked, verified }) => ({
        integration,
        relayId,
        principal,
        issuedAt,
        worked,
        verifiedAt: (verified as { at: number }).at,
      }));
  }

  /**
   * The connections one session's calls would be decided under now, by the identity each was established at and when
   * that was last checked: its live grants, for a prediction of such a call (a plan's card, src/team-plans.ts). A
   * superseded one is included: it still allows whatever it allowed. No use is recorded, and no token leaves.
   */
  held(session: string, now = Date.now()): Array<{ trust: TrustLevel; at: number }> {
    return [...this.byToken.values()]
      .filter((g) => this.active(g, now) && sessionKey(g.principal) === session)
      .map((g) => ({ trust: g.principal.trust, at: g.verified?.at ?? g.issuedAt }));
  }

  /** Revokes every grant of one session ("<agent>:<id>"); returns how many. */
  revokeSession(key: string): number {
    return this.revokeWhere((g) => sessionKey(g.principal) === key);
  }

  /** Revokes every grant of one integration; returns how many. */
  revokeIntegration(integration: string): number {
    return this.revokeWhere((g) => g.integration === integration);
  }

  /** Revokes every grant `match` picks; returns how many. */
  revokeWhere(match: (g: Grant) => boolean): number {
    let n = 0;
    for (const [token, grant] of this.byToken) {
      if (match(grant)) {
        this.byToken.delete(token);
        n++;
      }
    }
    return n;
  }

  /** Revokes every grant; a bind still running when this happens issues none. */
  revokeAll(): void {
    this.byToken.clear();
    this.generation++;
  }

  /** Grants held (retired ones finishing a call included). */
  get size(): number {
    return this.byToken.size;
  }
}

/**
 * Bounds how often relays may bind (binding runs process lookups): a token bucket for all binds, one per
 * integration and one per relay instance; a bind takes a token from each or from none. Checked before any identity
 * lookup, so refusing costs nothing. A refused bind is told when to try again.
 */
export class BindLimiter {
  private readonly rates: BindRates;
  private readonly buckets = new Map<string, { tokens: number; at: number }>();

  constructor(rates: BindRates = BIND_RATES) {
    this.rates = rates;
  }

  take(integration: string, relayId: string, now = Date.now()): { ok: true } | { ok: false; retryAfterMs: number } {
    const scopes: Array<[string, Rate]> = [
      ["global", this.rates.global],
      [`integration:${integration}`, this.rates.perIntegration],
      [`relay:${relayId}`, this.rates.perRelay],
    ];
    const levels = scopes.map(([key, rate]) => ({ key, rate, tokens: this.level(key, rate, now) }));
    const wait = Math.max(0, ...levels.map((l) => (l.tokens >= 1 ? 0 : Math.ceil(((1 - l.tokens) * 60_000) / l.rate.perMinute))));
    if (wait > 0) return { ok: false, retryAfterMs: wait };
    for (const l of levels) this.buckets.set(l.key, { tokens: l.tokens - 1, at: now });
    return { ok: true };
  }

  /** Forgets full buckets (a full bucket is the same as none); run with the grant sweep. */
  sweep(now = Date.now()) {
    for (const key of [...this.buckets.keys()]) {
      const rate = key === "global" ? this.rates.global : key.startsWith("integration:") ? this.rates.perIntegration : this.rates.perRelay;
      if (this.level(key, rate, now) >= rate.burst) this.buckets.delete(key);
    }
  }

  private level(key: string, rate: Rate, now: number): number {
    const b = this.buckets.get(key);
    if (!b) return rate.burst;
    return Math.min(rate.burst, b.tokens + ((now - b.at) * rate.perMinute) / 60_000);
  }
}
