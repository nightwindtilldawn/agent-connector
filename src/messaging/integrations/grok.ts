import { realpathSync } from "node:fs";
import { join } from "node:path";
import { grokProcessStarts, grokRows, sameGrokProcess, grokSessionId } from "../../agents/grok-presence.ts";
export { grokSessionId } from "../../agents/grok-presence.ts";
import { config } from "../../config.ts";
import type { AgentIntegration } from "../integration.ts";
export const grokKeyFile = (dir: string) => join(dir, "grok-mcp-key");
async function processStart(pid: number, home: string) {
  return (await grokProcessStarts([pid], home)).get(pid);
}
export function grokIntegration(recordedWorkspace: (id: string) => string | undefined, home = config.grokHome, inspect = processStart): AgentIntegration {
  let active = 0;
  async function anchor(id: unknown) {
    if (typeof id !== "string" || !grokSessionId.test(id) || active >= 4) return;
    active++;
    try {
      const row = grokRows(home).get(id);
      if (!row) return;
      const start = await inspect(row.pid, home);
      if (!sameGrokProcess(start, row.opened)) return;
      const current = grokRows(home).get(id);
      if (!current || current.pid !== row.pid || current.opened !== row.opened || current.workspace !== row.workspace) return;
      const recorded = recordedWorkspace(id);
      const workspace = realpathSync.native(row.workspace);
      if (!recorded || realpathSync.native(recorded) !== workspace) return;
      return { ...row, workspace, start };
    } catch {
      return;
    } finally {
      active--;
    }
  }
  return {
    id: "grok",
    identity: {
      grantContextKey: (c) => "grok:" + c.meta?.grokSessionId,
      async resolve(c) {
        const id = c.meta?.grokSessionId;
        const a = await anchor(id);
        if (!a || typeof id !== "string") return { ok: false, reason: "Grok session is ineligible, unavailable, or revoked." };
        return {
          ok: true,
          anchor: a,
          principal: {
            kind: "agent-session",
            agent: "grok",
            sessionId: id,
            workspace: a.workspace,
            trust: "routing",
            evidence: [{ kind: "client-asserted", source: "Grok MCP session header, checked against the open TUI registry" }],
          },
        };
      },
      async stillMatches(p, old, c) {
        if (p.sessionId !== c.meta?.grokSessionId || !old) return false;
        const a = await anchor(p.sessionId);
        return !!a && a.pid === old.pid && a.start === old.start && a.opened === old.opened && a.workspace === old.workspace;
      },
    },
  };
}
