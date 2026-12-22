// The workbench's messaging controls (docs/stage-7-design.md §7.2, §7.3, §7.7):
// agent access (revoke, restore, reset), registered project folders, directions
// between projects and pair approvals. Workbench routes: src/workbench-auth.ts
// lets only a workbench credential reach them (no route here is in its table),
// so no agent, hook or relay credential can. Settings shows them in milestone 6.
//
//   GET  /api/v1/messaging/access               revocations
//   POST /api/v1/messaging/access               { action: "revoke" | "restore", session?: "<agent>:<id>", integration?, reason? }
//   POST /api/v1/messaging/access/reset         a new agent key; every grant ends
//   GET  /api/v1/messaging/projects             registered folders and directions
//   POST /api/v1/messaging/projects             { action: "register" | "unregister", path }
//   POST /api/v1/messaging/directions           { action: "allow" | "remove", from, to, replies? }
//   GET  /api/v1/messaging/pairs                approved pairs
//   POST /api/v1/messaging/pairs                { action: "approve" | "revoke", a, b }
//   GET  /api/v1/messaging/readiness            what is known now about each open session's Agent Connector tools
import type { IncomingMessage, ServerResponse } from "node:http";
import type { AccessSubject, AgentAccess } from "./access.ts";
import type { Grants } from "./grants.ts";
import type { Projects } from "./projects.ts";

import type { WorkbenchMessage } from "./workbench-types.ts";
import type { Messenger } from "./messenger.ts";
import { POLICY_BOUNDS, type PolicyStore } from "./policy.ts";

export interface MessagingWorkbenchDeps {
  messenger?: Messenger;
  policy?: PolicyStore;
  access: AgentAccess;
  onAccessRevoked?: (subject: AccessSubject) => void;
  grants: Grants;
  projects: Projects;
  /** Writes a new agent key and ends every grant. */
  resetAgentKey?: () => void;
  /** Each open session's tool readiness now (src/messaging/readiness.ts). Read-only: it decides nothing. */
  readinessView?: () => Promise<unknown>;
  readBody: (req: IncomingMessage) => Promise<any>;
  json: (res: ServerResponse, status: number, body: unknown) => void;
}

function subjectOf(body: any): AccessSubject | null {
  if (typeof body?.session === "string") {
    const m = /^([\w-]{1,40}):([\w-]{1,128})$/.exec(body.session);
    return m ? { kind: "session", agent: m[1], sessionId: m[2] } : null;
  }
  if (typeof body?.integration === "string" && /^[\w-]{1,40}$/.test(body.integration)) return { kind: "integration", integration: body.integration };
  return null;
}

/** Handles the messaging workbench routes; false when the path isn't one of them. The caller has checked the credential. */
export async function handleMessagingWorkbench(
  req: IncomingMessage,
  res: ServerResponse,
  path: string,
  method: string,
  deps: MessagingWorkbenchDeps,
): Promise<boolean> {
  const { access, grants, projects } = deps;
  const policyRoute = path === "/api/v1/policy";
  if (!policyRoute && !path.startsWith("/api/v1/messaging/")) return false;
  const reply = (status: number, body: unknown) => {
    deps.json(res, status, body);
    return true;
  };

  const { messenger, policy } = deps;
  if (path === "/api/v1/messaging/messages" && method === "GET" && messenger) {
    const exchanges = new Map<string, WorkbenchMessage["exchange"]>();
    const details = (id: string) => {
      if (!exchanges.has(id)) {
        const exchange = messenger.exchanges.get(id);
        exchanges.set(id, exchange ? { ...exchange, participants: messenger.exchanges.participants(id) } : null);
      }
      return exchanges.get(id) ?? null;
    };
    const messages: WorkbenchMessage[] = messenger.journal
      .workbenchRows()
      .map(({ grantSession, idempotencyKey, originIntegration, contactContext, contactGrant, ...message }) => ({
        ...message,
        ...(message.state === "held" ? messenger.heldInfo(message) : {}),
        resendOriginKnown: message.from.kind !== "agent-session" || !!originIntegration,
        from: message.from.kind === "agent-session" ? { agent: message.from.agent, sessionId: message.from.sessionId } : { kind: message.from.kind },
        exchange: details(message.exchangeId),
      }));
    return reply(200, messages);
  }
  if ((policyRoute || path === "/api/v1/messaging/policy") && policy) {
    if (method === "GET") return reply(200, policyRoute ? policy.get() : { policy: policy.get(), bounds: POLICY_BOUNDS });
    if (method === (policyRoute ? "PUT" : "POST")) {
      const result = policy.update(await deps.readBody(req));
      if (!result.ok) return reply(400, { error: result.problems.join(" ") });
      messenger?.audit.record({ kind: "user" }, "change-policy", null, "updated", null);
      messenger?.emit("policy", { schema: "policy-event/1", type: "changed", at: Date.now() });
      return reply(200, result.policy);
    }
  }
  if (messenger) {
    if (path === "/api/v1/messaging/cleanup") {
      if (method === "GET") return reply(200, { pending: messenger.cleanupPending() });
      if (method === "POST") {
        const pending = messenger.retryCleanup();
        messenger.audit.record({ kind: "user" }, "retry-cleanup", null, pending ? "partial" : "cleared", String(pending));
        return reply(200, { pending });
      }
    }
    if (path === "/api/v1/messaging/purge" && method === "POST") {
      if ((await deps.readBody(req))?.confirmed !== true) return reply(400, { error: "Confirm clearing local message content." });
      return reply(200, messenger.purge());
    }
    const resend = /^\/api\/v1\/messaging\/messages\/(m-[0-9a-f]{12})\/resend$/.exec(path);
    if (resend && method === "POST") {
      const body = await deps.readBody(req);
      if (body?.confirmed !== true) return reply(400, { error: "Confirm possible duplicate delivery or execution." });
      const result = await messenger.sendAgain(resend[1], body.idempotencyKey);
      return reply(result.unavailable ? 503 : 200, result.unavailable ? { error: result.reason } : result);
    }
    const exchange = /^\/api\/v1\/messaging\/exchanges\/(m-[0-9a-f]{12})\/(stop|extend)$/.exec(path);
    if (exchange && method === "POST") {
      const ok = exchange[2] === "stop" ? messenger.stopExchange(exchange[1]) : messenger.extendExchange(exchange[1], (await deps.readBody(req))?.more);
      return reply(ok ? 200 : 409, ok ? { ok } : { error: "The exchange cannot be changed." });
    }
  }

  if (path === "/api/v1/messaging/readiness" && method === "GET") {
    if (!deps.readinessView) return reply(501, { error: "Tool readiness isn't available here." });
    return reply(200, await deps.readinessView());
  }

  if (path === "/api/v1/messaging/access") {
    if (method === "GET") return reply(200, { revocations: access.list() });
    if (method !== "POST") return false;
    const body = await deps.readBody(req);
    const subject = subjectOf(body);
    if (!subject) return reply(400, { error: 'Name a session ("<agent>:<id>") or an integration.' });
    if (body.action === "revoke") {
      const reason = typeof body.reason === "string" ? body.reason.slice(0, 200) : null;
      access.revoke(subject, reason);
      deps.onAccessRevoked?.(subject);
      // Its live grants end now; binding again is refused by the record.
      const ended = subject.kind === "session" ? grants.revokeSession(`${subject.agent}:${subject.sessionId}`) : grants.revokeIntegration(subject.integration);
      return reply(200, { revoked: true, grantsEnded: ended });
    }
    if (body.action === "restore") return reply(200, { restored: access.restore(subject) });
    return reply(400, { error: 'action: "revoke" or "restore"' });
  }

  if (path === "/api/v1/messaging/access/reset" && method === "POST") {
    if (!deps.resetAgentKey) return reply(501, { error: "Resetting agent access isn't available here." });
    deps.resetAgentKey();
    return reply(200, { reset: true });
  }

  if (path === "/api/v1/messaging/contact") {
    if (method === "GET") return reply(200, { selections: projects.consents.list(), manual: projects.manualPairs() });
    if (method !== "POST") return false;
    const body = await deps.readBody(req);
    const enabled = policy?.get().firstContactApproval;
    if (body?.action === "preview" && typeof body.path === "string" && enabled) {
      const preview = projects.consents.preview(body.path);
      return preview ? reply(200, preview) : reply(409, { error: "Choose a current project with a verifiable local root that is not already selected." });
    }
    const changed =
      body?.action === "remove" && typeof body.revision === "string"
        ? projects.consents.remove(body.revision)
        : enabled && body?.action === "add" && body.confirmed === true && typeof body.confirmation === "string" && projects.consents.add(body.confirmation);
    if (changed) messenger?.emit("policy", { schema: "policy-event/1", type: "changed", at: Date.now() });
    return changed ? reply(200, { ok: true }) : reply(409, { error: "The selection is stale or unavailable. Check first-contact settings and confirm again." });
  }

  if (path === "/api/v1/messaging/projects") {
    if (method === "GET") return reply(200, { registered: projects.registered(), directions: projects.directions() });
    if (method !== "POST") return false;
    const body = await deps.readBody(req);
    if (body?.action === "register") {
      const r = projects.register(body.path);
      return reply(r.ok ? 200 : 400, r.ok ? { root: r.root } : { error: r.reason });
    }
    if (body?.action === "unregister" && typeof body.path === "string") return reply(200, { removed: projects.unregister(body.path) });
    return reply(400, { error: 'action: "register" or "unregister", with path' });
  }

  if (path === "/api/v1/messaging/directions" && method === "POST") {
    const body = await deps.readBody(req);
    if (typeof body?.from !== "string" || typeof body?.to !== "string") return reply(400, { error: "Name the projects: from, to." });
    if (body.action === "allow") {
      const ok = projects.allow(body.from, body.to, body.replies !== false);
      return reply(ok ? 200 : 400, ok ? { allowed: true } : { error: "A direction joins two different projects." });
    }
    if (body.action === "remove") return reply(200, { removed: projects.removeDirection(body.from, body.to) });
    return reply(400, { error: 'action: "allow" or "remove"' });
  }

  if (path === "/api/v1/messaging/pairs") {
    if (method === "GET") return reply(200, { pairs: projects.pairs() });
    if (method !== "POST") return false;
    const body = await deps.readBody(req);
    const a = typeof body?.a === "string" ? body.a : "";
    const b = typeof body?.b === "string" ? body.b : "";
    if (body?.action === "approve") {
      const ok = projects.approvePair(a, b);
      if (ok) messenger?.emit("policy", { schema: "policy-event/1", type: "changed", at: Date.now() });
      return reply(ok ? 200 : 400, ok ? { approved: true } : { error: 'Name two different sessions as "<agent>:<id>".' });
    }
    if (body?.action === "revoke") {
      const ok = projects.revokePair(a, b);
      if (ok) messenger?.emit("policy", { schema: "policy-event/1", type: "changed", at: Date.now() });
      return reply(ok ? 200 : 400, ok ? { revoked: true } : { error: "Choose two different sessions." });
    }
    return reply(400, { error: 'action: "approve" or "revoke"' });
  }

  return false;
}
