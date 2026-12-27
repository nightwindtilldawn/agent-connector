// The run leader's tool for what the owner allowed its run (src/team-autonomy.ts). It is in no list while no run has
// a policy that stands, so a client without Team's autonomy sees exactly the tools it saw before.
import { z } from "zod";
import type { AgentTool } from "./messaging/agent-tools.ts";
import { leaderCommand, type TeamAutonomy } from "./team-autonomy.ts";
import { callerOf } from "./working-claims-tools.ts";

export const TEAM_RUN_TOOL = "team_run";

export function teamRunTool(autonomy: TeamAutonomy): AgentTool {
  return {
    name: TEAM_RUN_TOOL,
    description:
      "For the session that leads a team run. Name the run and your leader designation from list_tasks. Use status to read the turns used, the limit, and what the owner allowed this run until when. Use raise-limit with the new turnLimit, a short reason and a request id of your own to raise the run's turn limit within the owner's ceiling: raise it before the turns run out, since a run at its limit wakes nobody. Repeat a raise whose answer was lost with the same request id, and it is answered without raising again. A turn limit counts deliveries and never authorizes spending. Reviewers, workers and a standby leader are named by Agent Connector under the owner's policy, never by this tool.",
    requiredTrust: "corroborated",
    listed: () => autonomy.offered(),
    inputSchema: z.toJSONSchema(leaderCommand, { target: "draft-7" }) as Record<string, unknown>,
    async run(call) {
      const parsed = leaderCommand.safeParse(call.args);
      if (!parsed.success) return { ok: false, code: "invalid", refused: "Name the run, your leader designation and the action." };
      const caller = callerOf(call);
      const current = caller.current;
      // The call's own grant must still stand when it is decided, as for every write that affects other sessions.
      caller.current = () => !!current?.() && (call.sessionExpiresAt?.() ?? call.grantExpiresAt) > Date.now();
      return autonomy.leader(caller, parsed.data);
    },
  };
}
