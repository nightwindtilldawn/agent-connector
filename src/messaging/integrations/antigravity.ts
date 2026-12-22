import type { ClaudeChannel } from "../../claude-channel.ts";
import { antigravityConversation, antigravitySessions } from "../../agents/antigravity.ts";
import { Billing } from "../../billing.ts";
import type { Db } from "../../db.ts";
import { channelReplies } from "../channel-delivery.ts";
import type { AgentIntegration } from "../integration.ts";
import { desktopReplies, type DesktopPeer } from "../../antigravity-replies.ts";

export function antigravityIntegration(channel?: ClaudeChannel): AgentIntegration {
  return {
    id: "antigravity",
    name: "Antigravity Desktop",
    billing: { note: "Quota readings do not verify the active session’s AI credit overage setting or identify its charges." },
    replies: channel && {
      ...channelReplies(channel),
      send: () => ({ error: "Desktop owner replies are not enabled." }),
    },
    // No peer delivery, identity, tools or interrupt. A heartbeat only establishes presence.
    workbench: {
      list: antigravitySessions,
      conversation: antigravityConversation,
      supportsPlan: false,
      ledgerUsage: true,
      footer: (s) =>
        s.reachable
          ? { kind: "readonly", title: "Billing cannot be verified. Desktop replies are disabled." }
          : {
              kind: "offline",
              title: "Antigravity reply helper is offline",
              help: ["History is available. Installing the helper does not enable replies."],
            },
    },
  };
}

// Offline qualification only. Never register this in the engine or infer
// permission from the Desktop heartbeat, quota, image checks or ACP policy.
export function scriptedDesktop(db: Db, peer: DesktopPeer, clock?: () => number): AgentIntegration {
  if (db.prepare("PRAGMA database_list").get()?.file !== "") throw Error("A disposable in-memory ledger is required.");
  const base = antigravityIntegration();
  const provider = "antigravity-desktop";
  const billing = { ...base.billing, provider, providerManaged: true, ownerLaunch: true } as const;
  const policy = new Billing(db);
  const current = (id: string) => {
    try {
      const revision = policy.providerRevision(provider, billing);
      return revision !== undefined && peer.authorized(id) === true && policy.providerRevision(provider, billing) === revision;
    } catch {
      return false;
    }
  };
  const { replies, turnActive } = desktopReplies(peer, current, clock);
  return {
    ...base,
    billing,
    replies,
    workbench: {
      ...base.workbench,
      desktopOnly: true,
      conversation: (id, limit) => antigravityConversation(id, limit, peer.index),
      list: (limit, id) =>
        antigravitySessions(limit, id, peer.index).map((s) => {
          const active = turnActive(s.sessionId);
          return { ...s, reachable: active !== "unknown", state: active === true ? "running" : s.state };
        }),
      footer: (s) =>
        s.state === "running"
          ? { kind: "readonly", title: "Waiting for the Desktop conversation to finish." }
          : !s.reachable || !current(s.sessionId)
            ? { kind: "readonly", title: "Desktop owner authorization or turn state unavailable." }
            : { kind: "composer", takenNote: "Waiting for Antigravity delivery confirmation…" },
    },
  };
}
