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
  const lookups = new Map<number, Promise<number | undefined>>();
  let waiting = 0;
  async function lookup(pid: number): Promise<number | undefined> {
    while (!lookups.has(pid) && lookups.size >= 4) {
      if (waiting >= 32) throw Error("Grok process evidence is busy. Retry shortly.");
      waiting++;
      try {
        await Promise.race(lookups.values());
      } finally {
        waiting--;
      }
    }
    const existing = lookups.get(pid);
    if (existing) return existing;
    const pending = inspect(pid, home).finally(() => lookups.delete(pid));
    lookups.set(pid, pending);
    return pending;
  }
  async function anchor(id: unknown) {
    if (typeof id !== "string" || !grokSessionId.test(id)) return;

    try {
      const row = grokRows(home).get(id);
      if (!row) throw Error("Session discovery pending");
      const start = await lookup(row.pid);
      if (!sameGrokProcess(start, row.opened)) return;
      const current = grokRows(home).get(id);
      if (!current) throw Error("Session discovery pending");
      if (current.pid !== row.pid || current.opened !== row.opened || current.workspace !== row.workspace) return;
      const recorded = recordedWorkspace(id);
      const workspace = realpathSync.native(row.workspace);
      if (!recorded) throw Error("Ledger discovery pending");
      if (realpathSync.native(recorded) !== workspace) return;
      return { ...row, workspace, start };
    } catch {
      throw Error("Grok session evidence is temporarily unavailable. Retry after discovery.");
    }
  }
  return {
    id: "grok",
    identity: {
      grantContextKey: (c) => "grok:" + c.meta?.grokSessionId,
      async resolve(c) {
        const id = c.meta?.grokSessionId;
        const a = await anchor(id);
        if (!a || typeof id !== "string") return { ok: false, reason: "Grok session is identity does not match the available runtime evidence." };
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
