import { CHECK_IN_LIFETIME_MS, type ClaudeChannel } from "../../claude-channel.ts";
import { deepseekTurnOpen } from "../../agents/deepseek.ts";
import { processEvidence, processSince } from "../../live.ts";
import type { TurnEvidence } from "../../turn-records.ts";
import { channelDelivery, channelReplies } from "../channel-delivery.ts";
import type { AgentIntegration, SessionLog } from "../integration.ts";

/**
 * What Agent Connector's plugin in the Harness shows for a session now, for turn records (src/turn-records.ts). The
 * Harness itself keeps no list of its running sessions or processes. The plugin, where it is installed, says every
 * few seconds that the session is open and in which process. A Harness that died says nothing more: then that
 * process is asked about. "gone" is said of the process alone.
 *
 * The plugin's word that a session ended isn't proof: it says so too when it is itself unloaded, with the session
 * running on. It doesn't name the process then, so the one it named before is remembered and asked about.
 *
 * Without the plugin nothing can be known, and its silence means nothing: "unknown". So it is where the session's
 * log goes on well after the plugin's last word: the session runs on in a Harness that doesn't have it.
 */
export function deepseekTurnEvidence(channel: ClaudeChannel, log: SessionLog, evidence = processEvidence, now: () => number = Date.now) {
  const checkedIn = new Map<string, { pid: number; at: number }>();
  return async (id: string): Promise<TurnEvidence> => {
    const said = channel.lastCheckIn(id);
    if (!said) return "unknown";
    const open = "at" in said;
    if (open && said.pid === undefined) return "unknown"; // an older plugin
    if (open) checkedIn.set(id, { pid: said.pid!, at: said.at });
    const last = checkedIn.get(id);
    const { file, at } = log(id) ?? { file: null, at: null };
    if (!last || (at !== null && at > (open ? said.at : said.ended) + CHECK_IN_LIFETIME_MS)) return "unknown";
    const found = await processSince(evidence, last.pid, last.at);
    if (found !== "running") return found;
    if (!open || !file || now() - said.at >= CHECK_IN_LIFETIME_MS) return "unknown";
    return deepseekTurnOpen(file) ? "busy" : "idle";
  };
}

export function deepseekIntegration(channel?: ClaudeChannel, log: SessionLog = () => undefined): AgentIntegration {
  return {
    id: "deepseek",
    name: "DeepSeek Harness",
    billing: { note: "Platform balances are for display. This channel cannot enforce a spending limit or verify local inference." },
    replies: channel && channelReplies(channel),
    delivery: channel && channelDelivery(channel, "DeepSeek Harness"),
    ...(channel && { turnEvidence: deepseekTurnEvidence(channel, log) }),
    workbench: {
      state: (_id, file, at) => (file ? (deepseekTurnOpen(file) && Date.now() - at < 30 * 60_000 ? "running" : "closed") : undefined),
      footer: (s) =>
        s.reachable
          ? { kind: "composer", queuesWhileWorking: true }
          : { kind: "offline", title: "Not open in DeepSeek Harness · open it there to reply from here" },
    },
  };
}
