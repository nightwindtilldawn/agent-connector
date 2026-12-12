import type { ClaudeChannel } from "../../claude-channel.ts";
import { deepseekTurnOpen } from "../../agents/deepseek.ts";
import { channelDelivery, channelReplies } from "../channel-delivery.ts";
import type { AgentIntegration } from "../integration.ts";

export function deepseekIntegration(channel?: ClaudeChannel): AgentIntegration {
  return {
    id: "deepseek",
    name: "DeepSeek Harness",
    billing: { note: "Platform balances are for display. This channel cannot enforce a spending limit or verify local inference." },
    replies: channel && channelReplies(channel),
    delivery: channel && channelDelivery(channel, "DeepSeek Harness"),
    workbench: {
      state: (_id, file, at) => (file ? (deepseekTurnOpen(file) && Date.now() - at < 30 * 60_000 ? "running" : "closed") : undefined),
      footer: (s) =>
        s.reachable
          ? { kind: "composer", queuesWhileWorking: true }
          : { kind: "offline", title: "Not open in DeepSeek Harness · open it there to reply from here" },
    },
  };
}
