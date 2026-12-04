import type { Db } from "../../db.ts";
import type { ClaudeChannel } from "../../claude-channel.ts";
import { grokBotSessions } from "../../agents/grok-bot.ts";
import { Integrations } from "../integration.ts";
import { ledgerOwners } from "../../session-hierarchy.ts";
import { codex } from "../../agents/codex.ts";
import { antigravityIntegration } from "./antigravity.ts";
import { claudeIntegration } from "./claude.ts";
import { codexIntegration } from "./codex.ts";
import { deepseekIntegration } from "./deepseek.ts";
import { grokIntegration } from "./grok.ts";

export function workbenchIntegrations(db: Db, channels: { claude?: ClaudeChannel; deepseek?: ClaudeChannel; antigravity?: ClaudeChannel } = {}): Integrations {
  const workspace = db.prepare("SELECT cwd FROM sessions WHERE key = ? AND agent = 'grok' AND updated_at IS NOT NULL");
  // Agents whose logs say whether each session is subordinate: until read, such a session isn't classified.
  return new Integrations({ ownerOf: ledgerOwners(db, [codex]) })
    .register(grokIntegration((id) => (workspace.get("grok:" + id) as { cwd?: string } | undefined)?.cwd))
    .register(claudeIntegration(channels.claude))
    .register(codexIntegration(db))
    .register(deepseekIntegration(channels.deepseek))
    .register({ id: "grok-bot", workbench: { list: (_limit, id) => grokBotSessions(undefined, id) } })
    .register(antigravityIntegration(channels.antigravity));
}
