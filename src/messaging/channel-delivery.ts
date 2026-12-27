import type { ClaudeChannel } from "../claude-channel.ts";
import type { Delivery, WorkbenchReplies } from "./integration.ts";

export function channelReplies(channel: ClaudeChannel): WorkbenchReplies {
  return {
    send: (id, text) => channel.leave(id, text),
    status: (id, receipt) => channel.status(id, receipt),
    read: (id, receipt) => channel.read(id, receipt),
    checkedIn: () => channel.reachable(),
    tidy: () => channel.tidy(),
  };
}

/** The same channel with journal ids and runtime evidence for the delivery follower. */
export function channelDelivery(channel: ClaudeChannel, name: string): Delivery {
  return {
    pendingTimeoutMs: channel.pendingTimeoutMs,
    pendingActive: (session, id, now) => channel.submitting(session, id, now),
    availability(sessionId) {
      return channel.canReach(sessionId)
        ? { ok: true, needsWake: false }
        : { ok: false, reason: "The session isn't running, or the Agent Connector plugin isn't loaded in it." };
    },
    async dispatch(sessionId, message) {
      const left = channel.leave(sessionId, message.text, message.id);
      return "error" in left ? { state: "refused", reason: left.error } : { state: "queued", receipt: left.id };
    },
    observe(sessionId, message) {
      let status: ReturnType<ClaudeChannel["read"]>;
      try {
        status = channel.read(sessionId, message.receipt ?? message.id);
      } catch {
        // It is there and can't be read now, a receipt its client is still writing for one. That is no sign that it is
        // gone: it is asked about again, so what the client says next, a refusal too, is still taken in.
        return "pending";
      }
      if (!status) return "unknown";
      if (status.state === "started") return "observed";
      if (status.state === "refused") return { failed: status.reason ?? `${name} didn't take it.` };
      return "pending";
    },
    purge: (sessionId, id) => channel.purge(sessionId, id),
  };
}
