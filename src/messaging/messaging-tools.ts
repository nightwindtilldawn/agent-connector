// The messaging tools agents call (docs/stage-7-design.md §7.7; contracts in
// §15, "Messaging tool contracts of milestone 4"): list_sessions shows exactly
// the session view, send_message hands a request to the messaging core, and
// get_replies (docs/pull-replies-design.md) reads the replies to a message the
// caller sent. All are thin: what may be seen is the SessionView's decision,
// what may be sent the guards' and limiters', what may be retrieved the
// messenger's. None knows any agent by name.
import type { AgentTool } from "./agent-tools.ts";
import { type Integrations, isUnavailable } from "./integration.ts";
import type { Messenger, RepliesResult, SendResult } from "./messenger.ts";
import type { MessagingPolicy } from "./policy.ts";
import { sessionKey } from "./principal.ts";
import type { SessionView } from "./session-view.ts";

/** Most sessions list_sessions returns. */
export const MAX_LISTED_SESSIONS = 200;

export interface MessagingToolDeps {
  messenger: Messenger;
  view: SessionView;
  integrations: Integrations;
  policy: () => MessagingPolicy;
}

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
}

/** The trust send_message needs (§7.1), declared to the registry and passed to the messenger. */
const SEND_TRUST = "routing" as const;

export function listSessionsTool(deps: MessagingToolDeps): AgentTool {
  return {
    name: "list_sessions",
    description:
      "Lists the agent sessions this session may message through Agent Connector (its own included, marked self), with whether each can receive a message now. Use an entry's id as send_message's `to`. Changes nothing.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    requiredTrust: "routing",
    async run(call) {
      const enabled = deps.policy().enabled;
      const visible = (await deps.view.visibleTo(call.principal)).slice(0, MAX_LISTED_SESSIONS);
      const sessions: ListedSession[] = visible.map((s) => {
        const integration = deps.integrations.get(s.agent);
        const base = { id: sessionKey(s), agent: s.agent, agentName: integration?.name ?? s.agent, sessionId: s.sessionId, title: s.title, self: s.self };
        const no = (reason: string): ListedSession => ({ ...base, canReceive: false, reason });
        if (s.self) return no("This is your own session.");
        if (!enabled) return no("Agent messaging is turned off in Agent Connector's Settings.");
        const delivery = integration?.delivery;
        if (!delivery) return no(`${base.agentName} sessions can't receive messages.`);
        const available = delivery.availability(s.sessionId, { from: call.principal });
        if (!available.ok) return no(available.reason);
        if (available.needsWake) return no("The session isn't open, and agent messages don't wake sessions.");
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
      'Sends a message to another agent session through Agent Connector. `to` is a session id from list_sessions ("<agent>:<session id>"); to answer a message you received, pass its id as `reply_to` (then `to` may be left out). Set `require_reply` to ask for an answer. Returns at once: queued (handed over), held (the user is asked first), or denied with the reason. Any answer arrives later as a message, once your turn ends. Set `reply_delivery: "pull"` only if you will keep working in this turn and check for the answer with get_replies; an answer that comes after your turn ends still arrives as your next message.',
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
            'How answers to this message come back. "native" (default): as your next message after your turn. "pull": while your turn runs, answers wait for get_replies; after it, they arrive as your next message.',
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
      'Checks, without waiting, for replies to a message this session sent with reply_delivery "pull", and hands over any that are waiting (they won\'t also arrive as messages). Call it at meaningful points in your work, never in a sleep loop. If nothing has come and you are genuinely blocked, end your turn: a reply that comes after your turn ends arrives as your next message. If the answer says stop, stop checking.',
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
