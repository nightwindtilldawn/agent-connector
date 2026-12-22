// The messaging tools agents call (docs/stage-7-design.md §7.7; contracts in
// §15, "Messaging tool contracts of milestone 4"): list_sessions shows exactly
// the session view, send_message hands a request to the messaging core, and
// get_replies (docs/pull-replies-design.md) reads the replies to a message the
// caller sent. All are thin: what may be seen is the SessionView's decision,
// what may be sent the guards' and limiters', what may be retrieved the
// messenger's. None knows any agent by name.
import type { ReadinessState, SessionReadiness } from "../api-types.ts";
import type { AgentTool, ToolCall } from "./agent-tools.ts";
import { type Integrations, isUnavailable } from "./integration.ts";
import type { Messenger, RepliesResult, SendResult } from "./messenger.ts";
import type { MessagingPolicy } from "./policy.ts";
import { sessionKey } from "./principal.ts";
import type { SessionView } from "./session-view.ts";
import type { ReadinessSubject } from "./readiness.ts";

/** Most sessions list_sessions returns. */
export const MAX_LISTED_SESSIONS = 200;

export interface MessagingToolDeps {
  messenger: Messenger;
  view: SessionView;
  integrations: Integrations;
  policy: () => MessagingPolicy;
  /** Each listed session's tool readiness now, keyed "<agent>:<session id>" (src/messaging/readiness.ts). */
  readiness?: (sessions: ReadinessSubject[]) => Promise<Map<string, SessionReadiness>>;
  /**
   * Whether this caller may see other sessions' readiness: one the owner designated to hand out work, as the
   * working state decides it for this call. Every caller sees its own.
   */
  seesPeerReadiness?: (call: ToolCall) => boolean;
}

/** The six answers alone, for another session: yes, no or unknown each. */
export type ReadinessSummary = { [K in Exclude<keyof SessionReadiness, "unattributedRelays">]: ReadinessState };

export interface ListedSession {
  /** "<agent>:<sessionId>": what send_message takes as `to`. */
  id: string;
  agent: string;
  agentName: string;
  sessionId: string;
  title: string | null;
  self: boolean;
  canReceive: boolean;
  reason?: string;
  /**
   * What is known now about this session's Agent Connector tools: in full for the caller's own session, the six
   * answers alone for others, and only for a caller that may see them. Evidence, not permission.
   */
  tools?: SessionReadiness | ReadinessSummary;
}

const summary = (r: SessionReadiness): ReadinessSummary => ({
  supported: r.supported.state,
  connected: r.connected.state,
  advertised: r.advertised.state,
  sessionVerified: r.sessionVerified.state,
  authorized: r.authorized.state,
  observedWorking: r.observedWorking.state,
});

/** The trust send_message needs (§7.1), declared to the registry and passed to the messenger. */
const SEND_TRUST = "routing" as const;

export function listSessionsTool(deps: MessagingToolDeps): AgentTool {
  return {
    name: "list_sessions",
    description:
      "Lists the agent sessions this session may message through Agent Connector (its own included, marked self), with whether each can receive a message now. `tools`, where shown, says what is known about a session's Agent Connector tools: supported, connected, advertised, sessionVerified, authorized and observedWorking, each true, false or unknown; it grants nothing. Use an entry's id as send_message's `to`. Changes nothing.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    requiredTrust: "routing",
    async run(call) {
      const enabled = deps.policy().enabled;
      const visible = (await deps.view.visibleTo(call.principal)).slice(0, MAX_LISTED_SESSIONS);
      // Readiness is shown, never used: what follows decides canReceive exactly as it did without it.
      let peers = false;
      try {
        peers = deps.seesPeerReadiness?.(call) === true;
      } catch {}
      const shown = visible.filter((s) => s.self || peers);
      const readiness =
        deps.readiness && shown.length
          ? await deps.readiness(shown.map((s) => ({ agent: s.agent, sessionId: s.sessionId, workspace: s.workspace, listed: true }))).catch(() => undefined)
          : undefined;
      const sessions: ListedSession[] = visible.map((s) => {
        const integration = deps.integrations.get(s.agent);
        const known = readiness?.get(sessionKey(s));
        const base = {
          id: sessionKey(s),
          agent: s.agent,
          agentName: integration?.name ?? s.agent,
          sessionId: s.sessionId,
          title: s.title,
          self: s.self,
          ...(known && { tools: s.self ? known : summary(known) }),
        };
        const no = (reason: string): ListedSession => ({ ...base, canReceive: false, reason });
        if (s.self) return no("This is your own session.");
        if (!enabled) return no("Agent messaging is turned off in Agent Connector's Settings.");
        const delivery = integration?.delivery;
        if (!delivery) return no(`${base.agentName} sessions can't receive messages.`);
        const available = delivery.availability(s.sessionId, { from: call.principal });
        if (!available.ok) return no(available.reason);
        if (available.needsWake) return no("The session isn't open, and agent messages don't wake sessions.");
        if (delivery.nativeBlocked) return no(delivery.nativeBlocked);
        return { ...base, canReceive: true };
      });
      return { messaging: { enabled }, sessions };
    },
  };
}

/** "<agent>:<sessionId>" → its parts; the agent id has no colon, the session id may. */
function parseTo(to: unknown): { agent: string; sessionId: string } | null | undefined {
  if (to === undefined || to === null || to === "") return undefined;
  if (typeof to !== "string") return null;
  const i = to.indexOf(":");
  if (i < 1 || i === to.length - 1) return null;
  return { agent: to.slice(0, i), sessionId: to.slice(i + 1) };
}

export function sendMessageTool(deps: MessagingToolDeps): AgentTool {
  return {
    name: "send_message",
    description:
      'Use only for intentional active contact. Delivery can start a recipient turn. Prefer list_tasks and review_task for passive review coordination where available. Set `to` to a session id from list_sessions ("<agent>:<session id>") or pass the received message id as `reply_to`. Set `require_reply` to ask for an answer. Returns queued, held for user approval, or denied with the reason. Set `reply_delivery: "pull"` to collect answers with get_replies. This does not make the original send passive. Billing restrictions can prevent native delivery even after your turn ends.',
    inputSchema: {
      type: "object",
      properties: {
        to: { type: "string", description: 'The recipient, as list_sessions names it: "<agent>:<session id>".' },
        text: { type: "string", description: "The message." },
        reply_to: { type: "string", description: "The id of the message this answers (m-…)." },
        require_reply: { type: "boolean", description: "Ask the recipient to answer." },
        reply_delivery: {
          type: "string",
          enum: ["native", "pull"],
          description:
            'How answers to this message come back. "native" (default) requests a new turn. "pull" waits for get_replies. Native fallback after your turn requires billing support.',
        },
      },
      required: ["text"],
      additionalProperties: false,
    },
    requiredTrust: SEND_TRUST,
    async run(call): Promise<SendResult> {
      const { to, text, reply_to: replyTo, require_reply: requireReply, reply_delivery: replyDelivery } = call.args;
      const recipient = parseTo(to);
      if (recipient === null) return { id: null, state: "denied", reason: 'Name the recipient as list_sessions does: "<agent>:<session id>".' };
      if (replyTo !== undefined && typeof replyTo !== "string") return { id: null, state: "denied", reason: "reply_to must be a message id." };
      if (requireReply !== undefined && typeof requireReply !== "boolean") return { id: null, state: "denied", reason: "require_reply must be true or false." };
      if (replyDelivery !== undefined && replyDelivery !== "native" && replyDelivery !== "pull")
        return { id: null, state: "denied", reason: 'reply_delivery must be "native" or "pull".' };
      const p = call.principal;
      // The sender's title for the recipient's header, if it can be had now (it's cosmetic: never a reason to refuse).
      let fromTitle: string | null = null;
      try {
        const e = await deps.integrations.get(p.agent)?.sessions?.eligibility(p.sessionId);
        if (e && !isUnavailable(e) && e.ok) fromTitle = e.session.title;
      } catch {}
      return deps.messenger.send({
        from: p,
        presenter: sessionKey(p),
        originIntegration: call.integration ?? p.agent,
        idempotencyKey: call.idempotencyKey,
        to: recipient ?? null,
        text: text as string,
        replyTo: (replyTo as string | undefined) ?? null,
        requireReply: Boolean(requireReply),
        requiredTrust: SEND_TRUST, // the same level the tool declares: one value, not two
        fromTitle,
        replyDelivery,
      });
    },
  };
}

export function getRepliesTool(deps: MessagingToolDeps): AgentTool {
  return {
    name: "get_replies",
    description:
      'Checks, without waiting, for replies to a message this session sent with reply_delivery "pull", and hands over any that are waiting (they won\'t also arrive as messages). Call it at meaningful points in your work, never in a sleep loop. If nothing has come and you are genuinely blocked, end your turn. Where native billing is unsupported, later replies wait for a future get_replies call in this session. If the answer says stop, stop checking.',
    inputSchema: {
      type: "object",
      properties: { message_id: { type: "string", description: "The id of the message you sent (m-…), as send_message returned it." } },
      required: ["message_id"],
      additionalProperties: false,
    },
    requiredTrust: SEND_TRUST,
    async run(call): Promise<RepliesResult> {
      return deps.messenger.getReplies({ caller: call.principal, messageId: call.args.message_id });
    },
  };
}
