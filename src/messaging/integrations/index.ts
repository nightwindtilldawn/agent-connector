import { Billing } from "../../billing.ts";
import type { Db } from "../../db.ts";
import type { ClaudeChannel } from "../../claude-channel.ts";
import { grokBotSessions } from "../../agents/grok-bot.ts";
import { Integrations } from "../integration.ts";
import { ledgerOwners } from "../../session-hierarchy.ts";
import { TRANSCRIPT_AGENTS } from "../../agents/index.ts";
import { registerDesktop } from "./antigravity.ts";
import { claudeIntegration } from "./claude.ts";
import { codexIntegration } from "./codex.ts";
import { deepseekIntegration } from "./deepseek.ts";
import { grokIntegration } from "./grok.ts";
import { grokBuildIntegration } from "./grok-build.ts";
import { grokInstalledAt } from "../../grok-install.ts";
import { museIntegration, type MuseHistory } from "./muse.ts";

export function workbenchIntegrations(
  db: Db,
  channels: { claude?: ClaudeChannel; deepseek?: ClaudeChannel; antigravity?: ClaudeChannel; antigravityOwnerReplies?: true | { probe: string } } = {},
  // The engine supplies none. Without a reviewed history source nothing is registered for this provider.
  optional: { muse?: Pick<MuseHistory, "list" | "conversation"> } = {},
): Integrations {
  const workspace = db.prepare("SELECT cwd FROM sessions WHERE key = ? AND agent = 'grok' AND updated_at IS NOT NULL");
  const session = db.prepare("SELECT updated_at AS at FROM sessions WHERE key = ?");
  const logOf = (agent: string) => (id: string) => session.get(`${agent}:${id}`) as { at: number | null } | undefined;
  // Claude Code, Codex, Grok, Grok Build and the DeepSeek Harness each give evidence for their open turns (turnEvidence).
  // Grok Bot, Antigravity and Muse Code don't: the engine reads no turn marks of theirs (TRANSCRIPT_AGENTS).
  // The engine's agents: for those whose logs say whether each session is subordinate, a session isn't
  // classified until that's been read.
  const integrations = new Integrations({ billing: new Billing(db), ownerOf: ledgerOwners(db, TRANSCRIPT_AGENTS) })
    .register(
      grokIntegration(
        (id) => (workspace.get("grok:" + id) as { cwd?: string } | undefined)?.cwd,
        undefined,
        undefined,
        undefined,
        () => grokInstalledAt(),
        logOf("grok"),
      ),
    )
    .register(claudeIntegration(channels.claude))
    .register(codexIntegration(db))
    .register(deepseekIntegration(channels.deepseek, logOf("deepseek")))
    .register(grokBuildIntegration(db))
    .register({
      id: "grok-bot",
      billing: { provider: "grok", note: "Bot usage is read-only." },
      workbench: { list: (_limit, id) => grokBotSessions(undefined, id) },
    })
    .register(registerDesktop(db, channels.antigravity, channels.antigravityOwnerReplies));
  if (optional.muse) integrations.register(museIntegration(optional.muse));
  return integrations;
}
