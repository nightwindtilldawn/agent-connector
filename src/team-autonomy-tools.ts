// The run leader's tool for what the owner allowed its run (src/team-autonomy.ts) and for asking the project's
// coordinator (src/team-attention.ts). It is in no list while no run has a policy that stands and no coordinator may
// be asked, so a client without either sees exactly the tools it saw before.
import { z } from "zod";
import type { AgentTool } from "./messaging/agent-tools.ts";
import { attentionCommand, type TeamAttention } from "./team-attention.ts";
import { leaderCommand, type TeamAutonomy } from "./team-autonomy.ts";
import { callerOf } from "./working-claims-tools.ts";

export const TEAM_RUN_TOOL = "team_run";

export function teamRunTool(autonomy: TeamAutonomy, attention?: Pick<TeamAttention, "offered" | "leader" | "of">): AgentTool {
  const command = attention ? z.union([leaderCommand, attentionCommand]) : leaderCommand;
  return {
    name: TEAM_RUN_TOOL,
    description:
      "For the session that leads a team run. Name the run and your leader designation from list_tasks. Use status to read the turns used, the turns left under the owner's limit, and what the owner allowed this run until when. The limit is the most the whole run may use and never a number to reach: pace the work inside it and finish early when the work is done. Only the owner changes it, and a run at its limit wakes nobody, so say in your report when the turns left won't cover the work left. A turn limit counts deliveries and never authorizes spending. Status reads and changes nothing. Reviewers, workers and a standby leader are named by Agent Connector under the owner's policy. Where status says `coordinator.canAsk`, ask-coordinator records what your workstream needs from the project's coordinator (kind: turns, order, dependency or decision; words; request: an id of your own): it changes nothing by itself, the coordinator's wake-up costs your run one turn, and status shows the answer. withdraw-request (asked) takes one of yours back.",
    requiredTrust: "corroborated",
    listed: () => autonomy.offered() || !!attention?.offered(),
    inputSchema: z.toJSONSchema(command, { target: "draft-7" }) as Record<string, unknown>,
    async run(call) {
      const parsed = command.safeParse(call.args);
      if (!parsed.success) return { ok: false, code: "invalid", refused: "Name the run, your leader designation and the action." };
      const caller = callerOf(call);
      const current = caller.current;
      // The call's own grant must still stand when it is decided, as for every write that affects other sessions.
      caller.current = () => !!current?.() && (call.sessionExpiresAt?.() ?? call.grantExpiresAt) > Date.now();
      if (parsed.data.action !== "status") return attention!.leader(caller, parsed.data);
      const status = autonomy.leader(caller, parsed.data);
      return attention && status.ok === true ? { ...status, coordinator: attention.of(parsed.data.run) } : status;
    },
  };
}
