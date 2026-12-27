// The tool that serves the default Team skills (src/team-skills.ts, docs/team-skills.md). A tool of its own, so the
// owner's guidelines and Agent Connector's own advice never share an answer: get_guidelines is what it always was.
//
// The skills are fixed text of this release, the same for every caller. Serving them reads nothing about the caller,
// records nothing and decides nothing. The tool is in no list while no project has Team on.
import type { AgentTool } from "./messaging/agent-tools.ts";
import { skillsFor, TEAM_SKILL_ROLES } from "./team-skills.ts";

export const TEAM_SKILLS_TOOL = "team_skills";

/** `team`: whether some project has Team on (WorkClaims.teamAnywhere). */
export function teamSkillsTool(team: () => boolean): AgentTool {
  return {
    name: TEAM_SKILLS_TOOL,
    description:
      "Returns Agent Connector's default advice for your roles in a team run: planning, reporting, delegation, review and recovery. Set roles to the ones list_tasks shows in teamSkills. Read them once per version. They are advice, not permissions, and change nothing Agent Connector allows. Where the owner's guidelines differ, follow the owner's.",
    inputSchema: {
      type: "object",
      properties: { roles: { type: "array", items: { type: "string", enum: [...TEAM_SKILL_ROLES] }, minItems: 1, maxItems: TEAM_SKILL_ROLES.length } },
      required: ["roles"],
      additionalProperties: false,
    },
    requiredTrust: "routing",
    listed: team,
    async run(call) {
      const asked: unknown[] = Array.isArray(call.args?.roles) ? call.args.roles : [];
      const roles = TEAM_SKILL_ROLES.filter((r) => asked.includes(r));
      if (!roles.length) return { ok: false, code: "invalid", refused: `Name your roles: ${TEAM_SKILL_ROLES.join(", ")}.` };
      return { ok: true, ...skillsFor(roles) };
    },
  };
}
