// MCP readiness: what a relay's own startup tells the engine, with no agent prompt and no model turn.
//
// A relay reports as its MCP client connects: started (the process reached the engine), initialized (the client
// finished MCP initialization) and listed (it answered tools/list), then again on a timer. Each report is an
// observation about one relay. The integration's own identity resolver, the same one a bind uses, says whether
// that relay belongs to one session. Where it can't (a relay several sessions share names none of them until a
// call does), the relay stays unattributed and says nothing about any session.
//
// This is evidence, never authority. Nothing here issues a grant, and no call path reads it: a tool call is
// admitted exactly as before (src/messaging/agent-api.ts). Like grants, the table lives in memory only, so an
// engine restart forgets it and relays report again. A report older than READINESS.ttlMs is unknown, not "no".
//
// The answers per session are computed when asked, from what is declared (the integration), what was reported
// here, what the grants show, and the user's access record as it stands at that moment. Nothing is cached.
import { createHash } from "node:crypto";
import type { ReadinessLevel, ReadinessView, SessionReadiness } from "../api-types.ts";
import type { AccessSubject, AgentAccess } from "./access.ts";
import { BindLimiter, GRANT_LIFETIME_MS, nextIdentityCheck, type Grants } from "./grants.ts";
import { type AgentIntegration, type CallContext, type Integrations, isUnavailable, toolAllowed } from "./integration.ts";
import { meetsTrust, sessionKey, type AgentSessionPrincipal, type TrustLevel } from "./principal.ts";

/** The one home for readiness numbers. */
export const READINESS = {
  /** How often a relay is asked to report again. */
  heartbeatMs: 30_000,
  /** A report, or a session check, older than this is stale: three missed heartbeats. */
  ttlMs: 90_000,
  /** A relay the resolver could not tie to a session is tried again no sooner than this. */
  retryAttributionMs: 120_000,
  maxRelays: 512,
  maxPerIntegration: 128,
  maxTools: 128,
  /** Relay ids whose grant contexts are remembered, and for how long after one was last seen (a grant's lifetime). */
  maxServed: 2048,
  servedMs: GRANT_LIFETIME_MS,
} as const;

export const RELAY_PHASES = ["started", "initialized", "listed"] as const;
export type RelayPhase = (typeof RELAY_PHASES)[number];

/** What a relay says about itself. All of it is asserted by a holder of the agent key. */
export interface RelayReport {
  integration: string;
  relayId: string;
  phase: RelayPhase;
  /** The MCP client's own name and version, as it gave them at initialization. */
  client: { name: string; version: string } | null;
  /** The tool names the relay last answered tools/list with; null before it has. */
  tools: string[] | null;
  /** The engine's digest of the list those names came from. */
  catalog: string | null;
  /**
   * What the client put in the relay's environment to name its session, when it does. For some agents this is a
   * private value (a launch nonce), so it is passed to the identity resolver and never kept: see RelayRecord.env.
   */
  envSessionId: string | null;
}

type Attribution =
  /** Not asked yet, or dropped and due again at the next report. */
  | { kind: "pending" }
  /**
   * The resolver tied this relay to one session. `verifiedAt` and `seq` (the check's place in the order of identity
   * checks, src/messaging/grants.ts) move only when a check confirms it again.
   */
  | { kind: "session"; principal: AgentSessionPrincipal; anchor?: Record<string, unknown>; verifiedAt: number; seq: number }
  /** The resolver could not: no verdict on any session. */
  | { kind: "none"; at: number };

interface RelayRecord extends Omit<RelayReport, "envSessionId"> {
  /** A digest of the report's environment session value, only to notice that it changed. The value isn't kept. */
  env: string | null;
  firstAt: number;
  reportedAt: number;
  attribution: Attribution;
  /**
   * Moves whenever an identity lookup for this record begins, and whenever what the record is about changes
   * (another environment value, a client that started over, a call's identity check on this relay). A lookup's
   * answer is applied only while this is still the number the lookup took: an earlier lookup never overwrites a
   * later one, and never outlives a bind or a call that succeeded meanwhile, whatever order they finish in.
   */
  generation: number;
  /**
   * A digest of the resolver's grant context for a report: the one context a handshake can speak for. Null: it
   * gave none. A digest, because a resolver may build the key from a private value.
   */
  contextKey: string | null;
  /** Copied from what is remembered about the relay (Readiness.served): see there. */
  shared: boolean;
}

/**
 * What is remembered about a relay id beyond any one report: the distinct grant contexts seen for it, from its own
 * reports and from calls. A relay seen under more than one serves sessions a handshake cannot tell apart, so it is
 * shared: never tied to a session by a report again, whatever becomes of its grants or its reports. Recorded when
 * it happens, not when readiness is read.
 */
interface Served {
  /** Digests of the grant context keys seen. */
  contexts: string[];
  shared: boolean;
  at: number;
}

const digest = (value: string) => createHash("sha256").update(value).digest("hex");

/** Stands in an anchor for the environment session value, which is not kept (see `withoutEnv`). */
const ENV_VALUE = Object.freeze({ environmentSessionValue: true });

/** A copy of an anchor with every string equal to `from` replaced by `to`, at any depth. */
function swapped(value: unknown, from: unknown, to: unknown): unknown {
  if (value === from) return to;
  if (Array.isArray(value)) return value.map((v) => swapped(v, from, to));
  if (value && typeof value === "object" && value !== ENV_VALUE) return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, swapped(v, from, to)]));
  return value;
}

/**
 * A resolver's anchor as readiness keeps it between reports: with the environment session value taken out, since
 * for some agents that value is private and a resolver may copy it into its anchor. Each report carries the value
 * again, so it is put back (`withEnv`) only for the moment of that report's own recheck.
 */
const withoutEnv = (anchor: Record<string, unknown> | undefined, env: string | undefined) =>
  (anchor && env ? swapped(anchor, env, ENV_VALUE) : anchor) as Record<string, unknown> | undefined;
const withEnv = (anchor: Record<string, unknown> | undefined, env: string | undefined) =>
  (anchor ? swapped(anchor, ENV_VALUE, env ?? null) : anchor) as Record<string, unknown> | undefined;

const sessionOf = (r: RelayRecord) => (r.attribution.kind === "session" && !r.shared ? r.attribution : undefined);

const NAME = /^[\w-]{1,64}$/;
const DIGEST = /^[a-f0-9]{64}$/;
const text = (v: unknown) =>
  typeof v === "string"
    ? v
        // biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what is removed
        .replace(/[\u0000-\u001f\u007f]/g, "")
        .slice(0, 64)
    : "";

const isName = (v: unknown): v is string => typeof v === "string" && NAME.test(v);

/**
 * A report from a request body; `closed` for a relay saying its client went away; or what is wrong with it, in
 * words. Unknown fields are ignored and nothing is trusted: every value is checked to be the type it must be.
 */
export function parseReport(body: any): RelayReport | { closed: true; integration: string; relayId: string } | string {
  if (!isName(body?.integration)) return "Name the integration.";
  if (!isName(body.relayId)) return "Name the relay.";
  if (body.phase === "closed") return { closed: true, integration: body.integration, relayId: body.relayId };
  if (typeof body.phase !== "string" || !(RELAY_PHASES as readonly string[]).includes(body.phase)) return "Unknown phase.";
  let tools: string[] | null = null;
  if (body.tools !== undefined && body.tools !== null) {
    if (!Array.isArray(body.tools) || body.tools.length > READINESS.maxTools || !body.tools.every(isName)) return "Expected a short list of tool names.";
    tools = [...new Set<string>(body.tools)].sort();
  }
  const catalog = typeof body.catalog === "string" && DIGEST.test(body.catalog) ? body.catalog : null;
  const name = text(body.client?.name);
  const envSessionId = typeof body.envSessionId === "string" && /^[\w-]{1,128}$/.test(body.envSessionId) ? body.envSessionId : null;
  return {
    integration: body.integration,
    relayId: body.relayId,
    phase: body.phase as RelayPhase,
    client: name ? { name, version: text(body.client?.version) } : null,
    // A list means something only with the catalog it was read from, and only once the relay says it listed.
    tools: body.phase === "listed" && catalog ? tools : null,
    catalog: body.phase === "listed" && tools ? catalog : null,
    envSessionId,
  };
}

/** One digest for a tool list: names, descriptions and schemas. A change to any of them is a changed list. */
export function catalogDigest(tools: ReadonlyArray<{ name: string; description: string; inputSchema: unknown }>): string {
  const sorted = [...tools].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0)).map((t) => [t.name, t.description, t.inputSchema]);
  return createHash("sha256").update(JSON.stringify(sorted)).digest("hex");
}

const key = (integration: string, relayId: string) => `${integration}\n${relayId}`;

export class Readiness {
  private readonly relays = new Map<string, RelayRecord>();
  private readonly served = new Map<string, Served>();
  private readonly limiter: BindLimiter;
  private readonly clock: () => number;
  /** Moves at every revocation and reset: an identity lookup that began before one confirms nothing after it. */
  private epoch = 0;

  /**
   * Identity lookups for reports are bounded as binds are, from a budget of their own: reports can neither run
   * more lookups than binding allows nor use up what a real bind needs.
   */
  constructor(limiter = new BindLimiter(), clock: () => number = Date.now) {
    this.limiter = limiter;
    this.clock = clock;
  }

  /** Notes a grant context (as its digest) seen for a relay, from a report or a call; says whether the relay is shared. */
  private see(id: string, contextKey: string | null, now: number): boolean {
    let memory = this.served.get(id);
    if (!memory) {
      if (this.served.size >= READINESS.maxServed) {
        // Make room from what was seen longest ago; a relay known to be shared is forgotten last.
        const oldest = [...this.served].sort(([, x], [, y]) => Number(x.shared) - Number(y.shared) || x.at - y.at)[0];
        if (oldest) this.served.delete(oldest[0]);
      }
      memory = { contexts: [], shared: false, at: now };
      this.served.set(id, memory);
    }
    memory.at = now;
    if (contextKey !== null && !memory.shared && !memory.contexts.includes(contextKey)) {
      memory.contexts.push(contextKey);
      if (memory.contexts.length > 1) memory.shared = true;
    }
    return memory.shared;
  }

  /**
   * Records a relay's report, with the resolver's grant context for it. False when the table is full of relays that
   * are all still reporting.
   */
  report(input: RelayReport, grantContextKey: string | null = null, now = this.clock()): RelayRecord | false {
    const { envSessionId, ...kept } = input;
    const env = envSessionId === null ? null : digest(envSessionId);
    const contextKey = grantContextKey === null ? null : digest(grantContextKey);
    const id = key(input.integration, input.relayId);
    const known = this.relays.get(id);
    if (known) {
      // A different asserted session, or a client that started over, is a different subject: whatever was being
      // established for the earlier one is discarded, and the question is asked again.
      const moved = known.env !== env || RELAY_PHASES.indexOf(input.phase) < RELAY_PHASES.indexOf(known.phase);
      Object.assign(known, kept, { env, reportedAt: now, contextKey, shared: this.see(id, contextKey, now) });
      if (moved) this.reset(known);
      return known;
    }
    this.sweep(now);
    const peers = [...this.relays.values()].filter((r) => r.integration === input.integration).length;
    if (this.relays.size >= READINESS.maxRelays || peers >= READINESS.maxPerIntegration) return false;
    const record: RelayRecord = {
      ...kept,
      env,
      firstAt: now,
      reportedAt: now,
      attribution: { kind: "pending" },
      generation: 0,
      contextKey,
      shared: this.see(id, contextKey, now),
    };
    this.relays.set(id, record);
    return record;
  }

  /** Sets aside what was established for a record, and discards any lookup still running for it. */
  private reset(record: RelayRecord) {
    record.generation++;
    record.attribution = { kind: "pending" };
  }

  /**
   * A call's identity check just succeeded (a bind, or a call's own recheck): the engine itself established which
   * session this relay serves. Recorded when it happens, whoever reads readiness and whenever. Every report lookup
   * still running for the relay is discarded, whatever it would have said: it began before this check. If the
   * relay is thereby seen under a second grant context it is shared from now on. If a report had tied the relay to
   * another session, that attribution is set aside. An observation written by the call path, which reads nothing
   * here.
   */
  called(grant: { integration: string; relayId: string; contextKey: string; principal: AgentSessionPrincipal }, now = this.clock()): void {
    const id = key(grant.integration, grant.relayId);
    const shared = this.see(id, digest(grant.contextKey), now);
    const record = this.relays.get(id);
    if (!record) return;
    record.shared = shared;
    record.generation++;
    if (record.attribution.kind === "session" && sessionKey(record.attribution.principal) !== sessionKey(grant.principal))
      record.attribution = { kind: "pending" };
  }

  /**
   * Asks the integration's identity resolver whether a relay belongs to one session, from its report's own
   * connection and environment (never from a call's `_meta`: a report has none). A relay already tied to a session
   * is rechecked with the resolver's per-call check, which is the cheap one.
   *
   * Each lookup takes a number of its own. Its answer is applied only if no later lookup began for the relay, no
   * call's identity check succeeded on it, nothing was revoked or reset, and the record is still the one stored:
   * reports that overlap never mix their answers, and a lookup never confirms what happened after it was asked.
   * `named` is told each time a check ties the relay to a session, with that check's number.
   */
  async attribute(record: RelayRecord, integration: AgentIntegration, context: CallContext, named: (session: string, seq: number) => void): Promise<void> {
    const identity = integration.identity;
    // No grant context for a report means the resolver can't say what a report stands for: nothing is tied to it.
    if (!identity || record.shared || record.contextKey === null) return;
    const id = key(record.integration, record.relayId);
    const held = record.attribution;
    if (held.kind === "none" && this.clock() - held.at < READINESS.retryAttributionMs) return;
    const mayResolve = () => this.limiter.take(record.integration, record.relayId, this.clock()).ok;
    if (held.kind !== "session" && !mayResolve()) return;
    const lookup = ++record.generation;
    const epoch = this.epoch;
    const current = () => this.relays.get(id) === record && record.generation === lookup && this.epoch === epoch && !record.shared;
    if (held.kind === "session") {
      let match: Awaited<ReturnType<typeof identity.stillMatches>>;
      try {
        match = await identity.stillMatches(held.principal, withEnv(held.anchor, context.envSessionId), context);
      } catch {
        return; // couldn't tell now: the evidence ages until it is stale
      }
      if (!current()) return;
      if (match === true) {
        held.verifiedAt = this.clock();
        held.seq = nextIdentityCheck();
        named(sessionKey(held.principal), held.seq);
        return;
      }
      if (isUnavailable(match)) return;
      record.attribution = { kind: "pending" };
      if (!mayResolve()) return;
    }
    let resolved: Awaited<ReturnType<typeof identity.resolve>>;
    try {
      resolved = await identity.resolve(context);
    } catch {
      return;
    }
    if (!current()) return;
    if (isUnavailable(resolved)) return; // no verdict: try again at the next report
    if (!resolved.ok) {
      record.attribution = { kind: "none", at: this.clock() };
      return;
    }
    const seq = nextIdentityCheck();
    record.attribution = {
      kind: "session",
      principal: resolved.principal,
      anchor: withoutEnv(resolved.anchor, context.envSessionId),
      verifiedAt: this.clock(),
      seq,
    };
    named(sessionKey(resolved.principal), seq);
  }

  /** The relay says its client went away. What is remembered about the relay id stays. */
  close(integration: string, relayId: string): void {
    this.relays.delete(key(integration, relayId));
  }

  /** Removes every report past its lifetime; returns how many. Run with the grant sweep. */
  sweep(now = this.clock()): number {
    let n = 0;
    for (const [id, r] of this.relays)
      if (now - r.reportedAt >= READINESS.ttlMs) {
        this.relays.delete(id);
        n++;
      }
    // A relay id unseen for as long as any grant could live is a relay that is gone.
    for (const [id, memory] of this.served) if (now - memory.at >= READINESS.servedMs && !this.relays.has(id)) this.served.delete(id);
    this.limiter.sweep(now);
    return n;
  }

  /** The furthest startup phase any relay of this integration reports now; null when none reports. */
  furthest(integration: string, now = this.clock()): RelayPhase | null {
    let best = -1;
    for (const r of this.relays.values())
      if (r.integration === integration && now - r.reportedAt < READINESS.ttlMs) best = Math.max(best, RELAY_PHASES.indexOf(r.phase));
    return best < 0 ? null : RELAY_PHASES[best];
  }

  /** The reports still within their lifetime. */
  fresh(now = this.clock()): RelayRecord[] {
    return [...this.relays.values()].filter((r) => now - r.reportedAt < READINESS.ttlMs);
  }

  /**
   * The user revoked a session or an agent: what a handshake said about it is set aside, to be established again.
   * (What the session may do is read from the access record whenever readiness is asked, whatever is kept here.)
   */
  revoke(subject: AccessSubject): void {
    // A lookup still running may be about the very session that was revoked, though its record names none yet:
    // none of them confirms anything now. The relay's next report asks afresh.
    this.epoch++;
    for (const [id, r] of this.relays) {
      if (subject.kind === "integration") {
        if (r.integration === subject.integration || (r.attribution.kind === "session" && r.attribution.principal.agent === subject.integration))
          this.relays.delete(id);
      } else if (r.attribution.kind === "session" && sessionKey(r.attribution.principal) === sessionKey(subject)) this.reset(r);
    }
  }

  /** "Reset agent access": every relay must report again, with the new key. Whether a relay is shared is not forgotten. */
  clear(): void {
    this.epoch++;
    this.relays.clear();
  }

  get size(): number {
    return this.relays.size;
  }
}

export interface ReadinessDeps {
  integrations: Integrations;
  grants: Grants;
  access: AgentAccess;
  readiness: Readiness;
  /**
   * Each agent's startup summary as the Capability Registry holds it (src/registry/feed.ts), for the owner's view.
   * It is shown beside the sessions and joined with nothing: no answer about a session is taken from it.
   */
  recorded?(integration: string): ReadinessView["recorded"][number]["startup"];
  /** The tools an integration's relay is given now, as the tool list route computes them. */
  catalog(integration: AgentIntegration): Array<{ name: string; description: string; inputSchema: unknown; requiredTrust: TrustLevel }>;
}

export interface ReadinessSubject {
  agent: string;
  sessionId: string;
  workspace: string | null;
  /** Set when the caller just read this session from its integration's session source: it is eligible now. */
  listed?: boolean;
}

const unknown = (reason: string): ReadinessLevel => ({ state: "unknown", reason });
const RANK: TrustLevel[] = ["routing", "corroborated", "verified"];

type Catalog = { names: Set<string>; digest: string; tools: ReturnType<ReadinessDeps["catalog"]> };

/** The evidence held at one moment: the relays and grants that are current then, and which session each relay names. */
function evidenceAt(deps: ReadinessDeps, now: number) {
  const relays = deps.readiness.fresh(now);
  const grants = deps.grants.live(now);
  // Nothing is reconciled here. Whether a relay is shared, and which of a report and a call was the later check, were
  // recorded when they happened (Readiness.called, Readiness.attribute, Grants.supersede): a grant that a later
  // check superseded is not among `grants`, and an attribution a later call contradicted is no longer held.
  const namedBy = new Map<RelayRecord, Extract<Attribution, { kind: "session" }>>();
  for (const r of relays) {
    const named = sessionOf(r);
    if (named && now - named.verifiedAt < READINESS.ttlMs) namedBy.set(r, named);
  }
  const catalogs = new Map<string, Catalog>();
  const catalogOf = (i: AgentIntegration) => {
    let c = catalogs.get(i.id);
    if (!c) {
      const tools = deps.catalog(i);
      c = { names: new Set(tools.map((t) => t.name)), digest: catalogDigest(tools), tools };
      catalogs.set(i.id, c);
    }
    return c;
  };
  return { relays, grants, namedBy, catalogOf };
}

/** Which of that evidence is one session's, and what its client's tool list says by it. Read without waiting. */
function tiedTo(deps: ReadinessDeps, held: ReturnType<typeof evidenceAt>, s: ReadinessSubject) {
  const { relays, grants, namedBy, catalogOf } = held;
  const id = sessionKey(s);
  const integration = deps.integrations.get(s.agent);
  const byHandshake = relays.filter((r) => {
    const named = namedBy.get(r);
    return !!named && sessionKey(named.principal) === id;
  });
  const mine = grants.filter((g) => sessionKey(g.principal) === id);
  const byCall = relays.filter((r) => !byHandshake.includes(r) && mine.some((g) => g.relayId === r.relayId && g.integration === r.integration));
  const tied = [...byHandshake, ...byCall];
  const unattributedRelays = relays.filter((r) => r.integration === s.agent && r.phase !== "started" && !tied.includes(r) && !namedBy.get(r)).length;
  const open = tied.filter((r) => r.phase !== "started");

  let advertised: SessionReadiness["advertised"];
  const current = integration ? catalogOf(integration) : undefined;
  const listed = open.filter((r) => r.tools);
  const matching = listed.find((r) => r.catalog === current?.digest);
  if (matching) advertised = { state: true, at: matching.reportedAt, tools: (matching.tools as string[]).filter((t) => current?.names.has(t)) };
  else if (listed.length) advertised = unknown("The tool list changed after it was advertised.");
  else if (open.length) advertised = { state: false, reason: "The client has not listed the tools yet.", at: Math.max(...open.map((r) => r.reportedAt)) };
  else advertised = unknown("No relay tied to this session has reported a tool list.");
  return { integration, byHandshake, mine, tied, unattributedRelays, open, current, advertised };
}

/**
 * What a session's client reported of its tools, as that stands at this very moment: `advertised` of `readinessOf`,
 * read without waiting. For a write that must not go by a reading taken before something else was waited for: a
 * report goes stale, and a list is no evidence once the tools changed.
 */
export function advertisedNow(deps: ReadinessDeps, s: ReadinessSubject, now = Date.now()): SessionReadiness["advertised"] {
  return tiedTo(deps, evidenceAt(deps, now), s).advertised;
}

/**
 * Each session's readiness now, keyed "<agent>:<session id>". Every answer comes from its own evidence; where the
 * evidence is missing or stale the answer is "unknown", and a relay tied to no session is counted, never guessed at.
 */
export async function readinessOf(deps: ReadinessDeps, sessions: ReadinessSubject[], now = Date.now()): Promise<Map<string, SessionReadiness>> {
  const held = evidenceAt(deps, now);
  const { namedBy } = held;
  const out = new Map<string, SessionReadiness>();
  for (const s of sessions) {
    const id = sessionKey(s);
    const { integration, byHandshake, mine, tied, unattributedRelays, open, current, advertised } = tiedTo(deps, held, s);
    const declared = !!integration?.identity && !!integration.sessions && (integration.tools?.length ?? 0) > 0;
    const supported: ReadinessLevel = declared ? { state: true } : { state: false, reason: "This agent declares no Agent Connector tools." };
    const connected: ReadinessLevel = open.length
      ? { state: true, at: Math.max(...open.map((r) => r.reportedAt)) }
      : tied.length
        ? { state: false, reason: "The relay started, but its client has not completed MCP initialization.", at: Math.max(...tied.map((r) => r.reportedAt)) }
        : unknown(
            unattributedRelays
              ? `${unattributedRelays} connected relay${unattributedRelays === 1 ? "" : "s"} of this agent ${unattributedRelays === 1 ? "is" : "are"} tied to no session yet.`
              : "No relay has reported for this session.",
          );

    // Trust as the engine's own check found it: the strongest among current evidence for this session.
    const named = byHandshake.flatMap((r) => namedBy.get(r) ?? []);
    const trusts = [...named.map((a) => a.principal.trust), ...mine.map((g) => g.principal.trust)];
    const trust = trusts.length ? RANK[Math.max(...trusts.map((t) => RANK.indexOf(t)))] : undefined;
    const sessionVerified: SessionReadiness["sessionVerified"] = byHandshake.length
      ? { state: true, by: "handshake", trust, at: Math.max(...named.map((a) => a.verifiedAt)) }
      : mine.length
        ? { state: true, by: "call", trust, at: Math.max(...mine.map((g) => g.verifiedAt)) }
        : unknown("No current evidence ties a relay to this session.");

    out.set(id, {
      supported,
      connected,
      advertised,
      sessionVerified,
      authorized: await authorizedNow(deps, s, integration, declared, current?.tools ?? [], trust),
      observedWorking: worked(mine),
      unattributedRelays,
    });
  }
  return out;
}

function worked(mine: ReturnType<Grants["live"]>): SessionReadiness["observedWorking"] {
  const last = mine.flatMap((g) => (g.worked ? [g.worked] : [])).sort((a, b) => b.at - a.at)[0];
  return last ? { state: true, at: last.at, tool: last.tool } : unknown("No tool call from this session has completed under a live grant.");
}

/**
 * What the session could call if it called now: the user's access record, its eligibility and its integration's
 * declared tools, read at this moment, at the trust current evidence shows. A description of the checks a call
 * will meet, not a substitute for them.
 */
async function authorizedNow(
  deps: ReadinessDeps,
  s: ReadinessSubject,
  integration: AgentIntegration | undefined,
  declared: boolean,
  catalog: ReturnType<ReadinessDeps["catalog"]>,
  trust: TrustLevel | undefined,
): Promise<SessionReadiness["authorized"]> {
  if (!integration || !declared) return { state: false, reason: "This agent declares no Agent Connector tools." };
  const allowed = deps.access.check(
    { kind: "agent-session", agent: s.agent, sessionId: s.sessionId, workspace: s.workspace, evidence: [], trust: "routing" },
    integration.id,
  );
  if (!allowed.ok) return { state: false, reason: allowed.reason };
  if (!s.listed) {
    let eligible: Awaited<ReturnType<NonNullable<AgentIntegration["sessions"]>["eligibility"]>>;
    try {
      eligible = await (integration.sessions as NonNullable<AgentIntegration["sessions"]>).eligibility(s.sessionId);
    } catch {
      return unknown("The session's eligibility could not be checked now.");
    }
    if (isUnavailable(eligible)) return unknown(eligible.reason);
    if (!eligible.ok) return { state: false, reason: eligible.reason };
  }
  // Without current identity evidence only what the lowest trust allows is listed.
  const tools = catalog.filter((t) => toolAllowed(integration, t.name) && meetsTrust(trust ?? "routing", t.requiredTrust)).map((t) => t.name);
  if (!tools.length) return { state: false, reason: "No declared tool is available at this session's identity." };
  return trust
    ? { state: true, tools }
    : { state: true, tools, reason: "Listed for the lowest identity level: this session's identity has not been checked recently." };
}

/** The owner's view: every session its agent lists as open now, with what is known about its tools. */
export async function readinessView(deps: ReadinessDeps, now = Date.now()): Promise<ReadinessView> {
  const subjects: Array<ReadinessSubject & { agentName: string; title: string | null }> = [];
  const unread: string[] = [];
  for (const integration of deps.integrations.all()) {
    if (!integration.sessions?.list) continue;
    try {
      for (const s of await integration.sessions.list())
        if (s.agent === integration.id) subjects.push({ ...s, listed: true, agentName: integration.name ?? integration.id });
    } catch {
      unread.push(integration.id);
    }
  }
  const known = await readinessOf(deps, subjects, now);
  const relays = new Map<string, { connected: number; unattributed: number }>();
  const live = deps.grants.live(now);
  for (const r of deps.readiness.fresh(now)) {
    if (r.phase === "started") continue;
    const count = relays.get(r.integration) ?? { connected: 0, unattributed: 0 };
    count.connected++;
    const named = sessionOf(r);
    const tied = (named && now - named.verifiedAt < READINESS.ttlMs) || live.some((g) => g.relayId === r.relayId && g.integration === r.integration);
    if (!tied) count.unattributed++;
    relays.set(r.integration, count);
  }
  return {
    at: now,
    ttlMs: READINESS.ttlMs,
    heartbeatMs: READINESS.heartbeatMs,
    sessions: subjects.map((s) => ({
      id: sessionKey(s),
      agent: s.agent,
      agentName: s.agentName,
      sessionId: s.sessionId,
      title: s.title,
      tools: known.get(sessionKey(s)) as SessionReadiness,
    })),
    relays: [...relays].map(([agent, count]) => ({ agent, agentName: deps.integrations.get(agent)?.name ?? agent, ...count })),
    recorded: deps.recorded
      ? deps.integrations
          .all()
          .filter((i) => !!i.identity && !!i.sessions && (i.tools?.length ?? 0) > 0)
          .flatMap((i) => {
            try {
              return [{ agent: i.id, agentName: i.name ?? i.id, startup: (deps.recorded as NonNullable<ReadinessDeps["recorded"]>)(i.id) }];
            } catch {
              return []; // the registry is information only: a failure there leaves the summary out
            }
          })
      : [],
    unread,
  };
}
