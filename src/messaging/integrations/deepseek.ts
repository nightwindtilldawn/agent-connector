import { CHECK_IN_LIFETIME_MS, type ClaudeChannel } from "../../claude-channel.ts";
import { deepseekTurnOpen } from "../../agents/deepseek.ts";
import { processEvidence, SessionProcesses } from "../../live.ts";
import type { TurnEvidence } from "../../turn-records.ts";
import { channelDelivery, channelReplies } from "../channel-delivery.ts";
import type { AgentIntegration, SessionLog } from "../integration.ts";

/**
 * What Agent Connector's plugin in the Harness shows for a session now, for turn records (src/turn-records.ts). The
 * Harness itself keeps no list of its running sessions or processes. The plugin, where it is installed, says every
 * few seconds that the session is open and in which process. A Harness that died says nothing more: then that
 * process is asked about. "gone" is said of the process alone, and only for a turn that began while it was known
 * alive (SessionProcesses).
 *
 * The plugin's word that a session ended isn't proof: it says so too when it is itself unloaded, with the session
 * running on. It doesn't name the process then, so the one it named before is asked about. Without the plugin
 * nothing can be known, and its silence means nothing: "unknown".
 */
export function deepseekTurnEvidence(channel: ClaudeChannel, log: SessionLog, evidence = processEvidence, now: () => number = Date.now, ticks?: () => number) {
  const processes = new SessionProcesses(evidence, now, ticks);
  return async (id: string, turnAt: number, readAt?: number): Promise<TurnEvidence> => {
    const said = channel.lastCheckIn(id);
    if (!said) return "unknown";
    // (An older plugin names no process.)
    const named = "at" in said && said.pid !== undefined ? { pid: said.pid, at: said.at, open: now() - said.at < CHECK_IN_LIFETIME_MS } : undefined;
    const found = await processes.look(id, turnAt, named, log(id)?.at ?? null, readAt);
    return found === "running" && !named?.open ? "unknown" : found;
  };
}

export function deepseekIntegration(channel?: ClaudeChannel, log: SessionLog = () => undefined): AgentIntegration {
  return {
    id: "deepseek",
    teamOverview: true,
    name: "DeepSeek Harness",
    billing: { note: "Platform balances are for display. This channel cannot enforce a spending limit or verify local inference." },
    replies: channel && channelReplies(channel),
    delivery: channel && channelDelivery(channel, "DeepSeek Harness"),
    ...(channel && { turnEvidence: deepseekTurnEvidence(channel, log) }),
    workbench: {
      state: (_id, file, at) => (file ? (deepseekTurnOpen(file) && Date.now() - at < 30 * 60_000 ? "running" : "closed") : undefined),
      // Presence supports requests and turn tracking, but the plugin cannot verify billing.
      footer: (s) =>
        s.reachable
          ? { kind: "readonly", title: "Continue in DeepSeek Harness. Billing cannot be verified." }
          : { kind: "offline", title: "Not open in DeepSeek Harness. Replies stay disabled even when connected." },
    },
  };
}
