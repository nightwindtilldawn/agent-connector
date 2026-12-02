// The normalized session view for agents (docs/stage-7-design.md §7.3, §7.7):
// which sessions an agent session may see. Each integration's SessionSource
// lists its eligible sessions (visible and live, by that agent's own rules);
// this filters them before anything is revealed: sessions whose access the
// user revoked are left out, and so is every session in a project the caller's
// project doesn't reach (§7.3). What's left is all list_sessions (milestone 4)
// may show. Nothing here is cached: a revoked direction or access takes effect
// at the next call.
import type { AgentAccess } from "./access.ts";
import type { Integrations, SessionInfo } from "./integration.ts";
import type { AgentSessionPrincipal } from "./principal.ts";
import { sessionKey } from "./principal.ts";
import type { ProjectRef, Projects } from "./projects.ts";

export interface VisibleSession extends SessionInfo {
  project: ProjectRef | null;
  /** The caller's own session. */
  self: boolean;
}

export class SessionView {
  private readonly integrations: Integrations;
  private readonly projects: Projects;
  private readonly access: AgentAccess;

  constructor(integrations: Integrations, projects: Projects, access: AgentAccess) {
    this.integrations = integrations;
    this.projects = projects;
    this.access = access;
  }

  /** The sessions `caller` may see: its own, and eligible, unrevoked sessions in projects its project reaches. */
  async visibleTo(caller: AgentSessionPrincipal): Promise<VisibleSession[]> {
    // The caller's project is placed again now, not taken from its grant (folders and registrations change).
    const from = this.projects.place(caller.workspace)?.project ?? null;
    const me = sessionKey(caller);
    const out: VisibleSession[] = [];
    for (const integration of this.integrations.all()) {
      const listed = (await integration.sessions?.list?.()) ?? [];
      for (const s of listed) {
        if (s.agent !== integration.id) continue; // a source lists only its own agent's sessions
        const self = sessionKey(s) === me;
        const principal = {
          kind: "agent-session" as const,
          agent: s.agent,
          sessionId: s.sessionId,
          workspace: s.workspace,
          evidence: [],
          trust: "routing" as const,
        };
        if (!self && !this.access.check(principal, integration.id).ok) continue;
        const placed = this.projects.place(s.workspace);
        const project = placed?.project ?? null;
        if (!self && !this.projects.reaches(from, project)) continue;
        out.push({ ...s, workspace: placed?.workspace ?? s.workspace, project, self });
      }
    }
    return out;
  }
}
