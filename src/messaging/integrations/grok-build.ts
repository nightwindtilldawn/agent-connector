// View-only integration for externally launched Grok Build sessions.
// Discovery lists them. It does not identify a caller, deliver a message,
// grant Team tools, or authorize spending.
import { grokBuildConversation, grokBuildId, grokBuildMeta } from "../../agents/grok-build.ts";
import type { Db } from "../../db.ts";
import type { AgentIntegration } from "../integration.ts";
import type { TurnEvidence } from "../../turn-records.ts";

export function grokBuildIntegration(db: Db): AgentIntegration {
  const indexed = db.prepare("SELECT cwd FROM sessions WHERE key = ?");
  return {
    id: "grok-build",
    name: "Grok Build",
    billing: {
      provider: "grok",
      note: "Externally launched Grok Build sessions are view-only. Finding a session does not authorize messages, Team work or spending.",
    },
    workbench: {
      state(id) {
        const meta = grokBuildMeta(id);
        if (meta?.isArchived === true) return "closed";
        return undefined;
      },
      conversation: (id, limit) => {
        const sessionId = grokBuildId(id);
        if (!sessionId) return null;
        const row = indexed.get(`grok-build:${sessionId}`) as { cwd: string | null } | undefined;
        if (!row) return null;
        return grokBuildConversation(sessionId, limit, undefined, row.cwd) ?? [];
      },
      supportsPlan: false,
      footer: (s) =>
        s.state === "closed"
          ? { kind: "readonly", title: "Session ended · Grok Build", help: ["This session is view-only. Agent Connector tools are not available in it."] }
          : {
              kind: "readonly",
              title: "View-only · Grok Build",
              help: [
                "This session was opened in Grok Build. Agent Connector can show it and organize it. It has no Connector tools, so it cannot send messages or take Team work from here.",
              ],
            },
    },
    turnEvidence: (): TurnEvidence => "unknown",
  };
}
