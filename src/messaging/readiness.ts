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
import { BindLimiter, type Grants } from "./grants.ts";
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
  /** The resolver tied this relay to one session. `verifiedAt` moves only when a check confirms it again. */
  | { kind: "session"; principal: AgentSessionPrincipal; anchor?: Record<string, unknown>; verifiedAt: number }
  /** The resolver could not: no verdict on any session. */
  | { kind: "none"; at: number };

interface RelayRecord extends Omit<RelayReport, "envSessionId"> {
  /** A digest of the report's environment session value, only to notice that it changed. The value isn't kept. */
  env: string | null;
  firstAt: number;
  reportedAt: number;
  attribution: Attribution;
  /** The resolver's grant context for a report: the one context a handshake can speak for. */
  contextKey: string | null;
  /**
   * A grant on this relay was keyed to another context, so the relay serves more than the session a handshake
   * could name. It is never attributed by handshake again: only a call says which session a shared relay serves.
   */
  shared: boolean;
}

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

/** A report from a request body, or what is wrong with it. Unknown fields are ignored; nothing is trusted. */
export function parseReport(body: any): RelayReport | "closed" | string {
  if (!NAME.test(body?.integration ?? "")) return "Name the integration.";
  if (!NAME.test(body?.relayId ?? "")) return "Name the relay.";
  if (body.phase === "closed") return "closed";
  if (!RELAY_PHASES.includes(body.phase)) return "Unknown phase.";
  let tools: string[] | null = null;
  if (body.tools !== undefined && body.tools !== null) {
    if (!Array.isArray(body.tools) || body.tools.length > READINESS.maxTools || !body.tools.every((t: unknown) => typeof t === "string" && NAME.test(t)))
      return "Expected a short list of tool names.";
    tools = [...new Set<string>(body.tools)].sort();
  }
  const catalog = typeof body.catalog === "string" && DIGEST.test(body.catalog) ? body.catalog : null;
  const name = text(body.client?.name);
  const envSessionId = typeof body.envSessionId === "string" && /^[\w-]{1,128}$/.test(body.envSessionId) ? body.envSessionId : null;
  return {
    integration: body.integration,
    relayId: body.relayId,
    phase: body.phase,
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
  private readonly limiter: BindLimiter;

  /**
   * Identity lookups for reports are bounded as binds are, from a budget of their own: reports can neither run
   * more lookups than binding allows nor use up what a real bind needs.
   */
  constructor(limiter = new BindLimiter()) {
    this.limiter = limiter;
  }

  /** Whether one more identity lookup may run for this relay's reports now. */
  mayResolve(integration: string, relayId: string, now = Date.now()): boolean {
    return this.limiter.take(integration, relayId, now).ok;
  }

  /** Records a relay's report. False when the table is full of relays that are all still reporting. */
  report(input: RelayReport, now = Date.now()): RelayRecord | false {
    const { envSessionId, ...kept } = input;
    const env = envSessionId === null ? null : createHash("sha256").update(envSessionId).digest("hex");
    const id = key(input.integration, input.relayId);
    const known = this.relays.get(id);
    if (known) {
      // A different asserted session, or a client that initialized again, is a different subject: ask again.
      const moved = known.env !== env || RELAY_PHASES.indexOf(input.phase) < RELAY_PHASES.indexOf(known.phase);
      Object.assign(known, kept, { env, reportedAt: now });
      if (moved && known.attribution.kind !== "pending") known.attribution = { kind: "pending" };
      return known;
    }
    this.sweep(now);
    const peers = [...this.relays.values()].filter((r) => r.integration === input.integration).length;
    if (this.relays.size >= READINESS.maxRelays || peers >= READINESS.maxPerIntegration) return false;
    const record: RelayRecord = { ...kept, env, firstAt: now, reportedAt: now, attribution: { kind: "pending" }, contextKey: null, shared: false };
    this.relays.set(id, record);
    return record;
  }

  /** The relay says its client went away. */
  close(integration: string, relayId: string): void {
    this.relays.delete(key(integration, relayId));
  }

  /** Removes every report past its lifetime; returns how many. Run with the grant sweep. */
  sweep(now = Date.now()): number {
    let n = 0;
    for (const [id, r] of this.relays)
      if (now - r.reportedAt >= READINESS.ttlMs) {
        this.relays.delete(id);
        n++;
      }
    this.limiter.sweep(now);
    return n;
  }

  /** The reports still within their lifetime. */
  fresh(now = Date.now()): RelayRecord[] {
    return [...this.relays.values()].filter((r) => now - r.reportedAt < READINESS.ttlMs);
  }

  /**
   * The user revoked a session or an agent: what a handshake said about it is set aside, to be established again.
   * (What the session may do is read from the access record whenever readiness is asked, whatever is kept here.)
   */
  revoke(subject: AccessSubject): void {
    for (const [id, r] of this.relays) {
      if (subject.kind === "integration") {
        if (r.integration === subject.integration || (r.attribution.kind === "session" && r.attribution.principal.agent === subject.integration))
          this.relays.delete(id);
      } else if (r.attribution.kind === "session" && sessionKey(r.attribution.principal) === sessionKey(subject)) r.attribution = { kind: "pending" };
    }
  }

  /** "Reset agent access": every relay must report again, with the new key. */
  clear(): void {
    this.relays.clear();
  }

  get size(): number {
    return this.relays.size;
  }
}

/**
 * Asks the integration's identity resolver whether this relay belongs to one session, from the report's own
 * connection and environment (never from a call's `_meta`: a report has none). A relay already tied to a session
 * is rechecked with the resolver's per-call check, which is the cheap one. `mayResolve` bounds the full lookups
 * (Readiness.mayResolve).
 */
export async function attribute(
  record: RelayRecord,
  integration: AgentIntegration,
  context: CallContext,
  mayResolve: () => boolean,
  now = Date.now(),
): Promise<void> {
  const identity = integration.identity;
  if (!identity) return;
  try {
    record.contextKey = identity.grantContextKey(context);
  } catch {
    record.contextKey = null;
  }
  if (record.shared) return;
  const held = record.attribution;
  if (held.kind === "session") {
    let match: Awaited<ReturnType<typeof identity.stillMatches>>;
    try {
      match = await identity.stillMatches(held.principal, held.anchor, context);
    } catch {
      return; // couldn't tell now: the evidence ages until it is stale
    }
    if (record.attribution !== held) return; // revoked or replaced meanwhile
    if (match === true) {
      held.verifiedAt = now;
      return;
    }
    if (isUnavailable(match)) return;
    record.attribution = { kind: "pending" };
  } else if (held.kind === "none" && now - held.at < READINESS.retryAttributionMs) return;
  if (!mayResolve()) return;
  const asked = record.attribution;
  let resolved: Awaited<ReturnType<typeof identity.resolve>>;
  try {
    resolved = await identity.resolve(context);
  } catch {
    return;
  }
  if (record.attribution !== asked) return;
  if (isUnavailable(resolved)) return; // no verdict: try again at the next report
  record.attribution = resolved.ok ? { kind: "session", principal: resolved.principal, anchor: resolved.anchor, verifiedAt: now } : { kind: "none", at: now };
}

export interface ReadinessDeps {
  integrations: Integrations;
  grants: Grants;
  access: AgentAccess;
  readiness: Readiness;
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

/**
 * Each session's readiness now, keyed "<agent>:<session id>". Every answer comes from its own evidence; where the
 * evidence is missing or stale the answer is "unknown", and a relay tied to no session is counted, never guessed at.
 */
export async function readinessOf(deps: ReadinessDeps, sessions: ReadinessSubject[], now = Date.now()): Promise<Map<string, SessionReadiness>> {
  const relays = deps.readiness.fresh(now);
  const grants = deps.grants.live(now);
  // The resolver keys a grant by the context of its call. A relay with a grant under any context other than the
  // one its own reports have serves sessions a handshake cannot tell apart: it is shared, now and from here on.
  for (const r of relays) {
    const contexts = new Set(grants.filter((g) => g.relayId === r.relayId && g.integration === r.integration).map((g) => g.contextKey));
    if (contexts.size > 1 || [...contexts].some((c) => c !== r.contextKey)) r.shared = true;
  }
  // One client can move from one session to the next on the same relay. A handshake and a call are both the
  // resolver's own check, so where they name different sessions the later check stands and the earlier is set
  // aside: the old session shows no evidence, though its grant lasts until its next call or its expiry.
  const namedBy = new Map<RelayRecord, Extract<Attribution, { kind: "session" }>>();
  const superseded = new Set<(typeof grants)[number]>();
  for (const r of relays) {
    const named = sessionOf(r);
    if (!named || now - named.verifiedAt >= READINESS.ttlMs) continue;
    const others = grants.filter((g) => g.relayId === r.relayId && g.integration === r.integration && sessionKey(g.principal) !== sessionKey(named.principal));
    if (others.some((g) => g.usedAt > named.verifiedAt)) continue;
    namedBy.set(r, named);
    for (const g of others) superseded.add(g);
  }
  const catalogs = new Map<string, { names: Set<string>; digest: string; tools: ReturnType<ReadinessDeps["catalog"]> }>();
  const catalogOf = (i: AgentIntegration) => {
    let c = catalogs.get(i.id);
    if (!c) {
      const tools = deps.catalog(i);
      c = { names: new Set(tools.map((t) => t.name)), digest: catalogDigest(tools), tools };
      catalogs.set(i.id, c);
    }
    return c;
  };
  const out = new Map<string, SessionReadiness>();
  for (const s of sessions) {
    const id = sessionKey(s);
    const integration = deps.integrations.get(s.agent);
    const declared = !!integration?.identity && !!integration.sessions && (integration.tools?.length ?? 0) > 0;
    const supported: ReadinessLevel = declared ? { state: true } : { state: false, reason: "This agent declares no Agent Connector tools." };
    const byHandshake = relays.filter((r) => {
      const named = namedBy.get(r);
      return !!named && sessionKey(named.principal) === id;
    });
    const mine = grants.filter((g) => sessionKey(g.principal) === id && !superseded.has(g));
    const byCall = relays.filter((r) => !byHandshake.includes(r) && mine.some((g) => g.relayId === r.relayId && g.integration === r.integration));
    const tied = [...byHandshake, ...byCall];
    const unattributedRelays = relays.filter((r) => r.integration === s.agent && r.phase !== "started" && !tied.includes(r) && !namedBy.get(r)).length;

    const open = tied.filter((r) => r.phase !== "started");
    const connected: ReadinessLevel = open.length
      ? { state: true, at: Math.max(...open.map((r) => r.reportedAt)) }
      : tied.length
        ? { state: false, reason: "The relay started, but its client has not completed MCP initialization.", at: Math.max(...tied.map((r) => r.reportedAt)) }
        : unknown(
            unattributedRelays
              ? `${unattributedRelays} connected relay${unattributedRelays === 1 ? "" : "s"} of this agent ${unattributedRelays === 1 ? "is" : "are"} tied to no session yet.`
              : "No relay has reported for this session.",
          );

    let advertised: SessionReadiness["advertised"];
    const current = integration ? catalogOf(integration) : undefined;
    const listed = open.filter((r) => r.tools);
    const matching = listed.find((r) => r.catalog === current?.digest);
    if (matching) advertised = { state: true, at: matching.reportedAt, tools: (matching.tools as string[]).filter((t) => current?.names.has(t)) };
    else if (listed.length) advertised = unknown("The tool list changed after it was advertised.");
    else if (open.length) advertised = { state: false, reason: "The client has not listed the tools yet.", at: Math.max(...open.map((r) => r.reportedAt)) };
    else advertised = unknown("No relay tied to this session has reported a tool list.");

    // Trust as the engine's own check found it: the strongest among current evidence for this session.
    const named = byHandshake.flatMap((r) => namedBy.get(r) ?? []);
    const trusts = [...named.map((a) => a.principal.trust), ...mine.map((g) => g.principal.trust)];
    const trust = trusts.length ? RANK[Math.max(...trusts.map((t) => RANK.indexOf(t)))] : undefined;
    const sessionVerified: SessionReadiness["sessionVerified"] = byHandshake.length
      ? { state: true, by: "handshake", trust, at: Math.max(...named.map((a) => a.verifiedAt)) }
      : mine.length
        ? { state: true, by: "call", trust, at: Math.max(...mine.map((g) => g.usedAt)) }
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
    unread,
  };
}
