// View-only integration for externally launched Grok Build sessions.
// Discovery lists them. It does not identify a caller, deliver a message,
// grant Team tools, or authorize spending.
import { boundWorkspace, grokBuildAliases, grokBuildConversation, grokBuildId, grokBuildValidMeta } from "../../agents/grok-build.ts";
import { RECENT_MS } from "../../live.ts";
import type { Db } from "../../db.ts";
import type { AgentIntegration } from "../integration.ts";
import type { TurnEvidence } from "../../turn-records.ts";

export function grokBuildIntegration(db: Db): AgentIntegration {
  const aliases = grokBuildAliases(db);
  const indexed = db.prepare(`SELECT s.cwd, f.state FROM sessions s
    LEFT JOIN files f ON f.path = s.file AND f.agent = s.agent WHERE s.key = ?`);
  return {
    id: "grok-build",
    name: "Grok Build",
    billing: {
      provider: "grok",
      note: "Externally launched Grok Build sessions are view-only. Finding a session does not authorize messages, Team work or spending.",
    },
    workbench: {
      visibility: () => (id) => (aliases.get(id.toLowerCase()) ?? id) === id,
      state(id, _file, updatedAt) {
        const meta = grokBuildValidMeta(id);
        // A recent metadata write does not establish that a turn is running.
        if (!meta || meta.isArchived === true || Date.now() - updatedAt >= RECENT_MS) return "closed";
        return "idle";
      },
      conversation: (id, limit) => {
        const sessionId = grokBuildId(id);
        if (!sessionId) return null;
        const row = indexed.get(`grok-build:${id}`) as { cwd: string | null; state: string | null } | undefined;
        if (!row) return null;
        return grokBuildConversation(sessionId, limit, undefined, boundWorkspace(row.state, id, row.cwd)) ?? [];
      },
      supportsPlan: false,
      footer: () => ({ kind: "readonly", title: "View-only · Continue in Grok Build" }),
    },
    turnEvidence: (): TurnEvidence => "unknown",
  };
}
