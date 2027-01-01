// The agent API (docs/stage-7-design.md §7.2, §7.7): what relays may do, apart
// from the workbench API. A relay presents the agent key only to bind; every
// tool call presents its grants. Policy, approvals and grants themselves are
// never reachable here.
//
// A bind joins one already running for the same relay and context, or is
// rate-limited (global, integration, relay), then runs the integration's
// identity resolver, the user's access record and the session's eligibility
// (exists, visible, live); access is checked once more right before the grant
// is issued. Every call re-checks all but the rate: its context still belongs
// to the grant's session, access isn't revoked, the session is still eligible.
// A failed re-check revokes the grant; a revoked or ineligible session is
// refused at the next bind too, so binding again can't undo it. A check that
// couldn't be made now answers 503 and revokes nothing (§7.2).
//
//   POST /api/v1/agent/bind               x-agent-key  → a grant for the caller's session
//   GET  /api/v1/agent/tools              x-agent-key  → the tools agents may call
//   POST /api/v1/agent/tools/:name        x-agent-key, x-agent-grants → the tool's result
//   POST /api/v1/agent/ready              x-agent-key  → a relay's startup report recorded (evidence only: no grant)
//
// Milestone 1 adds two workbench routes (workbench token) to exercise delivery:
//   GET  /api/v1/messages                 the journal, newest first
//   POST /api/v1/dev/messages             { to: "<agent>:<session>", text } from the user, for verification
import type { IncomingMessage, ServerResponse } from "node:http";
import { createHash, randomUUID } from "node:crypto";
import { checkpointResult } from "../knowledge/contribution-checkpoints.ts";
import { type AgentTool, type AgentTools, PROJECT_MEMORY_TOOLS } from "./agent-tools.ts";
import type { AgentAccess } from "./access.ts";
import type { Projects } from "./projects.ts";
import { MAX_PRESENTED_GRANTS, type BindLimiter, type Grant, type Grants } from "./grants.ts";
import { validIntegrationId } from "../agents/types.ts";
import {
  toolAllowed,
  isUnavailable,
  type AgentIntegration,
  type CallContext,
  type Integrations,
  type Refusal,
  type SessionInfo,
  type Unavailable,
} from "./integration.ts";
import { keyMatches } from "./agent-key.ts";
import type { Messenger } from "./messenger.ts";
import { meetsTrust, SESSION_KEY, sessionKey, type AgentSessionPrincipal } from "./principal.ts";
import { catalogDigest, parseReport, READINESS, type Readiness } from "./readiness.ts";

export interface AgentApiDeps {
  integrations: Integrations;
  /** Isolated launch transport. Never participates in messaging or legacy unscoped discovery. */
  memoryIntegration?: AgentIntegration;
  grants: Grants;
  access: AgentAccess;
  bindLimiter: BindLimiter;
  projects: Projects;
  tools: AgentTools;
  messenger: Messenger;
  /** Relay startup reports (src/messaging/readiness.ts). Without it the route answers 404 and relays stay quiet. */
  readiness?: Readiness;
  /** Told after each relay report is recorded, with the reporting integration. */
  readinessReported?(integration: string): void;
  agentKey: () => string;
  readBody: (req: IncomingMessage) => Promise<any>;
  json: (res: ServerResponse, status: number, body: unknown) => void;
}

/** The call context from a request body and its connection. Everything in it is asserted by the caller. */
function contextOf(req: IncomingMessage, body: any): CallContext | string {
  if (!validIntegrationId(body?.integration)) return "Name the integration.";
  const meta = body.meta && typeof body.meta === "object" && !Array.isArray(body.meta) ? (body.meta as Record<string, unknown>) : undefined;
  const envSessionId = typeof body.envSessionId === "string" && body.envSessionId ? body.envSessionId : undefined;
  const clientPort = req.socket.remotePort;
  const serverPort = req.socket.localPort;
  return {
    integration: body.integration,
    envSessionId,
    meta,
    connection:
      clientPort && serverPort
        ? {
            clientPort,
            serverPort,
            get destroyed() {
              return req.socket.destroyed;
            },
          }
        : undefined,
  };
}

const relayIdOf = (body: any) => (typeof body?.relayId === "string" && /^[\w-]{1,64}$/.test(body.relayId) ? body.relayId : null);

/**
 * Who a bind or a tool call says it is from: its context, its relay, and the registered integration that resolves it.
 * Null when it names no such caller, which has then been answered with the reason. Still only what the caller asserts.
 */
async function callerOf(req: IncomingMessage, res: ServerResponse, deps: AgentApiDeps, lookup: (id: string) => AgentIntegration | undefined) {
  const body = await deps.readBody(req);
  const context = contextOf(req, body);
  const relayId = relayIdOf(body);
  if (typeof context === "string" || !relayId) {
    deps.json(res, 400, { error: typeof context === "string" ? context : "Name the relay." });
    return null;
  }
  const integration = lookup(context.integration);
  const identity = integration?.identity;
  if (!integration || !identity) {
    deps.json(res, 400, { error: `No integration ${context.integration} takes agent calls.` });
    return null;
  }
  return { body, context, relayId, integration, identity };
}

/**
 * Whether a resolved session may act now: the user hasn't revoked it or its agent, and its integration's session
 * source finds it visible and live. An integration without a session source has no eligible session.
 */
async function admitted(
  integration: AgentIntegration,
  principal: AgentSessionPrincipal,
  access: AgentAccess,
  anchor?: Readonly<Record<string, unknown>>,
): Promise<{ ok: true; session: SessionInfo } | Refusal | Unavailable> {
  const allowed = access.check(principal, integration.id);
  if (!allowed.ok) return allowed;
  if (!integration.sessions) return { ok: false, reason: `${integration.id} sessions can't take part in messaging.` };
  const eligible = await integration.sessions.eligibility(principal.sessionId, anchor);
  return eligible.ok ? { ok: true, session: eligible.session } : eligible;
}

/**
 * The tools a relay of `integration` is given before it binds: the catalog, narrowed by declarations. With no
 * integration (a legacy relay), only what every integration declares. Advisory: each call is decided when made.
 */
export function listedTools(tools: AgentTools, integrations: Integrations, integration: AgentIntegration | undefined, privateMemory?: AgentIntegration) {
  const scopes = integration ? [integration] : integrations.all().filter((i) => i.identity);
  return tools
    .list()
    .filter(
      (t) =>
        scopes.length > 0 &&
        scopes.every((i) => toolAllowed(i, t.name)) &&
        (!privateMemory || !toolAllowed(privateMemory, t.name) || integration === privateMemory),
    );
}

/**
 * The tool a session's call would be let through to, or null: one that is offered now, for a relay's integration that
 * takes agent calls, and declared by both that integration and the session's own. The dispatcher decides each call by
 * it, and a plan's card reads the same for a session it names (src/team-plans.ts).
 */
export function offeredTool(tools: AgentTools, relay: AgentIntegration | undefined, principal: AgentIntegration | undefined, name: string): AgentTool | null {
  const tool = tools.get(name);
  return tool && relay?.identity && toolAllowed(relay, name) && toolAllowed(principal, name) ? tool : null;
}

/** Seconds to wait after a check that couldn't be made now (at least one). */
const DEFAULT_UNAVAILABLE_MS = 2000;

/** An answer, kept as data so concurrent binds for the same context can share one. */
interface Answer {
  status: number;
  body: Record<string, unknown>;
  retryAfterMs?: number;
}

function send(res: ServerResponse, json: AgentApiDeps["json"], a: Answer) {
  if (a.retryAfterMs !== undefined) res.setHeader("retry-after", String(Math.max(1, Math.ceil(a.retryAfterMs / 1000))));
  json(res, a.status, a.body);
}

/** A check couldn't be made now: 503 with Retry-After. Never "bind", so the relay doesn't bind again because of it. */
function unavailableAnswer(u: Unavailable): Answer {
  const ms = Math.max(1000, u.retryAfterMs ?? DEFAULT_UNAVAILABLE_MS);
  return { status: 503, body: { error: `${u.reason} Try again shortly.`, unavailable: true, retryAfterMs: ms }, retryAfterMs: ms };
}

function unavailable(res: ServerResponse, json: AgentApiDeps["json"], u: Unavailable) {
  send(res, json, unavailableAnswer(u));
}

/** Binds running now, by integration, relay and call context: a concurrent bind for the same one shares the answer. */
const bindsInFlight = new WeakMap<Grants, Map<string, Promise<Answer>>>();

// One opaque object per engine-issued grant. A new grant, even for the same
// relay and principal, cannot claim the old object's approval.
const sessionBindings = new WeakMap<Grant, { binding: object; channel: string }>();
const memoryTools = new Set<string>(PROJECT_MEMORY_TOOLS);

function bindingFor(grant: Grant, channel: string) {
  const existing = sessionBindings.get(grant);
  if (existing) return existing.channel === channel ? existing.binding : undefined;
  const binding = Object.freeze({});
  sessionBindings.set(grant, { binding, channel });
  return binding;
}

/** Owner controls can outlive one request. Keep the HTTP request and its body out of these closures. */
function currentGrant(grants: Grants, grant: Grant, access: AgentAccess) {
  return {
    transportCurrent: () => grants.active(grant) && access.check(grant.principal, grant.integration).ok,
    sessionExpiresAt: () => grants.expiresAt(grant),
  };
}

/**
 * Resolves, admits and issues one bind. Asynchronous lookups run first; the user's access is checked again right
 * before the grant is issued, with nothing awaited in between, so a revocation during a lookup stops it. A reset of
 * agent access during the lookups stops it too (the grants' epoch).
 */
async function bindOnce(
  deps: AgentApiDeps,
  integration: AgentIntegration,
  context: CallContext,
  relayId: string,
  contextKey: string,
  freshPlacement: boolean,
): Promise<Answer> {
  const identity = integration.identity!;
  const epoch = deps.grants.epoch;
  const resolved = await identity.resolve(context);
  if (isUnavailable(resolved)) return unavailableAnswer(resolved);
  // metaKeys helps find where a client puts its session id (milestone 1); never values.
  if (!resolved.ok) return { status: 403, body: { error: resolved.reason, metaKeys: Object.keys(context.meta ?? {}) } };
  const admission = await admitted(integration, resolved.principal, deps.access, freshPlacement ? resolved.anchor : undefined);
  if (isUnavailable(admission)) return unavailableAnswer(admission);
  if (!admission.ok) return { status: 403, body: { error: admission.reason } };
  // The workspace canonical and its project, here for every integration alike (§7.3).
  // Only an uncached placement hint. It cannot supply a project or grant memory.
  const workspace = resolved.principal.workspace;
  const placed = freshPlacement && workspace ? deps.projects.contactPlacement(workspace) : deps.projects.place(workspace);
  if (freshPlacement && !placed) return { status: 403, body: { error: "The current project could not be established." } };
  const principal = { ...resolved.principal, workspace: placed?.workspace ?? resolved.principal.workspace, project: placed?.project ?? null };
  // Last, and synchronous up to issue(): the user's revocations as they stand now.
  const now = deps.access.check(principal, integration.id);
  if (!now.ok) return { status: 403, body: { error: now.reason } };
  const issued = deps.grants.issue(integration.id, relayId, contextKey, principal, resolved.anchor, Date.now(), epoch);
  if (!issued.ok && issued.kind === "reset")
    return unavailableAnswer({ ok: false, unavailable: true, reason: issued.reason, retryAfterMs: issued.retryAfterMs });
  if (!issued.ok) return { status: 429, body: { error: issued.reason, capacity: true, retryAfterMs: issued.retryAfterMs }, retryAfterMs: issued.retryAfterMs };
  // The identity check a bind makes just succeeded: noted for readiness (an observation; nothing reads it to allow a call).
  deps.readiness?.called(issued.grant);
  console.log(`[agent] bound a ${integration.id} relay to ${sessionKey(principal).slice(0, 20)} (${principal.trust})`);
  // contextKey lets the relay hold one grant per context, replacing the one this replaced.
  return { status: 200, body: { grant: issued.grant.token, contextKey, principal } };
}

/** POST /api/v1/messages/<id>/approve | decline: the user's decision on a held message. */
export const HELD_DECISION = /^\/api\/v1\/messages\/(m-[0-9a-f]{12})\/(approve|decline)$/;

/** Handles the agent API and milestone 1's workbench routes; false when the path isn't one of them. */
export async function handleAgentApi(req: IncomingMessage, res: ServerResponse, path: string, method: string, deps: AgentApiDeps): Promise<boolean> {
  const { integrations, grants, tools, messenger, json } = deps;
  const privateMemory = deps.memoryIntegration;
  const lookup = (id: string) => (privateMemory?.id === id ? privateMemory : integrations.get(id));

  if (path.startsWith("/api/v1/agent/")) {
    if (!keyMatches(req.headers["x-agent-key"] as string | undefined, deps.agentKey())) {
      json(res, 403, { error: "missing or wrong agent key" });
      return true;
    }

    if (method === "GET" && path === "/api/v1/agent/tools") {
      const scope = req.headers["x-agent-integration"];
      const integration = typeof scope === "string" ? lookup(scope) : undefined;
      if (scope !== undefined && !integration?.identity) {
        json(res, 400, { error: "Unknown tool discovery integration." });
        return true;
      }
      // Pre-bind discovery carries no authority. Legacy relays get only the common catalog.
      const listed = listedTools(tools, integrations, integration, privateMemory);
      // Instructions describe only the tools listed here, so the private memory relay gets none of the others'.
      const instructions = tools.instructions(listed.map((t) => t.name));
      // The digest names this exact list, so a relay can say later which list it gave its client.
      json(res, 200, { tools: listed, catalog: catalogDigest(listed), ...(instructions && { instructions }) });

      return true;
    }

    if (method === "POST" && path === "/api/v1/agent/ready") {
      const readiness = deps.readiness;
      if (!readiness) {
        json(res, 404, { error: "Readiness reports aren't taken here." });
        return true;
      }
      const report = parseReport(await deps.readBody(req));
      if (typeof report === "string") {
        json(res, 400, { error: report });
        return true;
      }
      // Only the integrations that take part in messaging: the private memory transport reports nothing.
      const integration = integrations.get(report.integration);
      const identity = integration?.identity;
      if (!integration || !identity) {
        json(res, 400, { error: "No readiness is kept for this integration." });
        return true;
      }
      if ("closed" in report) {
        readiness.close(report.integration, report.relayId);
        json(res, 200, { ok: true });
        return true;
      }
      // A report carries no `_meta`: only the relay's own connection and environment can name a session. The same
      // resolver a bind uses decides, under a rate limit of the reports' own. It issues nothing and admits nothing.
      const context = contextOf(req, { integration: report.integration, envSessionId: report.envSessionId ?? undefined });
      let contextKey: string | null = null;
      try {
        if (typeof context !== "string") contextKey = identity.grantContextKey(context);
      } catch {}
      const record = readiness.report(report, contextKey);
      // A summary for the agent, kept elsewhere (the Capability Registry). Its failure never fails a report.
      if (record) {
        try {
          deps.readinessReported?.(integration.id);
        } catch (error) {
          console.error("[readiness]", error);
        }
      }
      if (!record) {
        send(res, json, {
          status: 429,
          body: { error: "Too many relays are reporting: try again later.", retryAfterMs: READINESS.heartbeatMs },
          retryAfterMs: READINESS.heartbeatMs,
        });
        return true;
      }
      // A check that ties the relay to a session is later than any grant the relay holds for another session:
      // those grants stop counting as evidence (they still allow whatever they allowed).
      if (typeof context !== "string")
        await readiness.attribute(record, integration, context, (session, seq) => grants.supersede(integration.id, report.relayId, session, seq));
      // The current list's digest lets the relay tell its client when the list it advertised is no longer current.
      json(res, 200, { ok: true, heartbeatMs: READINESS.heartbeatMs, catalog: catalogDigest(listedTools(tools, integrations, integration, privateMemory)) });
      return true;
    }

    if (method === "POST" && path === "/api/v1/agent/bind") {
      const caller = await callerOf(req, res, deps, lookup);
      if (!caller) return true;
      const { body, context, relayId, integration, identity } = caller;
      // A bind identical to one already running shares its answer. Identical means the whole asserted context,
      // the connection included: the answer carries a grant, and a request whose own evidence wasn't checked must
      // never receive one (review of PR #34). Binds from different connections don't join; they still share the
      // expensive process reads (FreshRead).
      const contextKey = identity.grantContextKey(context);
      const freshPlacement = body.freshPlacement === true;
      const running = bindsInFlight.get(grants) ?? new Map<string, Promise<Answer>>();
      bindsInFlight.set(grants, running);
      const flightKey = JSON.stringify([
        integration.id,
        freshPlacement,
        relayId,
        contextKey,
        context.envSessionId ?? null,
        context.meta ?? null,
        context.connection?.clientPort ?? null,
        context.connection?.serverPort ?? null,
      ]);
      const joined = running.get(flightKey);
      if (joined) {
        send(res, json, await joined);
        return true;
      }
      // Before any process lookup: binding is the expensive path.
      const rate = deps.bindLimiter.take(integration.id, relayId); // the registered integration, never a provider or model name
      if (!rate.ok) {
        const seconds = Math.ceil(rate.retryAfterMs / 1000);
        send(res, json, {
          status: 429,
          body: { error: `Too many bindings: try again in ${seconds} s.`, retryAfterMs: rate.retryAfterMs },
          retryAfterMs: rate.retryAfterMs,
        });
        return true;
      }
      const bind = bindOnce(deps, integration, context, relayId, contextKey, freshPlacement).finally(() => running.delete(flightKey));
      running.set(flightKey, bind);
      send(res, json, await bind);
      return true;
    }

    const call = /^\/api\/v1\/agent\/tools\/([\w-]{1,64})$/.exec(path);
    if (method === "POST" && call) {
      const tool = tools.get(call[1]);
      if (!tool) {
        json(res, 404, { error: `No tool ${call[1]}.` });
        return true;
      }
      const caller = await callerOf(req, res, deps, lookup);
      if (!caller) return true;
      const { body, context, relayId, integration, identity } = caller;
      const presented = String(req.headers["x-agent-grants"] ?? "")
        .split(",")
        .map((t) => t.trim())
        .filter(Boolean)
        .slice(0, MAX_PRESENTED_GRANTS);
      const grant = grants.pick(presented, relayId, identity.grantContextKey(context));
      if (!grant || grant.integration !== context.integration) {
        json(res, 401, { error: "bind", reason: "No live grant for this session: bind again." });
        return true;
      }
      // Authoritative: both the relay's integration and the principal's must declare the tool. An unregistered
      // principal integration declares nothing, so it fails closed.
      if (
        (privateMemory && toolAllowed(privateMemory, tool.name) && (integration !== privateMemory || grant.principal.agent !== privateMemory.id)) ||
        !offeredTool(tools, integration, lookup(grant.principal.agent), tool.name)
      ) {
        json(res, 403, { error: "Tool is unavailable for this integration." });
        return true;
      }
      let sessionChannel: string | undefined;
      let sessionBinding: object | undefined;
      if (memoryTools.has(tool.name)) {
        if (!body.arguments || typeof body.arguments !== "object" || Array.isArray(body.arguments)) {
          json(res, 400, { error: "Expected project memory arguments." });
          return true;
        }
        const channel = req.headers["x-agent-memory-channel"];
        if (typeof channel !== "string" || !/^[a-f0-9]{64}$/.test(channel)) {
          grants.revoke(grant.token);
          json(res, 403, { error: "Refresh the Agent Connector MCP relay for project memory." });
          return true;
        }
        sessionChannel = createHash("sha256").update(channel).digest("hex");
        sessionBinding = bindingFor(grant, sessionChannel);
        if (!sessionBinding) {
          grants.revoke(grant.token);
          json(res, 403, { error: "Project memory belongs to a different relay connection." });
          return true;
        }
      }
      // Three outcomes kept apart: a mismatch revokes; "couldn't tell now" refuses this call only; a match goes on.
      const match = await identity.stillMatches(grant.principal, grant.anchor, context);
      if (sessionBinding && match !== true) tool.unverifiedBinding?.(sessionBinding);
      if (isUnavailable(match)) {
        unavailable(res, json, match);
        return true;
      }
      if (!match) {
        grants.revoke(grant.token);
        json(res, 401, { error: "bind", reason: "This call doesn't belong to the session its grant was issued for." });
        return true;
      }
      // This call's identity check succeeded: noted for readiness, which orders evidence by checks that succeeded,
      // never by when a grant was presented. An observation: what follows decides the call exactly as before.
      if (grants.observeVerified(grant) !== undefined) deps.readiness?.called(grant);
      if (sessionBinding && !(await identity.acceptsSessionBinding?.(grant.principal, context, grant.anchor))) {
        tool.unverifiedBinding?.(sessionBinding);
        json(res, 403, { error: "Project memory requires an unambiguous session binding." });
        return true;
      }
      // Attach a recipient only to this operation. Missing local evidence
      // cannot confer automatic access and does not change manual eligibility.
      const trust = sessionChannel ? integration.projectTrust : undefined;
      const profile = trust?.profile;
      let verified = false;
      if (trust && profile) {
        try {
          if (tool.wantsProjectProfile?.(grant.principal) !== false) {
            verified = (await trust.verify(grant.principal, context, grant.anchor)) === true;
          }
        } catch {
          // An optional process probe may fail. Never reuse an earlier verdict.
        }
      }
      // Revoked or no longer eligible: the grant ends, and the refusal isn't "bind" (binding again would fail too).
      // Eligibility that couldn't be checked now leaves the grant alone.
      // The registry may change between socket attribution and the last eligibility read.
      const admission = await admitted(integration, grant.principal, deps.access, sessionChannel ? grant.anchor : undefined);
      if (sessionBinding && !admission.ok) tool.unverifiedBinding?.(sessionBinding);
      if (isUnavailable(admission)) {
        unavailable(res, json, admission);
        return true;
      }
      const idempotencyKey = typeof body.idempotencyKey === "string" && /^[\w-]{1,80}$/.test(body.idempotencyKey) ? body.idempotencyKey : randomUUID();
      const args = body.arguments && typeof body.arguments === "object" && !Array.isArray(body.arguments) ? body.arguments : {};
      if (!admission.ok) {
        grants.revoke(grant.token);
        // A tool that keeps its own decision record (src/working-claims.ts) records the refusal of an identified caller.
        tool.refused?.({ principal: grant.principal, integration: grant.integration, idempotencyKey, args });
        json(res, 403, { error: admission.reason });
        return true;
      }
      if (!meetsTrust(grant.principal.trust, tool.requiredTrust)) {
        // Recorded and charged like any other refusal of an identified caller, by a tool that keeps its own record.
        tool.refused?.({ principal: grant.principal, integration: grant.integration, idempotencyKey, args }, "identity");
        json(res, 403, { error: `${tool.name} needs ${tool.requiredTrust} identity; this session has ${grant.principal.trust}.` });
        return true;
      }
      if (sessionChannel) {
        if (
          !integrations.checksOwnership ||
          !integrations.participation(grant.principal.agent, grant.principal.sessionId).ok ||
          integration !== integrations.get(grant.principal.agent) ||
          admission.session.agent !== grant.principal.agent ||
          admission.session.sessionId !== grant.principal.sessionId ||
          !grants.active(grant) ||
          !deps.access.check(grant.principal, grant.integration).ok
        ) {
          if (sessionBinding) tool.unverifiedBinding?.(sessionBinding);
          tool.refused?.({ principal: grant.principal, integration: grant.integration, idempotencyKey, args }, "identity");
          json(res, 403, { error: "Project memory requires an eligible, unambiguous session binding." });
          return true;
        }
        // Ordinary messaging may have bound before the project was registered.
        // Never retarget that grant. The relay retries once with a fresh binding,
        // and the new grant has no memory approvals.
        const live = admission.session.workspace && deps.projects.contactPlacement(admission.session.workspace);
        if (!live || live.workspace !== grant.principal.workspace || live.project?.id !== grant.principal.project?.id) {
          grants.revoke(grant.token);
          json(res, 401, { error: "bind", reason: "The session's project changed." });
          return true;
        }
      }
      const principalIntegration = lookup(grant.principal.agent);
      const operation = { tool: tool.name, args, idempotencyKey };
      if (integration.requestCall || principalIntegration?.requestCall) {
        const abort = new AbortController();
        const disconnected = () => abort.abort();
        res.once("close", disconnected);
        try {
          if (
            principalIntegration !== integration ||
            !integration.requestCall ||
            !integration.refuseCall ||
            !grants.active(grant) ||
            res.destroyed ||
            !(await integration.requestCall(grant.principal.sessionId, operation, abort.signal)) ||
            (await identity.stillMatches(grant.principal, grant.anchor, context)) !== true ||
            !(await admitted(integration, grant.principal, deps.access)).ok ||
            res.destroyed ||
            !grants.active(grant) ||
            lookup(grant.principal.agent) !== integration ||
            !deps.access.check(grant.principal, grant.integration).ok ||
            !offeredTool(tools, integration, integration, tool.name)
          ) {
            tool.refused?.({ principal: grant.principal, integration: grant.integration, idempotencyKey, args });
            json(res, 403, { error: "No current owner approval for this call." });
            return true;
          }
        } finally {
          res.off("close", disconnected);
        }
      }
      const refusal = principalIntegration?.refuseCall?.(grant.principal.sessionId, operation);
      if (refusal !== undefined) {
        tool.refused?.({ principal: grant.principal, integration: grant.integration, idempotencyKey, args });
        json(res, 403, { error: refusal });
        return true;
      }
      const afterResponse: Array<(outcome: "handed" | "unknown") => void> = [];
      // In flight: the grant isn't evicted or swept until the tool returns.
      const result = await grants.track(grant, () =>
        tool.run({
          sessionBinding,
          sessionChannel,
          projectProfile:
            verified && trust && integration.projectTrust === trust && trust.profile === profile && context.connection?.destroyed === false
              ? profile
              : undefined,
          peer: context.connection && {
            localPort: context.connection.serverPort,
            remotePort: context.connection.clientPort,
            get destroyed() {
              return req.socket.destroyed;
            },
          },
          integration: grant.integration,
          sessionWorkspace: admission.session.workspace,
          ...currentGrant(grants, grant, deps.access),
          principal: grant.principal,
          args,
          idempotencyKey,
          meta: context.meta,
          grantExpiresAt: grants.expiresAt(grant),
          afterResponse: (listener) => afterResponse.push(listener),
        }),
      );
      if (afterResponse.length) {
        let reported = false;
        const report = (outcome: "handed" | "unknown") => {
          if (reported) return;
          reported = true;
          for (const listener of afterResponse) {
            try {
              listener(outcome);
            } catch {}
          }
        };
        // A connection that closed while the tool ran won't emit again: its outcome is already unknown.
        if (res.destroyed || req.socket.destroyed) report("unknown");
        res.once("finish", () => report("handed"));
        res.once("close", () => report("unknown"));
      }
      // The tool ran to its end and is answered: the session's tools worked. An observation on the grant, nothing more.
      grants.observeWorked(grant, tool.name);
      // A fixed reminder, only where the session has both tools in its ordinary catalog.
      // The separate memory call still has to establish its own identity, placement and rights.
      const answer = checkpointResult(
        grant,
        tool.name,
        args,
        result,
        () =>
          !!grant.principal.project &&
          ["project_memory_status", "project_memory_contribute"].every((name) => !!offeredTool(tools, integration, lookup(grant.principal.agent), name)),
      );
      json(res, 200, { result: answer });
      return true;
    }

    json(res, 404, { error: "not found" });
    return true;
  }

  if (method === "GET" && path === "/api/v1/messages") {
    json(res, 200, messenger.journal.recent(100));
    return true;
  }

  // First-contact approval, the minimum milestone 4 needs (§15): the held messages, and the user's decision on one.
  // Workbench routes (default-deny): no agent, hook or relay credential reaches them.
  if (method === "GET" && path === "/api/v1/messages/held") {
    const nameOf = (agent: string) => deps.integrations.get(agent)?.name ?? agent;
    json(
      res,
      200,
      messenger.journal.held().map((m) => ({
        ...messenger.heldInfo(m),
        id: m.id,
        from: m.from.kind === "agent-session" ? { agent: m.from.agent, agentName: nameOf(m.from.agent), sessionId: m.from.sessionId } : { kind: m.from.kind },
        to: { agent: m.to.agent, agentName: nameOf(m.to.agent), sessionId: m.to.sessionId },
        text: m.text,
        reason: m.reason,
        requireReply: m.requireReply,
        createdAt: m.createdAt,
        expiresAt: m.expiresAt,
      })),
    );
    return true;
  }
  const decision = HELD_DECISION.exec(path);
  if (method === "POST" && decision) {
    const key = (await deps.readBody(req))?.decisionKey;
    const held = messenger.journal.get(decision[1]);
    if (held && (held.state !== "held" || key !== messenger.heldInfo(held).decisionKey)) {
      json(res, 409, { error: "This decision has changed. Refresh before deciding." });
      return true;
    }
    const result = decision[2] === "approve" ? await messenger.approve(decision[1], Date.now(), key) : messenger.decline(decision[1]);
    const pairApproved = held && messenger.heldInfo(held).pairApproved;
    if (result.unavailable) res.setHeader("Retry-After", String(Math.max(1, Math.ceil((result.retryAfterMs ?? 1000) / 1000))));
    json(res, result.unavailable ? 503 : result.id ? 200 : 404, {
      ...result,
      pairApproved,
      ...(result.unavailable ? { error: (pairApproved ? "Pair approved. " : "") + result.reason } : {}),
    });
    return true;
  }

  if (method === "POST" && path === "/api/v1/dev/messages") {
    const body = await deps.readBody(req);
    const m = typeof body?.to === "string" ? SESSION_KEY.exec(body.to) : null;
    if (!m) {
      json(res, 400, { error: 'Name the recipient as "<agent>:<session id>".' });
      return true;
    }
    const result = await messenger.send({
      from: { kind: "user" },
      presenter: "user",
      idempotencyKey: typeof body.idempotencyKey === "string" ? body.idempotencyKey : randomUUID(),
      to: { agent: m[1], sessionId: m[2] },
      text: body.text,
      fromAgentName: "the user, testing Agent Connector",
    });
    if (result.unavailable) res.setHeader("Retry-After", String(Math.max(1, Math.ceil((result.retryAfterMs ?? 1000) / 1000))));
    json(res, result.unavailable ? 503 : result.id ? 200 : 409, result);
    return true;
  }

  return false;
}
