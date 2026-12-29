// The run leader's tool for what the owner allowed its run (src/team-autonomy.ts), for the review rounds it manages
// where the owner allowed that, with the arbiter's part in them (src/team-review-rounds.ts), and for asking the
// project's coordinator (src/team-attention.ts). It is in no list while no run has a policy that stands and no
// coordinator may be asked, so a client without either sees exactly the tools it saw before.
import { COORDINATION_REQUEST_KINDS } from "./api-types.ts";
import type { AgentTool } from "./messaging/agent-tools.ts";
import { attentionCommand, type TeamAttention } from "./team-attention.ts";
import { leaderCommand, type TeamAutonomy } from "./team-autonomy.ts";
import { COORDINATION_LIMITS } from "./team-coordination.ts";
import { ROUNDS_ACTIONS, ROUNDS_LIMITS, type ReviewRounds, roundsCommand } from "./team-review-rounds.ts";
import { callerOf } from "./working-claims-tools.ts";

export const TEAM_RUN_TOOL = "team_run";

/** What the tool does beside reading a run's status: each part is there only where the engine has it. */
export interface TeamRunParts {
  rounds?: ReviewRounds;
  attention?: TeamAttention;
  /**
   * What would stop the run if it were left to itself, as far as its leader can do something about it
   * (src/team-overnight.ts, `leadersPart`). A read of the one run the caller was just found to lead.
   */
  unattended?: (run: string) => Promise<Record<string, unknown> | null>;
}

export function teamRunTool(autonomy: TeamAutonomy, { rounds, attention, unattended }: TeamRunParts = {}): AgentTool {
  const text = { type: "string", maxLength: 128 };
  return {
    name: TEAM_RUN_TOOL,
    description:
      "For the session that leads a team run. Name the run and your leader designation from list_tasks. Use status to read the turns used, the turns left under the owner's limit, and what the owner allowed this run until when. The limit is the most the whole run may use and never a number to reach: pace the work inside it and finish early when the work is done. Only the owner changes it, and a run at its limit wakes nobody, so say in your report when the turns left won't cover the work left. A turn limit counts deliveries and never authorizes spending. Reviewers, workers and a standby leader are named by Agent Connector under the owner's policy. " +
      "Where status says reviewRounds isn't 0, a task whose review rounds made no measurable progress that many times in a row is held for you: nobody is asked for another round of the same. rounds lists those holds and what you can do for each. resume (task, hold, how: investigated or changed-approach, reason) lets the round go on, once for a claim. arbitrate (task, hold, arbiter, reason) asks a session the owner designated as arbiter, which had no part in the task or in leading the run, to rule. escalate (task, hold, reason) hands the task to the owner. " +
      "For an arbiter: arbitrations lists what you are asked to rule on, with the criteria the owner approved. rule (arbitration, findings: [{finding, ruling: upheld or dismissed, evidence}], summary) rules on each blocking finding of the disputed verdict; a dismissal needs evidence. A ruling approves nothing and changes no criterion. " +
      "Where status says `asking.canAsk`, ask-coordinator records what your workstream needs from the project's coordinator (kind: turns, order, dependency or decision; words; request: an id of your own): it changes nothing by itself and starts no turn, the coordinator reads it when it next has one, and status shows the answer. withdraw-request (asked) takes one of yours back." +
      (unattended
        ? " status also says under `unattended` what would stop the run if nobody were there, as far as you can do something about it: a reading of that moment, which allows nothing."
        : ""),
    requiredTrust: "corroborated",
    listed: () => autonomy.offered() || !!attention?.offered(),
    inputSchema: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["status", ...(rounds ? ROUNDS_ACTIONS : []), ...(attention ? ["ask-coordinator", "withdraw-request"] : [])] },
        run: text,
        designation: text,
        task: text,
        hold: text,
        how: { type: "string", enum: ["investigated", "changed-approach"] },
        arbiter: { type: "string", maxLength: 170 },
        reason: { type: "string", maxLength: ROUNDS_LIMITS.reason },
        arbitration: text,
        findings: {
          type: "array",
          maxItems: ROUNDS_LIMITS.findings,
          items: {
            type: "object",
            properties: {
              finding: { type: "integer", minimum: 0 },
              ruling: { type: "string", enum: ["upheld", "dismissed"] },
              evidence: { type: "string", maxLength: ROUNDS_LIMITS.evidence },
            },
            required: ["finding", "ruling"],
            additionalProperties: false,
          },
        },
        summary: { type: "string", maxLength: ROUNDS_LIMITS.summary },
        kind: { type: "string", enum: [...COORDINATION_REQUEST_KINDS] },
        words: { type: "string", maxLength: COORDINATION_LIMITS.words },
        request: { type: "string", maxLength: COORDINATION_LIMITS.request },
        asked: { type: "string", maxLength: 200 },
      },
      required: ["action"],
      additionalProperties: false,
    },
    async run(call) {
      const status = leaderCommand.safeParse(call.args);
      const step = rounds ? roundsCommand.safeParse(call.args) : undefined;
      const asks = attention ? attentionCommand.safeParse(call.args) : undefined;
      if (!status.success && !step?.success && !asks?.success)
        return { ok: false, code: "invalid", refused: "Name the action and what it needs: for a run, the run and your leader designation." };
      const caller = callerOf(call);
      const current = caller.current;
      // The call's own grant must still stand when it is decided, as for every write that affects other sessions.
      caller.current = () => !!current?.() && (call.sessionExpiresAt?.() ?? call.grantExpiresAt) > Date.now();
      if (status.success) {
        const answer = autonomy.leader(caller, status.data);
        if (answer.ok !== true) return answer;
        // Read only once the caller was found to lead this run, and of this run alone. A reading that fails is left
        // out: the status itself is the engine's answer, and this beside it decides nothing.
        const left = unattended ? await unattended(status.data.run).catch(() => null) : null;
        return { ...answer, ...(attention && { asking: attention.of(status.data.run) }), ...(left && { unattended: left }) };
      }
      if (rounds && step?.success) return rounds.call(caller, step.data);
      return attention!.asks(caller, asks!.data!);
    },
  };
}
