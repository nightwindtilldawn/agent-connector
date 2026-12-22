import type { ClaudeChannel } from "../../claude-channel.ts";
import { antigravitySessions } from "../../agents/antigravity.ts";
import { Billing } from "../../billing.ts";
import type { Db } from "../../db.ts";
import { channelReplies } from "../channel-delivery.ts";
import type { AgentIntegration, WorkbenchReplies } from "../integration.ts";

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

// Offline qualification only. Never register this in the engine or infer
// permission from the Desktop heartbeat, quota, image checks or ACP policy.
export function scriptedDesktop(db: Db, replies: WorkbenchReplies, authorized: (id: string) => boolean): AgentIntegration {
  if (db.prepare("PRAGMA database_list").get()?.file !== "") throw Error("A disposable in-memory ledger is required.");
  const base = antigravityIntegration();
  const provider = "antigravity-desktop";
  const billing = { ...base.billing, provider, providerManaged: true, ownerLaunch: true } as const;
  const policy = new Billing(db);
  return {
    ...base,
    billing,
    workbench: { ...base.workbench, desktopOnly: true },
    replies: {
      ...replies,
      send(id, text) {
        const revision = policy.providerRevision(provider, billing);
        if (revision === undefined || !authorized(id) || policy.providerRevision(provider, billing) !== revision)
          return { error: "Antigravity Desktop owner authorization is unavailable." };
        return replies.send(id, text);
      },
    },
  };
}
