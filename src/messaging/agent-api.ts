// The agent API (docs/stage-7-design.md §7.2, §7.7): what relays may do, apart
// from the workbench API. A relay presents the agent key only to bind; every
// tool call presents its grants. Policy, approvals and grants themselves are
// never reachable here.
//
//   POST /api/v1/agent/bind               x-agent-key  → a grant for the caller's session
//   GET  /api/v1/agent/tools              x-agent-key  → the tools agents may call
//   POST /api/v1/agent/tools/:name        x-agent-key, x-agent-grants → the tool's result
//
// Milestone 1 adds two workbench routes (workbench token) to exercise delivery:
//   GET  /api/v1/messages                 the journal, newest first
//   POST /api/v1/dev/messages             { to: "<agent>:<session>", text } from the user, for verification
import type { IncomingMessage, ServerResponse } from "node:http";
import { randomUUID } from "node:crypto";
import type { AgentTools } from "./agent-tools.ts";
import type { Grants } from "./grants.ts";
import type { CallContext, Integrations } from "./integration.ts";
import { keyMatches } from "./agent-key.ts";
import type { Messenger } from "./messenger.ts";
import { meetsTrust, sessionKey } from "./principal.ts";

export interface AgentApiDeps {
  integrations: Integrations;
  grants: Grants;
  tools: AgentTools;
  messenger: Messenger;
  agentKey: () => string;
  readBody: (req: IncomingMessage) => Promise<any>;
  json: (res: ServerResponse, status: number, body: unknown) => void;
}

const MAX_PRESENTED_GRANTS = 32;

/** The call context from a request body and its connection. Everything in it is asserted by the caller. */
function contextOf(req: IncomingMessage, body: any): CallContext | string {
  if (typeof body?.integration !== "string" || !/^[\w-]{1,40}$/.test(body.integration)) return "Name the integration.";
  const meta = body.meta && typeof body.meta === "object" && !Array.isArray(body.meta) ? (body.meta as Record<string, unknown>) : undefined;
  const envSessionId = typeof body.envSessionId === "string" && body.envSessionId ? body.envSessionId : undefined;
  const clientPort = req.socket.remotePort;
  const serverPort = req.socket.localPort;
  return {
    integration: body.integration,
    envSessionId,
    meta,
    connection: clientPort && serverPort ? { clientPort, serverPort } : undefined,
  };
}

const relayIdOf = (body: any) => (typeof body?.relayId === "string" && /^[\w-]{1,64}$/.test(body.relayId) ? body.relayId : null);

/** Handles the agent API and milestone 1's workbench routes; false when the path isn't one of them. */
export async function handleAgentApi(req: IncomingMessage, res: ServerResponse, path: string, method: string, deps: AgentApiDeps): Promise<boolean> {
  const { integrations, grants, tools, messenger, json } = deps;

  if (path.startsWith("/api/v1/agent/")) {
    if (!keyMatches(req.headers["x-agent-key"] as string | undefined, deps.agentKey())) {
      json(res, 403, { error: "missing or wrong agent key" });
      return true;
    }

    if (method === "GET" && path === "/api/v1/agent/tools") {
      json(res, 200, { tools: tools.list() });
      return true;
    }

    if (method === "POST" && path === "/api/v1/agent/bind") {
      const body = await deps.readBody(req);
      const context = contextOf(req, body);
      const relayId = relayIdOf(body);
      if (typeof context === "string" || !relayId) {
        json(res, 400, { error: typeof context === "string" ? context : "Name the relay." });
        return true;
      }
      const identity = integrations.get(context.integration)?.identity;
      if (!identity) {
        json(res, 400, { error: `No integration ${context.integration} takes agent calls.` });
        return true;
      }
      const resolved = await identity.resolve(context);
      if (!resolved.ok) {
        // metaKeys helps find where a client puts its session id (milestone 1); never values.
        json(res, 403, { error: resolved.reason, metaKeys: Object.keys(context.meta ?? {}) });
        return true;
      }
      const grant = grants.issue(context.integration, relayId, identity.grantContextKey(context), resolved.principal, resolved.anchor);
      console.log(`[agent] bound a ${context.integration} relay to ${sessionKey(resolved.principal).slice(0, 20)} (${resolved.principal.trust})`);
      json(res, 200, { grant: grant.token, principal: resolved.principal });
      return true;
    }

    const call = /^\/api\/v1\/agent\/tools\/([\w-]{1,64})$/.exec(path);
    if (method === "POST" && call) {
      const tool = tools.get(call[1]);
      if (!tool) {
        json(res, 404, { error: `No tool ${call[1]}.` });
        return true;
      }
      const body = await deps.readBody(req);
      const context = contextOf(req, body);
      const relayId = relayIdOf(body);
      if (typeof context === "string" || !relayId) {
        json(res, 400, { error: typeof context === "string" ? context : "Name the relay." });
        return true;
      }
      const identity = integrations.get(context.integration)?.identity;
      if (!identity) {
        json(res, 400, { error: `No integration ${context.integration} takes agent calls.` });
        return true;
      }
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
      if (!identity.stillMatches(grant.principal, grant.anchor, context)) {
        grants.revoke(grant.token);
        json(res, 401, { error: "bind", reason: "This call doesn't belong to the session its grant was issued for." });
        return true;
      }
      if (!meetsTrust(grant.principal.trust, tool.requiredTrust)) {
        json(res, 403, { error: `${tool.name} needs ${tool.requiredTrust} identity; this session has ${grant.principal.trust}.` });
        return true;
      }
      const idempotencyKey = typeof body.idempotencyKey === "string" && /^[\w-]{1,80}$/.test(body.idempotencyKey) ? body.idempotencyKey : randomUUID();
      const args = body.arguments && typeof body.arguments === "object" && !Array.isArray(body.arguments) ? body.arguments : {};
      const result = await tool.run({ principal: grant.principal, args, idempotencyKey, meta: context.meta, grantExpiresAt: grant.usedAt + 10 * 60_000 });
      json(res, 200, { result });
      return true;
    }

    json(res, 404, { error: "not found" });
    return true;
  }

  if (method === "GET" && path === "/api/v1/messages") {
    json(res, 200, messenger.journal.recent(100));
    return true;
  }

  if (method === "POST" && path === "/api/v1/dev/messages") {
    const body = await deps.readBody(req);
    const m = typeof body?.to === "string" ? /^([\w-]{1,40}):([\w-]{1,128})$/.exec(body.to) : null;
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
    json(res, result.id ? 200 : 409, result);
    return true;
  }

  return false;
}
