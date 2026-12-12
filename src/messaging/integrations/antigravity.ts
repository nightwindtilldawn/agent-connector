import type { ClaudeChannel } from "../../claude-channel.ts";
import { antigravitySessions } from "../../agents/antigravity.ts";
import { channelDelivery, channelReplies } from "../channel-delivery.ts";
import type { AgentIntegration } from "../integration.ts";

export function antigravityIntegration(channel?: ClaudeChannel): AgentIntegration {
  return {
    id: "antigravity",
    name: "Antigravity Desktop",
    billing: { note: "Quota readings do not verify the active session’s AI credit overage setting or identify its charges." },
    replies: channel && channelReplies(channel),
    delivery: channel && { ...channelDelivery(channel, "Antigravity"), maxChars: 8000 },
    workbench: {
      list: antigravitySessions,
      ledgerUsage: true,
      footer: (s) =>
        s.reachable
          ? { kind: "composer", takenNote: "Sending to Antigravity…" }
          : {
              kind: "offline",
              title: "Antigravity reply helper is offline",
              help: ["Run ", { code: "npm run antigravity:install" }, ", then restart Antigravity Desktop."],
            },
    },
  };
}
